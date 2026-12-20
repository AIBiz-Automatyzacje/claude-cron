const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const win = require('./autostart-win');

const NODE = 'C:\\Users\\Jan Kowalski\\claude-cron\\.node\\node-v22.17.0-win-x64\\node.exe';
const REPO = 'C:\\Users\\Jan Kowalski\\claude-cron';

describe('buildTaskXml', () => {
  const xml = win.buildTaskXml({ nodeBin: NODE, repoDir: REPO, userId: 'PC\\Jan' });

  it('zasilanie z baterii i brak limitu czasu (zagrożenie #2)', () => {
    assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
    assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
    assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  });

  it('uprawnienia standardowe, start przy logowaniu tego użytkownika (zagrożenie #3)', () => {
    assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
    assert.doesNotMatch(xml, /HighestAvailable/);
    assert.match(xml, /<LogonTrigger>[\s\S]*<UserId>PC\\Jan<\/UserId>/);
  });

  it('portable Node bez okna, ścieżka ze spacją jako jeden argument', () => {
    assert.match(xml, /<Command>conhost.exe<\/Command>/);
    assert.ok(xml.includes(`<Arguments>--headless &quot;${NODE}&quot; --disable-warning=ExperimentalWarning server.js --supervised</Arguments>`));
    assert.ok(xml.includes(`<WorkingDirectory>${REPO}</WorkingDirectory>`));
  });

  it('ponowna próba po awarii zamiast martwego Pulsa (zagrożenie #4)', () => {
    assert.match(xml, /<RestartOnFailure>\s*<Interval>PT5M<\/Interval>\s*<Count>3<\/Count>/);
  });

  it('znaki specjalne XML w ścieżce są escapowane', () => {
    const out = win.buildTaskXml({ nodeBin: 'C:\\A&B\\node.exe', repoDir: 'C:\\A&B', userId: 'u' });
    assert.ok(out.includes('C:\\A&amp;B'));
    assert.ok(!out.includes('C:\\A&B'));
  });

  it('brak wymaganych pól = błąd', () => {
    assert.throws(() => win.buildTaskXml({ nodeBin: NODE, repoDir: REPO }), /userId/);
  });
});

describe('encodeTaskXml', () => {
  it('UTF-16LE z BOM (schtasks /XML odrzuca UTF-8)', () => {
    const buf = win.encodeTaskXml('<a/>');
    assert.deepEqual([...buf.subarray(0, 2)], [0xff, 0xfe]);
    assert.equal(buf.subarray(2).toString('utf16le'), '<a/>');
  });
});

describe('parseTaskQuery', () => {
  it('Running (EN) i Uruchomione (PL) = biegnie', () => {
    assert.deepEqual(win.parseTaskQuery('"\\ClaudeCron","N/A","Running"\r\n'), { installed: true, running: true });
    assert.deepEqual(win.parseTaskQuery('"\\ClaudeCron","Nie dotyczy","Uruchomione"'), { installed: true, running: true });
  });

  it('Ready = zainstalowane, nie biegnie; puste wyjście = brak zadania', () => {
    assert.deepEqual(win.parseTaskQuery('"\\ClaudeCron","N/A","Ready"'), { installed: true, running: false });
    assert.deepEqual(win.parseTaskQuery(''), { installed: false, running: false });
  });
});

describe('installWin', () => {
  it('tworzy zadanie z pliku XML i sprząta plik także po błędzie schtasks', () => {
    const calls = [];
    const io = {
      tmpDir: () => 'T',
      writeFile: (file, content) => calls.push(['write', file, content.length > 0]),
      unlink: (file) => calls.push(['unlink', file]),
      schtasks: (args) => { calls.push(['schtasks', ...args]); throw new Error('Odmowa dostępu'); },
    };

    assert.throws(() => win.installWin({ nodeBin: NODE, repoDir: REPO }, io), /Odmowa dostępu/);

    const xmlFile = calls[0][1];
    assert.deepEqual(calls[1], ['schtasks', '/Create', '/TN', 'ClaudeCron', '/XML', xmlFile, '/F']);
    assert.deepEqual(calls[2], ['unlink', xmlFile]);
  });
});

describe('getWinStatus', () => {
  it('schtasks z kodem błędu (brak zadania) = nie zainstalowane', () => {
    const io = { schtasks: () => { throw new Error('ERROR: The system cannot find the file specified.'); } };
    assert.deepEqual(win.getWinStatus(io), { installed: false, running: false, platform: 'windows' });
  });
});
