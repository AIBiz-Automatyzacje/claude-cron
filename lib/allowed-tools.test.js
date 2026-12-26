const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { normalizeAllowedTools, permissionArgs } = require('./allowed-tools');

const SKIP = '--dangerously-skip-permissions';

test('puste pole = jak przed 2.0: bez pytań o zgodę', () => {
  for (const value of ['', null, undefined]) assert.deepEqual(permissionArgs(value), [SKIP]);
});

test('lista: tryb dontAsk, zestaw narzędzi bez wzorców, zgody ze wzorcami', () => {
  assert.deepEqual(permissionArgs('Read, Bash(git log, *), Bash(npm test), mcp__notion__*'), [
    '--permission-mode', 'dontAsk', '--tools', 'Read,Bash', '--allowedTools', 'Read,Bash(git log, *),Bash(npm test),mcp__notion__*',
  ]);
});

test('samo MCP: żadnych wbudowanych narzędzi', () => {
  assert.deepEqual(permissionArgs('mcp__notion__search').slice(2, 4), ['--tools', '']);
});

test('normalizacja: odstępy i powtórzenia, przecinek w nawiasie zostaje', () => {
  assert.deepEqual(normalizeAllowedTools(' Read,Edit ,Read, Bash(a, b)'), { ok: true, value: 'Read, Edit, Bash(a, b)' });
  assert.deepEqual(normalizeAllowedTools(null), { ok: true, value: '' });
  assert.deepEqual(normalizeAllowedTools(undefined), { ok: true, value: undefined });
});

test('odrzucone: pomyłki, które zdjęłyby albo rozszerzyły ograniczenie', () => {
  for (const bad of [' ', ',', '*', 'mcp__*', 'read', '--help', 'Read --model x', 'Bash(', 'Bash()', 'Bash(a\nb)', 'Bash((x))', 5, ['Read'], 'A'.repeat(1001)]) {
    assert.equal(normalizeAllowedTools(bad).ok, false, JSON.stringify(bad));
  }
});

test('[Własność] niepusta przyjęta lista nigdy nie uruchamia trybu bez zgód', async () => {
  const token = fc.oneof(fc.constantFrom('Read', 'Bash(git *)', 'mcp__a__b', ',', ' ', '(', ')'), fc.string({ maxLength: 8 }));
  await fc.assert(fc.property(fc.array(token, { maxLength: 8 }), (parts) => {
    const text = parts.join('');
    const out = normalizeAllowedTools(text);
    if (!out.ok || text === '') return;
    const args = permissionArgs(out.value);
    assert.ok(!args.includes(SKIP));
    assert.deepEqual(normalizeAllowedTools(out.value), out, 'ponowny zapis nic nie zmienia');
  }));
});
