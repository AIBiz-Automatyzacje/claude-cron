const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const ka = require('./keep-awake');

describe('shouldBlockSleep', () => {
  it('always blokuje, off nie, on_ac według zasilania', () => {
    assert.equal(ka.shouldBlockSleep('always', false), true);
    assert.equal(ka.shouldBlockSleep('off', true), false);
    assert.equal(ka.shouldBlockSleep('on_ac', true), true);
    assert.equal(ka.shouldBlockSleep('on_ac', false), false);
  });

  it('on_ac przy nieznanym zasilaniu blokuje (lepiej bateria niż przegapiona rutyna)', () => {
    assert.equal(ka.shouldBlockSleep('on_ac', null), true);
  });
});

describe('normalizeMode', () => {
  it('nieznana albo pusta wartość w state = domyślne on_ac (na baterii tylko świadomie)', () => {
    assert.equal(ka.normalizeMode('on_ac'), 'on_ac');
    assert.equal(ka.normalizeMode('always'), 'always');
    assert.equal(ka.normalizeMode(null), 'on_ac');
    assert.equal(ka.normalizeMode('zawsze'), 'on_ac');
  });
});

describe('parsery zasilania', () => {
  it('pmset -g batt', () => {
    assert.equal(ka.parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 100%"), true);
    assert.equal(ka.parsePmsetBatt("Now drawing from 'Battery Power'\n"), false);
    assert.equal(ka.parsePmsetBatt('cokolwiek'), null);
  });

  it('ACLineStatus', () => {
    assert.equal(ka.parseAcLineStatus(1), true);
    assert.equal(ka.parseAcLineStatus(0), false);
    assert.equal(ka.parseAcLineStatus(255), null);
  });
});

function fakeAdapter(onAc) {
  const calls = [];
  return {
    calls,
    held: false,
    method: () => 'atrapa',
    isHeld() { return this.held; },
    power: { onAc },
    readOnAc() { return this.power.onAc; },
    block() { calls.push('block'); this.held = true; },
    unblock() { calls.push('unblock'); this.held = false; },
  };
}

describe('createKeepAwake', () => {
  it('on_ac: przełącza blokadę przy zmianie zasilania, bez powtórek przy braku zmiany', () => {
    const adapter = fakeAdapter(true);
    const ctl = ka.createKeepAwake({ adapter, readMode: () => 'on_ac', log: () => {} });

    ctl.refresh();
    ctl.refresh();
    adapter.power.onAc = false;
    ctl.refresh();

    assert.deepEqual(adapter.calls, ['block', 'unblock']);
    assert.deepEqual(ctl.status(), { supported: true, mode: 'on_ac', active: false, on_ac: false, method: null, error: '' });
  });

  it('zmiana trybu na off zwalnia blokadę przy następnym odświeżeniu; stop sprząta', () => {
    const adapter = fakeAdapter(null);
    let mode = 'always';
    const ctl = ka.createKeepAwake({ adapter, readMode: () => mode, log: () => {} });

    ctl.refresh();
    mode = 'off';
    ctl.refresh();
    mode = 'always';
    ctl.refresh();
    ctl.stop();

    assert.deepEqual(adapter.calls, ['block', 'unblock', 'block', 'unblock']);
  });

  it('bez adaptera (Linux/VPS): nic nie robi, status mówi supported:false', () => {
    const ctl = ka.createKeepAwake({ adapter: null, readMode: () => 'always', log: () => {} });
    ctl.start();
    ctl.stop();
    assert.deepEqual(ctl.status(), { supported: false, mode: 'always', active: false, on_ac: null, method: null, error: '' });
  });

  it('blokada, która sama padła, nie udaje aktywnej i wraca przy odświeżeniu', () => {
    const adapter = fakeAdapter(null);
    const ctl = ka.createKeepAwake({ adapter, readMode: () => 'always', log: () => {} });
    ctl.refresh();
    assert.deepEqual([ctl.status().active, ctl.status().method], [true, 'atrapa']);
    adapter.held = false; // np. ktoś ubił caffeinate
    assert.equal(ctl.status().active, false);
    ctl.refresh();
    assert.equal(ctl.status().active, true);
    assert.deepEqual(adapter.calls, ['block', 'block']);
  });

  it('nieudana blokada: active false i powód w statusie', () => {
    const adapter = { ...fakeAdapter(null), block() { throw new Error('brak koffi'); } };
    const ctl = ka.createKeepAwake({ adapter, readMode: () => 'always', log: () => {} });
    ctl.refresh();
    assert.deepEqual([ctl.status().active, ctl.status().error], [false, 'brak koffi']);
  });

  // Prawdziwe wywołania systemowe — tylko na runnerach CI z tym systemem.
  it('Windows: Power Request API zakłada i zwalnia blokadę', { skip: process.platform !== 'win32' }, () => {
    const ctl = ka.createKeepAwake({ readMode: () => 'always', log: () => {} });
    ctl.refresh();
    try {
      assert.deepEqual([ctl.status().active, ctl.status().method, ctl.status().error], [true, 'power-request', '']);
    } finally {
      ctl.stop();
    }
    assert.equal(ctl.status().active, false);
  });

  it('macOS: caffeinate żyje, póki trwa blokada', { skip: process.platform !== 'darwin' }, () => {
    const ctl = ka.createKeepAwake({ readMode: () => 'always', log: () => {} });
    ctl.refresh();
    assert.deepEqual([ctl.status().active, ctl.status().method], [true, 'caffeinate']);
    ctl.stop();
    assert.equal(ctl.status().active, false);
  });
});
