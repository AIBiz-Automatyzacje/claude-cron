const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// KONTRAKT BEZPIECZEŃSTWA HTTP (zagrożenie #17 z planu 2.0). Napisany PRZED przenosinami
// server.js → routes/: podział routera na pliki może po cichu zmienić kolejność matcherów
// albo zgubić guard dla nowego pliku, a żaden test funkcjonalny tego nie złapie (każdy
// endpoint dalej działa). Tu jedna tabela wszystkich tras prywatnych i dwa warunki dla
// każdej z nich na żywym procesie:
//   1. z X-Forwarded-For (ruch z Tailscale Funnel) → 403 od guardu XFF,
//   2. metoda mutująca z obcym Origin → 403 od guardu cross-origin, ZANIM handler ruszy.
// Plus druga strona kontraktu: publiczne /webhook, /ask, /inbox PRZECHODZĄ z XFF.
//
// Tabela jest zamknięta testem kompletności: każdy literał '/api/...' w server.js
// i routes/ musi być w niej pokryty. Nowa trasa bez wpisu tutaj = czerwony test.

const PORT = 7803;
const url = (p) => `http://localhost:${PORT}${p}`;
const GUARD_XFF_ERROR = 'Dashboard only accessible via Tailscale';
const GUARD_ORIGIN_ERROR = 'Cross-origin request rejected';
const MUTATING = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

// Wszystkie trasy prywatne. `:id` = 1 (istnienie obiektu nie ma znaczenia: guard stoi
// przed lookupem, więc 404 zamiast 403 też byłoby dziurą).
const PRIVATE_ROUTES = [
  ['GET', '/api/env'],
  ['GET', '/api/vps/api/status'],
  ['POST', '/api/vps/api/jobs'],
  ['GET', '/api/skills'],
  ['POST', '/api/settings/notifications/push-to-vps'],
  ['GET', '/api/settings/notifications'],
  ['PUT', '/api/settings/notifications'],
  ['GET', '/api/settings/update-channel'],
  ['PUT', '/api/settings/update-channel'],
  ['GET', '/api/settings/power'],
  ['PUT', '/api/settings/power'],
  ['GET', '/api/settings/api-auth'],
  ['PUT', '/api/settings/api-auth'],
  ['GET', '/api/settings/concurrency'],
  ['PUT', '/api/settings/concurrency'],
  ['GET', '/api/update'],
  ['POST', '/api/update'],
  ['GET', '/api/status'],
  ['GET', '/api/jobs'],
  ['POST', '/api/jobs'],
  ['GET', '/api/jobs/1'],
  ['PUT', '/api/jobs/1'],
  ['DELETE', '/api/jobs/1'],
  ['POST', '/api/jobs/1/trigger'],
  ['POST', '/api/jobs/1/toggle'],
  ['POST', '/api/jobs/1/webhook'],
  ['DELETE', '/api/jobs/1/webhook'],
  ['GET', '/api/runs'],
  ['GET', '/api/runs/current'],
  ['POST', '/api/runs/current/kill'],
  ['GET', '/api/runs/recent'],
  ['GET', '/api/runs/stats'],
  ['GET', '/api/usage'],
  ['GET', '/api/schedule'],
  ['GET', '/api/schedule/day'],
  ['GET', '/api/runs/1'],
  ['POST', '/api/runs/1/kill'],
  ['GET', '/api/inbox/members'],
  ['POST', '/api/inbox/members'],
  ['DELETE', '/api/inbox/members/1'],
  ['POST', '/api/inbox/actions'],
  // Statyki dashboardu też są prywatne (SPA fallback łapie każdy inny adres).
  ['GET', '/'],
  ['GET', '/app.js'],
  ['GET', '/cokolwiek'],
];

let tmpDir;
let server;

