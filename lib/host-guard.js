// Drugi guard przed obcą stroną w przeglądarce właściciela. `isCrossOriginRequest` porównuje
// Origin z Host, ale strona, która podmieni swój adres w DNS na adres tej maszyny, ma je
// zgodne. Zdradza ją tylko nagłówek Host.
//
// Dlatego przechodzą wyłącznie nazwy, które należą do tej maszyny: localhost, adres IP,
// nazwa komputera (też z `.local`), jej nazwa w Tailscale i wpisy z CLAUDE_CRON_ALLOWED_HOSTS.
// Końcówka nazwy niczego nie dowodzi, bo w cudzej sieci każdy może rozdawać nazwy `.lan`.
// Sprawdzamy ruch z każdego adresu, nie tylko z loopbacku: serwer w tailnecie też jest
// osiągalny z przeglądarki właściciela.

const net = require('node:net');
const os = require('node:os');
const { execFile } = require('node:child_process');

const TAILSCALE_BINS = {
  darwin: ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'],
  win32: ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe'],
};
const TAILSCALE_TIMEOUT_MS = 3000;
// Nieznana nazwa nie może odpalać procesu przy każdym żądaniu.
const TAILSCALE_REFRESH_MS = 60_000;

// „puls.local:7777” → „puls.local”, „[::1]:7777” → „::1”.
function hostName(header) {
  const text = String(header).trim().toLowerCase();
  if (text.startsWith('[')) return text.slice(1, Math.max(1, text.indexOf(']')));
  return text.replace(/:\d*$/, '').replace(/\.$/, '');
}

// „MacBook.local” i „srv1.dostawca.pl” → pełna nazwa, pierwszy człon i pierwszy człon z `.local`.
function machineNames(machineName) {
  const full = hostName(machineName);
  const short = full.split('.')[0];
  return short ? [full, short, `${short}.local`] : [];
}

// Funnel wystawia maszynę pod jej własną nazwą Tailscale, a adres wpisuje właściciel.
function webhookBaseName(env) {
  try {
    return [new URL(env.WEBHOOK_BASE_URL).hostname.toLowerCase()];
  } catch {
    return [];
  }
}

function isAllowedHost({ host, machineName = os.hostname(), tailscaleNames = [], env = process.env }) {
  // Brak Host = klient spoza przeglądarki (HTTP/1.0, surowe gniazdo).
  if (!host) return true;
  const name = hostName(host);
  if (net.isIP(name)) return true;
  const extra = String(env.CLAUDE_CRON_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return ['localhost', ...machineNames(machineName), ...tailscaleNames, ...webhookBaseName(env), ...extra].includes(name);
}

// `tailscale status --json` → [„srv.tail1234.ts.net”, „srv”]. MagicDNS otwiera obie formy.
function parseTailscaleNames(stdout) {
  try {
    const name = hostName(JSON.parse(stdout).Self.DNSName);
    return name.includes('.') ? [name, name.split('.')[0]] : [];
  } catch {
    return [];
  }
}

async function readTailscaleNames({ platform = process.platform, run = execFile } = {}) {
  for (const bin of TAILSCALE_BINS[platform] || ['tailscale']) {
    const stdout = await new Promise((resolve) => {
      const options = { timeout: TAILSCALE_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
      run(bin, ['status', '--json', '--peers=false'], options, (err, out) => resolve(err ? '' : out));
    });
    const names = parseTailscaleNames(stdout);
    if (names.length > 0) return names;
  }
  return [];
}

// O nazwę w Tailscale pytamy dopiero, gdy przyjdzie nieznana nazwa: Tailscale bywa
// uruchamiany po Pulsie, a maszynę można przemianować bez restartu serwera.
function createHostGuard({ readNames = readTailscaleNames, now = Date.now, machineName, env, warn = console.warn } = {}) {
  let tailscaleNames = [];
  let refreshedAt = -Infinity;
  let refreshing = null;
  let lastRejected = null;

  const check = (host) => isAllowedHost({ host, tailscaleNames, machineName, env });
  const refresh = () => {
    if (!refreshing && now() - refreshedAt >= TAILSCALE_REFRESH_MS) {
      refreshedAt = now();
      refreshing = readNames()
        .then((names) => { if (names.length > 0) tailscaleNames = names; })
        .finally(() => { refreshing = null; });
    }
    return refreshing;
  };

  return {
    async allows(host) {
      if (check(host)) return true;
      const name = hostName(host);
      if (name.endsWith('.ts.net') || !name.includes('.')) {
        await refresh();
        if (check(host)) return true;
      }
      if (name !== lastRejected) {
        lastRejected = name;
        warn(`[server] Odrzucam nieznaną nazwę ${JSON.stringify(name)} w nagłówku Host. Jeśli to Twoja nazwa, dopisz ją do CLAUDE_CRON_ALLOWED_HOSTS.`);
      }
      return false;
    },
  };
}

module.exports = { isAllowedHost, hostName, parseTailscaleNames, readTailscaleNames, createHostGuard };
