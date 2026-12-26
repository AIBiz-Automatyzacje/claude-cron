const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
// fast-check 5: fc.assert zwraca Promise — bez await porażka wypada po końcu testu.


// [Własność] Picker kolejki (pickEligibleRuns) i computeMissedJobs na losowych danych.
// Testy przykładowe w scheduler.test.js pokazują pojedyncze reguły; tu sprawdzamy, że
// żadna kombinacja kolejki, aktywnych runów, blokad i limitu nie łamie niezmienników
// R1/R2/R4/R5 naraz.

const scheduler = require('./scheduler');

const { pickEligibleRuns, computeMissedJobs, classifyJob, resolveMaxConcurrent } = scheduler;

// Mała pula nazw, żeby kolizje skill/command/lock_group zdarzały się często.
const name = fc.constantFrom('', ' ', 'a', 'b', 'c');

const scenario = fc
  .record({
    jobCount: fc.integer({ min: 1, max: 8 }),
    maxConcurrent: fc.oneof(fc.integer({ min: -2, max: 6 }), fc.constant('śmieć'), fc.constant(undefined)),
  })
  .chain(({ jobCount, maxConcurrent }) => {
    const jobId = fc.integer({ min: 1, max: jobCount });
    return fc.record({
      maxConcurrent: fc.constant(maxConcurrent),
      jobs: fc.array(
        fc.record({ skill_name: name, command: name, lock_group: name }),
        { minLength: jobCount, maxLength: jobCount },
      ),
      durations: fc.array(fc.array(fc.integer({ min: 0, max: 200_000 }), { maxLength: 5 }), {
        minLength: jobCount,
        maxLength: jobCount,
      }),
      // job_id spoza puli = job skasowany między odczytami.
      queued: fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { maxLength: 12 }).chain((ids) =>
        fc.tuple(...ids.map((id) => fc.record({ id: fc.constant(id), job_id: fc.oneof(jobId, fc.constant(99)) }))),
      ),
      active: fc.uniqueArray(jobId, { maxLength: 4 }),
      finalizing: fc.uniqueArray(jobId, { maxLength: 2 }),
    });
  })
  .map((s) => {
    const jobsById = {};
    const durationsByJob = {};
    s.jobs.forEach((j, i) => {
      jobsById[i + 1] = { id: i + 1, ...j };
      durationsByJob[i + 1] = s.durations[i];
    });
    return {
      queued: s.queued,
      jobsById,
      durationsByJob,
      activeRuns: s.active.map((jobId) => ({ jobId })),
      finalizingJobIds: s.finalizing,
      maxConcurrent: s.maxConcurrent,
    };
  });

function keysOf(job) {
  if (!job) return [];
  return [
    job.skill_name.trim() && `skill:${job.skill_name.trim()}`,
    job.command.trim() && `command:${job.command.trim()}`,
    job.lock_group.trim() && `lock:${job.lock_group.trim()}`,
  ].filter(Boolean);
}

test('[Własność] picker nie przekracza limitu ani rezerwy dla krótkich', async () => {
  await fc.assert(
    fc.property(scenario, (input) => {
      const picked = pickEligibleRuns(input);
      const limit = resolveMaxConcurrent(input.maxConcurrent);
      const longLimit = Math.max(1, limit - 1);
      const isLong = (jobId) =>
        !input.jobsById[jobId] || classifyJob(input.durationsByJob[jobId] || []) === 'long';

      const total = input.activeRuns.length + picked.length;
      // Aktywnych może być więcej niż limit (limit zmniejszony w trakcie) — wtedy nic nie dobieramy.
      if (input.activeRuns.length >= limit) assert.equal(picked.length, 0);
      else assert.ok(total <= limit);

      const activeLong = input.activeRuns.filter((r) => isLong(r.jobId)).length;
      const pickedLong = picked.filter((r) => isLong(r.job_id)).length;
      if (pickedLong > 0) assert.ok(activeLong + pickedLong <= longLimit);
    }),
  );
});

test('[Własność] picker: najwyżej jeden run joba i żadnej kolizji blokad', async () => {
  await fc.assert(
    fc.property(scenario, (input) => {
      const picked = pickEligibleRuns(input);
      const busyJobs = new Set([...input.activeRuns.map((r) => r.jobId), ...input.finalizingJobIds]);
      const busyKeys = new Set(input.activeRuns.flatMap((r) => keysOf(input.jobsById[r.jobId])));

      for (const run of picked) {
        assert.ok(!busyJobs.has(run.job_id), `job ${run.job_id} już biegnie`);
        busyJobs.add(run.job_id);
        for (const key of keysOf(input.jobsById[run.job_id])) {
          assert.ok(!busyKeys.has(key), `kolizja blokady ${key}`);
          busyKeys.add(key);
        }
      }
    }),
  );
});

