// Dokończenie przebiegu przerwanego restartem (krok 1, #17 z planu 2.0; wzór: OpenBot 940088152).
//
// Dotąd reaper przy starcie oznaczał trwający przebieg jako `killed` i na tym koniec —
// rutyna przerwana aktualizacją albo awarią przepadała do następnego terminu (często do
// jutra). Pod autostartem systemowym restarty są częstsze (aktualizacje w tle), więc
// rutyny z „Uruchom po starcie” (run_on_wake) dostają JEDNĄ ponowną próbę z dopiskiem
// w prompcie, żeby agent nie zrobił drugi raz tego, co już zrobił.
//
// Bez ponowienia: testy ręczne, webhooki, pytania głosowe (ask) — ktoś czekał na wynik
// TAMTEGO wywołania; rutyny skryptowe — skrypt nie czyta promptu i nie wie, co zrobił;
// rutyny edytowane w trakcie przebiegu — przerwany przebieg dotyczył starej wersji;
// przebiegi, które same były ponowieniem — drugi restart nie daje trzeciej próby.

const RESUME_TRIGGER = 'resume';
const RESUMABLE_TRIGGERS = new Set(['scheduled', 'wake', 'retry']);

const RESUME_NOTE = 'Uwaga: poprzedni przebieg tej rutyny został przerwany przez restart Pulsa. '
  + 'Zanim cokolwiek zrobisz, sprawdź, co już zostało zrobione (pliki, notatki, wysłane '
  + 'wiadomości), i nie powtarzaj tego — dokończ tylko brakującą część.';

// SQLite datetime('now') daje „YYYY-MM-DD HH:MM:SS” (UTC bez strefy), a runy mają ISO.
function toMs(value) {
  if (!value) return NaN;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  return Date.parse(iso);
}

// Czysta selekcja: przerwane przebiegi (z reapera) + ich rutyny → id rutyn do ponowienia.
// Jedna próba na rutynę, nawet gdy przerwano kilka jej przebiegów naraz.
function selectResumableJobIds(orphans, getJob) {
  const jobIds = new Set();
  for (const run of orphans) {
    if (!RESUMABLE_TRIGGERS.has(run.trigger_type)) continue;
    const job = getJob(run.job_id);
    if (!job || !job.enabled || !job.run_on_wake) continue;
    if ((job.job_type || 'claude') !== 'claude') continue;
    const editedAt = toMs(job.updated_at);
    const startedAt = toMs(run.started_at);
    if (Number.isFinite(editedAt) && Number.isFinite(startedAt) && editedAt > startedAt) continue;
    jobIds.add(run.job_id);
  }
  return [...jobIds];
}

function buildResumePrompt(prompt) {
  return `${prompt}\n\n${RESUME_NOTE}`;
}

module.exports = { RESUME_TRIGGER, RESUME_NOTE, selectResumableJobIds, buildResumePrompt };
