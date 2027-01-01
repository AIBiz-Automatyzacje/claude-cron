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
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PORT, PUBLIC_DIR, WEBHOOK_ENABLED, WEBHOOK_BASE_URL, ASK_ENABLED } = require('./lib/config');
const ask = require('./lib/ask');
const db = require('./lib/db');
const scheduler = require('./lib/scheduler');
const executor = require('./lib/executor');
const { createKeepAwake, normalizeMode: normalizeKeepAwakeMode, STATE_KEY: KEEP_AWAKE_STATE_KEY } = require('./lib/keep-awake');
const inboxSeed = require('./lib/inbox-seed');
const inboxDb = require('./lib/inbox-db');
const { isInboxHub } = require('./lib/inbox-hub');
const inboxRetention = require('./lib/inbox-retention');
const updater = require('./lib/updater');
const updateChannel = require('./lib/update-channel');
const resumeInterrupted = require('./lib/resume-interrupted');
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
const instanceFile = require('./lib/instance-file');
const apiToken = require('./lib/api-token');
// Token API czytany (albo tworzony) raz przy starcie. Pad zapisu nie ubija serwera:
// bez tokenu tryb `remote` odrzuca każdy ruch spoza maszyny (fail-closed), lokalny działa.
let API_TOKEN = null;
try {
  API_TOKEN = apiToken.ensureToken(apiToken.tokenFilePath(require('./lib/config').DB_PATH));
} catch (err) {
  console.error(`[api-token] Nie odczytałem ani nie utworzyłem tokenu API: ${err.message}`);
}
const INSTANCE_FILE = instanceFile.instanceFilePath(require('./lib/config').DB_PATH);
const { createHostGuard } = require('./lib/host-guard');
const { LISTEN_HOST_STATE_KEY, listen, resolveListenHosts } = require('./lib/listen');
const { NOT_HANDLED, json, error, parseBody, BodyTooLargeError, matchRoute, isCrossOriginRequest } = require('./routes/http');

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

// === Router API ===
// Trasy żyją w routes/ (po jednym pliku na obszar). Tu zostaje kompozycja i guard
// cross-origin: stoi PRZED wszystkimi modułami, więc nowy plik w routes/ dostaje go
// automatycznie. Kontrakt kolejności guardów pilnuje server.guards.contract.test.js.
const API_ROUTES = [
  require('./routes/system'),
  require('./routes/vps-proxy'),
  require('./routes/settings'),
  require('./routes/jobs'),
  require('./routes/runs'),
  require('./routes/insights'),
  require('./routes/inbox-members'),
  require('./routes/inbox-actions'),
];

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
  const route = matchRoute(req.method, req.url);
  const { method } = route;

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

  const ctx = { keepAwake, resolveUpdateChannel, currentIsInboxHub, apiToken: () => API_TOKEN };
  for (const routes of API_ROUTES) {
    if ((await routes.handle(req, res, route, ctx)) !== NOT_HANDLED) return;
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
  if (!job.enabled) {
    return error(res, 'Job is disabled', 409);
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

  scheduler.processQueue().catch((err) => console.error('[webhook] processQueue:', err.message));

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

const hostGuard = createHostGuard();

const server = http.createServer(async (req, res) => {
  // Panel nie ma hasła, więc cudza strona osadzająca go w ramce mogłaby wyłudzić kliknięcie.
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");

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
    // KONTRAKT KOLEJNOŚCI matcherów: webhook → ask → inbox → guard XFF → guard tokenu → api/static.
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

    // Guard tokenu API (zagrożenie #15): PO guardzie XFF, PRZED api/static. Ruch z tej
    // maszyny przechodzi; z sieci — tylko z tokenem, gdy tryb `remote` (lib/api-token.js).
    const auth = apiToken.decide({
      mode: db.getState(apiToken.STATE_KEY),
      token: API_TOKEN === null ? crypto.randomBytes(32).toString('hex') : API_TOKEN,
      remoteAddress: req.socket.remoteAddress,
      headers: req.headers,
      url: req.url,
    });
    if (auth.action === 'login') {
      res.writeHead(302, { 'Set-Cookie': apiToken.loginCookie(API_TOKEN), Location: auth.location });
      return res.end();
    }
    if (auth.action === 'deny') {
      return error(res, 'API token required', 401);
    }

    // DNS rebinding (opis w lib/host-guard.js): Origin i Host obcej strony są wtedy zgodne,
    // więc guard cross-origin jej nie zatrzyma.
    if (!await hostGuard.allows(req.headers.host)) {
      return error(res, 'Unknown Host header (add your own name or domain to CLAUDE_CRON_ALLOWED_HOSTS)', 403);
    }

    if (req.url.startsWith('/api/')) {
      await handleApi(req, res);
    } else {
      serveStatic(res, req.url, req.headers);
    }
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      closeSocketAfterResponse(req, res);
      return error(res, err.message, err.status);
    }
    if (req.destroyed && !req.complete) return; // klient zerwał żądanie w połowie ciała
    console.error('[server] Error:', err);
    if (res.headersSent) return res.destroy();
    error(res, 'Internal server error', 500);
  }
});

// === Start ===

