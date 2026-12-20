require('./lib/runtime-guard'); // MUSI być pierwszy: fail-fast na złym Node PRZED require node:sqlite
// Pod autostartem systemowym (flaga `--supervised` z plista / zadania Windows): hamulec
// pętli restartów i rotacja logu PRZED całą resztą bootu. Ręczny start i testy bez flagi.
const SUPERVISED = process.argv.includes('--supervised');
if (SUPERVISED) {
  const startGuard = require('./lib/start-guard');
  const { DATA_DIR, PROJECT_ROOT } = require('./lib/config');
  const { getInstallVersion, writeVersionFile } = require('./lib/version');
  if (process.platform === 'darwin') startGuard.rotateLogIfLarge(require('./lib/platform').macLogFile());
  // Zagrożenie #9: nowa wersja, która nie wstaje, wraca do poprzedniej (lib/rollback.js).
  // Po przywróceniu kodu kończymy proces — autostart podniesie już starą wersję.
  const restored = require('./lib/rollback').checkOnBoot({
    file: require('node:path').join(DATA_DIR, 'rollback.json'),
    repoDir: PROJECT_ROOT,
    revision: getInstallVersion().revision,
    writeVersion: writeVersionFile,
  });
  if (restored) process.exit(1);
  startGuard.guardStart({ file: require('node:path').join(DATA_DIR, 'starts.json') });
}
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PORT, PUBLIC_DIR, VPS_API_URL, WEBHOOK_ENABLED, WEBHOOK_BASE_URL, MAINTENANCE_WINDOW, ASK_ENABLED } = require('./lib/config');
const ask = require('./lib/ask');
const db = require('./lib/db');
const { RUN_STATUSES } = db;
const computeNextRun = require('./lib/next-run');
const scheduler = require('./lib/scheduler');
const executor = require('./lib/executor');
const skills = require('./lib/skills');
const platform = require('./lib/platform');
const { createKeepAwake, normalizeMode: normalizeKeepAwakeMode, MODES: KEEP_AWAKE_MODES, STATE_KEY: KEEP_AWAKE_STATE_KEY } = require('./lib/keep-awake');
const inboxSeed = require('./lib/inbox-seed');
const inboxDb = require('./lib/inbox-db');
const { isInboxHub } = require('./lib/inbox-hub');
const inboxRetention = require('./lib/inbox-retention');
const { getInstallVersion } = require('./lib/version');
const updater = require('./lib/updater');
const updateChannel = require('./lib/update-channel');
const resumeInterrupted = require('./lib/resume-interrupted');
const { describeEnvUsage, readPersistedEnvCached } = require('./lib/persisted-env');
const { matchWebhookToken, matchAskToken, queryParams } = require('./lib/webhook');
const {
  API_VERSION: INBOX_API_VERSION,
  matchInboxToken,
  handleInboxRequest,
  isBinaryAction,
  authorizeBlobRequest,
  blobErrorStatus,
  MAX_BODY_SIZE: INBOX_MAX_BODY_BYTES,
} = require('./lib/inbox-api');
const inboxBlobs = require('./lib/inbox-blobs');
const { resolveNotifyConfig, buildMaskedNotifySettings, sanitizeNotifySettings } = require('./lib/notify-config');
const { pushNotifySettings, buildPushPayload } = require('./lib/notify-push');

// Keep-awake czyta tryb z state przy każdym odświeżeniu (raz na minutę i po PUT),
// więc zmiana ustawienia działa bez restartu.
// Kanał aktualizacji z state (stable/beta), env CLAUDE_CRON_REF wygrywa (instancja testowa).
function resolveUpdateChannel() {
  return updateChannel.resolveChannel({
    envRef: process.env.CLAUDE_CRON_REF,
    stateValue: db.getState(updateChannel.STATE_KEY),
  });
}
updater.setChannelResolver(resolveUpdateChannel);

const keepAwake = createKeepAwake({ readMode: () => normalizeKeepAwakeMode(db.getState(KEEP_AWAKE_STATE_KEY)) });

// === MIME types ===
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// === Helpers ===

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function error(res, msg, status = 400) {
  json(res, { error: msg }, status);
}

async function parseBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch { resolve({}); }
    });
  });
}

// === Inbox (Team OS Hub) — helpery API administracyjnego ===

// Format kodu zaproszenia: jeden string do wklejenia w setupie członka.
// Kontrakt współdzielony z parseInviteCode po stronie setup.mjs (IU-3.2).
const INVITE_CODE_PREFIX = 'puls-inbox:';

function buildInviteCode(funnelUrl, token) {
  return `${INVITE_CODE_PREFIX}${funnelUrl}#${token}`;
}

// Maskowanie tokenu członka na liście — configured + ostatnie 4 znaki
// (wzorzec maskSecret z notify-config: pełny token TYLKO w odpowiedzi POST).
const MEMBER_TOKEN_VISIBLE_CHARS = 4;

function maskMemberToken(token) {
  return `…${token.slice(-MEMBER_TOKEN_VISIBLE_CHARS)}`;
}

// CSRF guard dla endpointów zwracających/obsługujących SEKRETY (token, invite_code).
// Guard XFF NIE chroni przed CSRF: strona z evil.com robi fetch do http://localhost:7777
// BEZ nagłówka X-Forwarded-For (przechodzi guard), a dawne globalne ACAO:* pozwalało jej
// ODCZYTAĆ pełny token z odpowiedzi 201 — trwałe mintowanie dostępu do skrzynki. Nagłówek
// zniknął w 2.0, guard zostaje jako druga warstwa (zapis i tak dochodzi bez preflightu).
// Legalny dashboard jest same-origin (Origin pusty albo == Host); atak z obcej domeny ma
// Origin tej domeny. Zwraca true, gdy żądanie jest cross-origin (Origin ≠ Host).
function isCrossOriginRequest(req) {
  const origin = req.headers['origin'];
  if (!origin) return false; // brak Origin = nawigacja same-origin / klient nie-przeglądarkowy
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    return true; // nieparsowalny Origin = traktuj jak obcy
  }
  return originHost !== req.headers['host'];
}

// Duże, stałe assety (logo/favicon) cache'owane 1h. Kod UI (css/js) i HTML: no-cache
// (rewalidacja przez ETag → 304) — dashboard zawsze serwuje świeży front po deployu.
const STATIC_MAX_AGE_S = 3600;
const LONG_CACHE_EXTS = new Set(['.png', '.svg', '.ico']);

function buildEtag(stats) {
  return `"${stats.size.toString(16)}-${stats.mtimeMs.toString(16)}"`;
}

function serveStatic(res, urlPath, reqHeaders = {}) {
  urlPath = urlPath.split('?')[0]; // odetnij query string — inaczej np. style.css?v=1 nie matchuje pliku i leci w SPA fallback
  let filePath = path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath);
  filePath = path.normalize(filePath);

  // Prevent directory traversal
  if (!filePath.startsWith(PUBLIC_DIR)) {
    error(res, 'Forbidden', 403);
    return;
  }

  if (!fs.existsSync(filePath)) {
    // SPA fallback
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  const ext = path.extname(filePath);
  const mime = MIME[ext] || 'application/octet-stream';

  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    error(res, 'Not found', 404);
    return;
  }

  const etag = buildEtag(stats);
  const lastModified = stats.mtime.toUTCString();
  const headers = {
    'Content-Type': mime,
    'Last-Modified': lastModified,
    ETag: etag,
  };
  if (LONG_CACHE_EXTS.has(ext)) {
    headers['Cache-Control'] = `public, max-age=${STATIC_MAX_AGE_S}`;
  } else {
    headers['Cache-Control'] = 'no-cache';
  }

  // Conditional request — odpowiedz 304 bez ponownego wysyłania bajtów.
  if (reqHeaders['if-none-match'] === etag || reqHeaders['if-modified-since'] === lastModified) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  // Asynchroniczny odczyt — nie blokuje event-loopa (ważne dla 1.2 MB logo).
  fs.readFile(filePath, (err, content) => {
    if (err) {
      error(res, 'Not found', 404);
      return;
    }
    res.writeHead(200, headers);
    res.end(content);
  });
}

