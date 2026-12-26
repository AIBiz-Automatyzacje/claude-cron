const { spawn, execSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { CLAUDE_BIN, WORKSPACE_DIR, MAX_LOG_SIZE, IDLE_TIMEOUT_MS, WATCHDOG_INTERVAL_MS, IS_MAC, IS_WIN } = require('./config');
const claudeSpawn = require('./claude-spawn');
const db = require('./db');
const { shouldNotify } = require('./job-options');
const { parseStreamJson, deniedNote, resultNote, classifyResult } = require('./stream-json');
const { permissionArgs } = require('./allowed-tools');
const runHolds = require('./run-holds');
const checkScript = require('./check-script');
const { decideLimitOutcome, LIMIT_RESUME_PROMPT } = require('./limit-outcome');
const { RESUME_TRIGGER, buildResumePrompt } = require('./resume-interrupted');
const discord = require('./discord');
const telegram = require('./telegram');

// Aktywne runy: runId → { proc, jobId, startedAt }. Zastąpiła globalny slot
// (`currentProcess`/`currentRunId`), przez który każde zadanie czekało za każdym innym.
// Wpis powstaje SYNCHRONICZNIE zaraz po udanym spawnie i znika przy pierwszym domknięciu
// cyklu życia procesu — patrz releaseRun.
const activeRuns = new Map();

const CHECK_QUIET_NOTE = 'Nic nowego (skrypt sprawdzający)';

// Karencja między 'exit' a 'close' przy zwalnianiu wpisu w mapie.
//
// Normalnie cykl domyka 'close' (pełny stdout → pełna finalizacja runu). Ale 'close'
// czeka na zamknięcie stdio, a wnuk dziedziczący pipe (CLI odpalające podproces) potrafi
// trzymać je po śmierci rodzica — wtedy 'close' NIE nadchodzi nigdy
// (docs/solutions/runtime-errors/2026-07-14-close-nie-odpala-wnuk-dziedziczy-pipe-wyciek-slotu.md).
// Wpis w mapie to dzisiejszy odpowiednik tamtego slotu: wyciek nie zablokuje już całej
// kolejki, ale cicho zmniejszy limit współbieżności — objaw trudniejszy do zauważenia.
// Dlatego zwolnienie domykamy też na 'exit' (przychodzi ZAWSZE), z karencją dającą
// 'close' pierwszeństwo. Ta sama wartość co EXIT_CLOSE_GRACE_MS w lib/ask.js.
const EXIT_RELEASE_GRACE_MS = 2000;

// Karencja między 'exit' a ratunkową finalizacją runu, gdy 'close' nie przychodzi. Samo
// zwolnienie slotu nie wystarcza: run zostałby 'running' na zawsze, a jego rutyna — zajęta
// („poprzedni przebieg jeszcze trwa”) do restartu serwera. Dłuższa niż zwolnienie slotu,
// bo finalizacja zamyka zbieranie wyjścia.
const EXIT_FINALIZE_GRACE_MS = 10_000;

// Zamykanie serwera: procesy potomne giną razem z nami, ale ich runy zostają w bazie jako
// 'running' — dopiero reaper po starcie rozstrzyga, co ponowić (#17). Bez tej flagi 'close'
// zapisałoby 'failed' i wysłało fałszywe ❌ przy każdym restarcie i aktualizacji.
let shuttingDown = false;

function signalAll(signal) {
  for (const { proc } of activeRuns.values()) {
    if (IS_WIN) killProcessTree(proc);
    else proc.kill(signal);
  }
}

// Zwraca liczbę przerwanych przebiegów. Po wywołaniu executor nie dotyka już bazy.
function shutdown() {
  shuttingDown = true;
  signalAll('SIGTERM');
  return activeRuns.size;
}

function hasLiveProcesses() {
  return [...activeRuns.values()].some(({ proc }) => proc.exitCode === null && proc.signalCode === null);
}

// Dekoder per strumień: znak wielobajtowy („ą”) rozcięty na granicy chunków dawał „��”.
function utf8Reader() {
  const decoder = new StringDecoder('utf8');
  return (chunk) => decoder.write(chunk);
}

// Ile czekamy po SIGTERM, zanim dobijemy SIGKILL-em (parytet z lib/ask.js).
const KILL_ESCALATION_MS = 5000;

function registerRun(runId, proc, jobId) {
  activeRuns.set(runId, { proc, jobId, startedAt: Date.now() });
}

// Nasłuchiwacze zwolnienia wpisu (scheduler). Sam `getActiveRuns()` nie wystarcza:
// pętla drain nie odpytuje mapy w kółko, tylko czeka na zdarzenie — bez sygnału
// zwolnienie na 'exit' (EXIT_RELEASE_GRACE_MS) nie przekładałoby się na wolny slot
// aż do 'close', czyli ratunek na wnuka trzymającego pipe byłby połowiczny.
const releaseListeners = new Set();

function onRunReleased(listener) {
  releaseListeners.add(listener);
  return () => releaseListeners.delete(listener);
}

// Wyrejestrowanie z mapy — idempotentne z natury (Map.delete), bo wołają je wszystkie
// ścieżki domknięcia ('close', 'error', finalizacja skryptu, ratunkowy timer po 'exit')
// w dowolnej kolejności i kombinacji. Nasłuchiwacze dostają sygnał TYLKO przy realnym
// usunięciu wpisu (kolejne wywołania są no-opem), żeby nie mnożyć wybudzeń pętli.
function releaseRun(runId) {
  if (!activeRuns.delete(runId)) return;
  for (const listener of releaseListeners) {
    try {
      listener(runId);
    } catch (err) {
      // Pad nasłuchiwacza nie może przerwać domykania procesu ani finalizacji runu.
      console.error(`[executor] nasłuchiwacz zwolnienia runu #${runId}: ${err.message}`);
    }
  }
}

// Ratunkowe zwolnienie wpisu, gdy 'close' nie przyjdzie (wnuk trzyma pipe — patrz
// EXIT_RELEASE_GRACE_MS). Zwalnia WYŁĄCZNIE wpis w mapie: finalizacja runu (status,
// stdout, powiadomienia) zostaje tam, gdzie była, więc semantyka statusów jest nietknięta.
// Timer z unref(), żeby nie trzymał event loopu przy shutdownie ani w testach.
function scheduleExitRelease(runId, proc) {
  proc.on('exit', () => {
    setTimeout(() => releaseRun(runId), EXIT_RELEASE_GRACE_MS).unref();
  });
}

// Kill drzewa procesów — Windows taskkill /T /F (całe drzewo), Unix SIGTERM → SIGKILL
// po 5 s. Timer-bezpiecznik z unref() (wzorzec killProcessTree z lib/ask.js).
function killProcessTree(proc) {
  if (IS_WIN) {
    try { execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore', windowsHide: true }); } catch {}
    return;
  }
  // Gołe proc.kill() bez try/catch — taki jest faktyczny kontrakt Node (zweryfikowany
  // empirycznie): sygnał do procesu, który już się zakończył, zwraca `false` i NIE rzuca;
  // EPERM („nie nasz proces") Node zgłasza zdarzeniem 'error' na obiekcie dziecka, które
  // executor już obsługuje. Wyjątek leci wyłącznie przy NIEZNANYM sygnale
  // (ERR_UNKNOWN_SIGNAL), a przekazujemy literały — czyli byłby to błąd programisty
  // i ma się propagować, a nie znikać w catchu.
  proc.kill('SIGTERM');
  // SIGKILL leci BEZWARUNKOWO — `proc.killed` znaczy „sygnał wysłany", a NIE „proces
  // umarł" (docs Node), więc po udanym SIGTERM flaga jest już `true` i warunek na niej
  // zabijał całą eskalację: proces ignorujący SIGTERM nie dostawał nigdy SIGKILL, a że
  // slot zwalnia się na 'exit', kill z dashboardu zostawiał wiszący run i zajęty slot.
  const escalation = setTimeout(() => proc.kill('SIGKILL'), KILL_ESCALATION_MS);
  escalation.unref();
  // Proces zdążył umrzeć → kasujemy uzbrojony SIGKILL. Bez tego sygnał leci w PID, który
  // system mógł już przydzielić KOMUŚ INNEMU — ubilibyśmy obcy proces cudzą ręką.
  proc.once('exit', () => clearTimeout(escalation));
}

// Model, tokeny i notatka z wyniku — z PEŁNEGO stdout, zanim truncate utnie początek
// (tam jest system/init z modelem). Bez linii `result` tokeny zostają NULL (nieznane).
function runUsageFields(parsed) {
  const fields = { model: parsed.model, session_id: parsed.session_id, result_note: [deniedNote(parsed.denied_tools), resultNote(parsed.result)].filter(Boolean).join(' ') };
  if (parsed.has_usage) Object.assign(fields, parsed.usage);
  return fields;
}

// Pure: status i błąd po zakończeniu procesu z uwzględnieniem markerów odpowiedzi (#7).
// Markery działają tylko przy kodzie 0; ręczny test nigdy nie jest cichy (użytkownik
// klika „Uruchom test”, żeby zobaczyć wynik).
function resolveOutcome({ timedOut, killed, code, triggerType, resultText, errorMsg }) {
  if (timedOut) return { status: 'timeout', errorMsg };
  if (killed) return { status: 'killed', errorMsg };
  if (code !== 0) return { status: 'failed', errorMsg };
  const marker = classifyResult(resultText);
  if (marker.kind === 'failed') return { status: 'failed', errorMsg: marker.reason };
  if (marker.kind === 'quiet' && triggerType !== 'manual') return { status: 'quiet', errorMsg };
  return { status: 'success', errorMsg };
}

function truncate(str, max) {
  if (!str || str.length <= max) return str || '';
  return str.slice(-max); // Keep the tail (most recent output)
}

// Krok tykania zegara timeoutu. Krótszy niż WATCHDOG_INTERVAL_MS, bo od niego zależy
// dokładność zabicia runu: job z limitem 60 s (inbox sync) przy kroku 30 s ginąłby
// dopiero między 60 a 90 s. 5 s to kompromis — narzut zerowy (interwał żyje tyle,
// co run), a rozjazd względem limitu mieści się w szumie.
const TIMEOUT_TICK_MS = 5_000;

// Luka między tyknięciami, od której uznajemy, że maszyna spała.
//
// Celowo 60 s, a nie „3× interwał" jak w watchdogu idle: zablokowany event loop
// wygląda DOKŁADNIE tak samo jak sen — po odblokowaniu Node odpala zaległe callbacki,
// a pierwszy z nich widzi całą lukę naraz. Przy progu kilkunastu sekund zwykłe
// zadławienie procesu przesuwałoby deadline i twardy timeout przestawałby cokolwiek
// znaczyć. Sen liczy się w minutach i godzinach (zmierzone luki: 900–2000 s), a event
// loop zablokowany na pełną minutę to awaria sama w sobie — ten próg rozdziela jedno
// od drugiego z zapasem.
const SLEEP_GAP_MS = 60_000;

// Twardy timeout odporny na sen maszyny.
//
// `setTimeout(timeout_ms)` mierzy WALL-CLOCK, więc uśpiony Mac zjada budżet runu:
// proces nie dostaje ani milisekundy CPU, a po wybudzeniu natychmiast obrywa
// „Timeout exceeded". Tak ginęło 15 runów inbox synca (wall-clock 900–2000 s przy
// limicie 60 s) i tak job „Aktualizacja .env" był zabijany po 600 s mając za sobą
// sześć realnych porcji roboty.
//
// Zamiast jednego setTimeout tykamy interwałem i przy luce większej niż SLEEP_GAP_MS
// przesuwamy deadline o jej długość — czas snu po prostu nie liczy się do limitu.
// Zwraca `clear()`; `onSleep(gap)` jest opcjonalne (ścieżka claude dopisuje diagnostykę).
function startSleepAwareTimeout({ timeoutMs, onExpire, onSleep }) {
  let deadline = Date.now() + timeoutMs;
  let lastTickAt = Date.now();

  let stopped = false;

  const id = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    const gap = now - lastTickAt;
    lastTickAt = now;

    if (gap > SLEEP_GAP_MS) {
      deadline += gap;
      if (onSleep) onSleep(gap);
      return;
    }

    if (now >= deadline) {
      // Flaga zamiast samego clearInterval: mock timers w Node 22.17 (tym, który
      // instalator stawia userom) potrafią odpalić interwał jeszcze raz w tym samym
      // tick() mimo clearInterval z wnętrza callbacku — onExpire ma zabić run raz.
      stopped = true;
      clearInterval(id);
      onExpire();
    }
  }, TIMEOUT_TICK_MS);

  return { clear: () => { stopped = true; clearInterval(id); } };
}

