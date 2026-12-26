// Parser wyjścia `claude -p --output-format stream-json` (plan 2.0, krok 5: jeden parser
// zamiast szukania linii `result` w kilku miejscach). Czyta PEŁNY stdout przed obcięciem
// do MAX_LOG_SIZE — obcięcie trzyma ogon, a `system/init` z modelem jest na początku.
//
// Tokeny wejścia liczymy razem z cache (odczyt + zapis): na ekranie Użycie „wejście” to
// wszystko, co model przeczytał, a przy subskrypcji cache też zjada limit.

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function emptyUsage() {
  return { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
}

// modelUsage (per model, z sub-agentami) jest pełniejsze niż `usage` (tylko główny model),
// więc gdy jest, wygrywa.
function usageFromResult(entry) {
  const usage = emptyUsage();
  const perModel = entry.modelUsage && typeof entry.modelUsage === 'object' ? Object.values(entry.modelUsage) : [];
  if (perModel.length) {
    for (const m of perModel) {
      if (!m || typeof m !== 'object') continue;
      usage.input_tokens += toCount(m.inputTokens);
      usage.output_tokens += toCount(m.outputTokens);
      usage.cache_read_tokens += toCount(m.cacheReadInputTokens);
      usage.cache_write_tokens += toCount(m.cacheCreationInputTokens);
    }
    return usage;
  }
  const u = entry.usage && typeof entry.usage === 'object' ? entry.usage : {};
  usage.input_tokens = toCount(u.input_tokens);
  usage.output_tokens = toCount(u.output_tokens);
  usage.cache_read_tokens = toCount(u.cache_read_input_tokens);
  usage.cache_write_tokens = toCount(u.cache_creation_input_tokens);
  return usage;
}

// Zwraca { model, result, is_error, usage, has_usage, cost_usd }. Linie nie-JSON (ostrzeżenia
// CLI, ucięty początek) pomijamy. Przy kilku liniach `result` (wznowienie) bierzemy ostatnią.
function assistantText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');
}

// Zwraca { model, session_id, result, is_error, usage, has_usage, cost_usd, rate_limits,
// errors, assistant_text }. Linie nie-JSON (ostrzeżenia CLI, ucięty początek) pomijamy.
// Przy kilku liniach `result` (wznowienie) bierzemy ostatnią. `rate_limits` to surowe
// `rate_limit_info` w kolejności nadejścia, `errors` — kategorie błędów z wiadomości
// `assistant` (np. rate_limit, billing_error); interpretuje je lib/account-limit.js.
function parseStreamJson(stdout) {
  const out = {
    model: '', session_id: '', result: '', is_error: false, usage: emptyUsage(), has_usage: false, cost_usd: null,
    rate_limits: [], errors: [], assistant_text: '', denied_tools: [],
  };
  if (!stdout) return out;
  for (const line of String(stdout).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.session_id === 'string' && entry.session_id && !out.session_id) out.session_id = entry.session_id;
    if (entry.type === 'system' && entry.subtype === 'init' && typeof entry.model === 'string') {
      out.model = entry.model;
    } else if (entry.type === 'assistant') {
      if (!out.model && entry.message && typeof entry.message.model === 'string') out.model = entry.message.model;
      if (typeof entry.error === 'string') out.errors.push(entry.error);
      const text = assistantText(entry.message);
      if (text) out.assistant_text = text;
    } else if (entry.type === 'rate_limit_event' && entry.rate_limit_info && typeof entry.rate_limit_info === 'object') {
      out.rate_limits.push(entry.rate_limit_info);
    } else if (entry.type === 'result') {
      if (typeof entry.result === 'string') out.result = entry.result;
      out.is_error = entry.is_error === true;
      out.denied_tools = deniedTools(entry.permission_denials);
      out.usage = usageFromResult(entry);
      out.has_usage = true;
      const cost = Number(entry.total_cost_usd);
      out.cost_usd = Number.isFinite(cost) && cost >= 0 ? cost : null;
    }
  }
  return out;
}

// Narzędzia, których rutyna próbowała użyć mimo ograniczenia (`allowed_tools`).
function deniedTools(denials) {
  if (!Array.isArray(denials)) return [];
  return [...new Set(denials.map((d) => d && d.tool_name).filter((n) => typeof n === 'string' && n))];
}

// Przebieg z odmową kończy się sukcesem, choć zrobił tylko część pracy — Historia ma to mówić.
function deniedNote(tools) {
  return tools.length ? `Zablokowane narzędzia: ${tools.slice(0, 5).join(', ')}.` : '';
}

// Notatka z wyniku (Figma 9a/9b): pierwszy niepusty akapit odpowiedzi, bez znaczników
// Markdownu na początku linii, przycięty do `max` znaków po granicy słowa.
const NOTE_MAX = 280;

function resultNote(text, max = NOTE_MAX) {
  if (!text) return '';
  const paragraph = String(text)
    .split(/\n\s*\n/)
    .map((p) => p.split('\n').map((l) => l.replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*)/, '').trim()).filter(Boolean).join(' '))
    .find((p) => p.length > 0) || '';
  const clean = paragraph.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}

// Markery w odpowiedzi agenta (plan 2.0, #7). Liczy się tylko CAŁA odpowiedź po trim():
// `[[no-update]]` = cichy przebieg, `[[failed: powód]]` = porażka mimo kodu wyjścia 0.
// Modele piszą podróbki (`[NO_UPDATE]`, `(no update)`, `[[]]`) — zwijamy je tylko, gdy
// cała odpowiedź ma kształt markera: w nawiasach i najwyżej 24 znaki (wzór: OpenBot).
// Zwykłe krótkie zdanie („Brak odpowiedzi.”) zostaje raportem.
const QUIET_MARKER_MAX = 24;
const FAILED_MARKER = /^\[\[\s*failed\s*:\s*([\s\S]*?)\s*\]\]$/i;
const BRACKETED = /^[[(<{][\s\S]*[\])>}]$/;

function classifyResult(text) {
  const answer = String(text || '').trim();
  const failed = FAILED_MARKER.exec(answer);
  if (failed) return { kind: 'failed', reason: failed[1] || 'Agent zgłosił porażkę bez powodu' };
  if (answer.length <= QUIET_MARKER_MAX && BRACKETED.test(answer)) return { kind: 'quiet' };
  return { kind: 'normal' };
}

module.exports = { parseStreamJson, deniedNote, resultNote, classifyResult, NOTE_MAX, QUIET_MARKER_MAX };
