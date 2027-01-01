const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const { DB_PATH, DATA_DIR } = require('./config');
const { restrictDbFiles } = require('./private-file');
const { mergeSkip } = require('./skipped-runs');
const { backfillUsage } = require('./usage-backfill');

let db;
let dbPathOverride = null;

// Wstrzyknięcie ścieżki bazy dla izolacji testów (np. ':memory:').
// Produkcja NIE używa tej funkcji — domyślnie obowiązuje DB_PATH z config.js.
function setDbPath(testPath) {
  dbPathOverride = testPath;
}

function getDb() {
  if (db) return db;

  const target = dbPathOverride || DB_PATH;
  if (target !== ':memory:') {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  db = new DatabaseSync(target);
  restrictDbFiles(target);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  // Bez busy_timeout KAŻDA rywalizacja o zapis (drugi proces server.js, narzędzie CLI
  // na żywej bazie) kończy się natychmiastowym ERR_SQLITE_ERROR i crashem procesu —
  // test N4 07.08: drugi scheduler padł na `database is locked`, ZANIM detekcja odcisku
  // zdążyła go zgłosić. 5 s czekania >> typowe blokady WAL; po tym czasie błąd wraca.
  db.exec('PRAGMA busy_timeout = 5000');

  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      cron_expr TEXT NOT NULL,
      arguments TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      run_on_wake INTEGER DEFAULT 1,
      timeout_ms INTEGER DEFAULT 600000,
      max_retries INTEGER DEFAULT 1,
      discord_notify INTEGER DEFAULT 0,
      telegram_notify INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      trigger_type TEXT NOT NULL DEFAULT 'scheduled',
      started_at TEXT,
      finished_at TEXT,
      exit_code INTEGER,
      stdout TEXT DEFAULT '',
      stderr TEXT DEFAULT '',
      error_msg TEXT DEFAULT '',
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_runs_job_id ON runs(job_id);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
    CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at);
  `);

  // Migration: add discord_notify column to existing DBs
  try {
    db.exec('ALTER TABLE jobs ADD COLUMN discord_notify INTEGER DEFAULT 0');
  } catch {
    // Column already exists
  }

  // Migration: add webhook_token column to jobs
  try {
    db.exec('ALTER TABLE jobs ADD COLUMN webhook_token TEXT');
  } catch {
    // Column already exists
  }
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_webhook_token ON jobs(webhook_token) WHERE webhook_token IS NOT NULL');
  } catch {
    // Index already exists
  }

  // Migration: add webhook_payload column to runs
  try {
    db.exec('ALTER TABLE runs ADD COLUMN webhook_payload TEXT DEFAULT \'\'');
  } catch {
    // Column already exists
  }

  // Migration: add idle_timeout_ms column to jobs (per-job override of 5min default)
  try {
    db.prepare('ALTER TABLE jobs ADD COLUMN idle_timeout_ms INTEGER DEFAULT 300000').run();
  } catch {
    // Column already exists
  }

  // Migration: add job_type + command columns to jobs (Faza 1.6 — script jobs)
  const jobCols = db.prepare('PRAGMA table_info(jobs)').all().map(c => c.name);
  if (!jobCols.includes('job_type')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN job_type TEXT DEFAULT 'claude'").run();
  }
  if (!jobCols.includes('command')) {
    db.prepare('ALTER TABLE jobs ADD COLUMN command TEXT').run();
  }
  // Migration: add routine column — joby oznaczone jako rutynowe mają chowane udane runy
  // (np. inbox sync co minutę) + krótszą retencję. Default 0 = job widoczny.
  if (!jobCols.includes('routine')) {
    db.prepare('ALTER TABLE jobs ADD COLUMN routine INTEGER DEFAULT 0').run();
  }
  // Migration: add telegram_notify column (Faza 2 — kanał Telegram, R1)
  if (!jobCols.includes('telegram_notify')) {
    db.prepare('ALTER TABLE jobs ADD COLUMN telegram_notify INTEGER DEFAULT 0').run();
  }
  // Migration: add lock_group column (równoległe joby, R5) — deklaratywna wyłączność jobów
  // piszących w te same pliki. NULL/pusty = brak grupy, job nie jest z niczym rozłączny.
  if (!jobCols.includes('lock_group')) {
    db.prepare('ALTER TABLE jobs ADD COLUMN lock_group TEXT').run();
  }

  // Migration: add vault column to jobs — opcjonalna etykieta przestrzeni roboczej
  // (sejf / vault / projekt), po której filtruje się listę zadań i kalendarz.
  // ZERO backfillu i zero heurystyk po ścieżce `command`: przypisanie zna tylko właściciel
  // instalacji, a zgadnięte źle byłoby gorsze niż puste. Puste = zadanie bez przypisania,
  // filtr sejfów w UI wtedy w ogóle się nie pokazuje.
  if (!jobCols.includes('vault')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN vault TEXT DEFAULT ''").run();
  }

  // Migration: model i tryb powiadomień per rutyna (krok 5 planu 2.0). Puste = jak
  // przed 2.0: domyślny model konta, powiadomienia o sukcesie i porażce.
  if (!jobCols.includes('model')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN model TEXT DEFAULT ''").run();
  }
  if (!jobCols.includes('notify_mode')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN notify_mode TEXT DEFAULT ''").run();
  }
  // Polityka przy limicie konta (#9): '' = wait (czekaj do resetu i wznów), 'skip'.
  if (!jobCols.includes('limit_policy')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN limit_policy TEXT DEFAULT ''").run();
  }
  // Skrypt sprawdzający przed zaplanowanym przebiegiem (#16): ścieżka dla `node`, '' = brak.
  if (!jobCols.includes('check_script')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN check_script TEXT DEFAULT ''").run();
  }
  // Dozwolone narzędzia (lib/allowed-tools.js): '' = wszystkie, czyli bez zmian dla istniejących.
  if (!jobCols.includes('allowed_tools')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN allowed_tools TEXT DEFAULT ''").run();
  }
  // Wygląd rutyny w Launcherze („ikona:kolor”); '' = Launcher dobiera sam po nazwie i skillu.
  if (!jobCols.includes('look')) {
    db.prepare("ALTER TABLE jobs ADD COLUMN look TEXT DEFAULT ''").run();
  }

  // Migration: add queued_at column to runs (R8 — czas oczekiwania w kolejce jest dziś
  // niemierzalny, bo tabela zna tylko started_at/finished_at).
  // ZERO backfillu: dla istniejących runów ta wartość nie jest znana wstecz, a podstawienie
  // started_at zafałszowałoby metrykę odbioru sprintu (czekanie wyszłoby 0 ms).
  const runCols = db.prepare('PRAGMA table_info(runs)').all().map(c => c.name);
  if (!runCols.includes('queued_at')) {
    db.prepare('ALTER TABLE runs ADD COLUMN queued_at TEXT').run();
  }

  // Migration: dane z stream-json per przebieg (ekrany Użycie i Historia, krok 4–5).
  // Tokeny NULL = nieznane (stare przebiegi, skrypty) — odróżniamy je od zera.
  const usageCols = [
    ["model", "TEXT DEFAULT ''"],
    ['input_tokens', 'INTEGER'],
    ['output_tokens', 'INTEGER'],
    ['cache_read_tokens', 'INTEGER'],
    ['cache_write_tokens', 'INTEGER'],
    ["result_note", "TEXT DEFAULT ''"],
    // Sesja CLI przebiegu; resume_session ustawiony = przebieg przerwany limitem konta,
    // po resecie kontynuuje tę rozmowę przez `claude --resume` (#9).
    ["session_id", "TEXT DEFAULT ''"],
    ["resume_session", "TEXT DEFAULT ''"],
    // Zbiorczy wpis pominięć (#10): powód (offline/busy/limit) i liczba sklejonych cykli.
    ["skip_reason", "TEXT DEFAULT ''"],
    ['skip_count', 'INTEGER DEFAULT 0'],
  ];
  for (const [name, type] of usageCols) {
    if (!runCols.includes(name)) db.prepare(`ALTER TABLE runs ADD COLUMN ${name} ${type}`).run();
  }

  // Backfill: run_on_wake przełączony na opt-out (R2). Istniejące joby dostają
  // jednorazowo run_on_wake=1, chronione flagą state['wake_backfill_done'] —
  // po backfillu ręczne opt-outy (run_on_wake=0) nie są clobberowane przy
  // kolejnych migracjach. Idempotentne. Używa przekazanego db (getDb() jeszcze
  // nie przypisany w trakcie migrate).
  const backfillDone = db.prepare("SELECT value FROM state WHERE key = 'wake_backfill_done'").get();
  if (!backfillDone) {
    db.prepare('UPDATE jobs SET run_on_wake = 1').run();
    db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('wake_backfill_done', '1')").run();
  }

  // Tokeny dawnych przebiegów z zapisanego wyjścia CLI (jednorazowo). Statystyka nie może
  // zablokować startu: pad zostawia dane bez zmian i ponowi się przy następnym starcie.
  try {
    backfillUsage(db);
  } catch (err) {
    console.error(`[usage] Nie odtworzyłem tokenów dawnych przebiegów: ${err.message}`);
  }
}

// Typed error dla smoke-testu typów DB — fail-fast gdy node:sqlite zwraca złe typy
// (np. BigInt/string zamiast number dla agregatów). Sygnalizuje niekompatybilny
// build/wersję runtime, nie błąd danych.
class DbTypeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DbTypeError';
  }
}

// Smoke-test typów po migrate(): trywialny agregat MUSI zwrócić number.
// Niektóre buildy/wersje node:sqlite zwracały COUNT(*) jako BigInt — wtedy cała
// arytmetyka i serializacja JSON w aplikacji cicho się psuje. Fail-fast z czytelnym
// komunikatem zamiast tajemniczych błędów w runtime.
function assertDbReturnsNumbers(conn) {
  const row = conn.prepare('SELECT COUNT(*) AS n FROM jobs').get();
  if (typeof row.n !== 'number') {
    throw new DbTypeError(
      `[db smoke-test] node:sqlite zwraca agregat jako "${typeof row.n}" zamiast "number" ` +
        `(COUNT(*) → ${String(row.n)}). Niekompatybilny build Node — zaktualizuj runtime.`
    );
  }
}

// === Jobs ===

function getAllJobs() {
  return getDb().prepare('SELECT * FROM jobs ORDER BY id').all();
}

function getJob(id) {
  return getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

function createJob({ name, skill_name = '', cron_expr = '', arguments: args = '', enabled = 1, run_on_wake = 1, timeout_ms = 600000, idle_timeout_ms = 300000, max_retries = 1, discord_notify = 0, telegram_notify = 0, job_type = 'claude', command = null, routine = 0, lock_group = null, vault = '', model = '', notify_mode = '', limit_policy = '', check_script = '', allowed_tools = '', look = '' }) {
  const stmt = getDb().prepare(`
    INSERT INTO jobs (name, skill_name, cron_expr, arguments, enabled, run_on_wake, timeout_ms, idle_timeout_ms, max_retries, discord_notify, telegram_notify, job_type, command, routine, lock_group, vault, model, notify_mode, limit_policy, check_script, allowed_tools, look)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(name, skill_name, cron_expr, args, enabled ? 1 : 0, run_on_wake ? 1 : 0, timeout_ms, idle_timeout_ms, max_retries, discord_notify ? 1 : 0, telegram_notify ? 1 : 0, job_type, command, routine ? 1 : 0, lock_group, vault || '', model || '', notify_mode || '', limit_policy || '', check_script || '', allowed_tools || '', look || '');
  return getJob(result.lastInsertRowid);
}

