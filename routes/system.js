// Trasy systemowe: środowisko, skille, stan instancji (/api/status) i aktualizacja.

const path = require('node:path');
const { VPS_API_URL, WEBHOOK_BASE_URL, MAINTENANCE_WINDOW } = require('../lib/config');
const db = require('../lib/db');
const computeNextRun = require('../lib/next-run');
const scheduler = require('../lib/scheduler');
const skills = require('../lib/skills');
const platform = require('../lib/platform');
const updater = require('../lib/updater');
const idleUpdate = require('../lib/idle-update');
const { getInstallVersion } = require('../lib/version');
const { describeEnvUsage, readPersistedEnvCached } = require('../lib/persisted-env');
const { describeCapabilities } = require('../lib/capabilities');
const { NOT_HANDLED, json, error, parseBody } = require('./http');

// Katalog instalacji = katalog nad routes/ (dawniej __dirname w server.js).
const REPO_DIR = path.resolve(__dirname, '..');

// Stan autostartu to synchroniczny `launchctl`/`schtasks` (dziesiątki ms blokady), a panel
// i Launcher pytają o /api/status co kilka sekund. Zmienia go tylko instalator, więc pół
// minuty opóźnienia niczego nie ukrywa.
const AUTOSTART_TTL_MS = 30_000;
let autostartCache = null;

function autostartStatus(now = Date.now()) {
  if (!autostartCache || now - autostartCache.at >= AUTOSTART_TTL_MS) {
    autostartCache = { at: now, value: platform.getStatus() };
  }
  return autostartCache.value;
}

