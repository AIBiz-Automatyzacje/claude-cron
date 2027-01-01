// Akcje Skrzynki z karty Pulsa: walidacja żądania i uruchomienie scripts/inbox/card-action.mjs.
// Skrypt działa jako osobny proces, bo wczytuje token skrzynki do swojego środowiska,
// a środowisko serwera dziedziczą agenci rutyn.

const path = require('node:path');
const { spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'inbox', 'card-action.mjs');
// Karta czeka odrobinę dłużej (ACTION_TIMEOUT_MS w Launcherze), żeby dostać ten komunikat.
const TIMEOUT_MS = 280_000;
const EXIT_GRACE_MS = 1000;

// Limity huba (lib/inbox-api.js): odmowa tutaj jest szybsza i po polsku.
const MAX_CONTENT_LEN = 20_000;
const MAX_ATTACHMENTS = 10;
const ID_PATTERN = /^[A-Za-z0-9-]{1,100}$/;

const isId = (v) => typeof v === 'string' && ID_PATTERN.test(v);

// Zwraca { input } albo { error }. Do skryptu idą tylko znane pola.
function parseAction(body) {
  const { action } = body || {};
  if (action === 'download') {
    return isId(body.attachment_id) ? { input: { action, attachment_id: body.attachment_id } } : { error: 'Brak poprawnego attachment_id.' };
  }
  if (action !== 'reply' && action !== 'close') return { error: 'Nieznana akcja Skrzynki.' };
  if (!isId(body.thread_id)) return { error: 'Brak poprawnego thread_id.' };
  const input = { action, thread_id: body.thread_id };
  if (body.expected_messages !== undefined) {
    if (!Number.isInteger(body.expected_messages) || body.expected_messages < 0) return { error: 'expected_messages musi być liczbą.' };
    input.expected_messages = body.expected_messages;
  }
  if (action === 'close') return { input };

  const content = typeof body.content === 'string' ? body.content.trim() : '';
  const attachments = body.attachments ?? [];
  if (!Array.isArray(attachments) || !attachments.every((p) => typeof p === 'string' && path.isAbsolute(p))) {
    return { error: 'Załączniki muszą być listą pełnych ścieżek.' };
  }
  if (!content && !attachments.length) return { error: 'Napisz odpowiedź albo dodaj plik.' };
  if (content.length > MAX_CONTENT_LEN) return { error: `Odpowiedź może mieć najwyżej ${MAX_CONTENT_LEN} znaków.` };
  if (attachments.length > MAX_ATTACHMENTS) return { error: `Najwyżej ${MAX_ATTACHMENTS} plików w jednej wiadomości.` };
  return { input: { ...input, content, attachments } };
}

function parseResult(stdout) {
  try {
    const result = JSON.parse(stdout.trim().split('\n').pop());
    return result && typeof result.ok === 'boolean' ? result : null;
  } catch {
    return null;
  }
}

function spawnAction(input, { script = SCRIPT, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    let isTimedOut = false;
    let isSettled = false;
    const settle = (result) => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const finish = () => {
      if (isTimedOut) return settle({ ok: false, error: 'Skrzynka nie odpowiedziała na czas. Sprawdź, czy zmiana doszła, zanim spróbujesz ponownie.' });
      settle(parseResult(Buffer.concat(out).toString('utf8')) || { ok: false, error: 'Skrypt Skrzynki zakończył się bez wyniku. Szczegóły w logu Pulsa.' });
    };
    const timer = setTimeout(() => { isTimedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => process.stderr.write(c));
    child.stdin.on('error', () => {}); // proces padł przed odczytem; wynik ustali exit
    child.on('error', (err) => settle({ ok: false, error: `Nie uruchomiłem skryptu Skrzynki: ${err.message}` }));
    child.on('close', finish);
    // 'close' nie przychodzi, gdy wnuk trzyma wyjście (docs/solutions, wyciek slotu).
    child.on('exit', () => setTimeout(finish, EXIT_GRACE_MS).unref());
    child.stdin.end(JSON.stringify(input));
  });
}

// Jedna akcja naraz: każda kończy się synchronizacją, która zapisuje notatkę i archiwum.
let queue = Promise.resolve();
function runAction(input, options) {
  const result = queue.then(() => spawnAction(input, options));
  queue = result.catch(() => {});
  return result;
}

module.exports = { parseAction, runAction };
