import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseLsofPid, parseNetstatPid, unregisterHook } from './autostart.mjs';

describe('parseLsofPid', () => {
  it('pierwszy PID z wyjścia, puste wyjście = null', () => {
    assert.equal(parseLsofPid('4242\n4243\n'), 4242);
    assert.equal(parseLsofPid(''), null);
    assert.equal(parseLsofPid('abc'), null);
  });
});

describe('parseNetstatPid', () => {
  const out = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1000',
    '  TCP    0.0.0.0:17777          0.0.0.0:0              LISTENING       2000',
    '  TCP    127.0.0.1:7777         127.0.0.1:50000        ESTABLISHED     3000',
    '  TCP    0.0.0.0:7777           0.0.0.0:0              LISTENING       4000',
  ].join('\r\n');

  it('PID nasłuchującego na dokładnie tym porcie (nie 17777, nie ESTABLISHED)', () => {
    assert.equal(parseNetstatPid(out, 7777), 4000);
  });

  it('brak nasłuchu = null', () => {
    assert.equal(parseNetstatPid(out, 8080), null);
  });
});

describe('unregisterHook', () => {
  function workspaceWithHook(t, settings) {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-ws-'));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    fs.mkdirSync(path.join(ws, '.claude', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.claude', 'settings.json'), JSON.stringify(settings));
    fs.writeFileSync(path.join(ws, '.claude', 'hooks', 'claude-cron-autostart.js'), '// hook');
    return ws;
  }

  it('zdejmuje wpis hooka i plik, cudze ustawienia zostają', (t) => {
    const ws = workspaceWithHook(t, {
      permissions: { allow: ['Bash'] },
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node /x/claude-cron-autostart.js' }] }] },
    });

    assert.equal(unregisterHook(ws), true);

    const settings = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.json'), 'utf-8'));
    assert.deepEqual(settings, { permissions: { allow: ['Bash'] } });
    assert.equal(fs.existsSync(path.join(ws, '.claude', 'hooks', 'claude-cron-autostart.js')), false);
  });

  it('drugi przebieg nie ma czego sprzątać', (t) => {
    const ws = workspaceWithHook(t, {});
    unregisterHook(ws);
    assert.equal(unregisterHook(ws), false);
  });
});
