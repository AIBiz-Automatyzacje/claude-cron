const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decideLimitOutcome } = require('./limit-outcome');

const NOW = new Date(2026, 11, 20, 13, 30);
const RESET = new Date(2026, 11, 20, 15, 0);
const parsed = (over = {}) => ({ result: '', assistant_text: '', is_error: true, has_usage: false, session_id: 's-1', rate_limits: [], errors: [], ...over });
const limited = parsed({ rate_limits: [{ status: 'rejected', resetsAt: RESET.getTime() / 1000 }] });
const base = { job: { limit_policy: '' }, run: { trigger_type: 'scheduled', resume_session: '' }, code: 1, timedOut: false, killed: false, now: NOW };

test('limit planu: czeka w kolejce z sesją do wznowienia i wstrzymaniem do resetu', () => {
  assert.deepEqual(decideLimitOutcome({ ...base, parsed: limited }), {
    action: 'requeue', holdUntil: RESET, fields: { error_msg: 'Czeka na limit konta do 15:00', resume_session: 's-1' },
  });
});

test('limit planu: polityka skip pomija, ręczny test kończy się porażką; oba wstrzymują', () => {
  assert.deepEqual(decideLimitOutcome({ ...base, parsed: limited, job: { limit_policy: 'skip' } }), { action: 'final', holdUntil: RESET, status: 'skipped', errorMsg: 'Pominięty: limit konta do 15:00' });
  assert.deepEqual(decideLimitOutcome({ ...base, parsed: limited, run: { trigger_type: 'manual' } }), { action: 'final', holdUntil: RESET, status: 'failed', errorMsg: 'Limit konta do 15:00' });
});

test('saldo: porażka bez wstrzymania; nieudane wznowienie: raz od nowa', () => {
  assert.deepEqual(decideLimitOutcome({ ...base, parsed: parsed({ errors: ['billing_error'] }) }), { action: 'final', status: 'failed', errorMsg: 'Brak środków na koncie Claude — limit się nie zresetuje' });
  assert.deepEqual(decideLimitOutcome({ ...base, parsed: parsed(), run: { trigger_type: 'scheduled', resume_session: 's-1' } }), { action: 'requeue', fields: { error_msg: 'Wznowienie po limicie się nie udało — zaczynam od nowa', resume_session: '' } });
});

test('bez limitu, udany kod, timeout i przerwanie → zwykła ścieżka', () => {
  assert.equal(decideLimitOutcome({ ...base, parsed: parsed({ result: 'Błąd skryptu' }) }), null);
  assert.equal(decideLimitOutcome({ ...base, code: 0, parsed: parsed({ is_error: false, rate_limits: [{ status: 'rejected' }] }) }), null);
  assert.equal(decideLimitOutcome({ ...base, timedOut: true, parsed: limited }), null);
  assert.equal(decideLimitOutcome({ ...base, killed: true, parsed: limited }), null);
});
