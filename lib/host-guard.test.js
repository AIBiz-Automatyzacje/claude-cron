const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { isAllowedHost, hostName } = require('./host-guard');

const base = { remoteAddress: '127.0.0.1', machineName: 'MacBook.firma.pl', env: {} };

test('hostName: port, IPv6 i kropka na końcu', () => {
  assert.equal(hostName('Localhost:7777'), 'localhost');
  assert.equal(hostName('[::1]:7777'), '::1');
  assert.equal(hostName('evil.com.:7777'), 'evil.com');
});

test('isAllowedHost: adresy tej maszyny przechodzą, obca domena z loopbacku nie', () => {
  for (const host of [undefined, 'localhost:7777', '127.0.0.1:7777', '[::1]:7777', 'puls.localhost', 'mac.local:7777', 'mac', 'mac.tail1234.ts.net', 'macbook.firma.pl:7777']) {
    assert.equal(isAllowedHost({ ...base, host }), true, String(host));
  }
  for (const host of ['evil.com:7777', 'localhost.evil.com', '127.0.0.1.nip.io', 'evil.com.:7777', 'xts.net']) {
    assert.equal(isAllowedHost({ ...base, host }), false, host);
  }
});

test('isAllowedHost: własna domena z CLAUDE_CRON_ALLOWED_HOSTS; ruch z sieci pilnuje token', () => {
  assert.equal(isAllowedHost({ ...base, host: 'puls.firma.pl', env: { CLAUDE_CRON_ALLOWED_HOSTS: 'a.pl, Puls.firma.pl' } }), true);
  assert.equal(isAllowedHost({ ...base, host: 'puls.firma.pl', remoteAddress: '100.64.0.5' }), true);
});

test('isAllowedHost [Własność]: żadna domena publiczna nie przechodzi z loopbacku', async () => {
  const publicDomain = fc.domain().filter((d) => !/\.(local|localhost|lan|internal|arpa|ts\.net)$/.test(d));
  await fc.assert(fc.property(publicDomain, fc.integer({ min: 1, max: 65535 }), (domain, port) => {
    assert.equal(isAllowedHost({ ...base, machineName: 'mac', host: `${domain}:${port}` }), false);
  }));
});
