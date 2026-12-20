// Autostart Pulsa na Windowsie: zadanie Harmonogramu zadań definiowane z XML.
//
// Dlaczego XML, a nie `schtasks /Create /SC ONLOGON` (zagrożenia #2 i #3 z planu 2.0):
//  - zadanie z linii komend ma domyślnie „uruchamiaj tylko na zasilaczu”, „zatrzymaj po
//    przejściu na baterię” i limit 72 h — laptop na baterii nie startował Pulsa, a po
//    trzech dniach Harmonogram ubijał go po cichu;
//  - stara wersja używała `/RL HIGHEST` (bez admina zadanie się nie tworzyło) i systemowego
//    `node` z PATH (instalator celowo nie dotyka systemowego Node).
// Start bez okna: `conhost.exe --headless` — zwykłe uruchomienie node.exe w sesji
// użytkownika otwiera okno konsoli, którego zamknięcie zabija Pulsa.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WIN_TASK_NAME = 'ClaudeCron';
// Ponowne próby po awarii: Harmonogram sam wstaje Pulsa po 5 min, najwyżej 3 razy
// (zagrożenie #4: martwy Puls bez ponownej próby jest gorszy niż krótka przerwa).
const RESTART_INTERVAL = 'PT5M';
const RESTART_COUNT = 3;

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Cytowanie argumentu dla linii komend Windows (CommandLineToArgvW): ścieżka ze spacją
// („C:\Users\Jan Kowalski\…”) musi być jednym argumentem.
function winQuote(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

// Czysty generator definicji zadania. `userId` w formacie DOMENA\użytkownik — zadanie
// startuje przy logowaniu TEGO użytkownika i z jego uprawnieniami (LeastPrivilege).
function buildTaskXml({ nodeBin, repoDir, userId }) {
  if (!nodeBin || !repoDir || !userId) {
    throw new Error('buildTaskXml: wymagane nodeBin, repoDir i userId');
  }
  const args = `--headless ${winQuote(nodeBin)} --disable-warning=ExperimentalWarning server.js --supervised`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Puls (claude-cron): harmonogram agentów Claude Code</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${escapeXml(userId)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${escapeXml(userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>${RESTART_INTERVAL}</Interval>
      <Count>${RESTART_COUNT}</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${escapeXml(args)}</Arguments>
      <WorkingDirectory>${escapeXml(repoDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

// schtasks /XML wymaga UTF-16 z BOM — plik UTF-8 z deklaracją UTF-16 odrzuca
// komunikatem o błędzie składni, bez wskazania, że chodzi o kodowanie.
function encodeTaskXml(xml) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
}

// Czysty parser `schtasks /Query /TN … /FO CSV /NH`: "\TaskName","Next Run","Status".
// Status zależy od języka systemu („Running”/„Uruchomione”…), więc „biegnie” rozpoznajemy
// tylko po angielskim i polskim brzmieniu; nieznane = nie wiemy, raportujemy false.
const RUNNING_STATUSES = new Set(['running', 'uruchomione', 'uruchomiony', 'wykonywanie']);
function parseTaskQuery(output) {
  const line = String(output).split(/\r?\n/).find((l) => l.trim() !== '');
  if (!line) return { installed: false, running: false };
  const cols = line.split('","').map((c) => c.replace(/^"|"$/g, '').trim());
  const status = (cols[2] || '').toLowerCase();
  return { installed: true, running: RUNNING_STATUSES.has(status) };
}

function currentUserId(env = process.env) {
  const user = env.USERNAME || os.userInfo().username;
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
}

const REAL_IO = {
  schtasks: (args, options = {}) => execFileSync('schtasks', args, { windowsHide: true, ...options }),
  writeFile: (file, content) => fs.writeFileSync(file, content),
  unlink: (file) => fs.rmSync(file, { force: true }),
  tmpDir: () => os.tmpdir(),
};

function installWin({ nodeBin, repoDir }, io = REAL_IO) {
  const xmlFile = path.join(io.tmpDir(), `puls-autostart-${process.pid}.xml`);
  io.writeFile(xmlFile, encodeTaskXml(buildTaskXml({ nodeBin, repoDir, userId: currentUserId() })));
  try {
    // /F nadpisuje istniejące zadanie (re-run setupu, zmiana ścieżki Node po aktualizacji).
    io.schtasks(['/Create', '/TN', WIN_TASK_NAME, '/XML', xmlFile, '/F'], { stdio: 'pipe' });
  } finally {
    io.unlink(xmlFile);
  }
  return WIN_TASK_NAME;
}

// Uruchomienie zadania teraz (bez czekania na logowanie) — po instalacji i po aktualizacji.
function runWinTask(io = REAL_IO) {
  io.schtasks(['/Run', '/TN', WIN_TASK_NAME], { stdio: 'pipe' });
}

function uninstallWin(io = REAL_IO) {
  try {
    io.schtasks(['/Delete', '/TN', WIN_TASK_NAME, '/F'], { stdio: 'pipe' });
    return true;
  } catch (err) {
    // Brak zadania to normalny stan przy deinstalacji — nie przerywamy, ale zostawiamy ślad.
    console.warn(`[autostart-win] schtasks /Delete: ${err.message.split('\n')[0]}`);
    return false;
  }
}

function getWinStatus(io = REAL_IO) {
  try {
    const out = io.schtasks(['/Query', '/TN', WIN_TASK_NAME, '/FO', 'CSV', '/NH'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    return { ...parseTaskQuery(out), platform: 'windows' };
  } catch {
    // schtasks kończy się kodem ≠ 0, gdy zadania nie ma — to odpowiedź, nie awaria.
    return { installed: false, running: false, platform: 'windows' };
  }
}

module.exports = {
  WIN_TASK_NAME,
  buildTaskXml,
  encodeTaskXml,
  parseTaskQuery,
  currentUserId,
  installWin,
  runWinTask,
  uninstallWin,
  getWinStatus,
};