// === Router ===

function matchRoute(method, url) {
  const [pathPart, queryString] = url.split('?');
  const params = new URLSearchParams(queryString || '');
  const segments = pathPart.split('/').filter(Boolean);

  // Parse path params
  // /api/jobs/:id -> segments = ['api', 'jobs', '123']
  return { method, path: pathPart, segments, params };
}

// === VPS Proxy ===
function proxyToVps(req, res, targetPath) {
  if (!VPS_API_URL) {
    return error(res, 'VPS not configured (set CLAUDE_CRON_VPS_URL)', 503);
  }

  const url = new URL(targetPath, VPS_API_URL);
  const options = {
    hostname: url.hostname,
    port: url.port,
    path: url.pathname + url.search,
    method: req.method,
    headers: { 'Content-Type': 'application/json' },
    timeout: 30000,
  };

  const proxy = http.request(options, (proxyRes) => {
    let body = '';
    proxyRes.on('data', chunk => body += chunk);
    proxyRes.on('end', () => {
      res.writeHead(proxyRes.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
    });
  });

  let responded = false;
  proxy.on('error', (err) => {
    if (responded) return;
    responded = true;
    error(res, `VPS unreachable: ${err.message}`, 502);
  });

  proxy.on('timeout', () => {
    if (responded) return;
    responded = true;
    proxy.destroy();
    error(res, 'VPS timeout', 504);
  });

  if (req.method !== 'GET' && req.method !== 'DELETE') {
    let reqBody = '';
    req.on('data', chunk => reqBody += chunk);
    req.on('end', () => proxy.end(reqBody));
  } else {
    proxy.end();
  }
}

// Parsowanie `job_id` z query stringa. `parseInt('12x', 10)` zwraca 12, a `parseInt('x', 10)`
// daje NaN, które warstwa filtrów traktuje jak brak filtra — odpowiedź wygląda wtedy na
// poprawną (200 i pełna lista), choć pytanie było o konkretne zadanie. Zwraca `undefined`
// (brak parametru), liczbę albo `null` (wartość nie do przyjęcia → 400 po stronie routingu).
function parseJobIdParam(params) {
  const raw = params.get('job_id');
  if (raw === null || raw === '') return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Parsowanie okna listy (`limit`/`offset`). Bez tego `?limit=abc` szło do SQLite jako NaN
// i kończyło się wyjątkiem (500 „coś się zepsuło") zamiast 400 z nazwą złego parametru.
// Zwraca `undefined` (brak parametru → domyślna wartość dzwoniącego) albo liczbę, albo
// `null` (wartość nie do przyjęcia → 400 po stronie routingu). Świadomie BEZ górnego
// sufitu: poprawne wartości zachowują się dokładnie jak dotąd, także te duże.
function parseWindowParam(params, name, { min }) {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min ? value : null;
}

// Lista runów — JEDNO ciało dla `/api/runs` i wariantu z ukośnikiem na końcu. Dwie kopie
// rozjechały się już raz: wariant z ukośnikiem nie znał filtra `status`, więc ten sam adres
// z `/` cicho zwracał listę bez filtrowania.
function handleRunsList(res, params) {
  const limit = parseWindowParam(params, 'limit', { min: 1 });
  if (limit === null) return error(res, 'Invalid limit');
  const offset = parseWindowParam(params, 'offset', { min: 0 });
  if (offset === null) return error(res, 'Invalid offset');
  const job_id = parseJobIdParam(params);
  if (job_id === null) return error(res, 'Invalid job ID');
  const hideRoutine = params.get('hide_routine') === '1';
  const fields = params.get('fields') || undefined;
  // Status z whitelisty: literówka („succes") ma dać 400, nie cichą pustą listę
  // udającą „nic takiego nie ma". Brak parametru = bez filtra, jak dotąd.
  const status = params.get('status') || undefined;
  if (status && !RUN_STATUSES.includes(status)) return error(res, `Invalid status: ${status}`);
  return json(res, db.getRuns({ limit: limit ?? 50, offset: offset ?? 0, job_id, status, hideRoutine, fields }));
}

// Jedno miejsce na pytanie „czy ta instancja jest hubem skrzynki" — odpowiedź czytają DWA
// niezależne konsumenty (panel przez /api/env i guard retencji), a rozjazd kopii dałby panel
// twierdzący co innego niż przemiatanie. `memberCount` liczymy LENIWIE: bez WEBHOOK_BASE_URL
// odpowiedź i tak brzmi „nie", a listMembers() otwierałoby i migrowało data/inbox.db co tick
// na każdej maszynie bez skrzynki.
function currentIsInboxHub() {
  return isInboxHub({
    inboxHubUrl,
    webhookBaseUrl: WEBHOOK_BASE_URL,
    memberCount: WEBHOOK_BASE_URL ? inboxDb.listMembers().length : 0,
  });
}

async function handleApi(req, res) {
  const { method, path: urlPath, segments, params } = matchRoute(req.method, req.url);

  // CSRF: KAŻDA metoda mutująca w /api/* odrzucana, gdy żądanie jest cross-origin.
  // Guard XFF (Tailscale-only) tego nie łapie — fetch z evil.com do http://localhost:7777
  // idzie BEZ X-Forwarded-For, a do 2.0 globalne ACAO:* pozwalało tej stronie odczytać odpowiedź
  // (learned pattern docs/solutions/auth-issues/2026-07-24). Skutki są realne dla całego
  // API, nie tylko dla endpointów z sekretem: POST /api/jobs = job `claude` z dowolnym
  // promptem i --dangerously-skip-permissions (RCE), PUT /api/settings/concurrency =
  // podmiana limitu maszyny, POST /api/runs/:id/kill = ubicie cudzego runu.
  // Bezpieczne dla proxy /api/vps/*: proxyToVps wysyła wyłącznie Content-Type, więc
  // żądanie dociera do VPS bez Origin i tam guard je przepuszcza.
  if (method !== 'GET' && method !== 'HEAD' && isCrossOriginRequest(req)) {
    return error(res, 'Cross-origin request rejected', 403);
  }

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

  // Proxy /api/vps/* -> VPS instance /api/*
  if (urlPath.startsWith('/api/vps/')) {
    const targetPath = '/api/' + urlPath.slice('/api/vps/'.length);
    const qs = req.url.includes('?') ? '?' + req.url.split('?')[1] : '';
    return proxyToVps(req, res, targetPath + qs);
  }

  // GET /api/skills
  if (method === 'GET' && urlPath === '/api/skills') {
    return json(res, skills.getAllSkills());
  }

  // POST /api/settings/notifications/push-to-vps — push server-side (R10): serwer czyta
  // PEŁNE wartości z własnego state/env i PUT-uje na VPS; sekrety nie przechodzą przez
  // przeglądarkę, a przycisk w modalu działa też przy pustych polach (GET zwraca maski).
  if (method === 'POST' && urlPath === '/api/settings/notifications/push-to-vps') {
    const config = resolveNotifyConfig(db.getState, process.env);
    const result = await pushNotifySettings({ vpsUrl: VPS_API_URL, settings: buildPushPayload(config) });
    if (result.ok) return json(res, result);
    // Statusy spójne z proxyToVps: brak VPS = 503; reszta padów pusha = 502 (bad gateway)
    const status = result.reason === 'vps_not_configured' ? 503
      : result.reason === 'nothing_to_push' ? 400 : 502;
    return json(res, result, status);
  }

  // GET/PUT /api/settings/notifications — konfiguracja powiadomień w state (env = fallback).
  // Endpoint objęty guardem 403 XFF jak cały dashboard; na VPS dostępny przez proxy /api/vps/*.
  if (urlPath === '/api/settings/notifications') {
    // GET — wyłącznie zamaskowany stan (configured + ostatnie 4 znaki), sekrety nigdy w pełni
    if (method === 'GET') {
      const config = resolveNotifyConfig(db.getState, process.env);
      return json(res, buildMaskedNotifySettings(config));
    }

    // PUT — whitelist trzech kluczy, tylko stringi; pusty string czyści klucz w state
    // (fallback env wraca do gry — czyszczenie nie nadpisuje env pustą wartością)
    if (method === 'PUT') {
      const body = await parseBody(req);
      const check = sanitizeNotifySettings(body);
      if (!check.ok) return error(res, check.error);
      for (const [key, value] of Object.entries(check.updates)) {
        db.setState(key, value);
      }
      const config = resolveNotifyConfig(db.getState, process.env);
      return json(res, buildMaskedNotifySettings(config));
    }
  }

  // GET/PUT /api/settings/update-channel — stable (domyślny) / beta. Prywatny jak cały
  // dashboard; PUT za guardem cross-origin. Zmiana kanału czyści cache sprawdzenia.
  if (urlPath === '/api/settings/update-channel') {
    if (method === 'PUT') {
      const body = await parseBody(req);
      if (!updateChannel.CHANNELS.includes(body.channel)) {
        return error(res, `channel: oczekiwano jednego z ${updateChannel.CHANNELS.join(', ')}`);
      }
      db.setState(updateChannel.STATE_KEY, body.channel);
      updater.setChannelResolver(resolveUpdateChannel); // czyści cache sprawdzenia
    }
    if (method === 'GET' || method === 'PUT') {
      return json(res, { ...resolveUpdateChannel(), channels: updateChannel.CHANNELS });
    }
  }

  // GET/PUT /api/settings/power — keep-awake (always / on_ac / off). Prywatny jak cały
  // dashboard; PUT za wspólnym guardem cross-origin. Panel w przeglądarce go nie używa
  // (zamrożony) — to API dla Launchera.
  if (urlPath === '/api/settings/power') {
    if (method === 'GET') return json(res, keepAwake.status());
    if (method === 'PUT') {
      const body = await parseBody(req);
      if (!KEEP_AWAKE_MODES.includes(body.keep_awake)) {
        return error(res, `keep_awake: oczekiwano jednego z ${KEEP_AWAKE_MODES.join(', ')}`);
      }
      db.setState(KEEP_AWAKE_STATE_KEY, body.keep_awake);
      keepAwake.refresh();
      return json(res, keepAwake.status());
    }
  }

  // GET/PUT /api/settings/concurrency — limit równoległych runów (state.max_concurrent).
  // PRYWATNY (za guardem XFF jak cały dashboard): wartość steruje zużyciem wspólnego okna
  // planu Claude na TEJ maszynie, więc nie ma powodu, by dało się ją zmienić z internetu.
  // CSRF: PUT przechodzi przez wspólny guard cross-origin metod mutujących (góra handleApi).
  if (urlPath === '/api/settings/concurrency') {
    // GET — wartość rozwiązywana w momencie odczytu (state > default), nie przy require
    if (method === 'GET') {
      return json(res, { max_concurrent: scheduler.readMaxConcurrent() });
    }

    // PUT — walidacja fail-fast PRZED zapisem; wartość trzymamy jako string, bo cała
    // tabela `state` jest key-value tekstowym (odczyt i tak idzie przez resolveMaxConcurrent).
    if (method === 'PUT') {
      const body = await parseBody(req);
      const check = scheduler.sanitizeMaxConcurrent(body.max_concurrent);
      if (!check.ok) return error(res, check.error);
      db.setState(scheduler.MAX_CONCURRENT_STATE_KEY, String(check.value));
      // Dzwonek do pętli drain (wzorzec z enqueueJob): pętla czeka na Promise.race
      // aktywnych runów i nie ma okresowego re-picku, więc BEZ tego podniesienie limitu
      // nie ruszyłoby niczego z kolejki aż do zakończenia któregoś runu (przy timeoucie
      // 10 min — kilkanaście minut ciszy po kliknięciu „Zapisz").
      scheduler.processQueue().catch((err) => console.error('[scheduler] processQueue:', err.message));
      return json(res, { max_concurrent: scheduler.readMaxConcurrent() });
    }
  }

  // GET /api/update — stan aktualizacji (lokalna rewizja vs czoło gałęzi na GitHubie).
  // PRYWATNY jak cały dashboard (za guardem XFF). Odpowiedź NIGDY nie udaje „aktualne":
  // brak znanej wersji i pad API GitHuba mają własne, rozłączne statusy.
  if (method === 'GET' && urlPath === '/api/update') {
    const out = await updater.handleUpdateRequest({ method: 'GET' });
    return json(res, out.body, out.status);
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
    const out = await updater.handleUpdateRequest({ method: 'POST' });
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
    const autostart = platform.getStatus();
    const todayStats = db.getTodayRunStats();
    // Statbar pomija joby rutynowe (np. inbox sync co minutę) — nie zdominują "Następne".
    const next = computeNextRun(allJobs.filter(j => !j.routine), scheduler.getNextRun);

    return json(res, {
      uptime: process.uptime(),
      // Katalog instalacji tego procesu: od momentu, gdy user wybiera katalog, na jednej
      // maszynie potrafią stać DWIE instalacje. Bez tego pola setup.mjs nie odróżnia
      // własnego re-runu od cudzej instancji na tym samym porcie i adoptuje obcy proces.
      repo_dir: __dirname,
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
    });
  }

  // GET /api/jobs
  if (method === 'GET' && urlPath === '/api/jobs') {
    const jobs = db.getAllJobs();
    // Enrich with next_run
    const enriched = jobs.map(j => ({
      ...j,
      next_run: scheduler.getNextRun(j.id),
    }));
    return json(res, enriched);
  }

  // POST /api/jobs
  if (method === 'POST' && urlPath === '/api/jobs') {
    const body = await parseBody(req);
    if (!body.name) {
      return error(res, 'name is required');
    }
    const jobType = body.job_type || 'claude';
    if (jobType === 'script') {
      if (!body.command) return error(res, 'command is required for script jobs');
    } else if (!body.skill_name && !body.arguments) {
      return error(res, 'skill_name or arguments (prompt) is required');
    }
    const job = db.createJob(body);
    scheduler.scheduleJob(job);
    // next_run jak w GET/PUT — bez tego klient musiałby dopytać drugim zapytaniem.
    return json(res, { ...job, next_run: scheduler.getNextRun(job.id) }, 201);
  }

  // Routes with :id — /api/jobs/:id
  if (segments[0] === 'api' && segments[1] === 'jobs' && segments[2]) {
    const id = parseInt(segments[2], 10);
    if (isNaN(id)) return error(res, 'Invalid job ID');

    // POST /api/jobs/:id/trigger
    if (method === 'POST' && segments[3] === 'trigger') {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      const run = scheduler.enqueueJob(id, 'manual');
      return json(res, run);
    }

    // POST /api/jobs/:id/webhook — generate/regenerate webhook token
    if (method === 'POST' && segments[3] === 'webhook') {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      const token = randomUUID();
      const updated = db.setWebhookToken(id, token);
      return json(res, updated);
    }

    // DELETE /api/jobs/:id/webhook — remove webhook token
    if (method === 'DELETE' && segments[3] === 'webhook') {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      const updated = db.clearWebhookToken(id);
      return json(res, updated);
    }

    // POST /api/jobs/:id/toggle
    if (method === 'POST' && segments[3] === 'toggle') {
      const job = db.toggleJob(id);
      if (!job) return error(res, 'Job not found', 404);
      scheduler.scheduleJob(job);
      return json(res, { ...job, next_run: scheduler.getNextRun(job.id) });
    }

    // GET /api/jobs/:id
    if (method === 'GET' && !segments[3]) {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      return json(res, { ...job, next_run: scheduler.getNextRun(job.id) });
    }

    // PUT /api/jobs/:id
    if (method === 'PUT' && !segments[3]) {
      const body = await parseBody(req);
      const job = db.updateJob(id, body);
      if (!job) return error(res, 'Job not found', 404);
      scheduler.scheduleJob(job);
      return json(res, { ...job, next_run: scheduler.getNextRun(job.id) });
    }

    // DELETE /api/jobs/:id
    if (method === 'DELETE' && !segments[3]) {
      scheduler.unscheduleJob(id);
      db.deleteJob(id);
      return json(res, { ok: true });
    }
  }

  // GET /api/runs — `fields=meta` (opt-in) zwraca wiersze bez stdout/stderr/webhook_payload.
  if (method === 'GET' && urlPath === '/api/runs') {
    return handleRunsList(res, params);
  }

  // GET /api/runs/current
  // To samo źródło co `current_run` w /api/status: `getCurrentRun()` ma `LIMIT 1` BEZ
  // `ORDER BY`, więc przy dwóch biegnących runach SQLite mógł zwrócić tu inny wiersz niż
  // status — dashboard i skill /puls pokazywały wtedy dwa różne „bieżące" zadania.
  if (method === 'GET' && urlPath === '/api/runs/current') {
    return json(res, db.getRunningRuns()[0] || null);
  }

  // POST /api/runs/current/kill — shim sprzed równoległości (dashboard, skill /puls).
  // 0 aktywnych → dzisiejsza odpowiedź { killed: false }; 1 → kill; >1 → 409 z listą
  // aktywnych runów. Świadomie ZERO zgadywania, który ubić — losowy strzał zabiłby
  // cudzy run, a klient nie miałby jak tego zauważyć. 409 = „doprecyzuj przez
  // POST /api/runs/:id/kill".
  if (method === 'POST' && urlPath === '/api/runs/current/kill') {
    const killed = executor.killCurrent();
    if (killed === null) {
      return json(res, {
        error: 'Kilka runów biegnie równolegle — wskaż konkretny run (POST /api/runs/:id/kill)',
        current_runs: db.getRunningRuns(),
      }, 409);
    }
    return json(res, { killed });
  }

  // POST /api/runs/:id/kill — kill KONKRETNEGO runu (R6). MUSI stać PO matcherze
  // /api/runs/current/kill: 'current' nie jest liczbą, więc trafiłby tu na 400.
  if (method === 'POST' && segments[0] === 'api' && segments[1] === 'runs' && segments[3] === 'kill') {
    const runId = parseInt(segments[2], 10);
    if (isNaN(runId)) return error(res, 'Invalid run ID');

    // Świeży odczyt z DB wyłącznie po to, żeby odróżnić „run nie istnieje" (404) od
    // „istnieje, ale już nie biegnie" (200 killed:false) — getRunWithPayload to jedyny
    // getter pojedynczego runu, payload jest tu produktem ubocznym i nie wychodzi na zewnątrz.
    if (!db.getRunWithPayload(runId)) return error(res, 'Run not found', 404);

    // killed:false = run nie jest aktywny (skończył się sekundę wcześniej albo stoi
    // w kolejce). To NIE jest błąd klienta — stan zmienił się między odczytem a kliknięciem,
    // więc oddajemy 200 z prawdą o wyniku zamiast udawać, że żądanie było niepoprawne.
    const killed = executor.killRun(runId);
    return json(res, { killed });
  }

  // GET /api/runs/recent?per_job=N — N ostatnich runów per job (sparkline + ostatni run).
  // MUSI być przed ogólnym matcherem segments[1]==='runs' poniżej, inaczej zostanie złapany.
  if (method === 'GET' && urlPath === '/api/runs/recent') {
    const perJob = params.get('per_job');
    return json(res, db.getRecentRunsPerJob(perJob));
  }

  // GET /api/runs/stats?job_id=&hide_routine=1 — liczniki runów per status (pill-e filtra
  // w historii). Ta sama uwaga o kolejności co przy /recent: literał musi stać przed
  // matcherem /api/runs/:id, bo 'stats' nie jest liczbą.
  if (method === 'GET' && urlPath === '/api/runs/stats') {
    const job_id = parseJobIdParam(params);
    if (job_id === null) return error(res, 'Invalid job ID');
    const hideRoutine = params.get('hide_routine') === '1';
    return json(res, db.getRunStatusCounts({ job_id, hideRoutine }));
  }

  // GET /api/runs/:id — pełny wiersz JEDNEGO runu (z logami), do lazy-loadu w historii.
  // MUSI stać PO literałach /api/runs/current i /api/runs/recent (nie są liczbami, więc
  // parseInt dałby tu NaN → 400 zamiast ich odpowiedzi) i PRZED ogólnym matcherem niżej,
  // który łapie każdy GET /api/runs/* i zwracał na to listę.
  if (method === 'GET' && segments[0] === 'api' && segments[1] === 'runs' && segments[2] && !segments[3]) {
    const runId = parseInt(segments[2], 10);
    if (isNaN(runId)) return error(res, 'Invalid run ID');
    const run = db.getRunWithPayload(runId);
    if (!run) return error(res, 'Run not found', 404);
    return json(res, run);
  }

  // /api/runs z ukośnikiem na końcu — to samo ciało co wyżej, żeby filtry działały tak samo.
  // `segments.length === 2` jest tu istotne: bez tego warunek łapie KAŻDY ogon (np.
  // /api/runs/123/extra) i odpowiada listą runów zamiast 404, czyli literówka w adresie
  // wygląda jak poprawne zapytanie. Oba prawidłowe warianty — z ukośnikiem i bez — mają
  // po odfiltrowaniu pustych segmentów dokładnie dwa.
  if (method === 'GET' && segments.length === 2 && segments[0] === 'api' && segments[1] === 'runs') {
    return handleRunsList(res, params);
  }

  // === Inbox (Team OS Hub) — administracja członkami ===
  // PRYWATNE: za guardem XFF (jak cały /api/*) → dostępne wyłącznie przez Tailscale.
  // Request z Funnela (X-Forwarded-For) nigdy tu nie dotrze — guard zwraca 403 wcześniej.
  // CSRF: te endpointy zwracają/obsługują sekrety (token, invite_code), a XFF nie chroni
  // przed żądaniem z evil.com do localhost. Odrzucamy cross-origin PRZED dotknięciem DB.
  if (segments[0] === 'api' && segments[1] === 'inbox' && segments[2] === 'members') {
    if (isCrossOriginRequest(req)) {
      return error(res, 'Cross-origin request rejected', 403);
    }
  }

  // GET /api/inbox/members — lista z tokenami MASKOWANYMI (nigdy pełny token)
  if (method === 'GET' && urlPath === '/api/inbox/members') {
    const members = inboxDb.listMembers().map((m) => ({
      id: m.id,
      name: m.name,
      token_masked: maskMemberToken(m.token),
      created_at: m.created_at,
    }));
    return json(res, members);
  }

  // POST /api/inbox/members — dodanie członka. Zwraca PEŁNY token + gotowy kod
  // zaproszenia JEDNORAZOWO (GET już go zamaskuje). Funnel-URL z WEBHOOK_BASE_URL.
  if (method === 'POST' && urlPath === '/api/inbox/members') {
    // Guard: bez skonfigurowanego Funnela kod zaproszenia byłby bezużyteczny.
    // Fail fast PRZED utworzeniem członka (nie zostawiamy osieroconego wpisu) —
    // learned pattern „potwierdzaj stan faktyczny, nie cichy sukces".
    if (!WEBHOOK_BASE_URL) {
      return error(res, 'Funnel URL not configured (set WEBHOOK_BASE_URL) — invite code cannot be built', 503);
    }
    const body = await parseBody(req);
    if (!body.name || typeof body.name !== 'string') {
      return error(res, 'name is required');
    }
    let member;
    try {
      member = inboxDb.addMember(body.name);
    } catch (e) {
      if (e instanceof inboxDb.InboxDbError) return error(res, e.message, 409);
      throw e;
    }
    return json(res, {
      id: member.id,
      name: member.name,
      token: member.token, // pełny token — jednorazowo, GET zwróci maskę
      invite_code: buildInviteCode(WEBHOOK_BASE_URL, member.token),
      created_at: member.created_at,
    }, 201);
  }

  // DELETE /api/inbox/members/:id — odwołanie członka (skasowanie tokenu)
  if (segments[0] === 'api' && segments[1] === 'inbox' && segments[2] === 'members' && segments[3]) {
    const id = parseInt(segments[3], 10);
    if (isNaN(id)) return error(res, 'Invalid member ID');
    if (method === 'DELETE') {
      const removed = inboxDb.revokeMember(id);
      if (!removed) return error(res, 'Member not found', 404);
      return json(res, { ok: true });
    }
  }

  error(res, 'Not found', 404);
}

// === Webhook handler ===

async function handleWebhook(req, res, token) {
  if (!WEBHOOK_ENABLED) {
    return error(res, 'Webhooks disabled', 403);
  }

  // GET obok POST-a: przyciski w narzędziach zewnętrznych (Airtable "Open URL",
  // Notion, arkusze) potrafią tylko otworzyć adres, czyli GET. Bez tego jedyną
  // drogą jest automacja wysyłająca POST — w Airtable płatna od planu Team.
  // UWAGA: GET wykonują też prefetchery i skanery linków, więc job odpalany
  // przez publiczny webhook musi być idempotentny.
  if (req.method !== 'POST' && req.method !== 'GET') {
    return error(res, 'Method not allowed', 405);
  }

  const job = db.getJobByWebhookToken(token);
  if (!job) {
    return error(res, 'Invalid webhook token', 404);
  }

  // GET niesie dane w query stringu (?id=recXXX), POST w ciele. Jedno i drugie
  // ląduje w tym samym miejscu, żeby skrypty miały jeden format do czytania.
  const body = req.method === 'GET' ? queryParams(req.url) : await parseBody(req);
  const payload = JSON.stringify(body);

  const run = db.createRun({
    job_id: job.id,
    trigger_type: 'webhook',
    webhook_payload: payload,
  });

  scheduler.processQueue();

  console.log(`[webhook] Job "${job.name}" triggered via webhook (run #${run.id})`);
  return json(res, { ok: true, run_id: run.id, job_name: job.name });
}

// === Ask handler (asystent głosowy) ===

// Cap na body /ask: pytanie głosowe to pojedyncze KB, 64 KB to wielokrotny zapas.
// Bez limitu nieuwierzytelniony intruz (endpoint publiczny przez Funnel, body czytane
// PRZED autoryzacją) streamowałby setki MB per połączenie → OOM całego schedulera.
const ASK_MAX_BODY_BYTES = 64 * 1024;

// Surowe body text/plain — parseBody się nie nadaje (zawsze JSON.parse i cicho {}),
// a pytanie z dyktowania to goły tekst. Zwraca string albo null (limit przekroczony /
// zerwany stream) — caller odpowiada odmową i zamyka połączenie.
function readTextBody(req, maxBytes) {
  return new Promise((resolve) => {
    let body = '';
    let receivedBytes = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    // setEncoding: string_decoder buforuje niedokończoną sekwencję UTF-8 na granicy
    // chunków — bez tego znak wielobajtowy rozcięty między chunki (granice za proxy
    // Funnel są poza kontrolą) daje U+FFFD w środku pytania („pogod��").
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      receivedBytes += Buffer.byteLength(chunk);
      if (receivedBytes > maxBytes) {
        // Stop akumulacji: pause() wstrzymuje 'data', backpressure trzyma resztę
        // w buforach socketu (pamięć ograniczona) do czasu destroy przez callera.
        req.pause();
        finish(null);
        return;
      }
      body += chunk;
    });
    req.on('end', () => finish(body));
    // Abort klienta w połowie body: bez listenera 'error' = uncaughtException,
    // a 'end' nigdy nie nadejdzie — promise MUSI się rozstrzygnąć.
    req.on('error', () => finish(null));
  });
}

