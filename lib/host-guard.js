// Drugi guard przed obcą stroną w przeglądarce właściciela. `isCrossOriginRequest` porównuje
// Origin z Host, ale strona, która podmieni swój adres w DNS na adres tej maszyny, ma je
// zgodne. Zdradza ją tylko nagłówek Host: obca domena publiczna.
//
// Przechodzi każdy Host, którego nie da się podstawić przez publiczny DNS: adres IP, nazwa
// bez kropki, domeny lokalne, tailnet i nazwa tej maszyny. Sprawdzamy ruch z każdego adresu,
// nie tylko z loopbacku: serwer w tailnecie też jest osiągalny z przeglądarki właściciela.
// Własną domenę przed Pulsem dopisuje CLAUDE_CRON_ALLOWED_HOSTS (lista po przecinku).

const net = require('node:net');
const os = require('node:os');

const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa', '.ts.net'];

// „puls.local:7777” → „puls.local”, „[::1]:7777” → „::1”.
function hostName(header) {
  const text = String(header).trim().toLowerCase();
  if (text.startsWith('[')) return text.slice(1, Math.max(1, text.indexOf(']')));
  return text.replace(/:\d*$/, '').replace(/\.$/, '');
}

function isAllowedHost({ host, machineName = os.hostname(), env = process.env }) {
  // Brak Host = klient spoza przeglądarki (HTTP/1.0, surowe gniazdo).
  if (!host) return true;
  const name = hostName(host);
  if (net.isIP(name) || !name.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  if (name === String(machineName).toLowerCase()) return true;
  const extra = String(env.CLAUDE_CRON_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase());
  return extra.includes(name);
}

module.exports = { isAllowedHost, hostName };
