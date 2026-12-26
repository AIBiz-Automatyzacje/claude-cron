const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Token API (zagrożenie #15) na żywym procesie. Ruch „z sieci” symulujemy połączeniem na
// zewnętrzny adres IPv4 tej maszyny (serwer słucha na wszystkich interfejsach), więc
// remoteAddress nie jest loopbackiem. Maszyna bez takiego adresu = test pominięty.

const PORT = 7804;
const external = Object.values(os.networkInterfaces()).flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal);
const SKIP = external ? false : 'brak zewnętrznego adresu IPv4';

let tmpDir;
let server;
let token;

const local = (p) => `http://127.0.0.1:${PORT}${p}`;
const net = (p) => `http://${external.address}:${PORT}${p}`;

async function call(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    redirect: 'manual',
    headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  if (SKIP) return;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-token-http-'));
  server = spawn('node', [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      CLAUDE_CRON_PORT: String(PORT),
      CLAUDE_CRON_HOST: '0.0.0.0', // macOS i Windows domyślnie słuchają tylko na loopbacku
      CLAUDE_CRON_DB_PATH: path.join(tmpDir, 'claude-cron.db'),
      CLAUDE_CRON_INBOX_DB_PATH: path.join(tmpDir, 'inbox.db'),
      CLAUDE_CRON_WORKSPACE: tmpDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Serwer nie wystartował w 10s')), 10000);
    server.stdout.on('data', (c) => { if (c.toString().includes('Puls running')) { clearTimeout(timer); resolve(); } });
  });
  token = fs.readFileSync(path.join(tmpDir, 'api-token'), 'utf-8').trim();
});

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGKILL');
    await exited;
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('tryb domyślny off: ruch z sieci działa jak dotąd (nic się nie psuje po aktualizacji)', { skip: SKIP }, async () => {
  assert.equal((await call(net('/api/status'))).status, 200);
});

test('ustawienia ochrony: pełny token tylko lokalnie; zmiana z sieci odrzucona', { skip: SKIP }, async () => {
  const fromLocal = await call(local('/api/settings/api-auth'));
  assert.equal(fromLocal.data.token, token);
  assert.equal(fromLocal.data.mode, 'off');
  const fromNet = await call(net('/api/settings/api-auth'));
  assert.equal(fromNet.data.token, null);
  const put = await call(net('/api/settings/api-auth'), { method: 'PUT', body: { mode: 'remote' } });
  assert.equal(put.status, 403);
  assert.equal((await call(local('/api/settings/api-auth'))).data.mode, 'off');
});

test('tryb remote: z sieci bez tokenu 401, z Bearer 200; lokalnie bez tokenu 200', { skip: SKIP }, async () => {
  const on = await call(local('/api/settings/api-auth'), { method: 'PUT', body: { mode: 'remote' } });
  assert.equal(on.data.mode, 'remote');

  assert.equal((await call(net('/api/status'))).status, 401);
  assert.equal((await call(net('/'))).status, 401);
  assert.equal((await call(net('/api/status'), { headers: { Authorization: 'Bearer zly' } })).status, 401);
  assert.equal((await call(net('/api/status'), { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await call(local('/api/status'))).status, 200);
  // Nawet z tokenem z sieci nie da się wyłączyć ochrony.
  const off = await call(net('/api/settings/api-auth'), { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: { mode: 'off' } });
  assert.equal(off.status, 403);
});

test('tryb remote: link z tokenem ustawia ciasteczko, a ono otwiera panel', { skip: SKIP }, async () => {
  const login = await call(net(`/?puls_token=${token}`));
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), '/');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await call(net('/'), { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await call(net('/api/jobs'), { headers: { Cookie: cookie } })).status, 200);
});

test('publiczny webhook nie wymaga tokenu API (ma własny token)', { skip: SKIP }, async () => {
  const res = await call(net('/webhook/nieznany-token'));
  assert.equal(res.status, 404);
});
