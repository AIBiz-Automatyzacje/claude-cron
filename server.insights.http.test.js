const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// E2E danych ekranów kroku 4 na żywym procesie z atrapą CLI: przebieg zapisuje model,
// tokeny i notatkę z wyniku, a /api/usage i /api/schedule je zliczają.

const PORT = 7807;
// Atrapa CLI to skrypt .mjs z shebangiem — Windows nie uruchomi go jako binarki bez
// powłoki (jak w lib/ask.http.test.js). Przebieg sprawdzają macOS i Linux; walidacja
// parametrów i capabilities nie zależą od atrapy, więc biegną wszędzie.
const SPAWN_REASON = process.platform === 'win32' ? 'atrapa CLI przez shebang wymaga POSIX — spawn pokryty na macOS/Linux' : false;
const url = (p) => `http://localhost:${PORT}${p}`;
let tmpDir;
let server;

function waitForReady(proc) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Serwer nie wystartował w 10s')), 10000);
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Puls running')) { clearTimeout(timer); resolve(); }
    });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function call(method, p, body) {
  const res = await fetch(url(p), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-insights-'));
  server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      CLAUDE_CRON_PORT: String(PORT),
      CLAUDE_CRON_DB_PATH: path.join(tmpDir, 'claude-cron.db'),
      CLAUDE_CRON_INBOX_DB_PATH: path.join(tmpDir, 'inbox.db'),
      CLAUDE_CRON_WORKSPACE: tmpDir,
      CLAUDE_CRON_VPS_URL: 'http://127.0.0.1:9',
      CLAUDE_CRON_CLAUDE_BIN: path.join(__dirname, 'scripts', 'dev', 'fake-claude.mjs'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForReady(server);
});

after(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill('SIGKILL');
    await exited;
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

test('przebieg zapisuje model, tokeny i notatkę; Użycie i Harmonogram je liczą', { skip: SPAWN_REASON }, async () => {
  // Arrange
  const job = (await call('POST', '/api/jobs', { name: 'Raport', arguments: '[atrapa:sleep=0] [atrapa:tokens=5000,700] [atrapa:answer=## Wynik: **2 zadania** po terminie]', model: 'sonnet' })).body;

  // Act
  const run = await call('POST', `/api/jobs/${job.id}/trigger`);
  let finished = null;
  for (let i = 0; i < 50 && !finished; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const r = await call('GET', `/api/runs/${run.body.id}`);
    if (r.body.status !== 'queued' && r.body.status !== 'running') finished = r.body;
  }
  const usage = await call('GET', '/api/usage?days=7');
  const month = await call('GET', `/api/schedule?from=${today()}&to=${today()}`);
  const day = await call('GET', `/api/schedule/day?date=${today()}&job_id=${job.id}`);
  const list = await call('GET', `/api/runs?fields=meta&job_id=${job.id}`);

  // Assert
  assert.ok(finished, 'przebieg nie skończył się w 10 s');
  assert.deepEqual(
    [finished.model, finished.input_tokens, finished.output_tokens, finished.result_note],
    ['sonnet', 5000, 700, 'Wynik: 2 zadania po terminie'],
  );
  assert.equal(list.body[0].result_note, 'Wynik: 2 zadania po terminie');
  assert.equal(usage.body.totals.today_tokens, 5700);
  assert.deepEqual(usage.body.jobs.map((j) => [j.name, j.runs, j.input, j.output, j.model]), [['Raport', 1, 5000, 700, 'sonnet']]);
  assert.equal(month.body.days[0].runs, 1);
  assert.deepEqual(day.body.runs.map((r) => [r.job_name, r.status]), [['Raport', 'success']]);
});

async function waitForRun(runId) {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const r = await call('GET', `/api/runs/${runId}`);
    if (r.body.status !== 'queued' && r.body.status !== 'running') return r.body;
  }
  return null;
}

test('markery: [[no-update]] z webhooka = cichy, ręcznie = udany; [[failed: …]] = nieudany', { skip: SPAWN_REASON }, async () => {
  // Arrange
  const quietJob = (await call('POST', '/api/jobs', { name: 'Cicha', arguments: '[atrapa:sleep=0] [atrapa:answer=[[no-update]]]' })).body;
  const failJob = (await call('POST', '/api/jobs', { name: 'Zgłasza', arguments: '[atrapa:sleep=0] [atrapa:answer=[[failed: Asana milczy]]]' })).body;
  const hook = (await call('POST', `/api/jobs/${quietJob.id}/webhook`)).body;

  // Act
  const viaHook = await call('POST', `/webhook/${hook.webhook_token}`, { x: 1 });
  const quiet = await waitForRun(viaHook.body.run_id);
  const manual = await waitForRun((await call('POST', `/api/jobs/${quietJob.id}/trigger`)).body.id);
  const failed = await waitForRun((await call('POST', `/api/jobs/${failJob.id}/trigger`)).body.id);

  // Assert
  assert.equal(quiet.status, 'quiet');
  assert.equal(manual.status, 'success');
  assert.deepEqual([failed.status, failed.exit_code, failed.error_msg], ['failed', 0, 'Asana milczy']);
});

test('złe parametry Użycia i Harmonogramu → 400', async () => {
  const bad = await Promise.all([
    call('GET', '/api/usage?days=0'),
    call('GET', '/api/usage?days=abc'),
    call('GET', '/api/schedule?from=2026-02-30&to=2026-03-01'),
    call('GET', '/api/schedule?from=2026-03-02&to=2026-03-01'),
    call('GET', '/api/schedule?from=2026-01-01&to=2026-03-01'),
    call('GET', '/api/schedule?from=2026-03-01&to=2026-03-02&job_id=x'),
    call('GET', '/api/schedule/day'),
  ]);
  assert.deepEqual(bad.map((r) => r.status), [400, 400, 400, 400, 400, 400, 400]);
  assert.equal((await call('GET', '/api/schedule?from=2026-03-01&to=2026-04-11')).status, 200);
});

test('/api/status zgłasza usage, schedule i runs.usage', async () => {
  const { capabilities } = (await call('GET', '/api/status')).body;
  for (const name of ['usage', 'schedule', 'runs.usage']) assert.ok(capabilities.includes(name), name);
});
