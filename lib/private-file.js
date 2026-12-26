// Bazy trzymają token bota Telegrama, webhook Discorda i tokeny webhooków otwartym tekstem,
// a SQLite tworzy pliki z domyślną maską (zwykle 644). Zostawiamy je tylko właścicielowi.
// -wal i -shm dziedziczą prawa po pliku bazy, ale te sprzed aktualizacji już istnieją.

const fs = require('node:fs');

function restrictDbFiles(dbFile, fsImpl = fs) {
  if (dbFile === ':memory:') return;
  for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try {
      fsImpl.chmodSync(file, 0o600);
    } catch (err) {
      // Cudzy właściciel pliku albo dysk bez uprawnień nie może zatrzymać schedulera.
      if (err.code !== 'ENOENT') console.warn(`[db] Nie zmieniono uprawnień ${file}: ${err.message}`);
    }
  }
}

module.exports = { restrictDbFiles };
