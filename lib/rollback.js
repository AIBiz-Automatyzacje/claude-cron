// Powrót do poprzedniej wersji po nieudanych startach (krok 1, zagrożenie #9 z planu 2.0).
//
// Zła wersja na kanale stable = pętla restartów u wszystkich naraz. Serwer sam rozpoznaje
// nową wersję przy starcie (rewizja w data/version.json inna niż ostatnio widziana),
// liczy swoje starty i — gdy nowa wersja nie przepracowała CONFIRM_AFTER_MS, a startów
// było więcej niż MAX_UNCONFIRMED_STARTS — wraca do ostatniej POTWIERDZONEJ rewizji.
// Lekcja z Rerun: rollback dopiero po limicie startów, nie po pierwszej awarii (jedna
// awaria z restartem cofała tam wersję); poprzednią rewizję zwalniamy dopiero, gdy nowa
// przepracuje 5 minut.
//
// Działa tylko pod autostartem (`--supervised`): ręczny start nie ma kto wskrzesić.
// Sposób powrotu zależy od instalacji: git → checkout poprzedniego SHA; tarball (install.sh)
// → katalog `<instalacja>.previous`, który instalator zostawia przy aktualizacji.
// Windows (install.ps1) też zostawia `.previous`, ale katalogu z działającym node.exe
// (portable Node leży w `.node/` instalacji) nie da się przemianować. Zamianę robi więc
// odczepiony pomocnik PowerShell (WIN_HELPER) po wyjściu tego procesu, a potem odpala
// zadanie Harmonogramu — wtedy wstaje już stara wersja.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');

const MAX_UNCONFIRMED_STARTS = 3;
const CONFIRM_AFTER_MS = 5 * 60_000;

function emptyState() {
  return { current: null, previous: null, confirmed: true, starts: 0, rolled_back_from: null };
}

