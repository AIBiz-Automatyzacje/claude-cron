const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const db = require('./db');
const { plannedRuns, getScheduleMonth, getScheduleDay } = require('./schedule-calendar');
const { dayKey } = require('./local-day');

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

before(() => { db.setDbPath(':memory:'); db.getDb(); });
after(() => db.close());
beforeEach(() => db.getDb().exec('DELETE FROM runs; DELETE FROM jobs;'));

test('plannedRuns: tylko włączone rutyny z cronem, od teraz do końca zakresu', () => {
  const jobs = [
    { id: 1, name: 'rano', enabled: 1, cron_expr: '30 8 * * *' },
    { id: 2, name: 'wyłączona', enabled: 0, cron_expr: '* * * * *' },
    { id: 3, name: 'webhook', enabled: 1, cron_expr: '' },
    { id: 4, name: 'zły cron', enabled: 1, cron_expr: 'nie cron' },
  ];
  const from = new Date(2026, 11, 1);
  const to = new Date(2026, 11, 31);
  const now = new Date(2026, 11, 20, 9, 0); // 20.12 po 8:30 → pierwszy termin 21.12
  const { counts, items } = plannedRuns(jobs, { from, to, now, timezone: TZ, collect: true });
  assert.equal(counts.get('2026-12-20'), undefined);
  assert.equal(counts.get('2026-12-21'), 1);
  assert.equal(items.length, 11);
  assert.equal(items[0].name, 'rano');
});

test('plannedRuns [Własność]: liczniki zgadzają się z przejściem minuta po minucie', async () => {
  // Różnicowo: croner vs naiwne sprawdzanie każdej minuty dwóch dni przez Cron.match.
  const { Cron } = require('croner');
  const field = (max, min = 0) => fc.oneof(fc.constant('*'), fc.integer({ min, max }).map(String), fc.integer({ min: 2, max: Math.min(15, max) }).map((n) => `*/${n}`));
  const cronArb = fc.tuple(field(59), field(23), fc.constant('*'), fc.constant('*'), field(6)).map((p) => p.join(' '));
  await fc.assert(fc.property(cronArb, fc.integer({ min: 0, max: 1439 }), (expr, nowMinute) => {
    const from = new Date(2026, 2, 10);
    const to = new Date(2026, 2, 11);
    const now = new Date(from.getTime() + nowMinute * 60000);
    const { counts } = plannedRuns([{ id: 1, name: 'x', enabled: 1, cron_expr: expr }], { from, to, now, timezone: TZ });
    const cron = new Cron(expr, { timezone: TZ });
    const expected = new Map();
    for (let t = new Date(now); t < new Date(2026, 2, 12); t = new Date(t.getTime() + 60000)) {
      const minute = new Date(Math.ceil(t.getTime() / 60000) * 60000);
      if (minute.getTime() !== t.getTime()) continue;
      if (cron.match(t)) expected.set(dayKey(t), (expected.get(dayKey(t)) || 0) + 1);
    }
    assert.deepEqual(counts, expected);
  }), { numRuns: 40 });
});

test('getScheduleMonth: przebiegi per dzień z nieudanymi, filtr rutyny, plan', () => {
  const now = new Date();
  const a = db.createJob({ name: 'A', skill_name: 'a', cron_expr: '0 8 * * *' });
  const b = db.createJob({ name: 'B', skill_name: 'b', cron_expr: '' });
  const noon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).toISOString();
  const ins = db.getDb().prepare("INSERT INTO runs (job_id, status, started_at) VALUES (?, ?, ?)");
  ins.run(a.id, 'success', noon);
  ins.run(a.id, 'failed', noon);
  ins.run(b.id, 'timeout', noon);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const to = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 2);
  const all = getScheduleMonth({ from: today, to, timezone: TZ });
  assert.equal(all.days.length, 3);
  assert.deepEqual({ ...all.days[0], planned: 0 }, { date: dayKey(today), runs: 3, failed: 2, by_status: { success: 1, failed: 1, timeout: 1 }, planned: 0 });
  assert.equal(all.days[2].planned, 1);
  const onlyB = getScheduleMonth({ from: today, to, jobId: b.id, timezone: TZ });
  assert.equal(onlyB.days[0].runs, 1);
  assert.equal(onlyB.days[2].planned, 0);
});

test('getScheduleDay: przebiegi dnia z nazwą rutyny i notatką, rosnąco po czasie', () => {
  const a = db.createJob({ name: 'Przegląd skrzynki', skill_name: 'inbox', cron_expr: '' });
  const day = new Date(2026, 11, 10);
  const at = (h) => new Date(2026, 11, 10, h).toISOString();
  const ins = db.getDb().prepare("INSERT INTO runs (job_id, status, started_at, result_note) VALUES (?, ?, ?, ?)");
  ins.run(a.id, 'success', at(9), 'drugi');
  ins.run(a.id, 'failed', at(7), 'pierwszy');
  ins.run(a.id, 'success', new Date(2026, 11, 11, 9).toISOString(), 'inny dzień');
  const result = getScheduleDay({ day, timezone: TZ, now: new Date(2026, 11, 20) });
  assert.equal(result.date, '2026-12-10');
  assert.deepEqual(result.runs.map((r) => [r.result_note, r.job_name, r.status]), [['pierwszy', 'Przegląd skrzynki', 'failed'], ['drugi', 'Przegląd skrzynki', 'success']]);
  assert.deepEqual(result.planned, []);
});

test('kalendarz bez wybranej rutyny pomija szum rutynowych, a pominięte i czekające nie są przebiegami', () => {
  const sync = db.createJob({ name: 'Skrzynka', job_type: 'script', command: 'x.js', cron_expr: '* * * * *', routine: 1 });
  const daily = db.createJob({ name: 'Raport', skill_name: 'r', cron_expr: '' });
  const day = new Date(2026, 11, 10);
  const at = new Date(2026, 11, 10, 9).toISOString();
  const ins = db.getDb().prepare('INSERT INTO runs (job_id, status, queued_at, skip_reason, skip_count) VALUES (?, ?, ?, ?, ?)');
  for (const status of ['success', 'quiet', 'skipped', 'failed']) ins.run(sync.id, status, at, '', 0);
  ins.run(daily.id, 'success', at, '', 0);
  ins.run(daily.id, 'skipped', at, 'limit', 3);
  const now = new Date(2026, 11, 10, 12);
  const [all] = getScheduleMonth({ from: day, to: day, timezone: TZ, now }).days;
  assert.deepEqual(all, { date: '2026-12-10', runs: 2, failed: 1, by_status: { failed: 1, skipped: 1, success: 1 }, planned: 0 });
  const dayView = getScheduleDay({ day, timezone: TZ, now });
  assert.equal(dayView.runs.length, 3);
  assert.deepEqual(dayView.runs.filter((r) => r.status === 'skipped').map((r) => [r.skip_reason, r.skip_count]), [['limit', 3]]);
  assert.deepEqual(dayView.planned, []);
  assert.equal(getScheduleDay({ day, timezone: TZ, now, jobId: sync.id }).runs.length, 4);
});