// Odpowiedzi „dla człowieka" ZAWSZE 200 text/plain — Shortcuts gubi body przy
// kodach błędów (R2). Kody 403/405 wyłącznie dla intruzów; helpery json/error
// zostają nietknięte dla API.
function plainText(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

const TEXT_EMPTY_QUESTION = 'Nic nie usłyszałem — powtórz pytanie';

async function handleAsk(req, res, token) {
  // Opt-in: bez jawnego ASK_ENABLED=1 endpoint nie istnieje dla świata
  if (!ASK_ENABLED) {
    return error(res, 'Forbidden', 403);
  }
  if (req.method !== 'POST') {
    return error(res, 'Method not allowed', 405);
  }
  // Body czytamy PRZED bramkami (stream i tak trzeba skonsumować), ale odpowiedź
  // na puste body dopiero PO autoryzacji — intruz bez sekretu dostaje zawsze 403.
  const rawBody = await readTextBody(req, ASK_MAX_BODY_BYTES);
  if (rawBody === null) {
    // Limit przekroczony albo zerwany stream — odmowa PRZED bramkami (żadna
    // rezerwacja admitRequest jeszcze nie istnieje). Destroy dopiero po flushu
    // odpowiedzi ('finish'), inaczej Node dumpowałby resztę streama w nieskończoność.
    res.once('finish', () => req.destroy());
    return error(res, 'Payload too large', 413);
  }
  const question = rawBody.trim();
  const decision = ask.admitRequest({ token, secret: req.headers['x-secret'] });
  if (!decision.allowed) {
    // 403 bez szczegółów — nie zdradzamy, czy padł token czy sekret;
    // odmowy „dla człowieka" (rate limit / zajętość) to 200 z tekstem ⏳.
    if (decision.status === 403) return error(res, 'Forbidden', 403);
    return plainText(res, decision.text);
  }
  if (!question) {
    // Przyjęty, ale nie ma o co pytać — oddaj OBIE rezerwacje z admitRequest.
    ask.releaseSyncLock();
    ask.releaseBackgroundSlot();
    return plainText(res, TEXT_EMPTY_QUESTION);
  }
  const result = await ask.executeAsk(question);
  return plainText(res, result.text);
}

// === Inbox handler (Team OS Hub — publiczne, tokenowe endpointy) ===

// Cienka skorupa I/O nad handleInboxRequest (czysta funkcja w lib/inbox-api.js).
// Cap body PODCZAS streamowania (413 zanim intruz wypompuje setki MB → OOM; body idzie
// do parse'a PRZED autoryzacją) — MAX_BODY_SIZE współdzielone z handlerem (defense-in-depth).
async function handleInbox(req, res, match) {
  // Rozgałęzienie PRZED readTextBody: ten helper robi req.setEncoding('utf8'), więc chunki
  // stają się stringami i każdy bajt spoza UTF-8 zamieniłby się w U+FFFD — plik dojechałby
  // uszkodzony, a hash i tak by się nie zgodził. Ścieżka binarna nie może go dotknąć.
  if (isBinaryAction(match.action)) {
    return await handleInboxBlob(req, res, match);
  }
  const { token, action } = match;
  const rawBody = await readTextBody(req, INBOX_MAX_BODY_BYTES);
  if (rawBody === null) {
    // Limit przekroczony / zerwany stream — goły 413. Destroy po flushu odpowiedzi
    // (wzorzec /ask): inaczej Node dumpowałby resztę streama w nieskończoność.
    res.once('finish', () => req.destroy());
    res.writeHead(413);
    return res.end();
  }
  const result = handleInboxRequest({ token, action, method: req.method, rawBody });
  // Odpowiedzi z treścią (200/400/429) mają pole `json`; kody intruzów (403/404/405/413)
  // zwracamy jako goły status bez treści (kontrakt inbox-api — nie zdradzamy szczegółów).
  if (result.json) {
    return json(res, result.json, result.status);
  }
  res.writeHead(result.status);
  res.end();
}

// --- Ścieżka binarna: bajty załączników (/inbox/v1/:token/blob/:sha256) ---

// Odmowa na ścieżce binarnej. Destroy dopiero po flushu odpowiedzi (wzorzec 413 z /ask):
// klient PUT-a może wciąż pompować megabajty, a bez destroy Node dumpowałby resztę
// strumienia w nieskończoność. Kody intruzów (403/404/405) idą bez treści.
// Odpowiedź wysłana, gdy klient jest w ŚRODKU pompowania megabajtów, a gniazdo zaraz potem
// ubite, dociera do niego jako RST — a RST kasuje w jego buforze naszą odpowiedź, więc fetch
// widzi „fetch failed" zamiast 413 i nadawca nie dowiaduje się, dlaczego plik nie przeszedł.
// Wynik zależy od obciążenia maszyny, czyli ten sam przypadek raz przechodzi, raz nie. Dla
// klienta UPRAWNIONEGO (token trafiony) wypijamy więc resztę ciała w próżnię i odpowiadamy
// dopiero potem. Bajtów nigdzie nie zapisujemy, a drenaż ma twardy cap: kto po odmowie pompuje
// dalej niż dwukrotność limitu, nie jest już uczciwym nadawcą i dostaje ubite gniazdo.
const BLOB_DRAIN_CAP_FACTOR = 2;

// Bezczynność, po której przestajemy czekać na resztę ciała. Watchdog mierzy PRZERWĘ między
// chunkami, nie łączny czas: uczciwy nadawca pompuje bez ustanku (25 MB przez wolne łącze to
// minuty i ma prawo je dostać), a klient, który zadeklarował 26 MB i zamilkł po 16 bajtach,
// nie zablokuje odmowy na zawsze.
//
// 10 s, nie 1 s: jedna retransmisja uplinku w środku 26 MB uploadu mieści się poniżej sekundy
// bez żadnej patologii, a uznanie takiego nadawcy za milczącego kończyło się `req.destroy()`
// przy niedoczytanych danych — czyli RST kasującym w buforze klienta naszą odpowiedź 413.
// Nadawca widział wtedy „fetch failed" i nie dowiadywał się, dlaczego plik nie przeszedł,
// a wynik zależał od obciążenia łącza (raz przechodzi, raz nie). Rząd wielkości jest spójny
// z limitem czasu klienta (REQUEST_TIMEOUT_MS w inbox-client).
const BLOB_DRAIN_IDLE_MS = 10_000;

// Callback dostaje `true`, gdy drenaż trzeba było przerwać (cap albo cisza klienta), `false`
// gdy klient sam dokończył lub zerwał transfer. Woła się dokładnie raz — 'end', 'error',
// 'close', cap i watchdog potrafią przyjść w dowolnej kombinacji.
function drainRequestBody(req, capBytes, onSettled) {
  let seen = 0;
  let settled = false;
  let idleTimer = null;
  const settle = (aborted) => {
    if (settled) return;
    settled = true;
    if (idleTimer) clearTimeout(idleTimer);
    onSettled(aborted);
  };
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      // pause(): dalsze bajty zostają w buforach socketu, aż zamkniemy gniazdo.
      req.pause();
      settle(true);
    }, BLOB_DRAIN_IDLE_MS);
    idleTimer.unref();
  };
  // Strumień bywa już domknięty, zanim tu trafimy: `for await` w writeBlobFromStream niszczy
  // `req` przy przerwaniu pętli (limit, rozjazd hasha). Wtedy 'end' NIE przyjdzie już nigdy,
  // a drenaż czekałby na nie w nieskończoność — razem z odpowiedzią, której klient nie dostanie.
  if (req.readableEnded || req.destroyed || !req.readable) return settle(false);
  req.once('close', () => settle(false));
  req.on('data', (chunk) => {
    seen += chunk.length;
    if (seen > capBytes) {
      req.pause();
      settle(true);
      return;
    }
    armIdleTimer();
  });
  req.once('end', () => settle(false));
  req.once('error', () => settle(true));
  armIdleTimer();
  req.resume();
}

