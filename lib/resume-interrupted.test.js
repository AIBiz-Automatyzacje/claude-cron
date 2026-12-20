const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { selectResumableJobIds, buildResumePrompt, RESUME_NOTE } = require('./resume-interrupted');

const STARTED = '2026-12-20T10:00:00.000Z';

function jobs(overrides = {}) {
  const base = { id: 1, enabled: 1, run_on_wake: 1, job_type: 'claude', updated_at: '2026-12-20 09:00:00' };
  return (id) => (id === 404 ? null : { ...base, id, ...overrides });
}

describe('selectResumableJobIds', () => {
  it('przerwana rutyna z „Uruchom po starcie” dostaje jedną próbę, także przy dwóch przerwanych przebiegach', () => {
    const orphans = [
      { id: 10, job_id: 1, trigger_type: 'scheduled', started_at: STARTED },
      { id: 11, job_id: 1, trigger_type: 'wake', started_at: STARTED },
      { id: 12, job_id: 2, trigger_type: 'retry', started_at: STARTED },
    ];
    assert.deepEqual(selectResumableJobIds(orphans, jobs()), [1, 2]);
  });

  it('bez ponowienia: test ręczny, webhook, ask i przebieg, który sam był ponowieniem', () => {
    const orphans = ['manual', 'webhook', 'ask', 'resume'].map((trigger_type, i) => ({ id: i, job_id: 1, trigger_type, started_at: STARTED }));
    assert.deepEqual(selectResumableJobIds(orphans, jobs()), []);
  });

  it('bez ponowienia: rutyna skryptowa, wyłączona, bez „Uruchom po starcie”, usunięta', () => {
    const run = [{ id: 1, job_id: 1, trigger_type: 'scheduled', started_at: STARTED }];
    assert.deepEqual(selectResumableJobIds(run, jobs({ job_type: 'script' })), []);
    assert.deepEqual(selectResumableJobIds(run, jobs({ enabled: 0 })), []);
    assert.deepEqual(selectResumableJobIds(run, jobs({ run_on_wake: 0 })), []);
    assert.deepEqual(selectResumableJobIds([{ ...run[0], job_id: 404 }], jobs()), []);
  });

  it('rutyna edytowana w trakcie przebiegu (updated_at po starcie) nie jest ponawiana', () => {
    const run = [{ id: 1, job_id: 1, trigger_type: 'scheduled', started_at: STARTED }];
    assert.deepEqual(selectResumableJobIds(run, jobs({ updated_at: '2026-12-20 10:05:00' })), []);
    assert.deepEqual(selectResumableJobIds(run, jobs({ updated_at: '2026-12-20 09:59:59' })), [1]);
  });
});

describe('buildResumePrompt', () => {
  it('dopisuje uwagę o przerwanym przebiegu na końcu promptu', () => {
    assert.equal(buildResumePrompt('/raport tydzień'), `/raport tydzień\n\n${RESUME_NOTE}`);
  });
});
