// [Własność] Różnicowo: szybkie liczenie terminów (lib/cron-terms.js, przeskok pełnych dni
// w schedule-calendar) musi dawać DOKŁADNIE to samo co croner ze strefą, którego używa
// scheduler — także przez zmianę czasu. TZ ustawiamy przed pierwszym użyciem Date.
process.env.TZ = 'Europe/Warsaw';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { Cron } = require('croner');
const { plannedRuns } = require('./schedule-calendar');
const { countMissedRuns } = require('./skipped-runs');
const { dayKey, addDays } = require('./local-day');

const TZ = 'Europe/Warsaw';
// Windows nie przestawia strefy przez TZ w locie — tam test liczy w strefie runnera.
const SYSTEM_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zone = SYSTEM_TZ === TZ ? TZ : SYSTEM_TZ;

const minute = fc.oneof(fc.integer({ min: 0, max: 59 }).map(String), fc.constantFrom('*/15', '0,30', '7'));
const hour = fc.oneof(fc.integer({ min: 0, max: 23 }).map(String), fc.constantFrom('*', '1-3', '*/6', '2'));
const dom = fc.constantFrom('*', '*', '1', 'L', '29');
const dow = fc.constantFrom('*', '*', '1-5', '0', '1#2');
const cronArb = fc.tuple(minute, hour, dom, fc.constant('*'), dow).map((p) => p.join(' '));
// Początki okien wokół obu zmian czasu 2026 (29.03 i 25.10) i zwykłego tygodnia.
const startArb = fc.tuple(
  fc.constantFrom(new Date(2026, 2, 26), new Date(2026, 9, 22), new Date(2026, 5, 10)),
  fc.integer({ min: 0, max: 1439 }),
).map(([d, m]) => new Date(d.getTime() + m * 60_000 + 30_000));

function slowTerms(expr, afterMs, endMs) {
  const cron = new Cron(expr, { timezone: zone });
  const out = [];
  for (let at = cron.nextRun(new Date(afterMs)); at && at.getTime() < endMs; at = cron.nextRun(at)) out.push(at);
  return out;
}

test('[Własność] plan kalendarza = croner termin po terminie, także przez zmianę czasu', async () => {
  await fc.assert(fc.property(fc.array(cronArb, { minLength: 1, maxLength: 3 }), startArb, (exprs, now) => {
    const from = addDays(now, -1);
    const to = addDays(now, 6);
    const expected = new Map();
    for (const at of exprs.flatMap((expr) => slowTerms(expr, now.getTime() - 1, addDays(to, 1).getTime()))) {
      expected.set(dayKey(at), (expected.get(dayKey(at)) || 0) + 1);
    }
    const { counts } = plannedRuns(exprs.map((cron_expr, id) => ({ id, name: 'x', enabled: 1, cron_expr })), { from, to, now, timezone: zone });
    assert.deepEqual(counts, expected);
  }), { numRuns: 80 });
});

test('[Własność] przegapione cykle = croner termin po terminie, także przez zmianę czasu', async () => {
  await fc.assert(fc.property(cronArb, startArb, fc.integer({ min: 1, max: 5 * 1440 }), (expr, lastActive, minutes) => {
    const now = new Date(lastActive.getTime() + minutes * 60_000);
    const terms = slowTerms(expr, lastActive.getTime(), now.getTime());
    const missed = countMissedRuns(expr, lastActive, now, zone);
    assert.equal(missed.count, terms.length);
    assert.equal(+(missed.first || 0), +(terms[0] || 0));
    assert.equal(+(missed.last || 0), +(terms.at(-1) || 0));
    assert.equal(+(missed.beforeLast || 0), +(terms.at(-2) || 0));
  }), { numRuns: 80 });
});

test('kalendarz miesiąca z rutynami co minutę liczy się w ułamku sekundy', () => {
  const jobs = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, name: `r${i}`, enabled: 1, cron_expr: '* * * * *' }));
  const now = new Date(2026, 10, 1);
  const startedAt = performance.now();
  const { counts } = plannedRuns(jobs, { from: now, to: addDays(now, 41), now, timezone: zone });
  assert.equal(counts.get('2026-11-15'), 5 * 1440);
  // Dawniej ~70 s; zapas na wolny runner CI.
  assert.ok(performance.now() - startedAt < 3000);
});
