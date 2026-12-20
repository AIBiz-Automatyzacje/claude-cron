// Ekran Harmonogram (Figma v3, ramki 2a/2b): miesiąc z liczbą przebiegów na dzień, plan
// na przyszłość z cronów i panel dnia. Przeszłość = przebiegi z bazy, przyszłość = plan.

const { Cron } = require('croner');
const db = require('./db');
const { dayKey, addDays, dayKeys } = require('./local-day');

// Kalendarz pokazuje najwyżej 6 tygodni; więcej to już nie ekran, tylko eksport.
const RANGE_DAYS_MAX = 42;
// Bezpiecznik planu: rutyna „co minutę” przez 6 tygodni to ~60 tys. terminów.
const PLANNED_PER_JOB_MAX = 70000;
const FAILED = new Set(['failed', 'timeout']);

// Pure: liczba zaplanowanych terminów per dzień dla włączonych rutyn z cronem, od `now`
// (przeszłości nie planujemy) do końca dnia `to`. Zwraca Map(dayKey → n) i listę
// terminów, gdy `collect` (panel jednego dnia).
function plannedRuns(jobs, { from, to, now, timezone, collect = false }) {
  const counts = new Map();
  const items = [];
  const start = from > now ? from : now;
  const end = addDays(to, 1);
  for (const job of jobs) {
    if (!job.enabled || !job.cron_expr) continue;
    let cron;
    try { cron = new Cron(job.cron_expr, { timezone }); } catch { continue; }
    let at = cron.nextRun(new Date(start.getTime() - 1));
    for (let i = 0; at && at < end && i < PLANNED_PER_JOB_MAX; i++) {
      const key = dayKey(at);
      counts.set(key, (counts.get(key) || 0) + 1);
      if (collect) items.push({ job_id: job.id, name: job.name, at: at.toISOString() });
      at = cron.nextRun(at);
    }
  }
  items.sort((a, b) => a.at.localeCompare(b.at));
  return { counts, items };
}

const DAY_SQL = "date(COALESCE(r.started_at, r.queued_at), 'localtime')";

function runCounts(fromKey, toKey, jobId) {
  const params = [fromKey, toKey];
  let jobSql = '';
  if (jobId) { jobSql = 'AND r.job_id = ?'; params.push(jobId); }
  return db.getDb().prepare(`
    SELECT ${DAY_SQL} AS day, r.status AS status, COUNT(*) AS n FROM runs r
    WHERE ${DAY_SQL} BETWEEN ? AND ? ${jobSql}
    GROUP BY day, r.status
  `).all(...params);
}

function filteredJobs(jobId) {
  const jobs = db.getAllJobs();
  return jobId ? jobs.filter((j) => j.id === jobId) : jobs;
}

function getScheduleMonth({ from, to, jobId, now = new Date(), timezone }) {
  const byDay = new Map();
  for (const row of runCounts(dayKey(from), dayKey(to), jobId)) {
    const entry = byDay.get(row.day) || { runs: 0, failed: 0, by_status: {} };
    entry.runs += row.n;
    if (FAILED.has(row.status)) entry.failed += row.n;
    entry.by_status[row.status] = row.n;
    byDay.set(row.day, entry);
  }
  const { counts } = plannedRuns(filteredJobs(jobId), { from, to, now, timezone });
  return {
    from: dayKey(from),
    to: dayKey(to),
    days: dayKeys(from, to).map((date) => ({
      date,
      ...(byDay.get(date) || { runs: 0, failed: 0, by_status: {} }),
      planned: counts.get(date) || 0,
    })),
  };
}

function getScheduleDay({ day, jobId, now = new Date(), timezone }) {
  const params = [dayKey(day)];
  let jobSql = '';
  if (jobId) { jobSql = 'AND r.job_id = ?'; params.push(jobId); }
  const runs = db.getDb().prepare(`
    SELECT r.id, r.job_id, j.name AS job_name, r.status, r.trigger_type, r.queued_at, r.started_at,
      r.finished_at, r.error_msg, r.result_note, r.model
    FROM runs r LEFT JOIN jobs j ON j.id = r.job_id
    WHERE ${DAY_SQL} = ? ${jobSql}
    ORDER BY COALESCE(r.started_at, r.queued_at) ASC, r.id ASC
  `).all(...params);
  const { items } = plannedRuns(filteredJobs(jobId), { from: day, to: day, now, timezone, collect: true });
  return { date: dayKey(day), runs, planned: items };
}

module.exports = { plannedRuns, getScheduleMonth, getScheduleDay, RANGE_DAYS_MAX };
