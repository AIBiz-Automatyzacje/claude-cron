// Cron do LICZENIA terminów (kalendarz, przegapione cykle) — bez timera i callbacku.
//
// Croner z opcją `timezone` przelicza każdy termin przez Intl i jest ~40× wolniejszy niż
// w strefie systemu (0,2 ms zamiast 0,005 ms). Kalendarz miesiąca z rutyną co minutę to
// dziesiątki tysięcy terminów, czyli kilkanaście sekund zablokowanej pętli zdarzeń. Strefa
// schedulera JEST strefą systemu, więc wtedy pomijamy opcję — terminy są identyczne, także
// przy zmianie czasu (pilnuje tego test własności).
//
// Jesienią, w powtórzonej godzinie (2:00–3:00 po cofnięciu zegara), croner 10 zwraca termin
// z pierwszego przejścia tej godziny, czyli WCZEŚNIEJSZY niż podana chwila. Po restarcie
// w tym oknie rutyny już wykonane wyglądałyby na zaległe, więc takie terminy przeskakujemy.

const { Cron } = require('croner');

function createTermCron(expr, timezone) {
  const systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cron = new Cron(expr, !timezone || timezone === systemTimezone ? {} : { timezone });
  return {
    nextRun(from) {
      let at = cron.nextRun(from);
      while (at && at <= from) at = cron.nextRun(at);
      return at;
    },
  };
}

module.exports = { createTermCron };
