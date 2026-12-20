const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// E2E limitu konta (#9) na żywym procesie z atrapą CLI: przebieg trafia limit, czeka
// w kolejce do resetu, wznawia tę samą rozmowę (--resume); rutyna z polityką „pomiń”
// jest w tym czasie pomijana, a okna limitu trafiają do /api/usage.

const PORT = 7808;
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-limit-'));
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

async function waitFor(check, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

test('limit konta: czekanie do resetu, wznowienie sesji, pominięcie rutyny „pomiń”, okna w Użyciu', { skip: SPAWN_REASON }, async () => {
  // Arrange
  const waitJob = (await call('POST', '/api/jobs', { name: 'Czeka', arguments: '[atrapa:sleep=0] [atrapa:limit=3] raport' })).body;
  const skipJob = (await call('POST', '/api/jobs', { name: 'Pomija', arguments: '[atrapa:sleep=0] coś', limit_policy: 'skip' })).body;
  const hookA = (await call('POST', `/api/jobs/${waitJob.id}/webhook`)).body.webhook_token;
  const hookB = (await call('POST', `/api/jobs/${skipJob.id}/webhook`)).body.webhook_token;

  // Act
  const first = (await call('POST', `/webhook/${hookA}`, {})).body.run_id;
  const waiting = await waitFor(async () => {
    const r = (await call('GET', `/api/runs/${first}`)).body;
    return r.status === 'queued' && r.error_msg.startsWith('Czeka na limit konta do') ? r : null;
  });
  const usageDuringHold = (await call('GET', '/api/usage?days=1')).body;
  const skipped = (await call('POST', `/webhook/${hookB}`, {})).body.run_id;
  const skippedRun = await waitFor(async () => {
    const r = (await call('GET', `/api/runs/${skipped}`)).body;
    return r.status === 'skipped' ? r : null;
  });
  const resumed = await waitFor(async () => {
    const r = (await call('GET', `/api/runs/${first}`)).body;
    return r.status === 'success' ? r : null;
  });
  const usageAfter = (await call('GET', '/api/usage?days=1')).body;

  // Assert
  assert.ok(waiting, 'przebieg nie wrócił do kolejki z opisem limitu');
  assert.ok(waiting.resume_session.startsWith('atrapa-'));
  assert.ok(usageDuringHold.hold && usageDuringHold.hold.until);
  assert.deepEqual(usageDuringHold.limits.windows.map((w) => [w.type, w.status, w.percent]), [['five_hour', 'rejected', 100]]);
  assert.match(skippedRun.error_msg, /^Pominięty: limit konta do \d+:\d{2}$/);
  assert.ok(resumed, 'przebieg nie wznowił się po resecie');
  assert.equal(resumed.result_note, `[atrapa] wznowiono ${waiting.resume_session}`);
  assert.equal(resumed.resume_session, '');
  assert.equal(usageAfter.hold, null);
  assert.deepEqual(usageAfter.limits.windows.map((w) => [w.status, w.percent]), [['allowed', 42]]);
});

test('ręczny test omija wstrzymanie, a przy limicie kończy się porażką z godziną', { skip: SPAWN_REASON }, async () => {
  const job = (await call('POST', '/api/jobs', { name: 'Ręczna', arguments: '[atrapa:sleep=0] [atrapa:limit=2] x' })).body;
  const runId = (await call('POST', `/api/jobs/${job.id}/trigger`)).body.id;
  const run = await waitFor(async () => {
    const r = (await call('GET', `/api/runs/${runId}`)).body;
    return r.status === 'failed' ? r : null;
  });
  assert.ok(run);
  assert.match(run.error_msg, /^Limit konta do \d+:\d{2}$/);
});

test('zła polityka limitu → 400; capabilities kroku 5', async () => {
  assert.equal((await call('POST', '/api/jobs', { name: 'x', arguments: 'y', limit_policy: 'czasem' })).status, 400);
  const { capabilities } = (await call('GET', '/api/status')).body;
  for (const name of ['jobs.limit-policy', 'runs.skipped', 'usage.limits']) assert.ok(capabilities.includes(name), name);
});

test('skrypt sprawdzający (#16): zapis przez API, czyszczenie, zła ścieżka → 400, capability', async () => {
  const job = (await call('POST', '/api/jobs', { name: 'Skrzynka', arguments: 'x', check_script: ' scripts/sprawdz.js ' })).body;
  assert.equal(job.check_script, 'scripts/sprawdz.js');
  const cleared = (await call('PUT', `/api/jobs/${job.id}`, { check_script: '' })).body;
  assert.equal(cleared.check_script, '');
  assert.equal((await call('POST', '/api/jobs', { name: 'x', arguments: 'y', check_script: '-e' })).status, 400);
  const { capabilities } = (await call('GET', '/api/status')).body;
  assert.ok(capabilities.includes('jobs.check-script'));
});