// Czy fail jest OSTATECZNY — dopiero wtedy wysyłamy ❌ (R9), nie per próbę retry.
// timeout: scheduler nie retry'uje timeoutów → zawsze ostateczny.
// killed: świadome ubicie przez usera → nigdy nie powiadamiamy.
// failed: ostateczny gdy liczba failów w oknie ostatnich max_retries+1 runów
// PRZEKRACZA max_retries — to samo okno co logika retry w scheduler.processQueue,
// żeby próg "będzie retry / nie będzie" był spójny między modułami.
function isFinalFailure(status, maxRetries, recentFailedCount) {
  if (status === 'timeout') return true;
  if (status !== 'failed') return false;
  if (!maxRetries || maxRetries <= 0) return true;
  return recentFailedCount > maxRetries;
}

// Powiadomienia po zakończeniu runu — fire-and-forget: pad jednego kanału nie blokuje
// drugiego ani NIGDY nie wpływa na status runu; błąd logujemy (bez tokenu — komunikaty
// kanałów celowo nie zawierają path), żeby zły token/chat_id nie znikał bez śladu.
// Okno liczenia failów = db.countRecentFailedRuns — TA SAMA definicja co retry
// w scheduler.processQueue; liczone PO db.updateRun (bieżący fail już w bazie).
function notifyRunOutcome(job, status, { stdout, stderr, errorMsg }) {
  const logNotifyError = (err) => console.error('[notify]', err.message);
  // Cichy przebieg (#7) z definicji nie ma nic do powiedzenia.
  if (status === 'quiet') return;
  if (status === 'success') {
    // Joby routine (np. inbox sync co 1 min): sukces to szum — UI też go chowa.
    // Flagi kanałów działają wtedy jako czysty alarm o failach.
    if (job.routine || !shouldNotify(job, 'success')) return;
    if (job.discord_notify) discord.sendNotification(job, stdout).catch(logNotifyError);
    if (job.telegram_notify) telegram.sendNotification(job, stdout).catch(logNotifyError);
    return;
  }
  if (!shouldNotify(job, 'failure')) return;
  if (!isFinalFailure(status, job.max_retries, db.countRecentFailedRuns(job.id, job.max_retries))) return;

  const failure = { status, error_msg: errorMsg, stderr };
  if (job.discord_notify) discord.sendFailureNotification(job, failure).catch(logNotifyError);
  if (job.telegram_notify) telegram.sendFailureNotification(job, failure).catch(logNotifyError);
}

