const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Restart Pulsa na żywym procesie: zamykanie z trwającym przebiegiem, dokończenie po
// starcie (#17), drugi proces na zajętym porcie i kolejka zastana w bazie. To ścieżki,
// których nie widać w testach modułów — błąd siedział w KOLEJNOŚCI kroków server.js.
// Windows nie ma SIGTERM dla procesu Node (kill = natychmiastowe ubicie), więc testy
// zamykania biegną na macOS i Linuksie.

const PORT = 7811;
const FAKE_CLAUDE = path.join(__dirname, 'scripts', 'dev', 'fake-claude.mjs');
const IS_WIN = process.platform === 'win32';
const POSIX = IS_WIN ? 'Windows nie ma SIGTERM' : false;

let tmpDir;
let servers = [];

before(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-restart-')); });
after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

let dbPath;
let counter = 0;
beforeEach(() => { dbPath = path.join(tmpDir, `baza-${counter++}`, 'claude-cron.db'); fs.mkdirSync(path.dirname(dbPath)); });
afterEach(async () => {
  for (const s of servers) if (s.proc.exitCode === null && s.proc.signalCode === null) { s.proc.kill('SIGKILL'); await s.exited; }
  servers = [];
});

function start() {
  const proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env, CLAUDE_CRON_PORT: String(PORT), CLAUDE_CRON_DB_PATH: dbPath,
      CLAUDE_CRON_INBOX_DB_PATH: path.join(path.dirname(dbPath), 'inbox.db'),
      CLAUDE_CRON_WORKSPACE: tmpDir, CLAUDE_CRON_CLAUDE_BIN: FAKE_CLAUDE, CLAUDE_CRON_AUTO_UPDATE: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const server = { proc, output: '' };
  server.exited = new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
  server.ready = new Promise((resolve, reject) => {
    const onData = (c) => { server.output += c; if (server.output.includes('Puls running')) resolve(); };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.once('exit', () => reject(new Error(`serwer zakończył się przed startem: ${server.output}`)));
  });
  server.ready.catch(() => {});
  servers.push(server);
  return server;
}

async function call(method, pathname, body, headers = {}) {
  const res = await fetch(`http://localhost:${PORT}${pathname}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function waitFor(read, label) {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`nie doczekałem się: ${label}`);
}

test('SIGTERM w trakcie przebiegu: szybkie wyjście, agent ubity, po starcie JEDNO dokończenie', { skip: POSIX }, async () => {
  const first = start();
  await first.ready;
  const job = (await call('POST', '/api/jobs', { name: 'Długa', arguments: '[atrapa:sleep=30]', run_on_wake: 1 })).body;
  // Przebieg z harmonogramu wstawiamy wprost do bazy: cron ma rozdzielczość minuty.
  const { DatabaseSync } = require('node:sqlite');
  const insert = new DatabaseSync(dbPath);
  insert.prepare("INSERT INTO runs (job_id, status, trigger_type, queued_at) VALUES (?, 'queued', 'scheduled', ?)").run(job.id, new Date().toISOString());
  insert.close();
  await call('POST', `/api/jobs/${job.id}/trigger`); // budzi kolejkę; czeka za przebiegiem wyżej
  const running = await waitFor(async () => (await call('GET', '/api/status')).body.current_run, 'przebieg w toku');

  const stoppedAt = Date.now();
  first.proc.kill('SIGTERM');
  assert.equal(await first.exited, 0);
  assert.ok(Date.now() - stoppedAt < 4000, 'zamykanie nie może czekać na połączenia panelu ani agenta');

  const second = start();
  await second.ready;
  const runs = (await call('GET', '/api/runs?fields=meta')).body;
  const interrupted = runs.find((r) => r.id === running.id);
  assert.deepEqual([interrupted.status, interrupted.error_msg], ['killed', 'Przerwany — restart serwera']);
  assert.equal(runs.filter((r) => r.trigger_type === 'resume').length, 1);
  assert.equal(runs.filter((r) => r.trigger_type === 'wake').length, 0);
});

test('drugi proces na tym samym porcie nie rusza przebiegów pierwszego', async () => {
  const first = start();
  await first.ready;
  const script = path.join(tmpDir, 'dlugi.js');
  fs.writeFileSync(script, 'setTimeout(() => {}, 60000);\n');
  const job = (await call('POST', '/api/jobs', { name: 'Trwa', job_type: 'script', command: script, max_retries: 0 })).body;
  const run = (await call('POST', `/api/jobs/${job.id}/trigger`)).body;
  await waitFor(async () => (await call('GET', '/api/status')).body.current_run, 'przebieg w toku');

  const second = start();
  assert.equal(await second.exited, 1);
  assert.match(second.output, /Port 7811 jest zajęty/);
  assert.equal((await call('GET', `/api/runs/${run.id}`)).body.status, 'running');
  await call('POST', `/api/runs/${run.id}/kill`);
});

test('kolejka zastana w bazie rusza po starcie bez nowego bodźca', async () => {
  const first = start();
  await first.ready;
  const script = path.join(tmpDir, 'szybki.js');
  fs.writeFileSync(script, "console.log('zażółć');\n");
  const job = (await call('POST', '/api/jobs', { name: 'Czeka', job_type: 'script', command: script, max_retries: 0 })).body;
  first.proc.kill('SIGKILL');
  await first.exited;
  const { DatabaseSync } = require('node:sqlite');
  const insert = new DatabaseSync(dbPath);
  const { lastInsertRowid } = insert.prepare("INSERT INTO runs (job_id, status, trigger_type, queued_at) VALUES (?, 'queued', 'webhook', ?)").run(job.id, new Date().toISOString());
  insert.close();

  await start().ready;
  const done = await waitFor(async () => {
    const r = (await call('GET', `/api/runs/${lastInsertRowid}`)).body;
    return r.status === 'success' ? r : null;
  }, 'zastany przebieg wykonany');
  assert.equal(done.stdout.trim(), 'zażółć');
});

function rawGet(host) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/api/jobs', headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
}

test('API: obcy Host z loopbacku 403, zły cron 400, za duży webhook 413, anulowanie z kolejki', async () => {
  await start().ready;
  assert.equal(await rawGet('evil.com:7811'), 403);
  assert.equal(await rawGet('localhost:7811'), 200);

  const badCron = await call('POST', '/api/jobs', { name: 'x', arguments: 'y', cron_expr: 'codziennie o 8' });
  assert.equal(badCron.status, 400);
  assert.match(badCron.body.error, /cron_expr/);

  const script = path.join(tmpDir, 'kolejka.js');
  fs.writeFileSync(script, 'setTimeout(() => {}, 60000);\n');
  const job = (await call('POST', '/api/jobs', { name: 'Kolejka', job_type: 'script', command: script, max_retries: 0 })).body;
  assert.equal((await call('PUT', `/api/jobs/${job.id}`, { cron_expr: '99 * * * *' })).status, 400);
  const { webhook_token: token } = (await call('POST', `/api/jobs/${job.id}/webhook`)).body;
  const tooBig = await call('POST', `/webhook/${token}`, { x: 'a'.repeat(1024 * 1024) });
  assert.equal(tooBig.status, 413);

  const active = (await call('POST', `/api/jobs/${job.id}/trigger`)).body;
  const waiting = (await call('POST', `/api/jobs/${job.id}/trigger`)).body;
  assert.deepEqual((await call('POST', `/api/runs/${waiting.id}/kill`)).body, { killed: true, cancelled: true });
  const cancelled = (await call('GET', `/api/runs/${waiting.id}`)).body;
  assert.deepEqual([cancelled.status, cancelled.error_msg, cancelled.started_at], ['killed', 'Anulowany przed startem', null]);
  assert.deepEqual((await call('POST', `/api/runs/${active.id}/kill`)).body, { killed: true });
});
