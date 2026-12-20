// Skrzynka zespołu (Team OS Hub): administracja członkami. Prywatne; publiczne
// /inbox/v1/* obsługuje server.js przed guardem XFF.

const { WEBHOOK_BASE_URL } = require('../lib/config');
const inboxDb = require('../lib/inbox-db');
const { NOT_HANDLED, json, error, parseBody, isCrossOriginRequest } = require('./http');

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

async function handle(req, res, { method, path: urlPath, segments, params }, ctx) {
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

  return NOT_HANDLED;
}

module.exports = { handle };
