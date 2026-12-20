const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const rb = require('./rollback');

describe('planBoot', () => {
  it('pierwsza znana wersja: zapamiętana, bez poprzedniej, bez powrotu', () => {
    const { state, rollbackTo } = rb.planBoot(null, 'aaa');
    assert.equal(rollbackTo, null);
    assert.deepEqual([state.current, state.previous, state.confirmed, state.starts], ['aaa', null, false, 1]);
  });

  it('nowa wersja po potwierdzonej: poprzednia = potwierdzona', () => {
    const { state } = rb.planBoot({ current: 'aaa', previous: null, confirmed: true, starts: 0 }, 'bbb');
    assert.deepEqual([state.current, state.previous, state.confirmed], ['bbb', 'aaa', false]);
  });

  it('nowa wersja po NIEpotwierdzonej: poprzednia zostaje ta ostatnia dobra', () => {
    const { state } = rb.planBoot({ current: 'bbb', previous: 'aaa', confirmed: false, starts: 2 }, 'ccc');
    assert.equal(state.previous, 'aaa');
  });

  it('niepotwierdzona wersja: powrót dopiero po przekroczeniu limitu startów', () => {
    let saved = { current: 'bbb', previous: 'aaa', confirmed: false, starts: 1 };
    const decisions = [];
    for (let i = 0; i < rb.MAX_UNCONFIRMED_STARTS; i += 1) {
      const plan = rb.planBoot(saved, 'bbb');
      decisions.push(plan.rollbackTo);
      saved = plan.state;
    }
    assert.deepEqual(decisions, [null, null, 'aaa']);
  });

  it('potwierdzona wersja nigdy nie wraca; nieznana rewizja nic nie zmienia', () => {
    assert.equal(rb.planBoot({ current: 'bbb', previous: 'aaa', confirmed: true, starts: 50 }, 'bbb').rollbackTo, null);
    assert.equal(rb.planBoot({ current: 'bbb', previous: 'aaa', confirmed: false, starts: 50 }, 'unknown').rollbackTo, null);
  });
});

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('restoreCode (tarball)', () => {
  it('zamienia katalogi, a data/ i .node/ zostają z bieżącej instalacji', (t) => {
    const base = tmp(t);
    const repo = path.join(base, 'claude-cron');
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'server.js'), 'nowa');
    fs.writeFileSync(path.join(repo, 'data', 'claude-cron.db'), 'baza');
    fs.mkdirSync(`${repo}.previous`);
    fs.writeFileSync(path.join(`${repo}.previous`, 'server.js'), 'stara');

    assert.equal(rb.restoreCode({ repoDir: repo, revision: 'aaa', platform: 'linux' }), 'dir');

    assert.equal(fs.readFileSync(path.join(repo, 'server.js'), 'utf-8'), 'stara');
    assert.equal(fs.readFileSync(path.join(repo, 'data', 'claude-cron.db'), 'utf-8'), 'baza');
    assert.equal(fs.existsSync(`${repo}.previous`), false);
  });

  it('brak kopii poprzedniej wersji = błąd (także na Windowsie, bez odpalania pomocnika)', (t) => {
    const repo = path.join(tmp(t), 'claude-cron');
    fs.mkdirSync(repo);
    let spawned = false;
    for (const platform of ['linux', 'win32']) {
      assert.throws(
        () => rb.restoreCode({ repoDir: repo, revision: 'aaa', platform, spawnHelper: () => { spawned = true; } }),
        /nie ma do czego wrócić/,
      );
    }
    assert.equal(spawned, false);
  });
});