function updateJob(id, fields) {
  const allowed = ['name', 'skill_name', 'cron_expr', 'arguments', 'enabled', 'run_on_wake', 'timeout_ms', 'idle_timeout_ms', 'max_retries', 'discord_notify', 'telegram_notify', 'job_type', 'command', 'routine', 'lock_group', 'vault', 'model', 'notify_mode', 'limit_policy', 'check_script', 'allowed_tools', 'look'];
  const updates = [];
  const values = [];

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      let val = fields[key];
      if (key === 'enabled' || key === 'run_on_wake' || key === 'discord_notify' || key === 'telegram_notify' || key === 'routine') val = val ? 1 : 0;
      // `vault` ma kontrakt „pusty string, nigdy NULL" (tak zapisuje createJob i tak czyta
      // filtr w UI). Bez tej normalizacji `{ vault: null }` z API rozjeżdżałby bazę na dwa
      // rodzaje „braku przypisania".
      if (['vault', 'model', 'notify_mode', 'limit_policy', 'check_script', 'allowed_tools', 'look'].includes(key)) val = val || '';
      updates.push(`${key} = ?`);
      values.push(val);
    }
  }

  if (updates.length === 0) return getJob(id);

  updates.push("updated_at = datetime('now')");
  values.push(id);

  getDb().prepare(`UPDATE jobs SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  return getJob(id);
}

function deleteJob(id) {
  return getDb().prepare('DELETE FROM jobs WHERE id = ?').run(id);
}

function toggleJob(id) {
  const job = getJob(id);
  if (!job) return null;
  return updateJob(id, { enabled: !job.enabled });
}

// === Runs ===

// Projekcja listy dla `fields=meta`: wszystko POZA ciężkimi logami (stdout/stderr/
// webhook_payload). Lista historii to setki runów × ~20 KB stream-json = megabajty
// przez proxy; log dociągamy dopiero przy rozwinięciu wiersza (GET /api/runs/:id).
// Rozmiary jako bajty (CAST na BLOB — LENGTH na TEXT liczy znaki, a UI pokazuje wagę).
const RUN_META_COLUMNS = `
  r.id, r.job_id, r.status, r.trigger_type, r.queued_at, r.started_at, r.finished_at,
  r.exit_code, r.error_msg, r.model, r.input_tokens, r.output_tokens,
  r.cache_read_tokens, r.cache_write_tokens, r.result_note, r.skip_reason, r.skip_count,
  LENGTH(CAST(COALESCE(r.stdout, '') AS BLOB)) AS stdout_bytes,
  LENGTH(CAST(COALESCE(r.stderr, '') AS BLOB)) AS stderr_bytes
`;

// Kanoniczna lista statusów runu — whitelista dla filtra `status` w API.
// Frontend ma własną mapę etykiet (`public/enum-map.js`); test w db.test.js pilnuje,
// żeby obie listy nie rozjechały się w czasie.
// quiet (#7): przebieg zakończony markerem [[no-update]] — udany, ale bez raportu.
// skipped (#9/#10): przebieg pominięty (limit konta, rutyna już czeka).
const RUN_STATUSES = ['success', 'failed', 'timeout', 'killed', 'running', 'queued', 'quiet', 'skipped'];

// Warunki WHERE wspólne dla listy runów i licznika statusów — jedno miejsce, w którym
// żyje semantyka filtrów, żeby pill z liczbą 12 nie prowadził do listy z 9 wierszami.
// Kolejność ważna: `job_id` WYGRYWA nad `hideRoutine` (zachowane zachowanie sprzed
// filtrów — wybrany job pokazuje wszystkie swoje runy, także rutynowe sukcesy; UI
// wyszarza wtedy checkbox „Ukryj rutynowe", żeby ta asymetria nie wyglądała na bug).
// hideQuiet: bez cichych przebiegów (quiet) — filtr musi żyć w SQL, a nie u klienta, bo
// ukrywanie po stronicowaniu zostawia puste strony. Jawny `status` wygrywa.
function buildRunFilters({ job_id, status, hideRoutine = false, hideQuiet = false }) {
  const where = [];
  const params = [];
  if (job_id) {
    where.push('r.job_id = ?');
    params.push(job_id);
  } else if (hideRoutine) {
    // Ukryj udane i pominięte runy jobów oznaczonych routine=1 (np. inbox sync co minutę):
    // pominięcie rutyny chodzącej co minutę jest takim samym szumem jak jej sukces.
    where.push("NOT (COALESCE(j.routine,0) = 1 AND r.status IN ('success', 'quiet', 'skipped'))");
  }
  if (hideQuiet && !status) where.push("r.status <> 'quiet'");
  if (status) {
    where.push('r.status = ?');
    params.push(status);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

// fields: 'meta' → lekki payload (bez logów). Cokolwiek innego (w tym brak) → pełne
// wiersze, bajt w bajt jak dotąd — konsumenci (skill /puls, skrypty) czytają stdout z listy.
// JOIN na jobs jest bezwarunkowy (LEFT, po indeksowanym kluczu) — filtr rutynowych i tak
// go potrzebuje, a rozgałęzianie zapytania po kombinacji filtrów było źródłem rozjazdu.
function getRuns({ limit = 50, offset = 0, job_id, status, hideRoutine = false, hideQuiet = false, fields } = {}) {
  const cols = fields === 'meta' ? RUN_META_COLUMNS : 'r.*';
  const { sql, params } = buildRunFilters({ job_id, status, hideRoutine, hideQuiet });
  return getDb().prepare(`
    SELECT ${cols} FROM runs r
    LEFT JOIN jobs j ON j.id = r.job_id
    ${sql}
    ORDER BY r.id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
}

