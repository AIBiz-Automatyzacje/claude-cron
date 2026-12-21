// Keep-awake jako ustawienie (krok 1, funkcja #3 z planu 2.0).
//
// Uśpiony komputer nie odpala rutyn o czasie. Dotąd: Windows blokował sen zawsze
// (SetThreadExecutionState przez koffi), a Mac tylko wtedy, gdy serwer postawił setup
// albo hook (`caffeinate -w <pid>`). Pod autostartem systemowym (launchd) nikt nie
// odpalał caffeinate — stąd blokada snu przeniesiona do samego serwera.
//
// Tryby (state `keep_awake_mode`):
//   on_ac  — blokuj tylko na zasilaczu (domyślne; stan zasilania czytany raz na minutę);
//   always — blokuj także na baterii;
//   off    — nie blokuj.
// Blokujemy wyłącznie uśpienie z bezczynności: zamknięta klapa i tak usypia komputer.

const { spawn, execFileSync } = require('node:child_process');

const MODES = ['always', 'on_ac', 'off'];
const DEFAULT_MODE = 'on_ac';
const STATE_KEY = 'keep_awake_mode';
const POWER_POLL_MS = 60_000;
// Windows resetuje licznik bezczynności po ~60 s bez odświeżenia.
const WIN_REFRESH_MS = 30_000;
const ES_CONTINUOUS = 0x80000000;
const ES_SYSTEM_REQUIRED = 0x00000001;
const POWER_REQUEST_CONTEXT_SIMPLE_STRING = 0x1;
const POWER_REQUEST_SYSTEM_REQUIRED = 1;
// Bez niego Windows na laptopach z „Modern Standby” zamraża proces mimo blokady systemu.
const POWER_REQUEST_EXECUTION_REQUIRED = 3;
const INVALID_HANDLE_VALUE = -1;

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
// block() rzuca, gdy blokady nie da się założyć; isHeld() mówi, czy NAPRAWDĘ trwa —
// caffeinate potrafi zginąć w trakcie, a /api/status nie może wtedy twierdzić „aktywna”.

function macAdapter() {
  let child = null;
  let asyncError = '';
  return {
    method: () => 'caffeinate',
    isHeld: () => child !== null,
    // Brak programu przychodzi zdarzeniem po spawnie, nie wyjątkiem.
    lastError: () => asyncError,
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
      asyncError = '';
      const proc = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
      child = proc;
      const release = () => { if (child === proc) child = null; };
      proc.on('error', (err) => {
        asyncError = `caffeinate: ${err.message}`;
        release();
      });
      proc.on('exit', release);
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
  let timer = null; // SetThreadExecutionState (zapas)
  let request = null; // uchwyt Power Request
  function load() {
    if (api) return api;
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const PowerStatus = koffi.struct('SYSTEM_POWER_STATUS', {
      ACLineStatus: 'uint8', BatteryFlag: 'uint8', BatteryLifePercent: 'uint8', SystemStatusFlag: 'uint8',
      BatteryLifeTime: 'uint32', BatteryFullLifeTime: 'uint32',
    });
    // REASON_CONTEXT z tekstem powodu (widoczny w `powercfg /requests`). Unia ma rozmiar
    // większego wariantu, stąd dopełnienie.
    const ReasonContext = koffi.struct('REASON_CONTEXT', {
      Version: 'uint32', Flags: 'uint32', SimpleReasonString: 'str16', Padding: koffi.array('uint64', 2),
    });
    api = {
      createRequest: kernel32.func('__stdcall', 'PowerCreateRequest', 'intptr_t', [koffi.pointer(ReasonContext)]),
      setRequest: kernel32.func('__stdcall', 'PowerSetRequest', 'bool', ['intptr_t', 'int']),
      closeHandle: kernel32.func('__stdcall', 'CloseHandle', 'bool', ['intptr_t']),
      setState: kernel32.func('__stdcall', 'SetThreadExecutionState', 'uint32', ['uint32']),
      getPowerStatus: kernel32.func('__stdcall', 'GetSystemPowerStatus', 'bool', [koffi.out(koffi.pointer(PowerStatus))]),
    };
    return api;
  }
  // Power Request API jak w Chromium: blokada trzyma się procesu bez odświeżania, a system
  // widzi, kto i dlaczego blokuje sen. Zwraca false, gdy niedostępne — wtedy zapas.
  function holdPowerRequest() {
    const { createRequest, setRequest, closeHandle } = load();
    const handle = Number(createRequest({
      Version: 0, Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING, SimpleReasonString: 'Puls: zaplanowane rutyny', Padding: [0, 0],
    }));
    if (handle === INVALID_HANDLE_VALUE || handle === 0) return false;
    if (!setRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED)) {
      closeHandle(handle);
      return false;
    }
    // Starsze Windowsy (7) nie znają ExecutionRequired — blokada systemu i tak trwa.
    setRequest(handle, POWER_REQUEST_EXECUTION_REQUIRED);
    request = handle;
    return true;
  }
  return {
    method: () => (request !== null ? 'power-request' : 'execution-state'),
    isHeld: () => request !== null || timer !== null,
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
      if (timer || request !== null) return;
      if (holdPowerRequest()) return;
      const { setState } = load();
      setState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
      timer = setInterval(() => setState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED), WIN_REFRESH_MS);
      timer.unref();
    },
    unblock() {
      if (request !== null) {
        // Zamknięcie uchwytu zwalnia wszystkie jego żądania.
        load().closeHandle(request);
        request = null;
      }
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
  let wanted = false;
  let error = '';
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
    // Chcemy blokady i ona trwa albo nie chcemy i jej nie było → nic. Blokada, która padła
    // sama, zakłada się ponownie przy następnym odświeżeniu.
    if (want === wanted && (!want || adapter.isHeld())) return;
    const failure = want && wanted && adapter.lastError ? adapter.lastError() : '';
    try {
      if (want) adapter.block(); else adapter.unblock();
      error = failure;
    } catch (err) {
      error = err.message;
    }
    // Log tylko przy zmianie albo błędzie — odświeżenie leci co minutę.
    if (error) console.warn(`[keep-awake] ${error}`);
    if (want === wanted) return;
    wanted = want;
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
      if (wanted && adapter) adapter.unblock();
      wanted = false;
    },
    refresh: apply,
    status() {
      const active = Boolean(adapter) && wanted && adapter.isHeld();
      const reason = error || (wanted && !active && adapter.lastError ? adapter.lastError() : '');
      return { supported: Boolean(adapter), mode, active, on_ac: onAc, method: active ? adapter.method() : null, error: active ? '' : reason };
    },
  };
}

module.exports = {
  defaultAdapter,
  MODES,
  DEFAULT_MODE,
  STATE_KEY,
  normalizeMode,
  shouldBlockSleep,
  parsePmsetBatt,
  parseAcLineStatus,
  createKeepAwake,
};