function executeRun(run) {
  return new Promise((resolve) => {
    const job = db.getJob(run.job_id);
    if (!job) {
      db.updateRun(run.id, { status: 'failed', error_msg: 'Job not found', finished_at: new Date().toISOString() });
      return resolve();
    }

    const jobType = job.job_type || 'claude';

    // Script jobs — run a Node.js script directly, skip Claude CLI
    if (jobType === 'script') {
      return executeScriptRun(run, job, resolve);
    }

    // #16: skrypt sprawdzający może zakończyć przebieg bez modelu.
    if (checkScript.shouldRunCheck(job, run)) {
      runCheckPhase(run, job).then((check) => {
        if (check.done) return resolve();
        return executeClaudeRun(run, job, resolve, check.diag);
      }).catch((err) => {
        // Pad zapisu w fazie sprawdzenia nie może zawiesić slotu kolejki.
        console.error(`[executor] run #${run.id}: faza skryptu sprawdzającego: ${err.message}`);
        releaseRun(run.id);
        db.updateRun(run.id, { status: 'failed', finished_at: new Date().toISOString(), error_msg: `Skrypt sprawdzający: ${err.message}` });
        resolve();
      });
      return undefined;
    }
    return executeClaudeRun(run, job, resolve, '');
  });
}

// Faza sprawdzenia (#16). Proces skryptu siedzi w mapie aktywnych pod id przebiegu, żeby
// „Przerwij” działało i w tej fazie — ale BEZ releaseRun po jego końcu: zwolnienie budzi
// scheduler jako wolny slot, a przebieg za chwilę spawnuje claude w tym samym slocie.
async function runCheckPhase(run, job) {
  const startedAt = new Date().toISOString();
  db.updateRun(run.id, { status: 'running', started_at: startedAt });
  const check = await checkScript.runCheckScript({
    script: job.check_script,
    cwd: WORKSPACE_DIR,
    onSpawn: (proc) => activeRuns.set(run.id, { proc, jobId: job.id, startedAt: Date.now() }),
  });
  // Obietnica bez rozstrzygnięcia: run ma zostać 'running' dla reapera, a pętla kolejki
  // nie może ruszyć dalej (baza jest już zamykana).
  if (shuttingDown) return new Promise(() => {});
  const priorRun = db.getRunWithPayload(run.id);
  const output = truncate(check.stdout, MAX_LOG_SIZE);
  if (priorRun && priorRun.status === 'killed') {
    releaseRun(run.id);
    db.updateRun(run.id, { finished_at: new Date().toISOString(), stdout: output, stderr: check.stderr, error_msg: 'Killed by user' });
    return { done: true };
  }
  if (!check.wake) {
    // Cichy wpis jak [[no-update]]: bez powiadomienia, liczy się jako udany. Limitu nie
    // zwalniamy (releaseOnProof) — model nie odpowiedział, więc to żaden dowód resetu.
    releaseRun(run.id);
    db.updateRun(run.id, {
      status: 'quiet', finished_at: new Date().toISOString(), exit_code: check.code,
      stdout: output, stderr: check.stderr, error_msg: '', result_note: CHECK_QUIET_NOTE,
    });
    return { done: true };
  }
  // Cicho, bez nasłuchiwaczy: slot przechodzi na proces claude, który zaraz się zarejestruje.
  activeRuns.delete(run.id);
  return { done: false, diag: `CHECK_SCRIPT: ${check.reason} (kod ${check.code === null ? '–' : check.code})\n` };
}

