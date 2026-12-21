const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const db = require('./db');
const idle = require('./idle-update');

before(() => { db.setDbPath(':memory:'); db.getDb(); });
after(() => db.close());
beforeEach(() => db.setState('restart_hold', ''));

const AVAILABLE = { can_update: true, relation: 'ahead', remote_revision: 'abc1234' };
const IDLE = { phase: 'idle', since: null };

test('decideIdleStep: aktualizacja i przerwa → start; przebieg trwa → czekanie; brak aktualizacji → nic', () => {
  assert.deepEqual(idle.decideIdleStep({ state: IDLE, info: AVAILABLE, runningCount: 0, now: 0 }), { action: 'update', revision: 'abc1234' });
  assert.deepEqual(idle.decideIdleStep({ state: IDLE, info: AVAILABLE, runningCount: 2, now: 0 }), { action: 'wait', revision: 'abc1234' });
  assert.deepEqual(idle.decideIdleStep({ state: IDLE, info: { can_update: false }, runningCount: 0, now: 0 }), { action: 'none' });
  assert.deepEqual(idle.decideIdleStep({ state: IDLE, info: null, runningCount: 0, now: 0 }), { action: 'none' });
});

test('decideIdleStep: sam instaluje tylko wersję na pewno nowszą (nigdy cofnięcie bety do stable)', () => {
  for (const relation of ['behind', 'diverged', null, undefined]) {
    assert.deepEqual(idle.decideIdleStep({ state: IDLE, info: { ...AVAILABLE, relation }, runningCount: 0, now: 0 }), { action: 'none' });
  }
});

test('createIdleUpdater: instalator padł, proces żyje → powrót do idle, znacznik zdjęty, następne sprawdzenie próbuje znowu', async () => {
  let inProgress = true;
  let starts = 0;
  const runner = idle.createIdleUpdater({
    check: async () => AVAILABLE, start: () => { starts++; return { ok: true }; },
    runningCount: () => 0, isInProgress: () => inProgress, log: () => {},
  });
  await runner.tick({ withCheck: true });
  await runner.tick({ withCheck: false });
  assert.equal(runner.status().phase, 'restarting');
  inProgress = false;
  await runner.tick({ withCheck: false });
  assert.equal(runner.status().phase, 'idle');
  assert.match(runner.status().last_error, /nie powiodła/);
  assert.equal(idle.readRestartHold(), null);
  await runner.tick({ withCheck: true });
  assert.equal(starts, 2);
});

test('decideIdleStep: w czekaniu przerwa startuje, 10 minut bez przerwy → rezygnacja', () => {
  const waiting = { phase: 'waiting', since: 0, revision: 'abc1234' };
  assert.deepEqual(idle.decideIdleStep({ state: waiting, info: null, runningCount: 0, now: 60_000 }), { action: 'update', revision: 'abc1234' });
  assert.deepEqual(idle.decideIdleStep({ state: waiting, info: null, runningCount: 1, now: 9 * 60_000 }), { action: 'none' });
  assert.deepEqual(idle.decideIdleStep({ state: waiting, info: null, runningCount: 1, now: 10 * 60_000 }), { action: 'give-up' });
});

test('decideIdleStep [Własność]: nigdy nie startuje aktualizacji, gdy trwa przebieg', async () => {
  const phase = fc.constantFrom('idle', 'waiting', 'gave_up', 'restarting');
  await fc.assert(fc.property(phase, fc.nat(), fc.integer({ min: 1, max: 20 }), fc.boolean(), (p, now, running, canUpdate) => {
    const step = idle.decideIdleStep({ state: { phase: p, since: 0, revision: 'r' }, info: { can_update: canUpdate, relation: 'ahead', remote_revision: 'r' }, runningCount: running, now });
    assert.notEqual(step.action, 'update');
  }));
});

test('createIdleUpdater: czeka bez wstrzymywania, startuje w przerwie ze znacznikiem restartu', async () => {
  // Arrange
  let running = 1;
  let clock = 0;
  const starts = [];
  const runner = idle.createIdleUpdater({
    check: async () => AVAILABLE,
    start: (args) => { starts.push({ ...args, hold: idle.readRestartHold() }); return { ok: true }; },
    runningCount: () => running,
    now: () => clock,
    log: () => {},
  });

  // Act + Assert — przebieg trwa: czekanie, nic nie startuje
  await runner.tick({ withCheck: true });
  assert.equal(runner.status().phase, 'waiting');
  assert.equal(starts.length, 0);
  // przerwa po minucie: start z rewizją ze sprawdzenia i znacznikiem zapisanym PRZED startem
  running = 0;
  clock = 60_000;
  await runner.tick({ withCheck: false });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].revision, 'abc1234');
  assert.ok(starts[0].hold && starts[0].hold.since);
  assert.equal(runner.status().phase, 'restarting');
});

test('createIdleUpdater: nieudany start zdejmuje znacznik i zapisuje błąd', async () => {
  const runner = idle.createIdleUpdater({
    check: async () => AVAILABLE,
    start: () => ({ ok: false, error: 'brak sieci' }),
    runningCount: () => 0,
    log: () => {},
  });
  await runner.tick({ withCheck: true });
  assert.equal(runner.status().phase, 'idle');
  assert.equal(runner.status().last_error, 'brak sieci');
  assert.equal(idle.readRestartHold(), null);
});

test('createIdleUpdater: pad sprawdzenia nie wywraca automatu', async () => {
  const runner = idle.createIdleUpdater({ check: async () => { throw new Error('GitHub 403'); }, start: () => ({ ok: true }), runningCount: () => 0, log: () => {} });
  await runner.tick({ withCheck: true });
  assert.equal(runner.status().phase, 'idle');
  assert.equal(runner.status().last_error, 'GitHub 403');
});

test('takeRestartHold: krótki restart (≤ 30 min) odpala zaległe, dłuższy nie; znacznik zdjęty', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  idle.markRestart(new Date(now - 5 * 60_000));
  assert.equal(idle.takeRestartHold(now).isShort, true);
  assert.equal(idle.readRestartHold(), null);
  idle.markRestart(new Date(now - 31 * 60_000));
  assert.equal(idle.takeRestartHold(now).isShort, false);
  assert.equal(idle.takeRestartHold(now).hold, null);
});

test('isAutoUpdateEnabled: macOS i Windows tak, Linux (cron serwera) i CLAUDE_CRON_AUTO_UPDATE=0 nie', () => {
  assert.equal(idle.isAutoUpdateEnabled({ platform: 'darwin', env: {} }), true);
  assert.equal(idle.isAutoUpdateEnabled({ platform: 'win32', env: {} }), true);
  assert.equal(idle.isAutoUpdateEnabled({ platform: 'linux', env: {} }), false);
  assert.equal(idle.isAutoUpdateEnabled({ platform: 'darwin', env: { CLAUDE_CRON_AUTO_UPDATE: '0' } }), false);
});
