const { Cron } = require('croner');
const db = require('./db');
const executor = require('./executor');
const runHolds = require('./run-holds');
const updater = require('./updater');
const idleUpdate = require('./idle-update');
const { SKIP_REASONS, countMissedRuns, planMissed } = require('./skipped-runs');
const { HEARTBEAT_INTERVAL_MS } = require('./config');

const activeJobs = new Map(); // jobId -> Cron instance
let queueProcessing = false;
let heartbeatInterval = null;

// === Klasyfikacja krótki/długi (R3) ===

// Próg podziału: mediana czasu ostatnich udanych runów < 60 s = zadanie krótkie.
// Rozkład czasów w systemie jest bimodalny (0–18 s ‖ 115–747 s), więc dokładna wartość
// progu nie zmienia podziału — 60 s leży w pustce między skupiskami.
const FAST_THRESHOLD_MS = 60_000;

// Ile ostatnich UDANYCH runów bierzemy do mediany. Timeout mówi o limicie, nie o pracy.
const DURATION_SAMPLE_SIZE = 10;

const MAX_CONCURRENT_STATE_KEY = 'max_concurrent';
// Nie „ile wlezie": limit planu Claude jest wspólny dla wszystkich procesów, więc
// równoległość nie tworzy przepustowości — przyspiesza zużycie okna. 3 = 2 długie + rezerwa.
const DEFAULT_MAX_CONCURRENT = 3;

// Pure. Mediana, NIE średnia: inbox sync ma typowo 0,2 s przy pojedynczych próbkach rzędu
// 975 s (sen maszyny) — średnia wrzuciłaby najlżejszy job systemu do długich.
// Pusta historia → 'long' (fail-safe): pomyłka „nowy uznany za krótki, a jest 12-minutowy"
// zjada slot rezerwowy i łamie R1; odwrotna kosztuje jedno opóźnione uruchomienie.
// Granica domknięta w dół — wartość dokładnie na progu jest jeszcze długa.
function classifyJob(durations, thresholdMs = FAST_THRESHOLD_MS) {
  if (!Array.isArray(durations) || durations.length === 0) return 'long';
  const sorted = [...durations].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return median < thresholdMs ? 'short' : 'long';
}

// Pure. Klucze wyłączności joba: ten sam skill albo ten sam skrypt = rozłączenie
// AUTOMATYCZNE (bez deklaracji), lock_group = rozłączenie deklaratywne (R5).
// Puste wartości NIE są kluczami — inaczej wszystkie script-joby (skill_name '')
// zablokowałyby się nawzajem.
function exclusionKeys(job) {
  if (!job) return [];
  const keys = [];
  if (job.skill_name && job.skill_name.trim()) keys.push(`skill:${job.skill_name.trim()}`);
  if (job.command && job.command.trim()) keys.push(`command:${job.command.trim()}`);
  if (job.lock_group && job.lock_group.trim()) keys.push(`lock:${job.lock_group.trim()}`);
  return keys;
}

// Pure. Sanityzacja limitu współbieżności — wartość przychodzi ze `state` (edytowalna
// z dashboardu), więc każdy śmieć musi degradować się do wartości domyślnej, nie do 0
// (limit 0 zatrzymałby cały scheduler bez żadnego komunikatu).
function resolveMaxConcurrent(rawValue) {
  const parsed = parseInt(rawValue, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_MAX_CONCURRENT;
}

// Odczyt limitu ze `state` — świadomie NIE cache'owany: rozwiązywany w czasie użycia
// (wzorzec notify-config.js), żeby zmiana z dashboardu działała bez restartu daemona.
function readMaxConcurrent() {
  return resolveMaxConcurrent(db.getState(MAX_CONCURRENT_STATE_KEY));
}

// Sufit wartości przyjmowanej z API. Nie jest własnością mechanizmu (picker poradzi sobie
// z każdą liczbą), tylko bramką sanity: limit planu Claude jest wspólny dla wszystkich
// procesów, więc 50 równoległych agentów nie tworzy przepustowości — wypala okno i pamięć.
const MAX_CONCURRENT_CEILING = 10;

// Pure. Walidacja WEJŚCIA z API — inaczej niż resolveMaxConcurrent (odczyt ze `state`,
// ciche zejście do wartości domyślnej). Tu śmieć MUSI zostać odrzucony z komunikatem:
// user, który wpisał „pięć", ma zobaczyć błąd zamiast cichego 3.
// parseInt świadomie NIEUŻYWANY do rozpoznania kształtu — zjadłby ogon i przyjął "5x".
function sanitizeMaxConcurrent(rawValue) {
  const isNumber = typeof rawValue === 'number' && Number.isInteger(rawValue);
  // String cyfr jest legalnym wejściem: dashboard wysyła wartość z <input>.
  const isDigits = typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim());
  if (!isNumber && !isDigits) {
    return { ok: false, error: 'max_concurrent musi być liczbą całkowitą' };
  }

  const value = isNumber ? rawValue : parseInt(rawValue.trim(), 10);
  if (value < 1 || value > MAX_CONCURRENT_CEILING) {
    return { ok: false, error: `max_concurrent musi być z zakresu 1–${MAX_CONCURRENT_CEILING}` };
  }
  return { ok: true, value };
}

// === Picker (pure, R1/R2/R4/R5) ===

