const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const inboxDb = require('./inbox-db');
const {
  MAX_BODY_SIZE,
  INBOX_RATE_LIMIT_PER_MIN,
  RATE_WINDOW_MS,
  matchInboxToken,
  resetInboxApiState,
  handleInboxRequest,
} = require('./inbox-api');

// Świeża baza :memory: + czysty stan rate-limitu przed każdym testem.
beforeEach(() => {
  inboxDb.close();
  inboxDb.setInboxDbPath(':memory:');
  resetInboxApiState();
});
afterEach(() => {
  inboxDb.close();
});

// Tworzy członka i zwraca jego pełny token (wzorzec addMember z inbox-db).
function seedMember(name) {
  return inboxDb.addMember(name).token;
}

// sendMessage odrzuca adresatów spoza members — testy wysyłek muszą mieć obie strony.
function seedPair() {
  return { kacper: seedMember('kacper'), kamil: seedMember('kamil') };
}

// Skrót wywołania handlera z ustalonym zegarem (deterministyczny rate limit).
function call(input, now = 1_000) {
  return handleInboxRequest(input, { inboxDb, now });
}

// ──────── matchInboxToken (bliźniak webhook.js) ────────

test('matchInboxToken: happy — /inbox/v1/:token/:action → {token, action}', () => {
  assert.deepStrictEqual(matchInboxToken('/inbox/v1/abc/pull'), { token: 'abc', action: 'pull', param: null });
});

test('matchInboxToken: obcina query string', () => {
  assert.deepStrictEqual(matchInboxToken('/inbox/v1/abc/done?foo=1'), { token: 'abc', action: 'done', param: null });
});

test('matchInboxToken: claim-query (myślnik w akcji) parsuje się', () => {
  assert.deepStrictEqual(matchInboxToken('/inbox/v1/tok/claim-query'), { token: 'tok', action: 'claim-query', param: null });
});

test('matchInboxToken: nieznana wersja ścieżki → null', () => {
  assert.strictEqual(matchInboxToken('/inbox/v2/abc/pull'), null);
});

test('matchInboxToken: brak akcji → null', () => {
  assert.strictEqual(matchInboxToken('/inbox/v1/abc'), null);
});

test('matchInboxToken: obcy prefiks / nie-string → null', () => {
  assert.strictEqual(matchInboxToken('/webhook/abc'), null);
  assert.strictEqual(matchInboxToken(null), null);
});

// ──────── Autoryzacja ────────

test('autoryzacja: zły token → 403 bez treści', () => {
  seedMember('kacper');
  const res = call({ token: 'nie-istnieje', action: 'ping', method: 'GET' });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(res.json, undefined);
});

test('autoryzacja: brak członków → 403 (pusta lista tokenów)', () => {
  const res = call({ token: 'cokolwiek', action: 'ping', method: 'GET' });
  assert.strictEqual(res.status, 403);
});

test('autoryzacja: dobry token przechodzi — hub wyprowadza user z tokenu', () => {
  const token = seedMember('kacper');
  const res = call({ token, action: 'ping', method: 'GET' });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.user, 'kacper');
});

// ──────── Rate limit (wymaganie twarde #3) ────────

test('rate limit: 60 żądań przechodzi, 61. w oknie → 429', () => {
  const token = seedMember('kacper');
  for (let i = 0; i < INBOX_RATE_LIMIT_PER_MIN; i++) {
    assert.strictEqual(call({ token, action: 'ping', method: 'GET' }).status, 200, `żądanie ${i + 1}`);
  }
  const over = call({ token, action: 'ping', method: 'GET' });
  assert.strictEqual(over.status, 429);
  assert.strictEqual(over.json.v, 1);
  assert.strictEqual(over.json.error, 'rate_limited');
});

test('rate limit: nowe okno po 60 s zeruje licznik', () => {
  const token = seedMember('kacper');
  for (let i = 0; i < INBOX_RATE_LIMIT_PER_MIN; i++) {
    call({ token, action: 'ping', method: 'GET' }, 1_000);
  }
  assert.strictEqual(call({ token, action: 'ping', method: 'GET' }, 1_000).status, 429);
  // Po upływie okna licznik startuje od zera.
  assert.strictEqual(call({ token, action: 'ping', method: 'GET' }, 1_000 + RATE_WINDOW_MS).status, 200);
});

