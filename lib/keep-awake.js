// Keep-awake jako ustawienie (krok 1, funkcja #3 z planu 2.0).
//
// Uśpiony komputer nie odpala rutyn o czasie. Dotąd: Windows blokował sen zawsze
// (SetThreadExecutionState przez koffi), a Mac tylko wtedy, gdy serwer postawił setup
// albo hook (`caffeinate -w <pid>`). Pod autostartem systemowym (launchd) nikt nie
// odpalał caffeinate — stąd blokada snu przeniesiona do samego serwera.
//
// Tryby (state `keep_awake_mode`):
//   always — blokuj sen, póki Puls działa (dotychczasowe zachowanie, domyślne);
//   on_ac  — blokuj tylko na zasilaczu (stan zasilania czytany raz na minutę);
//   off    — nie blokuj.
// Blokujemy wyłącznie uśpienie z bezczynności: zamknięta klapa i tak usypia komputer.

const { spawn, execFileSync } = require('node:child_process');

const MODES = ['always', 'on_ac', 'off'];
const DEFAULT_MODE = 'always';
const STATE_KEY = 'keep_awake_mode';
const POWER_POLL_MS = 60_000;
// Windows resetuje licznik bezczynności po ~60 s bez odświeżenia.
const WIN_REFRESH_MS = 30_000;
const ES_CONTINUOUS = 0x80000000;
const ES_SYSTEM_REQUIRED = 0x00000001;

function normalizeMode(value) {
  return MODES.includes(value) ? value : DEFAULT_MODE;
}

// Czysta decyzja. onAc === null (nie wiadomo, np. pmset padł) w trybie on_ac = blokujemy:
// lepiej zjeść trochę baterii niż przegapić rutynę.
function shouldBlockSleep(mode, onAc) {
  if (mode === 'always') return true;
  if (mode === 'off') return false;
  return onAc !== false;
}

// Czysty parser `pmset -g batt`: pierwsza linia „Now drawing from 'AC Power'” / „'Battery Power'”.
function parsePmsetBatt(output) {
  const match = String(output).match(/drawing from '([^']+)'/);
  if (!match) return null;
  return match[1] === 'AC Power';
}

// Czysty odczyt ACLineStatus z GetSystemPowerStatus: 0 = bateria, 1 = zasilacz, 255 = nieznany.
function parseAcLineStatus(value) {
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

// === Adaptery platform (I/O) — wstrzykiwalne w testach ===

function macAdapter() {
  let child = null;
  return {
    readOnAc() {
      try {
        return parsePmsetBatt(execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf-8', timeout: 5000 }));
      } catch (err) {
        console.warn(`[keep-awake] pmset -g batt: ${err.message}`);
        return null;
      }
    },
    block() {
      if (child) return;
      // -i: tylko sen z bezczynności; -w: caffeinate kończy się razem z serwerem (także po crashu).
      child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
      child.on('error', (err) => console.warn(`[keep-awake] caffeinate: ${err.message}`));
      child.on('exit', () => { child = null; });
    },
    unblock() {
      if (!child) return;
      child.kill();
      child = null;
    },
  };
}

function winAdapter() {
  let api = null;
  let timer = null;
  function load() {
    if (api) return api;
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const PowerStatus = koffi.struct('SYSTEM_POWER_STATUS', {
      ACLineStatus: 'uint8', BatteryFlag: 'uint8', BatteryLifePercent: 'uint8', SystemStatusFlag: 'uint8',
      BatteryLifeTime: 'uint32', BatteryFullLifeTime: 'uint32',
    });
    api = {
      setState: kernel32.func('__stdcall', 'SetThreadExecutionState', 'uint32', ['uint32']),
      getPowerStatus: kernel32.func('__stdcall', 'GetSystemPowerStatus', 'bool', [koffi.out(koffi.pointer(PowerStatus))]),
    };
    return api;
  }
  return {
    readOnAc() {
      try {
        const status = {};
        if (!load().getPowerStatus(status)) return null;
        return parseAcLineStatus(status.ACLineStatus);
      } catch (err) {
        console.warn(`[keep-awake] GetSystemPowerStatus: ${err.message}`);
        return null;
      }
    },
    block() {
      if (timer) return;
      try {
        const { setState } = load();
        setState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        timer = setInterval(() => setState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED), WIN_REFRESH_MS);
        timer.unref();
      } catch (err) {
        console.warn(`[keep-awake] SetThreadExecutionState niedostępne: ${err.message}`);
      }
    },
    unblock() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      try {
        load().setState(ES_CONTINUOUS);
      } catch (err) {
        console.warn(`[keep-awake] reset SetThreadExecutionState: ${err.message}`);
      }
    },
  };
}

function defaultAdapter(platform = process.platform) {
  if (platform === 'darwin') return macAdapter();
  if (platform === 'win32') return winAdapter();
  return null; // Linux/VPS: serwer nie śpi
}

// Kontroler: trzyma tryb, odświeża stan zasilania i przełącza blokadę tylko przy zmianie.
function createKeepAwake({ adapter = defaultAdapter(), readMode, pollMs = POWER_POLL_MS, log = console.log } = {}) {
  let blocked = false;
  let onAc = null;
  let mode = DEFAULT_MODE;
  let timer = null;

  function apply() {
    // Tryb odświeżamy także bez adaptera: Launcher pokazuje zapisane ustawienie, nawet
    // gdy na tej platformie (Linux/VPS) blokada nic nie robi.
    mode = normalizeMode(readMode ? readMode() : DEFAULT_MODE);
    if (!adapter) return;
    onAc = mode === 'on_ac' ? adapter.readOnAc() : null;
    const want = shouldBlockSleep(mode, onAc);
    if (want === blocked) return;
    if (want) adapter.block(); else adapter.unblock();
    blocked = want;
    log(`[keep-awake] ${want ? 'blokuję' : 'zwalniam'} uśpienie (tryb ${mode}${onAc === null ? '' : onAc ? ', zasilacz' : ', bateria'})`);
  }

  return {
    start() {
      apply();
      if (!timer && adapter) {
        timer = setInterval(apply, pollMs);
        timer.unref();
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (blocked && adapter) adapter.unblock();
      blocked = false;
    },
    refresh: apply,
    status() {
      return { supported: Boolean(adapter), mode, active: blocked, on_ac: onAc };
    },
  };
}

module.exports = {
  MODES,
  DEFAULT_MODE,
  STATE_KEY,
  normalizeMode,
  shouldBlockSleep,
  parsePmsetBatt,
  parseAcLineStatus,
  createKeepAwake,
};