// Pure: co startować TERAZ. Zero I/O i zero Date.now() — wzorzec computeMissedJobs.
// Reguły w kolejności: globalny limit → budżet długich (rezerwa dla krótkich) →
// jeden run per job → wyłączność skill/command → wyłączność lock_group.
function pickEligibleRuns({
  queued = [],
  jobsById = {},
  activeRuns = [],
  // Joby, których proces już zdechł, ale run nie jest jeszcze rozliczony (finalizacja
  // statusu + retry-check). NIE zajmują slotu — proces nie żyje, więc trzymanie slotu
  // byłoby cichym obniżeniem limitu — ale blokują KOLEJNY run tego samego joba, żeby
  // retry-check nie liczył failów przy już biegnącej powtórce.
  finalizingJobIds = [],
  durationsByJob = {},
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  fastThresholdMs = FAST_THRESHOLD_MS,
} = {}) {
  const limit = resolveMaxConcurrent(maxConcurrent);
  // Zadania długie nie mogą zająć OSTATNIEGO slotu — to rezerwa, dzięki której run krótki
  // (inbox sync) nigdy nie czeka za długim (R1). Przy limicie 1 rezerwy nie ma z czego zrobić.
  const longLimit = Math.max(1, limit - 1);
  const classOf = (jobId) => classifyJob(durationsByJob[jobId] || [], fastThresholdMs);

  const busyJobIds = new Set(finalizingJobIds);
  const busyKeys = new Set();
  let used = 0;
  let usedLong = 0;

  for (const active of activeRuns) {
    used++;
    busyJobIds.add(active.jobId);
    for (const key of exclusionKeys(jobsById[active.jobId])) busyKeys.add(key);
    if (classOf(active.jobId) === 'long') usedLong++;
  }

  const picked = [];
  // Skan po id ASC — FIFO w obrębie każdej blokady wychodzi z samego porządku skanu.
  // Sortujemy kopię, żeby kontrakt funkcji nie zależał od ORDER BY po stronie wołającego.
  for (const run of [...queued].sort((a, b) => a.id - b.id)) {
    if (used >= limit) break;

    const job = jobsById[run.job_id];
    // Brak joba (skasowany między odczytami): nie zgadujemy klasy ani blokad — executeRun
    // domknie taki run jako failed, więc puszczamy go dalej zamiast zostawiać w kolejce na wieki.
    const kind = job ? classOf(job.id) : 'long';
    if (kind === 'long' && usedLong >= longLimit) continue;
    if (busyJobIds.has(run.job_id)) continue;

    const keys = exclusionKeys(job);
    if (keys.some((key) => busyKeys.has(key))) continue;

    picked.push(run);
    used++;
    if (kind === 'long') usedLong++;
    busyJobIds.add(run.job_id);
    for (const key of keys) busyKeys.add(key);
  }

  return picked;
}

// === Karencja po wybudzeniu (R11) ===

// Ile czekamy z pierwszym startem runu po wybudzeniu maszyny.
//
// Po wyjściu z uśpienia interfejsy sieciowe, DNS i Tailscale wstają z opóźnieniem —
// job odpalony w pierwszych sekundach pada na ENOTFOUND, mimo że sam jest sprawny.
// 45 s to środek widełek 30–60 s: krócej niż jeden cykl heartbeatu (czyli karencja nigdy
// nie zjada więcej niż jedno tyknięcie), a dłużej niż typowy czas powrotu DNS-a.
const WAKE_GRACE_MS = 45_000;

// Chwila (ms, zegar Date.now()), w której maszyna wróciła do życia — albo null.
// Trzymana W PAMIĘCI, nie w `state`: to stan bieżącego procesu, a nie dana do przetrwania
// restartu (po restarcie ścieżkę downtime'u wykrywa detectWakeFromDowntime).
let wakeDetectedAt = null;
// Poprzednie tyknięcie heartbeatu — jedyne wiarygodne źródło luki snu przy ŻYJĄCYM procesie
// (patrz komentarz w startHeartbeat: znacznik z DB jest nadpisywany natychmiast po pobudce).
let lastHeartbeatAt = null;

// Pure. Czy przerwa między dwoma śladami życia jest snem maszyny, a nie normalną pracą.
// Próg współdzielony z executor.SLEEP_GAP_MS — w projekcie ma być JEDNA definicja snu
// (tam uzasadnienie, dlaczego minuta, a nie kilkanaście sekund: zadławiony event loop
// wygląda identycznie jak sen, więc niższy próg łapałby zwykłe zadławienia).
function isWakeGap(prevAt, now, sleepGapMs = executor.SLEEP_GAP_MS) {
  if (prevAt === null || prevAt === undefined) return false;
  const gap = now - prevAt;
  return Number.isFinite(gap) && gap > sleepGapMs;
}

// Próg snu dla śladów zostawianych CO HEARTBEAT (tyknięcie w pamięci i last_active_at w DB).
// Świadomie NIE goły executor.SLEEP_GAP_MS: tam próg 60 s działa, bo tick jest co 5 s
// (12× zapasu), a tutaj tyknięcie jest DOKŁADNIE co 60 s, a timery libuv gwarantują tylko
// „nie wcześniej niż" — realna luka to zawsze 60_00x ms, więc próg równy okresowi brałby
// KAŻDE normalne tyknięcie za wybudzenie i zamrażał kolejkę karencją 45 s co minutę.
// Okres + definicja snu = całe jedno tyknięcie zapasu i ZERO nowej definicji „ile trwa sen".
const WAKE_GAP_MS = HEARTBEAT_INTERVAL_MS + executor.SLEEP_GAP_MS;

