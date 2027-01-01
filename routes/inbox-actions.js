// Skrzynka zespołu w karcie Pulsa: odpowiedź, domknięcie i pobranie załącznika z tej
// maszyny. Prywatne (guard XFF, tokenu, Host i cross-origin stoją w server.js).

const { parseAction, runAction } = require('../lib/inbox-actions');
const { NOT_HANDLED, json, error, parseBody } = require('./http');

async function handle(req, res, { method, path: urlPath }) {
  if (method !== 'POST' || urlPath !== '/api/inbox/actions') return NOT_HANDLED;
  const { input, error: problem } = parseAction(await parseBody(req));
  if (problem) return error(res, problem);
  const result = await runAction(input);
  if (!result.ok) return error(res, result.error, 502);
  return json(res, result);
}

module.exports = { handle };
