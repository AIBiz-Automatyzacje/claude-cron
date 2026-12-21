#!/usr/bin/env node
// Nocna aktualizacja Pulsa na serwerze (cron 02:00 z install-vps.sh), zagrożenie #6 z planu 2.0.
//
// Stary cron robił `git pull && … && systemctl restart`: szedł za bieżącą gałęzią zamiast
// kanału, restartował nawet bez nowego kodu i ubijał trwające rutyny. Ten skrypt:
//   1. bierze gałąź kanału z Pulsa (GET /api/settings/update-channel; brak = stable),
//   2. kończy bez restartu, gdy nie ma nic nowego,
//   3. czeka na przerwę (zero trwających i zakolejkowanych przebiegów), najwyżej godzinę —
//      potem rezygnuje i próbuje następnej nocy (zagrożenie #8),
//   4. przełącza kod na gałąź kanału, doinstalowuje zależności, gdy zmienił się lockfile,
//   5. sprawdza Node (cron-node-guard.sh) i restartuje usługę przez sudo (wpis w sudoers).
// Uruchamiany jako user usługi z katalogu instalacji: node scripts/aktualizuj-serwer.mjs --guard <ścieżka>

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const IDLE_WAIT_MS = 60 * 60_000;
export const IDLE_POLL_MS = 30_000;
const SERVICE_NAME = 'claude-cron';
const CHANNELS = ['stable', 'beta'];

// Czysta decyzja: czy jest co aktualizować. `isOlder` = pobrany commit jest przodkiem
// zainstalowanego (np. powrót z bety na stable) — nie cofamy kodu, który zmigrował już bazę.
export function needsUpdate({ head, fetched, branch, ref, isOlder = false }) {
  if (isOlder && head !== fetched) return false;
  return head !== fetched || branch !== ref;
}

// Czysta decyzja o przerwie: serwer bez trwających i zakolejkowanych przebiegów.
// Brak odpowiedzi serwera (nie działa) = przerwa — nie ma czego przerywać.
export function isIdle(status) {
  if (!status) return true;
  const running = Array.isArray(status.current_runs) ? status.current_runs.length : 0;
  return running === 0 && !(status.queue_length > 0);
}

export function pickRef(channelResponse) {
  const ref = channelResponse && channelResponse.ref;
  return typeof ref === 'string' && ref.trim() ? ref.trim() : 'stable';
}

function log(message) {
  console.log(`[${new Date().toISOString()}] [aktualizacja] ${message}`);
}

async function getJson(port, pathname) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { signal: AbortSignal.timeout(5000) });
    return res.ok ? await res.json() : null;
  } catch (err) {
    log(`GET ${pathname}: ${err.message}`);
    return null;
  }
}

export async function waitForIdle({ readStatus, sleep, now = Date.now, maxWaitMs = IDLE_WAIT_MS, pollMs = IDLE_POLL_MS }) {
  const deadline = now() + maxWaitMs;
  for (;;) {
    if (isIdle(await readStatus())) return true;
    if (now() >= deadline) return false;
    await sleep(pollMs);
  }
}

function isAncestor(git, older, newer) {
  try {
    git('merge-base', '--is-ancestor', older, newer);
    return true;
  } catch {
    return false; // kod 1 = nie jest przodkiem; płytki klon bez historii = jak dotąd
  }
}

function makeGit(repoDir) {
  return (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf-8' }).trim();
}

async function main() {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const guardIndex = process.argv.indexOf('--guard');
  const guardScript = guardIndex > 0 ? process.argv[guardIndex + 1] : null;
  const port = Number(process.env.CLAUDE_CRON_PORT || 7777);
  const git = makeGit(repoDir);

  const channel = await getJson(port, '/api/settings/update-channel');
  const ref = pickRef(channel);
  if (!channel?.forced && !CHANNELS.includes(ref)) log(`nieznany kanał „${ref}” — używam go jako gałęzi`);

  git('fetch', 'origin', ref);
  const head = git('rev-parse', 'HEAD');
  const fetched = git('rev-parse', 'FETCH_HEAD');
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (!needsUpdate({ head, fetched, branch, ref, isOlder: isAncestor(git, fetched, head) })) {
    log(`aktualne albo nowsze niż ${ref} (${head.slice(0, 7)}) — bez restartu`);
    return;
  }

  const idle = await waitForIdle({
    readStatus: () => getJson(port, '/api/status'),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  if (!idle) {
    log('rutyny pracują od godziny bez przerwy — rezygnuję, spróbuję następnej nocy');
    return;
  }

  const lockChanged = git('diff', '--name-only', head, fetched, '--', 'package-lock.json') !== '';
  git('checkout', '-B', ref, 'FETCH_HEAD');
  log(`kod przełączony: ${ref} @ ${fetched.slice(0, 7)} (było ${branch} @ ${head.slice(0, 7)})`);
  if (lockChanged) {
    execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: repoDir, stdio: 'inherit' });
    log('zależności zaktualizowane (zmieniony package-lock.json)');
  }

  // Guard: zgodność Node + zapis data/version.json. Kod != 0 = restart wstrzymany (log w guardzie).
  if (guardScript) {
    try {
      execFileSync('bash', [guardScript], { stdio: 'inherit' });
    } catch (err) {
      log(`restart wstrzymany przez ${guardScript} (kod ${err.status})`);
      process.exitCode = 1;
      return;
    }
  }
  execFileSync('sudo', ['-n', '/usr/bin/systemctl', 'restart', SERVICE_NAME], { stdio: 'inherit' });
  log('usługa zrestartowana');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    log(`błąd: ${err.message}`);
    process.exit(1);
  });
}