async function handle(req, res, { method, path: urlPath, segments, params }, ctx) {
  const { keepAwake, currentIsInboxHub } = ctx;

  // GET /api/env — environment info
  // is_inbox_hub: czy administracja członkami zespołu ma na tej instancji sens. Samo
  // `webhook_base_url` nie wystarcza — członek z własnym Funnelem (dla webhooków) też je ma,
  // a jego `inbox.db` jest pusta. Drugi warunek (istnieją członkowie) ratuje hub, na którym
  // onboarding admina padł: skrzynka istnieje, tylko `INBOX_HUB_URL` nie zdążył się zapisać,
  // a bez zakładki nie dałoby się tego naprawić z dashboardu.
  if (method === 'GET' && urlPath === '/api/env') {
    const isHub = currentIsInboxHub();
    return json(res, {
      vps_configured: !!VPS_API_URL,
      webhook_base_url: WEBHOOK_BASE_URL,
      is_inbox_hub: isHub,
      maintenance_window: MAINTENANCE_WINDOW,
    });
  }

  // GET /api/skills
  if (method === 'GET' && urlPath === '/api/skills') {
    return json(res, skills.getAllSkills());
  }

  // GET /api/update — stan aktualizacji (lokalna rewizja vs czoło gałęzi na GitHubie).
  // PRYWATNY jak cały dashboard (za guardem XFF). Odpowiedź NIGDY nie udaje „aktualne":
  // brak znanej wersji i pad API GitHuba mają własne, rozłączne statusy.
  if (method === 'GET' && urlPath === '/api/update') {
    const out = await updater.handleUpdateRequest({ method: 'GET' });
    // `auto` (#11): stan aktualizacji w przerwie — „czekam na przerwę” + „Zrestartuj teraz”.
    return json(res, { ...out.body, auto: idleUpdate.getIdleUpdateStatus() }, out.status);
  }

  // POST /api/update — uruchomienie aktualizacji. Mutujące, więc objęte wspólnym guardem
  // cross-origin z góry handleApi: to zdalne pobranie kodu z GitHuba + restart daemona,
  // czyli najgroźniejszy endpoint w całym API (guard XFF sam by tego nie złapał).
  // Rewizję bierzemy ze ŚWIEŻEGO sprawdzenia, nie z body — klient nie decyduje, co się instaluje.
  // Ciało żądania świadomie NIE jest czytane: cała decyzja („czy jest co instalować"
  // i „jaka rewizja") powstaje po stronie serwera. Drugi klik przy trwającej
  // aktualizacji dostaje 409 z serwerowej flagi — blokada w przeglądarce znika po
  // odświeżeniu strony, a dwa równoległe instalatory podmieniałyby katalog z bazą naraz.
  if (method === 'POST' && urlPath === '/api/update') {
    // Ręczny start = „Zrestartuj teraz”: od razu, z przerwaniem trwających przebiegów
    // (#17 ponowi je raz po starcie). Znacznik restartu jak przy aktualizacji w przerwie.
    const out = await updater.handleUpdateRequest({ method: 'POST', start: (args) => idleUpdate.startWithHold(updater.startUpdate, args) });
    return json(res, out.body, out.status);
  }

  // GET /api/status
  if (method === 'GET' && urlPath === '/api/status') {
    // Równoległość (R2): pełna lista biegnących runów. `current_run` zostaje jako pierwszy
    // element — dashboard i skill /puls czytają je osobno i aktualizują się w innym tempie
    // (parytet surface API). Jedno źródło (getRunningRuns) zamiast getCurrentRun, żeby oba
    // pola nie mogły pokazać dwóch różnych stanów z dwóch odczytów.
    const currentRuns = db.getRunningRuns();
    const currentRun = currentRuns[0] || null;
    const queued = db.getQueuedRuns();
    const allJobs = db.getAllJobs();
    const autostart = autostartStatus();
    const todayStats = db.getTodayRunStats();
    // Statbar pomija joby rutynowe (np. inbox sync co minutę) — nie zdominują "Następne".
    const next = computeNextRun(allJobs.filter(j => !j.routine), scheduler.getNextRun);

    return json(res, {
      uptime: process.uptime(),
      // Katalog instalacji tego procesu: od momentu, gdy user wybiera katalog, na jednej
      // maszynie potrafią stać DWIE instalacje. Bez tego pola setup.mjs nie odróżnia
      // własnego re-runu od cudzej instancji na tym samym porcie i adoptuje obcy proces.
      repo_dir: REPO_DIR,
      // PID procesu: setup przy przejściu na autostart systemowy zatrzymuje serwer tej
      // instalacji uruchomiony po staremu, zanim launchd/Harmonogram postawi nowy.
      pid: process.pid,
      // Wersja zainstalowanego kodu (rewizja + data pobrania + źródło). Czytana z pliku
      // pisanego przez instalator, nie z gita — instalacja zipowa/tarballowa nie ma repo.
      // Odczyt nie rzuca: brak pliku (stara instalacja) daje `unknown`, /api/status żyje dalej.
      version: getInstallVersion(),
      // Adres VPS w DWÓCH wartościach: ta w pamięci procesu (config.js czyta env RAZ przy
      // require) i ta utrwalona przez instalator (odczyt w CZASIE ŻĄDANIA — wzorzec
      // notify-config.js). Rozjazd = serwer proxuje pod stary adres, bo env nie propaguje się
      // do żyjących procesów; bez tego pola diagnoza kosztuje godzinę (R7).
      vps_url: describeEnvUsage({
        inUse: VPS_API_URL,
        // Odczyt CACHOWANY (TTL w lib/persisted-env): panel bije w /api/status co 3 s, a na
        // Windowsie goły odczyt to spawn PowerShella blokujący pętlę zdarzeń.
        persisted: readPersistedEnvCached('CLAUDE_CRON_VPS_URL'),
      }),
      current_run: currentRun,
      current_runs: currentRuns,
      queue_length: queued.length,
      total_jobs: allJobs.length,
      enabled_jobs: allJobs.filter(j => j.enabled).length,
      today_success: todayStats.success,
      today_failed: todayStats.failed,
      next,
      autostart,
      keep_awake: keepAwake.status(),
      // Co umie ta instancja (lib/capabilities.js) — Launcher ukrywa resztę.
      ...describeCapabilities(),
    });
  }

  return NOT_HANDLED;
}

module.exports = { handle };
