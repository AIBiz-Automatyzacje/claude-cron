const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CAPABILITIES, describeCapabilities, API_VERSION } = require('./capabilities');

test('describeCapabilities: wersja API i kopia listy (klient nie zmieni stałej)', () => {
  const out = describeCapabilities();
  assert.equal(out.api_version, API_VERSION);
  assert.deepEqual(out.capabilities, [...CAPABILITIES]);
  out.capabilities.push('cos');
  assert.ok(!CAPABILITIES.includes('cos'));
});

test('nazwy bez duplikatów i w formacie obszar[.funkcja]', () => {
  assert.equal(new Set(CAPABILITIES).size, CAPABILITIES.length);
  for (const name of CAPABILITIES) assert.match(name, /^[a-z]+(\.[a-z-]+)?$/);
});

// Lista nie może obiecywać czegoś, czego instancja nie ma: każda zgłoszona możliwość
// ustawień musi mieć swoją trasę w routes/.
test('każda możliwość settings.* ma trasę /api/settings/* w routes/settings.js', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'routes', 'settings.js'), 'utf8');
  for (const name of CAPABILITIES.filter((c) => c.startsWith('settings.'))) {
    const route = `/api/settings/${name.slice('settings.'.length)}`;
    assert.ok(source.includes(`'${route}'`), `brak trasy ${route}`);
  }
});