// Liczniki runów per status dla pill-i filtra w historii.
// ŚWIADOMIE bez filtra `status` — pill „Błąd 73" ma być widoczny także wtedy, gdy aktualnie
// oglądasz Sukcesy; inaczej po pierwszym kliknięciu wszystkie pozostałe pill-e pokazałyby 0.
// Zwraca { total, by_status: { success: n, ... } } — liczone na CAŁEJ bazie, nie na oknie
// `limit`, bo o to w tym filtrze chodzi (okno 100 runów sięga ~5 godzin).
function getRunStatusCounts({ job_id, hideRoutine = false } = {}) {
  const { sql, params } = buildRunFilters({ job_id, hideRoutine });
  const rows = getDb().prepare(`
    SELECT r.status AS status, COUNT(*) AS n FROM runs r
    LEFT JOIN jobs j ON j.id = r.job_id
    ${sql}
    GROUP BY r.status
  `).all(...params);

  const by_status = {};
  let total = 0;
  for (const row of rows) {
    by_status[row.status] = row.n;
    total += row.n;
  }
  return { total, by_status };
}

// Domyślna i maksymalna liczba runów per job dla /api/runs/recent (sparkline + ostatni run).
const RECENT_RUNS_DEFAULT = 7;
const RECENT_RUNS_CAP = 50;