test('rate limit: liczony per token (jeden członek nie zjada okna drugiego)', () => {
  const tokA = seedMember('a');
  const tokB = seedMember('b');
  for (let i = 0; i < INBOX_RATE_LIMIT_PER_MIN; i++) {
    call({ token: tokA, action: 'ping', method: 'GET' });
  }
  assert.strictEqual(call({ token: tokA, action: 'ping', method: 'GET' }).status, 429);
  assert.strictEqual(call({ token: tokB, action: 'ping', method: 'GET' }).status, 200);
});

// ──────── Routing: metoda / nieznana akcja / cap body ────────

test('routing: zła metoda → 405', () => {
  const token = seedMember('kacper');
  assert.strictEqual(call({ token, action: 'ping', method: 'POST' }).status, 405);
  assert.strictEqual(call({ token, action: 'pull', method: 'GET' }).status, 405);
});

test('routing: nieznana akcja → 404 bez treści', () => {
  const token = seedMember('kacper');
  const res = call({ token, action: 'nieznana', method: 'GET' });
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.json, undefined);
});

test('cap body: rawBody > 64 KB → 413', () => {
  const token = seedMember('kacper');
  const huge = 'x'.repeat(MAX_BODY_SIZE + 1);
  const res = call({ token, action: 'send', method: 'POST', rawBody: huge });
  assert.strictEqual(res.status, 413);
});

// ──────── Walidacja inputu ────────

test('walidacja: nieznany type w send → 400 invalid_type', () => {
  const token = seedMember('kacper');
  const body = JSON.stringify({ to_user: 'kamil', type: 'wtf', title: 'T' });
  const res = call({ token, action: 'send', method: 'POST', rawBody: body });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'invalid_type');
});

test('walidacja: nieznana action w done → 400 invalid_action', () => {
  const token = seedMember('kamil');
  const body = JSON.stringify({ id: 'jakieś-id', action: 'Skasowane' });
  const res = call({ token, action: 'done', method: 'POST', rawBody: body });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'invalid_action');
});

test('walidacja: niepoprawny JSON w body POST → 400 invalid_json', () => {
  const token = seedMember('kacper');
  const res = call({ token, action: 'send', method: 'POST', rawBody: '{nie-json' });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'invalid_json');
});

// ──────── ping ────────

test('ping: happy → {v:1, user, hub:puls}', () => {
  const token = seedMember('kacper');
  const res = call({ token, action: 'ping', method: 'GET' });
  assert.deepStrictEqual(res.json, { v: 1, user: 'kacper', hub: 'puls' });
});

// ──────── pull ────────

test('pull: happy — zwraca wątki członka i oznacza pending→delivered', () => {
  const token = seedMember('kamil');
  inboxDb.sendMessage({ from_user: 'kacper', to_user: 'kamil', type: 'task', title: 'Zrób X' });

  const res = call({ token, action: 'pull', method: 'POST' });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.v, 1);
  assert.strictEqual(res.json.user, 'kamil');
  assert.strictEqual(res.json.active.length, 1);
  assert.strictEqual(res.json.active[0].status, 'pending'); // renderer wykrywa "nowe"
  // Po pullu rekord jest delivered w DB.
  const stored = inboxDb.getMessage(res.json.active[0].id);
  assert.strictEqual(stored.status, 'delivered');
});

test('pull: payload wraca jako OBIEKT, nie string (wymaganie twarde #1)', () => {
  const token = seedMember('kamil');
  inboxDb.sendMessage({ from_user: 'kacper', to_user: 'kamil', type: 'reply', title: 'Re', payload: { auto_reply: true } });

  const res = call({ token, action: 'pull', method: 'POST' });
  assert.strictEqual(typeof res.json.active[0].payload, 'object');
  assert.strictEqual(res.json.active[0].payload.auto_reply, true);
});

// ──────── done ────────

