const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const inst = require('./instance-file');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-instance-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('instanceFilePath: obok bazy (instancja testowa nie nadpisuje produkcji)', () => {
  assert.equal(inst.instanceFilePath(path.join('a', 'data', 'claude-cron.db')), path.join('a', 'data', 'instance.json'));
});

test('zapis i odczyt: pełna treść, bez pliku tymczasowego', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'instance.json');
  const info = inst.buildInstanceInfo({ port: 7790, pid: 123, repoDir: '/x', apiVersion: 2, now: new Date('2026-12-20T10:00:00Z') });
  inst.writeInstanceFile(file, info);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf-8')), {
    port: 7790, pid: 123, repo_dir: '/x', api_version: 2, started_at: '2026-12-20T10:00:00.000Z',
  });
  assert.deepEqual(fs.readdirSync(dir), ['instance.json']);
});

test('removeInstanceFile: kasuje tylko własny plik', (t) => {
  const file = path.join(tmp(t), 'instance.json');
  inst.writeInstanceFile(file, { pid: 999, port: 1 });
  assert.equal(inst.removeInstanceFile(file, 123), false);
  assert.ok(fs.existsSync(file));
  assert.equal(inst.removeInstanceFile(file, 999), true);
  assert.ok(!fs.existsSync(file));
  assert.equal(inst.removeInstanceFile(file, 999), false);
});
