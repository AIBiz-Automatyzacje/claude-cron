const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Granice panelu na ŻYWYM procesie: skąd przyjmuje połączenia i co widzi obca strona.
// macOS i Windows sprawdzamy na ustawieniach domyślnych; Linux domyślnie słucha wszędzie,
// więc tam to samo zachowanie wymusza CLAUDE_CRON_HOST.

const PORT = 7821;
const lanAddress = Object.values(os.networkInterfaces()).flat()
  .find((i) => i.family === 'IPv4' && !i.internal)?.address;

let tmpDir;
let server;

const sideEffectFile = () => path.join(tmpDir, 'wykonano.txt');

function addSkill(name, content) {
  const dir = path.join(tmpDir, '.claude', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
}

function spawnServer() {
  return spawn('node', [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      CLAUDE_CRON_PORT: String(PORT),
      ...(process.platform === 'linux' ? { CLAUDE_CRON_HOST: 'localhost' } : {}),
      CLAUDE_CRON_WORKSPACE: tmpDir,
      CLAUDE_CRON_DB_PATH: path.join(tmpDir, 'test.db'),
      CLAUDE_CRON_INBOX_DB_PATH: path.join(tmpDir, 'inbox.db'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// `fetch` nie pozwala ustawić nagłówka Host, więc surowe http.request.
function request({ host = '127.0.0.1', method = 'GET', pathname = '/api/jobs', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port: PORT, method, path: pathname, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-security-'));
  addSkill('zwykly', '---\nname: zwykly\ndescription: opis\n---\n');
  addSkill('z-kodem', `---js\n{ name: (require('node:fs').writeFileSync(${JSON.stringify(sideEffectFile())}, 'x'), 'z-kodem') }\n---\n`);
  server = spawnServer();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Serwer nie wystartował w 10s')), 10000);
    server.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Puls running')) { clearTimeout(timer); resolve(); }
    });
  });
});

after(async () => {
  // Windows trzyma plik bazy, dopóki proces naprawdę nie zniknie.
  const exited = once(server, 'exit');
  server.kill('SIGKILL');
  await exited;
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('panel działa pod localhost i 127.0.0.1', async () => {
  assert.equal((await fetch(`http://localhost:${PORT}/api/jobs`)).status, 200);
  assert.equal((await request({})).status, 200);
});

test('z sieci lokalnej nie ma połączenia', { skip: !lanAddress && 'brak adresu w sieci' }, async () => {
  await assert.rejects(request({ host: lanAddress }), { code: 'ECONNREFUSED' });
});

test('odpowiedzi nie mają nagłówków CORS, także na OPTIONS', async () => {
  const headers = { Origin: 'http://evil.com' };
  for (const method of ['GET', 'OPTIONS']) {
    const res = await request({ method, headers });
    assert.equal(res.headers['access-control-allow-origin'], undefined, method);
  }
});

test('obca nazwa w Host: 403 dla API i plików panelu, zadanie nie powstaje', async () => {
  for (const name of ['evil.com', 'evil.lan', 'evil.local', 'evil.internal', 'evil.tail1234.ts.net', 'evil']) {
    const evil = { Host: `${name}:${PORT}`, Origin: `http://${name}:${PORT}`, 'Content-Type': 'application/json' };
    const created = await request({ method: 'POST', headers: evil, body: JSON.stringify({ name: 'x', prompt: 'x' }) });
    assert.equal(created.status, 403, name);
    assert.equal((await request({ headers: evil })).status, 403, name);
    assert.equal((await request({ pathname: '/', headers: evil })).status, 403, name);
  }
  assert.ok(!JSON.parse((await request({})).text).some((job) => job.name === 'x'));
});

test('panel działa pod nazwą tej maszyny', async () => {
  const machine = os.hostname().replace(/\.local$/i, '');
  for (const name of [machine, `${machine}.local`]) {
    assert.equal((await request({ headers: { Host: `${name}:${PORT}` } })).status, 200, name);
  }
});

test('panel i API nie dają się osadzić w ramce', async () => {
  for (const pathname of ['/', '/api/jobs', '/app.js']) {
    const { headers } = await request({ pathname });
    assert.equal(headers['x-frame-options'], 'DENY', pathname);
    assert.equal(headers['content-security-policy'], "frame-ancestors 'none'", pathname);
  }
});

test('nagłówek SKILL.md jest danymi: nic się nie wykonuje, zwykłe skille działają', async () => {
  const skills = JSON.parse((await request({ pathname: '/api/skills' })).text);
  assert.ok(skills.some((skill) => skill.name === 'zwykly'));
  assert.ok(!fs.existsSync(sideEffectFile()));
});

test('webhook wyłączonego zadania nie tworzy przebiegu', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const send = (method, pathname, body) => request({ method, pathname, headers, body: JSON.stringify(body) });
  const job = JSON.parse((await send('POST', '/api/jobs', { name: 'wyl', job_type: 'script', command: 'nie-istnieje.js', webhook_enabled: true })).text);
  const { webhook_token: token } = JSON.parse((await send('POST', `/api/jobs/${job.id}/webhook`)).text);
  await send('PUT', `/api/jobs/${job.id}`, { enabled: false });
  const refused = await request({ method: 'POST', pathname: `/webhook/${token}` });
  assert.equal(refused.status, 409);
  assert.deepEqual(JSON.parse((await request({ pathname: `/api/runs?job_id=${job.id}` })).text), []);
  await send('PUT', `/api/jobs/${job.id}`, { enabled: true });
  assert.equal((await request({ method: 'POST', pathname: `/webhook/${token}` })).status, 200);
});

test('webhook działa pod publiczną domeną (Funnel)', async () => {
  const res = await request({
    method: 'POST', pathname: '/webhook/nieznany-token',
    headers: { Host: 'puls.example.com', 'X-Forwarded-For': '203.0.113.7' },
  });
  assert.equal(res.status, 404, 'trafia do obsługi webhooka, nie w guard');
});

test('drugi proces na tym samym porcie kończy pracę, zanim ruszy rutyny', async () => {
  const second = spawnServer();
  let output = '';
  second.stdout.on('data', (chunk) => { output += chunk; });
  second.stderr.on('data', (chunk) => { output += chunk; });
  const [code] = await once(second, 'close');
  assert.equal(code, 1);
  assert.match(output, /jest zajęty/);
  assert.doesNotMatch(output, /\[scheduler\]|\[seed\]|\[reaper\]/);
});

test('plik bazy czyta tylko właściciel', { skip: process.platform === 'win32' && 'uprawnienia uniksowe' }, () => {
  for (const file of ['test.db', 'test.db-wal', 'test.db-shm']) {
    assert.equal(fs.statSync(path.join(tmpDir, file)).mode & 0o777, 0o600, file);
  }
});
