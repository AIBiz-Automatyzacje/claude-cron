const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { parseStreamJson, resultNote, NOTE_MAX } = require('./stream-json');

const line = (o) => JSON.stringify(o);

test('stream-json: model z init, wynik i tokeny z modelUsage (z cache)', () => {
  const stdout = [
    'Warning: coś z CLI',
    line({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' }),
    line({ type: 'assistant', message: { model: 'claude-sonnet-5-5', content: [] } }),
    line({
      type: 'result', is_error: false, result: 'Gotowe', total_cost_usd: 0.12,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {
        'claude-sonnet-5-5': { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 1000, cacheCreationInputTokens: 50 },
        'claude-haiku-5-5': { inputTokens: 10, outputTokens: 5 },
      },
    }),
  ].join('\n');
  assert.deepEqual(parseStreamJson(stdout), {
    model: 'claude-sonnet-5-5', result: 'Gotowe', is_error: false, has_usage: true, cost_usd: 0.12,
    usage: { input_tokens: 110, output_tokens: 25, cache_read_tokens: 1000, cache_write_tokens: 50 },
  });
});

test('stream-json: bez modelUsage bierze usage, bez result nie zmyśla tokenów', () => {
  const withUsage = parseStreamJson(line({ type: 'result', result: 'x', usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 } }));
  assert.deepEqual(withUsage.usage, { input_tokens: 7, output_tokens: 3, cache_read_tokens: 2, cache_write_tokens: 0 });
  const cut = parseStreamJson('{"type":"res');
  assert.equal(cut.has_usage, false);
  assert.equal(cut.model, '');
  assert.equal(parseStreamJson('').result, '');
});

test('stream-json [Własność]: śmieci nie wywracają parsera i nie dają ujemnych tokenów', async () => {
  await fc.assert(fc.property(fc.array(fc.oneof(fc.string(), fc.json()), { maxLength: 20 }), (lines) => {
    const parsed = parseStreamJson(lines.join('\n'));
    for (const v of Object.values(parsed.usage)) assert.ok(Number.isInteger(v) && v >= 0);
    assert.equal(typeof parsed.model, 'string');
  }));
});

test('resultNote: pierwszy akapit bez Markdownu, długi tekst ucięty po słowie', () => {
  assert.equal(resultNote('## Podsumowanie\n- **3 maile** do odpowiedzi\n\nReszta'), 'Podsumowanie 3 maile do odpowiedzi');
  assert.equal(resultNote(''), '');
  const long = resultNote('słowo '.repeat(200));
  assert.ok(long.length <= NOTE_MAX);
  assert.ok(long.endsWith('słowo…'));
});

test('resultNote [Własność]: nigdy dłuższa niż limit i bez nowych linii', async () => {
  await fc.assert(fc.property(fc.string({ maxLength: 2000 }), (text) => {
    const note = resultNote(text);
    assert.ok(note.length <= NOTE_MAX);
    assert.ok(!note.includes('\n'));
  }));
});
