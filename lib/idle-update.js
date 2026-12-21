// Aktualizacja w przerwie (#11, wzór: OpenBot idle-restart.ts i jego odwrócenie bc2c408d8).
//
// Czekanie na przerwę NIE wstrzymuje rutyn — przy ciągłej pracy żadna by nie ruszyła.
// Przerwa = brak trwającego przebiegu (jak Rerun f7c1d639). Po 10 minutach bez przerwy
// rezygnujemy i próbujemy przy następnym sprawdzeniu; człowiek ma „Zrestartuj teraz”
// (zwykły POST /api/update). Wstrzymanie zaczyna się dopiero przy restarcie: zapis
// `restart_hold` w state, scheduler nie startuje nowych przebiegów, a po starcie cykle
// z okna restartu (≤ 30 min) odpalają raz — dłuższa przerwa idzie polityką przegapionych.
//
// Serwer na Linuksie aktualizuje nocny cron (scripts/aktualizuj-serwer.mjs) z własnym
// czekaniem na przerwę, więc tu działa tylko na macOS i Windows.

const db = require('./db');

const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const IDLE_WAIT_MS = 10 * 60_000;
const IDLE_POLL_MS = 30_000;
const RESTART_HOLD_KEY = 'restart_hold';
// Restart dłuższy niż to nie jest „chwilą na aktualizację”, tylko wyłączeniem.
const RESTART_CATCH_UP_MS = 30 * 60_000;

const PHASES = Object.freeze({ idle: 'idle', waiting: 'waiting', gaveUp: 'gave_up', restarting: 'restarting' });

// Pure: następny krok automatu. state = { phase, since }, info = wynik checkForUpdate
// (albo null, gdy w tym kroku nie sprawdzaliśmy), runningCount = trwające przebiegi.
function decideIdleStep({ state, info, runningCount, now, waitMs = IDLE_WAIT_MS }) {
  // Zastany `restarting` po nieudanym instalatorze zdejmuje tick (isInProgress) — tutaj
  // oznacza wyłącznie trwającą podmianę.
  if (state.phase === PHASES.restarting) return { action: 'none' };
  if (state.phase !== PHASES.waiting) {
    // Sam z siebie Puls instaluje tylko wersję, która NA PEWNO jest nowsza od zainstalowanej.
    // Gałąź rozjechana, beta nowsza od stable albo nieudane porównanie = decyzja człowieka.
    if (!info || !info.can_update || info.relation !== 'ahead') return { action: 'none' };
    return runningCount === 0 ? { action: 'update', revision: info.remote_revision } : { action: 'wait', revision: info.remote_revision };
  }
  if (runningCount === 0) return { action: 'update', revision: state.revision };
  if (now - state.since >= waitMs) return { action: 'give-up' };
  return { action: 'none' };
}

// Pure: czy cykle z okna restartu odpalić raz mimo braku run_on_wake.
function isShortRestart(hold, now, maxMs = RESTART_CATCH_UP_MS) {
  if (!hold || !hold.since) return false;
  const since = Date.parse(hold.since);
  return Number.isFinite(since) && now - since >= 0 && now - since <= maxMs;
}

