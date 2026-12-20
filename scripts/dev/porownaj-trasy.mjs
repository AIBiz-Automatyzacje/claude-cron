#!/usr/bin/env node
// [Różnicowy] Stara i nowa wersja serwera dostają te same losowe ciągi żądań HTTP
// i muszą odpowiedzieć tak samo (status + ciało po normalizacji zmiennych pól).
// Do migracji i refaktorów routera — pierwszy raz dla podziału server.js → routes/ (#27).
//
//   node scripts/dev/porownaj-trasy.mjs <stara-ref> [nowa-ref|.] [--ciagi 40] [--seed 1]
//
// Każda wersja startuje z czystą bazą w katalogu tymczasowym, z atrapą claude i bez
// wyjścia do sieci (VPS = port 9). Ciągi są stanowe (POST tworzy rutynę, potem PUT/GET/
// DELETE na niej), więc łapią też różnice w zapisie, nie tylko w kodach odpowiedzi.
//
// Poza porównaniem: wyzwalanie i przerywanie runów (wynik zależy od czasu atrapy)
// oraz /api/update (woła git). Trasy, które dodała nowa wersja, podaj w --pomin.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as fc from 'fast-check';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FAKE_CLAUDE = path.join(REPO, 'scripts/dev/fake-claude.mjs');
const BASE_PORT = 7820;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ciagi: { type: 'string', default: '40' },
    seed: { type: 'string', default: '1' },
    pomin: { type: 'string', multiple: true, default: [] },
    'pomin-klucz': { type: 'string', multiple: true, default: [] },
  },
});
const [oldRef, newRef = '.'] = positionals;
if (!oldRef) {
  console.error('Użycie: porownaj-trasy.mjs <stara-ref> [nowa-ref|.] [--ciagi N] [--seed N] [--pomin /api/...] [--pomin-klucz nazwa]');
  process.exit(2);
}

// Pola, które z natury różnią się między dwoma procesami.
const VOLATILE_KEYS = new Set(['uptime', 'pid', 'port', 'started_at', 'memory', 'node_version', ...values['pomin-klucz']]);
const DATE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?$/;
const LONG_TOKEN = /[A-Za-z0-9_-]{24,}/g;

function normalize(value, tmpDirs) {
  if (Array.isArray(value)) return value.map((v) => normalize(v, tmpDirs));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().filter((k) => !VOLATILE_KEYS.has(k)).map((k) => [k, normalize(value[k], tmpDirs)]),
    );
  }
  if (typeof value !== 'string') return value;
  let s = value;
  for (const dir of tmpDirs) s = s.split(dir).join('<TMP>');
  if (DATE.test(s)) return '<DATA>';
  return s.replace(LONG_TOKEN, '<TOKEN>');
}

function worktreeFor(ref) {
  if (ref === '.') return { dir: REPO, cleanup: () => {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-diff-src-'));
  execFileSync('git', ['-C', REPO, 'worktree', 'add', '--detach', dir, ref], { stdio: 'ignore' });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  return {
    dir,
    cleanup: () => execFileSync('git', ['-C', REPO, 'worktree', 'remove', '--force', dir], { stdio: 'ignore' }),
  };
}

function startServer(srcDir, port) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puls-diff-data-'));
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(srcDir, 'server.js')], {
    env: {
      ...process.env,
      CLAUDE_CRON_PORT: String(port),
      CLAUDE_CRON_DB_PATH: path.join(dataDir, 'claude-cron.db'),
      CLAUDE_CRON_INBOX_DB_PATH: path.join(dataDir, 'inbox.db'),
      CLAUDE_CRON_WORKSPACE: dataDir,
      CLAUDE_CRON_VPS_URL: 'http://127.0.0.1:9',
      CLAUDE_CRON_CLAUDE_BIN: FAKE_CLAUDE,
      WEBHOOK_BASE_URL: 'http://puls.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Serwer z ${srcDir} nie wystartował w 15 s`)), 15000);
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Puls running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on('exit', (code) => reject(new Error(`Serwer z ${srcDir} wyszedł z kodem ${code}`)));
  });
  return { proc, dataDir, port, ready };
}

async function send(port, step, ids) {
  const pathname = step.path.replace(':id', String(ids[step.idSlot] ?? 999999));
  const headers = { ...step.headers };
  if (step.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://localhost:${port}${pathname}`, {
    method: step.method,
    headers,
    body: step.body === undefined ? undefined : JSON.stringify(step.body),
    redirect: 'manual',
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text.length > 200 ? `<${text.length} znaków>` : text; }
  return { status: res.status, body };
}

