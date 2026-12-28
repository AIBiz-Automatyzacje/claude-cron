// Opcje rutyny z kroku 5 planu 2.0: model per rutyna i tryb powiadomień.
// Czyste funkcje — walidacja wejścia z API i decyzja „czy wysłać” są w jednym miejscu,
// a executor i trasy tylko je wołają.

const { normalizeAllowedTools } = require('./allowed-tools');

// Model przekazujemy do CLI jako `--model <wartość>`. Alias (sonnet/opus/haiku) albo pełny
// identyfikator; znaki ograniczone, bo wartość trafia do argv procesu, a nie do powłoki,
// więc wystarcza odrzucić spacje i znaki sterujące. Pusty = domyślny model konta.
const MODEL_PATTERN = /^[a-z0-9][a-z0-9.\-[\]]{0,63}$/i;

// Kiedy wysyłać powiadomienie. Kanały (Discord/Telegram) wybierają flagi joba, tryb
// mówi tylko KIEDY. Pusty = zachowanie sprzed 2.0 (sukces i porażka), żeby istniejące
// rutyny nie zmieniły się po aktualizacji.
const NOTIFY_MODES = ['always', 'failure', 'never'];

// Co robi rutyna, gdy konto osiągnie limit (#9): czeka do resetu i wznawia albo pomija
// przebieg. Pusty = wait.
const LIMIT_POLICIES = ['wait', 'skip'];

// Skrypt sprawdzający (#16): ścieżka pliku dla `node`, względna wobec workspace — jak
// `command` rutyny skryptowej. Trafia do argv (nie do powłoki), więc odrzucamy tylko znaki
// sterujące i przesadną długość. Pusty = bez sprawdzenia.
const CHECK_SCRIPT_MAX = 500;

function normalizeCheckScript(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: '' };
  const text = typeof value === 'string' ? value.trim() : '';
  // Zakres \x00-\x1f i \x7f to znaki sterujące (nowa linia, tab, NUL).
  // „-” na początku `node` wziąłby za opcję (np. -e), a nie za plik.
  if (!text || text.startsWith('-') || text.length > CHECK_SCRIPT_MAX || /[\x00-\x1f\x7f]/.test(text)) {
    return { ok: false, error: `check_script: ścieżka skryptu Node, do ${CHECK_SCRIPT_MAX} znaków, jedna linia` };
  }
  return { ok: true, value: text };
}

// Wygląd rutyny („ikona:kolor”, np. „mail:blue”). Nazwy zna tylko Launcher i to on dodaje
// nowe, więc Puls pilnuje samego kształtu; nieznaną nazwę Launcher zastępuje doborem.
const LOOK_PATTERN = /^[a-z]{1,20}:[a-z]{1,20}$/;

function normalizeLook(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: '' };
  if (typeof value !== 'string' || !LOOK_PATTERN.test(value)) {
    return { ok: false, error: 'look: ikona:kolor małymi literami, np. mail:blue' };
  }
  return { ok: true, value };
}

function normalizeModel(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: '' };
  if (typeof value !== 'string' || !MODEL_PATTERN.test(value.trim())) {
    return { ok: false, error: 'model: alias (sonnet, opus, haiku) albo identyfikator modelu' };
  }
  return { ok: true, value: value.trim() };
}

function normalizeNotifyMode(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: '' };
  if (!NOTIFY_MODES.includes(value)) {
    return { ok: false, error: `notify_mode: jedno z ${NOTIFY_MODES.join(', ')}` };
  }
  return { ok: true, value };
}

function normalizeLimitPolicy(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: '' };
  if (!LIMIT_POLICIES.includes(value)) {
    return { ok: false, error: `limit_policy: jedno z ${LIMIT_POLICIES.join(', ')}` };
  }
  return { ok: true, value };
}

// outcome: 'success' | 'failure' (porażka już ostateczna, po ponowieniach).
function shouldNotify(job, outcome) {
  const mode = job.notify_mode || 'always';
  if (mode === 'never') return false;
  if (outcome === 'success') return mode === 'always';
  return true;
}

// Walidacja pól kroku 5 w ciele POST/PUT. Zwraca { ok, fields } z pólami gotowymi
// do zapisu albo { ok: false, error }.
function validateJobOptions(body) {
  const model = normalizeModel(body.model);
  if (!model.ok) return model;
  const notify = normalizeNotifyMode(body.notify_mode);
  if (!notify.ok) return notify;
  const limit = normalizeLimitPolicy(body.limit_policy);
  if (!limit.ok) return limit;
  const check = normalizeCheckScript(body.check_script);
  if (!check.ok) return check;
  const tools = normalizeAllowedTools(body.allowed_tools);
  if (!tools.ok) return tools;
  const look = normalizeLook(body.look);
  if (!look.ok) return look;
  const fields = {};
  if (look.value !== undefined) fields.look = look.value;
  if (tools.value !== undefined) fields.allowed_tools = tools.value;
  if (check.value !== undefined) fields.check_script = check.value;
  if (model.value !== undefined) fields.model = model.value;
  if (notify.value !== undefined) fields.notify_mode = notify.value;
  if (limit.value !== undefined) fields.limit_policy = limit.value;
  return { ok: true, fields };
}

module.exports = { MODEL_PATTERN, NOTIFY_MODES, LIMIT_POLICIES, normalizeModel, normalizeNotifyMode, normalizeLimitPolicy, normalizeCheckScript, normalizeLook, shouldNotify, validateJobOptions };
