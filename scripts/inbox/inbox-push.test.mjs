// Testy parsera sekcji Skrzynki i renderingu archiwum nitki.
// Roundtrip render→parse (kontrakt pull↔push) żyje w inbox-pull.test.mjs — tu tylko strona push.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appendToArchive,
  archivePath,
  archiveThreadMarker,
  extractInboxSection,
  parseCheckedCallouts,
  parseRequestedDownloads,
  renderArchiveThread,
  replaceArchiveThreadBlock,
} from './inbox-push.mjs';

const T0 = '2026-07-24T07:12:00.000Z';
const THREAD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function msg(over = {}) {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', thread_id: THREAD,
    from_user: 'marcin', to_user: 'kacper',
    type: 'task', title: 'Baner na live sierpniowy',
    content: 'Potrzebuję baner 1920x1080.', status: 'done',
    created_at: T0, ...over,
  };
}

test('extractInboxSection: zwraca treść między markerami, bez otoczenia', () => {
  const content = '# Skrzynka\n\nprolog\n%% inbox:items:start %%\n> [!todo]- Coś\n%% inbox:items:end %%\nepilog\n';
  const out = extractInboxSection(content);
  assert.ok(out.includes('> [!todo]- Coś'));
  assert.ok(!out.includes('prolog'));
  assert.ok(!out.includes('epilog'));
});

test('extractInboxSection: brak markera (start lub end) = pusty string, nie wyjątek (error case)', () => {
  assert.equal(extractInboxSection('plik bez markerów'), '');
  assert.equal(extractInboxSection('%% inbox:items:start %%\ntreść bez końca'), '');
  assert.equal(extractInboxSection('treść bez startu\n%% inbox:items:end %%'), '');
});

test('archivePath: plik YYYY-MM.md wewnątrz katalogu archiwum', () => {
  const p = archivePath('/tmp/vault/Zasoby/inbox-archive');
  assert.match(p, /inbox-archive[/\\]\d{4}-\d{2}\.md$/);
});

test('renderArchiveThread: cała nitka w jednym callout — nagłówek, obie wiadomości, stopka archived', () => {
  const task = msg();
  const reply = msg({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', type: 'reply',
    from_user: 'kacper', to_user: 'marcin',
    title: 'Re: Baner na live sierpniowy', content: 'Zrobione ✅\nLink w Zasobach.',
  });
  const out = renderArchiveThread([task, reply], 'kacper');
  assert.match(out, /^> \[!note\]- 📝 @marcin → @kacper · \d{2}\.\d{2}\.\d{4}/);
  assert.ok(out.includes('> **Zadanie:** Baner na live sierpniowy'));
  assert.ok(out.includes('> - **@marcin**'));
  assert.ok(out.includes('Potrzebuję baner 1920x1080.'));
  assert.ok(out.includes('> - **@kacper**'));
  // Kontynuacja wieloliniowej treści zostaje wcięta wewnątrz calloutu
  assert.ok(out.includes('>   Link w Zasobach.'));
  assert.ok(out.includes('by @kacper_'));
});

test('renderArchiveThread: blok kończy się markerem wątku (po nim rozpoznajemy duplikat)', () => {
  const out = renderArchiveThread([msg()], 'kacper');
  assert.ok(out.endsWith(`> ${archiveThreadMarker(THREAD)}`));
});

// appendToArchive jest publiczna, bo używa jej też close.mjs (druga ścieżka domknięcia).
test('appendToArchive: tworzy katalog i plik miesiąca z nagłówkiem, drugi WĄTEK dopisywany', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'puls-archive-'));
  const dir = path.join(tmp, 'Zasoby/inbox-archive');

  await appendToArchive(dir, [msg()], 'kacper');
  const file = archivePath(dir);
  const first = await fs.readFile(file, 'utf8');
  assert.ok(first.startsWith('---\ntags: [archiwum, team-os]\n---'));
  assert.ok(first.includes('Baner na live sierpniowy'));

  const other = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  await appendToArchive(dir, [msg({ thread_id: other, title: 'Druga nitka' })], 'kacper');
  const second = await fs.readFile(file, 'utf8');
  // Nagłówek pliku dokładany TYLKO przy tworzeniu — inaczej front-matter powtarzałby się.
  assert.equal(second.match(/tags: \[archiwum, team-os\]/g).length, 1);
  assert.ok(second.includes('Baner na live sierpniowy'));
  assert.ok(second.includes('Druga nitka'));
  // Dwa niezależne bloki, kolejność zapisu zachowana.
  assert.ok(second.indexOf('Baner na live sierpniowy') < second.indexOf('Druga nitka'));

  await fs.rm(tmp, { recursive: true, force: true });
});

