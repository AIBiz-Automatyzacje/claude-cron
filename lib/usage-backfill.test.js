const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('./db');
const { backfillUsage, STATE_KEY } = require('./usage-backfill');

const RESULT = JSON.stringify({ type: 'result', result: 'ok', modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 30, cacheCreationInputTokens: 4 } } });
const ASSISTANT = JSON.stringify({ type: 'assistant', message: { model: 'claude-x', content: [] } });
// Początek ucięty w połowie linii, tak jak zapisuje go limit rozmiaru wyjścia.
const TRUNCATED = `ucięte","x":1}\n${ASSISTANT}\n${RESULT}\n`;

beforeEach(() => { db.setDbPath(':memory:'); db.getDb(); });
afterEach(() => { db.close(); db.setDbPath(null); });

function oldRun(job, stdout) {
  const run = db.createRun({ job_id: job.id });
  db.updateRun(run.id, { status: 'success', stdout, started_at: new Date().toISOString() });
  return run.id;
}
const forgetBackfill = () => db.getDb().prepare('DELETE FROM state WHERE key = ?').run(STATE_KEY);
const row = (id) => db.getDb().prepare('SELECT model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM runs WHERE id = ?').get(id);

test('odtwarza tokeny i model z uciętego wyjścia; bez linii result zostaje NULL', () => {
  const claude = db.createJob({ name: 'c', skill_name: 's' });
  const script = db.createJob({ name: 's', job_type: 'script', command: '/x.mjs' });
  const ok = oldRun(claude, TRUNCATED);
  const noResult = oldRun(claude, ASSISTANT);
  const scriptRun = oldRun(script, RESULT);
  forgetBackfill();

  assert.equal(backfillUsage(db.getDb()), 1);

  assert.deepEqual({ ...row(ok) }, { model: 'claude-x', input_tokens: 1, output_tokens: 2, cache_read_tokens: 30, cache_write_tokens: 4 });
  assert.equal(row(noResult).input_tokens, null);
  assert.equal(row(scriptRun).input_tokens, null);
});

test('działa raz i nie rusza przebiegów, które mają już tokeny', () => {
  const claude = db.createJob({ name: 'c', skill_name: 's' });
  const known = oldRun(claude, TRUNCATED);
  db.updateRun(known, { input_tokens: 7, output_tokens: 8 });
  forgetBackfill();
  assert.equal(backfillUsage(db.getDb()), 0);
  assert.equal(row(known).input_tokens, 7);

  const later = oldRun(claude, TRUNCATED);
  assert.equal(backfillUsage(db.getDb()), 0);
  assert.equal(row(later).input_tokens, null);
});