test('done: task+Zrobione → replied, zwraca pełną nitkę wątku', () => {
  const token = seedMember('kamil');
  const task = inboxDb.sendMessage({ from_user: 'kacper', to_user: 'kamil', type: 'task', title: 'Zrób X' });

  const res = call({ token, action: 'done', method: 'POST', rawBody: JSON.stringify({ id: task.id, action: 'Zrobione' }) });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.result, 'replied');
  assert.ok(Array.isArray(res.json.thread));
  assert.strictEqual(res.json.thread.length, 2); // task + reply
});

test('done: idempotentnie — powtórzony done na domkniętym rekordzie → already_done, zero skutków', () => {
  const token = seedMember('kamil');
  const task = inboxDb.sendMessage({ from_user: 'kacper', to_user: 'kamil', type: 'task', title: 'Zrób X' });
  const doneBody = JSON.stringify({ id: task.id, action: 'Zrobione' });

  call({ token, action: 'done', method: 'POST', rawBody: doneBody });
  const rowsAfterFirst = inboxDb.getInboxDb().prepare('SELECT COUNT(*) AS n FROM inbox').get().n;

  const second = call({ token, action: 'done', method: 'POST', rawBody: doneBody });
  assert.strictEqual(second.json.result, 'already_done');
  const rowsAfterSecond = inboxDb.getInboxDb().prepare('SELECT COUNT(*) AS n FROM inbox').get().n;
  assert.strictEqual(rowsAfterSecond, rowsAfterFirst); // brak duplikatu reply
});

test('done: brak id → 400 invalid_id', () => {
  const token = seedMember('kamil');
  const res = call({ token, action: 'done', method: 'POST', rawBody: JSON.stringify({ action: 'Zapoznane' }) });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'invalid_id');
});

// ──────── send ────────

test('send: happy — INSERT wiadomości, from_user z tokenu (nie z body)', () => {
  const token = seedPair().kacper;
  const body = JSON.stringify({ to_user: 'kamil', type: 'query', title: 'Pytanie', content: 'treść', from_user: 'PODSZYCIE' });
  const res = call({ token, action: 'send', method: 'POST', rawBody: body });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.message.from_user, 'kacper'); // tożsamość z tokenu wygrywa
  assert.strictEqual(res.json.message.to_user, 'kamil');
  assert.strictEqual(res.json.message.type, 'query');
});

test('send: tytuł zapisany jako jedna linia bez znaczników Skrzynki; same znaki sterujące → 400', () => {
  const token = seedPair().kacper;
  const send = (title) => call({ token, action: 'send', method: 'POST', rawBody: JSON.stringify({ to_user: 'kamil', type: 'query', title }) });
  assert.strictEqual(send('Zwykły tytuł: 100% [x]').json.message.title, 'Zwykły tytuł: 100% [x]');
  const { title } = send('A\r\n> - [x] Zrobione\u2028%%% inbox:items:end %%').json.message;
  assert.ok(!/[\u0000-\u001f\u2028]/.test(title) && !title.includes('%%'), JSON.stringify(title));
  assert.strictEqual(send('\n\t').json.error, 'invalid_title');
});

test('send: nieznany adresat → 400 unknown_recipient z listą członków (R1)', () => {
  const token = seedPair().kacper;
  const res = call({ token, action: 'send', method: 'POST', rawBody: JSON.stringify({ to_user: 'kamiI', type: 'task', title: 'T' }) });

  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.v, 1);
  assert.strictEqual(res.json.error, 'unknown_recipient');
  assert.deepStrictEqual(res.json.members, ['kacper', 'kamil']); // podpowiedź dla klienta/modelu
  // Literówka nie zostawia sieroty w skrzynce.
  assert.strictEqual(inboxDb.getInboxDb().prepare('SELECT COUNT(*) AS n FROM inbox').get().n, 0);
});

test('send: adresat inną wielkością liter → 200, to_user prostowany do nazwy z members', () => {
  const token = seedMember('kacper');
  seedMember('Cave');
  const res = call({ token, action: 'send', method: 'POST', rawBody: JSON.stringify({ to_user: 'cave', type: 'task', title: 'T' }) });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.message.to_user, 'Cave');
});

