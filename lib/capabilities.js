// Negocjacja możliwości z Launcherem (ustalenie 9 z roastu, wzór: /health w Rerun).
// /api/status zwraca listę tego, co umie TA instancja; Launcher ukrywa resztę zamiast
// wywracać się na 404. Instancja bez pola `capabilities` (Puls 1.x) = zestaw bazowy
// po stronie Launchera. Nazwy są kontraktem z Launcherem: dopisujemy, nie zmieniamy.
//
// API_VERSION rośnie tylko przy zmianie NIEZGODNEJ wstecz (inny kształt istniejącej
// odpowiedzi). Nowa funkcja = nowa nazwa na liście, wersja zostaje.

const API_VERSION = 2;

const CAPABILITIES = Object.freeze([
  'jobs',                     // rutyny: CRUD, toggle, trigger, webhook
  'jobs.script',              // rutyny skryptowe (job_type: 'script')
  'runs',                     // historia: lista, szczegóły, statystyki
  'runs.kill',                // przerwanie konkretnego przebiegu (POST /api/runs/:id/kill)
  'runs.cancel-queued',       // ten sam adres anuluje przebieg czekający w kolejce
  'runs.hide-quiet',          // GET /api/runs?hide_quiet=1
  'runs.resume-interrupted',  // #17: jedna ponowna próba po restarcie
  'skills',                   // lista skilli do formularza rutyny
  'settings.notifications',
  'settings.concurrency',
  'settings.power',           // keep-awake: always / on_ac / off
  'settings.update-channel',  // stable / beta
  'update',                   // GET/POST /api/update
  'update.rollback',          // powrót po nieudanych startach (zagrożenie #9)
  'autostart.system',         // launchd / Harmonogram zadań zamiast hooka
  'inbox.members',            // skrzynka zespołu: administracja członkami
  'inbox.actions',            // POST /api/inbox/actions: odpowiedź, domknięcie i pobranie z karty Pulsa
  'auth.token',               // token API dla ruchu spoza maszyny (zagrożenie #15)
  'settings.api-auth',        // GET/PUT /api/settings/api-auth
  'jobs.model',               // pole `model` rutyny → `claude --model`
  'jobs.notify-mode',         // pole `notify_mode`: always / failure / never
  'runs.usage',               // przebieg ma model, tokeny i notatkę z wyniku (result_note)
  'usage',                    // GET /api/usage?days=N
  'schedule',                 // GET /api/schedule (miesiąc) i /api/schedule/day
  'runs.skipped',             // status skipped (limit konta, rutyna już czeka)
  'jobs.limit-policy',        // pole limit_policy: wait / skip
  'usage.limits',             // /api/usage zwraca limits (okna konta) i hold (wstrzymanie)
  'runs.quiet',               // status quiet: odpowiedź [[no-update]]; [[failed: …]] = porażka
  'jobs.check-script',        // pole check_script: skrypt przed zaplanowanym przebiegiem (#16)
  'jobs.allowed-tools',       // pole allowed_tools: ograniczenie rutyny do wpisanych narzędzi
  'jobs.look',                // pole look: „ikona:kolor” rutyny w Launcherze, '' = dobór automatyczny
  'runs.skip-summary',        // pominięte jako jeden wpis: skip_reason, skip_count, queued_at–finished_at (#10)
  'update.idle',              // GET /api/update ma auto: aktualizacja w przerwie (#11); POST = „Zrestartuj teraz”
]);

function describeCapabilities() {
  return { api_version: API_VERSION, capabilities: [...CAPABILITIES] };
}

module.exports = { API_VERSION, CAPABILITIES, describeCapabilities };
