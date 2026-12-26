const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { parseStreamJson, resultNote, classifyResult, NOTE_MAX, QUIET_MARKER_MAX, deniedNote } = require('./stream-json');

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
    model: 'claude-sonnet-5-5', session_id: '', result: 'Gotowe', is_error: false, has_usage: true, cost_usd: 0.12,
    usage: { input_tokens: 110, output_tokens: 25, cache_read_tokens: 1000, cache_write_tokens: 50 },
    rate_limits: [], errors: [], assistant_text: '', denied_tools: [],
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

test('classifyResult: marker ciszy i jego podróbki, porażka z powodem, zwykły raport', () => {
  for (const quiet of ['[[no-update]]', '  [[no-update]]\n', '[NO_UPDATE]', '(no update)', '[[]]']) {
    assert.deepEqual(classifyResult(quiet), { kind: 'quiet' }, quiet);
  }
  assert.deepEqual(classifyResult('[[failed: Asana nie odpowiedziała]]'), { kind: 'failed', reason: 'Asana nie odpowiedziała' });
  assert.deepEqual(classifyResult('[[FAILED:]]'), { kind: 'failed', reason: 'Agent zgłosił porażkę bez powodu' });
  for (const normal of ['Brak odpowiedzi.', 'Raport: [[no-update]]', '[[no-update]] ale jednak coś', '', '[to jest dłuższy tekst w nawiasie]']) {
    assert.deepEqual(classifyResult(normal), { kind: 'normal' }, normal);
  }
});

test('classifyResult [Własność]: tekst z literą poza nawiasami nigdy nie jest cichy', async () => {
  await fc.assert(fc.property(fc.string(), fc.string({ minLength: 1, maxLength: 5 }).filter((s) => /^[a-z]+$/i.test(s)), (body, word) => {
    assert.notEqual(classifyResult(`${word} ${body}`).kind, 'quiet');
    assert.notEqual(classifyResult(`[${body}] ${word}`).kind, 'quiet');
  }));
  await fc.assert(fc.property(fc.string({ maxLength: QUIET_MARKER_MAX - 2 }).filter((s) => !/^\[\s*failed/i.test(s)), (inner) => {
    assert.equal(classifyResult(`(${inner})`).kind, 'quiet');
  }));
});

test('stream-json: sesja, zdarzenia limitu, kategorie błędów i ostatni tekst agenta', () => {
  const stdout = [
    line({ type: 'system', subtype: 'init', session_id: 'sesja-1', model: 'claude-opus-5-5' }),
    line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4 } }),
    line({ type: 'assistant', session_id: 'sesja-1', error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your limit · resets 3pm" }] } }),
    line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1766242800, rateLimitType: 'five_hour' } }),
  ].join('\n');
  const parsed = parseStreamJson(stdout);
  assert.equal(parsed.session_id, 'sesja-1');
  assert.deepEqual(parsed.errors, ['rate_limit']);
  assert.equal(parsed.assistant_text, "You've hit your limit · resets 3pm");
  assert.deepEqual(parsed.rate_limits.map((r) => r.status), ['allowed', 'rejected']);
});

test('permission_denials: nazwy bez powtórzeń trafiają do notatki, śmieci pominięte', () => {
  const line = JSON.stringify({ type: 'result', result: 'x', permission_denials: [{ tool_name: 'Bash' }, { tool_name: 'Bash' }, null, { tool_name: 'WebFetch' }] });
  assert.deepEqual(parseStreamJson(line).denied_tools, ['Bash', 'WebFetch']);
  assert.equal(deniedNote(['Bash', 'WebFetch']), 'Zablokowane narzędzia: Bash, WebFetch.');
  assert.equal(deniedNote([]), '');
});
