const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const { describeSkip, mergeSkip, countMissedRuns, planMissed } = require('./skipped-runs');

const TZ = 'Europe/Warsaw';

test('describeSkip: jeden, kilka, wiele — polska odmiana i szczegół', () => {
  assert.equal(describeSkip({ reason: 'offline', count: 1 }), 'Pominięty: nie uruchomiono o zaplanowanej porze');
  assert.equal(describeSkip({ reason: 'busy', count: 3 }), 'Pominięte 3 przebiegi: poprzedni przebieg jeszcze trwa');
  assert.equal(describeSkip({ reason: 'limit', count: 12, detail: 'do 15:00' }), 'Pominięte 12 przebiegów: limit konta do 15:00');
  assert.equal(describeSkip({ reason: 'offline', count: 22 }), 'Pominięte 22 przebiegi: nie uruchomiono o zaplanowanej porze');
});

test('mergeSkip: skleja tylko z bezpośrednio poprzednim pominięciem z tym samym powodem', () => {
  const entry = { reason: 'busy', count: 1, from: '2026-12-20T10:05:00.000Z', to: '2026-12-20T10:05:00.000Z' };
  const prevSkip = { id: 7, status: 'skipped', skip_reason: 'busy', skip_count: 2 };
  assert.deepEqual(mergeSkip(prevSkip, entry), {
    action: 'merge', runId: 7,
    fields: { skip_count: 3, finished_at: entry.to, error_msg: 'Pominięte 3 przebiegi: poprzedni przebieg jeszcze trwa' },
  });
  assert.equal(mergeSkip({ ...prevSkip, skip_reason: 'offline' }, entry).action, 'create');
  assert.equal(mergeSkip({ id: 8, status: 'success' }, entry).action, 'create');
  assert.equal(mergeSkip(null, entry).fields.queued_at, entry.from);
});

test('mergeSkip [Własność]: suma pominięć zachowana niezależnie od kolejności powodów', async () => {
  const reasons = fc.constantFrom('offline', 'busy', 'limit');
  await fc.assert(fc.property(fc.array(fc.record({ reason: reasons, count: fc.integer({ min: 1, max: 50 }) }), { maxLength: 30 }), (entries) => {
    const rows = [];
    for (const e of entries) {
      const plan = mergeSkip(rows[rows.length - 1] || null, { ...e, from: 'a', to: 'b' });
      if (plan.action === 'merge') Object.assign(rows[rows.length - 1], plan.fields);
      else rows.push({ id: rows.length + 1, ...plan.fields });
    }
    const total = (list) => list.reduce((n, r) => n + (r.skip_count ?? r.count), 0);
    assert.equal(total(rows), total(entries));
    // Dwa sąsiednie wpisy nigdy nie mają tego samego powodu.
    for (let i = 1; i < rows.length; i++) assert.notEqual(rows[i].skip_reason, rows[i - 1].skip_reason);
  }));
});

test('countMissedRuns: co 15 minut przez godzinę wyłączenia = 4 cykle', () => {
  const m = countMissedRuns('*/15 * * * *', new Date('2026-12-20T10:00:30Z'), new Date('2026-12-20T11:00:30Z'), TZ);
  assert.equal(m.count, 4);
  assert.equal(m.first.toISOString(), '2026-12-20T10:15:00.000Z');
  assert.equal(m.last.toISOString(), '2026-12-20T11:00:00.000Z');
  assert.equal(m.beforeLast.toISOString(), '2026-12-20T10:45:00.000Z');
});

test('countMissedRuns: zły cron albo brak przerwy → 0, bezpiecznik liczenia', () => {
  assert.equal(countMissedRuns('zły', new Date(0), new Date(), TZ).count, 0);
  const t = new Date('2026-12-20T10:00:30Z');
  assert.equal(countMissedRuns('* * * * *', t, t, TZ).count, 0);
  assert.equal(countMissedRuns('* * * * *', new Date('2026-01-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'), TZ, 50).count, 50);
});

test('planMissed: run_on_wake odpala ostatni cykl, reszta do wpisu; bez run_on_wake wszystko pominięte', () => {
  const m = countMissedRuns('*/15 * * * *', new Date('2026-12-20T10:00:30Z'), new Date('2026-12-20T11:00:30Z'), TZ);
  assert.deepEqual(planMissed({ run_on_wake: 1 }, m), {
    enqueueWake: true,
    skip: { reason: 'offline', count: 3, from: '2026-12-20T10:15:00.000Z', to: '2026-12-20T10:45:00.000Z' },
  });
  assert.deepEqual(planMissed({ run_on_wake: 0 }, m).skip, { reason: 'offline', count: 4, from: '2026-12-20T10:15:00.000Z', to: '2026-12-20T11:00:00.000Z' });
  const one = countMissedRuns('0 6 * * *', new Date('2026-12-20T04:59:00Z'), new Date('2026-12-20T05:03:00Z'), TZ);
  assert.deepEqual(planMissed({ run_on_wake: 1 }, one), { enqueueWake: true, skip: null });
  assert.deepEqual(planMissed({ run_on_wake: 1 }, { count: 0 }), { enqueueWake: false, skip: null });
});