// Connection: close + destroy po flushu. Bez nagłówka klient z pulą połączeń (undici/fetch)
// uznaje socket za żywy, wysyła nim NASTĘPNE żądanie i dostaje twarde „fetch failed" —
// odmowa jednego transferu psułaby wtedy kolejną, poprawną operację.
function closeSocketAfterResponse(req, res) {
  res.setHeader('Connection', 'close');
  res.once('finish', () => req.destroy());
}

function drainThenRespond(req, res, maxBytes, send) {
  drainRequestBody(req, maxBytes * BLOB_DRAIN_CAP_FACTOR, (overflowed) => {
    if (overflowed) closeSocketAfterResponse(req, res);
    send();
  });
}

// `drain` włączamy WYŁĄCZNIE dla odmów kierowanych do uprawnionego klienta. Intruz (403/404)
// zostaje przy natychmiastowym zamknięciu: nie mamy powodu przyjmować od niego bajtów.
function rejectBlob(req, res, decision, { drain = false, maxBytes = 0 } = {}) {
  const respond = () => {
    if (decision.json) {
      return json(res, decision.json, decision.status);
    }
    res.writeHead(decision.status);
    return res.end();
  };
  if (!drain) {
    closeSocketAfterResponse(req, res);
    return respond();
  }
  return drainThenRespond(req, res, maxBytes, respond);
}

