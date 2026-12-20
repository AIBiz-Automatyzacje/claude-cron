const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const { shouldRunCheck, parseCheckDecision, runCheckScript } = require('./check-script');

const JOB = { job_type: 'claude', check_script: 'scripts/sprawdz.js' };

test('shouldRunCheck: tylko zaplanowany przebieg rutyny Claude ze skryptem', () => {
  assert.equal(shouldRunCheck(JOB, { trigger_type: 'scheduled' }), true);
  assert.equal(shouldRunCheck(JOB, { trigger_type: 'manual' }), false);
  assert.equal(shouldRunCheck(JOB, { trigger_type: 'webhook' }), false);
  assert.equal(shouldRunCheck(JOB, { trigger_type: 'retry' }), false);
  assert.equal(shouldRunCheck(JOB, { trigger_type: 'scheduled', resume_session: 'abc' }), false);
  assert.equal(shouldRunCheck({ ...JOB, check_script: '  ' }, { trigger_type: 'scheduled' }), false);
  assert.equal(shouldRunCheck({ ...JOB, job_type: 'script' }, { trigger_type: 'scheduled' }), false);
});

test('parseCheckDecision: tylko ostatnia linia {"wakeAgent": false} przy kodzie 0 usypia', () => {
  assert.equal(parseCheckDecision('sprawdzam…\n{"wakeAgent": false}\n', 0).wake, false);
  assert.equal(parseCheckDecision('{"wakeAgent": false}\r\n\r\n', 0).wake, false);
  assert.equal(parseCheckDecision('{"wakeAgent": false}', 1).wake, true);
  assert.equal(parseCheckDecision('{"wakeAgent": false}\nnowy mail', 0).wake, true);
  assert.equal(parseCheckDecision('{"wakeAgent": true}', 0).wake, true);
  assert.equal(parseCheckDecision('{"wakeAgent": "false"}', 0).wake, true);
  assert.equal(parseCheckDecision('[false]', 0).wake, true);
  assert.equal(parseCheckDecision('', 0).wake, true);
  assert.equal(parseCheckDecision('nie json', 0).reason, 'ostatnia linia to nie JSON');
});

test('parseCheckDecision [Własność]: usypia wyłącznie dokładna decyzja na końcu', async () => {
  await fc.assert(fc.property(fc.string(), fc.integer({ min: -1, max: 3 }), (text, code) => {
    const { wake } = parseCheckDecision(text, code);
    if (!wake) {
      const last = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
      assert.equal(code, 0);
      assert.equal(JSON.parse(last).wakeAgent, false);
    }
    // Dopisanie decyzji jako ostatniej linii zawsze usypia przy kodzie 0.
    assert.equal(parseCheckDecision(`${text}\n{"wakeAgent":false}`, 0).wake, false);
  }));
});

function scriptFile(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sprawdz.js');
  fs.writeFileSync(file, body);
  return { dir, file };
}

test('runCheckScript: skrypt mówi „nic nowego” → wake false, wyjście zachowane', async (t) => {
  const { dir, file } = scriptFile(t, 'console.log("0 nowych maili"); console.log(JSON.stringify({ wakeAgent: false }));');
  const result = await runCheckScript({ script: file, cwd: dir });
  assert.equal(result.wake, false);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /0 nowych maili/);
});

test('runCheckScript: wyjątek w skrypcie → wake true z kodem', async (t) => {
  const { dir, file } = scriptFile(t, 'throw new Error("bum");');
  const result = await runCheckScript({ script: file, cwd: dir });
  assert.equal(result.wake, true);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /bum/);
});

test('runCheckScript: przekroczony czas → wake true, proces ubity', async (t) => {
  const { dir, file } = scriptFile(t, 'setTimeout(() => {}, 60000);');
  const result = await runCheckScript({ script: file, cwd: dir, timeoutMs: 300 });
  assert.equal(result.wake, true);
  assert.equal(result.timedOut, true);
});

test('runCheckScript: brak pliku → wake true (zepsuty skrypt nie wyłącza rutyny)', async (t) => {
  const { dir } = scriptFile(t, '');
  const result = await runCheckScript({ script: path.join(dir, 'nie-ma.js'), cwd: dir });
  assert.equal(result.wake, true);
  assert.notEqual(result.code, 0);
});