describe('restoreCode (Windows, zip)', () => {
  it('nie rusza katalogów w procesie — zleca zamianę pomocnikowi z nazwą zadania', (t) => {
    const repo = path.join(tmp(t), 'claude-cron');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'server.js'), 'nowa');
    fs.mkdirSync(`${repo}.previous`);
    const calls = [];

    const kind = rb.restoreCode({ repoDir: repo, revision: 'aaa', platform: 'win32', spawnHelper: (o) => calls.push(o) });

    assert.equal(kind, 'dir-win');
    assert.deepEqual(calls, [{ repoDir: repo, taskName: 'ClaudeCron' }]);
    assert.equal(fs.readFileSync(path.join(repo, 'server.js'), 'utf-8'), 'nowa');
    assert.equal(fs.existsSync(`${repo}.previous`), true);
  });

  it('spawnWinHelper: skrypt w katalogu tymczasowym, proces odczepiony z PID-em serwera', (t) => {
    const tmpDir = tmp(t);
    const calls = [];
    const child = { unref: () => calls.push('unref') };
    rb.spawnWinHelper({
      repoDir: 'C:\\Puls\\claude-cron', pid: 4242, taskName: 'ClaudeCron', tmpDir,
      spawnImpl: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return child; },
    });
    const script = path.join(tmpDir, 'puls-rollback-4242.ps1');
    assert.equal(fs.readFileSync(script, 'utf-8'), rb.WIN_HELPER);
    const [{ cmd, args, opts }, last] = calls;
    assert.equal(cmd, 'powershell.exe');
    assert.deepEqual(args.slice(args.indexOf('-File'), args.indexOf('-File') + 8),
      ['-File', script, '-InstallDir', 'C:\\Puls\\claude-cron', '-WaitPid', '4242', '-TaskName', 'ClaudeCron']);
    assert.equal(opts.detached, true);
    assert.equal(opts.cwd, tmpDir);
    assert.equal(last, 'unref');
  });

  // Prawdziwy PowerShell tylko na Windowsie (CI windows-latest): pomocnik robi tę samą
  // zamianę co ścieżka POSIX — stara wersja wraca, data/ i .node/ zostają.
  it('pomocnik PowerShell zamienia katalogi jak restoreCode na POSIX', { skip: process.platform !== 'win32' }, (t) => {
    const base = tmp(t);
    const repo = path.join(base, 'claude-cron');
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.node'));
    fs.writeFileSync(path.join(repo, 'server.js'), 'nowa');
    fs.writeFileSync(path.join(repo, 'data', 'claude-cron.db'), 'baza');
    fs.writeFileSync(path.join(repo, '.node', 'node.exe'), 'node');
    fs.mkdirSync(`${repo}.previous`);
    fs.writeFileSync(path.join(`${repo}.previous`, 'server.js'), 'stara');
    const script = path.join(base, 'helper.ps1');
    fs.writeFileSync(script, rb.WIN_HELPER);
    const logFile = path.join(base, 'helper.log');

    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-InstallDir', repo, '-WaitPid', '999999', '-LogFile', logFile], { stdio: 'pipe' });

    assert.equal(fs.readFileSync(path.join(repo, 'server.js'), 'utf-8'), 'stara');
    assert.equal(fs.readFileSync(path.join(repo, 'data', 'claude-cron.db'), 'utf-8'), 'baza');
    assert.equal(fs.readFileSync(path.join(repo, '.node', 'node.exe'), 'utf-8'), 'node');
    assert.equal(fs.existsSync(`${repo}.previous`), false);
    assert.match(fs.readFileSync(logFile, 'utf-8'), /powrot gotowy/);
  });
});

describe('checkOnBoot (git)', () => {
  it('czwarty start niepotwierdzonej wersji: checkout poprzedniego SHA, wersja i stan zapisane', (t) => {
    const repo = tmp(t);
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf-8' }).trim();
    git('init', '-q', '-b', 'stable');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'v1');
    const v1 = git('rev-parse', 'HEAD');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'v2');
    const v2 = git('rev-parse', 'HEAD');
    const file = path.join(repo, 'data', 'rollback.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ current: v1, previous: null, confirmed: true, starts: 0 }));
    const versions = [];
    const opts = { file, repoDir: repo, revision: v2, writeVersion: (v) => versions.push(v), log: () => {} };

    const results = [1, 2, 3, 4].map(() => rb.checkOnBoot(opts));

    assert.deepEqual(results, [false, false, false, true]);
    assert.equal(git('rev-parse', 'HEAD'), v1);
    assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'stable');
    assert.deepEqual(versions, [{ revision: v1, source: 'rollback-git' }]);
    assert.equal(rb.readState(file).rolled_back_from, v2);
  });
});
