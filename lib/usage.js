// Ekran Użycie (Figma v3, ramka 3): tokeny dziennie, sumy i podział na rutyny. Bez
// dolarów — przy subskrypcji koszt API nie jest rachunkiem (ustalenie #12 planu 2.0).
// Wejście = tokeny czytane przez model razem z cache (odczyt i zapis).

const db = require('./db');
const runHolds = require('./run-holds');
const { dayKey, addDays, dayKeys } = require('./local-day');

const USAGE_DAYS_MAX = 90;
const INPUT_SQL = 'COALESCE(r.input_tokens,0) + COALESCE(r.cache_read_tokens,0) + COALESCE(r.cache_write_tokens,0)';
// Przebiegi w kolejce i trwające nie mają jeszcze tokenów ani czasu — nie liczymy ich.
// Pominięte (#10) nie ruszyły wcale, więc nie są przebiegami w liczniku Użycia.
const FINISHED_SQL = "r.status NOT IN ('queued', 'running', 'skipped')";
const DAY_SQL = "date(COALESCE(r.started_at, r.queued_at), 'localtime')";

function parseUsageDays(raw) {
  if (raw === null || raw === undefined || raw === '') return 14;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= USAGE_DAYS_MAX ? n : null;
}

function dailyRows(fromKey) {
  return db.getDb().prepare(`
    SELECT ${DAY_SQL} AS day, COUNT(*) AS runs,
      COALESCE(SUM(${INPUT_SQL}), 0) AS input, COALESCE(SUM(r.output_tokens), 0) AS output
    FROM runs r WHERE ${FINISHED_SQL} AND ${DAY_SQL} >= ?
    GROUP BY day
  `).all(fromKey);
}

function jobRows(fromKey) {
  // Model: ostatni zapisany w przebiegu (CLI podaje pełną nazwę), inaczej ten z rutyny.
  return db.getDb().prepare(`
    SELECT r.job_id AS job_id, j.name AS name, COALESCE(j.job_type, 'claude') AS job_type,
      COUNT(*) AS runs, COALESCE(SUM(${INPUT_SQL}), 0) AS input, COALESCE(SUM(r.output_tokens), 0) AS output,
      SUM(CASE WHEN r.input_tokens IS NOT NULL OR r.output_tokens IS NOT NULL THEN 1 ELSE 0 END) AS with_tokens,
      COALESCE((SELECT r2.model FROM runs r2 WHERE r2.job_id = r.job_id AND r2.model <> '' ORDER BY r2.id DESC LIMIT 1), j.model, '') AS model
    FROM runs r LEFT JOIN jobs j ON j.id = r.job_id
    WHERE ${FINISHED_SQL} AND ${DAY_SQL} >= ?
    GROUP BY r.job_id
  `).all(fromKey);
}

function averageDurationMs(fromKey) {
  const row = db.getDb().prepare(`
    SELECT AVG((julianday(r.finished_at) - julianday(r.started_at)) * 86400000) AS ms
    FROM runs r WHERE ${FINISHED_SQL} AND r.started_at IS NOT NULL AND r.finished_at IS NOT NULL AND ${DAY_SQL} >= ?
  `).get(fromKey);
  return row && row.ms !== null ? Math.round(row.ms) : null;
}

function getUsage({ days, now = new Date() }) {
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const from = addDays(to, -(days - 1));
  const fromKey = dayKey(from);
  const byDay = new Map(dailyRows(fromKey).map((row) => [row.day, row]));
  const daily = dayKeys(from, to).map((date) => {
    const row = byDay.get(date);
    return { date, runs: row ? row.runs : 0, input: row ? row.input : 0, output: row ? row.output : 0 };
  });
  const jobs = jobRows(fromKey)
    .map((row) => ({
      job_id: row.job_id, name: row.name || `#${row.job_id}`, job_type: row.job_type, model: row.model,
      runs: row.runs, input: row.input, output: row.output, has_tokens: row.with_tokens > 0,
    }))
    .sort((a, b) => (b.input + b.output) - (a.input + a.output) || b.runs - a.runs);
  const today = daily[daily.length - 1];
  return {
    days, from: fromKey, to: dayKey(to),
    totals: {
      today_tokens: today.input + today.output,
      period_tokens: daily.reduce((sum, d) => sum + d.input + d.output, 0),
      runs: daily.reduce((sum, d) => sum + d.runs, 0),
      avg_duration_ms: averageDurationMs(fromKey),
    },
    daily,
    jobs,
    limits: describeLimits(runHolds.getLimits()),
    hold: runHolds.getHold(now),
  };
}

// Okna limitu konta jako lista (ostatni odczyt z przebiegów, #15). null = brak odczytu.
function describeLimits(stored) {
  if (!stored || !stored.windows) return null;
  return {
    read_at: stored.read_at,
    windows: Object.entries(stored.windows).map(([type, w]) => ({ type, ...w })),
  };
}

module.exports = { getUsage, parseUsageDays, USAGE_DAYS_MAX };
