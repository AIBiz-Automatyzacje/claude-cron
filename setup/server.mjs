// Setup Pulsa — Start serwera po setupie: spawn odłączonego procesu, czekanie na dashboard, otwarcie przeglądarki.
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import { spawn, spawnSync } from 'node:child_process';
import { buildOpenBrowserCommand } from './gui.mjs';
import { buildDashboardUrl, pingDashboard } from './port.mjs';
import { EXPERIMENTAL_WARNING_FLAG } from './shared.mjs';

// Limit pollowania serwera po spawnie, zanim wypiszemy link / otworzymy przeglądarkę.
export const SERVER_POLL_ATTEMPTS = 20;

export const SERVER_POLL_INTERVAL_MS = 500;

// === I/O shell: spawn detached serwera portable Nodem (reuse wzorca z buildHookSource) ===
// cwd=REPO_DIR, --disable-warning, detached+unref (proces przeżyje setup). Na darwin
// caffeinate trzyma Maca wybudzonego, póki serwer żyje (guard platformy). CLAUDE_CRON_PORT
// jawnie w env — setup ma w process.env świeżą wartość, ale zapis do RC/rejestru nie
// dotyczy TEGO procesu na wszystkich ścieżkach; jawny przekaz nie zostawia miejsca na drift.
export function spawnServer(nodeBin, repoDir, port) {
  const child = spawn(nodeBin, [EXPERIMENTAL_WARNING_FLAG, 'server.js'], {
    cwd: repoDir,
    env: { ...process.env, CLAUDE_CRON_PORT: String(port) },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  if (process.platform === 'darwin' && child.pid) {
    spawn('caffeinate', ['-w', String(child.pid)], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  }
}

// === I/O shell: poll dashboardu aż odpowie albo wyczerpie limit prób (nie crashuje) ===
export async function waitForDashboard(port) {
  for (let attempt = 0; attempt < SERVER_POLL_ATTEMPTS; attempt += 1) {
    if (await pingDashboard(port)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, SERVER_POLL_INTERVAL_MS));
  }
  return false;
}

// === I/O shell: auto-open dashboardu w przeglądarce (best-effort, Mac/Win) ===
// Null command (linux/headless) → nic nie robimy, link już wypisany. spawnSync nie
// rzuca przy braku binarki (zwraca { error }) — auto-open padło, link i tak jest.
export function openDashboard(port) {
  const command = buildOpenBrowserCommand(process.platform, buildDashboardUrl(port));
  if (!command) {
    return;
  }
  spawnSync(command.cmd, command.args, { stdio: 'ignore' });
}

// === I/O shell: zapewnij że serwer działa, ZAWSZE wypisz link, otwórz przeglądarkę ===
// Ping → jeśli down, spawn detached + poll. Link wypisywany BEZWARUNKOWO (nawet gdy
// serwer nie wstał). Auto-open dopiero po potwierdzeniu odpowiedzi (Mac/Win, best-effort).
// Brak odpowiedzi na WYBRANYM porcie to jedyny sygnał, że instalacja nie wstała —
// dlatego komunikat mówi wprost, że dashboard nie odpowiedział (zamiast cichego „Gotowe").
export async function startServerAndOpen(nodeBin, repoDir, port, { open = true, managed = false } = {}) {
  let running = await pingDashboard(port);
  if (!running) {
    if (!managed) spawnServer(nodeBin, repoDir, port);
    running = await waitForDashboard(port);
  }

  console.log(`\n🫀  Dashboard: ${buildDashboardUrl(port)}`);
  if (!running) {
    console.log(
      `[warn] Serwer nie odpowiedział na porcie ${port} — otwórz link ręcznie po chwili; `
      + 'jeśli dalej cisza, sprawdź, czy portu nie przejął inny program.',
    );
    return;
  }
  // Launcher (--no-open) pokazuje Pulsa we własnej karcie — przeglądarka byłaby zbędna.
  if (open) openDashboard(port);
}
