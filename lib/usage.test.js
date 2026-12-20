const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('./db');
const { getUsage, parseUsageDays } = require('./usage');

before(() => { db.setDbPath(':memory:'); db.getDb(); });
after(() => db.close());
beforeEach(() => db.getDb().exec('DELETE FROM runs; DELETE FROM jobs;'));

// Przebieg zaczęty `daysAgo` dni temu o 12:00 czasu lokalnego (środek doby: zmiana
// czasu ani strefa testu nie przerzucą go na sąsiedni dzień).
function seedRun(jobId, { daysAgo, status = 'success', input = null, output = null, cacheRead = null, model = '', minutes = 2 }, now) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12, 0, 0);
  const end = new Date(start.getTime() + minutes * 60000);
  db.getDb().prepare(`INSERT INTO runs (job_id, status, trigger_type, started_at, finished_at, input_tokens, output_tokens, cache_read_tokens, model)
    VALUES (?, ?, 'scheduled', ?, ?, ?, ?, ?, ?)`).run(jobId, status, start.toISOString(), end.toISOString(), input, output, cacheRead, model);
}

test('getUsage: dzienne sumy z cache, tabela rutyn, dziś i średni czas', () => {
  const now = new Date(2026, 11, 20, 18, 0, 0);
  const a = db.createJob({ name: 'Raport z Asany', skill_name: 'asana', cron_expr: '0 8 * * *', model: 'sonnet' });
  const s = db.createJob({ name: 'Kopia vaulta', skill_name: '', cron_expr: '0 2 * * *', job_type: 'script', command: 'x.js' });
  seedRun(a.id, { daysAgo: 0, input: 1000, cacheRead: 500, output: 200, model: 'claude-sonnet-5-5', minutes: 4 }, now);
  seedRun(a.id, { daysAgo: 1, input: 100, output: 50, minutes: 2 }, now);
  seedRun(s.id, { daysAgo: 1, minutes: 0 }, now);
  seedRun(a.id, { daysAgo: 20, input: 9999, output: 9999 }, now); // poza 14 dniami
  db.getDb().prepare("INSERT INTO runs (job_id, status, queued_at) VALUES (?, 'queued', ?)").run(a.id, now.toISOString());

  const usage = getUsage({ days: 14, now });
  assert.equal(usage.from, '2026-12-07');
  assert.equal(usage.daily.length, 14);
  assert.deepEqual(usage.daily[13], { date: '2026-12-20', runs: 1, input: 1500, output: 200 });
  assert.deepEqual(usage.daily[12], { date: '2026-12-19', runs: 2, input: 100, output: 50 });
  assert.deepEqual(usage.totals, { today_tokens: 1700, period_tokens: 1850, runs: 3, avg_duration_ms: 120000 });
  assert.deepEqual(usage.jobs, [
    { job_id: a.id, name: 'Raport z Asany', job_type: 'claude', model: 'claude-sonnet-5-5', runs: 2, input: 1600, output: 250, has_tokens: true },
    { job_id: s.id, name: 'Kopia vaulta', job_type: 'script', model: '', runs: 1, input: 0, output: 0, has_tokens: false },
  ]);
});

test('getUsage: pusta baza = zera i brak średniej', () => {
  const usage = getUsage({ days: 7, now: new Date(2026, 11, 20, 9) });
  assert.equal(usage.daily.length, 7);
  assert.deepEqual(usage.totals, { today_tokens: 0, period_tokens: 0, runs: 0, avg_duration_ms: null });
  assert.deepEqual(usage.jobs, []);
  assert.equal(usage.limits, null);
});

test('parseUsageDays: domyślnie 14, zakres 1–90, reszta odrzucona', () => {
  assert.equal(parseUsageDays(null), 14);
  assert.equal(parseUsageDays('30'), 30);
  for (const bad of ['0', '91', 'abc', '7.5', '-1']) assert.equal(parseUsageDays(bad), null, bad);
});
