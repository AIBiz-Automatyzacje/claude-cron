const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// E2E kroku 5 na żywym procesie z atrapą CLI: model zapisany w rutynie dociera do
// `claude --model`, a zły model i zły tryb powiadomień są odrzucane przed zapisem.

const PORT = 7806;
// Atrapa CLI to skrypt .mjs z shebangiem — Windows nie uruchomi go jako binarki bez
// powłoki (jak w lib/ask.http.test.js). Spawn z --model sprawdzają macOS i Linux; walidacja
// i capabilities nie zależą od atrapy, więc biegną wszędzie.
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-jobopts-'));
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

async function triggerAndWait(jobId) {
  const run = await call('POST', `/api/jobs/${jobId}/trigger`);
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const { body } = await call('GET', `/api/runs/${run.body.id}`);
    if (body.status !== 'queued' && body.status !== 'running') return body;
  }
  return null;
}

test('model z rutyny trafia do CLI (init atrapy podaje model z --model)', { skip: SPAWN_REASON }, async () => {
  // Arrange
  const created = await call('POST', '/api/jobs', { name: 'model', arguments: '[atrapa:sleep=0] zrób', model: 'haiku', notify_mode: 'failure' });
  assert.equal(created.status, 201);
  assert.deepEqual([created.body.model, created.body.notify_mode], ['haiku', 'failure']);

  // Act
  const finished = await triggerAndWait(created.body.id);

  // Assert
  assert.ok(finished, 'przebieg nie skończył się w 10 s');
  assert.equal(finished.status, 'success');
  assert.match(finished.stdout, /"model":"haiku"/);
});

test('zły model albo tryb powiadomień → 400 i nic nie zapisane', async () => {
  // Arrange
  const before = (await call('GET', '/api/jobs')).body.length;

  // Act
  const badModel = await call('POST', '/api/jobs', { name: 'x', arguments: 'y', model: '--help' });
  const badMode = await call('POST', '/api/jobs', { name: 'x', arguments: 'y', notify_mode: 'czasem' });
  const job = (await call('GET', '/api/jobs')).body[0];
  const badPut = await call('PUT', `/api/jobs/${job.id}`, { model: 'opus --x' });

  // Assert
  assert.equal(badModel.status, 400);
  assert.equal(badMode.status, 400);
  assert.equal(badPut.status, 400);
  assert.equal((await call('GET', '/api/jobs')).body.length, before);
  assert.equal((await call('GET', `/api/jobs/${job.id}`)).body.model, job.model);
});

test('/api/status zgłasza jobs.model i jobs.notify-mode', async () => {
  const status = await call('GET', '/api/status');
  assert.ok(status.body.capabilities.includes('jobs.model'));
  assert.ok(status.body.capabilities.includes('jobs.notify-mode'));
});

test('allowed_tools: pusta rutyna bez zgód, ograniczona w dontAsk, odmowa w notatce', { skip: SPAWN_REASON }, async () => {
  const free = await call('POST', '/api/jobs', { name: 'wolna', arguments: '[atrapa:sleep=0] zrób' });
  assert.equal(free.body.allowed_tools, '');
  assert.match((await triggerAndWait(free.body.id)).stdout, /"permissionMode":"bypassPermissions"/);

  const limited = await call('POST', '/api/jobs', { name: 'ograniczona', arguments: '[atrapa:sleep=0] [atrapa:denied=Bash] zrób', allowed_tools: 'Read,Bash(git *)' });
  assert.equal(limited.body.allowed_tools, 'Read, Bash(git *)');
  const run = await triggerAndWait(limited.body.id);
  assert.match(run.stdout, /"tools":\["Read","Bash"\],"permissionMode":"dontAsk"/);
  assert.match(run.result_note, /^Zablokowane narzędzia: Bash\. /);
});

test('allowed_tools: zły zapis → 400 i ograniczenie zostaje; PUT bez pola go nie zdejmuje', async () => {
  const job = (await call('POST', '/api/jobs', { name: 'z', arguments: 'y', allowed_tools: 'Read' })).body;
  assert.equal((await call('PUT', `/api/jobs/${job.id}`, { allowed_tools: ' , ' })).status, 400);
  assert.equal((await call('PUT', `/api/jobs/${job.id}`, { name: 'z2' })).body.allowed_tools, 'Read');
  assert.equal((await call('PUT', `/api/jobs/${job.id}`, { allowed_tools: '' })).body.allowed_tools, '');
  assert.ok((await call('GET', '/api/status')).body.capabilities.includes('jobs.allowed-tools'));
});

test('look: zapis przez POST i PUT, zły kształt → 400, PUT bez pola go nie zdejmuje', async () => {
  const job = (await call('POST', '/api/jobs', { name: 'ikona', arguments: 'y', look: 'mail:blue' })).body;
  assert.equal(job.look, 'mail:blue');
  assert.equal((await call('PUT', `/api/jobs/${job.id}`, { look: '<svg>' })).status, 400);
  assert.equal((await call('PUT', `/api/jobs/${job.id}`, { name: 'ikona 2' })).body.look, 'mail:blue');
  assert.equal((await call('PUT', `/api/jobs/${job.id}`, { look: '' })).body.look, '');
  assert.ok((await call('GET', '/api/status')).body.capabilities.includes('jobs.look'));
});
