// Setup Pulsa — Port dashboardu: wybór, wykrywanie kolizji z cudzym procesem albo innym Pulsem, ping /api/status.
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { readPersistedEnvVar } from './env.mjs';
import { REPO_DIR } from './shared.mjs';

// Dashboard claude-cron — domyślny port (lib/config.js: CLAUDE_CRON_PORT || 7777).
// Realny port setupu ustala resolveDashboardPort: kolizja z cudzym procesem jest błędem,
// kolizja z NASZĄ starą instancją to zwykły re-run instalatora.
export const DEFAULT_DASHBOARD_PORT = 7777;

// OTHER_PULS: na porcie działa Puls, ale z INNEGO katalogu instalacji (od Unitu 7 katalog
// jest wyborem usera, więc druga instancja obok pierwszej to scenariusz realny). Traktujemy
// go jak kolizję, nie jak re-run — inaczej setup adoptowałby cudzy proces, nowa instalacja
// nigdy by nie wstała, a hook autostartu celowałby w ten sam port z innego katalogu.
export const PORT_STATE = { FREE: 'free', OURS: 'ours', OTHER_PULS: 'other-puls', FOREIGN: 'foreign' };

// Ile razy pytamy o zastępczy port, zanim uznamy, że instalacja nie ma gdzie wstać.
export const PORT_RESOLVE_ATTEMPTS = 5;

// Cap odpowiedzi z sondowanego portu. Nasz /api/status to ~400 B; 64 KB zostawia zapas
// na rozrost kontraktu, a odcina proces, który streamuje bez końca (sondujemy CUDZY port).
export const STATUS_PAYLOAD_MAX_BYTES = 64 * 1024;

export function buildDashboardUrl(port) {
  return `http://localhost:${port}`;
}

// === Pure helper: odpowiedź o port → numer albo null (nieakceptowalne) ===
// Puste → fallback (Enter zostawia bieżącą wartość). Sama cyfra nie wystarcza: 0 i >65535
// są nieadresowalne, a śmieć („7777x") cicho wylądowałby w CLAUDE_CRON_PORT, gdzie
// parseInt zjadłby ogon i serwer wstałby na innym porcie niż wypisany link.
export function parsePortAnswer(input, fallback = null) {
  const value = String(input ?? '').trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

// === Pure helper: czy odpowiedź z portu to NASZ dashboard ===
// Kotwica po ZESTAWIE pól kontraktu GET /api/status (server.js), nie po luźnym substringu:
// na zajętym porcie może siedzieć dowolne API zwracające JSON, a fałszywe „to nasze"
// kazałoby instalatorowi zignorować realną kolizję i zameldować sukces z martwym serwerem.
export function isPulsStatusPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return ['uptime', 'queue_length', 'total_jobs', 'enabled_jobs'].every(
    (key) => typeof payload[key] === 'number',
  );
}

// === Pure helper: czy Puls z portu to TA SAMA instalacja co konfigurowana ===
// `repo_dir` z GET /api/status vs katalog tego setupu. Brak pola (instancja sprzed tej
// wersji) = „nie wiem" → null, NIE „to nie my": wymuszanie zmiany portu na zwykłym
// re-runie nad starym daemonem byłoby gorsze niż ostrzeżenie (pole zniknie po restarcie).
export function isSameInstallation(statusPayload, repoDir) {
  const reported = statusPayload?.repo_dir;
  if (typeof reported !== 'string' || !reported || !repoDir) return null;
  return path.resolve(reported) === path.resolve(repoDir);
}

// === Pure helper: stan portu z sygnałów (bind-test + odpowiedź /api/status + katalog) ===
export function classifyPortState({ bindable, statusPayload, repoDir = null }) {
  if (bindable) return PORT_STATE.FREE;
  if (!isPulsStatusPayload(statusPayload)) return PORT_STATE.FOREIGN;
  return isSameInstallation(statusPayload, repoDir) === false
    ? PORT_STATE.OTHER_PULS
    : PORT_STATE.OURS;
}

