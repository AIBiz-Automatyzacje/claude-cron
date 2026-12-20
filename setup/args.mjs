// Setup Pulsa — flagi trybu bez pytań (instalacja z Launchera jednym przyciskiem).
// Bez flag setup działa jak dotąd (pytania w terminalu). Z `--yes` nie pyta o nic:
// wartości bierze z flag, z zapisanej konfiguracji albo z bezpiecznych domyślnych,
// a czego nie da się ustalić bez człowieka (workspace), kończy się błędem zamiast
// zgadywania. Powiadomienia, skrzynka i VPS zostają na ekran Ustawień po instalacji.

import fs from 'node:fs';
import path from 'node:path';

export const SETUP_USAGE = [
  'Użycie: node setup.mjs [opcje]',
  '',
  '  --yes, -y              bez pytań (wymaga workspace z flagi albo zapisanej konfiguracji)',
  '  --workspace <ścieżka>  folder workspace (vault); bez okna wyboru folderu',
  '  --port <auto|numer>    port dashboardu; auto = pierwszy wolny od 7777',
  '  --claude <ścieżka>     absolutna ścieżka do binarki claude (zapisywana dla autostartu)',
  '  --no-autostart         nie ustawiaj autostartu',
  '  --no-open              nie otwieraj przeglądarki po instalacji',
  '  --help, -h             ta pomoc',
].join('\n');

// Flagi z wartością — jedna lista dla obu zapisów (`--port 7790` i `--port=7790`).
const VALUE_FLAGS = new Set(['--workspace', '--port', '--claude']);

// Czysty parser argv (bez process.argv: testowalny i niezależny od sposobu wywołania).
// Nieznana flaga = błąd, nie cisza: literówka w `--worksapce` z Launchera dałaby
// instalację w złym folderze, a user zobaczyłby „Gotowe”.
export function parseSetupArgs(argv = []) {
  const opts = { yes: false, workspace: null, port: null, claudeBin: null, autostart: true, open: true, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eq > 0 ? raw.slice(0, eq) : raw;

    if (VALUE_FLAGS.has(flag)) {
      let value;
      if (eq > 0) {
        value = raw.slice(eq + 1);
      } else {
        value = argv[i + 1];
        i += 1;
      }
      if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) {
        throw new Error(`Flaga ${flag} wymaga wartości.\n\n${SETUP_USAGE}`);
      }
      if (flag === '--workspace') opts.workspace = value;
      else if (flag === '--claude') opts.claudeBin = value;
      else opts.port = parsePortFlag(value);
      continue;
    }

    switch (flag) {
      case '--yes': case '-y': opts.yes = true; break;
      case '--no-autostart': opts.autostart = false; break;
      case '--no-open': opts.open = false; break;
      case '--help': case '-h': opts.help = true; break;
      default:
        throw new Error(`Nieznana opcja: ${raw}\n\n${SETUP_USAGE}`);
    }
  }
  return opts;
}

function parsePortFlag(value) {
  if (value === 'auto') return 'auto';
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--port: oczekiwano „auto” albo liczby 1-65535, dostałem „${value}”.`);
  }
  return port;
}

// Workspace w trybie --yes: flaga → zapisana konfiguracja → błąd. Domyślnego katalogu
// domowego NIE bierzemy: rutyny piszą do workspace'u, więc zgadnięty folder to realne
// pliki usera w złym miejscu.
export function resolveWorkspaceNonInteractive({ flag, persisted, env, exists = fs.existsSync }) {
  const candidate = [flag, env, persisted].find((v) => typeof v === 'string' && v.trim() !== '');
  if (!candidate) {
    throw new Error('Tryb --yes wymaga folderu workspace: podaj --workspace <ścieżka>.');
  }
  const workspace = path.resolve(candidate.trim());
  if (!exists(workspace)) {
    throw new Error(`Folder workspace nie istnieje: ${workspace}`);
  }
  return workspace;
}

// Odpowiedź „podaj inny port” bez człowieka: przy `--port auto` następny numer, przy
// sztywnym porcie brak odpowiedzi (resolveDashboardPort rzuci czytelnym błędem —
// Launcher prosił o TEN port, więc cicha zmiana byłaby gorsza niż błąd).
export function autoPortAnswer(portFlag) {
  return (busyPort) => (portFlag === 'auto' && busyPort < 65535 ? String(busyPort + 1) : '');
}

// Ścieżka do `claude` z flagi: musi być absolutna i istnieć. Plist i zadanie Windows
// zamrażają PATH z chwili instalacji, a aplikacja okienkowa (Obsidian) ma go ubogiego —
// stąd zagrożenie #1: Puls bez absolutnej ścieżki nie znajduje `claude`.
export function validateClaudeBin(value, exists = fs.existsSync) {
  if (!path.isAbsolute(value)) {
    throw new Error(`--claude wymaga ścieżki absolutnej, dostałem „${value}”.`);
  }
  if (!exists(value)) {
    throw new Error(`--claude: plik nie istnieje: ${value}`);
  }
  return value;
}
