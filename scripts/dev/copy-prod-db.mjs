#!/usr/bin/env node
// Kopia produkcyjnej bazy Pulsa do data/ worktree, do testów migracji na prawdziwych danych.
//
// Produkcja jest otwierana TYLKO do odczytu, a kopia powstaje przez `VACUUM INTO`, czyli
// spójny zrzut także wtedy, gdy produkcyjny serwer właśnie pisze (tryb WAL).
// Kopia jest od razu rozbrajana, zanim zobaczy ją jakikolwiek serwer: wyłączone rutyny
// (inaczej rutyny skryptowe, np. synchronizacja skrzynki, chodziłyby naprawdę) i usunięte
// klucze powiadomień (inaczej testowa instancja wysyłałaby prawdziwe wiadomości).
//
// Użycie (z katalogu worktree, przy ZATRZYMANEJ instancji testowej):
//   node scripts/dev/copy-prod-db.mjs [ścieżka do produkcyjnej bazy]
// Domyślnie: ../claude-cron/data/claude-cron.db
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = path.resolve(process.argv[2] ?? path.join(ROOT, '..', 'claude-cron', 'data', 'claude-cron.db'));
const target = path.join(ROOT, 'data', 'claude-cron.db');
// Te same klucze co NOTIFY_STATE_KEYS w lib/notify-config.js.
const NOTIFY_STATE_KEYS = ['discord_webhook_url', 'telegram_bot_token', 'telegram_chat_id'];

function fail(message) {
  console.error(`copy-prod-db: ${message}`);
  process.exit(1);
}

if (!existsSync(source)) fail(`nie ma bazy ${source}`);
if (path.dirname(source) === path.dirname(target)) fail('źródło i cel to ten sam katalog data/');

for (const suffix of ['', '-wal', '-shm']) rmSync(target + suffix, { force: true });

const prod = new DatabaseSync(source, { readOnly: true });
prod.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
prod.close();

const copy = new DatabaseSync(target);
const disabledJobs = copy.prepare('UPDATE jobs SET enabled = 0 WHERE enabled = 1').run().changes;
const placeholders = NOTIFY_STATE_KEYS.map(() => '?').join(', ');
const removedKeys = copy.prepare(`DELETE FROM state WHERE key IN (${placeholders})`).run(...NOTIFY_STATE_KEYS).changes;
copy.close();

console.log(`copy-prod-db: ${source} -> ${target}`);
console.log(`copy-prod-db: wyłączone rutyny: ${disabledJobs}, usunięte klucze powiadomień: ${removedKeys}`);