export function buildOtherPulsMessage(port) {
  return [
    `[warn] Port ${port} trzyma Puls z INNEGO katalogu instalacji — to nie jest re-run tej instalacji.`,
    '       Dwie instancje na jednym porcie nie wstaną: podaj inny port albo zatrzymaj tamtą instancję.',
    `       Kto trzyma port: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
  ].join('\n');
}

export function buildPortBusyMessage(port) {
  return [
    `[warn] Port ${port} zajmuje inny program (to nie jest Puls).`,
    '       Zwolnij go albo podaj inny port — dashboard, autostart i serwer użyją tej samej wartości.',
    `       Kto trzyma port: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
    `       (Windows: Get-NetTCPConnection -LocalPort ${port} | Select-Object OwningProcess)`,
  ].join('\n');
}

export function buildPortReuseMessage(port) {
  return `[ok] Na porcie ${port} działa już Puls — to re-run instalatora, nie kolizja.`;
}

// === Wybór portu dashboardu (DI: probePort/askPort/log — testowalne bez gniazd) ===
// Zwraca { port, reused }. FOREIGN → komunikat z numerem portu + pytanie o zastępczy;
// brak akceptowalnej odpowiedzi → rzuca. Fail-fast jest tu sednem R9: instalacja
// kończąca się „sukcesem" na zajętym porcie zostawia usera z martwym dashboardem.
export async function resolveDashboardPort({ initialPort, probePort, askPort, log = console.log }) {
  let port = initialPort;
  for (let attempt = 0; attempt < PORT_RESOLVE_ATTEMPTS; attempt += 1) {
    const state = await probePort(port);
    if (state === PORT_STATE.FREE) {
      return { port, reused: false };
    }
    if (state === PORT_STATE.OURS) {
      log(buildPortReuseMessage(port));
      return { port, reused: true };
    }
    // OTHER_PULS i FOREIGN idą tą samą ścieżką (pytanie o zastępczy port), różnią się
    // wyłącznie komunikatem — „inny Puls" wymaga innej porady niż „obcy program".
    log(state === PORT_STATE.OTHER_PULS ? buildOtherPulsMessage(port) : buildPortBusyMessage(port));
    const answer = parsePortAnswer(await askPort(port), null);
    if (answer === null) {
      throw new Error(
        `Port ${port} zajmuje inny program, a nie podano poprawnego portu zastępczego (1-65535). `
        + 'Zwolnij port albo uruchom instalator ponownie.',
      );
    }
    port = answer;
  }
  throw new Error(
    `Nie znalazłem wolnego portu dla dashboardu po ${PORT_RESOLVE_ATTEMPTS} próbach `
    + '— zwolnij port i uruchom instalator ponownie.',
  );
}

