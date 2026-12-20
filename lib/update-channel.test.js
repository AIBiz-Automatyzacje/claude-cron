const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const uc = require('./update-channel');

describe('resolveChannel', () => {
  it('domyślnie stable; beta z ustawień; śmieci w state = stable', () => {
    assert.deepEqual(uc.resolveChannel({}), { ref: 'stable', channel: 'stable', forced: false });
    assert.deepEqual(uc.resolveChannel({ stateValue: 'beta' }), { ref: 'beta', channel: 'beta', forced: false });
    assert.equal(uc.resolveChannel({ stateValue: 'main' }).ref, 'stable');
  });

  it('CLAUDE_CRON_REF wygrywa (gałąź robocza instancji testowej)', () => {
    assert.deepEqual(uc.resolveChannel({ envRef: 'v2', stateValue: 'beta' }), { ref: 'v2', channel: null, forced: true });
  });
});

describe('describeChannelMismatch', () => {
  it('ta sama gałąź albo brak gita = brak komunikatu; inna = komunikat z obiema nazwami', () => {
    assert.equal(uc.describeChannelMismatch({ ref: 'stable', branch: 'stable' }), null);
    assert.equal(uc.describeChannelMismatch({ ref: 'stable', branch: null }), null);
    assert.match(uc.describeChannelMismatch({ ref: 'stable', branch: 'main' }), /„main”.*„stable”/);
  });
});

describe('readGitBranch', () => {
  it('gałąź z HEAD, odłączony HEAD i brak .git = null', () => {
    assert.equal(uc.readGitBranch('/r', () => 'ref: refs/heads/stable\n'), 'stable');
    assert.equal(uc.readGitBranch('/r', () => '0123456789abcdef0123456789abcdef01234567\n'), null);
    const enoent = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    assert.equal(uc.readGitBranch('/r', enoent), null);
  });
});
