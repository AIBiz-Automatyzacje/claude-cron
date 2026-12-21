// Pominięte przebiegi jako jeden zbiorczy wpis (#10, wzór: OpenBot 769e1bccd).
// Trzy powody: Puls nie działał o zaplanowanej porze, poprzedni przebieg jeszcze trwa,
// limit konta.
// Pominięcie skleja się wyłącznie z BEZPOŚREDNIO poprzednim wpisem tej rutyny, gdy ma
// ten sam powód — po każdym prawdziwym przebiegu zaczyna się nowy wpis, więc Historia
// pokazuje „4 pominięte między 14:00 a 15:30”, a nie ciąg czterech identycznych wierszy.

const { createTermCron } = require('./cron-terms');

const SKIP_REASONS = Object.freeze({
  offline: 'offline',
  busy: 'busy',
  limit: 'limit',
});

const REASON_TEXT = {
  // Nie „komputer był wyłączony”: luka w heartbeacie to też uśpienie albo zatrzymany
  // proces przy włączonym komputerze (OpenBot wycofał ten tekst) — piszemy tylko, co wiemy.
  offline: 'nie uruchomiono o zaplanowanej porze',
  busy: 'poprzedni przebieg jeszcze trwa',
  limit: 'limit konta',
};

// Bezpiecznik pętli liczenia: rutyna co minutę przez 2 miesiące wyłączenia to ~86 tys.
// cykli; powyżej liczba w Historii i tak nic nie mówi, a pętla nie może zamrozić startu.
const MISSED_COUNT_CAP = 100_000;

function plural(n, one, few, many) {
  if (n === 1) return one;
  const mod10 = n % 10;
  const mod100 = n % 100;
  return mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
}

// „Pominięty: nie uruchomiono o zaplanowanej porze” / „Pominięte 4 przebiegi: limit konta do 15:00”.
function describeSkip({ reason, count, detail = '' }) {
  const why = `${REASON_TEXT[reason] || reason}${detail ? ` ${detail}` : ''}`;
  if (count <= 1) return `Pominięty: ${why}`;
  return `Pominięte ${count} ${plural(count, 'przebieg', 'przebiegi', 'przebiegów')}: ${why}`;
}

// Pure: sklejenie z poprzednim wpisem rutyny albo nowy wpis.
// previous — najnowszy wcześniejszy przebieg tej rutyny (albo null);
// entry — { reason, count, from, to, detail } (from/to: ISO).
function mergeSkip(previous, entry) {
  const count = Math.max(1, entry.count || 1);
  if (previous && previous.status === 'skipped' && previous.skip_reason === entry.reason) {
    const total = (previous.skip_count || 1) + count;
    return {
      action: 'merge',
      runId: previous.id,
      fields: { skip_count: total, finished_at: entry.to, error_msg: describeSkip({ reason: entry.reason, count: total, detail: entry.detail }) },
    };
  }
  return {
    action: 'create',
    fields: {
      status: 'skipped',
      skip_reason: entry.reason,
      skip_count: count,
      // queued_at = początek okna pominięć, finished_at = koniec. started_at zostaje puste:
      // przebieg nie ruszył, więc nie ma czasu trwania.
      queued_at: entry.from || entry.to,
      finished_at: entry.to,
      error_msg: describeSkip({ reason: entry.reason, count, detail: entry.detail }),
    },
  };
}

// Pure: cykle crona w oknie [lastActive, now). Zwraca { count, first, last, beforeLast }
// (Date albo null) — beforeLast potrzebny, gdy ostatni cykl i tak odpali po starcie.
function countMissedRuns(cronExpr, lastActive, now, timezone, cap = MISSED_COUNT_CAP) {
  const empty = { count: 0, first: null, last: null, beforeLast: null };
  let cron;
  try {
    cron = createTermCron(cronExpr, timezone);
  } catch {
    return empty;
  }
  let count = 0;
  let first = null;
  let last = null;
  let beforeLast = null;
  let at = cron.nextRun(lastActive);
  while (at && at < now && count < cap) {
    count++;
    if (!first) first = at;
    beforeLast = last;
    last = at;
    at = cron.nextRun(at);
  }
  return count ? { count, first, last, beforeLast } : empty;
}

// Pure: co zrobić z rutyną po wyłączeniu. run_on_wake = ostatni cykl odpala po starcie,
// wcześniejsze idą do wpisu pominięć; bez run_on_wake pominięte są wszystkie.
// forceWake: krótki restart przy aktualizacji (#11) — cykl z jego okna odpala raz zawsze.
function planMissed(job, missed, { forceWake = false } = {}) {
  if (!missed.count) return { enqueueWake: false, skip: null };
  const runOnWake = forceWake || Boolean(job.run_on_wake);
  const skipCount = runOnWake ? missed.count - 1 : missed.count;
  const to = runOnWake ? missed.beforeLast : missed.last;
  return {
    enqueueWake: runOnWake,
    skip: skipCount > 0
      ? { reason: SKIP_REASONS.offline, count: skipCount, from: missed.first.toISOString(), to: to.toISOString() }
      : null,
  };
}

module.exports = { SKIP_REASONS, describeSkip, mergeSkip, countMissedRuns, planMissed, MISSED_COUNT_CAP };
