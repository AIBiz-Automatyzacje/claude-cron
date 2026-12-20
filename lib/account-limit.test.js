const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { detectLimit, parseResetText, mergeWindows, toPercent, UNKNOWN_RESET_WAIT_MS } = require('./account-limit');

const parsed = (over = {}) => ({ result: '', assistant_text: '', is_error: false, rate_limits: [], errors: [], ...over });
const NOW = new Date(2026, 11, 20, 13, 30);

test('detectLimit: odrzucenie z resetsAt (sekundy) = limit planu do tej chwili', () => {
  const reset = new Date(2026, 11, 20, 15, 0);
  const hit = detectLimit(parsed({ rate_limits: [{ status: 'allowed' }, { status: 'rejected', resetsAt: reset.getTime() / 1000 }] }), NOW);
  assert.deepEqual(hit, { kind: 'plan', resetsAt: reset });
});

test('detectLimit: tylko tekst komunikatu → godzina z tekstu; bez godziny → godzina czekania', () => {
  assert.deepEqual(detectLimit(parsed({ assistant_text: "You've hit your session limit · resets 3pm" }), NOW), { kind: 'plan', resetsAt: new Date(2026, 11, 20, 15, 0) });
  assert.deepEqual(detectLimit(parsed({ errors: ['rate_limit'] }), NOW), { kind: 'plan', resetsAt: new Date(NOW.getTime() + UNKNOWN_RESET_WAIT_MS) });
});

test('detectLimit: saldo to porażka, zwykły przebieg to brak limitu', () => {
  assert.deepEqual(detectLimit(parsed({ errors: ['billing_error'] }), NOW), { kind: 'billing' });
  assert.deepEqual(detectLimit(parsed({ is_error: true, result: 'Credit balance is too low' }), NOW), { kind: 'billing' });
  assert.equal(detectLimit(parsed({ result: 'Raport: limit budżetu projektu przekroczony', rate_limits: [{ status: 'allowed_warning' }] }), NOW), null);
});

test('parseResetText: 12-godzinny, 24-godzinny, minuty, jutro gdy godzina minęła', () => {
  assert.deepEqual(parseResetText('resets 3:30pm', NOW), new Date(2026, 11, 20, 15, 30));
  assert.deepEqual(parseResetText('resets at 9am', NOW), new Date(2026, 11, 21, 9, 0));
  assert.deepEqual(parseResetText('resets 12am', NOW), new Date(2026, 11, 21, 0, 0));
  assert.equal(parseResetText('bez godziny', NOW), null);
  assert.equal(parseResetText('resets 27:00', NOW), null);
});

test('parseResetText [Własność]: wynik zawsze w przyszłości, najwyżej dobę naprzód', async () => {
  await fc.assert(fc.property(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 0, max: 59 }), fc.constantFrom('am', 'pm'), fc.integer({ min: 0, max: 1439 }), (h, m, mer, nowMin) => {
    const now = new Date(2026, 2, 10, 0, nowMin);
    const at = parseResetText(`resets ${h}:${String(m).padStart(2, '0')}${mer}`, now);
    assert.ok(at > now);
    assert.ok(at - now <= 24 * 3600 * 1000);
  }));
});

test('mergeWindows: nowe okna nadpisują, stare zostają, bez odczytów stan bez zmian', () => {
  const t1 = new Date('2026-12-20T10:00:00Z');
  const first = mergeWindows(null, [{ rateLimitType: 'five_hour', status: 'allowed', utilization: 0.42 }, { rateLimitType: 'seven_day', status: 'allowed', utilization: 0.61, resetsAt: 1766880000 }], t1);
  assert.deepEqual(first, { read_at: t1.toISOString(), windows: {
    five_hour: { status: 'allowed', percent: 42, resets_at: null },
    seven_day: { status: 'allowed', percent: 61, resets_at: new Date(1766880000 * 1000).toISOString() },
  } });
  const t2 = new Date('2026-12-20T12:00:00Z');
  const second = mergeWindows(first, [{ rateLimitType: 'five_hour', status: 'rejected' }], t2);
  assert.deepEqual(second.windows.five_hour, { status: 'rejected', percent: 100, resets_at: null });
  assert.equal(second.windows.seven_day.percent, 61);
  assert.equal(mergeWindows(first, [{ status: 'allowed' }], t2), first);
});

test('toPercent: ułamek albo procent, przycięte do 100', () => {
  assert.deepEqual([0.235, 1, 61, 140, -1, 'x'].map(toPercent), [24, 100, 61, 100, null, null]);
});
