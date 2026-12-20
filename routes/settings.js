// Ustawienia instancji: powiadomienia, kanał aktualizacji, zasilanie, równoległość.

const { VPS_API_URL } = require('../lib/config');
const db = require('../lib/db');
const scheduler = require('../lib/scheduler');
const updater = require('../lib/updater');
const updateChannel = require('../lib/update-channel');
const { MODES: KEEP_AWAKE_MODES, STATE_KEY: KEEP_AWAKE_STATE_KEY } = require('../lib/keep-awake');
const { resolveNotifyConfig, buildMaskedNotifySettings, sanitizeNotifySettings } = require('../lib/notify-config');
const { pushNotifySettings, buildPushPayload } = require('../lib/notify-push');
const apiToken = require('../lib/api-token');
const { NOT_HANDLED, json, error, parseBody } = require('./http');

async function handle(req, res, { method, path: urlPath, segments, params }, ctx) {
  const { keepAwake, resolveUpdateChannel } = ctx;

  // POST /api/settings/notifications/push-to-vps — push server-side (R10): serwer czyta
  // PEŁNE wartości z własnego state/env i PUT-uje na VPS; sekrety nie przechodzą przez
  // przeglądarkę, a przycisk w modalu działa też przy pustych polach (GET zwraca maski).
  if (method === 'POST' && urlPath === '/api/settings/notifications/push-to-vps') {
    const config = resolveNotifyConfig(db.getState, process.env);
    const result = await pushNotifySettings({ vpsUrl: VPS_API_URL, settings: buildPushPayload(config), token: apiToken.resolveVpsToken(db.getState) });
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


  // GET/PUT /api/settings/api-auth — token API (zagrożenie #15). Pełny token i każda zmiana
  // tylko z tej maszyny (loopback): ktoś z tokenem w tailnecie nie może wyłączyć ochrony
  // ani podmienić tokenu serwera, do którego mówi proxy.
  if (urlPath === '/api/settings/api-auth') {
    const local = apiToken.isLoopback(req.socket.remoteAddress);
    if (method === 'PUT') {
      if (!local) return error(res, 'Zmiana ochrony API tylko z tego komputera', 403);
      const body = await parseBody(req);
      if (body.mode !== undefined) {
        if (!apiToken.MODES.includes(body.mode)) return error(res, `mode: oczekiwano jednego z ${apiToken.MODES.join(', ')}`);
        db.setState(apiToken.STATE_KEY, body.mode);
      }
      if (body.vps_token !== undefined) {
        if (typeof body.vps_token !== 'string') return error(res, 'vps_token: oczekiwano tekstu');
        // Pusty string czyści (resolveVpsToken traktuje '' jak brak; env wraca do gry).
        db.setState(apiToken.VPS_TOKEN_STATE_KEY, body.vps_token.trim());
      }
    }
    if (method === 'GET' || method === 'PUT') {
      return json(res, {
        mode: apiToken.normalizeMode(db.getState(apiToken.STATE_KEY)),
        modes: apiToken.MODES,
        token: local ? ctx.apiToken() : null,
        vps_token_configured: Boolean(apiToken.resolveVpsToken(db.getState)),
      });
    }
  }

  return NOT_HANDLED;
}

module.exports = { handle };
