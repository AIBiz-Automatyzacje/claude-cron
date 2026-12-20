// Setup Pulsa — Wspólne stałe i drobne narzędzia setupu (katalog repo, marker hooka, pytanie w terminalu).
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const require = createRequire(import.meta.url);

// Odczyt UTRWALONEJ wartości env (RC shellu / rejestr Windows) — most ESM→CJS przez
// createRequire, którego ten plik i tak używa. Jedna implementacja parsera z `/api/status`
// (lib/persisted-env.js): duplikat rozjechałby się z formatem zapisu `upsertEnvLine`.
// Moduł jest bez efektów ubocznych (fs/os/path/child_process), więc require na górze
// nie ciągnie node:sqlite ani niczego, co wymaga gotowego środowiska.
export const { readPersistedEnv } = require('../lib/persisted-env');

// Pinowana wersja portable Node — MUSI być spójna z install.sh / install.ps1.
export const NODE_VERSION = '22.17.0';

// Katalog repo = rodzic katalogu setup/ (moduły setupu leżą jeden poziom niżej).
export const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const HOOK_MARKER = 'claude-cron-autostart';

export const EXPERIMENTAL_WARNING_FLAG = '--disable-warning=ExperimentalWarning';

export async function ask(rl, question, fallback = '') {
  const answer = (await rl.question(question)).trim();
  return answer || fallback;
}