// Zwraca dokładnie N ostatnich runów per job (niezależnie od kadencji). Zapytanie per job po
// indeksie (job_id, id), a nie funkcja okna po całej tabeli: okno czyta KAŻDY wiersz razem
// ze stronami logów, więc przy tysiącach runów blokowało pętlę zdarzeń co odświeżenie.
// Normalizuje perJob: nie-int / <=0 → default; powyżej cap → cap.
function getRecentRunsPerJob(perJob = RECENT_RUNS_DEFAULT) {
  const parsed = parseInt(perJob, 10);
  let limit = Number.isInteger(parsed) && parsed > 0 ? parsed : RECENT_RUNS_DEFAULT;
  if (limit > RECENT_RUNS_CAP) limit = RECENT_RUNS_CAP;

  // Jawne kolumny: sparkline + "ostatni run" potrzebują tylko tych pól (plus krótki opis
  // błędu i notatka dla karty „Do decyzji” w Launcherze).
  // NIE ciągniemy stdout/stderr/webhook_payload (zbędny payload §12) ani pomocniczej rn.
  const perJobStmt = getDb().prepare(`
    SELECT id, job_id, status, trigger_type, started_at, finished_at, error_msg, result_note
    FROM runs WHERE job_id = ? ORDER BY id DESC LIMIT ?
  `);
  return getDb().prepare('SELECT id FROM jobs ORDER BY id').all().flatMap(({ id }) => perJobStmt.all(id, limit));
}