test('send: brak to_user → 400 invalid_to_user', () => {
  const token = seedMember('kacper');
  const res = call({ token, action: 'send', method: 'POST', rawBody: JSON.stringify({ type: 'task', title: 'T' }) });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'invalid_to_user');
});

// ──────── claim-query ────────

test('claim-query: happy — atomowy claim jednego query', () => {
  const token = seedMember('kamil');
  inboxDb.sendMessage({ from_user: 'kacper', to_user: 'kamil', type: 'query', title: 'Pytanie?' });

  const res = call({ token, action: 'claim-query', method: 'POST' });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.query.type, 'query');
  assert.strictEqual(res.json.query.title, 'Pytanie?');
});

test('claim-query: brak kandydata → {v:1, query:null}', () => {
  const token = seedMember('kamil');
  const res = call({ token, action: 'claim-query', method: 'POST' });
  assert.deepStrictEqual(res.json, { v: 1, query: null });
});

test('claim-query: drugi claim tego samego query → null (idempotentny marker)', () => {
  const token = seedMember('kamil');
  inboxDb.sendMessage({ from_user: 'kacper', to_user: 'kamil', type: 'query', title: 'Pytanie?' });

  const first = call({ token, action: 'claim-query', method: 'POST' });
  const second = call({ token, action: 'claim-query', method: 'POST' });
  assert.notStrictEqual(first.json.query, null);
  assert.strictEqual(second.json.query, null);
});

// ──────── Ścieżka binarna: matcher, bramki, autoryzacja odczytu ────────

const {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  BLOB_RATE_LIMIT_PER_MIN,
  isBinaryAction,
  authorizeBlobRequest,
  blobErrorStatus,
} = require('./inbox-api');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

// Skrót wywołania autoryzacji binarnej z ustalonym zegarem.
function blobCall(input, now = 1_000) {
  return authorizeBlobRequest(input, { inboxDb, now });
}

// Wiadomość z załącznikiem — nadawca i adresat są stronami, reszta huba nie.
function seedMessageWithAttachment(from, to, sha256) {
  const message = inboxDb.sendMessage({ from_user: from, to_user: to, type: 'task', title: 'Z plikiem' });
  inboxDb.addAttachments(inboxDb.getInboxDb(), message.id, [
    { filename: 'raport.pdf', size_bytes: 12, mime: 'application/pdf', sha256 },
  ]);
  // Realna kolejność produkcyjna: nadawca NAJPIERW wgrywa bajty (PUT), potem wysyła
  // wiadomość. Bez tego śladu wiersz nie daje dostępu do bajtów (hash ≠ uprawnienie).
  inboxDb.recordBlobUpload(sha256, from);
  return message;
}

test('matchInboxToken: trzeci segment (sha256) → {token, action:"blob", param}', () => {
  assert.deepStrictEqual(matchInboxToken(`/inbox/v1/tok/blob/${SHA_A}`), {
    token: 'tok',
    action: 'blob',
    param: SHA_A,
  });
});

test('matchInboxToken: bez trzeciego segmentu param === null (zgodność wstecz)', () => {
  assert.deepStrictEqual(matchInboxToken('/inbox/v1/tok/pull'), { token: 'tok', action: 'pull', param: null });
});

test('matchInboxToken: nieznana wersja z parametrem → null', () => {
  assert.strictEqual(matchInboxToken('/inbox/v2/tok/blob/x'), null);
});

test('matchInboxToken: czwarty segment nie przechodzi → null', () => {
  assert.strictEqual(matchInboxToken(`/inbox/v1/tok/blob/${SHA_A}/extra`), null);
});

test('handleInboxRequest: akcja binarna nie przechodzi przez handler tekstowy → 404', () => {
  const token = seedMember('kacper');
  const res = call({ token, action: 'blob', method: 'PUT', rawBody: 'bajty' });
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.json, undefined);
  assert.strictEqual(isBinaryAction('blob'), true);
  assert.strictEqual(isBinaryAction('pull'), false);
});

test('blob PUT: nieznany token → 403 bez treści', () => {
  seedMember('kacper');
  const res = blobCall({ token: 'nie-istnieje', method: 'PUT', sha256: SHA_A });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(res.json, undefined);
});