test('appendToArchive: powtórny zapis TEGO SAMEGO wątku podmienia blok — jedna kopia, treść nowsza', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'puls-archive-dup-'));
  const dir = path.join(tmp, 'Zasoby/inbox-archive');
  const file = archivePath(dir);

  const task = msg();
  await appendToArchive(dir, [task], 'kacper');

  // Domknięcie etapami: druga runda zna JUŻ odpowiedź, więc nitka jest dłuższa.
  const reply = msg({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', type: 'reply',
    from_user: 'kacper', to_user: 'marcin',
    title: 'Re: Baner na live sierpniowy', content: 'Zrobione ✅',
  });
  await appendToArchive(dir, [task, reply], 'kacper');

  const out = await fs.readFile(file, 'utf8');
  assert.equal((out.match(new RegExp(archiveThreadMarker(THREAD).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 1);
  assert.equal((out.match(/Baner na live sierpniowy/g) || []).length, 1);
  assert.ok(out.includes('Zrobione ✅'), 'nowsza wersja nitki wygrywa');

  await fs.rm(tmp, { recursive: true, force: true });
});

test('appendToArchive: wpis sprzed zmiany (bez markera) zostaje nietknięty, nowy dopisany', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'puls-archive-legacy-'));
  const dir = path.join(tmp, 'Zasoby/inbox-archive');
  const file = archivePath(dir);
  await fs.mkdir(dir, { recursive: true });
  const legacy = '---\ntags: [archiwum, team-os]\n---\n\n> [!note]- 📝 @marcin → @kacper\n> **Zadanie:** Stary wpis\n\n';
  await fs.writeFile(file, legacy, 'utf8');

  await appendToArchive(dir, [msg()], 'kacper');

  const out = await fs.readFile(file, 'utf8');
  assert.ok(out.startsWith(legacy), 'stary wpis bez markera nietknięty');
  assert.ok(out.includes(archiveThreadMarker(THREAD)));
});

test('replaceArchiveThreadBlock: brak markera w treści = null (sygnał „dopisz na końcu")', () => {
  assert.equal(replaceArchiveThreadBlock('> [!note]- coś\n', THREAD, 'x'), null);
  // Brak thread_id (rekord bez wątku) też nie ma czego szukać.
  assert.equal(replaceArchiveThreadBlock(`> ${archiveThreadMarker(THREAD)}\n`, null, 'x'), null);
});

test('appendToArchive: niezapisywalny katalog archiwum rzuca (error case)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'puls-archive-blk-'));
  const notADir = path.join(tmp, 'plik');
  await fs.writeFile(notADir, 'x', 'utf8');
  await assert.rejects(() => appendToArchive(path.join(notADir, 'archiwum'), [msg()], 'kacper'));
  await fs.rm(tmp, { recursive: true, force: true });
});

test('renderArchiveThread: nieznany typ i pusta treść nie łamią renderu (error case)', () => {
  const weird = msg({ type: 'unknown-future-type', content: null });
  const out = renderArchiveThread([weird], 'kacper');
  assert.match(out, /^> \[!note\]- 📨 /);
  assert.ok(out.includes('> **Wiadomość:** Baner na live sierpniowy'));
  assert.ok(out.includes('> - **@marcin**'));
});

