import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isIdle, needsUpdate, pickRef, waitForIdle } from './aktualizuj-serwer.mjs';

describe('needsUpdate', () => {
  it('ten sam commit na gałęzi kanału = bez restartu', () => {
    assert.equal(needsUpdate({ head: 'a', fetched: 'a', branch: 'stable', ref: 'stable' }), false);
  });

  it('nowy commit albo inna gałąź (main → stable) = aktualizacja', () => {
    assert.equal(needsUpdate({ head: 'a', fetched: 'b', branch: 'stable', ref: 'stable' }), true);
    // Powrót z bety na stable: starszy kod na zmigrowanej bazie = nie cofamy.
    assert.equal(needsUpdate({ head: 'b', fetched: 'a', branch: 'beta', ref: 'stable', isOlder: true }), false);
    assert.equal(needsUpdate({ head: 'a', fetched: 'a', branch: 'main', ref: 'stable' }), true);
  });
});

describe('isIdle', () => {
  it('trwający albo zakolejkowany przebieg = nie przerwa; brak serwera = przerwa', () => {
    assert.equal(isIdle({ current_runs: [{ id: 1 }], queue_length: 0 }), false);
    assert.equal(isIdle({ current_runs: [], queue_length: 2 }), false);
    assert.equal(isIdle({ current_runs: [], queue_length: 0 }), true);
    assert.equal(isIdle(null), true);
  });
});

describe('pickRef', () => {
  it('ref z Pulsa, a bez odpowiedzi (Puls 1.x, serwer leży) stable', () => {
    assert.equal(pickRef({ ref: 'beta' }), 'beta');
    assert.equal(pickRef(null), 'stable');
    assert.equal(pickRef({ ref: ' ' }), 'stable');
  });
});

describe('waitForIdle', () => {
  it('czeka, aż przebiegi się skończą', async () => {
    const statuses = [{ current_runs: [{}] }, { current_runs: [{}] }, { current_runs: [] }];
    let t = 0;
    const slept = [];
    const ok = await waitForIdle({
      readStatus: async () => statuses.shift(),
      sleep: async (ms) => { slept.push(ms); t += ms; },
      now: () => t,
      pollMs: 10,
    });
    assert.equal(ok, true);
    assert.deepEqual(slept, [10, 10]);
  });

  it('po limicie rezygnuje (próba następnej nocy), zamiast restartować w trakcie pracy', async () => {
    let t = 0;
    const ok = await waitForIdle({
      readStatus: async () => ({ current_runs: [{}] }),
      sleep: async (ms) => { t += ms; },
      now: () => t,
      maxWaitMs: 100,
      pollMs: 30,
    });
    assert.equal(ok, false);
    assert.ok(t >= 100);
  });
});