test('blob PUT: członek dostaje zgodę z limitem rozmiaru (upload poprzedza wiadomość)', () => {
  const token = seedMember('kacper');
  const res = blobCall({ token, method: 'PUT', sha256: SHA_A });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.op, 'upload');
  assert.strictEqual(res.sha256, SHA_A);
  assert.strictEqual(res.maxBytes, MAX_ATTACHMENT_BYTES);
});

test('blob: sha256 spoza wzorca (np. z ../) → 400 invalid_sha256, magazyn nietknięty', () => {
  const token = seedMember('kacper');
  const res = blobCall({ token, method: 'PUT', sha256: '../etc/passwd' });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'invalid_sha256');
});

test('blob: metoda spoza PUT/GET → 405', () => {
  const token = seedMember('kacper');
  assert.strictEqual(blobCall({ token, method: 'POST', sha256: SHA_A }).status, 405);
});

test('blob GET: strona wiadomości (nadawca i adresat) dostaje metadane załącznika', () => {
  const { kacper, kamil } = seedPair();
  seedMessageWithAttachment('kacper', 'kamil', SHA_A);

  const asSender = blobCall({ token: kacper, method: 'GET', sha256: SHA_A });
  assert.strictEqual(asSender.status, 200);
  assert.strictEqual(asSender.op, 'download');
  assert.strictEqual(asSender.attachment.filename, 'raport.pdf');

  const asRecipient = blobCall({ token: kamil, method: 'GET', sha256: SHA_A });
  assert.strictEqual(asRecipient.status, 200);
  assert.strictEqual(asRecipient.attachment.mime, 'application/pdf');
});

test('blob GET: członek spoza wiadomości → 404 (sam hash NIE jest uprawnieniem)', () => {
  seedPair();
  const obcy = seedMember('obcy');
  seedMessageWithAttachment('kacper', 'kamil', SHA_A);

  const res = blobCall({ token: obcy, method: 'GET', sha256: SHA_A });
  assert.strictEqual(res.status, 404, 'nie 403 — nie zdradzamy, że bajty istnieją');
  assert.strictEqual(res.json, undefined);
});

test('blob GET: hash bez żadnego załącznika → 404 (ten sam kod co brak uprawnienia)', () => {
  const { kacper } = seedPair();
  seedMessageWithAttachment('kacper', 'kamil', SHA_A);
  assert.strictEqual(blobCall({ token: kacper, method: 'GET', sha256: SHA_B }).status, 404);
});

test('rate limit: wyczerpany kubeł binarny NIE blokuje pull tym samym tokenem', () => {
  const token = seedMember('kacper');

  // Arrange — wypompuj cały kubeł binarny w jednym oknie
  for (let i = 0; i < BLOB_RATE_LIMIT_PER_MIN; i++) {
    assert.strictEqual(blobCall({ token, method: 'PUT', sha256: SHA_A }).status, 200);
  }

  // Act + Assert — kolejny transfer odrzucony, ale sync tej samej osoby żyje
  assert.strictEqual(blobCall({ token, method: 'PUT', sha256: SHA_A }).status, 429);
  const pull = call({ token, action: 'pull', method: 'POST' });
  assert.strictEqual(pull.status, 200, 'kubeł tekstowy jest osobny — Skrzynka nie zamarza');
});

test('rate limit: wyczerpany kubeł tekstowy nie blokuje transferu (rozdział działa w obie strony)', () => {
  const token = seedMember('kacper');
  for (let i = 0; i < INBOX_RATE_LIMIT_PER_MIN; i++) {
    assert.strictEqual(call({ token, action: 'ping', method: 'GET' }).status, 200);
  }
  assert.strictEqual(call({ token, action: 'ping', method: 'GET' }).status, 429);
  assert.strictEqual(blobCall({ token, method: 'PUT', sha256: SHA_A }).status, 200);
});

test('blobErrorStatus: przekroczony limit → 413, rozjazd hasha → 400', () => {
  assert.strictEqual(blobErrorStatus('too_large'), 413);
  assert.strictEqual(blobErrorStatus('hash_mismatch'), 400);
  assert.strictEqual(blobErrorStatus('stream_error'), 400);
});