// PUT: bajty ze strumienia żądania wprost do magazynu. Limit i sha256 liczy
// writeBlobFromStream — hash z URL to deklaracja nadawcy, nie dowód. Odpowiedź niesie
// `deduped`, bo powtórzony upload tej samej treści jest sukcesem bez zapisu (R4), co czyni
// PUT bezpiecznym do retry po timeoucie.
async function streamBodyToFile(req, res, decision) {
  // Zadeklarowany rozmiar odrzucamy PRZED transferem — bez tego hub przyjmuje i zapisuje
  // 25 MB tylko po to, żeby je skasować. Deklaracja nie jest dowodem (limit i tak pilnuje
  // strumień), ale gdy klient sam się przyznaje, nie ma po co pompować bajtów.
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > decision.maxBytes) {
    return rejectBlob(
      req,
      res,
      { status: 413, json: { v: INBOX_API_VERSION, error: 'too_large' } },
      { drain: true, maxBytes: decision.maxBytes }
    );
  }
  // Skrót dedupu wolno dać wyłącznie temu, kto tę treść już raz zweryfikowanie wgrał
  // (retry, ten sam plik do wielu adresatów). Dla kogoś obcego pominięcie transferu
  // zamieniałoby znajomość hasha w dowód posiadania pliku — i dawało dostęp do cudzych bajtów.
  const alreadyUploaded = inboxDb.isBlobUploader(decision.sha256, decision.member.name);
  try {
    const result = await inboxBlobs.writeBlobFromStream(req, decision.sha256, decision.maxBytes, {
      skipIfPresent: alreadyUploaded,
    });
    // Ślad wgrania zapisujemy po ZWERYFIKOWANYM transferze (hash policzył hub).
    if (!alreadyUploaded) inboxDb.recordBlobUpload(decision.sha256, decision.member.name);
    const payload = {
      v: INBOX_API_VERSION,
      sha256: result.sha256,
      size: result.size,
      deduped: result.deduped,
    };
    if (result.deduped && alreadyUploaded) {
      // Ciała nie przeczytaliśmy — klient wciąż pompuje megabajty, a odpowiedź wysłana teraz
      // i domknięta destroyem zginęłaby w RST (patrz drainRequestBody). Wypijamy więc resztę
      // w próżnię, z tym samym twardym capem, i odpowiadamy dopiero potem.
      return drainThenRespond(req, res, decision.maxBytes, () => json(res, payload));
    }
    return json(res, payload);
  } catch (err) {
    if (err instanceof inboxBlobs.InboxBlobError) {
      // Błąd DLA UPRAWNIONEGO klienta (token już trafiony), więc niesie kod przyczyny:
      // bez niego klient nie wie, czy ponawiać (zerwany transfer), czy przeliczyć plik
      // (rozjazd hasha), czy odpuścić (za duży). Magazyn sprzątnął już plik tymczasowy.
      return rejectBlob(
        req,
        res,
        { status: blobErrorStatus(err.code), json: { v: INBOX_API_VERSION, error: err.code } },
        { drain: true, maxBytes: decision.maxBytes }
      );
    }
    throw err;
  }
}