// Wykrycie luki wall-clock na ścieżce, która akurat biegnie. Heartbeat i pętla kolejki
// patrzą na TEN SAM ślad (lastHeartbeatAt), więc karencja nie zależy od tego, który zaległy
// timer libuv odpali po pobudce pierwszy — cron joba `* * * * *` typowo wyprzedza heartbeat.
// Zwraca true, gdy wybudzenie właśnie wykryto (dla logu wołającego).
function noteWakeIfGap(now) {
  if (!isWakeGap(lastHeartbeatAt, now, WAKE_GAP_MS)) return false;
  const gapS = Math.round((now - lastHeartbeatAt) / 1000);
  markWakeDetected(now);
  // Przesunięcie śladu jest częścią detekcji: bez niego kolejna iteracja pętli (albo
  // najbliższe tyknięcie) zobaczyłaby tę samą lukę i przedłużała karencję w nieskończoność.
  lastHeartbeatAt = now;
  console.log(`[scheduler] wybudzenie po ${gapS} s przerwy — karencja ${WAKE_GRACE_MS / 1000} s przed startem runów (sieć wstaje wolniej niż scheduler)`);
  return true;
}

// Pure. Ile ms zostało do końca karencji (0 = można startować od razu).
function wakeGraceRemainingMs(wakeAt, now, graceMs = WAKE_GRACE_MS) {
  if (wakeAt === null || wakeAt === undefined) return 0;
  const since = now - wakeAt;
  // Ujemne „since" (zegar cofnięty przez NTP po pobudce) traktujemy jak koniec karencji:
  // lepiej jeden run za wcześnie niż kolejka zamrożona do czasu, aż zegar dogoni znacznik.
  if (!Number.isFinite(since) || since < 0) return 0;
  return since < graceMs ? graceMs - since : 0;
}

// Pure. Decyzja pętli: wstrzymać start runów, bo maszyna dopiero wróciła do życia.
// `wakeAt` to chwila WYBUDZENIA (wykryta luka w heartbeacie albo start po downtimie),
// świadomie NIE `last_active_at` z bazy — heartbeat nadpisuje ten znacznik zaległym
// tyknięciem w milisekundach po pobudce, więc luka znikałaby, zanim ktokolwiek ją przeczyta.
function shouldDeferAfterWake(wakeAt, now, graceMs = WAKE_GRACE_MS) {
  return wakeGraceRemainingMs(wakeAt, now, graceMs) > 0;
}

// Zapis chwili wybudzenia. `null` czyści stan (używane przez testy — wzorzec db.setDbPath).
// Idempotentne: wielokrotne wykrycie tego samego wybudzenia tylko przesuwa znacznik.
function markWakeDetected(atMs = Date.now()) {
  wakeDetectedAt = atMs;
}

function getWakeDetectedAt() {
  return wakeDetectedAt;
}

