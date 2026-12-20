// Plik instancji (zagrożenie #5 z planu 2.0): Launcher musi znaleźć port Pulsa, także
// po instalacji z `--port auto`. Ścieżka: wskaźnik ~/.claude-cron-home → katalog
// instalacji → data/instance.json. Plik leży obok bazy (dirname DB_PATH), więc instancja
// testowa z własną bazą nie nadpisuje pliku produkcji.
//
// Zapis atomowy (tmp + rename): Launcher czyta plik w dowolnej chwili i nie może trafić
// na połowę JSON-a. Przy zamknięciu kasujemy plik tylko, gdy wciąż jest nasz (pid) —
// nowszy proces mógł go już nadpisać.

const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'instance.json';

function instanceFilePath(dbPath) {
  return path.join(path.dirname(dbPath), FILE_NAME);
}

function buildInstanceInfo({ port, pid, repoDir, apiVersion, now = new Date() }) {
  return { port, pid, repo_dir: repoDir, api_version: apiVersion, started_at: now.toISOString() };
}

function writeInstanceFile(file, info, fsImpl = fs) {
  const tmp = `${file}.${info.pid}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, 'utf-8');
  fsImpl.renameSync(tmp, file);
}

function removeInstanceFile(file, pid, fsImpl = fs) {
  try {
    const current = JSON.parse(fsImpl.readFileSync(file, 'utf-8'));
    if (current.pid !== pid) return false;
    fsImpl.rmSync(file, { force: true });
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[instance] Nie usunięto ${file}: ${err.message}`);
    return false;
  }
}

module.exports = { FILE_NAME, instanceFilePath, buildInstanceInfo, writeInstanceFile, removeInstanceFile };