// Init DB (migrate() wykonuje się wewnątrz getDb())
const conn = db.getDb();

// Smoke-test typów: fail-fast gdy node:sqlite zwraca agregaty jako nie-number (R4)
db.assertDbReturnsNumbers(conn);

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

// Wszystko, co rusza rutyny, startuje DOPIERO po zajęciu portu. Drugi proces na tym samym
// porcie (ręczny `npm start` obok autostartu, setup w trakcie działania) odpalał wcześniej
// reaper na żywych przebiegach pierwszego, ponawiał je i dopiero potem padał na EADDRINUSE.
// Callback `listen` jest synchroniczny, więc żadne żądanie nie wyprzedzi tej funkcji.
function boot() {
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

  // #17: jedna ponowna próba rutyn przerwanych restartem. Do kolejki PRZED startem
  // schedulera: wykrywanie zaległych cykli widzi wtedy czekające dokończenie i nie dokłada
  // drugiego przebiegu tej samej rutyny. Decyzja i wyjątki: lib/resume-interrupted.js.
  for (const jobId of resumeInterrupted.selectResumableJobIds(reapedRuns, db.getJob)) {
    console.log(`[reaper] Ponawiam przerwaną rutynę #${jobId} (jedna próba, z dopiskiem w prompcie)`);
    db.createRun({ job_id: jobId, trigger_type: resumeInterrupted.RESUME_TRIGGER });
  }

  scheduler.start();

  // #11: aktualizacja w przerwie między przebiegami (macOS/Windows; serwer ma nocny cron).
  require('./lib/idle-update').startIdleUpdates({ updater, executor });

  // Retencja bajtów załączników skrzynki (R11) — przemiatanie IN-PROCESS na hubie, świadomie
  // nie jako script-job: drugi proces otwierałby drugie połączenie do `inbox.db` w trakcie
  // transferów. Guard jest FUNKCJĄ liczoną przy każdym przemiataniu, nie wartością z linii
  // startu: `inboxHubUrl` wypełnia asynchroniczny import wyżej, a lista członków zmienia się
  // w locie — policzony raz odpowiadałby na stan sprzed odczytu pliku sekretu.
  inboxRetention.startInboxRetention({ isHub: currentIsInboxHub });

  // Blokada uśpienia według ustawienia (lib/keep-awake.js); Linux/VPS = no-op.
  keepAwake.start();
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[server] Port ${PORT} jest zajęty — Puls już tu działa albo używa go inny program. Ten proces kończy pracę.`);
  } else {
    console.error(`[server] Nie mogę nasłuchiwać na porcie ${PORT}: ${err.message}`);
  }
  process.exit(1);
});

listen(server, { port: PORT, hosts: resolveListenHosts({ saved: db.getState(LISTEN_HOST_STATE_KEY) }), onListening: () => {
  boot();
  // Wersja, która przepracowała 5 minut, jest potwierdzona — od teraz to ona jest celem
  // ewentualnego powrotu (zagrożenie #9).
  if (SUPERVISED) {
    const rollback = require('./lib/rollback');
    setTimeout(() => rollback.confirm(path.join(require('./lib/config').DATA_DIR, 'rollback.json')), rollback.CONFIRM_AFTER_MS).unref();
  }
  // Plik instancji dla Launchera (port po `--port auto`, zagrożenie #5). Pad zapisu nie
  // może ubić serwera — Launcher spróbuje wtedy domyślnego portu.
  try {
    instanceFile.writeInstanceFile(INSTANCE_FILE, instanceFile.buildInstanceInfo({
      port: PORT, pid: process.pid, repoDir: __dirname, apiVersion: require('./lib/capabilities').API_VERSION,
    }));
  } catch (err) {
    console.warn(`[instance] Nie zapisano ${INSTANCE_FILE}: ${err.message}`);
  }
  console.log(`\n🫀  Puls running at http://localhost:${PORT}`);
  console.log(`   Press Ctrl+C to stop\n`);
} });

// Zamykanie: przerwane przebiegi zostają w bazie jako 'running', a następny start decyduje,
// które ponowić (#17). Proces nie czeka na połączenia keep-alive panelu — launchd i systemd
// dobiłyby go po swoim limicie, a w tym czasie nic by nie działało.
const SHUTDOWN_GRACE_MS = 2000;
let isShuttingDown = false;

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[shutdown] ${signal}: zatrzymuję Pulsa`);
  instanceFile.removeInstanceFile(INSTANCE_FILE, process.pid);
  keepAwake.stop();
  scheduler.stop();
  inboxRetention.stopInboxRetention();
  const interrupted = executor.shutdown();
  if (interrupted) console.log(`[shutdown] Przerwane przebiegi: ${interrupted} (po starcie ruszą według ustawień rutyn)`);
  db.close();
  const exit = () => {
    // Agent, który zignorował SIGTERM, pracowałby dalej równolegle z ponowieniem.
    executor.signalAll('SIGKILL');
    process.exit(0);
  };
  const waitUntil = Date.now() + SHUTDOWN_GRACE_MS;
  server.close();
  server.closeAllConnections();
  const poll = () => (!executor.hasLiveProcesses() || Date.now() >= waitUntil ? exit() : setTimeout(poll, 50));
  poll();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