test('matchInboxToken: trzeci segment należy wyłącznie do akcji binarnych', () => {
  // Akcje tekstowe z nadmiarowym segmentem → null (ta sama operacja nie może odpowiadać
  // pod nieskończenie wieloma URL-ami; błąd konstrukcji URL po stronie klienta ma się ujawnić)
  assert.strictEqual(matchInboxToken('/inbox/v1/tok/pull/x'), null);
  assert.strictEqual(matchInboxToken('/inbox/v1/tok/ping/smiec'), null);
  assert.strictEqual(matchInboxToken('/inbox/v1/tok/send/cokolwiek'), null);
  // …a dla blob nadal przechodzi
  assert.deepStrictEqual(matchInboxToken(`/inbox/v1/tok/blob/${SHA_A}`), {
    token: 'tok',
    action: 'blob',
    param: SHA_A,
  });
});

// ──────── send z załącznikami (IU-5) ────────

// Magazyn bajtów podstawiamy atrapą: testowanym zachowaniem jest DECYZJA handlera na
// podstawie obecności blobu, nie sam zapis na dysk (ten ma własne testy w inbox-blobs).
// Rozmiar „z dysku huba" — handler bierze go z magazynu, nie z deklaracji nadawcy.
const STUB_BLOB_SIZE = 10;

function blobsWith(...present) {
  const set = new Set(present);
  return {
    hasBlob: (sha) => set.has(sha),
    blobSize: (sha) => (set.has(sha) ? STUB_BLOB_SIZE : null),
  };
}

function sendWithAttachments(token, attachments, blobs) {
  return handleInboxRequest(
    { token, action: 'send', method: 'POST', rawBody: JSON.stringify({ to_user: 'kamil', type: 'task', title: 'T', attachments }) },
    { inboxDb, blobs, now: 1_000 }
  );
}

// Nadawca musi mieć zweryfikowany ślad wgrania — bez niego hash nie jest uprawnieniem.
function seedUpload(user, sha256) {
  inboxDb.recordBlobUpload(sha256, user);
}

test('send: dwa załączniki → 200 i dwa rekordy metadanych przy jednej wiadomości', () => {
  const { kacper } = seedPair();
  seedUpload('kacper', SHA_A);
  seedUpload('kacper', SHA_B);

  const res = sendWithAttachments(
    kacper,
    [
      { sha256: SHA_A, filename: 'a.pdf', size_bytes: 10, mime: 'application/pdf' },
      { sha256: SHA_B, filename: 'b.png', size_bytes: 20, mime: 'image/png' },
    ],
    blobsWith(SHA_A, SHA_B)
  );

  assert.strictEqual(res.status, 200);
  const rows = inboxDb.getAttachmentsForMessages([res.json.message.id]);
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows.map((r) => r.sha256), [SHA_A, SHA_B]);
});

test('send: ten sam sha256 dwa razy → dwa rekordy metadanych na jeden blob (R4)', () => {
  const { kacper } = seedPair();
  seedUpload('kacper', SHA_A);

  const res = sendWithAttachments(
    kacper,
    [
      { sha256: SHA_A, filename: 'a.pdf', size_bytes: 10, mime: null },
      { sha256: SHA_A, filename: 'kopia.pdf', size_bytes: 10, mime: null },
    ],
    blobsWith(SHA_A)
  );

  assert.strictEqual(res.status, 200);
  assert.strictEqual(inboxDb.countBlobRefs(SHA_A), 2);
});

test('send: rozmiar w metadanych pochodzi z dysku huba, nie z deklaracji nadawcy', () => {
  const { kacper } = seedPair();
  seedUpload('kacper', SHA_A);

  const res = sendWithAttachments(
    kacper,
    [{ sha256: SHA_A, filename: 'a.pdf', size_bytes: 999, mime: null }],
    blobsWith(SHA_A)
  );

  assert.strictEqual(res.status, 200);
  const [row] = inboxDb.getAttachmentsForMessages([res.json.message.id]);
  // Fałszywa deklaracja nie może osiąść w metadanych: render odbiorcy porównuje ją z rozmiarem
  // pliku na dysku i przy rozjeździe NIGDY nie uzna pobrania za kompletne.
  assert.strictEqual(row.size_bytes, STUB_BLOB_SIZE);
});