// Czysta decyzja przy starcie. `revision` = rewizja z data/version.json.
// Zwraca { state, rollbackTo } — rollbackTo = rewizja do przywrócenia albo null.
function planBoot(saved, revision) {
  const state = { ...emptyState(), ...(saved || {}) };
  if (!revision || revision === 'unknown') return { state, rollbackTo: null };

  if (state.current !== revision) {
    // Nowa wersja: poprzednią jest ostatnia POTWIERDZONA (niepotwierdzona mogła być zła).
    const previous = state.confirmed ? state.current : state.previous;
    const fresh = { current: revision, previous, confirmed: false, starts: 1, rolled_back_from: state.rolled_back_from };
    return { state: fresh, rollbackTo: null };
  }

  const next = { ...state, starts: state.starts + 1 };
  if (!next.confirmed && next.starts > MAX_UNCONFIRMED_STARTS && next.previous) {
    return { state: next, rollbackTo: next.previous };
  }
  return { state: next, rollbackTo: null };
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[rollback] nieczytelny ${file}: ${err.message}`);
    return null;
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

// Stan po powrocie: przywrócona rewizja jest potwierdzona (działała), a zła zapamiętana,
// żeby updater nie zainstalował jej ponownie przy następnym sprawdzeniu.
function afterRollback(state, restored) {
  return { current: restored, previous: null, confirmed: true, starts: 0, rolled_back_from: state.current };
}

// Pomocnik zamiany katalogów na Windowsie. Ta sama kolejność co restoreCode('dir'):
// instalacja → .failed, .previous → instalacja, data/ i .node/ wracają z .failed.
// Czeka najpierw na wyjście procesu serwera (pliki bazy i node.exe są zablokowane).
// Log w katalogu tymczasowym, bo data/ jest w trakcie przenosin.
const WIN_HELPER = [
  'param([string]$InstallDir, [int]$WaitPid, [string]$TaskName, [string]$LogFile)',
  '$ErrorActionPreference = "Stop"',
  'function Log($m) { Add-Content -LiteralPath $LogFile -Value ("{0} {1}" -f (Get-Date -Format s), $m) }',
  'try {',
  '  try { Wait-Process -Id $WaitPid -Timeout 60 -ErrorAction Stop } catch { }',
  '  $prev = "$InstallDir.previous"; $failed = "$InstallDir.failed"',
  '  if (-not (Test-Path -LiteralPath $prev)) { throw "brak $prev" }',
  '  if (Test-Path -LiteralPath $failed) { Remove-Item -LiteralPath $failed -Recurse -Force }',
  '  Move-Item -LiteralPath $InstallDir -Destination $failed',
  '  Move-Item -LiteralPath $prev -Destination $InstallDir',
  '  foreach ($keep in @("data", ".node")) {',
  '    $from = Join-Path $failed $keep',
  '    if (-not (Test-Path -LiteralPath $from)) { continue }',
  '    $to = Join-Path $InstallDir $keep',
  '    if (Test-Path -LiteralPath $to) { Remove-Item -LiteralPath $to -Recurse -Force }',
  '    Move-Item -LiteralPath $from -Destination $to',
  '  }',
  '  Log "powrot gotowy: $InstallDir"',
  '} catch { Log ("powrot nieudany: " + $_.Exception.Message) }',
  'if ($TaskName) { & schtasks.exe /Run /TN $TaskName | Out-Null }',
].join('\r\n');

// Odpala pomocnika odczepionego od procesu serwera. Skrypt trafia do katalogu
// tymczasowego — ten w instalacji zaraz zmieni miejsce.
function spawnWinHelper({ repoDir, pid = process.pid, taskName, spawnImpl = spawn, fsImpl = fs, tmpDir = os.tmpdir() }) {
  const script = path.join(tmpDir, `puls-rollback-${pid}.ps1`);
  fsImpl.writeFileSync(script, WIN_HELPER);
  const child = spawnImpl('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-InstallDir', repoDir, '-WaitPid', String(pid), '-TaskName', taskName || '',
    '-LogFile', path.join(tmpDir, 'puls-rollback.log'),
  ], { detached: true, stdio: 'ignore', windowsHide: true, cwd: tmpDir });
  child.unref();
}

// I/O: przywrócenie kodu. Git — checkout poprzedniego SHA na tej samej gałęzi.
// Tarball — zamiana katalogów z przeniesieniem data/ i .node/ (dane zostają z nową wersją).
function restoreCode({ repoDir, revision, run = execFileSync, fsImpl = fs, platform = process.platform, spawnHelper = spawnWinHelper }) {
  if (fsImpl.existsSync(path.join(repoDir, '.git'))) {
    const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim();
    run('git', ['checkout', '-B', branch === 'HEAD' ? 'stable' : branch, revision], { cwd: repoDir, stdio: 'pipe' });
    return 'git';
  }
  const previousDir = `${repoDir}.previous`;
  if (!fsImpl.existsSync(previousDir)) throw new Error(`brak ${previousDir} — nie ma do czego wrócić`);
  if (platform === 'win32') {
    spawnHelper({ repoDir, taskName: require('./autostart-win').WIN_TASK_NAME });
    return 'dir-win';
  }
  const failedDir = `${repoDir}.failed`;
  fsImpl.rmSync(failedDir, { recursive: true, force: true });
  fsImpl.renameSync(repoDir, failedDir);
  fsImpl.renameSync(previousDir, repoDir);
  for (const keep of ['data', '.node']) {
    const from = path.join(failedDir, keep);
    if (!fsImpl.existsSync(from)) continue;
    fsImpl.rmSync(path.join(repoDir, keep), { recursive: true, force: true });
    fsImpl.renameSync(from, path.join(repoDir, keep));
  }
  return 'dir';
}

// Wołane przy starcie pod autostartem. Zwraca true, gdy kod został przywrócony — wtedy
// proces ma się zakończyć, a launchd/systemd/Harmonogram wstanie już ze starą wersją.
function checkOnBoot({ file, repoDir, revision, writeVersion, log = console.warn }) {
  const { state, rollbackTo } = planBoot(readState(file), revision);
  if (!rollbackTo) {
    writeState(file, state);
    return false;
  }
  try {
    const kind = restoreCode({ repoDir, revision: rollbackTo });
    // Po zamianie katalogów data/ jest już w przywróconej instalacji — ta sama ścieżka.
    writeState(file, afterRollback(state, rollbackTo));
    writeVersion({ revision: rollbackTo, source: `rollback-${kind}` });
    log(`[rollback] Wersja ${state.current} nie wstała ${state.starts} razy — wróciłem do ${rollbackTo} (${kind}).`);
    return true;
  } catch (err) {
    // Nieudany powrót nie może zablokować startu: zapisujemy licznik i próbujemy dalej.
    writeState(file, { ...state, previous: null });
    log(`[rollback] Powrót do ${rollbackTo} nie powiódł się: ${err.message}`);
    return false;
  }
}

// Wołane po CONFIRM_AFTER_MS działania: nowa wersja uznana za dobrą.
function confirm(file) {
  const state = readState(file);
  if (!state || state.confirmed) return;
  writeState(file, { ...state, confirmed: true, starts: 0 });
}

module.exports = {
  MAX_UNCONFIRMED_STARTS,
  CONFIRM_AFTER_MS,
  planBoot,
  afterRollback,
  restoreCode,
  spawnWinHelper,
  WIN_HELPER,
  checkOnBoot,
  confirm,
  readState,
};
