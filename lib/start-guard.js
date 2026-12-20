// Hamulec pętli restartów (zagrożenie #4 z planu 2.0) i rotacja logu daemona.
//
// Pod autostartem systemowym (launchd KeepAlive, Harmonogram zadań z RestartOnFailure)
// błąd przy starcie — zajęty port, zepsuta baza, zła wersja po aktualizacji — dawał restart
// co 10 s bez końca i log rosnący bez limitu. Tu liczymy starty w oknie czasu: po
// MAX_STARTS w START_WINDOW_MS proces czeka BACKOFF_MS przed kolejną próbą. Nie poddajemy
// się na stałe: martwy Puls bez ponownej próby jest gorszy niż pięciominutowa przerwa.

const fs = require('node:fs');
const path = require('node:path');

const START_WINDOW_MS = 5 * 60_000;
const MAX_STARTS = 5;
const BACKOFF_MS = 5 * 60_000;
const LOG_MAX_BYTES = 10 * 1024 * 1024;

// Czysta decyzja: dotychczasowe starty + teraz → ile czekać i co zapisać.
function planStart(previousStarts, now) {
  const recent = (Array.isArray(previousStarts) ? previousStarts : [])
    .filter((t) => Number.isFinite(t) && t <= now && now - t < START_WINDOW_MS);
  const delayMs = recent.length >= MAX_STARTS ? BACKOFF_MS : 0;
  // Po odczekaniu okno liczy się od nowa — inaczej każdy kolejny start też czekałby 5 min.
  const starts = delayMs > 0 ? [now + delayMs] : [...recent, now];
  return { delayMs, starts };
}

function readStarts(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    // Brak pliku = pierwszy start; uszkodzony plik nie może zablokować startu Pulsa.
    if (err.code !== 'ENOENT') console.warn(`[start-guard] nieczytelny ${file}: ${err.message}`);
    return [];
  }
}

// Synchroniczne czekanie: proces i tak nie ma nic do roboty przed startem, a async w tym
// miejscu wymagałby przepisania całego bootu server.js.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function guardStart({ file, now = Date.now(), sleep = sleepSync, log = console.warn } = {}) {
  const plan = planStart(readStarts(file), now);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(plan.starts));
  } catch (err) {
    log(`[start-guard] nie zapisałem licznika startów: ${err.message}`);
  }
  if (plan.delayMs > 0) {
    log(`[start-guard] ${MAX_STARTS} startów w ${START_WINDOW_MS / 60_000} min — czekam ${plan.delayMs / 60_000} min przed kolejną próbą`);
    sleep(plan.delayMs);
  }
  return plan.delayMs;
}

// Rotacja przy starcie: zostawiamy jedną poprzednią porcję (.1) i zaczynamy od zera.
// Truncate zamiast rename: launchd trzyma deskryptor do TEGO pliku (O_APPEND), więc po
// rename proces pisałby dalej do .1.
function rotateLogIfLarge(file, maxBytes = LOG_MAX_BYTES) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[start-guard] stat logu ${file}: ${err.message}`);
    return false;
  }
  if (size <= maxBytes) return false;
  fs.copyFileSync(file, `${file}.1`);
  fs.truncateSync(file, 0);
  return true;
}

module.exports = {
  planStart,
  guardStart,
  rotateLogIfLarge,
  START_WINDOW_MS,
  MAX_STARTS,
  BACKOFF_MS,
};
