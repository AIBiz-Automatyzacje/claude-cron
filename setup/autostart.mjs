// Setup Pulsa — autostart systemowy (launchd / Harmonogram zadań) z migracją z hooka.
//
// Hook Claude Code (UserPromptSubmit) wskrzeszał serwer dopiero przy pierwszym prompcie,
// a dwa procesy (hook + ręczny start) biły się o port. Autostart systemowy startuje Pulsa
// przy logowaniu, niezależnie od Claude Code i Obsidiana. Na Linuksie lokalnie zostaje
// hook (VPS ma własną usługę systemd z install-vps.sh).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readSettingsFileOrThrow, removeHookFromSettings } from './hook.mjs';
import { fetchStatusPayload, isSameInstallation, pingDashboard } from './port.mjs';
import { REPO_DIR, require } from './shared.mjs';

// Jedno źródło prawdy o tym, gdzie jest autostart systemowy: lib/platform.js.
export function isAutostartSupported() {
  return require('../lib/platform').isAutostartSupported();
}

const STOP_WAIT_ATTEMPTS = 20;
const STOP_WAIT_INTERVAL_MS = 500;

// Zdejmuje wpis hooka z {workspace}/.claude/settings.json i kasuje plik hooka.
// Zwraca true, gdy było co sprzątać (dla komunikatu o migracji).
export function unregisterHook(workspace) {
  const settingsFile = path.join(workspace, '.claude', 'settings.json');
  const hookFile = path.join(workspace, '.claude', 'hooks', 'claude-cron-autostart.js');
  const { settings, removed } = removeHookFromSettings(readSettingsFileOrThrow(settingsFile));
  if (removed) fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
  const hadFile = fs.existsSync(hookFile);
  if (hadFile) fs.rmSync(hookFile);
  return removed || hadFile;
}

// Czysty parser `lsof -ti tcp:PORT -sTCP:LISTEN` → pierwszy PID albo null.
export function parseLsofPid(output) {
  const pid = Number.parseInt(String(output).trim().split(/\s+/)[0], 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// Czysty parser `netstat -ano -p TCP` (Windows) → PID nasłuchujący na porcie albo null.
export function parseNetstatPid(output, port) {
  for (const line of String(output).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || cols[0] !== 'TCP') continue;
    if (!cols[1].endsWith(`:${port}`) || cols[3] !== 'LISTENING') continue;
    const pid = Number.parseInt(cols[4], 10);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

// PID serwera TEJ instalacji na porcie. Puls 2.0 podaje `pid` w /api/status; Puls 1.x nie,
// więc dla migracji ze starej wersji pytamy system, kto słucha na porcie. Obcy proces
// (inna instalacja albo inny program) nigdy nie jest ubijany — wtedy null.
export async function findOwnServerPid(port) {
  const status = await fetchStatusPayload(port);
  if (!status || !isSameInstallation(status, REPO_DIR)) return null;
  if (Number.isInteger(status.pid)) return status.pid;
  if (process.platform === 'win32') {
    const res = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf-8', windowsHide: true });
    return parseNetstatPid(res.stdout, port);
  }
  const res = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf-8' });
  return parseLsofPid(res.stdout);
}

// Zatrzymuje serwer tej instalacji uruchomiony po staremu (hook / ręcznie), żeby autostart
// systemowy nie trafił na zajęty port i nie wpadł w pętlę restartów.
export async function stopOwnServer(port) {
  const pid = await findOwnServerPid(port);
  if (!pid) return false;
  try {
    process.kill(pid);
  } catch (err) {
    console.log(`[warn] Nie zatrzymałem starego serwera (PID ${pid}): ${err.message}`);
    return false;
  }
  for (let i = 0; i < STOP_WAIT_ATTEMPTS; i += 1) {
    if (!(await pingDashboard(port))) return true;
    await new Promise((resolve) => setTimeout(resolve, STOP_WAIT_INTERVAL_MS));
  }
  console.log(`[warn] Stary serwer (PID ${pid}) nie zwolnił portu ${port} w 10 s.`);
  return false;
}

// Instaluje autostart systemowy i sprząta hook. Kolejność ma znaczenie: najpierw stary
// serwer schodzi z portu, potem launchd/Harmonogram startuje nowy (RunAtLoad / /Run).
export async function installSystemAutostart({ workspace, nodeBin, port }) {
  const platform = require('../lib/platform');
  if (await stopOwnServer(port)) console.log('[ok] Zatrzymano serwer uruchomiony po staremu (przejmie go autostart).');
  const where = platform.install({ nodeBin });
  console.log(`[ok] Autostart systemowy: ${where}`);
  if (process.platform === 'win32') require('../lib/autostart-win').runWinTask();
  if (unregisterHook(workspace)) console.log('[ok] Usunięto stary hook autostartu z Claude Code (zastąpiony autostartem systemowym).');
}
