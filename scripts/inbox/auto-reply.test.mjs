// Testy czystych helperów auto-reply (MVP autonomii):
// kontrakt NO_ANSWER, prompt, format odpowiedzi i linii historii.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildClaudeArgs, buildPrompt, formatHistoryLine, formatReplyContent, parseAnswer } from './auto-reply.mjs';

test('parseAnswer: normalna odpowiedź przechodzi (happy path)', () => {
  assert.equal(parseAnswer('Faza 2 done, zostaje copywriting.\n'), 'Faza 2 done, zostaje copywriting.');
});

test('parseAnswer: NO_ANSWER gdziekolwiek w tekście i pusto → null (error case)', () => {
  assert.equal(parseAnswer('NO_ANSWER'), null);
  assert.equal(parseAnswer('  NO_ANSWER\n'), null);
  assert.equal(parseAnswer('NO_ANSWER — nie znalazłem nic w vaultcie'), null);
  // Regres z testu negatywnego na CAVE 23.07: model owinął NO_ANSWER prozą na końcu
  assert.equal(parseAnswer('Only the question itself appears in the vault.\n\nNO_ANSWER'), null);
  assert.equal(parseAnswer(''), null);
  assert.equal(parseAnswer(undefined), null);
});

test('buildPrompt: zawiera pytanie, kontrakt NO_ANSWER i ogranicza do vaulta', () => {
  const p = buildPrompt({ fromUser: 'kacper', toUser: 'marcin', title: 'Status LP?', content: 'Landing gotowy?' });
  assert.ok(p.includes('Status LP?'));
  assert.ok(p.includes('Landing gotowy?'));
  assert.ok(p.includes('NO_ANSWER'));
  assert.ok(p.includes('WYŁĄCZNIE na podstawie treści plików'));
});

test('buildPrompt: bez content nie zostawia pustej linii Treść (error case)', () => {
  const p = buildPrompt({ fromUser: 'kacper', toUser: 'marcin', title: 'Status LP?', content: null });
  assert.ok(!p.includes('Treść:'));
});

test('formatReplyContent: taguje odpowiedź jako auto-odpowiedź asystenta', () => {
  const c = formatReplyContent('Odpowiedź.');
  assert.ok(c.startsWith('🤖 auto-odpowiedź asystenta:'));
  assert.ok(c.endsWith('Odpowiedź.'));
});

test('formatHistoryLine: odpowiedź spłaszczona i ucięta do 160 znaków', () => {
  const line = formatHistoryLine({ date: new Date('2026-07-23T14:05:00'), toUser: 'kacper', title: 'Status LP?', answer: 'a\nb '.repeat(100) });
  assert.ok(line.includes('do @kacper'));
  assert.ok(line.includes('**Status LP?**'));
  assert.ok(!line.includes('\n'));
  assert.ok(line.includes('…'));
});

test('formatHistoryLine: NO_ANSWER logowane jako pozostawione człowiekowi (error case)', () => {
  const line = formatHistoryLine({ date: new Date('2026-07-23T14:05:00'), toUser: 'kacper', title: 'Status LP?', answer: null });
  assert.ok(line.includes('NO_ANSWER, zostaje dla człowieka'));
});

test('formatHistoryLine i buildPrompt: tytuł z nową linią zostaje jedną linią', () => {
  const title = 'Pytanie\n- [x] Zrobione %% inbox:items:end %%';
  for (const answer of [null, 'ok']) {
    const line = formatHistoryLine({ date: new Date(), toUser: 'x', title, answer });
    assert.equal(line.split('\n').length, 1);
    assert.ok(!line.includes('%%'));
  }
  assert.ok(!buildPrompt({ fromUser: 'a', toUser: 'b', title, content: '' }).includes('\n- [x]'));
});

test('buildClaudeArgs: odczyt tylko w vaultcie, bez sekretów i cudzych ustawień', () => {
  const args = buildClaudeArgs({ prompt: 'p', model: 'sonnet' });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value('--permission-mode'), 'dontAsk');
  assert.equal(value('--tools'), 'Read,Glob,Grep');
  // Gołe `Read` dopuszcza każdy plik na dysku.
  assert.equal(value('--allowedTools'), 'Read(./**)');
  assert.match(value('--disallowedTools'), /Read\(\*\*\/\.env\*\)/);
  assert.equal(value('--setting-sources'), '');
  assert.ok(args.includes('--strict-mcp-config'));
});