// GET: bajty z magazynu do odpowiedzi. Content-Length bierzemy z RZECZYWISTEGO rozmiaru
// pliku, nie z `size_bytes` w metadanych — deklaracja nadawcy i zawartość dysku to dwie
// różne rzeczy, a rozjazd zawiesiłby klienta czekającego na brakujące bajty.
// Wąska allowlista typów, które wolno oddać KLIENTOWI pod ich własnym mime. Wszystko poza nią
// (w tym text/html i image/svg+xml — oba wykonują skrypt po otwarciu w przeglądarce) schodzi
// do application/octet-stream. Lista jest allowlistą, nie blocklistą, bo mime pochodzi od
// nadawcy: nowy niebezpieczny typ ma domyślnie NIE przechodzić.
const SAFE_DOWNLOAD_MIME = new Set([
  'application/octet-stream',
  'application/pdf',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
]);

function safeDownloadMime(mime) {
  return SAFE_DOWNLOAD_MIME.has(mime) ? mime : 'application/octet-stream';
}

// Content-Disposition: attachment ZAWSZE, bez nazwy pliku: nazwa pochodzi od nadawcy
// (klient i tak zna ją z metadanych wiadomości), ale samo "attachment" pilnuje, żeby
// przeglądarka niczego tu nie renderowała.
function streamFileToResponse(res, decision) {
  // Nagłówki liczymy PRZED otwarciem strumienia. Odwrotna kolejność zostawiała otwarty
  // deskryptor za każdym razem, gdy statSync/writeHead rzuciło (np. ENOENT po skasowaniu
  // blobu w międzyczasie) — powtarzany GET wyczerpywał deskryptory huba (EMFILE).
  let size;
  try {
    size = fs.statSync(inboxBlobs.blobPath(decision.sha256)).size;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // Metadane są, bajtów nie ma (wygasły / skasowane) — 404 bez treści, jak brak dostępu.
    res.writeHead(404);
    return res.end();
  }

  let stream;
  try {
    stream = inboxBlobs.openBlobRead(decision.sha256);
  } catch (err) {
    if (err instanceof inboxBlobs.InboxBlobError && err.code === 'blob_not_found') {
      res.writeHead(404);
      return res.end();
    }
    throw err;
  }
  res.writeHead(200, {
    'Content-Type': safeDownloadMime(decision.attachment.mime),
    'Content-Length': size,
    // Endpoint jest PUBLICZNY (przez Funnel), a mime pochodzi
    // od nadawcy — bez nosniff przeglądarka zgadywałaby typ z treści i wykonała podstawiony
    // HTML/skrypt na ORIGINIE HUBA, gdzie token ofiary siedzi w tym samym URL-u.
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'attachment',
  });
  // Zerwanie w połowie po obu stronach: bez tych dwóch listenerów zostaje albo otwarty
  // deskryptor (klient rozłączony), albo uncaughtException (błąd odczytu w trakcie pipe).
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function handleInboxBlob(req, res, { token, param }) {
  const decision = authorizeBlobRequest({ token, method: req.method, sha256: param });
  if (decision.status !== 200) {
    return rejectBlob(req, res, decision);
  }
  if (decision.op === 'upload') {
    return await streamBodyToFile(req, res, decision);
  }
  return streamFileToResponse(res, decision);
}

// === Server ===

const server = http.createServer(async (req, res) => {
  // Bez nagłówków CORS (krok 1, funkcja #5): globalne `Access-Control-Allow-Origin: *`
  // pozwalało każdej stronie otwartej w przeglądarce ODCZYTAĆ odpowiedzi API z localhost
  // (lista rutyn, wyniki przebiegów, ustawienia). Dashboard jest same-origin, Launcher
  // woła API przez requestUrl Obsidiana (bez CORS), skrypty i webhooki nie są przeglądarką.
  // Guard cross-origin dla metod mutujących zostaje: zwykły POST z formularza dochodzi
  // bez preflightu także bez CORS.
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    // Webhook endpoint: /webhook/:token — public, accessible from internet
    const webhookToken = matchWebhookToken(req.url);
    if (webhookToken) {
      return await handleWebhook(req, res, webhookToken);
    }

    // Ask endpoint: /ask/:token — publiczny (dostępny przez Funnel) jak webhook.
    // KONTRAKT KOLEJNOŚCI matcherów: webhook → ask → inbox → guard XFF → api/static.
    // Publiczne endpointy (webhook/ask/inbox) MUSZĄ stać PRZED guardem X-Forwarded-For
    // (ruch z Funnela ma nagłówek XFF — inaczej 403 i endpoint jest martwy), a guard MUSI
    // zostać przed api/static (inaczej dashboard — w tym prywatne /api/inbox/members — robi
    // się publiczny). Odwrócenie kolejności = albo martwy publiczny endpoint, albo wyciek.
    const askToken = matchAskToken(req.url);
    if (askToken) {
      return await handleAsk(req, res, askToken);
    }

    // Inbox endpoint: /inbox/v1/:token/:action — publiczny (Funnel) jak webhook/ask.
    // Tożsamość członka wyprowadzana z tokenu; matcher przed guardem XFF (kontrakt wyżej).
    const inboxMatch = matchInboxToken(req.url);
    if (inboxMatch) {
      return await handleInbox(req, res, inboxMatch);
    }
    // URL pod /inbox/, którego matcher nie uznał (nieznana wersja, nadmiarowy segment) to
    // błąd konstrukcji adresu — 404 bez treści. Bez tego żądanie spadało do SPA fallbacku
    // i wracało 200 z index.html, więc pomyłka klienta wyglądała na sukces.
    if (req.url.startsWith('/inbox/')) {
      res.writeHead(404);
      return res.end();
    }

    // Block non-webhook requests from external sources (Tailscale Funnel)
    // Funnel proxies via 127.0.0.1 but sets X-Forwarded-For header
    // If X-Forwarded-For is present, request came through Funnel = external = block dashboard
    const forwardedFor = req.headers['x-forwarded-for'];
    if (forwardedFor) {
      return error(res, 'Dashboard only accessible via Tailscale', 403);
    }

    if (req.url.startsWith('/api/')) {
      await handleApi(req, res);
    } else {
      serveStatic(res, req.url, req.headers);
    }
  } catch (err) {
    console.error('[server] Error:', err);
    error(res, 'Internal server error', 500);
  }
});

