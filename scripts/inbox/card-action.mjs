#!/usr/bin/env node
// Team OS — akcja z ekranu Skrzynka w karcie Pulsa. Woła go lib/inbox-actions.js.
// Wejście: JSON na stdin. Wyjście: JSON w ostatniej linii stdout (logi idą na stderr).
//   { action: 'reply',    thread_id, content, attachments: [ścieżki], expected_messages? }
//   { action: 'close',    thread_id, expected_messages? }
//   { action: 'download', attachment_id }
//
// Osobny proces, a nie import w serwerze: loadEnv() wpisuje token skrzynki do process.env,
// a środowisko serwera dziedziczą agenci rutyn.

import { pathToFileURL } from 'node:url';

import { downloadRequestedAttachments } from './attachments.mjs';
import { closeThread } from './close.mjs';
import { loadEnv } from './env-loader.mjs';
import * as inboxClient from './inbox-client.mjs';
import { main as runSync, readMachineRole } from './inbox-sync.mjs';
import { findOriginal, sendReply } from './reply.mjs';

export const NEW_MESSAGE_ERROR = 'W tej sprawie jest nowa wiadomość. Przeczytaj ją i spróbuj jeszcze raz.';

// Domknięcie obejmuje wszystko, co czeka na mnie w wątku, więc nie może objąć wiadomości,
// która przyszła po ostatniej synchronizacji i której użytkownik jeszcze nie widział.
function hasUnseen(rows, expected) {
  return Number.isInteger(expected) && rows.length > expected;
}

const threadRowsOf = (pulled, threadId) => (pulled.threadRows ?? []).filter((r) => r.thread_id === threadId);

async function reply({ client, input }) {
  const pulled = await client.pull();
  const rows = threadRowsOf(pulled, input.thread_id);
  if (hasUnseen(rows, input.expected_messages)) return { ok: false, error: NEW_MESSAGE_ERROR };
  // Wątek bez zadania i pytania (ktoś zaczął od „odpowiedzi”): piszemy do ostatniej osoby.
  const loose = findOriginal(pulled, input.thread_id) ? null : rows.filter((r) => r.to_user === pulled.user).pop();
  const sent = await sendReply({
    client,
    pulled,
    threadId: input.thread_id,
    content: input.content,
    attach: input.attachments,
    ...(loose ? { to: loose.from_user, title: `Re: ${loose.title.replace(/^(Re:\s*)+/i, '')}` } : {}),
  });
  const closed = sent.auto_close;
  const warning = closed.error || closed.skipped;
  return { ok: true, to_user: sent.to_user, ...(warning ? { warning: `Odpowiedź wysłana, ale sprawa została otwarta: ${warning}` } : {}) };
}

async function close({ client, input }) {
  const rows = threadRowsOf(await client.pull(), input.thread_id);
  if (hasUnseen(rows, input.expected_messages)) return { ok: false, error: NEW_MESSAGE_ERROR };
  const { closed, archived } = await closeThread({ client, threadId: input.thread_id, archiveDir: process.env.INBOX_ARCHIVE_DIR });
  if (archived && closed === 0) return { ok: false, error: 'Hub nie zamknął tej sprawy. Spróbuj jeszcze raz.' };
  return { ok: true, closed };
}

async function download({ client, input, getRole }) {
  const stats = await downloadRequestedAttachments({
    client,
    getRole,
    ids: [input.attachment_id],
    skrzynkaPath: process.env.INBOX_SKRZYNKA_PATH,
    attachmentsDir: process.env.INBOX_ATTACHMENTS_DIR,
  });
  if (stats.role_skipped) return { ok: false, error: 'Ta maszyna odpowiada za zespół i nie pobiera załączników.' };
  if (stats.downloaded + stats.already === 0) {
    return { ok: false, error: 'Nie pobrałem pliku. Mógł wygasnąć albo hub nie odpowiada.' };
  }
  return { ok: true };
}

const ACTIONS = { reply, close, download };

// client, sync i getRole wstrzykiwane dla testów.
export async function run(input, { client = inboxClient, sync = runSync, getRole = readMachineRole } = {}) {
  await loadEnv();
  const result = await ACTIONS[input.action]({ client, input, getRole });
  // Pełny sync, nie sam pull: pull nadpisałby odhaczenie zrobione przed chwilą w notatce.
  // Także po odmowie, bo nową wiadomość trzeba najpierw pokazać.
  try {
    await sync({ client });
  } catch (e) {
    console.error('[card-action] sync po akcji FAILED:', e.message);
    if (result.ok && !result.warning) result.warning = 'Gotowe, ale notatka odświeży się dopiero przy następnej synchronizacji.';
  }
  return result;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const print = (result) => process.stdout.write(`${JSON.stringify(result)}\n`);
  // Skrypty inboxa logują na stdout, a tu jest na nim tylko wynik.
  console.log = console.error;
  readStdin().then(run).then(print).catch((e) => {
    console.error('[card-action] FATAL:', e.message);
    print({ ok: false, error: e.message });
    process.exitCode = 1;
  });
}
