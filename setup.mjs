// ============================================
//  CLAUDE-CRON — Wspólny setup (Mac/Win/Linux)
//
//  Jedna ścieżka konfiguracji uruchamiana przez portable Node z .node/
//  (handoff z install.sh / install.ps1). Zadania:
//   1. Warunek wstępny: Claude Code w PATH (handoff, NIE instaluje).
//   2. Pytania konfiguracyjne (VPS, workspace, autostart, powiadomienia
//      Discord/Telegram, podstawowe taski).
//   3. Generowanie hooka autostartu z ABSOLUTNĄ ścieżką portable Node
//      (koniec gołego 'node' w detached procesie) + --disable-warning.
//   4. Idempotentny merge wpisu hooka do {workspace}/.claude/settings.json.
//   5. Smoke-test typów DB (lib/db) — wczesne wykrycie niekompatybilności.
//
//  Plik jest ESM (Node test runner). Pure helpery są eksportowane i testowane
//  w setup.test.mjs; I/O (pytania, zapis plików) to cienka skorupa w main().
// ============================================

import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseInviteCode, upsertDotenvLine } from './scripts/inbox/invite.mjs';

// Re-eksport rdzenia kodu zaproszenia: jedno źródło prawdy żyje w scripts/inbox/invite.mjs
// (współdzielone z CLI instalatora VPS), ale publiczna powierzchnia setup.mjs zostaje bez zmian.
export { parseInviteCode, upsertDotenvLine };

const require = createRequire(import.meta.url);

// Odczyt UTRWALONEJ wartości env (RC shellu / rejestr Windows) — most ESM→CJS przez
// createRequire, którego ten plik i tak używa. Jedna implementacja parsera z `/api/status`
// (lib/persisted-env.js): duplikat rozjechałby się z formatem zapisu `upsertEnvLine`.
// Moduł jest bez efektów ubocznych (fs/os/path/child_process), więc require na górze
// nie ciągnie node:sqlite ani niczego, co wymaga gotowego środowiska.
const { readPersistedEnv } = require('./lib/persisted-env');

// Pinowana wersja portable Node — MUSI być spójna z install.sh / install.ps1.
export const NODE_VERSION = '22.17.0';

const REPO_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK_MARKER = 'claude-cron-autostart';
const EXPERIMENTAL_WARNING_FLAG = '--disable-warning=ExperimentalWarning';

// Dashboard claude-cron — domyślny port (lib/config.js: CLAUDE_CRON_PORT || 7777).
// Realny port setupu ustala resolveDashboardPort: kolizja z cudzym procesem jest błędem,
// kolizja z NASZĄ starą instancją to zwykły re-run instalatora.
export const DEFAULT_DASHBOARD_PORT = 7777;
// OTHER_PULS: na porcie działa Puls, ale z INNEGO katalogu instalacji (od Unitu 7 katalog
// jest wyborem usera, więc druga instancja obok pierwszej to scenariusz realny). Traktujemy
// go jak kolizję, nie jak re-run — inaczej setup adoptowałby cudzy proces, nowa instalacja
// nigdy by nie wstała, a hook autostartu celowałby w ten sam port z innego katalogu.
export const PORT_STATE = { FREE: 'free', OURS: 'ours', OTHER_PULS: 'other-puls', FOREIGN: 'foreign' };
// Ile razy pytamy o zastępczy port, zanim uznamy, że instalacja nie ma gdzie wstać.
export const PORT_RESOLVE_ATTEMPTS = 5;
// Cap odpowiedzi z sondowanego portu. Nasz /api/status to ~400 B; 64 KB zostawia zapas
// na rozrost kontraktu, a odcina proces, który streamuje bez końca (sondujemy CUDZY port).
export const STATUS_PAYLOAD_MAX_BYTES = 64 * 1024;
// Limit pollowania serwera po spawnie, zanim wypiszemy link / otworzymy przeglądarkę.
const SERVER_POLL_ATTEMPTS = 20;
const SERVER_POLL_INTERVAL_MS = 500;

export function buildDashboardUrl(port) {
  return `http://localhost:${port}`;
}

// === Pure helper: odpowiedź o port → numer albo null (nieakceptowalne) ===
// Puste → fallback (Enter zostawia bieżącą wartość). Sama cyfra nie wystarcza: 0 i >65535
// są nieadresowalne, a śmieć („7777x") cicho wylądowałby w CLAUDE_CRON_PORT, gdzie
// parseInt zjadłby ogon i serwer wstałby na innym porcie niż wypisany link.
export function parsePortAnswer(input, fallback = null) {
  const value = String(input ?? '').trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

// === Pure helper: czy odpowiedź z portu to NASZ dashboard ===
// Kotwica po ZESTAWIE pól kontraktu GET /api/status (server.js), nie po luźnym substringu:
// na zajętym porcie może siedzieć dowolne API zwracające JSON, a fałszywe „to nasze"
// kazałoby instalatorowi zignorować realną kolizję i zameldować sukces z martwym serwerem.
export function isPulsStatusPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return ['uptime', 'queue_length', 'total_jobs', 'enabled_jobs'].every(
    (key) => typeof payload[key] === 'number',
  );
}

// === Pure helper: czy Puls z portu to TA SAMA instalacja co konfigurowana ===
// `repo_dir` z GET /api/status vs katalog tego setupu. Brak pola (instancja sprzed tej
// wersji) = „nie wiem" → null, NIE „to nie my": wymuszanie zmiany portu na zwykłym
// re-runie nad starym daemonem byłoby gorsze niż ostrzeżenie (pole zniknie po restarcie).
export function isSameInstallation(statusPayload, repoDir) {
  const reported = statusPayload?.repo_dir;
  if (typeof reported !== 'string' || !reported || !repoDir) return null;
  return path.resolve(reported) === path.resolve(repoDir);
}

// === Pure helper: stan portu z sygnałów (bind-test + odpowiedź /api/status + katalog) ===
export function classifyPortState({ bindable, statusPayload, repoDir = null }) {
  if (bindable) return PORT_STATE.FREE;
  if (!isPulsStatusPayload(statusPayload)) return PORT_STATE.FOREIGN;
  return isSameInstallation(statusPayload, repoDir) === false
    ? PORT_STATE.OTHER_PULS
    : PORT_STATE.OURS;
}

export function buildOtherPulsMessage(port) {
  return [
    `[warn] Port ${port} trzyma Puls z INNEGO katalogu instalacji — to nie jest re-run tej instalacji.`,
    '       Dwie instancje na jednym porcie nie wstaną: podaj inny port albo zatrzymaj tamtą instancję.',
    `       Kto trzyma port: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
  ].join('\n');
}

export function buildPortBusyMessage(port) {
  return [
    `[warn] Port ${port} zajmuje inny program (to nie jest Puls).`,
    '       Zwolnij go albo podaj inny port — dashboard, autostart i serwer użyją tej samej wartości.',
    `       Kto trzyma port: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
    `       (Windows: Get-NetTCPConnection -LocalPort ${port} | Select-Object OwningProcess)`,
  ].join('\n');
}

export function buildPortReuseMessage(port) {
  return `[ok] Na porcie ${port} działa już Puls — to re-run instalatora, nie kolizja.`;
}

// === Wybór portu dashboardu (DI: probePort/askPort/log — testowalne bez gniazd) ===
// Zwraca { port, reused }. FOREIGN → komunikat z numerem portu + pytanie o zastępczy;
// brak akceptowalnej odpowiedzi → rzuca. Fail-fast jest tu sednem R9: instalacja
// kończąca się „sukcesem" na zajętym porcie zostawia usera z martwym dashboardem.
export async function resolveDashboardPort({ initialPort, probePort, askPort, log = console.log }) {
  let port = initialPort;
  for (let attempt = 0; attempt < PORT_RESOLVE_ATTEMPTS; attempt += 1) {
    const state = await probePort(port);
    if (state === PORT_STATE.FREE) {
      return { port, reused: false };
    }
    if (state === PORT_STATE.OURS) {
      log(buildPortReuseMessage(port));
      return { port, reused: true };
    }
    // OTHER_PULS i FOREIGN idą tą samą ścieżką (pytanie o zastępczy port), różnią się
    // wyłącznie komunikatem — „inny Puls" wymaga innej porady niż „obcy program".
    log(state === PORT_STATE.OTHER_PULS ? buildOtherPulsMessage(port) : buildPortBusyMessage(port));
    const answer = parsePortAnswer(await askPort(port), null);
    if (answer === null) {
      throw new Error(
        `Port ${port} zajmuje inny program, a nie podano poprawnego portu zastępczego (1-65535). `
        + 'Zwolnij port albo uruchom instalator ponownie.',
      );
    }
    port = answer;
  }
  throw new Error(
    `Nie znalazłem wolnego portu dla dashboardu po ${PORT_RESOLVE_ATTEMPTS} próbach `
    + '— zwolnij port i uruchom instalator ponownie.',
  );
}

