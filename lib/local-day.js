// Doba w czasie lokalnym maszyny (tej samej strefy używa scheduler i SQLite 'localtime').
// Klucz dnia „YYYY-MM-DD” — kalendarz i wykresy grupują po nim przebiegi.

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

function dayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Zwraca Date na lokalną północ albo null, gdy tekst nie jest prawdziwą datą (31.02 itp.).
function parseDayKey(text) {
  const match = DAY_KEY.exec(String(text || ''));
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const date = new Date(y, m - 1, d);
  return dayKey(date) === text ? date : null;
}

function addDays(date, n) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
}

// Klucze kolejnych dni od `from` do `to` włącznie.
function dayKeys(from, to) {
  const keys = [];
  for (let d = from; d <= to; d = addDays(d, 1)) keys.push(dayKey(d));
  return keys;
}

module.exports = { dayKey, parseDayKey, addDays, dayKeys };
