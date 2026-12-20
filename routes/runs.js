// Przebiegi (runs): lista z filtrami, szczegóły, statystyki, przerywanie.

const db = require('../lib/db');
const { RUN_STATUSES } = db;
const executor = require('../lib/executor');
const { NOT_HANDLED, json, error, parseBody } = require('./http');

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

async function handle(req, res, { method, path: urlPath, segments, params }, ctx) {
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

  return NOT_HANDLED;
}

module.exports = { handle };
