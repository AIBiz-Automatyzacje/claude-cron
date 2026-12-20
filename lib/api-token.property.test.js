const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
// fast-check 5: fc.assert zwraca Promise — bez await porażka wypada po końcu testu.


// [Własność] Decyzja guardu tokenu API (zagrożenie #15) na losowych żądaniach.
// Przykłady w api-token.test.js pokazują ścieżki; tu szukamy żądania, które przejdzie
// bez tokenu albo zgubi go w przekierowaniu.

const { decide, safeEqual, readCookie, loginCookie, COOKIE, LOGIN_PARAM } = require('./api-token');

const token = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 40 }).filter((t) => t.trim() === t && t !== '');
const loopback = fc.oneof(
  fc.constant('::1'),
  fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255)).map(([a, b, c]) => `127.${a}.${b}.${c}`),
  fc.nat(255).map((a) => `::ffff:127.0.0.${a}`),
);
const remote = fc.oneof(
  fc.ipV4().filter((ip) => !ip.startsWith('127.')),
  fc.ipV6().filter((ip) => ip !== '::1'),
  fc.constant(undefined),
);
const segment = fc.stringMatching(/^[a-z0-9-]{1,8}$/);
const pathname = fc.oneof(
  fc.array(segment, { maxLength: 3 }).map((s) => `/${s.join('/')}`),
  fc.array(segment, { minLength: 1, maxLength: 3 }).map((s) => `/api/${s.join('/')}`),
);
const extraQuery = fc.dictionary(segment.filter((k) => k !== LOGIN_PARAM), segment, { maxKeys: 3 });

function urlWith(path, query) {
  const qs = new URLSearchParams(query).toString();
  return qs ? `${path}?${qs}` : path;
}

test('[Własność] tryb off albo loopback zawsze przepuszcza', async () => {
  await fc.assert(
    fc.property(token, fc.oneof(loopback, remote), pathname, fc.boolean(), (tok, addr, path, isOff) => {
      const isLocal = addr && (addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.'));
      fc.pre(isOff || isLocal);
      const result = decide({ mode: isOff ? 'off' : 'remote', token: tok, remoteAddress: addr, headers: {}, url: path });
      assert.deepEqual(result, { action: 'allow' });
    }),
  );
});

test('[Własność] z sieci bez właściwego tokenu nigdy nie ma allow ani login', async () => {
  await fc.assert(
    fc.property(token, token, remote, pathname, extraQuery, fc.constantFrom('bearer', 'cookie', 'link', 'none'), (tok, wrong, addr, path, query, how) => {
      fc.pre(wrong !== tok);
      const headers = {};
      const q = { ...query };
      if (how === 'bearer') headers.authorization = `Bearer ${wrong}`;
      if (how === 'cookie') headers.cookie = `${COOKIE}=${encodeURIComponent(wrong)}`;
      if (how === 'link') q[LOGIN_PARAM] = wrong;
      const result = decide({ mode: 'remote', token: tok, remoteAddress: addr, headers, url: urlWith(path, q) });
      assert.deepEqual(result, { action: 'deny' });
    }),
  );
});

test('[Własność] właściwy token w nagłówku albo ciasteczku przepuszcza każdą ścieżkę', async () => {
  await fc.assert(
    fc.property(token, remote, pathname, fc.boolean(), (tok, addr, path, viaCookie) => {
      const headers = viaCookie ? { cookie: `inne=1; ${loginCookie(tok).split(';')[0]}` } : { authorization: `Bearer ${tok}` };
      assert.deepEqual(decide({ mode: 'remote', token: tok, remoteAddress: addr, headers, url: path }), { action: 'allow' });
    }),
  );
});

test('[Własność] link logowania: tylko poza /api, a przekierowanie gubi token i zachowuje resztę zapytania', async () => {
  await fc.assert(
    fc.property(token, remote, pathname, extraQuery, (tok, addr, path, query) => {
      const result = decide({ mode: 'remote', token: tok, remoteAddress: addr, headers: {}, url: urlWith(path, { ...query, [LOGIN_PARAM]: tok }) });
      if (path.startsWith('/api/')) {
        assert.deepEqual(result, { action: 'deny' });
        return;
      }
      assert.equal(result.action, 'login');
      const [locPath, locQuery] = result.location.split('?');
      assert.equal(locPath, path);
      const params = new URLSearchParams(locQuery || '');
      assert.equal(params.get(LOGIN_PARAM), null);
      assert.deepEqual(Object.fromEntries(params), { ...query });
    }),
  );
});

test('[Własność] safeEqual to dokładnie równość napisów', async () => {
  await fc.assert(
    fc.property(fc.string({ unit: 'grapheme' }), fc.string({ unit: 'grapheme' }), (a, b) => {
      assert.equal(safeEqual(a, b), a === b);
      assert.equal(safeEqual(a, a), true);
    }),
  );
});

test('[Własność] ciasteczko z loginCookie czyta się z powrotem jako ten sam token', async () => {
  await fc.assert(
    fc.property(token, fc.dictionary(segment.filter((k) => k !== COOKIE), segment, { maxKeys: 3 }), (tok, others) => {
      const pairs = Object.entries(others).map(([k, v]) => `${k}=${v}`);
      const header = [...pairs, loginCookie(tok).split(';')[0]].join('; ');
      assert.equal(readCookie(header, COOKIE), tok);
    }),
  );
});