// === Pure helper: ścieżka binarki portable Node (layout install.sh / install.ps1) ===
// darwin/linux: <base>/node-v<ver>-<platform>-<arch>/bin/node
// win32:        <base>\node-v<ver>-win-<arch>\node.exe
export function resolveNodeBinPath(platform, baseDir, nodeVersion, arch) {
  if (platform === 'win32') {
    const distName = `node-v${nodeVersion}-win-${arch}`;
    return path.win32.join(baseDir, distName, 'node.exe');
  }
  if (platform === 'darwin' || platform === 'linux') {
    const distName = `node-v${nodeVersion}-${platform}-${arch}`;
    return path.posix.join(baseDir, distName, 'bin', 'node');
  }
  throw new Error(`Nieobsługiwana platforma: ${platform} (oczekiwano darwin/linux/win32).`);
}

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

// === Pure helper: wykrycie binarki Node do wypalenia w hooku ===
// Preferuje process.execPath (dokładnie ten portable Node, który odpalił setup.mjs).
// Fallback: zbudowanie ścieżki z layoutu .node/, gdy execPath nie wskazuje na .node/.
export function detectPortableNodeBin(execPath, platform, repoDir, arch) {
  // nodeBase joinem platformy DOCELOWEJ (param), nie runnera — inaczej budowa
  // ścieżki dla innej platformy miesza separatory (\repo\.node/node-v.../bin/node)
  const joiner = platform === 'win32' ? path.win32 : path.posix;
  const nodeBase = joiner.join(repoDir, '.node');
  if (execPath && execPath.includes(`${path.sep}.node${path.sep}`)) {
    return execPath;
  }
  return resolveNodeBinPath(platform, nodeBase, NODE_VERSION, arch);
}

// === Pure helper: upsert `export VAR="value"` w treści shell RC (zsh/bash) ===
// Zwraca nową treść pliku. Gdy linia `export VAR=...` już istnieje — podmienia ją
// (idempotentny re-run nie duplikuje). Gdy nie ma — dopisuje na końcu z komentarzem.
// Lustro logiki ze starego setup.sh (grep -q + sed | echo >>).
// UWAGA: format tej linii CZYTA `lib/persisted-env.js` (`parsePersistedExport`) — panel
// pokazuje adres zapisany obok adresu w użyciu. To świadoma druga implementacja (ten plik
// jest ESM, server.js CommonJS — synchroniczny import nie przejdzie), więc zmiana formatu
// zapisu MUSI trafić tam. Precedens: `INBOX_CODE_PREFIX` w server.js vs scripts/inbox/invite.mjs.
export function upsertEnvLine(rcContent, varName, value, comment) {
  const content = typeof rcContent === 'string' ? rcContent : '';
  const exportLine = `export ${varName}=${JSON.stringify(value)}`;
  const lineRegex = new RegExp(`^export ${varName}=.*$`, 'm');

  if (lineRegex.test(content)) {
    return content.replace(lineRegex, exportLine);
  }

  const prefix = content.length > 0 && !content.endsWith('\n') ? `${content}\n` : content;
  const commentLine = comment ? `# ${comment}\n` : '';
  return `${prefix}\n${commentLine}${exportLine}\n`;
}