test('send: sha256 bez bajtów na hubie → 400 unknown_attachment, wiadomość NIE powstaje', () => {
  const { kacper } = seedPair();
  seedUpload('kacper', SHA_A);

  const res = sendWithAttachments(
    kacper,
    [{ sha256: SHA_A, filename: 'a.pdf', size_bytes: 10, mime: null }],
    blobsWith() // retencja albo rewokacja zdążyły zadziałać między uploadem a send
  );

  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'unknown_attachment');
  assert.deepStrictEqual(inboxDb.pullForUser('kamil').active, []);
});

test('send: cudze bajty (brak śladu wgrania przez nadawcę) → 400, hash nie jest uprawnieniem', () => {
  const { kacper } = seedPair();
  seedUpload('kamil', SHA_A); // wgrał kto inny

  const res = sendWithAttachments(
    kacper,
    [{ sha256: SHA_A, filename: 'cudze.pdf', size_bytes: 10, mime: null }],
    blobsWith(SHA_A)
  );

  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'unknown_attachment');
});

test('send: attachments nie-tablicą albo ponad limit pozycji → 400 invalid_attachments', () => {
  const { kacper } = seedPair();
  seedUpload('kacper', SHA_A);
  const blobs = blobsWith(SHA_A);

  assert.strictEqual(sendWithAttachments(kacper, { sha256: SHA_A }, blobs).status, 400);
  assert.strictEqual(sendWithAttachments(kacper, 'a.pdf', blobs).json.error, 'invalid_attachments');

  const tooMany = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, i) => ({
    sha256: SHA_A,
    filename: `p${i}.pdf`,
    size_bytes: 1,
    mime: null,
  }));
  assert.strictEqual(sendWithAttachments(kacper, tooMany, blobs).json.error, 'invalid_attachments');

  // Granica przybita od strony DOZWOLONEJ: dokladnie MAX pozycji ma przechodzic. Bez tego
  // zamiana `>` na `>=` w validateAttachments odrzucalaby legalna wiadomosc niezauwazona.
  const exactlyMax = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, i) => ({
    sha256: SHA_A,
    filename: `p${i}.pdf`,
    size_bytes: 1,
    mime: null,
  }));
  assert.strictEqual(sendWithAttachments(kacper, exactlyMax, blobs).status, 200);
});

test('send: zły kształt pozycji (sha256/filename/size) → 400 invalid_attachments przed dotknięciem magazynu', () => {
  const { kacper } = seedPair();
  seedUpload('kacper', SHA_A);
  const blobs = blobsWith(SHA_A);
  const base = { sha256: SHA_A, filename: 'a.pdf', size_bytes: 10, mime: null };

  const cases = [
    { ...base, sha256: '../../etc/passwd' },
    { ...base, sha256: SHA_A.toUpperCase() },
    { ...base, filename: '../wykradzione.pdf' },
    { ...base, filename: '..' },
    { ...base, filename: '' },
    // Znak sterujacy w nazwie: render Skrzynka.md ma kontrakt liniowy, wiec "\n" pozwolilby
    // nadawcy dopisac wlasny odhaczony checkbox, ktory inbox-push.mjs wzialby za akcje czlowieka.
    { ...base, filename: 'a\nb.pdf' },
    { ...base, filename: 'raport\r\n- [x] Zrobione' },
    { ...base, filename: 'a\u0000b.pdf' },
    // Win32 obcina koncowe kropki i spacje, wiec te warianty to nadal ".."
    { ...base, filename: '.. ' },
    { ...base, filename: '...' },
    // Dwukropek otwiera alternatywny strumien danych NTFS
    { ...base, filename: 'raport.pdf:zly' },
    // mime o zlym ksztalcie ma dawac invalid_attachments, nie ogolne invalid_input z warstwy danych
    { ...base, mime: 'byle-co' },
    { ...base, mime: 'text/html\r\nX: y' },
    { ...base, mime: '' },
    { ...base, size_bytes: -1 },
    { ...base, size_bytes: 1.5 },
    { ...base, size_bytes: MAX_ATTACHMENT_BYTES + 1 },
    { ...base, mime: 'x'.repeat(300) },
    null,
  ];
  for (const bad of cases) {
    const res = sendWithAttachments(kacper, [bad], blobs);
    assert.strictEqual(res.status, 400, `powinno odrzucić: ${JSON.stringify(bad)}`);
    assert.strictEqual(res.json.error, 'invalid_attachments');
  }
});

