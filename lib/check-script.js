// Skrypt sprawdzający przed zaplanowanym przebiegiem (#16, wzór: OpenBot 66ec3741f).
// Rutyna Claude może mieć krótki skrypt Node; gdy jego ostatnia linia to
// {"wakeAgent": false}, przebieg kończy się bez modelu jako cichy wpis — rutyna
// „sprawdź skrzynkę co 15 minut” nie zużywa limitu konta na „nic nowego”.
// Każdy inny wynik (błąd, przekroczony czas, inny JSON, brak skryptu) = przebieg normalny:
// zepsuty skrypt nie może po cichu wyłączyć rutyny.

const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

// Krótki z założenia: to ma być tanie sprawdzenie, nie druga rutyna.
const CHECK_SCRIPT_TIMEOUT_MS = 60_000;
// Wyjście skryptu trzymamy tylko do decyzji i podglądu w Historii.
const CHECK_OUTPUT_MAX = 16 * 1024;
// Ile czekamy na wyjście ubitego skryptu, zanim decyzja zapadnie bez niego.
const KILL_GRACE_MS = 2000;

// Tylko przebiegi z harmonogramu. Ręczny test ma pokazać prawdziwy przebieg, webhook
// niesie własny powód do pracy, ponowienie i wznowienie po limicie już raz przeszły
// sprawdzenie (albo wznawiają przerwaną rozmowę).
function shouldRunCheck(job, run) {
  if (!job || (job.job_type || 'claude') !== 'claude') return false;
  if (!job.check_script || !String(job.check_script).trim()) return false;
  if (!run || run.trigger_type !== 'scheduled') return false;
  return !run.resume_session;
}

// Decyzja z wyjścia: ostatnia niepusta linia musi być obiektem JSON z wakeAgent === false.
// Kod wyjścia ≠ 0 zawsze budzi agenta (skrypt mógł paść w połowie, zanim coś sprawdził).
function parseCheckDecision(stdout, code) {
  if (code !== 0) return { wake: true, reason: `skrypt zakończył się kodem ${code}` };
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return { wake: true, reason: 'brak decyzji w wyjściu' };
  let value;
  try {
    value = JSON.parse(last);
  } catch {
    return { wake: true, reason: 'ostatnia linia to nie JSON' };
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && value.wakeAgent === false) {
    return { wake: false, reason: 'skrypt: nic nowego' };
  }
  return { wake: true, reason: 'skrypt budzi agenta' };
}

function capOutput(text) {
  return text.length > CHECK_OUTPUT_MAX ? text.slice(-CHECK_OUTPUT_MAX) : text;
}

// Uruchamia skrypt tą samą ścieżką co job_type 'script' (Node Pulsa + ścieżka, cwd = workspace).
// Nigdy nie odrzuca: każdy pad to { wake: true } z powodem. onSpawn dostaje proces, żeby
// executor mógł go ubić przyciskiem „Przerwij”.
function runCheckScript({ script, cwd, env = process.env, timeoutMs = CHECK_SCRIPT_TIMEOUT_MS, spawnFn = spawn, onSpawn = () => {} }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: capOutput(stdout), stderr: capOutput(stderr), ...result });
    };

    let proc;
    try {
      proc = spawnFn(process.execPath, [String(script).trim()], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ wake: true, reason: `nie udało się uruchomić skryptu: ${err.message}`, stdout: '', stderr: '', code: null, timedOut: false });
      return;
    }
    onSpawn(proc);

    const timeoutResult = () => ({ wake: true, reason: `skrypt przekroczył ${Math.round(timeoutMs / 1000)} s`, code: null, timedOut: true });
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
      // Czekamy na 'exit', żeby proces zwolnił katalog roboczy (Windows: EBUSY), ale nie
      // dłużej niż karencja — 'close' może nie przyjść, gdy wnuk trzyma pipe.
      setTimeout(() => finish(timeoutResult()), KILL_GRACE_MS).unref();
    }, timeoutMs);
    timer.unref();
    // Skrypt skończył, ale wnuk trzyma pipe → 'close' nie przyjdzie: decyzja z tego, co jest.
    proc.on('exit', (code) => {
      if (timedOut) return finish(timeoutResult());
      setTimeout(() => finish({ ...parseCheckDecision(stdout, code), code, timedOut: false }), KILL_GRACE_MS).unref();
      return undefined;
    });

    const out = new StringDecoder('utf8');
    const errOut = new StringDecoder('utf8');
    proc.stdout.on('data', (c) => { stdout = capOutput(stdout + out.write(c)); });
    proc.stderr.on('data', (c) => { stderr = capOutput(stderr + errOut.write(c)); });
    proc.on('error', (err) => finish({ wake: true, reason: `nie udało się uruchomić skryptu: ${err.message}`, code: null, timedOut }));
    proc.on('close', (code) => finish(timedOut ? timeoutResult() : { ...parseCheckDecision(stdout, code), code, timedOut: false }));
  });
}

module.exports = { shouldRunCheck, parseCheckDecision, runCheckScript, CHECK_SCRIPT_TIMEOUT_MS };