// === Pure helper: budowa URL-a VPS z hosta + portu (lustro setup.sh:97-107) ===
// Pusty/biały host → null (tryb tylko lokalny, env nie zapisywany).
export function buildVpsUrl(host, port) {
  const trimmedHost = typeof host === 'string' ? host.trim() : '';
  if (!trimmedHost) {
    return null;
  }
  // Pytamy o „Tailscale IP", ale user równie dobrze wkleja to, co ma pod ręką:
  // cały adres z dashboardu (`http://100.x.y.z:7777`) albo host z portem. Bez
  // normalizacji doklejany schemat dawał `http://http://100.x.y.z:7777` — adres
  // zapisywał się do rejestru, wracał jako podpowiedź „bez zmian" i Puls nigdy
  // nie łączył się z VPS-em, a nic w setupie o tym nie krzyczało.
  let value = trimmedHost.replace(/\/+$/, '');
  // Pętla, nie pojedyncze dopasowanie: w rejestrze siedzą już adresy z podwojonym
  // schematem (`http://http://...`) zapisane starą wersją setupu — re-run ma je
  // naprawić, a nie przepisać dalej.
  let scheme = '';
  for (;;) {
    const match = value.match(/^([a-z][a-z0-9+.-]*):\/\//i);
    if (!match) break;
    scheme = match[1].toLowerCase();
    value = value.slice(match[0].length);
  }
  if (!scheme) scheme = 'http';
  // Ogon ścieżki z wklejonego adresu dashboardu (`.../jobs`) — do bazowego URL-a
  // VPS-a nie należy, a doklejony psułby każde wywołanie API.
  value = value.split('/')[0];
  // Port z hosta wygrywa z osobną odpowiedzią: user, który wkleił pełny adres,
  // podał port świadomie, a na pytanie o port najczęściej wciska Enter (domyślne).
  // Wyjątek na IPv6 w nawiasach ([::1]:7777) — tam dwukropków jest więcej.
  const hostPortMatch = value.match(/^(.+?):(\d+)$/);
  const inlinePort = hostPortMatch && !value.startsWith('[') ? hostPortMatch[2] : '';
  if (inlinePort) value = hostPortMatch[1];
  if (!value) return null;
  const resolvedPort = inlinePort || String(port || '').trim() || '7777';
  return `${scheme}://${value}:${resolvedPort}`;
}

// === Pure helper: który adres VPS jest „zapisany" dla potrzeb podpowiedzi ===
// Pierwszeństwo ma wartość UTRWALONA (RC shellu / rejestr Windows), bo to ją zobaczy
// następny proces; `process.env` bieżącej sesji bywa nieświeże (udokumentowana pułapka:
// docs/solutions/deployment-issues/2026-07-07-stale-env-vps-url-hook-respawn-serwera.md).
// Brak obu → null („nie ma adresu"), co dopiero uprawnia komunikat o trybie lokalnym.
export function resolveSavedVpsUrl({ persisted, inUse } = {}) {
  const saved = typeof persisted === 'string' ? persisted.trim() : '';
  if (saved) return saved;
  const current = typeof inUse === 'string' ? inUse.trim() : '';
  return current || null;
}

// === Pure helper: treść pytania o host VPS ===
// Z zapisanym adresem podpowiadamy go w nawiasach — pusty Enter (czyli także instalacja
// nieinteraktywna pod `curl|bash`, gdzie readline dostaje EOF) ZACHOWUJE konfigurację.
export function buildVpsHostPrompt(savedUrl) {
  const saved = typeof savedUrl === 'string' ? savedUrl.trim() : '';
  return saved
    ? `Tailscale IP VPS-a [Enter = bez zmian: ${saved}]: `
    : 'Tailscale IP VPS-a (puste = tryb tylko lokalny): ';
}

// === Pure helper: odpowiedzi o VPS → decyzja (adres + czy zapisywać env + komunikat) ===
// Trzy rozłączne stany:
//  - pusty host przy zapisanym adresie → 'kept': nic nie nadpisujemy, „bez zmian";
//  - pusty host bez zapisanego adresu → 'none': dopiero TU „tryb tylko lokalny";
//  - podany host → 'set': nowy adres nadpisuje stary (sanityzacja jak dziś, buildVpsUrl).
// `persist` mówi callerowi, czy w ogóle dotykać env — przepisywanie tej samej wartości
// byłoby zbędnym zapisem do RC i myliłoby komunikatem o „zapisaniu" tego, co już było.
export function resolveVpsChoice({ savedUrl, hostInput, portInput } = {}) {
  const saved = typeof savedUrl === 'string' ? savedUrl.trim() : '';
  const url = buildVpsUrl(hostInput, portInput);

  if (!url) {
    if (!saved) return { url: null, action: 'none', persist: false };
    // Czwarty stan: zapisany adres jest zniekształcony (podwojony schemat ze starej
    // wersji setupu). Enter nie może go zostawić w spokoju — Puls z takim URL-em
    // milczy, a user widzi „bez zmian" i myśli, że jest połączony.
    const repaired = buildVpsUrl(saved, '');
    if (repaired && repaired !== saved) {
      return { url: repaired, action: 'repaired', persist: true };
    }
    return { url: saved, action: 'kept', persist: false };
  }
  return { url, action: 'set', persist: true };
}

// === Pure helper: odpowiedzi setupu → payload state powiadomień ===
// Klucze zgodne z NOTIFY_STATE_KEYS (lib/notify-config.js) i PUT /api/settings/notifications.
// Tylko niepuste (po trim) wartości — setup nie czyści istniejącej konfiguracji.
// Wszystko puste → null (caller pomija zapis do state i push na VPS).
export function buildNotificationSettingsPayload(answers) {
  const discord = String(answers?.discordWebhookUrl ?? '').trim();
  const token = String(answers?.telegramBotToken ?? '').trim();
  const chatId = String(answers?.telegramChatId ?? '').trim();

  const payload = {};
  if (discord) payload.discord_webhook_url = discord;
  if (token) payload.telegram_bot_token = token;
  if (chatId) payload.telegram_chat_id = chatId;
  return Object.keys(payload).length > 0 ? payload : null;
}

// === Pure helper: odpowiedź getUpdates Telegrama → chat ID (string) albo null ===
// Bot API zwraca result posortowany rosnąco po update_id, więc ostatni wpis z
// message.chat.id to najświeższa rozmowa — przy wielu czatach wygrywa najnowszy.
// ok !== true / brak update'ów z message → null (caller przechodzi na ręczne wpisanie).
// Chat ID jako string: state trzyma stringi, a ID grup bywa ujemne (-100...).
export function extractChatIdFromUpdates(json) {
  if (!json || json.ok !== true || !Array.isArray(json.result)) {
    return null;
  }
  let chatId = null;
  for (const update of json.result) {
    const id = update?.message?.chat?.id;
    if (id !== undefined && id !== null) {
      chatId = String(id);
    }
  }
  return chatId;
}

// === Pure helper: odpowiedź na pytanie o kanał powiadomień → 'discord' | 'telegram' | null ===
// Akceptuje numer z menu ([1]/[2]) i nazwę kanału (dowolna wielkość liter).
// null = nierozpoznany wybór — caller pomija konfigurację powiadomień (dashboard później).
export function parseNotifyChannelChoice(input) {
  const choice = String(input ?? '').trim().toLowerCase();
  if (choice === '1' || choice === 'discord') return 'discord';
  if (choice === '2' || choice === 'telegram') return 'telegram';
  return null;
}

// === Pure helper: rekurencyjne kopiowanie katalogu skilla (DI ścieżek źródło/cel) ===
// Kopiowanie zamiast symlinku — symlink na Windows wymaga uprawnień administratora.
// force nadpisuje istniejące pliki (re-run setupu aktualizuje skill), recursive tworzy
// katalog docelowy razem z brakującymi rodzicami. Brak źródła → rzuca (ENOENT).
export function copySkillDir(srcDir, destDir) {
  fs.cpSync(srcDir, destDir, { recursive: true, force: true });
}

// === Pure helper: wykrycie Claude CLI w PATH (DI: funkcja sprawdzająca) ===
export function isClaudeInstalled(probe) {
  const result = probe('claude');
  return result.status === 0;
}

function buildClaudeHandoffMessage() {
  return [
    '[setup] Nie znaleziono Claude Code (komenda `claude`) w PATH.',
    '',
    'Claude Code jest WYMAGANY — claude-cron uruchamia nim joby. Setup go NIE instaluje.',
    '',
    'Zrób to ręcznie (jedna komenda), potem wróć:',
    '  1. npm install -g @anthropic-ai/claude-code',
    '  2. uruchom `claude` raz i zaloguj się',
    '  3. odpal instalator ponownie',
  ].join('\n');
}

// === I/O shell ===

function defaultClaudeProbe(cmd) {
  const which = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(which, [cmd], { stdio: 'ignore' });
}

async function runSmokeTest() {
  // Smoke-test typów DB: getDb() tworzy + migruje domyślną bazę, assertDbReturnsNumbers
  // rzuca DbTypeError gdy node:sqlite zwraca agregat jako BigInt zamiast number.
  const db = require('./lib/db');
  const conn = db.getDb();
  db.assertDbReturnsNumbers(conn);
  db.close();
}

async function ask(rl, question, fallback = '') {
  const answer = (await rl.question(question)).trim();
  return answer || fallback;
}

function sanitizeDroppedPath(input) {
  // Drag & drop z Findera dodaje cudzysłowy / escape'y / spacje — czyścimy.
  let value = input.replace(/['"\\]/g, '').trim();
  if (value.startsWith('~')) {
    value = path.join(os.homedir(), value.slice(1));
  }
  return value;
}

// === Pure helper: komenda natywnego okna wyboru folderu per OS ===
// darwin → osascript 'choose folder' (Finder); win32 → PowerShell FolderBrowserDialog.
// Zwraca null dla platform bez GUI pickera (np. linux/VPS) → caller spada do pytania tekstowego.
export function buildFolderPickerCommand(platform, promptText) {
  const text = String(promptText ?? '');
  if (platform === 'darwin') {
    const escaped = text.replace(/"/g, '\\"');
    return {
      cmd: 'osascript',
      args: ['-e', `POSIX path of (choose folder with prompt "${escaped}")`],
    };
  }
  if (platform === 'win32') {
    const escaped = text.replace(/'/g, "''");
    const script =
      // OutputEncoding PRZED czymkolwiek: domyślnie PowerShell pisze na stdout w OEM
      // codepage konsoli (cp852 na polskim Windowsie), a spawnSync dekoduje jako UTF-8.
      // Ścieżka „...\Mój asystent" wracała wtedy z U+FFFD i setup odrzucał ją jako
      // nieistniejący folder — awaria wyglądała jak zły wybór usera, nie jak bug.
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;' +
      'Add-Type -AssemblyName System.Windows.Forms;' +
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog;' +
      `$f.Description = '${escaped}';` +
      // Niewidoczna forma-właściciel z TopMost: FolderBrowserDialog nie ma własnego
      // TopMost, a bez ownera potrafi otworzyć się ZA oknem terminala. Dla usera
      // instalator po prostu wisi — spawnSync blokuje, dopóki ktoś nie kliknie OK.
      '$owner = New-Object System.Windows.Forms.Form;' +
      '$owner.TopMost = $true;' +
      'try {' +
      'if ($f.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }' +
      '} finally { $owner.Dispose() }';
    return {
      cmd: 'powershell',
      args: ['-NoProfile', '-Command', script],
    };
  }
  return null;
}

// === Pure helper: wynik pickera → ścieżka albo null ===
// Anulowanie okna: osascript kończy status!=0; PowerShell status=0 z pustym stdout.
// Brak binarki/GUI: spawnSync zwraca { status: null, error }. Wszystkie → null (fallback).
export function parseFolderPickerResult(result) {
  if (!result || result.status !== 0 || typeof result.stdout !== 'string') {
    return null;
  }
  const value = result.stdout.trim();
  if (!value) return null;
  // Siatka bezpieczeństwa na wypadek, gdyby wymuszony UTF-8 gdzieś nie zadziałał:
  // U+FFFD w ścieżce znaczy, że dekodowanie poszło złym kodowaniem. Taka ścieżka
  // NIGDY nie wskaże realnego folderu, więc lepiej spaść do pytania tekstowego
  // niż zabić setup komunikatem „folder nie istnieje".
  if (value.includes('�')) return null;
  return value;
}

// === Pure helper: komenda otwarcia URL-a w domyślnej przeglądarce per OS ===
// darwin → `open <url>`; win32 → `cmd /c start "" <url>` (pusty tytuł, by start nie
// potraktował URL-a jako tytułu okna). Każda inna platforma (linux/headless) → null:
// caller NIE spawnuje i polega na wypisanym linku. Best-effort — brak detekcji DISPLAY.
export function buildOpenBrowserCommand(platform, url) {
  const target = String(url ?? '');
  if (platform === 'darwin') {
    return { cmd: 'open', args: [target] };
  }
  if (platform === 'win32') {
    return { cmd: 'cmd', args: ['/c', 'start', '', target] };
  }
  return null;
}

// === I/O shell: odpal natywne okno wyboru folderu (DI: spawn) ===
function pickFolderGui(promptText, spawn = spawnSync) {
  const command = buildFolderPickerCommand(process.platform, promptText);
  if (!command) {
    return null;
  }
  // spawnSync nie rzuca przy braku binarki — zwraca { status: null, error } → parse da null.
  const result = spawn(command.cmd, command.args, { encoding: 'utf8' });
  return parseFolderPickerResult(result);
}

// === I/O shell: GET /api/status z podanego portu → sparsowany JSON albo null ===
// Zwracamy CIAŁO, nie sam fakt odpowiedzi: „ktoś odpowiada na tym porcie" nie znaczy
// „to Puls" (learned pattern: potwierdzaj stan faktyczny, nie kod wyjścia).
function fetchStatusPayload(port) {
  return new Promise((resolve) => {
    const req = http.get(`${buildDashboardUrl(port)}/api/status`, { timeout: 1000 }, (res) => {
      // Zbieramy BUFORY, nie string: bez `setEncoding` każdy chunk ma `length` w bajtach,
      // więc cap mierzy to, co deklaruje jego nazwa. Po `setEncoding('utf-8')` liczylibyśmy
      // jednostki UTF-16 — przy wielobajtowym UTF-8 realny limit byłby nawet 3× wyższy.
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        // Twardy cap: na sondowanym porcie siedzi NIEZNANY proces, a `timeout` pilnuje
        // tylko BEZCZYNNOŚCI socketu — równy strumień danych nigdy go nie wyzwoli.
        // Bez tego sondowanie portu rosłoby w pamięci i nie kończyło się nigdy.
        bytes += chunk.length;
        if (bytes > STATUS_PAYLOAD_MAX_BYTES) {
          req.destroy();
          resolve(null); // nadmiarowa odpowiedź = na pewno nie nasz /api/status
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
        } catch {
          resolve(null); // cudze API na tym porcie — nie nasze, ale też nie awaria setupu
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

// === I/O shell: ping dashboardu — true tylko gdy odpowiada NASZ serwer ===
async function pingDashboard(port) {
  return isPulsStatusPayload(await fetchStatusPayload(port));
}

// Bind-test idzie po WILDCARDZIE i po LOOPBACKU. Na macOS/BSD bind na 0.0.0.0 UDAJE SIĘ,
// gdy obcy proces trzyma 127.0.0.1:<port> (bardziej szczegółowy bind wygrywa ruch), więc
// sam wildcard klasyfikował typowy dev-serwer na loopbacku jako „port wolny" i instalacja
// kończyła się sukcesem z dashboardem pod cudzą aplikacją.
const PROBE_BIND_HOSTS = ['0.0.0.0', '127.0.0.1'];

function bindOnce(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

// === I/O shell: czy port da się zbindować (wildcard ORAZ loopback) ===
async function isPortBindable(port) {
  for (const host of PROBE_BIND_HOSTS) {
    if (!(await bindOnce(port, host))) {
      return false;
    }
  }
  return true;
}

// === I/O shell: stan portu = bind-test + (gdy zajęty) odpowiedź /api/status ===
// Rozpoznanie po kontrakcie API, nie po nazwie procesu z lsof/Get-NetTCPConnection —
// tamte narzędzia różnią się per OS i wersja, a i tak nie powiedzą, czyj to serwer.
export async function probeDashboardPort(port, repoDir = REPO_DIR) {
  const bindable = await isPortBindable(port);
  const statusPayload = bindable ? null : await fetchStatusPayload(port);
  return classifyPortState({ bindable, statusPayload, repoDir });
}

// === Pure helper: port startowy z dwóch źródeł (env sesji + wartość utrwalona) ===
// Env żyjącego terminala bywa NIEŚWIEŻE (learned pattern 2026-07-07): poprzedni setup
// mógł zapisać 8080 do RC/rejestru, a stary terminal nadal nie ma zmiennej. Bez sięgnięcia
// po wartość utrwaloną pytalibyśmy o port 7777, uznali go za wolny i postawili DRUGIEGO
// demona na tej samej bazie (dwa schedulery = podwójne odpalanie jobów).
export function pickInitialPort({ envValue, persistedValue, log = () => {} }) {
  const rawEnv = String(envValue ?? '').trim();
  if (rawEnv) {
    const fromEnv = parsePortAnswer(rawEnv, null);
    if (fromEnv !== null) return fromEnv;
    log(
      `[warn] CLAUDE_CRON_PORT="${rawEnv}" to nie jest poprawny port `
      + `(1-65535) — używam ${DEFAULT_DASHBOARD_PORT}.`,
    );
    return DEFAULT_DASHBOARD_PORT;
  }
  const fromPersisted = parsePortAnswer(persistedValue, null);
  if (fromPersisted !== null) {
    log(`[info] Port ${fromPersisted} z poprzedniej instalacji (env tej sesji jest puste).`);
    return fromPersisted;
  }
  return DEFAULT_DASHBOARD_PORT;
}

// Pure: komenda odczytu User-scoped env var z rejestru Windows (HKCU\Environment).
export function buildGetUserEnvCommand(varName) {
  const script = `[Environment]::GetEnvironmentVariable(${psSingleQuote(varName)}, 'User')`;
  return { cmd: 'powershell', args: ['-NoProfile', '-Command', script] };
}

// === Pure helper: wartość `export VAR="..."` z treści RC (lustro upsertEnvLine) ===
export function readEnvLineValue(rcContent, varName) {
  const match = String(rcContent ?? '').match(new RegExp(`^export ${varName}=(.*)$`, 'm'));
  if (!match) return null;
  const raw = match[1].trim();
  try {
    return String(JSON.parse(raw));
  } catch {
    return raw.replace(/^["']|["']$/g, '');
  }
}

// === I/O shell: wartość utrwalona przez POPRZEDNI setup (RC powłoki / rejestr HKCU) ===
function readPersistedEnvVar(varName) {
  if (process.platform === 'win32') {
    const { cmd, args } = buildGetUserEnvCommand(varName);
    const result = spawnSync(cmd, args, { encoding: 'utf-8' });
    return result.status === 0 ? String(result.stdout ?? '').trim() : null;
  }
  const rcFile = resolveShellRc();
  if (!fs.existsSync(rcFile)) return null;
  return readEnvLineValue(fs.readFileSync(rcFile, 'utf-8'), varName);
}

// === I/O shell: port startowy = env sesji, a gdy puste — wartość utrwalona ===
function resolveInitialPort() {
  return pickInitialPort({
    envValue: process.env.CLAUDE_CRON_PORT,
    persistedValue: readPersistedEnvVar('CLAUDE_CRON_PORT'),
    log: console.log,
  });
}

// === I/O shell: spawn detached serwera portable Nodem (reuse wzorca z buildHookSource) ===
// cwd=REPO_DIR, --disable-warning, detached+unref (proces przeżyje setup). Na darwin
// caffeinate trzyma Maca wybudzonego, póki serwer żyje (guard platformy). CLAUDE_CRON_PORT
// jawnie w env — setup ma w process.env świeżą wartość, ale zapis do RC/rejestru nie
// dotyczy TEGO procesu na wszystkich ścieżkach; jawny przekaz nie zostawia miejsca na drift.
function spawnServer(nodeBin, repoDir, port) {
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
async function waitForDashboard(port) {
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
function openDashboard(port) {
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
async function startServerAndOpen(nodeBin, repoDir, port) {
  let running = await pingDashboard(port);
  if (!running) {
    spawnServer(nodeBin, repoDir, port);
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
  openDashboard(port);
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
function warnIfHookPortStale(workspace, port) {
  const hookFile = path.join(workspace, '.claude', 'hooks', 'claude-cron-autostart.js');
  if (!fs.existsSync(hookFile)) {
    return;
  }
  const warning = buildStaleHookPortWarning(fs.readFileSync(hookFile, 'utf-8'), port);
  if (warning) {
    console.log(warning);
  }
}

function writeHook(workspace, repoDir, nodeBin, port) {
  const hooksDir = path.join(workspace, '.claude', 'hooks');
  const hookFile = path.join(hooksDir, 'claude-cron-autostart.js');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(hookFile, buildHookSource(repoDir, nodeBin, port), 'utf-8');
  return hookFile;
}

// Plik RC powłoki do persystencji env na Unix (zsh domyślny na macOS; bash jako fallback).
function resolveShellRc() {
  const shell = process.env.SHELL || '';
  const rcName = shell.includes('bash') ? '.bashrc' : '.zshrc';
  return path.join(os.homedir(), rcName);
}

// Pure: escape stringa do literału PowerShell w pojedynczych cudzysłowach ('' = literalny ').
function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Pure: komenda ustawienia User-scoped env var na Windows (rejestr HKCU\Environment).
// Lustro odczytu: `lib/persisted-env.js` woła `[Environment]::GetEnvironmentVariable(..., 'User')`
// z tym samym scope — zmiana scope'u tutaj musi trafić tam (panel porównuje obie wartości).
// Widoczna w NOWYCH procesach bez `source`. Pojedyncze cudzysłowy: backslashe ścieżek
// (C:\Users\...) zostają dosłowne, inaczej niż przy JSON/double-quote.
export function buildSetUserEnvCommand(varName, value) {
  const script = `[Environment]::SetEnvironmentVariable(${psSingleQuote(varName)}, ${psSingleQuote(value)}, 'User')`;
  return { cmd: 'powershell', args: ['-NoProfile', '-Command', script] };
}

// Windows: zapis do User Environment (rejestr). DI na spawn dla testowalności.
function persistUserEnvWin32(varName, value, spawn = spawnSync) {
  const { cmd, args } = buildSetUserEnvCommand(varName, value);
  const result = spawn(cmd, args, { encoding: 'utf-8' });
  if (result.status !== 0) {
    const detail = result.stderr || result.error?.message || `kod ${result.status}`;
    throw new Error(`Nie udało się zapisać ${varName} w środowisku użytkownika Windows: ${detail}`);
  }
}

// Persystuje zmienną środowiskową per platforma i ustawia ją też w bieżącym procesie
// (by autostart serwera w TEJ sesji widział wartość). Zwraca opis lokalizacji do komunikatu.
// Windows → User Environment (rejestr); Unix → export w shell RC (idempotentnie).
function persistEnvVar(varName, value, comment) {
  if (process.platform === 'win32') {
    persistUserEnvWin32(varName, value);
    process.env[varName] = value;
    return 'środowisku użytkownika Windows (otwórz nowy terminal)';
  }
  const rcFile = resolveShellRc();
  const current = fs.existsSync(rcFile) ? fs.readFileSync(rcFile, 'utf-8') : '';
  fs.writeFileSync(rcFile, upsertEnvLine(current, varName, value, comment), 'utf-8');
  process.env[varName] = value;
  return rcFile;
}

// Timeout wywołań Bot API — setup nie może wisieć na sieci (spójny z lib/notify-push).
const TELEGRAM_API_TIMEOUT_MS = 10_000;

// Auto-detekcja chat ID: świeży bot bywa laggy — getUpdates zwraca pusto mimo
// dostarczonej wiadomości (docs/solutions: telegram-getupdates-swiezy-bot-lag).
// Zamiast jednego strzału pollujemy z long-pollem (serwer trzyma połączenie do
// TELEGRAM_LONGPOLL_TIMEOUT_S sekund czekając na update), a między próbami
// prosimy o kolejną wiadomość — to rozgrzewa kolejkę update'ów.
const CHAT_ID_DETECT_ATTEMPTS = 4;
const TELEGRAM_LONGPOLL_TIMEOUT_S = 5;

function telegramApiUrl(botToken, method) {
  return `https://api.telegram.org/bot${botToken}/${method}`;
}

// === I/O shell: getUpdates Bot API → sparsowany JSON albo null (warn, bez przerywania) ===
// Komunikaty błędów NIE zawierają URL-a — w path żyje token (jak w lib/telegram.js).
async function fetchTelegramUpdates(botToken, longPollTimeoutS = 0) {
  try {
    const method = longPollTimeoutS > 0 ? `getUpdates?timeout=${longPollTimeoutS}` : 'getUpdates';
    // Klient musi dać zapas ponad long-poll serwera, inaczej ucięlibyśmy własne oczekiwanie.
    const clientTimeoutMs = TELEGRAM_API_TIMEOUT_MS + longPollTimeoutS * 1000;
    const res = await fetch(telegramApiUrl(botToken, method), {
      signal: AbortSignal.timeout(clientTimeoutMs),
    });
    return await res.json();
  } catch (error) {
    console.log(`[warn] Nie udało się pobrać getUpdates z api.telegram.org (${error.name}).`);
    return null;
  }
}

// === I/O shell: testowa wiadomość Telegram → true tylko przy ok:true w BODY odpowiedzi ===
// Stan faktyczny, nie kod HTTP (learned pattern: fałszywe sygnały statusów) — Bot API
// potrafi zwrócić 200 z ok:false. Pad wysyłki NIGDY nie przerywa setupu (warn u callera).
async function sendTelegramTestMessage(botToken, chatId) {
  try {
    const res = await fetch(telegramApiUrl(botToken, 'sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: '✅ Puls połączony z Telegramem' }),
      signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
    });
    const json = await res.json();
    return json?.ok === true;
  } catch (error) {
    console.log(`[warn] Wysyłka testowa do api.telegram.org nie doszła (${error.name}).`);
    return false;
  }
}

// Komunikat ręcznego fallbacku — auto-detekcja to wygoda, ręczne wpisanie to
// ścieżka pierwszej klasy (learned pattern: zewnętrzne API projektuj z fallbackiem).
function buildManualChatIdMessage() {
  return [
    '[info] Nie wykryto wiadomości do bota — podaj chat ID ręcznie.',
    '       Najszybciej: napisz do @userinfobot na Telegramie — odpisze "Id: <liczba>".',
    '       Ta liczba to Twój chat ID (rozmowa 1:1 z botem: chat ID = Twoje user ID).',
    '       Albo w przeglądarce: https://api.telegram.org/bot<TOKEN>/getUpdates → znajdź "chat":{"id":...}.',
  ].join('\n');
}

// === I/O shell: auto-detekcja chat ID przez getUpdates + potwierdzenie, ręczny fallback ===
// Mechanizm ask obsługuje tty-handoff (curl|bash) — NIE czytamy stdin bezpośrednio.
async function askTelegramChatId(rl, botToken) {
  await ask(rl, 'Napisz teraz cokolwiek do swojego bota na Telegramie, potem wciśnij Enter: ');

  // Poll z long-pollem zamiast jednego strzału — świeży bot bywa laggy. Między
  // próbami prosimy o kolejną wiadomość, bo to rozgrzewa kolejkę update'ów.
  let detected = null;
  for (let attempt = 1; attempt <= CHAT_ID_DETECT_ATTEMPTS; attempt++) {
    detected = extractChatIdFromUpdates(
      await fetchTelegramUpdates(botToken, TELEGRAM_LONGPOLL_TIMEOUT_S)
    );
    if (detected) break;
    if (attempt < CHAT_ID_DETECT_ATTEMPTS) {
      console.log(`[info] Jeszcze nie widzę wiadomości (próba ${attempt}/${CHAT_ID_DETECT_ATTEMPTS}) — wyślij ją do bota jeszcze raz...`);
    }
  }

  if (detected) {
    const useDetected = (await ask(rl, `Wykryto chat ID: ${detected}. Użyć? [T/n]: `, 'T')).toLowerCase();
    if (useDetected === 't') {
      return detected;
    }
  } else {
    console.log(buildManualChatIdMessage());
  }
  return ask(rl, 'Chat ID (puste = pomiń Telegram): ');
}

// === I/O shell: pełna konfiguracja kanału Telegram (token → chat ID → test-send) ===
async function askTelegramSettings(rl) {
  const token = await ask(rl, 'Telegram bot token (puste = pomiń): ');
  if (!token) {
    console.log('[info] Pominięto Telegram.');
    return { token: '', chatId: '' };
  }
  const chatId = await askTelegramChatId(rl, token);
  if (!chatId) {
    console.log('[info] Pominięto Telegram (brak chat ID).');
    return { token, chatId: '' };
  }
  const sent = await sendTelegramTestMessage(token, chatId);
  console.log(
    sent
      ? '[ok] Wiadomość testowa wysłana — sprawdź Telegram.'
      : '[warn] Wiadomość testowa nie doszła — sprawdź token i chat ID; poprawisz je w dashboardzie (Ustawienia powiadomień).',
  );
  return { token, chatId };
}

// === I/O shell: pytania o powiadomienia — opt-in, potem wybór JEDNEGO kanału ===
// Feedback z testów operatora: nie pytamy o oba kanały po kolei — user wybiera
// Discord ALBO Telegram; drugi kanał można dodać później w dashboardzie
// (Ustawienia powiadomień), executor i tak obsługuje oba niezależnie per job.
async function askNotificationSettings(rl) {
  const answers = { discordWebhookUrl: '', telegramBotToken: '', telegramChatId: '' };
  const want = (await ask(rl, 'Chcesz otrzymywać powiadomienia po zakończeniu zadań? [T/n]: ', 'T')).toLowerCase();
  if (want !== 't') {
    console.log('[info] Pominięto powiadomienia — skonfigurujesz je w dashboardzie (Ustawienia powiadomień).');
    return answers;
  }
  const channel = parseNotifyChannelChoice(await ask(rl, 'Kanał powiadomień — [1] Discord, [2] Telegram: '));
  if (channel === 'discord') {
    answers.discordWebhookUrl = await ask(rl, 'Discord webhook URL (puste = pomiń): ');
    if (!answers.discordWebhookUrl) {
      console.log('[info] Pominięto Discord.');
    }
  } else if (channel === 'telegram') {
    const { token, chatId } = await askTelegramSettings(rl);
    answers.telegramBotToken = token;
    answers.telegramChatId = chatId;
  } else {
    console.log('[info] Nierozpoznany wybór — pominięto powiadomienia (skonfigurujesz je w dashboardzie).');
  }
  return answers;
}

// === I/O shell: Linux bez instalatora VPS słucha tylko na tej maszynie ===
// Firewall zamykający port ustawia wyłącznie scripts/install-vps.sh. Po zwykłym install.sh
// panel bez hasła byłby widoczny z sieci. Serwer z install-vps.sh poznajemy po usłudze
// systemd i nie ruszamy: jego właściciel ogląda panel przez Tailscale.
const VPS_SERVICE_FILE = '/etc/systemd/system/claude-cron.service';

export function limitListenToThisMachine({
  platform = process.platform,
  isVpsInstall = fs.existsSync(VPS_SERVICE_FILE),
  db = require('./lib/db'),
} = {}) {
  if (platform !== 'linux' || isVpsInstall) return false;
  db.setState(require('./lib/listen').LISTEN_HOST_STATE_KEY, 'localhost');
  db.close();
  return true;
}

// === I/O shell: zapis payloadu powiadomień do state lokalnej DB ===
// Wołany PO smoke-teście (baza zweryfikowana); getDb() otwiera połączenie lazy po
// db.close() ze smoke-testu, migrate() jest idempotentny.
function persistNotifySettings(payload) {
  const db = require('./lib/db');
  for (const [key, value] of Object.entries(payload)) {
    db.setState(key, value);
  }
  db.close();
}

// === I/O shell: push konfiguracji na VPS przez współdzielony lib/notify-push ===
// Kontrakt pushNotifySettings: nigdy nie rzuca — zawsze { ok, reason? }, zapis
// potwierdzany GET-em po PUT. Pad pushu NIGDY nie przerywa setupu (warn + podpowiedź).
async function pushNotifySettingsToVps(vpsUrl, payload) {
  const { pushNotifySettings } = require('./lib/notify-push');
  console.log('[info] Wysyłam konfigurację powiadomień na VPS...');
  const result = await pushNotifySettings({ vpsUrl, settings: payload });
  if (result.ok) {
    console.log('[ok] VPS ma konfigurację powiadomień (potwierdzone odczytem po zapisie).');
    return;
  }
  if (result.reason === 'endpoint_missing') {
    console.log(
      '[warn] VPS ma starszą wersję serwera (brak endpointu ustawień) — nocny auto-update (02:00) ją podniesie. '
      + 'Potem wyślij konfigurację z dashboardu: Ustawienia powiadomień → „Wyślij na VPS".',
    );
    return;
  }
  console.log(
    `[warn] Push na VPS nie powiódł się (${result.reason}) — wyślij później z dashboardu: `
    + 'Ustawienia powiadomień → „Wyślij na VPS".',
  );
}

// === I/O shell: seed podstawowych tasków + raport dodanych/pominiętych z powodem ===
// Wołany PO udanym smoke-teście DB (wzorzec persistNotifySettings). Skanowanie skilli
// (getAllSkills w lib/starter-jobs) czyta workspace z CLAUDE_CRON_WORKSPACE — ustawionego
// wcześniej w tej sesji przez persistEnvVar. Idempotencja po nazwie joba: re-run nie duplikuje.
// Zwraca nazwy dodanych jobów — caller synchronizuje ich harmonogramy z działającym serwerem.
function seedStarterJobsWithReport() {
  const { seedStarterJobs, SKIP_REASON } = require('./lib/starter-jobs');
  const db = require('./lib/db');
  const skipLabels = {
    [SKIP_REASON.EXISTS]: 'job o tej nazwie już istnieje',
    [SKIP_REASON.MISSING_SKILL]: 'brak dostępnego skilla',
  };

  const { added, skipped } = seedStarterJobs();
  db.close();

  for (const name of added) {
    console.log(`[ok] Dodano task: ${name}`);
  }
  for (const entry of skipped) {
    console.log(`[info] Pominięto „${entry.name}" — ${skipLabels[entry.reason] || entry.reason}.`);
  }
  if (added.length === 0) {
    console.log('[info] Nie dodano nowych tasków.');
  }
  return added;
}

// Pure: id-ki jobów z listy API, których nazwa jest wśród seedowanych. Mapowanie po
// nazwie, bo seed pisze do DB bez znajomości id, a serwer wymaga id w PUT /api/jobs/:id.
export function matchJobIdsByName(jobs, names) {
  const wanted = new Set(names);
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => wanted.has(job?.name))
    .map((job) => job.id);
}

// Timeout wywołań lokalnego API Pulsa — localhost odpowiada natychmiast albo wcale.
const LOCAL_API_TIMEOUT_MS = 5_000;

async function fetchLocalApi(port, pathname, options = {}) {
  const res = await fetch(`${buildDashboardUrl(port)}${pathname}`, {
    ...options,
    signal: AbortSignal.timeout(LOCAL_API_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`${pathname} → HTTP ${res.status}`);
  }
  return res.json();
}

// === I/O shell: rejestracja harmonogramów seedowanych tasków w JUŻ działającym serwerze ===
// Re-run setupu: seed pisze joby wprost do DB, a croner rejestruje harmonogramy tylko przy
// boocie (scheduleAll) i przez API — bez tego kroku taski byłyby widoczne w dashboardzie,
// ale nie odpaliłyby się aż do restartu. PUT /api/jobs/:id z pustym body to celowy no-op
// na danych (db.updateJob bez pól zwraca joba bez zmian), po którym serwer woła
// scheduler.scheduleJob — gotowy prymityw "reschedule" bez nowego endpointu.
// Pad NIGDY nie przerywa setupu (warn + instrukcja restartu, wzorzec installPulsSkill).
async function syncSeededSchedulesOnRunningServer(addedNames, port) {
  if (!(await pingDashboard(port))) {
    return; // serwer nie działa — świeży boot zrobi scheduleAll i zobaczy seedowane joby
  }
  try {
    const jobs = await fetchLocalApi(port, '/api/jobs');
    const ids = matchJobIdsByName(jobs, addedNames);
    for (const id of ids) {
      await fetchLocalApi(port, `/api/jobs/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
    }
    console.log(`[ok] Harmonogramy ${ids.length} seedowanych tasków zarejestrowane w działającym serwerze.`);
  } catch (error) {
    console.log(
      `[warn] Serwer Puls działa, ale rejestracja harmonogramów nie powiodła się (${error.message}) — `
      + 'zrestartuj serwer, inaczej seedowane taski nie odpalą się z crona.',
    );
  }
}

// === I/O shell: instalacja skilla `puls` do globalnych skilli Claude Code ===
// ~/.claude/skills/puls — dzięki temu agent w KAŻDEJ sesji zna REST API Pulsa
// (tworzenie/edycja jobów, diagnoza runów). Pad kopiowania nie przerywa setupu
// (warn + instrukcja ręczna) — skill to warstwa wygody, nie rdzeń instalacji.
function installPulsSkill() {
  const src = path.join(REPO_DIR, 'skills', 'puls');
  const dest = path.join(os.homedir(), '.claude', 'skills', 'puls');
  try {
    copySkillDir(src, dest);
    console.log(`[ok] Skill „puls" zainstalowany globalnie: ${dest}`);
  } catch (error) {
    console.log(
      `[warn] Nie udało się zainstalować skilla „puls" (${error.message}) — `
      + `skopiuj ręcznie: ${src} → ${dest}.`,
    );
  }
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
function readSettingsFileOrThrow(settingsFile) {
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

// === I/O: PULS_HOME + CLAUDE_CRON_WORKSPACE do sekcji env w {workspace}/.claude/settings.json ===
// Dzięki temu KAŻDA sesja Claude Code w tym workspace zna katalog instalacji Pulsa —
// skille w vaulcie (deleguj) znajdą `data/inbox.env` bez ręcznego kroku usera.
// CLAUDE_CRON_WORKSPACE idzie tą samą drogą, bo skrypty inbox wyprowadzają z niego
// ścieżki vaulta (Skrzynka, archiwum): proces mający PULS_HOME z tego pliku, ale bez
// zmiennej z shell RC (sesja nie-loginowa, Windows przed relogiem), padał na loaderze.
// Zwraca true gdy plik faktycznie zmieniony (re-run z tymi samymi wartościami = false).
export function registerPulsHomeEnv(workspace, installDir) {
  const settingsFile = path.join(workspace, '.claude', 'settings.json');
  const existing = readSettingsFileOrThrow(settingsFile);
  const withHome = mergeEnvIntoSettings(existing, 'PULS_HOME', installDir);
  const withWorkspace = mergeEnvIntoSettings(withHome.settings, 'CLAUDE_CRON_WORKSPACE', workspace);
  const settings = withWorkspace.settings;
  const changed = withHome.changed || withWorkspace.changed;
  if (!changed) return false;
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
  return true;
}

// === I/O: wskaźnik ~/.claude-cron-home z FAKTYCZNYM katalogiem instalacji ===
// settings.json ratuje tylko sesje w jednym workspace; wskaźnik o stałej nazwie działa
// dla każdego procesu (konwencja: ~/.claude-cron-oauth-token). Zgadywanie
// `$HOME/claude-cron` odpada — katalog instalacji to wolne wejście usera.
export function writePulsHomePointer(installDir, pointerFile = defaultPulsHomePointer()) {
  fs.writeFileSync(pointerFile, `${installDir}\n`, 'utf-8');
  return pointerFile;
}

export function defaultPulsHomePointer(homeDir = os.homedir()) {
  return path.join(homeDir, '.claude-cron-home');
}

// === I/O shell: oba zapisy PULS_HOME (wskaźnik + settings.json) ===
// KOLEJNOŚĆ: najpierw wskaźnik `~/.claude-cron-home`, potem settings.json — oba
// mechanizmy są niezależne, a settings.json jest tym, który potrafi paść (uszkodzony
// JSON u usera). Zapis wskaźnika jako drugi znaczyłby, że cudzy zepsuty plik zabiera
// userowi OBA sposoby zlokalizowania instalacji.
// ŻADEN z padów nie przerywa setupu: to wygoda dla skilli w vaulcie, a nie warunek
// działania schedulera — wcześniej wyjątek z registerPulsHomeEnv ubijał cały setup,
// także u usera, który autostartu w ogóle nie chce.
function persistPulsHome(workspace, installDir) {
  try {
    const pointer = writePulsHomePointer(installDir);
    console.log(`[ok] Wskaźnik instalacji: ${pointer}`);
  } catch (error) {
    console.log(
      `[warn] Nie udało się zapisać wskaźnika ~/.claude-cron-home (${error.message}) — `
      + 'skille poza tym workspace mogą nie znaleźć konfiguracji skrzynki.',
    );
  }
  try {
    const changed = registerPulsHomeEnv(workspace, installDir);
    console.log(
      changed
        ? `[ok] PULS_HOME=${installDir} zapisane w ${path.join(workspace, '.claude', 'settings.json')}`
        : '[ok] PULS_HOME już ustawione w settings.json workspace.',
    );
  } catch (error) {
    console.log(
      `[warn] Nie zapisałem PULS_HOME w settings.json workspace (${error.message}) — `
      + 'skille w sesjach Claude Code z tego vaulta użyją wskaźnika ~/.claude-cron-home.',
    );
  }
}

function registerHook(workspace, hookFile, nodeBin) {
  const settingsFile = path.join(workspace, '.claude', 'settings.json');
  const existing = readSettingsFileOrThrow(settingsFile);
  const command = `${JSON.stringify(nodeBin)} ${JSON.stringify(hookFile)}`;
  const { settings, added } = mergeHookIntoSettings(existing, command);
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
  return added;
}

// === Wersja instalacji: pure rozstrzygnięcie źródła rewizji ===
// Priorytet: to, co podał instalator (tarball/zip pobrany po skrócie commita), przed
// `git rev-parse` — instalacja bootstrapowa nie ma repozytorium git, a lokalny klon
// ma. Brak obu = `unknown`: wersja nieznana nigdy nie może wywrócić instalacji.
export function resolveInstallVersionInput(env = {}, gitRevision = '') {
  const envRevision = String(env.CLAUDE_CRON_INSTALL_REVISION ?? '').trim();
  const envSource = String(env.CLAUDE_CRON_INSTALL_SOURCE ?? '').trim();
  if (envRevision) return { revision: envRevision, source: envSource || 'installer' };

  const gitRev = String(gitRevision ?? '').trim();
  if (gitRev) return { revision: gitRev, source: envSource || 'git' };

  return { revision: 'unknown', source: envSource || 'unknown' };
}

// === I/O shell: zapis data/version.json ===
// MUSI biec PO swapie katalogów instalatora — i biegnie, bo setup.mjs jest odpalany
// dopiero z docelowego katalogu instalacji. `data/` jest na allowliście stanowej, więc
// plik przeżyje kolejny re-run (i zostanie nadpisany świeżą rewizją).
// Pad zapisu = warn, nigdy przerwanie setupu: brak wersji to utrudniona diagnostyka,
// nie zepsuta instalacja.
function persistInstallVersion() {
  const gitRevision = readGitRevision(REPO_DIR);
  const { revision, source } = resolveInstallVersionInput(process.env, gitRevision);
  try {
    const { writeVersionFile } = require('./lib/version');
    const written = writeVersionFile({ revision, source });
    console.log(`[ok] Wersja instalacji: ${written.revision} (${written.source})`);
  } catch (err) {
    console.warn(`[warn] Nie zapisałem wersji instalacji: ${err.message}`);
  }
}

// Rewizja z gita — tylko dla instalacji z klona (dev). Brak gita / brak repo = pusty
// string, NIE błąd: to normalny stan instalacji bootstrapowej.
function readGitRevision(repoDir) {
  const res = spawnSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
  if (res.error || res.status !== 0) return '';
  return String(res.stdout || '').trim();
}

// === I/O shell: zapis roli maszyny do state lokalnej DB (wzorzec persistNotifySettings) ===
// Ta sama baza co daemon (bez override'u ścieżki) — seed jobów skrzynki czyta tę wartość
// przy starcie. Zamykamy połączenie od razu: setup zadaje dalej pytania (minuty), a rolę
// zapisujemy w środku tej interakcji — nie ma powodu trzymać otwartej bazy współdzielonej
// z daemonem (to jedyny powód, dla którego nie używamy domyślnego zapisu z onboard.mjs).
function persistInboxRole(role) {
  const db = require('./lib/db');
  const { ROLE_STATE_KEY } = require('./lib/inbox-seed');
  db.setState(ROLE_STATE_KEY, role);
  db.close();
}

// === I/O shell: onboarding członka skrzynki — pytanie + wspólna sekwencja z runOnboard ===
// Członek zespołu NIE potrzebuje Tailscale/VPS — wkleja jeden string. Puste = pomiń.
// Sama sekwencja (parse → probe → guard `.gitignore` → zapis `.env` → rola maszyny) mieszka
// WYŁĄCZNIE w runOnboard (scripts/inbox/onboard.mjs) — to porządek bezpieczeństwa, nie
// estetyka, a drugi jego egzemplarz rozjechałby się przy pierwszej korekcie (finding P2-3
// review fazy 2). Tutaj zostaje to, co lokalne: pytanie, rola „client" (setup.mjs to
// instalator LOKALNY — laptop człowieka; „agent" należy do VPS-a) i hint restartu.
// Każda porażka → warn i pominięcie; NIGDY nie przerywa setupu (runOnboard nie rzuca).
// Guard i zapis roli wstrzykiwalne — sięgają do świata zewnętrznego (git, DB).
export async function askInboxInvite(rl, workspace, deps = {}) {
  const code = await ask(rl, 'Masz kod zaproszenia do skrzynki zespołowej? (puste = pomiń): ');
  if (!code) {
    console.log('[info] Pominięto skrzynkę zespołową.');
    return;
  }
  // Import leniwy jak require('./lib/db') niżej: moduł onboardingu ciąga lib/db (node:sqlite)
  // już przy załadowaniu, a setup ma dojść do przyjaznych komunikatów startowych także na
  // maszynie, gdzie SQLite w Node nie wstanie.
  const { EXIT, runOnboard } = await import('./scripts/inbox/onboard.mjs');
  const { ROLE_CLIENT } = require('./lib/inbox-seed');
  console.log('[info] Sprawdzam połączenie z hubem skrzynki...');
  const { exitCode, message } = await runOnboard(
    { code, role: ROLE_CLIENT, workspace },
    { ensureIgnored: deps.ensureIgnored, setRole: deps.setRole || persistInboxRole },
  );
  console.log(message);
  if (exitCode !== EXIT.OK) return;
  console.log(
    '[info] Zrestartuj daemona Pulsa, żeby joby skrzynki zobaczyły nową konfigurację '
    + '(script-joby dziedziczą env daemona — bez restartu INBOX_* nie wejdą).',
  );
}

async function main() {
  console.log('\n🕹️  CLAUDE-CRON — Setup\n========================================\n');

  if (!isClaudeInstalled(defaultClaudeProbe)) {
    console.error(buildClaudeHandoffMessage());
    process.exit(1);
  }
  console.log('[ok] Claude Code znaleziony w PATH.');

  // Wersja PRZED pytaniami: gdy setup padnie w połowie, na dysku i tak zostaje ślad,
  // z jakim kodem maszyna pracuje (fundament diagnostyki i rund testowych).
  persistInstallVersion();

  const nodeBin = detectPortableNodeBin(process.execPath, process.platform, REPO_DIR, process.arch);
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  // Hoisting poza try: odpowiedzi o powiadomieniach trzymamy w zmiennych, a zapis do
  // state i push na VPS robimy dopiero PO smoke-teście DB (za blokiem try/finally).
  let dashboardPort = DEFAULT_DASHBOARD_PORT;
  let vpsUrl = null;
  let notifyPayload = null;
  let wantStarterJobs = false;

  try {
    const workspaceDefault = process.env.CLAUDE_CRON_WORKSPACE || os.homedir();
    let workspace;
    const pickedFolder = pickFolderGui('Wybierz folder workspace (vault) dla Claude-Cron');
    if (pickedFolder) {
      workspace = path.resolve(pickedFolder);
      console.log(`[ok] Wybrano w oknie: ${workspace}`);
    } else {
      // Brak GUI / anulowano okno → pytanie tekstowe (możliwy drag & drop z Findera).
      const workspaceInput = await ask(
        rl,
        `Ścieżka do workspace (możesz przeciągnąć folder z Findera) [${workspaceDefault}]: `,
        workspaceDefault,
      );
      workspace = path.resolve(sanitizeDroppedPath(workspaceInput));
    }
    if (!fs.existsSync(workspace)) {
      console.error(`[error] Folder workspace nie istnieje: ${workspace}`);
      process.exit(1);
    }
    console.log(`[ok] Workspace: ${workspace}`);
    const workspaceLoc = persistEnvVar('CLAUDE_CRON_WORKSPACE', workspace, 'Claude-Cron workspace');
    console.log(`[ok] Zapisano CLAUDE_CRON_WORKSPACE w ${workspaceLoc}`);

    // Port PRZED hookiem i startem serwera — hook wypala port w źródle, więc kolizję
    // trzeba rozstrzygnąć wcześniej. Zapis do env (RC / rejestr Windows) daje serwerowi,
    // dashboardowi i autostartowi JEDNO źródło prawdy; bez tego dashboard pokazywałby
    // link na port, którego serwer nie słucha.
    const portChoice = await resolveDashboardPort({
      initialPort: resolveInitialPort(),
      probePort: probeDashboardPort,
      askPort: (busyPort) => ask(rl, `Port dashboardu (${busyPort} zajęty) — podaj inny: `),
    });
    dashboardPort = portChoice.port;
    if (portChoice.reused) {
      // Reużyty proces to TA instalacja (klasyfikacja porównuje repo_dir), ale biegnie
      // ze STARYM kodem — startServerAndOpen zobaczy żywy ping i nic nie zrestartuje.
      console.log(
        '[info] Na tym porcie działa już Twój Puls — po tej aktualizacji zrestartuj go '
        + '(zamknij proces serwera albo zrestartuj komputer), żeby wziął nowy kod.',
      );
    }
    const portLoc = persistEnvVar('CLAUDE_CRON_PORT', String(dashboardPort), 'Claude-Cron dashboard port');
    console.log(`[ok] Port dashboardu: ${dashboardPort} (zapisano w ${portLoc})`);

    // Re-run instalatora podpowiada ZAPISANY adres VPS (jak port i workspace wyżej) —
    // bez tego pusty Enter kasował konfigurację i setup twierdził „tryb tylko lokalny"
    // mimo działającego VPS-a. Utrwaloną wartość czytamy tym samym modułem co /api/status.
    const savedVpsUrl = resolveSavedVpsUrl({
      persisted: readPersistedEnv('CLAUDE_CRON_VPS_URL'),
      inUse: process.env.CLAUDE_CRON_VPS_URL,
    });
    const vpsHost = await ask(rl, buildVpsHostPrompt(savedVpsUrl));
    const vpsPort = vpsHost ? await ask(rl, 'Port VPS [7777]: ', '7777') : '7777';
    const vpsChoice = resolveVpsChoice({ savedUrl: savedVpsUrl, hostInput: vpsHost, portInput: vpsPort });
    vpsUrl = vpsChoice.url;
    if (vpsChoice.persist) {
      const vpsLoc = persistEnvVar('CLAUDE_CRON_VPS_URL', vpsUrl, 'Claude-Cron VPS connection');
      if (vpsChoice.action === 'repaired') {
        // Głośno, bo user o niczym nie prosił: adres zapisany starą wersją setupu był
        // zniekształcony i przed chwilą go podmieniliśmy.
        console.log(`[ok] VPS: naprawiono zapisany adres „${savedVpsUrl}" → ${vpsUrl} (zapisano w ${vpsLoc})`);
      } else {
        console.log(`[ok] VPS: ${vpsUrl} (zapisano w ${vpsLoc})`);
      }
    } else if (vpsChoice.action === 'kept') {
      // Bez zapisu do RC/rejestru (wartość już tam jest), ALE z ustawieniem w BIEŻĄCYM procesie —
      // `savedUrl` mógł przyjść z `readPersistedEnv`, gdy `process.env` tej sesji jest puste
      // (instalacja pod zsh a re-run w bashu, uruchomienie nieinteraktywne, stary terminal na
      // Windowsie). Serwer spawnowany/wskrzeszany przez TEN run dziedziczy env instalatora, więc
      // bez tej linii dostaje env BEZ adresu i `/api/vps/*` odpowiada 503 „brak env" (R7/R11).
      process.env.CLAUDE_CRON_VPS_URL = vpsUrl;
      // Mowa o wartości ZAPISANEJ — żyjący serwer może mieć w pamięci starszą (env nie
      // propaguje się do działających procesów), dlatego nie obiecujemy tu nic o restarcie.
      console.log(`[ok] VPS bez zmian: ${vpsUrl}`);
    } else {
      console.log('[info] Tryb tylko lokalny — joby działają gdy komputer nie śpi.');
    }

    // Onboarding członka skrzynki zespołowej — PO VPS, bo członek NIE potrzebuje VPS/Tailscale
    // (wkleja jeden kod zaproszenia). Probe waliduje kod ZANIM zapiszemy do .env workspace'u.
    await askInboxInvite(rl, workspace);

    // Powiadomienia idą do state DB (nie env) — zmiana z dashboardu działa bez restartu,
    // a env DISCORD_WEBHOOK_URL/TELEGRAM_* pozostaje fallbackiem dla starych instalacji (R3).
    notifyPayload = buildNotificationSettingsPayload(await askNotificationSettings(rl));

    // Wskaźnik katalogu instalacji — BEZWARUNKOWO (niezależnie od autostartu): to on
    // pozwala skillom w vaulcie znaleźć data/inbox.env bez ręcznego kroku usera. Pad
    // zapisu = warn, nigdy przerwanie setupu — instalacja jest sprawna także bez niego.
    persistPulsHome(workspace, REPO_DIR);

    const installHook = (await ask(rl, 'Zainstalować autostart? [T/n]: ', 'T')).toLowerCase();
    if (installHook === 't') {
      const hookFile = writeHook(workspace, REPO_DIR, nodeBin, dashboardPort);
      const added = registerHook(workspace, hookFile, nodeBin);
      console.log(added ? `[ok] Hook zarejestrowany: ${hookFile}` : '[ok] Hook już zarejestrowany.');
    } else {
      console.log('[info] Pominięto autostart.');
      warnIfHookPortStale(workspace, dashboardPort);
    }

    // Podstawowe taski idą BEZ pytania (decyzja 07.08): to część produktu, nie opcja —
    // daemon i tak doseeduje je przy starcie (seedStarterJobsAtBoot), więc pytanie tutaj
    // dawało tylko iluzję wyboru. Świadome skasowanie taska po instalacji JEST respektowane
    // (sentinel per task w state — skasowany nie wraca). Sam seed dopiero PO smoke-teście DB
    // (za blokiem try/finally), bo baza jest otwierana najwcześniej przy smoke-teście.
    wantStarterJobs = true;
    console.log('[info] Zestaw podstawowych tasków zostanie dodany automatycznie (pomijane: już istniejące i bez zainstalowanego skilla).');

    const reloadHint =
      process.platform === 'win32'
        ? '\n[info] Zmienne zapisane w środowisku użytkownika — otwórz NOWY terminal, by je załadować.'
        : `\n[info] Załaduj zmienne środowiskowe: source ${resolveShellRc()}`;
    console.log(reloadHint);
  } finally {
    rl.close();
  }

  console.log('\n[info] Smoke-test bazy danych...');
  await runSmokeTest();
  console.log('[ok] Smoke-test DB przeszedł — typy zgodne.');

  if (limitListenToThisMachine()) {
    console.log('[ok] Panel widoczny tylko z tej maszyny. Dostęp z innych urządzeń: zmienna CLAUDE_CRON_HOST (README, „Bezpieczeństwo”).');
  }

  // Zapis powiadomień do state dopiero teraz — baza zweryfikowana smoke-testem.
  if (notifyPayload) {
    persistNotifySettings(notifyPayload);
    console.log('[ok] Konfiguracja powiadomień zapisana lokalnie (state DB).');
    if (vpsUrl) {
      await pushNotifySettingsToVps(vpsUrl, notifyPayload);
    }
  }

  // Seed podstawowych tasków — w setupie, NIE w migrate() (learned pattern: backfill
  // w migrate() clobberowałby świadome decyzje usera przy każdym boocie).
  if (wantStarterJobs) {
    console.log('\n[info] Dodaję podstawowe taski...');
    const addedNames = seedStarterJobsWithReport();
    if (addedNames.length > 0) {
      // Re-run przy działającym serwerze: bez tego croner nie zna nowych harmonogramów.
      await syncSeededSchedulesOnRunningServer(addedNames, dashboardPort);
    }
  }

  // Skill `puls` do ~/.claude/skills — re-run nadpisuje (aktualizacja treści skilla).
  installPulsSkill();

  // Auto-start serwera + auto-open przeglądarki (Mac/Win). Link wypisany ZAWSZE.
  await startServerAndOpen(nodeBin, REPO_DIR, dashboardPort);

  console.log('\n🕹️  Gotowe!\n');
}

// Uruchamiamy main() tylko gdy plik jest entry-pointem (nie podczas importu w testach).
// realpathSync po obu stronach: na macOS /var to symlink do /private/var, więc goły
// path.resolve(argv[1]) rozjeżdża się z fileURLToPath (setup pod /var/folders/... nie
// odpalałby main). realpath normalizuje symlinki → działa też dla ścieżek symlinkowanych.
const invokedRealPath = process.argv[1] ? fs.realpathSync(process.argv[1]) : '';
if (invokedRealPath && invokedRealPath === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`[error] Setup nie powiódł się: ${error.message}`);
    process.exit(1);
  });
}
