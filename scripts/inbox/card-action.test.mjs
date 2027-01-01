// Akcje z karty Pulsa na PRAWDZIWYM hubie (inbox-db w pamięci), z prawdziwą notatką i archiwum.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { run, NEW_MESSAGE_ERROR } from './card-action.mjs';

const require = createRequire(import.meta.url);
const db = require('../../lib/inbox-db');

const KEYS = ['INBOX_HUB_URL', 'INBOX_TOKEN', 'INBOX_ENV_FILE', 'CLAUDE_CRON_WORKSPACE', 'INBOX_TODO_PATH', 'INBOX_SKRZYNKA_PATH', 'INBOX_ARCHIVE_DIR', 'INBOX_ATTACHMENTS_DIR'];
let saved;
let dir;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-card-'));
  Object.assign(process.env, { INBOX_HUB_URL: 'https://hub.example', INBOX_TOKEN: 'tok', INBOX_ENV_FILE: path.join(dir, 'brak.env'), CLAUDE_CRON_WORKSPACE: dir });
  db.setInboxDbPath(':memory:');
  for (const name of ['ja', 'ola']) db.addMember(name);
});
afterEach(() => {
  db.close();
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  fs.rmSync(dir, { recursive: true, force: true });
});

const clientOf = (user) => ({
  pull: async () => db.pullForUser(user),
  done: async ({ id, action }) => db.markDone({ id, action, user }),
  send: async (body) => ({ message: db.sendMessage({ payload: null, attachments: [], ...body, from_user: user }) }),
});
const send = (from_user, to_user, type, content, thread_id = null) => db.sendMessage({ from_user, to_user, type, title: 'Okładka', content, thread_id, payload: null, attachments: [] });
const go = (input) => run(input, { client: clientOf('ja'), getRole: () => 'client' });
const note = () => fs.readFileSync(path.join(dir, 'Zadania/Skrzynka.md'), 'utf8');
const archive = () => fs.readdirSync(path.join(dir, 'Zasoby/inbox-archive')).map((f) => fs.readFileSync(path.join(dir, 'Zasoby/inbox-archive', f), 'utf8')).join('');

test('odpowiedź: dochodzi do nadawcy, sprawa znika z notatki i ląduje w archiwum', async () => {
  const task = send('ola', 'ja', 'task', 'Zrobisz?');
  const res = await go({ action: 'reply', thread_id: task.thread_id, content: 'Jutro', attachments: [], expected_messages: 1 });
  assert.deepEqual(res, { ok: true, to_user: 'ola' });
  const got = db.pullForUser('ola').active;
  assert.deepEqual(got.map((m) => m.content), ['Jutro']);
  assert.ok(!note().includes(task.thread_id));
  assert.match(archive(), /Jutro/);
});

test('odpowiedź w wątku bez zadania i pytania idzie do ostatniego nadawcy', async () => {
  const m = send('ola', 'ja', 'reply', 'Tylko informuję');
  const res = await go({ action: 'reply', thread_id: m.thread_id, content: 'Dzięki', attachments: [] });
  assert.equal(res.to_user, 'ola');
  assert.equal(db.pullForUser('ola').active[0].title, 'Re: Okładka');
});

test('„Zrobione” odsyła potwierdzenie, „Zapoznane” nie', async () => {
  const task = send('ola', 'ja', 'task', 'Zrobisz?');
  assert.deepEqual(await go({ action: 'close', thread_id: task.thread_id, expected_messages: 1 }), { ok: true, closed: 1 });
  assert.deepEqual(db.pullForUser('ola').active.map((m) => m.content), ['Zrobione ✅']);
  const info = send('ola', 'ja', 'reply', 'FYI');
  await go({ action: 'close', thread_id: info.thread_id, expected_messages: 1 });
  assert.equal(db.pullForUser('ola').active.length, 1);
  assert.equal(db.pullForUser('ja').active.length, 0);
});

test('nowa, niewidziana wiadomość blokuje odpowiedź i zamknięcie, a notatka ją pokazuje', async () => {
  const task = send('ola', 'ja', 'task', 'Zrobisz?');
  send('ola', 'ja', 'reply', 'Jednak inaczej', task.thread_id);
  for (const input of [{ action: 'close' }, { action: 'reply', content: 'OK', attachments: [] }]) {
    assert.deepEqual(await go({ ...input, thread_id: task.thread_id, expected_messages: 1 }), { ok: false, error: NEW_MESSAGE_ERROR });
  }
  assert.equal(db.pullForUser('ja').active.length, 2);
  assert.equal(db.pullForUser('ola').active.length, 0);
  assert.match(note(), /Jednak inaczej/);
});

test('pad synchronizacji po wysłaniu nie udaje porażki wysyłki', async () => {
  const task = send('ola', 'ja', 'task', 'Zrobisz?');
  const res = await run({ action: 'reply', thread_id: task.thread_id, content: 'Tak', attachments: [] }, { client: clientOf('ja'), sync: async () => { throw new Error('dysk'); } });
  assert.equal(res.ok, true);
  assert.match(res.warning, /następnej synchronizacji/);
});

test('pobranie nieznanego załącznika to błąd, a maszyna-agent nie pobiera', async () => {
  assert.equal((await go({ action: 'download', attachment_id: 'brak' })).ok, false);
  const res = await run({ action: 'download', attachment_id: 'x' }, { client: clientOf('ja'), getRole: () => 'agent' });
  assert.match(res.error, /nie pobiera/);
});
