// Proxy /api/vps/* → instancja na serwerze (panel w przeglądarce przełącza widok bez
// osobnego portu). Launcher łączy się z serwerem bezpośrednio i proxy nie używa.

const http = require('node:http');
const { VPS_API_URL } = require('../lib/config');
const db = require('../lib/db');
const { resolveVpsToken } = require('../lib/api-token');
const { NOT_HANDLED, json, error, parseBody } = require('./http');

function vpsHeaders() {
  const token = resolveVpsToken(db.getState);
  return token ? { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } : { 'Content-Type': 'application/json' };
}

function proxyToVps(req, res, targetPath) {
  if (!VPS_API_URL) {
    return error(res, 'VPS not configured (set CLAUDE_CRON_VPS_URL)', 503);
  }

  const url = new URL(targetPath, VPS_API_URL);
  const options = {
    hostname: url.hostname,
    port: url.port,
    path: url.pathname + url.search,
    method: req.method,
    // Token serwera dokłada proxy — przeglądarka nigdy go nie widzi (jak sekrety powiadomień).
    headers: vpsHeaders(),
    timeout: 30000,
  };

  const proxy = http.request(options, (proxyRes) => {
    let body = '';
    proxyRes.on('data', chunk => body += chunk);
    proxyRes.on('end', () => {
      res.writeHead(proxyRes.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
    });
  });

  let responded = false;
  proxy.on('error', (err) => {
    if (responded) return;
    responded = true;
    error(res, `VPS unreachable: ${err.message}`, 502);
  });

  proxy.on('timeout', () => {
    if (responded) return;
    responded = true;
    proxy.destroy();
    error(res, 'VPS timeout', 504);
  });

  if (req.method !== 'GET' && req.method !== 'DELETE') {
    let reqBody = '';
    req.on('data', chunk => reqBody += chunk);
    req.on('end', () => proxy.end(reqBody));
  } else {
    proxy.end();
  }
}

async function handle(req, res, { method, path: urlPath, segments, params }, ctx) {
  // Proxy /api/vps/* -> VPS instance /api/*
  if (urlPath.startsWith('/api/vps/')) {
    const targetPath = '/api/' + urlPath.slice('/api/vps/'.length);
    const qs = req.url.includes('?') ? '?' + req.url.split('?')[1] : '';
    return proxyToVps(req, res, targetPath + qs);
  }

  return NOT_HANDLED;
}

module.exports = { handle };
