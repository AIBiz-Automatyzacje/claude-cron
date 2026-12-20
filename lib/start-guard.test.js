const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('./start-guard');

const MIN = 60_000;

describe('planStart', () => {
  it('pierwszy start i rzadkie restarty: bez czekania', () => {
    assert.deepEqual(guard.planStart([], 1000), { delayMs: 0, starts: [1000] });
    const old = [0, MIN, 2 * MIN];
    assert.equal(guard.planStart(old, 10 * MIN).delayMs, 0, 'starty sprzed okna się nie liczą');
  });

  it('piąty start w 5 minut: czeka 5 minut i zeruje okno', () => {
    const now = 10 * MIN;
    const recent = [now - 40_000, now - 30_000, now - 20_000, now - 10_000, now - 5_000];
    const plan = guard.planStart(recent, now);
    assert.equal(plan.delayMs, 5 * MIN);
    assert.deepEqual(plan.starts, [now + 5 * MIN]);
  });

  it('po odczekaniu kolejny start idzie od razu', () => {
    const now = 10 * MIN;
    const plan = guard.planStart([now + 5 * MIN], now + 5 * MIN + 1000);
    assert.equal(plan.delayMs, 0);
  });

  it('śmieci w pliku nie blokują startu', () => {
    assert.equal(guard.planStart({ nie: 'tablica' }, 1000).delayMs, 0);
    assert.equal(guard.planStart(['x', null], 1000).delayMs, 0);
  });
});

describe('guardStart', () => {
  it('zapisuje starty i przy pętli wywołuje czekanie z 5 minutami', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-guard-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'starts.json');
    const slept = [];
    const opts = { file, sleep: (ms) => slept.push(ms), log: () => {} };

    for (let i = 0; i < 5; i += 1) guard.guardStart({ ...opts, now: 1000 + i });
    assert.deepEqual(slept, []);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).length, 5);

    assert.equal(guard.guardStart({ ...opts, now: 1010 }), 5 * MIN);
    assert.deepEqual(slept, [5 * MIN]);
  });
});

describe('rotateLogIfLarge', () => {
  it('duży log: kopia do .1 i ten sam plik od zera; mały bez zmian; brak pliku bez błędu', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-rotate-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'daemon.log');
    fs.writeFileSync(file, 'x'.repeat(100));

    assert.equal(guard.rotateLogIfLarge(file, 200), false);
    assert.equal(fs.statSync(file).size, 100);

    assert.equal(guard.rotateLogIfLarge(file, 50), true);
    assert.equal(fs.statSync(file).size, 0);
    assert.equal(fs.readFileSync(`${file}.1`, 'utf-8').length, 100);

    assert.equal(guard.rotateLogIfLarge(path.join(dir, 'brak.log')), false);
  });
});
