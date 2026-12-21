// Token API (zagrożenie #15): dziś API chroni tylko sieć, więc każdy w tailnecie kursanta
// może założyć rutynę, czyli uruchomić dowolny kod na jego maszynie.
//
// Model (wariant rekomendowany na karcie decyzji 20.12): token wymagany tylko od ruchu
// spoza tej maszyny. Żądanie z loopbacku (lokalny panel, Launcher, skille w vaulcie)
// przechodzi jak dziś — lokalny proces i tak działa na koncie właściciela. Serwer w
// tailnecie wymaga `Authorization: Bearer <token>` albo ciasteczka ustawianego linkiem
// `/?puls_token=<token>` (panel w przeglądarce nie umie wysłać nagłówka).
//
// Tryb w state `api_auth`: `off` (domyślny — istniejące instalacje działają jak dotąd,
// także proxy z Maca na serwer) albo `remote`. Włącza go świeża instalacja serwera albo
// użytkownik. Token w pliku obok bazy (0600), jak plik instancji.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATE_KEY = 'api_auth';
const MODES = ['off', 'remote'];
const COOKIE = 'puls_token';
const LOGIN_PARAM = 'puls_token';
const FILE_NAME = 'api-token';

function tokenFilePath(dbPath) {
  return path.join(path.dirname(dbPath), FILE_NAME);
}

function normalizeMode(value) {
  return MODES.includes(value) ? value : 'off';
}

// Czyta token, a gdy go nie ma — tworzy. `wx` = nie nadpisujemy tokenu, który w tym
// samym momencie utworzył inny proces.
function ensureToken(file, fsImpl = fs) {
  try {
    const existing = fsImpl.readFileSync(file, 'utf-8').trim();
    if (existing) return existing;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    fsImpl.writeFileSync(file, `${token}\n`, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    return token;
  } catch (err) {
    if (err.code === 'EEXIST') return fsImpl.readFileSync(file, 'utf-8').trim();
    throw err;
  }
}

function isLoopback(address) {
  if (!address) return false;
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
}

// Porównanie skrótów w stałym czasie: działa też przy różnej długości i nie zdradza jej.
function safeEqual(a, b) {
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

// Token serwera, do którego ta instancja mówi przez proxy /api/vps/* i push powiadomień.
// Env wygrywa (instalacja serwerowa po staremu), potem state z ustawień.
const VPS_TOKEN_STATE_KEY = 'vps_api_token';
function resolveVpsToken(getState, env = process.env) {
  return env.CLAUDE_CRON_VPS_TOKEN || getState(VPS_TOKEN_STATE_KEY) || null;
}

function readCookie(header, name) {
  if (!header) return null;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      // Zepsute kodowanie w ciasteczku to brak tokenu (401), nie błąd serwera.
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function presentedToken(headers) {
  const auth = headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();
  return readCookie(headers.cookie, COOKIE);
}

// Czysta decyzja dla żądania prywatnego (po guardzie XFF). Wynik:
//   { action: 'allow' } | { action: 'deny' } | { action: 'login', location } (ustaw ciasteczko)
function decide({ mode, token, remoteAddress, headers, url }) {
  if (normalizeMode(mode) === 'off' || isLoopback(remoteAddress)) return { action: 'allow' };
  const presented = presentedToken(headers);
  if (presented && safeEqual(presented, token)) return { action: 'allow' };
  const [pathname, query] = String(url).split('?');
  const fromLink = new URLSearchParams(query || '').get(LOGIN_PARAM);
  if (fromLink && !pathname.startsWith('/api/') && safeEqual(fromLink, token)) {
    const params = new URLSearchParams(query);
    params.delete(LOGIN_PARAM);
    const rest = params.toString();
    return { action: 'login', location: `${pathname}${rest ? `?${rest}` : ''}` };
  }
  return { action: 'deny' };
}

function loginCookie(token) {
  // HttpOnly: skrypt strony nie odczyta tokenu. SameSite=Strict: obca strona nie
  // dołączy ciasteczka do żądania. Bez Secure — serwer mówi HTTP w tailnecie.
  return `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`;
}

module.exports = {
  STATE_KEY, VPS_TOKEN_STATE_KEY, MODES, COOKIE, LOGIN_PARAM, FILE_NAME,
  tokenFilePath, normalizeMode, ensureToken, isLoopback, safeEqual, readCookie, presentedToken, decide, loginCookie, resolveVpsToken,
};