function readRestartHold() {
  const raw = db.getState(RESTART_HOLD_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[idle-update] nieczytelny ${RESTART_HOLD_KEY}: ${err.message}`);
    return null;
  }
}

function markRestart(now = new Date()) {
  db.setState(RESTART_HOLD_KEY, JSON.stringify({ since: now.toISOString() }));
}

// Zdejmuje znacznik restartu i mówi, czy restart był krótki. Woła scheduler przy starcie.
function takeRestartHold(now = Date.now()) {
  const hold = readRestartHold();
  if (hold) db.setState(RESTART_HOLD_KEY, '');
  return { hold, isShort: isShortRestart(hold, now) };
}

// Start aktualizacji ze znacznikiem restartu. Znacznik PRZED spawnem: instalator ubija
// proces, a scheduler od tej chwili nie startuje nowych przebiegów.
function startWithHold(start, args) {
  markRestart();
  const out = start(args);
  if (!out.ok) db.setState(RESTART_HOLD_KEY, '');
  return out;
}

function createIdleUpdater({ check, start, runningCount, isInProgress = () => true, now = Date.now, log = console.log, waitMs = IDLE_WAIT_MS }) {
  let state = { phase: PHASES.idle, since: null, revision: null, lastError: '' };

  async function tick({ withCheck }) {
    // Instalator padł, a my wciąż żyjemy: bez powrotu do `idle` automat nie sprawdziłby
    // niczego do restartu, a znacznik udawałby, że restart właśnie trwa.
    if (state.phase === PHASES.restarting && !isInProgress()) {
      db.setState(RESTART_HOLD_KEY, '');
      state = { phase: PHASES.idle, since: null, revision: null, lastError: 'aktualizacja się nie powiodła — spróbuję przy następnym sprawdzeniu' };
      log(`[idle-update] ${state.lastError}`);
    }
    let info = null;
    if (withCheck && state.phase !== PHASES.waiting) {
      try {
        info = await check();
      } catch (err) {
        state = { ...state, lastError: err.message };
        log(`[idle-update] sprawdzenie aktualizacji: ${err.message}`);
        return state;
      }
    }
    const step = decideIdleStep({ state, info, runningCount: runningCount(), now: now(), waitMs });
    if (step.action === 'wait') {
      state = { phase: PHASES.waiting, since: now(), revision: step.revision, lastError: '' };
      log('[idle-update] jest aktualizacja — czekam na przerwę między przebiegami');
    } else if (step.action === 'give-up') {
      state = { phase: PHASES.gaveUp, since: now(), revision: null, lastError: '' };
      log(`[idle-update] brak przerwy przez ${Math.round(waitMs / 60_000)} min — spróbuję przy następnym sprawdzeniu`);
    } else if (step.action === 'update') {
      const out = startWithHold(start, { revision: step.revision });
      state = out.ok
        ? { phase: PHASES.restarting, since: now(), revision: step.revision, lastError: '' }
        : { phase: PHASES.idle, since: null, revision: null, lastError: out.error || 'aktualizacja nie ruszyła' };
    }
    return state;
  }

  return {
    tick,
    status: () => ({ phase: state.phase, since: state.since ? new Date(state.since).toISOString() : null, revision: state.revision, last_error: state.lastError }),
  };
}

module.exports = {
  PHASES, AUTO_CHECK_INTERVAL_MS, IDLE_POLL_MS, IDLE_WAIT_MS, RESTART_CATCH_UP_MS,
  decideIdleStep, isShortRestart, takeRestartHold, readRestartHold, markRestart, startWithHold, createIdleUpdater,
};

// === Uruchomienie w procesie serwera ===

let runner = null;

// Domyślnie włączone na macOS i Windows; CLAUDE_CRON_AUTO_UPDATE=0 wyłącza (instancja
// deweloperska z scripts/dev/test-instance.sh nie może sama przełączać gałęzi worktree).
function isAutoUpdateEnabled({ platform = process.platform, env = process.env } = {}) {
  if (env.CLAUDE_CRON_AUTO_UPDATE === '0') return false;
  return platform === 'darwin' || platform === 'win32';
}

function startIdleUpdates({ updater, executor, firstCheckMs = 5 * 60_000 } = {}) {
  if (runner || !isAutoUpdateEnabled()) return null;
  runner = createIdleUpdater({
    check: () => updater.checkForUpdate(),
    start: (args) => updater.startUpdate(args),
    runningCount: () => executor.getActiveRuns().length,
    isInProgress: () => updater.isUpdateInProgress(),
  });
  const safeTick = (withCheck) => runner.tick({ withCheck }).catch((err) => console.error(`[idle-update] ${err.message}`));
  const first = setTimeout(() => safeTick(true), firstCheckMs);
  const checkTimer = setInterval(() => safeTick(true), AUTO_CHECK_INTERVAL_MS);
  // Częsty krok bez sprawdzania GitHuba: „czy już przerwa” w fazie czekania i „czy
  // instalator nie padł” po starcie aktualizacji.
  const pollTimer = setInterval(() => {
    if ([PHASES.waiting, PHASES.restarting].includes(runner.status().phase)) safeTick(false);
  }, IDLE_POLL_MS);
  for (const t of [first, checkTimer, pollTimer]) t.unref();
  return runner;
}

function getIdleUpdateStatus() {
  return { enabled: isAutoUpdateEnabled(), ...(runner ? runner.status() : { phase: PHASES.idle, since: null, revision: null, last_error: '' }) };
}

module.exports.isAutoUpdateEnabled = isAutoUpdateEnabled;
module.exports.startIdleUpdates = startIdleUpdates;
module.exports.getIdleUpdateStatus = getIdleUpdateStatus;
