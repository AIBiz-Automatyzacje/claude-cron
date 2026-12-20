// Setup Pulsa — Stary autostart: hook UserPromptSubmit w {workspace}/.claude/settings.json (zapis, merge, usuwanie).
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_DASHBOARD_PORT, buildDashboardUrl } from './port.mjs';
import { EXPERIMENTAL_WARNING_FLAG, HOOK_MARKER } from './shared.mjs';

// === Pure helper: idempotentny merge wpisu hooka do settings.json ===
// Zwraca { settings, added }. added=false gdy wpis claude-cron-autostart już istnieje
// (wykrywany po markerze w komendzie, niezależnie od ścieżki node — re-run nie duplikuje).
export function mergeHookIntoSettings(existing, hookCommand) {
  const settings = existing && typeof existing === 'object' ? { ...existing } : {};
  settings.hooks = settings.hooks ? { ...settings.hooks } : {};
  const list = Array.isArray(settings.hooks.UserPromptSubmit)
    ? settings.hooks.UserPromptSubmit
    : [];

  const alreadyRegistered = list.some(
    (item) =>
      item &&
      Array.isArray(item.hooks) &&
      item.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(HOOK_MARKER)),
  );

  if (alreadyRegistered) {
    settings.hooks.UserPromptSubmit = list;
    return { settings, added: false };
  }

  settings.hooks.UserPromptSubmit = [
    ...list,
    { matcher: '', hooks: [{ type: 'command', command: hookCommand }] },
  ];
  return { settings, added: true };
}

// === Pure helper: usunięcie wpisu hooka claude-cron-autostart z settings.json ===
// Lustro mergeHookIntoSettings — usuwa wszystkie wpisy UserPromptSubmit, których
// którakolwiek komenda zawiera marker (niezależnie od ścieżki node). Zwraca
// { settings, removed }. removed=false gdy nie było żadnego wpisu (idempotentny
// uninstall — drugi przebieg nie psuje). Czyści puste struktury hooks po usunięciu.
export function removeHookFromSettings(existing) {
  if (!existing || typeof existing !== 'object') {
    return { settings: {}, removed: false };
  }
  const settings = { ...existing };
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? { ...settings.hooks } : null;
  if (!hooks || !Array.isArray(hooks.UserPromptSubmit)) {
    return { settings, removed: false };
  }

  const kept = hooks.UserPromptSubmit.filter(
    (item) =>
      !(
        item &&
        Array.isArray(item.hooks) &&
        item.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(HOOK_MARKER))
      ),
  );
  const removed = kept.length !== hooks.UserPromptSubmit.length;
  if (!removed) {
    return { settings, removed: false };
  }

  if (kept.length > 0) {
    hooks.UserPromptSubmit = kept;
  } else {
    delete hooks.UserPromptSubmit;
  }
  if (Object.keys(hooks).length > 0) {
    settings.hooks = hooks;
  } else {
    delete settings.hooks;
  }
  return { settings, removed: true };
}

// === Pure helper: idempotentny merge zmiennej do sekcji env w settings.json ===
// Lustro mergeHookIntoSettings dla drugiej sekcji tego samego pliku. `changed=false`
// gdy klucz ma już DOKŁADNIE tę wartość — re-run instalatora nie przepisuje pliku.
// Cudzych kluczy (permissions, hooks, inne env) NIE ruszamy: to plik usera, nie nasz.
export function mergeEnvIntoSettings(existing, key, value) {
  const settings = existing && typeof existing === 'object' ? { ...existing } : {};
  const env = settings.env && typeof settings.env === 'object' ? { ...settings.env } : {};

  if (env[key] === value) {
    settings.env = env;
    return { settings, changed: false };
  }

  env[key] = value;
  settings.env = env;
  return { settings, changed: true };
}

// === Pure helper: źródło hooka autostartu z absolutną ścieżką node + flagą ===
// Port wypalany razem z resztą: hook żyje w sesji Claude Code, której env pochodzi
// sprzed instalacji (zmiana env nie propaguje się do żyjących procesów — docs/solutions
// 2026-07-07), więc CLAUDE_CRON_PORT wstrzykujemy jawnie do spawnu. Inaczej health-check
// pytałby o jeden port, a wskrzeszony serwer wstawałby na innym.
export function buildHookSource(repoDir, nodeBinPath, port = DEFAULT_DASHBOARD_PORT) {
  return `const http = require('http');
const { spawn } = require('child_process');

// Wypalone na sztywno przez setup.mjs — absolutna ścieżka portable Node.
// NIE goły 'node': hook działa w sesji Claude Code, której PATH może nie mieć
// portable Node (brak fnm/nvm), więc detached serwer dostaje pełną ścieżkę.
const NODE_BIN = ${JSON.stringify(nodeBinPath)};
const CRON_DIR = ${JSON.stringify(repoDir)};
const PORT = ${JSON.stringify(String(port))};
const STATUS_URL = ${JSON.stringify(`${buildDashboardUrl(port)}/api/status`)};

const req = http.get(STATUS_URL, { timeout: 1000 }, () => {
  process.exit(0);
});

req.on('error', () => {
  const child = spawn(NODE_BIN, ['${EXPERIMENTAL_WARNING_FLAG}', 'server.js'], {
    cwd: CRON_DIR,
    env: { ...process.env, CLAUDE_CRON_PORT: PORT },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  // Caffeinate — keep Mac awake while claude-cron is alive (guard darwin)
  if (process.platform === 'darwin') {
    spawn('caffeinate', ['-w', String(child.pid)], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  }

  console.log('🕹️ Claude-Cron started in background (localhost:' + PORT + ')');
  process.exit(0);
});

req.on('timeout', () => {
  req.destroy();
});
`;
}

