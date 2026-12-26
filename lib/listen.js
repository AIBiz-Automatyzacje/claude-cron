// Na jakich adresach Puls przyjmuje połączenia.
//
// macOS i Windows: tylko ta maszyna. Panel nie ma hasła, a rutyna to wykonanie dowolnego
// polecenia na koncie właściciela, więc sieć lokalna (biuro, kawiarnia) nie może go widzieć.
// Linux: bez zmian, wszystkie interfejsy. To serwery oglądane przez Tailscale i proxy
// `/api/vps/*`, a same pobierają kod w nocy — zmiana odcięłaby właścicielowi panel.
// Port z internetu zamyka tam UFW (scripts/install-vps.sh).
//
// Linux postawiony zwykłym `install.sh` nie ma tego firewalla, więc setup zapisuje mu w bazie
// `listen_host` = localhost (limitListenToThisMachine w setup/install.mjs).
//
// `CLAUDE_CRON_HOST` zmienia domyślny wybór: adres (np. Tailscale tej maszyny) dokłada go
// do loopbacku, `0.0.0.0` otwiera panel na całą sieć.

const http = require('node:http');
const net = require('node:net');

const LISTEN_HOST_STATE_KEY = 'listen_host';
const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];
const LOOPBACK_NAMES = new Set([...LOOPBACK_HOSTS, 'localhost']);
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '*']);
const PROBE_TIMEOUT_MS = 1000;

// Pierwszy adres jest wymagany, pozostałe są dodatkiem (patrz `listen`).
// `undefined` = wszystkie interfejsy, jak w `server.listen(port)`.
function resolveListenHosts({ platform = process.platform, env = process.env, saved = '' } = {}) {
  const configured = String(env.CLAUDE_CRON_HOST || saved || '').trim().toLowerCase();
  if (WILDCARD_HOSTS.has(configured)) return [undefined];
  if (LOOPBACK_NAMES.has(configured)) return [...LOOPBACK_HOSTS];
  // Loopback zostaje zawsze: pyta o niego hook autostartu, skill i Funnel.
  if (configured) return [...LOOPBACK_HOSTS, configured];
  return platform === 'linux' ? [undefined] : [...LOOPBACK_HOSTS];
}

// macOS i Windows pozwalają zająć 127.0.0.1:<port>, gdy inny proces trzyma ten sam port na
// wszystkich interfejsach (np. Puls sprzed aktualizacji). Bez tego sprawdzenia drugi proces
// nie dostałby EADDRINUSE i rutyny odpalałyby się podwójnie.
function isPortAnswering(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const finish = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

// `onListening` rusza po zajęciu pierwszego adresu. Błąd tego adresu trafia do zdarzenia
// 'error' serwera; błąd dodatkowego (brak IPv6, Tailscale jeszcze nie wstał) tylko do logu.
async function listen(server, { port, hosts = resolveListenHosts(), onListening, warn = console.warn }) {
  const [primary, ...extras] = hosts;
  if (primary !== undefined && await isPortAnswering(port, primary)) {
    const err = new Error(`listen EADDRINUSE: address already in use ${primary}:${port}`);
    server.emit('error', Object.assign(err, { code: 'EADDRINUSE', port, address: primary }));
    return;
  }
  server.listen(port, primary, () => {
    for (const host of extras) {
      const extra = http.createServer((req, res) => server.emit('request', req, res));
      extra.on('error', (err) => warn(`[server] Nie nasłuchuję na ${host}:${port}: ${err.message}`));
      extra.listen(port, host);
      server.once('close', () => extra.close());
    }
    onListening();
  });
}

module.exports = { LISTEN_HOST_STATE_KEY, resolveListenHosts, isPortAnswering, listen };
