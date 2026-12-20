// Limit konta Claude (plan 2.0, #9 i #15). Czyste funkcje: rozpoznanie limitu z wyjścia
// przebiegu i scalanie odczytów okien (5 h, tydzień, per model) do stanu „ostatni odczyt”.
//
// Limit planu resetuje się → Puls czeka (wstrzymanie). Wyczerpane saldo się nie resetuje →
// zwykła porażka. Sygnały: `rate_limit_event` ze statusem `rejected` i `resetsAt` (sekundy
// epoch), wiadomość `assistant` z `error: "rate_limit"` / `"billing_error"`, a w zapasie
// tekst komunikatu („You've hit your session limit · resets 3pm”).

// Bez znanej godziny resetu czekamy tyle, a potem jeden przebieg sprawdza, czy już można.
const UNKNOWN_RESET_WAIT_MS = 60 * 60 * 1000;
const LIMIT_TEXT = /(?:hit|reached) your (?:[\w-]+ )*limit/i;
const RESET_TEXT = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;
const BILLING_TEXT = /credit balance is too low|billing/i;

// Pure: „3pm”, „3:30pm”, „15:00” → najbliższa przyszła chwila o tej godzinie (czas lokalny).
function parseResetText(text, now) {
  const match = RESET_TEXT.exec(String(text || ''));
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  const meridiem = match[3] ? match[3].toLowerCase() : null;
  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at;
}

function epochToDate(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Sekundy (dokumentacja) albo milisekundy (zapas na zmianę formatu).
  return new Date(n < 1e12 ? n * 1000 : n);
}

// Pure: { kind: 'plan', resetsAt: Date } | { kind: 'billing' } | null.
function detectLimit(parsed, now) {
  const texts = [parsed.assistant_text, parsed.result].filter(Boolean).join('\n');
  const isBilling = parsed.errors.includes('billing_error')
    || (parsed.is_error && BILLING_TEXT.test(texts) && !LIMIT_TEXT.test(texts));
  if (isBilling) return { kind: 'billing' };
  const rejected = [...parsed.rate_limits].reverse().find((r) => r && r.status === 'rejected');
  const isLimited = Boolean(rejected) || parsed.errors.includes('rate_limit') || LIMIT_TEXT.test(texts);
  if (!isLimited) return null;
  const resetsAt = (rejected && epochToDate(rejected.resetsAt))
    || parseResetText(texts, now)
    || new Date(now.getTime() + UNKNOWN_RESET_WAIT_MS);
  return { kind: 'plan', resetsAt };
}

// Wykorzystanie okna w procentach. CLI podaje ułamek 0–1; wartość > 1 traktujemy jak procent.
function toPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
}

// Pure: dokłada odczyty okien z przebiegu do poprzedniego stanu. Okno bez nowego odczytu
// zostaje, jak było; odrzucenie bez procentu oznacza pełne okno.
function mergeWindows(previous, rateLimits, readAt) {
  const windows = { ...((previous && previous.windows) || {}) };
  let changed = false;
  for (const info of rateLimits) {
    if (!info || typeof info.rateLimitType !== 'string' || !info.rateLimitType) continue;
    const percent = toPercent(info.utilization);
    const resetsAt = epochToDate(info.resetsAt);
    windows[info.rateLimitType] = {
      status: String(info.status || ''),
      percent: percent !== null ? percent : info.status === 'rejected' ? 100 : null,
      resets_at: resetsAt ? resetsAt.toISOString() : null,
    };
    changed = true;
  }
  if (!changed) return previous || null;
  return { read_at: readAt.toISOString(), windows };
}

module.exports = { detectLimit, parseResetText, mergeWindows, toPercent, UNKNOWN_RESET_WAIT_MS };
