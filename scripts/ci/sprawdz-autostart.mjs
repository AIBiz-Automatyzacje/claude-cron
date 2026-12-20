// Test instalacji na czystej maszynie (GitHub Actions, macOS i Windows): po
// `install.sh/install.ps1 --yes …` Puls ma działać z autostartu systemowego, a na macOS
// launchd ma go wskrzesić po ubiciu. Uruchamiany tylko w CI, z katalogu repo.
// Użycie: node scripts/ci/sprawdz-autostart.mjs <port>

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const port = Number(process.argv[2] || 7777);
const STATUS_URL = `http://127.0.0.1:${port}/api/status`;

async function fetchStatus() {
  try {
    const res = await fetch(STATUS_URL, { signal: AbortSignal.timeout(2000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null; // serwer jeszcze nie wstał — pętla niżej próbuje dalej
  }
}

async function waitFor(predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await fetchStatus();
    if (status && predicate(status)) return status;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Nie doczekałem się: ${label} (${STATUS_URL})`);
}

function fail(message) {
  console.error(`[błąd] ${message}`);
  process.exitCode = 1;
}

const first = await waitFor((s) => Number.isInteger(s.pid), 'serwer odpowiada na /api/status');
console.log(`[ok] Puls odpowiada: pid ${first.pid}, repo ${first.repo_dir}`);
console.log(`[info] autostart: ${JSON.stringify(first.autostart)}`);
if (!first.autostart?.installed) fail('autostart systemowy nie jest zainstalowany');

if (process.platform === 'darwin') {
  // KeepAlive: po ubiciu launchd stawia serwer ponownie (z hamulcem pętli restartów).
  process.kill(first.pid);
  const second = await waitFor((s) => Number.isInteger(s.pid) && s.pid !== first.pid, 'launchd wskrzesza serwer po kill');
  console.log(`[ok] launchd wskrzesił serwer: nowy pid ${second.pid}`);
}

// Sprzątanie runnera: zdjęcie autostartu (serwer pod launchd schodzi razem z agentem).
require('../../lib/platform').uninstall();
console.log('[ok] Autostart odinstalowany.');
