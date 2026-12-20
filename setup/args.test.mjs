import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { autoPortAnswer, parseSetupArgs, resolveWorkspaceNonInteractive, validateClaudeBin } from './args.mjs';

describe('parseSetupArgs', () => {
  it('bez flag: tryb interaktywny jak dotąd', () => {
    assert.deepEqual(parseSetupArgs([]), {
      yes: false, workspace: null, port: null, claudeBin: null, autostart: true, open: true, help: false,
    });
  });

  it('pełny zestaw z Launchera, oba zapisy wartości', () => {
    const opts = parseSetupArgs(['--yes', '--workspace', '/v/vault', '--port=auto', '--claude=/opt/claude', '--no-open']);
    assert.equal(opts.yes, true);
    assert.equal(opts.workspace, '/v/vault');
    assert.equal(opts.port, 'auto');
    assert.equal(opts.claudeBin, '/opt/claude');
    assert.equal(opts.open, false);
    assert.equal(opts.autostart, true);
  });

  it('port liczbowy i -y, --no-autostart', () => {
    const opts = parseSetupArgs(['-y', '--port', '7790', '--no-autostart']);
    assert.equal(opts.port, 7790);
    assert.equal(opts.autostart, false);
  });

  it('nieznana flaga (literówka) to błąd, nie cisza', () => {
    assert.throws(() => parseSetupArgs(['--worksapce', '/v']), /Nieznana opcja: --worksapce/);
  });

  it('flaga bez wartości albo z następną flagą zamiast wartości', () => {
    assert.throws(() => parseSetupArgs(['--workspace']), /--workspace wymaga wartości/);
    assert.throws(() => parseSetupArgs(['--workspace', '--yes']), /--workspace wymaga wartości/);
    assert.throws(() => parseSetupArgs(['--claude=']), /--claude wymaga wartości/);
  });

  it('zły port', () => {
    assert.throws(() => parseSetupArgs(['--port', '70000']), /--port/);
    assert.throws(() => parseSetupArgs(['--port', 'abc']), /--port/);
  });
});

describe('resolveWorkspaceNonInteractive', () => {
  const exists = (p) => p === path.resolve('/v/vault') || p === path.resolve('/v/zapisany');

  it('flaga ma pierwszeństwo przed zapisaną konfiguracją', () => {
    assert.equal(
      resolveWorkspaceNonInteractive({ flag: '/v/vault', persisted: '/v/zapisany', exists }),
      path.resolve('/v/vault'),
    );
  });

  it('bez flagi bierze zapisany workspace (aktualizacja przez Launcher)', () => {
    assert.equal(resolveWorkspaceNonInteractive({ persisted: '/v/zapisany', exists }), path.resolve('/v/zapisany'));
  });

  it('brak jakiegokolwiek źródła = błąd, nie katalog domowy', () => {
    assert.throws(() => resolveWorkspaceNonInteractive({ exists }), /wymaga folderu workspace/);
  });

  it('nieistniejący folder = błąd', () => {
    assert.throws(() => resolveWorkspaceNonInteractive({ flag: '/nie/ma', exists }), /nie istnieje/);
  });
});

describe('autoPortAnswer', () => {
  it('auto podaje następny port, sztywny port nie podaje nic', () => {
    assert.equal(autoPortAnswer('auto')(7777), '7778');
    assert.equal(autoPortAnswer(7777)(7777), '');
    assert.equal(autoPortAnswer('auto')(65535), '');
  });
});

describe('validateClaudeBin', () => {
  const abs = path.resolve('/opt/claude');

  it('absolutna istniejąca ścieżka przechodzi', () => {
    assert.equal(validateClaudeBin(abs, () => true), abs);
  });

  it('ścieżka względna albo brak pliku = błąd', () => {
    assert.throws(() => validateClaudeBin('claude', () => true), /ścieżki absolutnej/);
    assert.throws(() => validateClaudeBin(abs, () => false), /nie istnieje/);
  });
});