// === I/O shell: GET /api/status z podanego portu → sparsowany JSON albo null ===
// Zwracamy CIAŁO, nie sam fakt odpowiedzi: „ktoś odpowiada na tym porcie" nie znaczy
// „to Puls" (learned pattern: potwierdzaj stan faktyczny, nie kod wyjścia).
export function fetchStatusPayload(port) {
  return new Promise((resolve) => {
    const req = http.get(`${buildDashboardUrl(port)}/api/status`, { timeout: 1000 }, (res) => {
      // Zbieramy BUFORY, nie string: bez `setEncoding` każdy chunk ma `length` w bajtach,
      // więc cap mierzy to, co deklaruje jego nazwa. Po `setEncoding('utf-8')` liczylibyśmy
      // jednostki UTF-16 — przy wielobajtowym UTF-8 realny limit byłby nawet 3× wyższy.
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        // Twardy cap: na sondowanym porcie siedzi NIEZNANY proces, a `timeout` pilnuje
        // tylko BEZCZYNNOŚCI socketu — równy strumień danych nigdy go nie wyzwoli.
        // Bez tego sondowanie portu rosłoby w pamięci i nie kończyło się nigdy.
        bytes += chunk.length;
        if (bytes > STATUS_PAYLOAD_MAX_BYTES) {
          req.destroy();
          resolve(null); // nadmiarowa odpowiedź = na pewno nie nasz /api/status
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
        } catch {
          resolve(null); // cudze API na tym porcie — nie nasze, ale też nie awaria setupu
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

// === I/O shell: ping dashboardu — true tylko gdy odpowiada NASZ serwer ===
export async function pingDashboard(port) {
  return isPulsStatusPayload(await fetchStatusPayload(port));
}

// Bind-test idzie po WILDCARDZIE i po LOOPBACKU. Na macOS/BSD bind na 0.0.0.0 UDAJE SIĘ,
// gdy obcy proces trzyma 127.0.0.1:<port> (bardziej szczegółowy bind wygrywa ruch), więc
// sam wildcard klasyfikował typowy dev-serwer na loopbacku jako „port wolny" i instalacja
// kończyła się sukcesem z dashboardem pod cudzą aplikacją.
export const PROBE_BIND_HOSTS = ['0.0.0.0', '127.0.0.1'];

export function bindOnce(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

// === I/O shell: czy port da się zbindować (wildcard ORAZ loopback) ===
export async function isPortBindable(port) {
  for (const host of PROBE_BIND_HOSTS) {
    if (!(await bindOnce(port, host))) {
      return false;
    }
  }
  return true;
}

// === I/O shell: stan portu = bind-test + (gdy zajęty) odpowiedź /api/status ===
// Rozpoznanie po kontrakcie API, nie po nazwie procesu z lsof/Get-NetTCPConnection —
// tamte narzędzia różnią się per OS i wersja, a i tak nie powiedzą, czyj to serwer.
export async function probeDashboardPort(port, repoDir = REPO_DIR) {
  const bindable = await isPortBindable(port);
  const statusPayload = bindable ? null : await fetchStatusPayload(port);
  return classifyPortState({ bindable, statusPayload, repoDir });
}

// === Pure helper: port startowy z dwóch źródeł (env sesji + wartość utrwalona) ===
// Env żyjącego terminala bywa NIEŚWIEŻE (learned pattern 2026-07-07): poprzedni setup
// mógł zapisać 8080 do RC/rejestru, a stary terminal nadal nie ma zmiennej. Bez sięgnięcia
// po wartość utrwaloną pytalibyśmy o port 7777, uznali go za wolny i postawili DRUGIEGO
// demona na tej samej bazie (dwa schedulery = podwójne odpalanie jobów).
export function pickInitialPort({ envValue, persistedValue, log = () => {} }) {
  const rawEnv = String(envValue ?? '').trim();
  if (rawEnv) {
    const fromEnv = parsePortAnswer(rawEnv, null);
    if (fromEnv !== null) return fromEnv;
    log(
      `[warn] CLAUDE_CRON_PORT="${rawEnv}" to nie jest poprawny port `
      + `(1-65535) — używam ${DEFAULT_DASHBOARD_PORT}.`,
    );
    return DEFAULT_DASHBOARD_PORT;
  }
  const fromPersisted = parsePortAnswer(persistedValue, null);
  if (fromPersisted !== null) {
    log(`[info] Port ${fromPersisted} z poprzedniej instalacji (env tej sesji jest puste).`);
    return fromPersisted;
  }
  return DEFAULT_DASHBOARD_PORT;
}

// === I/O shell: port startowy = env sesji, a gdy puste — wartość utrwalona ===
export function resolveInitialPort() {
  return pickInitialPort({
    envValue: process.env.CLAUDE_CRON_PORT,
    persistedValue: readPersistedEnvVar('CLAUDE_CRON_PORT'),
    log: console.log,
  });
}
