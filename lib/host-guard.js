// Ochrona przed DNS rebinding. Strona evil.com potrafi podmienić swój adres DNS na 127.0.0.1
// i z przeglądarki właściciela wołać `http://evil.com:7777/api/jobs`. Dla przeglądarki to
// ta sama domena, więc guard cross-origin (Origin ≠ Host) przepuszcza, a rutyna z dowolnym
// promptem to wykonanie kodu na jego koncie. Zdradza ją tylko nagłówek Host: obca domena
// publiczna, choć połączenie przyszło z tej samej maszyny.
//
// Sprawdzamy wyłącznie loopback: ruch z sieci pilnuje tryb tokenu (lib/api-token.js).
// Przechodzi każdy Host, którego nie da się podstawić przez publiczny DNS: adres IP, nazwa
// bez kropki, domeny lokalne, tailnet i nazwa tej maszyny. Własną domenę przed Pulsem
// (np. przez reverse proxy) dopisuje CLAUDE_CRON_ALLOWED_HOSTS (lista po przecinku).

const net = require('node:net');
const os = require('node:os');
const { isLoopback } = require('./api-token');

const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa', '.ts.net'];

// „puls.local:7777” → „puls.local”, „[::1]:7777” → „::1”.
function hostName(header) {
  const text = String(header).trim().toLowerCase();
  if (text.startsWith('[')) return text.slice(1, Math.max(1, text.indexOf(']')));
  return text.replace(/:\d*$/, '').replace(/\.$/, '');
}

function isAllowedHost({ host, remoteAddress, machineName = os.hostname(), env = process.env }) {
  // Brak Host = klient spoza przeglądarki (HTTP/1.0, surowe gniazdo).
  if (!host || !isLoopback(remoteAddress)) return true;
  const name = hostName(host);
  if (net.isIP(name) || !name.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  if (name === String(machineName).toLowerCase()) return true;
  const extra = String(env.CLAUDE_CRON_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase());
  return extra.includes(name);
}

module.exports = { isAllowedHost, hostName };
