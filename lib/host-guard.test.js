const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { isAllowedHost, hostName, parseTailscaleNames, readTailscaleNames, createHostGuard } = require('./host-guard');

const base = { machineName: 'MacBook.firma.pl', env: {}, tailscaleNames: ['srv.tail1234.ts.net', 'srv'] };

test('hostName: port, IPv6 i kropka na końcu', () => {
  assert.equal(hostName('Localhost:7777'), 'localhost');
  assert.equal(hostName('[::1]:7777'), '::1');
  assert.equal(hostName('evil.com.:7777'), 'evil.com');
});

test('isAllowedHost: localhost, adresy IP i nazwy tej maszyny przechodzą', () => {
  for (const host of [undefined, 'localhost:7777', '127.0.0.1:7777', '100.86.100.113:7777', '[::1]:7777',
    'macbook.firma.pl:7777', 'MacBook:7777', 'macbook.local:7777', 'srv.tail1234.ts.net:7777', 'srv:7777']) {
    assert.equal(isAllowedHost({ ...base, host }), true, String(host));
  }
  assert.equal(isAllowedHost({ ...base, machineName: 'MacBook-Pro.local', host: 'macbook-pro:7777' }), true);
});

test('isAllowedHost: cudza nazwa odrzucona, także z lokalną końcówką', () => {
  for (const host of ['evil.com:7777', 'localhost.evil.com', '127.0.0.1.nip.io', 'evil.com.:7777', '[evil.com]:7777',
    'evil', 'evil.lan', 'evil.local', 'evil.internal', 'evil.home.arpa', 'evil.localhost', 'evil.tail1234.ts.net',
    'srv.tail9999.ts.net', 'macbook.evil.pl', ':7777']) {
    assert.equal(isAllowedHost({ ...base, host }), false, host);
  }
});

test('isAllowedHost: własna domena z CLAUDE_CRON_ALLOWED_HOSTS i adres Funnela', () => {
  const env = { CLAUDE_CRON_ALLOWED_HOSTS: 'a.pl, Puls.firma.pl', WEBHOOK_BASE_URL: 'https://vps.tail1.ts.net' };
  assert.equal(isAllowedHost({ ...base, host: 'puls.firma.pl:7777', env }), true);
  assert.equal(isAllowedHost({ ...base, host: 'vps.tail1.ts.net:7777', env }), true);
  assert.equal(isAllowedHost({ ...base, host: 'inna.firma.pl', env }), false);
});

test('isAllowedHost [Własność]: żadna obca nazwa nie przechodzi, także z lokalną końcówką', async () => {
  const suffix = fc.constantFrom('', '.local', '.lan', '.internal', '.localhost', '.ts.net', '.tail1234.ts.net');
  const foreign = fc.tuple(fc.domain(), suffix).map(([domain, end]) => domain + end);
  await fc.assert(fc.property(foreign, fc.integer({ min: 1, max: 65535 }), (name, port) => {
    assert.equal(isAllowedHost({ ...base, machineName: 'mac', host: `${name}:${port}` }), false);
  }));
});

test('parseTailscaleNames: pełna i krótka nazwa; śmieci i wylogowany Tailscale dają pustą listę', () => {
  assert.deepEqual(parseTailscaleNames('{"Self":{"DNSName":"Srv.tail1234.ts.net."}}'), ['srv.tail1234.ts.net', 'srv']);
  for (const out of ['', 'nie json', '{}', '{"Self":{"DNSName":""}}', 'null']) assert.deepEqual(parseTailscaleNames(out), [], out);
});

test('readTailscaleNames: brak komendy w PATH → aplikacja Tailscale na Macu', async () => {
  const run = (bin, _args, _opts, done) => (bin.startsWith('/Applications')
    ? done(null, '{"Self":{"DNSName":"mac.tail1.ts.net."}}') : done(new Error('ENOENT')));
  assert.deepEqual(await readTailscaleNames({ platform: 'darwin', run }), ['mac.tail1.ts.net', 'mac']);
  assert.deepEqual(await readTailscaleNames({ platform: 'linux', run }), []);
});

test('createHostGuard: nazwę Tailscale poznaje przy pierwszym żądaniu, pyta najwyżej raz na minutę', async () => {
  let time = 0;
  let reads = 0;
  let names = [];
  const guard = createHostGuard({
    machineName: 'mac', env: {}, now: () => time, warn: () => {},
    readNames: async () => { reads += 1; return names; },
  });

  assert.equal(await guard.allows('localhost:7777'), true);
  assert.equal(await guard.allows('evil.com'), false);
  assert.equal(reads, 0, 'zwykłe domeny i localhost nie odpalają procesu');

  assert.deepEqual(await Promise.all(['srv.tail1.ts.net', 'srv'].map((h) => guard.allows(h))), [false, false]);
  assert.equal(reads, 1);

  names = ['srv.tail1.ts.net', 'srv'];
  assert.equal(await guard.allows('srv.tail1.ts.net'), false, 'przed upływem minuty');
  time = 60_000;
  assert.deepEqual(await Promise.all(['srv.tail1.ts.net:7777', 'srv', 'evil', 'evil.tail1.ts.net'].map((h) => guard.allows(h))), [true, true, false, false]);
  assert.equal(reads, 2);
});
