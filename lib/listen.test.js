const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { resolveListenHosts, listen } = require('./listen');

const LOOPBACK = ['127.0.0.1', '::1'];

test('resolveListenHosts: macOS i Windows tylko ta maszyna, Linux bez zmian', () => {
  assert.deepEqual(resolveListenHosts({ platform: 'darwin', env: {} }), LOOPBACK);
  assert.deepEqual(resolveListenHosts({ platform: 'win32', env: {} }), LOOPBACK);
  assert.deepEqual(resolveListenHosts({ platform: 'linux', env: {} }), [undefined]);
});

test('resolveListenHosts: CLAUDE_CRON_HOST wygrywa na każdej platformie, loopback zostaje', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const hosts = (value) => resolveListenHosts({ platform, env: { CLAUDE_CRON_HOST: value } });
    assert.deepEqual(hosts('0.0.0.0'), [undefined]);
    assert.deepEqual(hosts('::'), [undefined]);
    assert.deepEqual(hosts('127.0.0.1'), LOOPBACK);
    assert.deepEqual(hosts('localhost'), LOOPBACK);
    assert.deepEqual(hosts(' 100.64.0.5 '), [...LOOPBACK, '100.64.0.5']);
  }
});

test('resolveListenHosts: zapis z setupu ogranicza Linuksa, zmienna środowiskowa go nadpisuje', () => {
  const hosts = (env) => resolveListenHosts({ platform: 'linux', env, saved: 'localhost' });
  assert.deepEqual(hosts({}), LOOPBACK);
  assert.deepEqual(hosts({ CLAUDE_CRON_HOST: '0.0.0.0' }), [undefined]);
  assert.deepEqual(resolveListenHosts({ platform: 'linux', env: {}, saved: null }), [undefined]);
});

function listenOnFreePort(server, host) {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

test('listen: port zajęty na wszystkich interfejsach → EADDRINUSE, bez onListening', async (t) => {
  const old = http.createServer();
  t.after(() => old.close());
  const port = await listenOnFreePort(old);

  const server = http.createServer();
  t.after(() => server.close());
  const failure = new Promise((resolve) => server.once('error', resolve));
  await listen(server, { port, hosts: LOOPBACK, onListening: () => assert.fail('port był zajęty') });

  assert.equal((await failure).code, 'EADDRINUSE');
});

test('listen: niedostępny adres dodatkowy to tylko ostrzeżenie', async (t) => {
  const probe = http.createServer();
  const port = await listenOnFreePort(probe, '127.0.0.1');
  await new Promise((resolve) => probe.close(resolve));

  const server = http.createServer((req, res) => res.end('ok'));
  t.after(() => server.close());
  const warning = new Promise((resolve) => {
    // 192.0.2.0/24 = adresy dokumentacyjne, żadna maszyna ich nie ma.
    listen(server, { port, hosts: ['127.0.0.1', '192.0.2.1'], onListening: () => {}, warn: resolve });
  });

  assert.match(await warning, /192\.0\.2\.1/);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ok');
});
