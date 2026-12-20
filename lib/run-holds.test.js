const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const db = require('./db');
const holds = require('./run-holds');

before(() => { db.setDbPath(':memory:'); db.getDb(); });
after(() => db.close());
beforeEach(() => { holds.clearHold(); db.setState(holds.LIMITS_STATE_KEY, ''); });

const NOW = new Date('2026-12-20T12:30:00Z');
const at = (iso) => new Date(iso);

test('setHold: trwa do najpóźniejszego resetu, since z pierwszego trafienia; po until nieaktywne', () => {
  holds.setHold({ until: at('2026-12-20T14:00:00Z'), now: NOW });
  holds.setHold({ until: at('2026-12-20T13:00:00Z'), now: at('2026-12-20T12:40:00Z') });
  assert.deepEqual(holds.getHold(NOW), { since: NOW.toISOString(), until: '2026-12-20T14:00:00.000Z' });
  assert.equal(holds.getHold(at('2026-12-20T14:00:01Z')), null);
});

test('releaseOnProof: tylko udany przebieg rozpoczęty po wstrzymaniu zwalnia', () => {
  holds.setHold({ until: at('2026-12-20T14:00:00Z'), now: NOW });
  const later = at('2026-12-20T12:45:00Z');
  assert.equal(holds.releaseOnProof({ started_at: '2026-12-20T12:00:00Z' }, 'success', later), false);
  assert.equal(holds.releaseOnProof({ started_at: '2026-12-20T12:40:00Z' }, 'failed', later), false);
  assert.ok(holds.getHold(later));
  assert.equal(holds.releaseOnProof({ started_at: '2026-12-20T12:40:00Z' }, 'success', later), true);
  assert.equal(holds.getHold(later), null);
});

test('gateQueue: ręczne i skrypty przechodzą, skip pomija, wait czeka jednym przebiegiem na rutynę', () => {
  const hold = { since: NOW.toISOString(), until: new Date(2026, 11, 20, 15, 0).toISOString() };
  const jobsById = { 1: { id: 1, limit_policy: '' }, 2: { id: 2, limit_policy: 'skip' }, 3: { id: 3, job_type: 'script' } };
  const queued = [
    { id: 10, job_id: 1, trigger_type: 'scheduled' },
    { id: 11, job_id: 1, trigger_type: 'webhook' },
    { id: 12, job_id: 2, trigger_type: 'scheduled' },
    { id: 13, job_id: 3, trigger_type: 'scheduled' },
    { id: 14, job_id: 1, trigger_type: 'manual' },
  ];
  const { waiting, skip } = holds.gateQueue(queued, jobsById, hold);
  assert.deepEqual([...waiting], [10]);
  assert.deepEqual(skip.map((s) => [s.run.id, s.reason]), [
    [11, 'Pominięty: rutyna już czeka na limit konta do 15:00'],
    [12, 'Pominięty: limit konta do 15:00'],
  ]);
  assert.deepEqual(holds.gateQueue(queued, jobsById, null), { waiting: new Set(), skip: [] });
});

test('gateQueue [Własność]: każdy przebieg najwyżej w jednym zbiorze, ręczne nigdy zatrzymane, ≤1 czekający na rutynę', async () => {
  const hold = { since: NOW.toISOString(), until: '2026-12-20T15:00:00Z' };
  const runArb = fc.record({ job_id: fc.integer({ min: 1, max: 4 }), trigger_type: fc.constantFrom('scheduled', 'webhook', 'manual', 'wake') });
  await fc.assert(fc.property(fc.array(runArb, { maxLength: 30 }), fc.array(fc.constantFrom('', 'skip', 'script'), { minLength: 4, maxLength: 4 }), (runs, kinds) => {
    const queued = runs.map((r, i) => ({ ...r, id: i + 1 }));
    const jobsById = Object.fromEntries(kinds.map((k, i) => [i + 1, k === 'script' ? { id: i + 1, job_type: 'script' } : { id: i + 1, limit_policy: k }]));
    const { waiting, skip } = holds.gateQueue(queued, jobsById, hold);
    const skipped = new Set(skip.map((s) => s.run.id));
    for (const id of waiting) assert.ok(!skipped.has(id));
    for (const run of queued.filter((r) => r.trigger_type === 'manual')) assert.ok(!waiting.has(run.id) && !skipped.has(run.id));
    const perJob = new Map();
    for (const id of waiting) { const j = queued[id - 1].job_id; perJob.set(j, (perJob.get(j) || 0) + 1); }
    for (const n of perJob.values()) assert.equal(n, 1);
  }));
});

test('recordLimits/getLimits: scalanie odczytów w state', () => {
  holds.recordLimits([{ rateLimitType: 'five_hour', status: 'allowed', utilization: 0.5 }], NOW);
  holds.recordLimits([], NOW);
  assert.deepEqual(holds.getLimits(), { read_at: NOW.toISOString(), windows: { five_hour: { status: 'allowed', percent: 50, resets_at: null } } });
});
