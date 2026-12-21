// Ekran Harmonogram (Figma v3, ramki 2a/2b): miesiąc z liczbą przebiegów na dzień, plan
// na przyszłość z cronów i panel dnia. Przeszłość = przebiegi z bazy, przyszłość = plan.

const { createTermCron } = require('./cron-terms');
const db = require('./db');
const { dayKey, addDays, dayKeys } = require('./local-day');

// Kalendarz pokazuje najwyżej 6 tygodni; więcej to już nie ekran, tylko eksport.
const RANGE_DAYS_MAX = 42;
// Bezpiecznik planu: rutyna „co sekundę” to 86 tys. terminów w jednym dniu.
const PLANNED_PER_JOB_MAX = 100_000;
const DAY_MS = 24 * 60 * 60_000;
const FAILED = new Set(['failed', 'timeout']);
// To nie są wykonane przebiegi: pominięty nie ruszył, a czekający dopiero ruszy.
const NOT_RUN = new Set(['skipped', 'queued']);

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
    try { cron = createTermCron(job.cron_expr, timezone); } catch { continue; }
    // Godziny odpaleń nie zależą od daty, więc pełny dzień bez zmiany czasu liczymy raz
    // i przeskakujemy — inaczej rutyna co minutę to 60 tys. kroków na każde otwarcie ekranu.
    let fullDayCount = 0;
    let at = cron.nextRun(new Date(start.getTime() - 1));
    for (let i = 0; at && at < end && i < PLANNED_PER_JOB_MAX; i++) {
      const dayStart = new Date(at.getFullYear(), at.getMonth(), at.getDate());
      const dayEnd = addDays(dayStart, 1);
      const isFullDay = dayStart >= start && dayEnd - dayStart === DAY_MS;
      const key = dayKey(at);
      if (isFullDay && fullDayCount && !collect) {
        counts.set(key, (counts.get(key) || 0) + fullDayCount);
        at = cron.nextRun(new Date(dayEnd.getTime() - 1));
        continue;
      }
      let n = 0;
      for (; at && at < dayEnd && n < PLANNED_PER_JOB_MAX; n++) {
        if (collect) items.push({ job_id: job.id, name: job.name, at: at.toISOString() });
        at = cron.nextRun(at);
      }
      counts.set(key, (counts.get(key) || 0) + n);
      if (isFullDay) fullDayCount = n;
    }
  }
  items.sort((a, b) => a.at.localeCompare(b.at));
  return { counts, items };
}

const DAY_SQL = "date(COALESCE(r.started_at, r.queued_at), 'localtime')";

// Bez wybranej rutyny kalendarz pomija rutynowe (routine=1) tak samo jak Historia: skrzynka
// co minutę dokładałaby 1440 przebiegów do każdego dnia i zasłaniała całą resztę.
const JOB_SQL = "AND NOT (COALESCE(j.routine, 0) = 1 AND r.status IN ('success', 'quiet', 'skipped'))";

function runCounts(fromKey, toKey, jobId) {
  return db.getDb().prepare(`
    SELECT ${DAY_SQL} AS day, r.status AS status, COUNT(*) AS n
    FROM runs r LEFT JOIN jobs j ON j.id = r.job_id
    WHERE ${DAY_SQL} BETWEEN ? AND ? ${jobId ? 'AND r.job_id = ?' : JOB_SQL}
    GROUP BY day, r.status
  `).all(...(jobId ? [fromKey, toKey, jobId] : [fromKey, toKey]));
}

function filteredJobs(jobId) {
  return db.getAllJobs().filter((j) => (jobId ? j.id === jobId : !j.routine));
}

function getScheduleMonth({ from, to, jobId, now = new Date(), timezone }) {
  const byDay = new Map();
  for (const row of runCounts(dayKey(from), dayKey(to), jobId)) {
    const entry = byDay.get(row.day) || { runs: 0, failed: 0, by_status: {} };
    if (!NOT_RUN.has(row.status)) entry.runs += row.n;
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
  const runs = db.getDb().prepare(`
    SELECT r.id, r.job_id, j.name AS job_name, r.status, r.trigger_type, r.queued_at, r.started_at,
      r.finished_at, r.error_msg, r.result_note, r.model, r.skip_reason, r.skip_count
    FROM runs r LEFT JOIN jobs j ON j.id = r.job_id
    WHERE ${DAY_SQL} = ? ${jobId ? 'AND r.job_id = ?' : JOB_SQL}
    ORDER BY COALESCE(r.started_at, r.queued_at) ASC, r.id ASC
  `).all(...(jobId ? [dayKey(day), jobId] : [dayKey(day)]));
  const { items } = plannedRuns(filteredJobs(jobId), { from: day, to: day, now, timezone, collect: true });
  return { date: dayKey(day), runs, planned: items };
}

module.exports = { plannedRuns, getScheduleMonth, getScheduleDay, RANGE_DAYS_MAX };