// === Start ===

// Init DB (migrate() wykonuje się wewnątrz getDb())
const conn = db.getDb();

// Smoke-test typów: fail-fast gdy node:sqlite zwraca agregaty jako nie-number (R4)
db.assertDbReturnsNumbers(conn);

// Reaper: osierocone runy 'running' z przerwanego procesu → 'killed' (gasi wiszący kill-bar)
const reapedRuns = db.reapOrphanedRuns();
if (reapedRuns.length > 0) console.log(`[reaper] Oznaczono ${reapedRuns.length} przerwany(ch) run(ów) jako zatrzymane`);

// Runy teczki ask wśród zebranych → ❌ „przerwane przez restart" na komunikator (R7 „nigdy
// cisza"); zwykłe joby dalej tylko log powyżej. Wysyłka fire-and-forget wewnątrz modułu ask
// (pad kanału nie blokuje startu), kontrakt notifyRunOutcome/„killed milczy" nietknięty.
ask.notifyInterruptedAskRuns(reapedRuns);

// Seed joba inbox sync (S-2: brak joba = cicha śmierć Skrzynki) — tylko gdy inbox
// skonfigurowany; fire-and-forget, nie blokuje startu.
// Który job powstaje, rozstrzyga rola maszyny (state.inbox_role) — log ma mówić prawdę o tym,
// co faktycznie zaseedowano, a nie zawsze o syncu.
const SEEDED_JOB_NAMES = {
  'seeded:sync': inboxSeed.JOB_NAME,
  'seeded:auto-reply': inboxSeed.ASSISTANT_JOB_NAME,
};
// onJobCreated: seed jest ASYNC, a `scheduler.start()` niżej leci synchronicznie — czyta
// więc listę jobów, w której świeżo zaseedowanego joba jeszcze nie ma. Bez przeplanowania
// job stoi z `next_run: null` i zero runów aż do następnego restartu daemona (potwierdzone
// na VPS-ie 27.07: 1,5 h działania, zero uruchomień auto-reply). Hak jest bezpieczny przy
// starcie: gdy odpala się przed `scheduler.start()`, ten i tak zaplanuje wszystko od nowa.
inboxSeed.seedInboxSyncJob({ onJobCreated: () => scheduler.rescheduleAll() }).then((result) => {
  const jobName = SEEDED_JOB_NAMES[result];
  if (jobName) console.log(`[seed] Utworzono job "${jobName}" (inbox skonfigurowany, joba brakowało)`);
});

