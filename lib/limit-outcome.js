// Co zrobić z przebiegiem po końcu procesu, gdy w grę wchodzi limit konta (#9). Czysta
// funkcja: executor ją woła i wykonuje decyzję (zapis, wstrzymanie, powiadomienie).

const { detectLimit } = require('./account-limit');

// Prompt wznowienia: rozmowa jest ta sama (`--resume`), więc wystarczy powiedzieć, że
// limit minął — powtórzenie instrukcji kazałoby agentowi zacząć od nowa.
const LIMIT_RESUME_PROMPT = 'Limit konta się zresetował. Dokończ zadanie przerwane przez limit. Nie powtarzaj tego, co już zrobione.';

function timeLabel(date) {
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// Zwraca null (zwykła ścieżka statusów) albo:
//   { action: 'requeue', holdUntil?, fields } — przebieg wraca do kolejki (czeka / od nowa),
//   { action: 'final', holdUntil?, status, errorMsg } — przebieg kończy się tym statusem.
function decideLimitOutcome({ parsed, job, run, code, timedOut, killed, now }) {
  if (timedOut || killed) return null;
  if (code === 0 && !parsed.is_error) return null;
  const limit = detectLimit(parsed, now);
  if (limit && limit.kind === 'billing') {
    return { action: 'final', status: 'failed', errorMsg: 'Brak środków na koncie Claude — limit się nie zresetuje' };
  }
  if (limit) {
    const until = timeLabel(limit.resetsAt);
    if (run.trigger_type === 'manual') {
      return { action: 'final', holdUntil: limit.resetsAt, status: 'failed', errorMsg: `Limit konta do ${until}` };
    }
    if (job.limit_policy === 'skip') {
      return { action: 'final', holdUntil: limit.resetsAt, status: 'skipped', errorMsg: `Pominięty: limit konta do ${until}` };
    }
    return {
      action: 'requeue',
      holdUntil: limit.resetsAt,
      fields: { error_msg: `Czeka na limit konta do ${until}`, resume_session: parsed.session_id || '' },
    };
  }
  // Wznowienie się nie udało (inne konto, sesja wygasła): raz od nowa, bez --resume.
  if (run.resume_session && !parsed.has_usage) {
    return { action: 'requeue', fields: { error_msg: 'Wznowienie po limicie się nie udało — zaczynam od nowa', resume_session: '' } };
  }
  return null;
}

module.exports = { decideLimitOutcome, LIMIT_RESUME_PROMPT };