// Timer karencji. `unref()` — karencja nie może trzymać procesu przy życiu (wzorzec lib/ask.js).
function delayPromise(ms) {
  let timer = null;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

// === Sygnał nowej pracy („dzwonek") ===

// Pętla drain czeka na Promise.race([...aktywne runy, dzwonek]). Bez dzwonka re-pick
// następowałby dopiero po zakończeniu któregoś runu — inbox sync dokolejkowany o 9:01
// czekałby do 9:14 mimo wolnego slotu, czyli cała równoległość byłaby ozdobą (R1).
let newWorkSignal = null;
// Dzwonek, który zabrzmiał, gdy nikt nie czekał (np. executor zwolnił slot MIĘDZY
// startEligibleRuns a Promise.race). Bez zapamiętania sygnał by przepadł, a wolny slot
// czekałby na domknięcie czyjegoś runu — dokładnie ta cisza, przed którą broni dzwonek.
let newWorkPending = false;

function waitForNewWork() {
  if (newWorkPending) {
    newWorkPending = false;
    return Promise.resolve();
  }
  if (!newWorkSignal) {
    let resolveSignal;
    const promise = new Promise((resolve) => { resolveSignal = resolve; });
    newWorkSignal = { promise, resolve: resolveSignal };
  }
  return newWorkSignal.promise;
}

function ringNewWorkBell() {
  if (!newWorkSignal) {
    newWorkPending = true;
    return;
  }
  const signal = newWorkSignal;
  newWorkSignal = null; // po wybudzeniu kolejne czekanie dostaje ŚWIEŻY sygnał
  signal.resolve();
}

// === Queue ===

// Retry po failu — logika przeniesiona z dawnej pętli BEZ zmian semantycznych.
// Status czytamy ŚWIEŻO z DB: executeRun zapisuje wynik wyłącznie przez db.updateRun
// i NIE mutuje obiektu z getQueuedRuns() (in-memory zostałby 'queued', retry nigdy by
// nie odpaliło i ❌/R9 byłoby martwe). Okno failów = db.countRecentFailedRuns, ta sama
// definicja co executor.notifyRunOutcome — próg „będzie retry / final fail" jest jeden.
function maybeQueueRetry(run) {
  const finished = db.getRunWithPayload(run.id);
  if (!finished || finished.status !== 'failed') return;

  const job = db.getJob(run.job_id);
  if (!job || !job.max_retries || job.max_retries <= 0) return;
  if (db.countRecentFailedRuns(run.job_id, job.max_retries) > job.max_retries) return;

  db.createRun({ job_id: run.job_id, trigger_type: 'retry' });
}

// Aktywne runy dla pickera = widok executora (właściciel cyklu życia procesu — nie
// duplikujemy go) POSZERZONY o nasze runy w locie, które executor JESZCZE zna.
// Wpis oznaczony `released` (executor zwolnił go na 'exit', bo 'close' może nie przyjść
// nigdy — wnuk trzyma pipe) świadomie NIE liczy się do slotu: jego proces nie żyje,
// a trzymanie slotu do 'close' cicho obniżałoby limit współbieżności. Taki run wraca
// osobno jako finalizingJobIds (wyłączność joba na czas retry-checku).
function mergeActiveRuns(executorRuns, inFlight) {
  const byRunId = new Map();
  for (const entry of executorRuns) byRunId.set(entry.runId, { runId: entry.runId, jobId: entry.jobId });
  for (const [runId, entry] of inFlight) {
    if (entry.released) continue;
    byRunId.set(runId, { runId, jobId: entry.jobId });
  }
  return [...byRunId.values()];
}

// Joby runów w locie, których proces już zdechł, ale rozliczenie (status + retry-check) trwa.
function collectFinalizingJobIds(inFlight) {
  const jobIds = [];
  for (const [, entry] of inFlight) {
    if (entry.released) jobIds.push(entry.jobId);
  }
  return jobIds;
}

// Run, który nie doszedł nawet do zapisania wyniku, MUSI opuścić kolejkę. Bez tego zostaje
// 'queued', picker wybiera go w następnej iteracji natychmiast, a pętla drain kręci się na
// samych rozstrzygniętych obietnicach — nie oddaje kontroli do fazy timerów, więc razem
// z nią zamarza heartbeat, cron i HTTP serwera (livelock, nie pojedynczy padnięty run).
function failRunAfterCrash(run, err, ctx) {
  try {
    db.updateRun(run.id, {
      status: 'failed',
      finished_at: new Date().toISOString(),
      error_msg: `Scheduler: ${err.message}`,
    });
  } catch (dbErr) {
    // Nie da się nawet zapisać porażki (np. SQLITE_BUSY) — run zostaje w bazie 'queued',
    // więc pomijamy go do końca TEJ pętli; następne processQueue spróbuje ponownie.
    console.error(`[scheduler] run #${run.id}: nie udało się oznaczyć jako failed: ${dbErr.message}`);
    ctx.skipRunIds.add(run.id);
  }
}

function startRun(run, ctx) {
  const entry = { jobId: run.job_id, released: false, promise: null };
  entry.promise = (async () => {
    try {
      await executor.executeRun(run);
      maybeQueueRetry(run);
    } catch (err) {
      // Pad jednego runu nie może przerwać drainu ani zabić pozostałych aktywnych.
      console.error(`[scheduler] run #${run.id} zakończony błędem: ${err.message}`);
      failRunAfterCrash(run, err, ctx);
    } finally {
      ctx.inFlight.delete(run.id);
    }
  })();
  ctx.inFlight.set(run.id, entry);
}

// Budzik końca wstrzymania: kolejka nie ma innego bodźca, gdy wszystko w niej czeka na
// limit. Jeden timer naraz; unref, żeby nie trzymał procesu przy zamykaniu.
let holdTimer = null;
function armHoldTimer(untilIso) {
  if (holdTimer) return;
  // Sufit doby: setTimeout powyżej ~24,8 dnia odpala natychmiast. Wcześniejsze przebudzenie
  // tylko sprawdza bramkę i uzbraja budzik ponownie.
  const ms = Math.min(24 * 60 * 60_000, Math.max(1000, Date.parse(untilIso) - Date.now() + 1000));
  holdTimer = setTimeout(() => {
    holdTimer = null;
    processQueue().catch((err) => console.error('[scheduler] processQueue po limicie:', err.message));
  }, ms);
  if (holdTimer.unref) holdTimer.unref();
}

// I/O — cienka skorupa wokół pickera: zbiera stan, oddaje decyzję czystej funkcji, startuje.
function startEligibleRuns(ctx) {
  // Trwa aktualizacja (#11): instalator zaraz ubije proces. Nowe przebiegi zostają
  // w kolejce w bazie i ruszą po starcie nowej wersji.
  if (updater.isUpdateInProgress()) return;
  const inFlight = ctx.inFlight;
  let queued = db.getQueuedRuns().filter((run) => !ctx.skipRunIds.has(run.id));
  if (queued.length === 0) return;

  const jobsById = {};
  for (const job of db.getAllJobs()) jobsById[job.id] = job;

  // Bramka limitu konta (#9): przy wstrzymaniu przebiegi Claude czekają (jeden na rutynę)
  // albo są pomijane; budzik odpala kolejkę w chwili resetu.
  const hold = runHolds.getHold();
  if (hold) {
    const { waiting, skip } = runHolds.gateQueue(queued, jobsById, hold);
    const finishedAt = new Date().toISOString();
    // Pominięcie przez limit skleja się z poprzednim pominięciem rutyny z tego samego powodu (#10).
    for (const { run, detail } of skip) {
      db.recordSkip(run.job_id, { reason: SKIP_REASONS.limit, count: 1, from: run.queued_at || finishedAt, to: finishedAt, detail }, { replaceRunId: run.id });
    }
    const skipped = new Set(skip.map((s) => s.run.id));
    queued = queued.filter((run) => !waiting.has(run.id) && !skipped.has(run.id));
    if (waiting.size) armHoldTimer(hold.until);
    if (queued.length === 0) return;
  }

  const activeRuns = mergeActiveRuns(executor.getActiveRuns(), inFlight);
  const finalizingJobIds = collectFinalizingJobIds(inFlight);

  // Mediany liczone w JS z próbek, nie agregatem SQL (agregaty node:sqlite bywają BigInt).
  // Próbki świadomie N zapytaniami (przy dzisiejszych ~9 włączonych jobach to mikrosekundy);
  // powyżej ~30 jobów zamienić na jedno zapytanie z window function wzorem db.getRecentRunsPerJob.
  const durationsByJob = {};
  for (const jobId of new Set([...activeRuns.map((a) => a.jobId), ...queued.map((r) => r.job_id)])) {
    durationsByJob[jobId] = db.getRecentSuccessDurations(jobId, DURATION_SAMPLE_SIZE);
  }

  const picked = pickEligibleRuns({
    queued,
    jobsById,
    activeRuns,
    finalizingJobIds,
    durationsByJob,
    // Limit czytany w MOMENCIE picku (wzorzec notify-config.js) — zmiana z dashboardu
    // działa bez restartu daemona.
    maxConcurrent: readMaxConcurrent(),
  });

  for (const run of picked) startRun(run, ctx);
}

// Czy w kolejce stoi cokolwiek, na co warto czekać do końca karencji. Pytamy TYLKO gdy
// karencja trwa — na normalnej ścieżce to zapytanie w ogóle się nie wykonuje.
function hasPendingRuns(ctx) {
  return db.getQueuedRuns().some((run) => !ctx.skipRunIds.has(run.id));
}

async function processQueue() {
  // Jedna pętla naraz (współbieżne pętle mnożyłyby retry-check). Wołanie przy pracującej
  // pętli NIE jest no-opem: dzwoni dzwonkiem, więc każdy producent pracy — enqueueJob,
  // webhook w server.js — budzi drain natychmiast, zamiast czekać na koniec czyjegoś runu.
  if (queueProcessing) {
    ringNewWorkBell();
    return;
  }
  queueProcessing = true;

  const ctx = {
    // runId → { jobId, released, promise } — promise żyje tyle, co run + retry-check,
    // `released` mówi, że proces już zdechł (executor oddał slot na 'exit').
    inFlight: new Map(),
    // Runy, których nie udało się nawet rozliczyć jako failed — pomijane do końca pętli.
    skipRunIds: new Set(),
  };

  // Zwolnienie wpisu przez executora budzi pętlę NATYCHMIAST: bez tego wolny slot czekałby
  // na 'close', które przy wnuku trzymającym pipe potrafi nie przyjść nigdy.
  const stopListening = executor.onRunReleased((runId) => {
    const entry = ctx.inFlight.get(runId);
    if (!entry || entry.released) return;
    entry.released = true;
    ringNewWorkBell();
  });

  try {
    while (true) {
      // Karencja po wybudzeniu (R11) obejmuje WSZYSTKIE joby, nie tylko run_on_wake:
      // job Pulsa to w ogromnej większości spawn CLI `claude`, który i tak gada z API po
      // sieci, a ENOTFOUND nie pyta o flagę. Filtr per-job kupowałby dwie klasy w pickerze
      // za cenę zgadywania, który job „wymaga sieci" — koszt globalnej karencji to jedno
      // opóźnienie rzędu pół minuty, raz na wybudzenie.
      const now = Date.now();
      // Detekcja wybudzenia TU, a nie tylko w callbacku heartbeatu: po pobudce libuv
      // odpala zaległe timery w kolejności due-time, a cron joba `* * * * *` (inbox sync)
      // typowo wypada wcześniej niż kolejne tyknięcie — bez tego pierwszy run po pobudce
      // startowałby BEZ karencji i padał na ENOTFOUND (R11). Koszt na normalnej ścieżce
      // to jedno odejmowanie: zero await, zero zapytania do DB (R1 nienaruszone).
      noteWakeIfGap(now);
      const deferring = shouldDeferAfterWake(wakeDetectedAt, now);
      // Ścieżka bez wybudzenia jest DOKŁADNIE dzisiejsza: zero await, zero dodatkowego
      // zapytania do DB — krótki run nie może zwolnić o ani jeden tick (R1).
      if (!deferring) startEligibleRuns(ctx);

      // Czekamy na koniec karencji tylko wtedy, gdy jest po co: przy pustej kolejce pętla
      // ma się domknąć, a nie trzymać `queueProcessing` przez pół minuty.
      const waitingForGrace = deferring && hasPendingRuns(ctx);
      // Nic nie biegnie i nic nie ruszyło → kolejka wyczerpana (albo to, co w niej stoi,
      // jest zablokowane przez run spoza tej pętli — obudzi je kolejne enqueueJob).
      if (ctx.inFlight.size === 0 && !waitingForGrace) break;

      const running = [...ctx.inFlight.values()].map((entry) => entry.promise);
      // Timer karencji jest WŁASNYM bodźcem pętli: run zakolejkowany w oknie karencji
      // startuje po jej upływie także wtedy, gdy nikt już nie zadzwoni dzwonkiem.
      const graceTimer = waitingForGrace ? delayPromise(wakeGraceRemainingMs(wakeDetectedAt, now)) : null;
      try {
        await Promise.race([...running, waitForNewWork(), ...(graceTimer ? [graceTimer.promise] : [])]);
      } finally {
        // Zwolnienie idempotentne — pętla może wyjść tędy także przez wyjątek.
        if (graceTimer) graceTimer.cancel();
      }
    }
  } finally {
    stopListening();
    queueProcessing = false;
  }
}

function enqueueJob(jobId, triggerType = 'scheduled') {
  // #10: cykl z harmonogramu przy przebiegu wciąż w kolejce albo w toku nie piętrzy kolejki,
  // tylko trafia do zbiorczego wpisu pominięć. Ręczny test i webhook kolejkują zawsze.
  if (triggerType === 'scheduled' && db.hasPendingRun(jobId)) return recordBusySkip(jobId);
  const run = db.createRun({ job_id: jobId, trigger_type: triggerType });
  // processQueue albo startuje pętlę, albo — gdy już biegnie — dzwoni dzwonkiem (R1).
  processQueue().catch((err) => console.error('[scheduler] processQueue:', err.message));
  return run;
}

function recordBusySkip(jobId) {
  const now = new Date().toISOString();
  const hold = runHolds.getHold();
  const job = db.getJob(jobId);
  // Przy wstrzymaniu poprzedni przebieg rutyny Claude czeka na limit, a nie „trwa”.
  const waitsForLimit = hold && job && (job.job_type || 'claude') === 'claude';
  const entry = waitsForLimit
    ? { reason: SKIP_REASONS.limit, count: 1, from: now, to: now, detail: `do ${runHolds.untilLabel(hold.until)}` }
    : { reason: SKIP_REASONS.busy, count: 1, from: now, to: now };
  return db.recordSkip(jobId, entry);
}

// === Cron scheduling ===

// Zagrożenie #19: skok zegara (cofnięty, potem korekta) potrafi odpalić ten sam cykl
// wielokrotnie. Minimalny odstęp między odpaleniami jednej rutyny liczymy zegarem
// monotonicznym — nie zależy od czasu ściennego. Cron ma rozdzielczość minuty, więc pół
// minuty nigdy nie zjada prawdziwego cyklu.
const MIN_FIRE_GAP_MS = 30_000;
const lastFiredAt = new Map();

// Pure: czy odpalić cykl rutyny przy danym odczycie zegara monotonicznego.
function shouldFire(lastMono, nowMono, minGapMs = MIN_FIRE_GAP_MS) {
  return lastMono === undefined || nowMono - lastMono >= minGapMs;
}

function fireScheduled(jobId, nowMono = performance.now()) {
  if (!shouldFire(lastFiredAt.get(jobId), nowMono)) {
    console.warn(`[scheduler] rutyna ${jobId}: drugie odpalenie w ${MIN_FIRE_GAP_MS / 1000} s — skok zegara, pomijam`);
    return null;
  }
  // Znacznik PRZED kolejką: rutyna padająca przy przygotowaniu nie odpala się co tyknięcie.
  lastFiredAt.set(jobId, nowMono);
  try {
    return enqueueJob(jobId, 'scheduled');
  } catch (err) {
    // #18: pad jednej rutyny (np. SQLITE_BUSY) nie zatrzymuje pozostałych ani jej timera.
    console.error(`[scheduler] rutyna ${jobId}: nie udało się zakolejkować: ${err.message}`);
    return null;
  }
}

function scheduleJob(job) {
  // Remove existing if re-scheduling
  unscheduleJob(job.id);

  if (!job.enabled || !job.cron_expr) return;

  try {
    const cronJob = new Cron(job.cron_expr, {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // Zagrożenie #18: wyjątek w callbacku nie może zatrzymać timera rutyny.
      catch: (err) => console.error(`[scheduler] rutyna ${job.id}: tyknięcie crona: ${err.message}`),
    }, () => fireScheduled(job.id));

    activeJobs.set(job.id, cronJob);
  } catch (err) {
    console.error(`[scheduler] Invalid cron for job ${job.id} "${job.name}": ${err.message}`);
  }
}

function unscheduleJob(jobId) {
  const existing = activeJobs.get(jobId);
  if (existing) {
    existing.stop();
    activeJobs.delete(jobId);
  }
}

function getNextRun(jobId) {
  const cronJob = activeJobs.get(jobId);
  if (!cronJob) return null;
  const next = cronJob.nextRun();
  return next ? next.toISOString() : null;
}

// === Missed job detection ===

// Pure: zwraca id-ki jobów przegapionych podczas downtime'u [lastActive, now).
// Bez I/O i bez new Date() — now/lastActive/timezone wchodzą argumentami, by była unit-testowalna.
// Strefa MUSI być ta sama co w scheduleJob, inaczej granica okna cyklu się rozjeżdża (bug R3).
function computeMissedJobs(jobs, lastActive, now, timezone) {
  return planMissedJobs(jobs, lastActive, now, timezone)
    .filter(({ plan }) => plan.enqueueWake)
    .map(({ job }) => job.id);
}

// Pure: plan dla każdej włączonej rutyny z harmonogramem — czy odpalić ostatni zaległy cykl
// i jaki wpis pominięć zapisać za resztę (#10). Liczenie cykli: lib/skipped-runs.js.
function planMissedJobs(jobs, lastActive, now, timezone, { forceWake = false } = {}) {
  const plans = [];
  for (const job of jobs) {
    if (!job.enabled || !job.cron_expr) continue;
    const plan = planMissed(job, countMissedRuns(job.cron_expr, lastActive, now, timezone), { forceWake });
    if (plan.enqueueWake || plan.skip) plans.push({ job, plan });
  }
  return plans;
}

function detectMissedJobs({ forceWake = false } = {}) {
  const lastActive = db.getState('last_active_at');
  if (!lastActive) return;

  const lastDate = new Date(lastActive);
  const now = new Date();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const jobs = db.getAllJobs();

  // Wpis pominięć PRZED przebiegiem po starcie: Historia czyta je w kolejności zdarzeń.
  for (const { job, plan } of planMissedJobs(jobs, lastDate, now, timezone, { forceWake })) {
    if (plan.skip) db.recordSkip(job.id, plan.skip);
    // Przebieg już w kolejce (dokończenie po restarcie #17, cykl sprzed wyłączenia) JEST
    // tym zaległym cyklem — drugi zrobiłby tę samą pracę dwa razy.
    if (plan.enqueueWake && !db.hasPendingRun(job.id, { ignoreWebhooks: true })) {
      console.log(`[scheduler] Missed job detected: ${job.id} — enqueueing`);
      enqueueJob(job.id, 'wake');
    }
  }
}

// === Heartbeat ===

// Odcisk TEGO procesu w state — wykrywanie DRUGIEGO żywego schedulera na tej samej bazie.
// Incydent 07.08: zabłąkany `server.js` (leftover po testach) żył 26 h z własnym schedulerem;
// bez portu jest niewykrywalny z zewnątrz, a gdyby wskazywał produkcyjną bazę, dublowałby
// joby (inbox sync co minutę × 2 = ta sama klasa awarii co konflikt ról). Mechanizm: każdy
// proces pisze swój odcisk przy heartbeacie; jeśli przy tyknięciu w state siedzi CUDZY odcisk,
// to ktoś inny nadpisał go między naszymi tyknięciami — czyli żyje i tyka w tę samą bazę.
// Świadomie NIE fail-fast: po legalnym restarcie (updater: kill → start w 2 s) w state
// zostaje odcisk martwego poprzednika i wyjście na jego widok zabiłoby każdy restart.
// Martwy proces nie pisze — więc dopiero PONOWNE pojawienie się cudzego odcisku po naszym
// zapisie dowodzi żywego intruza.
const INSTANCE_ID = `${process.pid}:${Date.now()}`;
const INSTANCE_STATE_KEY = 'scheduler_instance';

// Czysta decyzja (testowalna bez timerów): czy odcisk zastany w state dowodzi obcego
// ŻYWEGO schedulera. Obcy = inny niż nasz; żywy = pojawił się PO naszym ostatnim zapisie
// (my pisaliśmy ostatni, więc każda zmiana wartości to cudza ręka).
function isForeignSchedulerAlive({ stored, mine }) {
  return typeof stored === 'string' && stored !== '' && stored !== mine;
}

function noteForeignScheduler(stored) {
  console.error(
    `[scheduler] 🔴 DRUGI scheduler pisze do tej samej bazy (odcisk "${stored}", mój "${INSTANCE_ID}") — ` +
      'dwa procesy server.js dublują joby! Znajdź i ubij zabłąkany proces: ' +
      '`ps aux | grep server.js` (macOS/Linux) albo Get-CimInstance Win32_Process (Windows).'
  );
}

function startHeartbeat() {
  lastHeartbeatAt = Date.now();
  db.setState('last_active_at', new Date().toISOString());
  // Pierwszy zapis odcisku BEZ sprawdzania zastanej wartości — to może być ślad legalnie
  // ubitego poprzednika (restart, aktualizacja). Wykrywamy dopiero od drugiego tyknięcia.
  db.setState(INSTANCE_STATE_KEY, INSTANCE_ID);
  heartbeatInterval = setInterval(() => {
    // Wyjątek w callbacku timera (np. SQLITE_BUSY) ubiłby cały proces.
    try {
      heartbeatTick();
    } catch (err) {
      console.error(`[scheduler] heartbeat: ${err.message}`);
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function heartbeatTick() {
  const now = Date.now();
  // Luka wall-clock MIĘDZY TYKNIĘCIAMI to jedyny wiarygodny ślad snu przy żyjącym
  // procesie. Znacznik z DB go nie pokaże: po pobudce Node odpala zaległy callback
  // natychmiast i nadpisuje last_active_at świeżą wartością — luka zniknęłaby, zanim
  // ktokolwiek zdąży ją przeczytać (dokładnie ten sam mechanizm, na którym stoi
  // startSleepAwareTimeout w executorze).
  noteWakeIfGap(now);
  lastHeartbeatAt = now;
  db.setState('last_active_at', new Date(now).toISOString());
  const stored = db.getState(INSTANCE_STATE_KEY);
  if (isForeignSchedulerAlive({ stored, mine: INSTANCE_ID })) noteForeignScheduler(stored);
  db.setState(INSTANCE_STATE_KEY, INSTANCE_ID);
  kickQueue();
}

// Kolejka, na którą nikt nie dzwoni, stoi: po nieudanej aktualizacji (starty były
// wstrzymane), po śnie dłuższym niż budzik limitu (timer liczy czas bez snu) i po starcie
// z przebiegami sprzed restartu. Pętla sama się domyka, gdy nie ma czego startować.
function kickQueue() {
  if (!db.hasQueuedRuns()) return;
  processQueue().catch((err) => console.error('[scheduler] processQueue:', err.message));
}

function stopHeartbeat() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  // Po ponownym starcie luka „od ostatniego tyknięcia sprzed stopu" nie jest snem maszyny.
  lastHeartbeatAt = null;
}

// Restart daemona po długiej przerwie to też powrót do życia: po reboocie maszyny (Mac, VPS)
// sieć wstaje razem z nami, więc pierwszy run musi dostać tę samą karencję co po wybudzeniu.
// MUSI być wołane PRZED startHeartbeat — heartbeat nadpisuje last_active_at przy pierwszym
// wywołaniu, więc po nim ślad downtime'u już nie istnieje.
function detectWakeFromDowntime(now = Date.now()) {
  const lastActive = db.getState('last_active_at');
  if (!lastActive) return;

  const lastMs = Date.parse(lastActive);
  // Ten sam próg co heartbeat: `last_active_at` jest zapisywane właśnie tyknięciem
  // heartbeatu, więc zwykły restart serwisu zostawia lukę „ile zostało do tyknięcia
  // + czas startu" — przy progu równym okresowi każdy redeploy udawałby wybudzenie.
  if (!Number.isFinite(lastMs) || !isWakeGap(lastMs, now, WAKE_GAP_MS)) return;

  markWakeDetected(now);
  console.log(`[scheduler] start po ${Math.round((now - lastMs) / 1000)} s przerwy — karencja ${WAKE_GRACE_MS / 1000} s przed startem runów`);
}

// === Retention — czyść stare successful runy script-jobów (zapobiega puchnięciu DB przy job co min) ===

let retentionInterval = null;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000; // co godzinę
const RETENTION_OLDER_THAN_HOURS = 24;

function runRetention() {
  try {
    const deleted = db.deleteOldRoutineRuns(RETENTION_OLDER_THAN_HOURS);
    if (deleted > 0) {
      console.log(`[retention] usunięto ${deleted} starych success runs script-jobów (> ${RETENTION_OLDER_THAN_HOURS}h)`);
    }
  } catch (err) {
    console.error('[retention] błąd:', err.message);
  }
}

function startRetention() {
  runRetention();
  retentionInterval = setInterval(runRetention, RETENTION_INTERVAL_MS);
}

function stopRetention() {
  if (retentionInterval) {
    clearInterval(retentionInterval);
    retentionInterval = null;
  }
}

// === Init ===

function start() {
  // Karencja PRZED detekcją przegapionych: to właśnie te joby (run_on_wake) lądują
  // w kolejce jako pierwsze po pobudce i to one padały na ENOTFOUND (R11).
  detectWakeFromDowntime();

  // Detect missed jobs from downtime. Krótki restart aktualizacji (#11, ≤ 30 min): cykle
  // z jego okna odpalają raz niezależnie od run_on_wake — to nie było „wyłączenie”.
  const { isShort } = idleUpdate.takeRestartHold();
  detectMissedJobs({ forceWake: isShort });

  // Schedule all enabled jobs
  const jobs = db.getAllJobs();
  for (const job of jobs) {
    scheduleJob(job);
  }

  startHeartbeat();
  startRetention();
  kickQueue();
  console.log(`[scheduler] Started with ${activeJobs.size} active jobs`);
}

function stop() {
  for (const [id] of activeJobs) {
    unscheduleJob(id);
  }
  stopHeartbeat();
  stopRetention();
}

function rescheduleAll() {
  for (const [id] of activeJobs) {
    unscheduleJob(id);
  }
  const jobs = db.getAllJobs();
  for (const job of jobs) {
    scheduleJob(job);
  }
}

module.exports = {
  start,
  stop,
  scheduleJob,
  unscheduleJob,
  enqueueJob,
  getNextRun,
  rescheduleAll,
  processQueue,
  computeMissedJobs,
  planMissedJobs,
  shouldFire,
  fireScheduled,
  isForeignSchedulerAlive,
  classifyJob,
  shouldDeferAfterWake,
  wakeGraceRemainingMs,
  isWakeGap,
  markWakeDetected,
  getWakeDetectedAt,
  WAKE_GRACE_MS,
  WAKE_GAP_MS,
  pickEligibleRuns,
  resolveMaxConcurrent,
  readMaxConcurrent,
  sanitizeMaxConcurrent,
  FAST_THRESHOLD_MS,
  DEFAULT_MAX_CONCURRENT,
  MAX_CONCURRENT_CEILING,
  MAX_CONCURRENT_STATE_KEY,
};