test('send: bez pola attachments działa jak dotąd (zgodność wstecz)', () => {
  const { kacper } = seedPair();
  const res = call({ token: kacper, action: 'send', method: 'POST', rawBody: JSON.stringify({ to_user: 'kamil', type: 'task', title: 'T' }) });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.json.message.attachments, []);
});

// ──────── kontrakt pulla: załączniki docierają do klienta (regresja po review fazy 3) ────────
// Cała ścieżka odbioru była martwa: `pullForUser` oddawało gołe wiersze `inbox`, więc render
// Skrzynki (scripts/inbox/inbox-pull.mjs) nigdy nie widział `attachments` i nie emitował ani
// wiersza pliku, ani checkboxa „Pobierz". Test idzie PRZEZ handleInboxRequest, bo to jest
// granica, którą widzi klient — atrapy huba w testach klienta same fabrykowały to pole.
const fsNode = require('node:fs');
const osNode = require('node:os');
const pathNode = require('node:path');
const inboxBlobs = require('./inbox-blobs');

test('pull: wiersz niesie attachments z pełnymi metadanymi i blob_available', () => {
  const dir = fsNode.mkdtempSync(pathNode.join(osNode.tmpdir(), 'puls-blobs-'));
  const previous = inboxBlobs.getBlobsDir();
  inboxBlobs.setBlobsDir(dir);
  try {
    const { kamil } = seedPair();
    seedMessageWithAttachment('kacper', 'kamil', SHA_A);
    // Bajty SHA_A leżą na dysku huba, bajtów SHA_B (drugi rekord) już nie ma.
    const blobFile = inboxBlobs.blobPath(SHA_A);
    fsNode.mkdirSync(pathNode.dirname(blobFile), { recursive: true });
    fsNode.writeFileSync(blobFile, 'x');
    seedMessageWithAttachment('kacper', 'kamil', SHA_B);

    const res = call({ token: kamil, action: 'pull', method: 'POST' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.active.length, 2);

    const zBajtami = res.json.active.find((r) => r.attachments[0].sha256 === SHA_A);
    assert.deepStrictEqual(Object.keys(zBajtami.attachments[0]).sort(), [
      'blob_available', 'filename', 'id', 'mime', 'sha256', 'size_bytes',
    ]);
    assert.strictEqual(zBajtami.attachments[0].filename, 'raport.pdf');
    assert.strictEqual(zBajtami.attachments[0].size_bytes, 12);
    assert.strictEqual(zBajtami.attachments[0].mime, 'application/pdf');
    assert.strictEqual(zBajtami.attachments[0].blob_available, true);

    const bezBajtow = res.json.active.find((r) => r.attachments[0].sha256 === SHA_B);
    assert.strictEqual(bezBajtow.attachments[0].blob_available, false, 'wygasłe bajty muszą być widoczne dla renderu');

    // Nitka wątku też jest wzbogacona — wiersz pliku renderuje się przy SWOJEJ wiadomości.
    assert.ok(res.json.threadRows.every((r) => Array.isArray(r.attachments)));
  } finally {
    inboxBlobs.setBlobsDir(previous);
    fsNode.rmSync(dir, { recursive: true, force: true });
  }
});

test('pull: wiadomość bez załączników dostaje pustą tablicę, nie undefined', () => {
  const { kacper, kamil } = seedPair();
  inboxDb.sendMessage({ from_user: 'kacper', to_user: 'kamil', type: 'task', title: 'Bez pliku' });
  const res = call({ token: kamil, action: 'pull', method: 'POST' });
  assert.deepStrictEqual(res.json.active[0].attachments, []);
  assert.ok(kacper);
});
