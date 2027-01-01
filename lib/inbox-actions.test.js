const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseAction, runAction } = require('./inbox-actions');

const FILE = path.resolve('brief.pdf');

test('parseAction: przepuszcza tylko znane pola', () => {
  assert.deepEqual(parseAction({ action: 'reply', thread_id: 'a1', content: ' Tak ', attachments: [FILE], expected_messages: 3, to: 'obcy' }),
    { input: { action: 'reply', thread_id: 'a1', content: 'Tak', attachments: [FILE], expected_messages: 3 } });
  assert.deepEqual(parseAction({ action: 'close', thread_id: 'a1', content: 'x' }), { input: { action: 'close', thread_id: 'a1' } });
  assert.deepEqual(parseAction({ action: 'download', attachment_id: 'b2' }), { input: { action: 'download', attachment_id: 'b2' } });
});

test('parseAction: odrzuca złe żądania', () => {
  for (const body of [
    null, {}, { action: 'constructor', thread_id: 'a1' }, { action: 'close' }, { action: 'close', thread_id: '../x' },
    { action: 'download', attachment_id: 5 }, { action: 'reply', thread_id: 'a1', content: '  ' },
    { action: 'reply', thread_id: 'a1', content: 'x', attachments: ['wzgledna.pdf'] },
    { action: 'reply', thread_id: 'a1', content: 'x', attachments: FILE },
    { action: 'reply', thread_id: 'a1', content: 'x'.repeat(20001) },
    { action: 'reply', thread_id: 'a1', content: 'x', attachments: Array(11).fill(FILE) },
    { action: 'close', thread_id: 'a1', expected_messages: '2' },
  ]) assert.ok(parseAction(body).error, JSON.stringify(body)?.slice(0, 60));
});

test('runAction: wynik z ostatniej linii, śmieci i limit czasu dają błąd dla człowieka', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-action-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = (name, code) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, code);
    return file;
  };
  const echo = script('echo.mjs', "let s='';for await (const c of process.stdin) s+=c;console.log('log');console.log(JSON.stringify({ok:true,got:JSON.parse(s).content}));");
  assert.deepEqual(await runAction({ content: 'zażółć' }, { script: echo }), { ok: true, got: 'zażółć' });
  assert.match((await runAction({}, { script: script('bad.mjs', "console.log('nie json')") })).error, /bez wyniku/);
  assert.match((await runAction({}, { script: script('wisi.mjs', 'setInterval(() => {}, 1000)'), timeoutMs: 300 })).error, /na czas/);
});
