// Kanał aktualizacji (krok 1, funkcja #4 z planu 2.0): z której gałęzi Puls bierze kod.
//   stable — sprawdzone wersje, domyślny dla wszystkich;
//   beta   — testerzy (pierwszy: Filip) dostają wersję przed wydaniem na stable.
// `CLAUDE_CRON_REF` w env wygrywa z ustawieniem: to furtka developerska (instancja testowa
// na gałęzi roboczej), nie opcja dla kursanta — dlatego nie da się jej ustawić z API.

const CHANNELS = ['stable', 'beta'];
const DEFAULT_CHANNEL = 'stable';
const STATE_KEY = 'update_channel';

function resolveChannel({ envRef, stateValue } = {}) {
  const forced = typeof envRef === 'string' ? envRef.trim() : '';
  if (forced) return { ref: forced, channel: CHANNELS.includes(forced) ? forced : null, forced: true };
  const channel = CHANNELS.includes(stateValue) ? stateValue : DEFAULT_CHANNEL;
  return { ref: channel, channel, forced: false };
}

// Zagrożenie #7: instalacja z gita na innej gałęzi niż wybrany kanał (lokalna zmiana
// zablokowała przełączenie albo user przełączył ręcznie). Bez tego sygnału kursant
// zostaje na `main` i nie wie, że nie dostaje wersji ze swojego kanału.
function describeChannelMismatch({ ref, branch }) {
  if (!branch || branch === ref) return null;
  return `Instalacja jest na gałęzi „${branch}”, a kanał aktualizacji to „${ref}”. Następna aktualizacja spróbuje przełączyć gałąź; jeśli się nie uda, sprawdź lokalne zmiany w katalogu Pulsa.`;
}

// Gałąź z .git/HEAD bez wołania gita (instalacja może nie mieć gita w PATH launchd).
// Zwraca null dla instalacji bez gita i dla odłączonego HEAD.
function readGitBranch(repoDir, readFile = require('node:fs').readFileSync) {
  try {
    const head = readFile(require('node:path').join(repoDir, '.git', 'HEAD'), 'utf-8').trim();
    const match = head.match(/^ref: refs\/heads\/(.+)$/);
    return match ? match[1] : null;
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') console.warn(`[update-channel] .git/HEAD: ${err.message}`);
    return null;
  }
}

module.exports = { CHANNELS, DEFAULT_CHANNEL, STATE_KEY, resolveChannel, describeChannelMismatch, readGitBranch };