test('[Własność] picker wybiera podzbiór kolejki w kolejności id i nie zależy od jej porządku', async () => {
  await fc.assert(
    fc.property(scenario, fc.integer(), (input, seed) => {
      const picked = pickEligibleRuns(input);
      const queuedIds = new Set(input.queued.map((r) => r.id));
      assert.ok(picked.every((r) => queuedIds.has(r.id)));
      for (let i = 1; i < picked.length; i++) assert.ok(picked[i - 1].id < picked[i].id);

      // Kontrakt funkcji: wynik nie zależy od ORDER BY po stronie wołającego.
      const shuffled = [...input.queued].sort((a, b) => ((a.id * 31 + seed) % 7) - ((b.id * 31 + seed) % 7));
      assert.deepEqual(pickEligibleRuns({ ...input, queued: shuffled }), picked);
    }),
  );
});

test('[Własność] picker jest zachłanny: pominięty run naprawdę nie mógł wystartować', async () => {
  await fc.assert(
    fc.property(scenario, (input) => {
      const picked = pickEligibleRuns(input);
      const pickedIds = new Set(picked.map((r) => r.id));
      const limit = resolveMaxConcurrent(input.maxConcurrent);
      // Gdy jest wolny slot, każdy pominięty run musi mieć powód: zajęty job, blokada
      // albo brak miejsca dla długich. Dołożenie go do aktywnych nic nie zmienia —
      // sprawdzamy to, puszczając picker z wybranymi jako aktywnymi.
      if (input.activeRuns.length + picked.length >= limit) return;
      const rest = input.queued.filter((r) => !pickedIds.has(r.id));
      const again = pickEligibleRuns({
        ...input,
        queued: rest,
        activeRuns: [...input.activeRuns, ...picked.map((r) => ({ jobId: r.job_id }))],
      });
      assert.deepEqual(again, []);
    }),
  );
});

test('[Własność] computeMissedJobs: tylko włączone z run_on_wake, a brak przerwy = nic zaległego', async () => {
  const cronExpr = fc.constantFrom('*/5 * * * *', '0 8 * * *', '30 2 * * 1,3,5', '0 * * * *', 'zły cron', '0 0 1 1 *');
  const job = fc.record({
    id: fc.integer({ min: 1, max: 1000 }),
    enabled: fc.boolean(),
    run_on_wake: fc.boolean(),
    cron_expr: cronExpr,
  });
  const base = Date.UTC(2026, 0, 1);
  await fc.assert(
    fc.property(
      fc.array(job, { maxLength: 8 }),
      fc.integer({ min: 0, max: 400 * 24 * 60 }),
      fc.integer({ min: 0, max: 3 * 24 * 60 }),
      (jobs, startMin, gapMin) => {
        const lastActive = new Date(base + startMin * 60_000);
        const now = new Date(lastActive.getTime() + gapMin * 60_000);
        const missed = computeMissedJobs(jobs, lastActive, now, 'Europe/Warsaw');
        const eligible = new Set(jobs.filter((j) => j.enabled && j.run_on_wake).map((j) => j.id));
        assert.ok(missed.every((id) => eligible.has(id)));
        assert.deepEqual(computeMissedJobs(jobs, lastActive, lastActive, 'Europe/Warsaw'), []);
        // Dłuższa przerwa nie może zmniejszyć zbioru zaległych (monotoniczność).
        const later = new Date(now.getTime() + 60 * 60_000);
        const missedLater = new Set(computeMissedJobs(jobs, lastActive, later, 'Europe/Warsaw'));
        assert.ok(missed.every((id) => missedLater.has(id)));
      },
    ),
  );
});

// Kontrprzykład z testu wyżej (seed 1240070299): powtórzona godzina przy cofnięciu zegara.
test('computeMissedJobs: cofnięcie zegara jesienią nie robi zaległych z terminów już minionych', () => {
  const job = { id: 1, enabled: true, run_on_wake: true, cron_expr: '*/5 * * * *' };
  for (const minute of [0, 1, 30, 54]) {
    const at = new Date(Date.UTC(2026, 9, 25, 1, minute));
    assert.deepEqual(computeMissedJobs([job], at, at, 'Europe/Warsaw'), []);
  }
});
