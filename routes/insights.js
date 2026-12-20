// Dane ekranów Launchera z kroku 4: Użycie i Harmonogram. Tylko odczyt.

const { parseDayKey, addDays } = require('../lib/local-day');
const { getUsage, parseUsageDays, USAGE_DAYS_MAX } = require('../lib/usage');
const { getScheduleMonth, getScheduleDay, RANGE_DAYS_MAX } = require('../lib/schedule-calendar');
const { NOT_HANDLED, json, error, parseJobIdParam } = require('./http');

// Strefa schedulera (scheduleJob) — plan w kalendarzu musi trafiać w te same minuty.
const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

async function handle(req, res, { method, path: urlPath, params }) {
  if (method !== 'GET') return NOT_HANDLED;

  // GET /api/usage?days=N (1–90, domyślnie 14)
  if (urlPath === '/api/usage') {
    const days = parseUsageDays(params.get('days'));
    if (days === null) return error(res, `days: oczekiwano liczby 1–${USAGE_DAYS_MAX}`);
    return json(res, getUsage({ days }));
  }

  // GET /api/schedule?from=YYYY-MM-DD&to=YYYY-MM-DD&job_id= — najwyżej 42 dni
  if (urlPath === '/api/schedule') {
    const from = parseDayKey(params.get('from'));
    const to = parseDayKey(params.get('to'));
    if (!from || !to || to < from) return error(res, 'from/to: oczekiwano dat YYYY-MM-DD, from ≤ to');
    if (addDays(from, RANGE_DAYS_MAX) <= to) return error(res, `Zakres najwyżej ${RANGE_DAYS_MAX} dni`);
    const jobId = parseJobIdParam(params);
    if (jobId === null) return error(res, 'Invalid job ID');
    return json(res, getScheduleMonth({ from, to, jobId, timezone: timezone() }));
  }

  // GET /api/schedule/day?date=YYYY-MM-DD&job_id= — panel dnia (przebiegi + plan)
  if (urlPath === '/api/schedule/day') {
    const day = parseDayKey(params.get('date'));
    if (!day) return error(res, 'date: oczekiwano daty YYYY-MM-DD');
    const jobId = parseJobIdParam(params);
    if (jobId === null) return error(res, 'Invalid job ID');
    return json(res, getScheduleDay({ day, jobId, timezone: timezone() }));
  }

  return NOT_HANDLED;
}

module.exports = { handle };
