// Wstrzymanie przebiegów po limicie konta (plan 2.0, #9). Jedna bramka dla każdego
// wejścia: cron, webhook, zaległe po wybudzeniu i wznowienia przechodzą tędy; ręczny
// „Uruchom test” ją omija (użytkownik świadomie sprawdza, czy już można).
//
// Wstrzymanie trzymamy w `state` (przetrwa restart). Kończy się po `until` albo wcześniej —
// tylko na dowód: przebieg Claude, który ZACZĄŁ SIĘ po wstrzymaniu i przeszedł. Przebieg
// rozpoczęty przed limitem, który akurat się skończył, niczego nie dowodzi.

const db = require('./db');
const { mergeWindows } = require('./account-limit');

const HOLD_STATE_KEY = 'limit_hold';
const LIMITS_STATE_KEY = 'account_limits';
const BYPASS_TRIGGERS = new Set(['manual']);

function readJson(key) {
  const raw = db.getState(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Pure: czy wstrzymanie trwa w chwili `now`.
function isHoldActive(hold, now) {
  return Boolean(hold && hold.until && Date.parse(hold.until) > now.getTime());
}

function getHold(now = new Date()) {
  const hold = readJson(HOLD_STATE_KEY);
  return isHoldActive(hold, now) ? hold : null;
}

// Kilka przebiegów może trafić limit naraz — wstrzymanie trwa do najpóźniejszego resetu,
// a `since` zostaje z pierwszego trafienia (od niego liczy się dowód zwolnienia).
function setHold({ until, now = new Date() }) {
  const current = getHold(now);
  const next = {
    since: current ? current.since : now.toISOString(),
    until: current && Date.parse(current.until) > until.getTime() ? current.until : until.toISOString(),
  };
  db.setState(HOLD_STATE_KEY, JSON.stringify(next));
  return next;
}

function clearHold() {
  db.setState(HOLD_STATE_KEY, '');
}

// Zwolnienie na dowód: udany przebieg Claude rozpoczęty po początku wstrzymania.
function releaseOnProof(run, status, now = new Date()) {
  const hold = getHold(now);
  if (!hold || (status !== 'success' && status !== 'quiet')) return false;
  if (!run.started_at || Date.parse(run.started_at) <= Date.parse(hold.since)) return false;
  clearHold();
  return true;
}

function isClaudeJob(job) {
  return !job || (job.job_type || 'claude') !== 'script';
}

// Pure: decyzja bramki dla kolejki przy aktywnym wstrzymaniu. Zwraca { waiting: Set(runId),
// skip: [{ run, reason }] }. Polityka 'skip' pomija przebieg; 'wait' zostawia go w kolejce,
// ale tylko jeden na rutynę — kolejne terminy crona w czasie czekania są pomijane.
// „15:00” — godzina końca wstrzymania w czasie lokalnym serwera (tym samym co cron).
function untilLabel(iso) {
  const until = new Date(iso);
  return `${until.getHours()}:${String(until.getMinutes()).padStart(2, '0')}`;
}

function gateQueue(queued, jobsById, hold) {
  const waiting = new Set();
  const skip = [];
  if (!hold) return { waiting, skip };
  const label = untilLabel(hold.until);
  const waitingJobs = new Set();
  for (const run of [...queued].sort((a, b) => a.id - b.id)) {
    const job = jobsById[run.job_id];
    if (BYPASS_TRIGGERS.has(run.trigger_type) || !isClaudeJob(job)) continue;
    if (job && job.limit_policy === 'skip') {
      skip.push({ run, reason: `Pominięty: limit konta do ${label}`, detail: `do ${label}` });
    } else if (waitingJobs.has(run.job_id)) {
      skip.push({ run, reason: `Pominięty: rutyna już czeka na limit konta do ${label}`, detail: `do ${label}` });
    } else {
      waitingJobs.add(run.job_id);
      waiting.add(run.id);
    }
  }
  return { waiting, skip };
}

// Ostatni odczyt okien limitu (5 h, tydzień, per model) — pula wspólna dla konta (#15).
function recordLimits(rateLimits, now = new Date()) {
  if (!rateLimits || !rateLimits.length) return;
  const next = mergeWindows(readJson(LIMITS_STATE_KEY), rateLimits, now);
  if (next) db.setState(LIMITS_STATE_KEY, JSON.stringify(next));
}

function getLimits() {
  return readJson(LIMITS_STATE_KEY);
}

module.exports = {
  HOLD_STATE_KEY, LIMITS_STATE_KEY,
  isHoldActive, getHold, setHold, clearHold, releaseOnProof, gateQueue, untilLabel, recordLimits, getLimits,
};
