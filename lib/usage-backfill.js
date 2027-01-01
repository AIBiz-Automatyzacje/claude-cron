// Jednorazowe odtworzenie tokenów dla przebiegów sprzed Pulsa 2.0. Wersja 1.x nie zapisywała
// tokenów w kolumnach, ale zachowywała końcówkę wyjścia CLI, a linia `result` z licznikami
// jest właśnie na końcu. Bez tego ekran Użycie po aktualizacji pokazywał zero.
//
// Przebieg bez linii `result` (np. ubity po czasie) zostaje z NULL, czyli „nieznane”.

const { parseStreamJson } = require('./stream-json');

const STATE_KEY = 'usage_backfill_done';

function backfillUsage(db) {
  if (db.prepare('SELECT value FROM state WHERE key = ?').get(STATE_KEY)) return 0;
  // Same id na start: wyjścia ważą łącznie dziesiątki MB, czytamy je po jednym.
  const ids = db.prepare(`
    SELECT r.id FROM runs r LEFT JOIN jobs j ON j.id = r.job_id
    WHERE COALESCE(j.job_type, 'claude') <> 'script' AND r.status NOT IN ('queued', 'running')
      AND r.input_tokens IS NULL AND r.output_tokens IS NULL AND r.stdout <> ''
  `).all();
  const read = db.prepare('SELECT stdout FROM runs WHERE id = ?');
  const write = db.prepare(`
    UPDATE runs SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?,
      model = CASE WHEN COALESCE(model, '') = '' THEN ? ELSE model END
    WHERE id = ?
  `);
  let filled = 0;
  db.exec('BEGIN');
  try {
    for (const { id } of ids) {
      const parsed = parseStreamJson(read.get(id).stdout);
      if (!parsed.has_usage) continue;
      const u = parsed.usage;
      write.run(u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens, parsed.model, id);
      filled++;
    }
    db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES (?, '1')").run(STATE_KEY);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  if (filled) console.log(`[usage] Odtworzono tokeny ${filled} dawnych przebiegów`);
  return filled;
}

module.exports = { backfillUsage, STATE_KEY };