// === Pure helper: ostrzeżenie o hooku autostartu z INNYM portem niż wybrany ===
// Hook ma port wypalony w źródle. Gdy user zmienił port, ale odmówił reinstalacji hooka,
// autostart wskrzeszałby serwer na starym porcie, a link z setupu wskazywał nowy —
// cicha rozbieżność „dashboard vs autostart", której R9 ma nie dopuścić. null = spójny.
export function buildStaleHookPortWarning(hookSource, port) {
  if (typeof hookSource !== 'string' || hookSource.includes(`${buildDashboardUrl(port)}/api/status`)) {
    return null;
  }
  return (
    `[warn] Zainstalowany hook autostartu pilnuje innego portu niż ${port} — uruchom setup `
    + 'ponownie i odpowiedz „T" na pytanie o autostart, żeby go odświeżyć.'
  );
}

// === I/O shell: odczyt zainstalowanego hooka i ostrzeżenie o rozjeździe portu ===
export function warnIfHookPortStale(workspace, port) {
  const hookFile = path.join(workspace, '.claude', 'hooks', 'claude-cron-autostart.js');
  if (!fs.existsSync(hookFile)) {
    return;
  }
  const warning = buildStaleHookPortWarning(fs.readFileSync(hookFile, 'utf-8'), port);
  if (warning) {
    console.log(warning);
  }
}

export function writeHook(workspace, repoDir, nodeBin, port) {
  const hooksDir = path.join(workspace, '.claude', 'hooks');
  const hookFile = path.join(hooksDir, 'claude-cron-autostart.js');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(hookFile, buildHookSource(repoDir, nodeBin, port), 'utf-8');
  return hookFile;
}

// === Pure helper: zdejmij BOM z początku pliku tekstowego ===
// Windows zapisuje UTF-8 z BOM (U+FEFF) w niemal każdym natywnym narzędziu — Notatnik,
// `Set-Content`, `Out-File`. `JSON.parse` traktuje BOM jak śmieciowy znak i wywala się
// na „Unexpected token '﻿'", co w setupie wyglądało jak uszkodzony settings.json
// usera (i blokowało instalację, bo świadomie NIE nadpisujemy takiego pliku).
export function stripBom(text) {
  const value = String(text ?? '');
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

// === I/O: odczyt {workspace}/.claude/settings.json z fail-fast na uszkodzonym JSON ===
// Wydzielone, bo do tego pliku piszą DWIE rzeczy (hook autostartu i env.PULS_HOME) —
// jedna definicja „co znaczy uszkodzony plik" zamiast dwóch, które mogą się rozjechać.
export function readSettingsFileOrThrow(settingsFile) {
  if (!fs.existsSync(settingsFile)) return {};
  const raw = fs.readFileSync(settingsFile, 'utf-8');
  try {
    return JSON.parse(stripBom(raw));
  } catch (error) {
    // Fail-fast: NIE nadpisujemy uszkodzonego settings.json — zniszczyłoby to
    // permissions/inne hooki/env usera. Każemy userowi naprawić ręcznie.
    throw new Error(
      `Plik ${settingsFile} jest niepoprawnym JSON-em (${error.message}). ` +
        'Setup NIE nadpisze go, by nie utracić Twoich permissions/hooków/env. ' +
        'Napraw plik ręcznie (albo usuń go, jeśli nie zawiera nic ważnego) i uruchom setup ponownie.',
    );
  }
}

export function registerHook(workspace, hookFile, nodeBin) {
  const settingsFile = path.join(workspace, '.claude', 'settings.json');
  const existing = readSettingsFileOrThrow(settingsFile);
  const command = `${JSON.stringify(nodeBin)} ${JSON.stringify(hookFile)}`;
  const { settings, added } = mergeHookIntoSettings(existing, command);
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
  return added;
}
