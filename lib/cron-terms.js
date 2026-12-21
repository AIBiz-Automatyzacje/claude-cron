// Cron do LICZENIA terminów (kalendarz, przegapione cykle) — bez timera i callbacku.
//
// Croner z opcją `timezone` przelicza każdy termin przez Intl i jest ~40× wolniejszy niż
// w strefie systemu (0,2 ms zamiast 0,005 ms). Kalendarz miesiąca z rutyną co minutę to
// dziesiątki tysięcy terminów, czyli kilkanaście sekund zablokowanej pętli zdarzeń. Strefa
// schedulera JEST strefą systemu, więc wtedy pomijamy opcję — terminy są identyczne, także
// przy zmianie czasu (pilnuje tego test własności).

const { Cron } = require('croner');

function createTermCron(expr, timezone) {
  const systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return new Cron(expr, !timezone || timezone === systemTimezone ? {} : { timezone });
}

module.exports = { createTermCron };
