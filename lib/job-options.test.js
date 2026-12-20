const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { normalizeModel, normalizeCheckScript, normalizeNotifyMode, shouldNotify, validateJobOptions } = require('./job-options');

test('model: alias i pełny identyfikator przechodzą, spacje i opcje CLI nie', () => {
  assert.deepEqual(normalizeModel(' sonnet '), { ok: true, value: 'sonnet' });
  assert.deepEqual(normalizeModel('claude-opus-5-5[1m]'), { ok: true, value: 'claude-opus-5-5[1m]' });
  assert.deepEqual(normalizeModel(''), { ok: true, value: '' });
  assert.equal(normalizeModel('opus --dangerously').ok, false);
  assert.equal(normalizeModel('--help').ok, false);
  assert.equal(normalizeModel(5).ok, false);
});

test('tryb powiadomień: tylko znane wartości, pusty czyści', () => {
  assert.deepEqual(normalizeNotifyMode('failure'), { ok: true, value: 'failure' });
  assert.deepEqual(normalizeNotifyMode(''), { ok: true, value: '' });
  assert.equal(normalizeNotifyMode('czasem').ok, false);
});

test('shouldNotify: tabela trybów; pusty tryb = jak przed 2.0 (zawsze)', () => {
  const table = [
    ['', 'success', true], ['', 'failure', true],
    ['always', 'success', true], ['always', 'failure', true],
    ['failure', 'success', false], ['failure', 'failure', true],
    ['never', 'success', false], ['never', 'failure', false],
  ];
  for (const [mode, outcome, expected] of table) {
    assert.equal(shouldNotify({ notify_mode: mode }, outcome), expected, `${mode}/${outcome}`);
  }
});

test('validateJobOptions: brak pól = nic do zapisu, błąd pierwszego złego pola', () => {
  assert.deepEqual(validateJobOptions({ name: 'x' }), { ok: true, fields: {} });
  assert.deepEqual(validateJobOptions({ model: 'haiku', notify_mode: 'never' }), { ok: true, fields: { model: 'haiku', notify_mode: 'never' } });
  assert.match(validateJobOptions({ notify_mode: 'x' }).error, /notify_mode/);
});

test('[Własność] model przyjęty przez walidator nigdy nie zaczyna się od „-” ani nie ma białych znaków', async () => {
  await fc.assert(fc.property(fc.string({ unit: 'grapheme-ascii', maxLength: 70 }), (s) => {
    const out = normalizeModel(s);
    if (out.ok && out.value) {
      assert.ok(!out.value.startsWith('-'));
      assert.ok(!/\s/.test(out.value));
      assert.ok(out.value.length <= 64);
    }
  }));
});

test('validateJobOptions: polityka limitu wait/skip, pusty czyści, inna wartość → błąd', () => {
  assert.deepEqual(validateJobOptions({ limit_policy: 'skip' }), { ok: true, fields: { limit_policy: 'skip' } });
  assert.deepEqual(validateJobOptions({ limit_policy: '' }), { ok: true, fields: { limit_policy: '' } });
  assert.equal(validateJobOptions({ limit_policy: 'retry' }).ok, false);
});

test('validateJobOptions: skrypt sprawdzający — ścieżka przycięta, pusty czyści, zły → błąd', () => {
  assert.deepEqual(validateJobOptions({ check_script: '  scripts/sprawdz.js ' }), { ok: true, fields: { check_script: 'scripts/sprawdz.js' } });
  assert.deepEqual(validateJobOptions({ check_script: null }), { ok: true, fields: { check_script: '' } });
  assert.match(validateJobOptions({ check_script: 'a.js\nrm -rf' }).error, /check_script/);
  assert.equal(validateJobOptions({ check_script: '-e' }).ok, false);
  assert.equal(validateJobOptions({ check_script: 42 }).ok, false);
  assert.equal(validateJobOptions({ check_script: 'x'.repeat(501) }).ok, false);
});

test('[Własność] przyjęty skrypt sprawdzający to jedna linia bez opcji dla node', async () => {
  await fc.assert(fc.property(fc.string({ maxLength: 80 }), (s) => {
    const out = normalizeCheckScript(s);
    if (out.ok && out.value) {
      assert.ok(!out.value.startsWith('-'));
      assert.ok(!/[\x00-\x1f\x7f]/.test(out.value));
      assert.equal(out.value, out.value.trim());
    }
  }));
});
