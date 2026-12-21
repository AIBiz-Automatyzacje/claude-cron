// Rutyny (jobs): lista, tworzenie, edycja, usuwanie, ręczne uruchomienie, webhook.

const { randomUUID } = require('node:crypto');
const db = require('../lib/db');
const scheduler = require('../lib/scheduler');
const { createTermCron } = require('../lib/cron-terms');
const { validateJobOptions } = require('../lib/job-options');
const { NOT_HANDLED, json, error, parseBody } = require('./http');

// Zły cron zapisany po cichu to rutyna, która wygląda na włączoną i nigdy nie rusza.
// Zwraca komunikat błędu albo null. Pusty harmonogram = rutyna na żądanie.
function validateCron(expr) {
  if (expr === undefined || expr === null || expr === '') return null;
  try {
    if (typeof expr !== 'string') throw new Error('oczekiwano tekstu');
    createTermCron(expr);
    return null;
  } catch (err) {
    return `cron_expr: nieprawidłowy harmonogram „${expr}” (${err.message})`;
  }
}

async function handle(req, res, { method, path: urlPath, segments, params }, ctx) {
  // GET /api/jobs
  if (method === 'GET' && urlPath === '/api/jobs') {
    const jobs = db.getAllJobs();
    // Enrich with next_run
    const enriched = jobs.map(j => ({
      ...j,
      next_run: scheduler.getNextRun(j.id),
    }));
    return json(res, enriched);
  }

  // POST /api/jobs
  if (method === 'POST' && urlPath === '/api/jobs') {
    const body = await parseBody(req);
    if (!body.name) {
      return error(res, 'name is required');
    }
    const jobType = body.job_type || 'claude';
    if (jobType === 'script') {
      if (!body.command) return error(res, 'command is required for script jobs');
    } else if (!body.skill_name && !body.arguments) {
      return error(res, 'skill_name or arguments (prompt) is required');
    }
    const options = validateJobOptions(body);
    if (!options.ok) return error(res, options.error);
    const cronError = validateCron(body.cron_expr);
    if (cronError) return error(res, cronError);
    const job = db.createJob({ ...body, ...options.fields });
    scheduler.scheduleJob(job);
    // next_run jak w GET/PUT — bez tego klient musiałby dopytać drugim zapytaniem.
    return json(res, { ...job, next_run: scheduler.getNextRun(job.id) }, 201);
  }

  // Routes with :id — /api/jobs/:id
  if (segments[0] === 'api' && segments[1] === 'jobs' && segments[2]) {
    const id = parseInt(segments[2], 10);
    if (isNaN(id)) return error(res, 'Invalid job ID');

    // POST /api/jobs/:id/trigger
    if (method === 'POST' && segments[3] === 'trigger') {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      const run = scheduler.enqueueJob(id, 'manual');
      return json(res, run);
    }

    // POST /api/jobs/:id/webhook — generate/regenerate webhook token
    if (method === 'POST' && segments[3] === 'webhook') {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      const token = randomUUID();
      const updated = db.setWebhookToken(id, token);
      return json(res, updated);
    }

    // DELETE /api/jobs/:id/webhook — remove webhook token
    if (method === 'DELETE' && segments[3] === 'webhook') {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      const updated = db.clearWebhookToken(id);
      return json(res, updated);
    }

    // POST /api/jobs/:id/toggle
    if (method === 'POST' && segments[3] === 'toggle') {
      const job = db.toggleJob(id);
      if (!job) return error(res, 'Job not found', 404);
      scheduler.scheduleJob(job);
      return json(res, { ...job, next_run: scheduler.getNextRun(job.id) });
    }

    // GET /api/jobs/:id
    if (method === 'GET' && !segments[3]) {
      const job = db.getJob(id);
      if (!job) return error(res, 'Job not found', 404);
      return json(res, { ...job, next_run: scheduler.getNextRun(job.id) });
    }

    // PUT /api/jobs/:id
    if (method === 'PUT' && !segments[3]) {
      const body = await parseBody(req);
      const options = validateJobOptions(body);
      if (!options.ok) return error(res, options.error);
      const cronError = validateCron(body.cron_expr);
      if (cronError) return error(res, cronError);
      const job = db.updateJob(id, { ...body, ...options.fields });
      if (!job) return error(res, 'Job not found', 404);
      scheduler.scheduleJob(job);
      return json(res, { ...job, next_run: scheduler.getNextRun(job.id) });
    }

    // DELETE /api/jobs/:id
    if (method === 'DELETE' && !segments[3]) {
      scheduler.unscheduleJob(id);
      db.deleteJob(id);
      return json(res, { ok: true });
    }
  }

  return NOT_HANDLED;
}

module.exports = { handle };
