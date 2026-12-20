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
// Windows (install.ps1) na razie bez powrotu — zip nie zostawia poprzedniej kopii.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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

// I/O: przywrócenie kodu. Git — checkout poprzedniego SHA na tej samej gałęzi.
// Tarball — zamiana katalogów z przeniesieniem data/ i .node/ (dane zostają z nową wersją).
function restoreCode({ repoDir, revision, run = execFileSync, fsImpl = fs }) {
  if (fsImpl.existsSync(path.join(repoDir, '.git'))) {
    const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim();
    run('git', ['checkout', '-B', branch === 'HEAD' ? 'stable' : branch, revision], { cwd: repoDir, stdio: 'pipe' });
    return 'git';
  }
  const previousDir = `${repoDir}.previous`;
  if (!fsImpl.existsSync(previousDir)) throw new Error(`brak ${previousDir} — nie ma do czego wrócić`);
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
  checkOnBoot,
  confirm,
  readState,
};