// --- Generator ciągów żądań ---
const cron = fc.constantFrom('0 8 * * *', '*/15 * * * *', '30 2 * * 1,3,5', 'zły cron', '', '0 0 31 2 *');
const jobBody = fc.record(
  {
    name: fc.oneof(fc.constantFrom('Raport', '', ' ', 'Ż'.repeat(3)), fc.string({ maxLength: 12 })),
    cron_expr: cron,
    skill_name: fc.constantFrom('', 'raport', '../zly'),
    prompt: fc.constantFrom('', '[atrapa:sleep=0] zrób', 'x'.repeat(5)),
    enabled: fc.oneof(fc.boolean(), fc.constantFrom(0, 1, 'tak')),
    run_on_wake: fc.boolean(),
    job_type: fc.constantFrom('skill', 'script', 'prompt', 'nieznany'),
    command: fc.constantFrom('', 'scripts/x.js'),
    max_retries: fc.oneof(fc.integer({ min: -1, max: 5 }), fc.constant('dwa')),
  },
  { requiredKeys: [] },
);
const settingsBody = fc.oneof(
  fc.record({ channel: fc.constantFrom('beta', 'stable', 'nocny', 1) }, { requiredKeys: [] }),
  fc.record({ keep_awake: fc.constantFrom('off', 'always', 'while-running', 7) }, { requiredKeys: [] }),
  fc.record({ max_concurrent: fc.oneof(fc.integer({ min: -1, max: 12 }), fc.constantFrom('5', '5x', 'pięć')) }, { requiredKeys: [] }),
  fc.record({ discord_webhook_url: fc.constantFrom('', 'https://discord.test/x', 5) }, { requiredKeys: [] }),
);
const headers = fc.oneof(
  { weight: 6, arbitrary: fc.constant({}) },
  fc.constant({ Origin: 'https://evil.example' }),
  fc.constant({ 'X-Forwarded-For': '203.0.113.9' }),
);
const idSlot = fc.nat(3);
const step = fc.oneof(
  fc.record({ method: fc.constant('POST'), path: fc.constant('/api/jobs'), body: jobBody, headers, idSlot }),
  fc.record({ method: fc.constant('PUT'), path: fc.constant('/api/jobs/:id'), body: jobBody, headers, idSlot }),
  fc.record({
    method: fc.constantFrom('GET', 'DELETE'),
    path: fc.constantFrom('/api/jobs/:id', '/api/jobs', '/api/runs', '/api/runs/recent', '/api/runs/stats', '/api/runs/:id', '/api/runs/current'),
    headers,
    idSlot,
  }),
  fc.record({
    method: fc.constant('POST'),
    path: fc.constantFrom('/api/jobs/:id/toggle', '/api/jobs/:id/webhook', '/api/inbox/members'),
    body: fc.constantFrom(undefined, {}, { name: 'Ola' }, { name: '' }),
    headers,
    idSlot,
  }),
  fc.record({ method: fc.constant('DELETE'), path: fc.constantFrom('/api/jobs/:id/webhook', '/api/inbox/members/:id'), headers, idSlot }),
  fc.record({
    method: fc.constantFrom('GET', 'PUT'),
    path: fc.constantFrom('/api/settings/update-channel', '/api/settings/power', '/api/settings/concurrency', '/api/settings/notifications'),
    body: settingsBody,
    headers,
    idSlot,
  }).map((s) => (s.method === 'GET' ? { ...s, body: undefined } : s)),
  fc.record({
    method: fc.constant('GET'),
    path: fc.constantFrom('/api/status', '/api/env', '/api/skills', '/', '/nie-ma', '/api/nie-ma', '/webhook/zly-token', '/inbox/v1/zly/ping'),
    headers,
    idSlot,
  }),
);

function rememberIds(ids, step, res) {
  if (step.method === 'POST' && res.status < 300 && res.body && typeof res.body.id === 'number') ids.push(res.body.id);
}

async function main() {
  const seed = Number(values.seed);
  const sequences = await fc.sample(fc.array(step, { minLength: 5, maxLength: 25 }), { numRuns: Number(values.ciagi), seed });
  const skipped = values.pomin;
  const oldSrc = worktreeFor(oldRef);
  const newSrc = worktreeFor(newRef);
  let mismatches = 0;
  let compared = 0;
  try {
    for (let i = 0; i < sequences.length; i++) {
      const a = startServer(oldSrc.dir, BASE_PORT);
      const b = startServer(newSrc.dir, BASE_PORT + 1);
      try {
        await Promise.all([a.ready, b.ready]);
        const idsA = [];
        const idsB = [];
        for (const s of sequences[i]) {
          if (skipped.some((p) => s.path.startsWith(p))) continue;
          const [ra, rb] = [await send(a.port, s, idsA), await send(b.port, s, idsB)];
          rememberIds(idsA, s, ra);
          rememberIds(idsB, s, rb);
          compared++;
          const na = JSON.stringify(normalize(ra, [a.dataDir, oldSrc.dir]));
          const nb = JSON.stringify(normalize(rb, [b.dataDir, newSrc.dir]));
          if (na !== nb) {
            mismatches++;
            console.log(`RÓŻNICA (ciąg ${i}) ${s.method} ${s.path} ${JSON.stringify(s.headers)} ${JSON.stringify(s.body ?? null)}\n  stara: ${na.slice(0, 400)}\n  nowa:  ${nb.slice(0, 400)}`);
          }
        }
      } finally {
        for (const srv of [a, b]) {
          srv.proc.kill('SIGKILL');
          fs.rmSync(srv.dataDir, { recursive: true, force: true });
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  } finally {
    oldSrc.cleanup();
    newSrc.cleanup();
  }
  console.log(`Porównano ${compared} żądań w ${sequences.length} ciągach (seed ${seed}): ${mismatches} różnic.`);
  process.exit(mismatches === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`Porównanie przerwane: ${err.message}`);
  process.exit(2);
});
