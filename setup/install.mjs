// Setup Pulsa — Kroki instalacji: warunek Claude Code, smoke-test DB, rutyny startowe, skill puls, wskaźnik PULS_HOME, wersja, skrzynka.
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeEnvIntoSettings, readSettingsFileOrThrow } from './hook.mjs';
import { buildDashboardUrl, pingDashboard } from './port.mjs';
import { REPO_DIR, ask, require } from './shared.mjs';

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

export function buildClaudeHandoffMessage() {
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

export function defaultClaudeProbe(cmd) {
  const which = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(which, [cmd], { stdio: 'ignore' });
}

export async function runSmokeTest() {
  // Smoke-test typów DB: getDb() tworzy + migruje domyślną bazę, assertDbReturnsNumbers
  // rzuca DbTypeError gdy node:sqlite zwraca agregat jako BigInt zamiast number.
  const db = require('../lib/db');
  const conn = db.getDb();
  db.assertDbReturnsNumbers(conn);
  db.close();
}

// === I/O shell: seed podstawowych tasków + raport dodanych/pominiętych z powodem ===
// Wołany PO udanym smoke-teście DB (wzorzec persistNotifySettings). Skanowanie skilli
// (getAllSkills w lib/starter-jobs) czyta workspace z CLAUDE_CRON_WORKSPACE — ustawionego
// wcześniej w tej sesji przez persistEnvVar. Idempotencja po nazwie joba: re-run nie duplikuje.
// Zwraca nazwy dodanych jobów — caller synchronizuje ich harmonogramy z działającym serwerem.
export function seedStarterJobsWithReport() {
  const { seedStarterJobs, SKIP_REASON } = require('../lib/starter-jobs');
  const db = require('../lib/db');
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
export const LOCAL_API_TIMEOUT_MS = 5_000;

export async function fetchLocalApi(port, pathname, options = {}) {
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
export async function syncSeededSchedulesOnRunningServer(addedNames, port) {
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
export function installPulsSkill() {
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
export function persistPulsHome(workspace, installDir) {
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
export function persistInstallVersion() {
  const gitRevision = readGitRevision(REPO_DIR);
  const { revision, source } = resolveInstallVersionInput(process.env, gitRevision);
  try {
    const { writeVersionFile } = require('../lib/version');
    const written = writeVersionFile({ revision, source });
    console.log(`[ok] Wersja instalacji: ${written.revision} (${written.source})`);
  } catch (err) {
    console.warn(`[warn] Nie zapisałem wersji instalacji: ${err.message}`);
  }
}

// Rewizja z gita — tylko dla instalacji z klona (dev). Brak gita / brak repo = pusty
// string, NIE błąd: to normalny stan instalacji bootstrapowej.
export function readGitRevision(repoDir) {
  const res = spawnSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
  if (res.error || res.status !== 0) return '';
  return String(res.stdout || '').trim();
}

// === I/O shell: zapis roli maszyny do state lokalnej DB (wzorzec persistNotifySettings) ===
// Ta sama baza co daemon (bez override'u ścieżki) — seed jobów skrzynki czyta tę wartość
// przy starcie. Zamykamy połączenie od razu: setup zadaje dalej pytania (minuty), a rolę
// zapisujemy w środku tej interakcji — nie ma powodu trzymać otwartej bazy współdzielonej
// z daemonem (to jedyny powód, dla którego nie używamy domyślnego zapisu z onboard.mjs).
export function persistInboxRole(role) {
  const db = require('../lib/db');
  const { ROLE_STATE_KEY } = require('../lib/inbox-seed');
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
  // Import leniwy jak require('../lib/db') niżej: moduł onboardingu ciąga lib/db (node:sqlite)
  // już przy załadowaniu, a setup ma dojść do przyjaznych komunikatów startowych także na
  // maszynie, gdzie SQLite w Node nie wstanie.
  const { EXIT, runOnboard } = await import('../scripts/inbox/onboard.mjs');
  const { ROLE_CLIENT } = require('../lib/inbox-seed');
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

// === I/O shell: Linux bez instalatora VPS słucha tylko na tej maszynie ===
// Firewall zamykający port ustawia wyłącznie scripts/install-vps.sh. Po zwykłym install.sh
// panel bez hasła byłby widoczny z sieci. Serwer z install-vps.sh poznajemy po usłudze
// systemd i nie ruszamy: jego właściciel ogląda panel przez Tailscale.
const VPS_SERVICE_FILE = '/etc/systemd/system/claude-cron.service';

export function limitListenToThisMachine({
  platform = process.platform,
  isVpsInstall = fs.existsSync(VPS_SERVICE_FILE),
  db = require('../lib/db'),
} = {}) {
  if (platform !== 'linux' || isVpsInstall) return false;
  db.setState(require('../lib/listen').LISTEN_HOST_STATE_KEY, 'localhost');
  db.close();
  return true;
}
