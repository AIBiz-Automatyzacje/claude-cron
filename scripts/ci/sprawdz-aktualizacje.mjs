#!/usr/bin/env node
// Prawdziwa aktualizacja zwykłej instalacji (bez repozytorium git) na osobnym porcie i katalogu:
// kopia bieżącego kodu bez .git, serwer z zadaniem i ustawieniem w bazie, potem komenda, którą
// uruchamia przycisk „Zaktualizuj” na Macu. Najpierw nieudana (serwer ma żyć dalej i podać
// powód), potem udana. Działa na macOS i Linuksie.
//
// Użycie: node scripts/ci/sprawdz-aktualizacje.mjs <pełny SHA wypchniętego commita>

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { planUpdate, failureReason } = require('../../lib/updater.js');

const revision = process.argv[2];
assert.match(revision || '', /^[0-9a-f]{40}$/, 'podaj pełny SHA');

const PORT = 7833;
const BASE = `http://127.0.0.1:${PORT}`;
const repo = path.resolve(import.meta.dirname, '../..');
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'puls aktualizacja-')));
const installDir = path.join(sandbox, 'claude-cron');
// Log aktualizacji ląduje w katalogu domowym, więc piaskownica podstawia własny.
process.env.HOME = sandbox;
const env = { ...process.env, CLAUDE_CRON_PORT: String(PORT), CLAUDE_CRON_WORKSPACE: sandbox };
delete env.CLAUDE_CRON_REF;

const api = async (pathname, method = 'GET', body) => {
  const res = await fetch(`${BASE}${pathname}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return res.json();
};

async function waitFor(label, check, seconds = 60) {
  for (let i = 0; i < seconds * 2; i += 1) {
    const value = await check().catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Nie doczekałem się: ${label}`);
}

function runUpdate(pid, target) {
  const plan = planUpdate({ platform: 'darwin', repoDir: installDir, revision: target, pid, hasGit: false });
  const child = spawn(plan.command, plan.args, { cwd: plan.cwd, detached: true, stdio: 'ignore', env });
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, log: fs.readFileSync(plan.logFile, 'utf8') })));
}

let pid;
try {
  fs.mkdirSync(installDir);
  execFileSync('/bin/sh', ['-c', 'git archive HEAD | tar -x -C "$1"', 'sh', installDir], { cwd: repo });
  fs.cpSync(path.join(repo, 'node_modules'), path.join(installDir, 'node_modules'), { recursive: true });

  // Systemowy Node, więc instalator musi zatrzymać serwer po PID-zie, nie po ścieżce.
  const old = spawn(process.execPath, ['server.js'], { cwd: installDir, env, stdio: 'ignore', detached: true });
  pid = old.pid;
  await waitFor('start starego serwera', () => api('/api/status'));
  await api('/api/jobs', 'POST', { name: 'Moje zadanie', arguments: 'test', cron_expr: '0 6 * * *' });
  await api('/api/settings/notifications', 'PUT', { telegram_chat_id: '123456789' });
  const settings = await api('/api/settings/notifications');

  const failed = await runUpdate(pid, '0'.repeat(40));
  assert.notEqual(failed.code, 0);
  assert.ok(failureReason(failed.log), `brak powodu w logu:\n${failed.log}`);
  assert.equal((await api('/api/jobs')).filter((job) => job.name === 'Moje zadanie').length, 1);
  console.log(`[ok] Nieudana aktualizacja: serwer działa, powód: ${failureReason(failed.log)}`);

  const done = await runUpdate(pid, revision);
  assert.equal(done.code, 0, done.log);
  const status = await waitFor('nowa wersja', async () => {
    const value = await api('/api/status');
    return value.version.revision === revision && value;
  });
  assert.ok((await api('/api/jobs')).some((job) => job.name === 'Moje zadanie' && job.cron_expr === '0 6 * * *'), 'zadanie zniknęło');
  assert.deepEqual(await api('/api/settings/notifications'), settings);
  assert.throws(() => process.kill(pid, 0), 'stary serwer nadal działa');
  assert.notEqual((await api('/api/update')).status, 'unknown');
  console.log(`[ok] Zaktualizowano do ${status.version.revision}, zadania i ustawienia zostały.`);
} finally {
  // Nowy serwer startuje instalator, więc szukamy go po katalogu instalacji.
  const list = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  const pids = list.split('\n').filter((line) => line.includes(`${installDir}/`) && line.includes('server.js')).map((line) => Number(line.trim().split(/\s+/)[0]));
  for (const id of [pid, ...pids]) { try { process.kill(id, 'SIGKILL'); } catch { /* już nie żyje */ } }
  await new Promise((resolve) => setTimeout(resolve, 500));
  fs.rmSync(sandbox, { recursive: true, force: true });
}