// Statystyki runów z DZISIAJ (granica liczona w czasie lokalnym, nie UTC). Cichy przebieg
// (quiet) liczy się jak udany — w każdym zapytaniu „udanych” niżej też.
// Zwraca { success, failed } — failed agreguje status failed/timeout/killed.
// date('now','localtime') jest kluczowe: bez localtime granica doby liczona byłaby w UTC,
// co dla PL przesuwa "dziś" o 1-2h (przeskok o 1:00/2:00 czasu lokalnego).
function getTodayRunStats() {
  const row = getDb().prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status IN ('success', 'quiet') THEN 1 ELSE 0 END), 0) AS success,
      COALESCE(SUM(CASE WHEN status IN ('failed', 'timeout', 'killed') THEN 1 ELSE 0 END), 0) AS failed
    FROM runs
    WHERE started_at IS NOT NULL
      AND date(started_at, 'localtime') = date('now', 'localtime')
      AND job_id NOT IN (SELECT id FROM jobs WHERE routine = 1)
  `).get();
  return { success: row.success, failed: row.failed };
}

// Retention — usuń udane i pominięte runy rutynowych jobów (routine=1) starsze niż N godzin.
// Failed/timeout/killed zostają forever dla debug, joby nierutynowe też zostają.
function deleteOldRoutineRuns(olderThanHours = 24) {
  const cutoff = new Date(Date.now() - olderThanHours * 3600000).toISOString();
  const result = getDb().prepare(`
    DELETE FROM runs
    WHERE status IN ('success', 'quiet', 'skipped')
      AND finished_at < ?
      AND job_id IN (SELECT id FROM jobs WHERE routine = 1)
  `).run(cutoff);
  return result.changes;
}

// Faile w oknie ostatnich max_retries+1 runów joba — WSPÓLNY próg dla retry
// (scheduler.processQueue) i ostateczności failu ❌/R9 (executor.notifyRunOutcome).
// Jedna definicja, żeby granica "będzie retry / final fail" nie rozjechała się między modułami.
// SELECT samych statusów — pełne wiersze runs niosą do ~100KB stdout/stderr każdy.
// Okno obejmuje wyłącznie ZAKOŃCZONE próby: wpis pominięcia (#10) albo czekający webhook
// między porażkami rozrzedzałby okno, licznik nigdy nie przekraczałby progu i padająca
// rutyna ponawiałaby się bez końca, bez powiadomienia o porażce.
function countRecentFailedRuns(jobId, maxRetries) {
  const rows = getDb().prepare(
    "SELECT status FROM runs WHERE job_id = ? AND status NOT IN ('skipped', 'queued', 'running') ORDER BY id DESC LIMIT ?"
  ).all(jobId, (maxRetries || 0) + 1);
  return rows.filter(r => r.status === 'failed').length;
}

function createRun({ job_id, trigger_type = 'scheduled', webhook_payload = '' }) {
  const stmt = getDb().prepare(`
    INSERT INTO runs (job_id, status, trigger_type, webhook_payload, queued_at) VALUES (?, 'queued', ?, ?, ?)
  `);
  // queued_at pisany z JS w tym samym formacie co started_at (UTC ISO), a nie kolumnowym
  // DEFAULT datetime('now') — inaczej dwa formaty w jednej tabeli i różnica liczona
  // z Date.parse() traktowałaby "YYYY-MM-DD HH:MM:SS" jako czas lokalny.
  const result = stmt.run(job_id, trigger_type, webhook_payload, new Date().toISOString());
  return getDb().prepare('SELECT * FROM runs WHERE id = ?').get(result.lastInsertRowid);
}

function updateRun(id, fields) {
  const allowed = [
    'status', 'started_at', 'finished_at', 'exit_code', 'stdout', 'stderr', 'error_msg',
    'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'result_note',
    'session_id', 'resume_session',
  ];
  const updates = [];
  const values = [];

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      updates.push(`${key} = ?`);
      values.push(fields[key]);
    }
  }

  if (updates.length === 0) return;
  values.push(id);
  getDb().prepare(`UPDATE runs SET ${updates.join(', ')} WHERE id = ?`).run(...values);
}

function getCurrentRun() {
  return getDb().prepare("SELECT * FROM runs WHERE status = 'running' LIMIT 1").get() || null;
}

// Wszystkie runy 'running' (równoległe wykonanie — R2/R4). getCurrentRun() zostaje dla
// starych call-site'ów, które pytają o "ten jeden" run; tutaj kolejka i UI dostają pełny obraz.
//
// Projekcja RUN_META_COLUMNS, bo /api/status jest odpytywany cyklicznie (co 3 s, także przez
// proxy Mac→VPS), a pełny wiersz wozi wtedy `webhook_payload` — nieograniczony rozmiarem,
// bo parseBody (server.js) nie ma capa na body webhooka. Kolumny logów kosztują tu zero:
// dla runu 'running' stdout/stderr są w bazie ZAWSZE puste (executor zapisuje je dopiero
// przy finalizacji), więc stdout_bytes/stderr_bytes wyjdą jako 0 — to prawda o bazie, nie
// o świecie. ORDER BY r.id ASC jest kontraktem: current_run = current_runs[0].
function getRunningRuns() {
  return getDb().prepare(`SELECT ${RUN_META_COLUMNS} FROM runs r WHERE r.status = 'running' ORDER BY r.id ASC`).all();
}

// Czasy trwania (ms) ostatnich UDANYCH runów joba — próbki dla podziału krótkie/długie (R3).
// Odejmowanie robimy w JS, nie w SQL: agregaty node:sqlite bywają BigInt (docs/solutions/
// 2026-06-29), a strftime('%s') gubi milisekundy. Runy bez kompletu znaczników są pomijane —
// nie da się z nich policzyć czasu, a podstawienie zera zafałszowałoby klasyfikację.
function getRecentSuccessDurations(jobId, limit = 10) {
  const rows = getDb().prepare(`
    SELECT started_at, finished_at FROM runs
    WHERE job_id = ? AND status IN ('success', 'quiet')
      AND started_at IS NOT NULL AND started_at <> ''
      AND finished_at IS NOT NULL AND finished_at <> ''
    ORDER BY id DESC LIMIT ?
  `).all(jobId, limit);

  return rows
    .map((r) => Date.parse(r.finished_at) - Date.parse(r.started_at))
    .filter((ms) => Number.isFinite(ms) && ms >= 0);
}

// Metryka odbioru sprintu (R8): ile run czeka od zakolejkowania do startu.
// Okno liczone po started_at z ostatnich `hours` godzin. Runy bez queued_at (sprzed migracji)
// są POMIJANE — nie znamy ich czasu kolejkowania, a wliczenie ich jako 0 ms zaniżyłoby średnią.
function getQueueWaitStats(hours = 24) {
  const cutoff = new Date(Date.now() - hours * 3600000).toISOString();
  const rows = getDb().prepare(`
    SELECT queued_at, started_at FROM runs
    WHERE queued_at IS NOT NULL AND queued_at <> ''
      AND started_at IS NOT NULL AND started_at <> ''
      AND started_at >= ?
  `).all(cutoff);

  const waits = rows
    .map((r) => Date.parse(r.started_at) - Date.parse(r.queued_at))
    .filter((ms) => Number.isFinite(ms) && ms >= 0);

  if (waits.length === 0) return { count: 0, avgMs: 0, maxMs: 0 };
  const sum = waits.reduce((acc, ms) => acc + ms, 0);
  return { count: waits.length, avgMs: Math.round(sum / waits.length), maxMs: Math.max(...waits) };
}

// Oznacza osierocone runy 'running' jako 'killed' — wołane RAZ przy starcie serwera.
// Po starcie stan w pamięci (currentRunId) jest świeży, więc każdy 'running' w bazie to
// pozostałość po przerwanym procesie (restart/crash/kill) i nigdy się nie dokończy.
// Bez tego getCurrentRun() zwracałby zombie i kill-bar wisiałby bez końca.
// Zwraca listę zebranych runów {id, job_id} (SELECT przed UPDATE) — start serwera
// powiadamia ❌ o przerwanych runach teczki ask (R7 „nigdy cisza"); zwykłe joby
// dostają wyłącznie log (kontrakt „killed milczy" nietknięty).
function reapOrphanedRuns() {
  const conn = getDb();
  const orphans = conn.prepare("SELECT id, job_id, trigger_type, started_at FROM runs WHERE status = 'running'").all();
  if (orphans.length === 0) return [];
  conn.prepare(`
    UPDATE runs
    SET status = 'killed', finished_at = ?, error_msg = 'Przerwany — restart serwera'
    WHERE status = 'running'
  `).run(new Date().toISOString());
  // node:sqlite zwraca wiersze jako obiekty z null prototype — normalizacja do zwykłych
  // obiektów, żeby konsumenci (deepEqual w testach, ewentualny JSON) nie zależeli od tego detalu
  // trigger_type i started_at: decyzja o dokończeniu przebiegu (#17, lib/resume-interrupted.js).
  return orphans.map((row) => ({ id: row.id, job_id: row.job_id, trigger_type: row.trigger_type, started_at: row.started_at }));
}

// === Pominięte przebiegi (#10) ===

// Czy rutyna ma przebieg w kolejce albo w toku — wtedy kolejny cykl z harmonogramu
// zostaje pominięty zamiast piętrzyć kolejkę. `ignoreWebhooks`: webhook niesie własny
// ładunek, więc nie zastępuje zaległego cyklu.
function hasPendingRun(jobId, { ignoreWebhooks = false } = {}) {
  return Boolean(getDb().prepare(`SELECT 1 FROM runs WHERE job_id = ? AND status IN ('queued', 'running')
    ${ignoreWebhooks ? "AND trigger_type <> 'webhook'" : ''} LIMIT 1`).get(jobId));
}

function hasQueuedRuns() {
  return Boolean(getDb().prepare("SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1").get());
}

// Anulowanie przebiegu, który jeszcze nie ruszył. Warunek na status w samym UPDATE:
// scheduler mógł go wystartować między odczytem listy a kliknięciem.
function cancelQueuedRun(id) {
  const result = getDb().prepare(
    "UPDATE runs SET status = 'killed', finished_at = ?, error_msg = 'Anulowany przed startem' WHERE id = ? AND status = 'queued'"
  ).run(new Date().toISOString(), id);
  return Number(result.changes) > 0;
}

// Zapis pominięcia: sklejenie z bezpośrednio poprzednim wpisem rutyny albo nowy wiersz.
// replaceRunId — przebieg z kolejki, który właśnie zostaje pominięty (bramka limitu): przy
// sklejeniu znika, przy nowym wpisie sam się nim staje. Całość w transakcji, żeby dwa
// pominięcia naraz nie sklejały się z tym samym stanem.
function recordSkip(jobId, entry, { replaceRunId = null } = {}) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const previous = replaceRunId
      ? d.prepare('SELECT * FROM runs WHERE job_id = ? AND id < ? ORDER BY id DESC LIMIT 1').get(jobId, replaceRunId)
      : d.prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY id DESC LIMIT 1').get(jobId);
    const plan = mergeSkip(previous || null, entry);
    let runId;
    if (plan.action === 'merge') {
      const f = plan.fields;
      d.prepare('UPDATE runs SET skip_count = ?, finished_at = ?, error_msg = ? WHERE id = ?').run(f.skip_count, f.finished_at, f.error_msg, plan.runId);
      if (replaceRunId) d.prepare('DELETE FROM runs WHERE id = ?').run(replaceRunId);
      runId = plan.runId;
    } else {
      const f = plan.fields;
      if (replaceRunId) {
        d.prepare('UPDATE runs SET status = ?, skip_reason = ?, skip_count = ?, finished_at = ?, error_msg = ? WHERE id = ?')
          .run(f.status, f.skip_reason, f.skip_count, f.finished_at, f.error_msg, replaceRunId);
        runId = replaceRunId;
      } else {
        runId = Number(d.prepare(`INSERT INTO runs (job_id, status, trigger_type, queued_at, finished_at, error_msg, skip_reason, skip_count)
          VALUES (?, ?, 'scheduled', ?, ?, ?, ?, ?)`).run(jobId, f.status, f.queued_at, f.finished_at, f.error_msg, f.skip_reason, f.skip_count).lastInsertRowid);
      }
    }
    d.exec('COMMIT');
    return d.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

function getQueuedRuns() {
  return getDb().prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY id ASC").all();
}

// === Webhooks ===

function getJobByWebhookToken(token) {
  return getDb().prepare('SELECT * FROM jobs WHERE webhook_token = ?').get(token) || null;
}

function setWebhookToken(id, token) {
  getDb().prepare('UPDATE jobs SET webhook_token = ?, updated_at = datetime(\'now\') WHERE id = ?').run(token, id);
  return getJob(id);
}

function clearWebhookToken(id) {
  getDb().prepare('UPDATE jobs SET webhook_token = NULL, updated_at = datetime(\'now\') WHERE id = ?').run(id);
  return getJob(id);
}

function getRunWithPayload(id) {
  return getDb().prepare('SELECT * FROM runs WHERE id = ?').get(id) || null;
}

// === State ===

function getState(key) {
  const row = getDb().prepare('SELECT value FROM state WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setState(key, value) {
  getDb().prepare('INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)').run(key, value);
}

// === Cleanup ===

function close() {
  if (db) {
    db.close();
    db = null;
  }
}

module.exports = {
  getDb,
  setDbPath,
  migrate,
  assertDbReturnsNumbers,
  DbTypeError,
  getAllJobs,
  getJob,
  createJob,
  updateJob,
  deleteJob,
  toggleJob,
  getRuns,
  getRecentRunsPerJob,
  getRunStatusCounts,
  RUN_STATUSES,
  getTodayRunStats,
  deleteOldRoutineRuns,
  countRecentFailedRuns,
  createRun,
  updateRun,
  getCurrentRun,
  getRunningRuns,
  getRecentSuccessDurations,
  getQueueWaitStats,
  reapOrphanedRuns,
  getQueuedRuns,
  hasPendingRun,
  hasQueuedRuns,
  cancelQueuedRun,
  recordSkip,
  getJobByWebhookToken,
  setWebhookToken,
  clearWebhookToken,
  getRunWithPayload,
  getState,
  setState,
  close,
};