function waitForServerReady(proc) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Serwer nie wystartował w 10s')), 10000);
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Puls running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function request(method, pathname, headers = {}) {
  const hasBody = MUTATING.has(method);
  const res = await fetch(url(pathname), {
    method,
    headers: hasBody ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: hasBody ? JSON.stringify({ name: 'kontrakt', channel: 'beta', keep_awake: 'off', max_concurrent: 1 }) : undefined,
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-guards-'));
  server = spawn('node', [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      CLAUDE_CRON_PORT: String(PORT),
      CLAUDE_CRON_DB_PATH: path.join(tmpDir, 'claude-cron.db'),
      CLAUDE_CRON_INBOX_DB_PATH: path.join(tmpDir, 'inbox.db'),
      CLAUDE_CRON_WORKSPACE: tmpDir,
      // Proxy /api/vps/* nie może wyjść do prawdziwego serwera, gdyby guard puścił.
      CLAUDE_CRON_VPS_URL: 'http://127.0.0.1:9',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForServerReady(server);
});

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGKILL');
    await exited;
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

for (const [method, pathname] of PRIVATE_ROUTES) {
  test(`guard XFF: ${method} ${pathname} z X-Forwarded-For → 403`, async () => {
    const res = await request(method, pathname, { 'X-Forwarded-For': '203.0.113.9' });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: GUARD_XFF_ERROR });
  });

  if (MUTATING.has(method) && pathname.startsWith('/api/')) {
    test(`guard cross-origin: ${method} ${pathname} z obcym Origin → 403`, async () => {
      const res = await request(method, pathname, { Origin: 'https://evil.example' });
      assert.equal(res.status, 403);
      // /api/inbox/members ma własny, wcześniejszy guard z tym samym skutkiem — liczy się
      // odmowa przed handlerem, nie który z dwóch guardów ją wydał.
      assert.ok(
        res.body && typeof res.body.error === 'string' && /cross-origin/i.test(res.body.error),
        `oczekiwano odmowy cross-origin, jest ${JSON.stringify(res.body)}`,
      );
    });
  }
}

test('odrzucone mutacje nie zostawiły śladu (guardy stoją przed handlerami)', async () => {
  const jobs = await request('GET', '/api/jobs');
  assert.equal(jobs.status, 200);
  assert.equal(jobs.body.filter((j) => j.name === 'kontrakt').length, 0);
  const members = await request('GET', '/api/inbox/members');
  assert.equal(members.status, 200);
  assert.equal(members.body.length, 0);
  const power = await request('GET', '/api/settings/power');
  assert.notEqual(power.body.mode, 'off');
  const channel = await request('GET', '/api/settings/update-channel');
  assert.notEqual(channel.body.channel, 'beta');
});

test('żądanie bez nagłówka Origin (Launcher przez requestUrl) przechodzi guard cross-origin', async () => {
  const res = await request('PUT', '/api/settings/concurrency');
  assert.equal(res.status, 200);
});

test('publiczny /webhook/:token działa z X-Forwarded-For (matcher przed guardem XFF)', async () => {
  const script = path.join(tmpDir, 'noop.js');
  fs.writeFileSync(script, '');
  const created = await fetch(url('/api/jobs'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'hook', job_type: 'script', command: script, max_retries: 0 }),
  });
  assert.equal(created.status, 201);
  const job = await created.json();
  const hook = await fetch(url(`/api/jobs/${job.id}/webhook`), { method: 'POST' });
  assert.equal(hook.status, 200);
  const { webhook_token: token } = await hook.json();
  assert.ok(token, 'brak webhook_token w odpowiedzi');

  const res = await request('GET', `/webhook/${token}`, { 'X-Forwarded-For': '203.0.113.9' });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test('publiczne /ask i /inbox z X-Forwarded-For nie trafiają w guard XFF', async () => {
  for (const [method, pathname] of [
    ['POST', '/ask/zly-token'],
    ['POST', '/inbox/v1/zly-token/ping'],
    ['GET', '/inbox/v2/zly-token/ping'],
  ]) {
    const res = await request(method, pathname, { 'X-Forwarded-For': '203.0.113.9' });
    assert.notDeepEqual(res.body, { error: GUARD_XFF_ERROR }, `${method} ${pathname} zatrzymany przez guard XFF`);
  }
});

test('kompletność tabeli: każdy literał /api/... w kodzie routera jest w PRIVATE_ROUTES', () => {
  const files = [path.join(__dirname, 'server.js')];
  const routesDir = path.join(__dirname, 'routes');
  if (fs.existsSync(routesDir)) {
    for (const name of fs.readdirSync(routesDir)) {
      if (name.endsWith('.js') && !name.endsWith('.test.js')) files.push(path.join(routesDir, name));
    }
  }
  const covered = PRIVATE_ROUTES.map(([, p]) => p);
  const missing = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const [, literal] of source.matchAll(/['"`](\/api\/[a-z0-9\-/]*)['"`]/g)) {
      const prefix = literal.replace(/\/$/, '');
      if (!covered.some((p) => p === prefix || p.startsWith(`${prefix}/`))) {
        missing.push(`${path.basename(file)}: ${literal}`);
      }
    }
  }
  assert.deepEqual(missing, [], 'nowe trasy bez wpisu w kontrakcie guardów');
});