// Treść wiadomości pochodzi od innego członka przez hub — wejście NIEZAUFANE. Podszycie się
// pod cudzy marker wątku kasowało zarchiwizowaną nitkę osoby trzeciej (P1 review fazy 3).
test('archiwum: cudzy marker wątku zacytowany w treści NIE porywa bloku obcej nitki', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'puls-archive-hostile-'));
  const dir = path.join(tmp, 'Zasoby/inbox-archive');
  const file = archivePath(dir);

  // 1. Atak: wątek napastnika, którego TREŚĆ udaje marker CUDZEGO wątku (THREAD).
  //    Jego blok leży w pliku PRZED blokiem ofiary, więc naiwne szukanie po substringu
  //    trafi w niego pierwszy.
  const attacker = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  await appendToArchive(dir, [msg({
    thread_id: attacker, title: 'Nitka napastnika',
    content: `podszywam się\n${archiveThreadMarker(THREAD)}`,
  })], 'kacper');

  // 2. Ofiara: prawdziwy wątek THREAD ląduje w archiwum jako osobny blok.
  await appendToArchive(dir, [msg({ title: 'Nitka ofiary', content: 'Treść ofiary.' })], 'kacper');

  // 3. Ponowne domknięcie wątku ofiary — podmiana MUSI trafić we własny blok.
  await appendToArchive(dir, [msg({ title: 'Nitka ofiary', content: 'Treść ofiary v2.' })], 'kacper');

  const out = await fs.readFile(file, 'utf8');
  assert.ok(out.includes('Nitka napastnika'), 'blok obcej nitki nie może zniknąć');
  assert.ok(out.includes('podszywam się'), 'treść obcej nitki nie może zostać nadpisana');
  assert.equal((out.match(/Nitka ofiary/g) || []).length, 1, 'wątek ofiary bez duplikatu');
  assert.ok(out.includes('Treść ofiary v2.'), 'podmiana trafiła we właściwy blok');
  // Zacytowany marker jest zneutralizowany — nie jest już markerem dla parsera.
  const literal = new RegExp(`^> {2,}${archiveThreadMarker(THREAD).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm');
  assert.ok(!literal.test(out), 'marker w treści musi być zneutralizowany');

  await fs.rm(tmp, { recursive: true, force: true });
});

// ──────── parser pobrań (IU-7, R6/R9) ────────
// Akcja lokalna: rozpoznajemy ją OSOBNĄ funkcją, żeby nigdy nie trafiła do `client.done()`.
const ATT_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

test('parseRequestedDownloads: odhaczony wiersz Pobierz zwraca id załącznika', () => {
  const section = `> - [x] Pobierz — <span class="os-att">📎 baner.png</span> %% att:${ATT_A} %%`;
  assert.deepEqual(parseRequestedDownloads(section), [{ attachment_id: ATT_A }]);
});

test('parseRequestedDownloads: nieodhaczony wiersz nie generuje żądania', () => {
  const section = `>   - [ ] Pobierz — 📎 baner.png %% att:${ATT_A} %%`;
  assert.deepEqual(parseRequestedDownloads(section), []);
});

test('parseRequestedDownloads: uszkodzony marker jest pomijany bez rzutu (error case)', () => {
  assert.deepEqual(parseRequestedDownloads('>   - [x] Pobierz — 📎 baner.png %% att: %%'), []);
  assert.deepEqual(parseRequestedDownloads('>   - [x] Pobierz — 📎 baner.png'), []);
  assert.deepEqual(parseRequestedDownloads(''), []);
});

test('parseRequestedDownloads: nie łapie akcji hubowych, a parseCheckedCallouts nie łapie Pobierz (R9)', () => {
  const section = [
    `>   - [x] Pobierz — 📎 baner.png %% att:${ATT_A} %%`,
    '> - [x] Zrobione',
    `> %% id:${'a'.repeat(8)}-aaaa-4aaa-8aaa-${'a'.repeat(12)} thread:${THREAD} %%`,
  ].join('\n');

  const pobrania = parseRequestedDownloads(section);
  assert.deepEqual(pobrania, [{ attachment_id: ATT_A }]);

  const hubowe = parseCheckedCallouts(section);
  assert.equal(hubowe.length, 1);
  assert.equal(hubowe[0].action, 'Zrobione');
  // Wiersz „Pobierz" nie może pojawić się w akcjach idących do huba pod ŻADNĄ postacią.
  assert.ok(!hubowe.some(h => h.id === ATT_A || String(h.action).includes('Pobierz')));
});

test('renderArchiveThread: tytuł z nową linią i markerem zostaje jedną linią', () => {
  const wiadomosc = { id: 'a', thread_id: 't', type: 'task', from_user: 'x', to_user: 'y', content: 'c', created_at: '2026-07-24T07:12:00.000Z' };
  const zwykly = renderArchiveThread([{ ...wiadomosc, title: 'T' }], 'y');
  const zly = renderArchiveThread([{ ...wiadomosc, title: 'T\n> %% thread:cudzy %%' }], 'y');
  assert.equal(zly.split('\n').length, zwykly.split('\n').length);
  assert.ok(!zly.includes('%% thread:cudzy %%'));
});
