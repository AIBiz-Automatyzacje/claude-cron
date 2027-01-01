#!/usr/bin/env node
// Team OS — odpowiedź na wiadomość w wątku, przez hub.
// Args: --thread-id <uuid> [--content "..." | --content-file <ścieżka>] [--title "..."] [--to <nick>] [--attach <ścieżka>]...
//
// Mieszka W REPO (nie w vaultcie) — ten sam powód co close.mjs/send.mjs: kopie w vaultcie
// nie są objęte `npm test` i cicho rozjeżdżają się z repo. Skill `deleguj` woła:
// node "$PULS_HOME/scripts/inbox/reply.mjs".
//
// Adresata wyprowadzamy z wątku: to oryginalny nadawca task/query (a gdy sam go
// wysłałem — jego odbiorca). Wątek bierzemy z `pull`, bo hub nie wystawia odczytu
// pojedynczego wątku, a `pull` zwraca pełne nitki wszystkiego, co mnie dotyczy.
// ⓘ `pull` oznacza przy okazji pending→delivered — to samo robi sync co minutę,
// więc nie zmienia to obserwowalnego stanu, tylko przyspiesza o kilkadziesiąt sekund.
// `--to` jest awaryjnym obejściem dla wątków domkniętych (już nie ma ich w `pull`).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseArgs } from './args.mjs';
import { prepareAttachments } from './attachments.mjs';
import { closeThread } from './close.mjs';
import * as inboxClient from './inbox-client.mjs';
import { readContent } from './content-arg.mjs';
import { loadEnv } from './skill-env.mjs';

export { parseArgs };

// Najstarszy task/query wątku — z nitek przychodzących albo z moich delegacji.
// Widok `delegated` huba ukrywa query z cudzą odpowiedzią, więc dla takich wątków
// jedyną drogą pozostaje jawne `--to` (udokumentowany dług widok↔status).
export function findOriginal({ threadRows = [], delegated = [] }, threadId) {
  const fromThreads = threadRows.find(
    (r) => r.thread_id === threadId && (r.type === 'task' || r.type === 'query')
  );
  if (fromThreads) return fromThreads;
  return delegated.find((r) => r.thread_id === threadId) ?? null;
}

// client wstrzykiwany dla testowalności (mock huba) — wzorzec close.mjs.
export async function main({ client = inboxClient, argv = process.argv } = {}) {
  await loadEnv();
  const args = parseArgs(argv);
  const threadId = args['thread-id'] || args.thread;
  const { title, to } = args;
  const content = readContent(args);

  if (!threadId || !content) {
    throw new Error('Usage: reply.mjs --thread-id <uuid> [--content "..." | --content-file <ścieżka>] [--title "..."] [--to <nick>] [--attach <ścieżka>]');
  }

  const out = await sendReply({ client, threadId, content, title, to, attach: args.attach });
  console.log(JSON.stringify(out));
  return out;
}

// Odpowiedź bez argumentów i konsoli — woła ją `main` (skill) i `card-action.mjs` (karta Pulsa).
// `pulled` podaje ten, kto wątek już pobrał i sprawdził.
export async function sendReply({ client, threadId, content, title, to, attach, pulled: given }) {
  const pulled = given ?? await client.pull();
  const original = findOriginal(pulled, threadId);

  if (!original && !to) {
    throw new Error(
      `Nie znalazłem otwartego wątku thread_id=${threadId} wśród moich wiadomości. ` +
        'Jeśli wątek jest już domknięty, podaj adresata jawnie: --to <nick>.'
    );
  }

  // Odpowiadam nadawcy; gdy wątek założyłem sam — jego odbiorcy.
  const toUser = to ?? (original.from_user === pulled.user ? original.to_user : original.from_user);
  const replyTitle = title || (original ? `Re: ${original.title}` : 'Re: (wątek)');

  // Bajty PRZED wiadomością (upload dwufazowy) — patrz send.mjs. Prepare idzie PO ustaleniu
  // adresata: nieznany wątek ma się wywalić przed transferem, nie po nim.
  const attachments = await prepareAttachments(attach, { client });

  const body = {
    thread_id: threadId,
    to_user: toUser,
    type: 'reply',
    title: replyTitle,
    content,
  };
  if (attachments.length > 0) body.attachments = attachments;

  const { message } = await client.send(body);

  const out = {
    id: message.id,
    thread_id: message.thread_id,
    created_at: message.created_at,
    to_user: message.to_user,
    title: message.title,
    type: message.type,
    auto_close: await autoClose({ client, threadId }),
  };
  return out;
}

// Odpowiedź = przeczytane: po wysyłce domykamy wszystko w wątku, co czeka na MNIE,
// akcją `Zapoznane` (także task — sygnałem zwrotnym jest sama odpowiedź, a nie drugie
// „Zrobione ✅"). Gdy druga strona odpisze, nowa wiadomość i tak wróci do Skrzynki.
// Odpowiedź już poszła, więc pad domknięcia NIE rzuca — raportujemy go w wyniku,
// a user może dokończyć ręcznie (`close` albo „Zapoznane").
export async function autoClose({ client, threadId, env = process.env }) {
  const archiveDir = env.INBOX_ARCHIVE_DIR
    || (env.CLAUDE_CRON_WORKSPACE && path.join(env.CLAUDE_CRON_WORKSPACE, 'Zasoby/inbox-archive'));
  // Bez archiwum nie domykamy: wątek zniknąłby ze Skrzynki bez kopii (bug, który
  // przeniósł `close` do repo).
  if (!archiveDir) return { closed: 0, skipped: 'brak CLAUDE_CRON_WORKSPACE — wątek zostaje otwarty' };
  try {
    const res = await closeThread({ client, threadId, archiveDir, actionFor: () => 'Zapoznane' });
    return { closed: res.closed, archived: res.archived };
  } catch (e) {
    return { closed: 0, error: e.message };
  }
}

// Entry-point guard przez realpath po OBU stronach — macOS symlinkuje /var i /tmp
// do /private/*, więc gołe porównanie ścieżek cicho blokuje main().
function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url;
  }
}

if (isDirectRun()) {
  main().catch(e => { console.error('[deleguj:reply] FATAL:', e.message); process.exit(1); });
}