// Starter-taski przy KAŻDYM boocie (decyzja 07.08: „aktualizacje i instalacje pilnują
// podstawowych tasków") — aktualizacja pullem/przyciskiem nie odpala setup.mjs, więc nowe
// szablony docierały tylko do świeżych instalacji. Sentinel per task = skasowany przez
// usera nie wraca; rola `agent` (VPS) pomijana w środku. Seed nie może ubić startu daemona.
try {
  const { seedStarterJobsAtBoot } = require('./lib/starter-jobs');
  const starter = seedStarterJobsAtBoot({ onJobCreated: () => scheduler.rescheduleAll() });
  if (starter.added.length > 0) {
    console.log(`[seed] Dodano starter-taski: ${starter.added.join(', ')}`);
  }
} catch (err) {
  console.error(`[seed] Seed starter-tasków przy boocie padł: ${err.message}`);
}

// Adres huba skrzynki czytany RAZ przy starcie — rozstrzyga `is_inbox_hub` w /api/env.
// Nie przez `loadEnv()`, bo ten mutuje `process.env`, a script-joby dziedziczą env daemona
// (ta sama pułapka, przed którą broni się snapshot w inbox-seed). Fire-and-forget: gdy pliku
// nie ma albo jest nieczytelny, zostaje pusty string, czyli „nie hub" (fail-closed).
let inboxHubUrl = '';
import('./scripts/inbox/env-loader.mjs')
  .then(async ({ resolveInboxSecretFile }) => {
    const raw = await fs.promises.readFile(resolveInboxSecretFile(), 'utf8');
    const match = raw.match(/^INBOX_HUB_URL=(.*)$/m);
    if (match) inboxHubUrl = match[1].trim().replace(/^["']|["']$/g, '');
  })
  .catch(() => { /* brak pliku sekretu = maszyna bez skrzynki = nie hub */ });

// Start scheduler
scheduler.start();

// #17: jedna ponowna próba rutyn przerwanych restartem (po starcie schedulera — enqueue
// budzi jego kolejkę). Decyzja i wyjątki opisane w lib/resume-interrupted.js.
for (const jobId of resumeInterrupted.selectResumableJobIds(reapedRuns, db.getJob)) {
  console.log(`[reaper] Ponawiam przerwaną rutynę #${jobId} (jedna próba, z dopiskiem w prompcie)`);
  scheduler.enqueueJob(jobId, resumeInterrupted.RESUME_TRIGGER);
}

// Retencja bajtów załączników skrzynki (R11) — przemiatanie IN-PROCESS na hubie, świadomie
// nie jako script-job: drugi proces otwierałby drugie połączenie do `inbox.db` w trakcie
// transferów. Guard jest FUNKCJĄ liczoną przy każdym przemiataniu, nie wartością z linii
// startu: `inboxHubUrl` wypełnia asynchroniczny import wyżej, a lista członków zmienia się
// w locie — policzony raz odpowiadałby na stan sprzed odczytu pliku sekretu.
inboxRetention.startInboxRetention({ isHub: currentIsInboxHub });

server.listen(PORT, () => {
  // Wersja, która przepracowała 5 minut, jest potwierdzona — od teraz to ona jest celem
  // ewentualnego powrotu (zagrożenie #9).
  if (SUPERVISED) {
    const rollback = require('./lib/rollback');
    setTimeout(() => rollback.confirm(path.join(require('./lib/config').DATA_DIR, 'rollback.json')), rollback.CONFIRM_AFTER_MS).unref();
  }
  console.log(`\n🫀  Puls running at http://localhost:${PORT}`);
  console.log(`   Press Ctrl+C to stop\n`);
});

// Blokada uśpienia według ustawienia (lib/keep-awake.js); Linux/VPS = no-op.
keepAwake.start();

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n[shutdown] Stopping...');
  keepAwake.stop();
  scheduler.stop();
  inboxRetention.stopInboxRetention();
  db.close();
  server.close(() => process.exit(0));
});

process.on('SIGTERM', () => {
  keepAwake.stop();
  scheduler.stop();
  inboxRetention.stopInboxRetention();
  db.close();
  server.close(() => process.exit(0));
});
