// Wspólne narzędzia routera HTTP: odpowiedzi JSON, czytanie ciała, dopasowanie ścieżki
// i guard cross-origin. Każdy moduł w routes/ zwraca NOT_HANDLED, gdy żądanie nie jest
// jego — wtedy server.js pyta następny moduł, a na końcu odpowiada 404.

const NOT_HANDLED = Symbol('NOT_HANDLED');

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function error(res, msg, status = 400) {
  json(res, { error: msg }, status);
}

// Limit ciała JSON. Webhook jest publiczny (Tailscale Funnel), a ciało trzymamy w pamięci
// i zapisujemy w bazie — bez limitu jedno żądanie mogło wywrócić cały scheduler.
const MAX_JSON_BODY_BYTES = 1024 * 1024;

class BodyTooLargeError extends Error {
  constructor() {
    super('Payload too large');
    this.status = 413;
  }
}

async function parseBody(req, { maxBytes = MAX_JSON_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        // Reszta zostaje w buforach gniazda; zamyka je odpowiedź 413 w server.js.
        req.pause();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    // Dekodowanie całości naraz: sklejanie chunków jako tekstu psuło polskie znaki na granicy.
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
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

function matchRoute(method, url) {
  const [pathPart, queryString] = url.split('?');
  const params = new URLSearchParams(queryString || '');
  const segments = pathPart.split('/').filter(Boolean);

  // Parse path params
  // /api/jobs/:id -> segments = ['api', 'jobs', '123']
  return { method, path: pathPart, segments, params };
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

module.exports = { NOT_HANDLED, json, error, parseBody, BodyTooLargeError, MAX_JSON_BODY_BYTES, parseJobIdParam, isCrossOriginRequest, matchRoute };