function executeClaudeRun(run, job, resolve, checkDiag) {
  // Build prompt: /skillname (if set) + arguments + webhook payload
  let prompt = '';
  if (job.skill_name && job.skill_name.trim()) {
    prompt = `/${job.skill_name}`;
  }
  if (job.arguments && job.arguments.trim()) {
    prompt += (prompt ? ' ' : '') + job.arguments.trim();
  }
  if (run.webhook_payload) {
    prompt += `\n\nWebhook payload:\n${run.webhook_payload}`;
  }
  if (prompt && run.trigger_type === RESUME_TRIGGER) {
    prompt = buildResumePrompt(prompt);
  }
  // Przebieg przerwany limitem konta kontynuuje tę samą rozmowę (#9).
  if (prompt && run.resume_session) prompt = LIMIT_RESUME_PROMPT;
  if (!prompt) {
    db.updateRun(run.id, { status: 'failed', error_msg: 'No skill or prompt defined', finished_at: new Date().toISOString() });
    return resolve();
  }

  const args = [...permissionArgs(job.allowed_tools), '--verbose', '--output-format', 'stream-json', '-p', prompt];
  // Model per rutyna (krok 5). Wartość przeszła walidację w lib/job-options.js przy zapisie.
  if (job.model) args.push('--model', job.model);
  if (run.resume_session) args.push('--resume', run.resume_session);

  // Po fazie sprawdzenia przebieg już ma started_at — czas trwania liczy się od początku.
  if (!checkDiag) db.updateRun(run.id, { status: 'running', started_at: new Date().toISOString() });

  let stdout = '';
  let stderr = '';
  const readStdout = utf8Reader();
  const readStderr = utf8Reader();
  let killed = false;
  let timedOut = false;
  let settled = false;

  // Diagnostics
  const t0 = Date.now();
  const ts = () => `[+${((Date.now() - t0) / 1000).toFixed(1)}s]`;
  let diagLog = `${checkDiag}${ts()} SPAWN: ${CLAUDE_BIN} ${args.join(' ')}\n`;
  let firstStdout = true;
  let lastChunkAt = t0;
  let chunkCount = 0;

  // Czysty env (strip CLAUDE_CODE*/CLAUDECODE → OAuth), resolve binarki
  // i opcje spawnu żyją we wspólnym helperze — dzielone z lib/ask.js.
  // Pad resolve binarki (Windows: brak `claude` w PATH) = fail runu z czytelnym
  // błędem — celowo BEZ fallbacku shell:true (command injection przez metaznaki
  // cmd.exe w treści promptu).
  let proc;
  try {
    proc = claudeSpawn.spawnClaude(args);
  } catch (err) {
    // Spawn się nie udał — wpisu w mapie jeszcze nie ma, nie ma czego zwalniać.
    db.updateRun(run.id, { status: 'failed', error_msg: err.message, finished_at: new Date().toISOString() });
    return resolve();
  }

  registerRun(run.id, proc, job.id);
  scheduleExitRelease(run.id, proc);

  // Caffeinate — prevent Mac idle sleep while job is running
  let caffeinateProc = null;
  if (IS_MAC) {
    caffeinateProc = spawn('caffeinate', ['-is', '-w', String(proc.pid)], {
      detached: true,
      stdio: 'ignore',
    });
    caffeinateProc.unref();
    diagLog += `${ts()} CAFFEINATE: pid=${caffeinateProc.pid} watching proc=${proc.pid}\n`;
  }

  // Per-job idle timeout — falls back to global default when job has no explicit value
  const idleTimeoutMs = job.idle_timeout_ms && job.idle_timeout_ms > 0 ? job.idle_timeout_ms : IDLE_TIMEOUT_MS;

  // Kill helpers — Windows uses taskkill /T /F (kills tree), Mac/Linux uses signals
  let idleKill = false;
  function forceKillProc(p) {
    if (IS_WIN) {
      try { execSync(`taskkill /PID ${p.pid} /T /F`, { stdio: 'ignore', windowsHide: true }); } catch {}
    } else {
      // Bez try/catch — kontrakt Node opisany przy killProcessTree (kill na martwym
      // procesie zwraca false, nie rzuca). Puste `catch {}` zostaje TYLKO przy taskkillu,
      // bo execSync realnie rzuca, gdy proces zdążył zniknąć.
      p.kill('SIGKILL');
    }
  }
  function gracefulKillProc(p) {
    if (IS_WIN) {
      forceKillProc(p);
    } else {
      p.kill('SIGTERM');
      setTimeout(() => forceKillProc(p), 5000);
    }
  }
  function killProc(reason) {
    if (timedOut) return; // already killing
    timedOut = true;
    idleKill = reason === 'idle';
    const label = idleKill ? 'IDLE_TIMEOUT' : 'TIMEOUT';
    const detail = idleKill
      ? `no output for ${idleTimeoutMs / 1000}s`
      : `killed after ${job.timeout_ms}ms`;
    diagLog += `${ts()} ${label}: ${detail} (chunks: ${chunkCount}, last chunk: ${((Date.now() - lastChunkAt) / 1000).toFixed(1)}s ago)\n`;
    gracefulKillProc(proc);
  }

  // Total timeout — hard cap on entire job
  // Sleep-aware: caffeinate blokuje wyłącznie idle sleep, więc przy zamkniętej klapie
  // (albo wymuszonym uśpieniu) run i tak przesypia część limitu. Nie karzemy go za to.
  const totalTimeout = startSleepAwareTimeout({
    timeoutMs: job.timeout_ms,
    onExpire: () => killProc('total'),
    onSleep: (gap) => {
      diagLog += `${ts()} TIMEOUT_CLOCK: sleep detected (gap ${(gap / 1000).toFixed(1)}s) — deadline przesunięty\n`;
    },
  });

  // Idle timeout — reset on every stdout chunk
  let idleTimeoutId = setTimeout(() => killProc('idle'), idleTimeoutMs);

  // Watchdog — wall-clock backup for idle timeout (survives Mac sleep)
  let lastWatchdogAt = Date.now();
  const watchdogId = setInterval(() => {
    const now = Date.now();
    const watchdogGap = now - lastWatchdogAt;
    lastWatchdogAt = now;

    // If watchdog itself was delayed by >3x its interval, Mac was sleeping
    // Reset idle timer — give the process a chance to resume after wake
    if (watchdogGap > WATCHDOG_INTERVAL_MS * 3) {
      diagLog += `${ts()} WATCHDOG: sleep detected (gap ${(watchdogGap / 1000).toFixed(1)}s) — resetting idle timer\n`;
      lastChunkAt = now;
      clearTimeout(idleTimeoutId);
      idleTimeoutId = setTimeout(() => killProc('idle'), idleTimeoutMs);
      return;
    }

    if (now - lastChunkAt > idleTimeoutMs) {
      diagLog += `${ts()} WATCHDOG: wall-clock idle detected (last chunk ${((now - lastChunkAt) / 1000).toFixed(1)}s ago)\n`;
      killProc('idle');
    }
  }, WATCHDOG_INTERVAL_MS);

  proc.stdout.on('data', (chunk) => {
    if (settled) return; // wnuk trzymający pipe pisze po finalizacji runu
    const now = Date.now();
    const gap = ((now - lastChunkAt) / 1000).toFixed(1);
    chunkCount++;
    if (firstStdout) {
      diagLog += `${ts()} FIRST_STDOUT: ${chunk.length}B\n`;
      firstStdout = false;
    } else if (chunkCount <= 20 || chunkCount % 50 === 0 || parseFloat(gap) > 10) {
      diagLog += `${ts()} CHUNK #${chunkCount}: ${chunk.length}B (gap: ${gap}s, total: ${stdout.length}B)\n`;
    }
    lastChunkAt = now;
    stdout += readStdout(chunk);

    // Reset idle timeout on every chunk
    clearTimeout(idleTimeoutId);
    idleTimeoutId = setTimeout(() => killProc('idle'), idleTimeoutMs);
  });

  proc.stderr.on('data', (chunk) => {
    if (!settled) stderr += readStderr(chunk);
  });

  // 'close' (pełne wyjście) ma pierwszeństwo; ratunkowy timer po 'exit' domyka run, gdy
  // wnuk trzyma pipe i 'close' nie przyjdzie nigdy.
  proc.on('close', (code) => finishClaudeRun(code));
  proc.on('exit', (code) => {
    setTimeout(() => {
      if (settled) return;
      diagLog += `${ts()} NO_CLOSE: proces zakończony, ale podproces trzyma wyjście — domykam przebieg\n`;
      finishClaudeRun(code);
    }, EXIT_FINALIZE_GRACE_MS).unref();
  });

  function finishClaudeRun(code) {
    if (settled) return;
    settled = true;
    totalTimeout.clear();
    clearTimeout(idleTimeoutId);
    clearInterval(watchdogId);
    if (caffeinateProc) {
      caffeinateProc.kill(); // patrz kontrakt kill() przy killProcessTree — nie rzuca
    }
    if (shuttingDown) return;
    releaseRun(run.id);

    diagLog += `${ts()} CLOSE: code=${code} stdout=${stdout.length}B stderr=${stderr.length}B chunks=${chunkCount}\n`;

    // Kill przez usera: killCurrent zapisał już w DB status 'killed' zanim proces zdążył
    // się domknąć — bez tego odczytu close policzyłby 'failed' (exit code po SIGTERM ≠ 0),
    // nadpisał status i R9 wysłałoby ❌ mimo świadomej decyzji usera.
    const priorRun = db.getRunWithPayload(run.id);
    if (priorRun && priorRun.status === 'killed') killed = true;

    const fullStderr = diagLog + '\n' + stderr;
    const parsed = parseStreamJson(stdout);
    const now = new Date();
    runHolds.recordLimits(parsed.rate_limits, now);
    const logs = {
      exit_code: code,
      stdout: truncate(stdout, MAX_LOG_SIZE),
      stderr: truncate(fullStderr, MAX_LOG_SIZE),
      ...runUsageFields(parsed),
    };

    const limit = decideLimitOutcome({ parsed, job, run, code, timedOut, killed, now });
    if (limit && limit.holdUntil) runHolds.setHold({ until: limit.holdUntil, now });
    if (limit && limit.action === 'requeue') {
      // Przebieg wraca do kolejki (ten sam wiersz): bramka run-holds trzyma go do resetu,
      // potem executor wznawia rozmowę. Bez powiadomienia — to nie porażka.
      db.updateRun(run.id, { ...logs, ...limit.fields, status: 'queued' });
      resolve();
      return;
    }

    const { status, errorMsg } = limit ? { status: limit.status, errorMsg: limit.errorMsg } : resolveOutcome({
      timedOut, killed, code, triggerType: run.trigger_type, resultText: parsed.result,
      errorMsg: timedOut
        ? (idleKill ? `Idle timeout — no output for ${idleTimeoutMs / 1000}s` : 'Timeout exceeded')
        : killed ? 'Killed by user' : '',
    });

    db.updateRun(run.id, { ...logs, status, finished_at: now.toISOString(), error_msg: errorMsg, resume_session: '' });
    if (priorRun) runHolds.releaseOnProof(priorRun, status, now);

    notifyRunOutcome(job, status, { stdout, stderr: fullStderr, errorMsg });

    resolve();
  }

  proc.on('error', (err) => {
    if (settled) return;
    settled = true;
    totalTimeout.clear();
    clearTimeout(idleTimeoutId);
    clearInterval(watchdogId);
    if (caffeinateProc) {
      caffeinateProc.kill(); // patrz kontrakt kill() przy killProcessTree — nie rzuca
    }
    releaseRun(run.id);

    db.updateRun(run.id, {
      status: 'failed',
      finished_at: new Date().toISOString(),
      error_msg: err.message,
    });

    resolve();
  });
}

