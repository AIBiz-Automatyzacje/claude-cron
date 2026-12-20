const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const t = require('./api-token');

const TOKEN = 'a'.repeat(43);
const remote = { mode: 'remote', token: TOKEN, remoteAddress: '100.64.0.7', headers: {}, url: '/api/jobs' };

test('tryb off (domyślny, także nieznana wartość) przepuszcza wszystko', () => {
  for (const mode of [null, 'off', 'cokolwiek']) {
    assert.deepEqual(t.decide({ ...remote, mode }), { action: 'allow' });
  }
});

test('tryb remote: loopback przechodzi bez tokenu (IPv4, IPv6, IPv4 w IPv6)', () => {
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.deepEqual(t.decide({ ...remote, remoteAddress }), { action: 'allow' });
  }
});

test('tryb remote z sieci: bez tokenu, zły token, brak adresu → deny', () => {
  assert.equal(t.decide(remote).action, 'deny');
  assert.equal(t.decide({ ...remote, headers: { authorization: 'Bearer zly' } }).action, 'deny');
  assert.equal(t.decide({ ...remote, remoteAddress: undefined }).action, 'deny');
  assert.equal(t.decide({ ...remote, headers: { authorization: `Basic ${TOKEN}` } }).action, 'deny');
});

test('tryb remote z sieci: Bearer albo ciasteczko → allow', () => {
  assert.equal(t.decide({ ...remote, headers: { authorization: `Bearer ${TOKEN}` } }).action, 'allow');
  assert.equal(t.decide({ ...remote, headers: { cookie: `x=1; puls_token=${TOKEN}` } }).action, 'allow');
});

test('link logowania: tylko poza /api/, token znika z adresu, zły token = deny', () => {
  assert.deepEqual(t.decide({ ...remote, url: `/?puls_token=${TOKEN}` }), { action: 'login', location: '/' });
  assert.deepEqual(t.decide({ ...remote, url: `/x?a=1&puls_token=${TOKEN}` }), { action: 'login', location: '/x?a=1' });
  assert.equal(t.decide({ ...remote, url: `/api/jobs?puls_token=${TOKEN}` }).action, 'deny');
  assert.equal(t.decide({ ...remote, url: '/?puls_token=zly' }).action, 'deny');
});

test('ciasteczko: HttpOnly, SameSite=Strict, cały serwis', () => {
  const c = t.loginCookie(TOKEN);
  assert.match(c, /^puls_token=a+; HttpOnly; SameSite=Strict; Path=\/;/);
});

test('ensureToken: tworzy raz (0600 na POSIX), potem czyta ten sam', (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-token-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = t.tokenFilePath(path.join(dir, 'claude-cron.db'));
  const first = t.ensureToken(file);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(t.ensureToken(file), first);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('resolveVpsToken: env wygrywa, pusty state = brak', () => {
  assert.equal(t.resolveVpsToken(() => 'ze-state', { CLAUDE_CRON_VPS_TOKEN: 'z-env' }), 'z-env');
  assert.equal(t.resolveVpsToken(() => 'ze-state', {}), 'ze-state');
  assert.equal(t.resolveVpsToken(() => '', {}), null);
});

test('safeEqual: różna długość nie rzuca', () => {
  assert.equal(t.safeEqual('a', 'ab'), false);
  assert.equal(t.safeEqual(TOKEN, TOKEN), true);
});