// Script executor — simpler path, no Claude CLI, no caffeinate, no stream-json parsing.
// Just spawn `<node Pulsa> <command>` with workspace cwd, inherit env, collect output, enforce timeout.
function executeScriptRun(run, job, resolve) {
  if (!job.command || !job.command.trim()) {
    db.updateRun(run.id, { status: 'failed', error_msg: 'Script job missing command', finished_at: new Date().toISOString() });
    return resolve();
  }

  db.updateRun(run.id, { status: 'running', started_at: new Date().toISOString() });

  let stdout = '';
  let stderr = '';
  const readStdout = utf8Reader();
  const readStderr = utf8Reader();
  let timedOut = false;

  // Payload webhooka przez env, nie argv — treść pochodzi z internetu, a argv
  // trafia do listy procesów (widoczne dla innych użytkowników maszyny).
  // Joby `claude` dostają go w promptcie (patrz wyżej); skryptowe czytają
  // process.env.WEBHOOK_PAYLOAD. Puste dla runów z crona i ręcznych.
  // process.execPath, nie 'node' z PATH: instalatory stawiają przenośny Node, a proces
  // z autostartu nie widzi PATH-a z terminala — systemowego Node może nie być wcale.
  const proc = spawn(process.execPath, [job.command], {
    cwd: WORKSPACE_DIR,
    env: { ...process.env, WEBHOOK_PAYLOAD: run.webhook_payload || '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  registerRun(run.id, proc, job.id);
  scheduleExitRelease(run.id, proc);

  // Finalizacja runu w JEDNYM miejscu, z guardem przed podwójnym wywołaniem: woła ją
  // zdarzenie 'close' ORAZ ratunkowy timer po zabiciu (patrz niżej). Bez guardu
  // spóźnione 'close' nadpisałoby wynik i wywołało `resolve()` drugi raz.
  let settled = false;
  function finishScriptRun(code, { orphaned = false } = {}) {
    if (settled) return;
    settled = true;
    totalTimeout.clear();
    if (shuttingDown) return;
    releaseRun(run.id);

    // Ten sam guard co w ścieżce claude: kill przez usera nie może skończyć jako 'failed' + ❌ (R9).
    const priorRun = db.getRunWithPayload(run.id);
    const wasKilled = !!(priorRun && priorRun.status === 'killed');

    const status = wasKilled ? 'killed' : timedOut ? 'timeout' : code === 0 ? 'success' : 'failed';
    const errorMsg = wasKilled
      ? 'Killed by user'
      : orphaned
        ? 'Timeout exceeded — proces nie zgłosił zakończenia (prawdopodobnie ubity przez system przy uśpieniu)'
        : timedOut ? 'Timeout exceeded' : '';
    db.updateRun(run.id, {
      status,
      finished_at: new Date().toISOString(),
      exit_code: code,
      stdout: truncate(stdout, MAX_LOG_SIZE),
      stderr: truncate(stderr, MAX_LOG_SIZE),
      error_msg: errorMsg,
    });

    notifyRunOutcome(job, status, { stdout, stderr, errorMsg });

    resolve();
  }

  // Sleep-aware timeout — ścieżka skryptowa świadomie NIE odpala caffeinate (job
  // chodzący co minutę trzymałby Maca wybudzonego bez końca), więc sen jest tu
  // stanem normalnym, nie wyjątkiem. Wall-clock go karał: 15 timeoutów inbox synca
  // przy realnym czasie pracy rzędu 0,2 s.
  const totalTimeout = startSleepAwareTimeout({
    timeoutMs: job.timeout_ms,
    onExpire: () => {
      timedOut = true;
      // Bez try/catch — jak w killProcessTree (tam pełny kontrakt Node).
      proc.kill('SIGTERM');
      setTimeout(() => proc.kill('SIGKILL'), 5000);
      // Ratunek na wypadek, gdy 'close' nigdy nie przyjdzie — proces bywa uprzątany
      // przez system tak, że Node nie dostaje zdarzenia. Wtedy run zostaje 'running'
      // NA ZAWSZE, a `isRunning()` blokuje całą kolejkę Pulsa (tak powstał zombie
      // 2760267: 14 h w stanie running). Dajemy zapas na uporządkowane zamknięcie.
      setTimeout(() => finishScriptRun(null, { orphaned: true }), 15_000);
    },
  });

  proc.stdout.on('data', (chunk) => { if (!settled) stdout += readStdout(chunk); });
  proc.stderr.on('data', (chunk) => { if (!settled) stderr += readStderr(chunk); });

  proc.on('close', (code) => finishScriptRun(code));
  // Ten sam ratunek co w ścieżce claude: skrypt, który zostawił w tle podproces z pipe'em.
  proc.on('exit', (code) => {
    setTimeout(() => finishScriptRun(code), EXIT_FINALIZE_GRACE_MS).unref();
  });

  // Błąd spawnu (np. brak node w PATH) — 'close' po nim nie przyjdzie, więc własna
  // ścieżka finalizacji. Ten sam guard `settled`, żeby nie kolidowała z ratunkowym timerem.
  proc.on('error', (err) => {
    if (settled) return;
    settled = true;
    totalTimeout.clear();
    releaseRun(run.id);
    db.updateRun(run.id, {
      status: 'failed',
      finished_at: new Date().toISOString(),
      error_msg: err.message,
    });
    resolve();
  });
}

// Kill KONKRETNEGO runu. Zwraca false, gdy run nie jest aktywny (np. skończył się
// sekundę wcześniej) — bez rzucania, bo warstwa HTTP dostaje id od usera.
function killRun(runId) {
  const entry = activeRuns.get(runId);
  // Powtórny kill w oknie między SIGTERM a wyjściem procesu: wpis jeszcze jest w mapie,
  // ale run ma już status 'killed'. Drugie wywołanie nie może udawać kolejnego ubicia
  // (ani nadpisać finished_at) — dla usera ten run już nie jest aktywny.
  if (!entry || entry.killRequested) return false;
  entry.killRequested = true;

  // Kontrakt „killed milczy": status 'killed' ląduje w DB PRZED ubiciem procesu.
  // Odwrotna kolejność jest wyścigiem — 'close' czyta status z bazy (guard w
  // finalizacji), więc zapis po zabiciu mógłby się spóźnić, run skończyłby jako
  // 'failed' (exit ≠ 0 po SIGTERM) i R9 wysłałoby ❌ mimo świadomej decyzji usera.
  db.updateRun(runId, {
    status: 'killed',
    finished_at: new Date().toISOString(),
    error_msg: 'Killed by user',
  });

  killProcessTree(entry.proc);
  return true;
}

// Shim dla starych call-site'ów (POST /api/runs/current/kill, skill /puls) z czasów
// jednego globalnego slotu. Zwraca:
//   false — nic nie biegnie,
//   true  — ubity jedyny aktywny run,
//   null  — NIEJEDNOZNACZNE: aktywnych jest kilka, więc nie zgadujemy, który ubić
//           (warstwa HTTP ma zapytać o konkretny run — Unit 5). `null` jest falsy,
//           więc stary klient degraduje się do „nie zabito" zamiast trafić losowo.
function killCurrent() {
  if (activeRuns.size === 0) return false;
  if (activeRuns.size > 1) return null;
  return killRun(getCurrentRunId());
}

// Pierwszy aktywny run — shim dla call-site'ów sprzed równoległości.
function getCurrentRunId() {
  const first = activeRuns.keys().next();
  return first.done ? null : first.value;
}

// Snapshot aktywnych runów (bez uchwytów do procesów — jedyną drogą ubicia jest killRun).
function getActiveRuns() {
  return [...activeRuns.entries()].map(([runId, entry]) => ({
    runId,
    jobId: entry.jobId,
    startedAt: entry.startedAt,
  }));
}

function isRunning() {
  return activeRuns.size > 0;
}

// readOauthToken przeniósł się do lib/claude-spawn.js — re-eksport dla
// kompatybilności istniejących importów (m.in. lib/executor.test.js).
module.exports = {
  executeRun,
  killProcessTree, // eksport wyłącznie dla testu eskalacji SIGTERM → SIGKILL
  killRun,
  killCurrent,
  getCurrentRunId,
  getActiveRuns,
  onRunReleased,
  isRunning,
  shutdown,
  signalAll,
  hasLiveProcesses,
  EXIT_RELEASE_GRACE_MS,
  EXIT_FINALIZE_GRACE_MS,
  isFinalFailure,
  resolveOutcome,
  notifyRunOutcome,
  startSleepAwareTimeout,
  TIMEOUT_TICK_MS,
  SLEEP_GAP_MS,
  readOauthToken: claudeSpawn.readOauthToken,
};
