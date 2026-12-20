// Setup Pulsa — Powiadomienia Discord/Telegram: pytania, wykrycie chat ID, zapis do state i push na VPS.
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import { ask, require } from './shared.mjs';

// === Pure helper: odpowiedzi setupu → payload state powiadomień ===
// Klucze zgodne z NOTIFY_STATE_KEYS (lib/notify-config.js) i PUT /api/settings/notifications.
// Tylko niepuste (po trim) wartości — setup nie czyści istniejącej konfiguracji.
// Wszystko puste → null (caller pomija zapis do state i push na VPS).
export function buildNotificationSettingsPayload(answers) {
  const discord = String(answers?.discordWebhookUrl ?? '').trim();
  const token = String(answers?.telegramBotToken ?? '').trim();
  const chatId = String(answers?.telegramChatId ?? '').trim();

  const payload = {};
  if (discord) payload.discord_webhook_url = discord;
  if (token) payload.telegram_bot_token = token;
  if (chatId) payload.telegram_chat_id = chatId;
  return Object.keys(payload).length > 0 ? payload : null;
}

// === Pure helper: odpowiedź getUpdates Telegrama → chat ID (string) albo null ===
// Bot API zwraca result posortowany rosnąco po update_id, więc ostatni wpis z
// message.chat.id to najświeższa rozmowa — przy wielu czatach wygrywa najnowszy.
// ok !== true / brak update'ów z message → null (caller przechodzi na ręczne wpisanie).
// Chat ID jako string: state trzyma stringi, a ID grup bywa ujemne (-100...).
export function extractChatIdFromUpdates(json) {
  if (!json || json.ok !== true || !Array.isArray(json.result)) {
    return null;
  }
  let chatId = null;
  for (const update of json.result) {
    const id = update?.message?.chat?.id;
    if (id !== undefined && id !== null) {
      chatId = String(id);
    }
  }
  return chatId;
}

// === Pure helper: odpowiedź na pytanie o kanał powiadomień → 'discord' | 'telegram' | null ===
// Akceptuje numer z menu ([1]/[2]) i nazwę kanału (dowolna wielkość liter).
// null = nierozpoznany wybór — caller pomija konfigurację powiadomień (dashboard później).
export function parseNotifyChannelChoice(input) {
  const choice = String(input ?? '').trim().toLowerCase();
  if (choice === '1' || choice === 'discord') return 'discord';
  if (choice === '2' || choice === 'telegram') return 'telegram';
  return null;
}

// Timeout wywołań Bot API — setup nie może wisieć na sieci (spójny z lib/notify-push).
export const TELEGRAM_API_TIMEOUT_MS = 10_000;

// Auto-detekcja chat ID: świeży bot bywa laggy — getUpdates zwraca pusto mimo
// dostarczonej wiadomości (docs/solutions: telegram-getupdates-swiezy-bot-lag).
// Zamiast jednego strzału pollujemy z long-pollem (serwer trzyma połączenie do
// TELEGRAM_LONGPOLL_TIMEOUT_S sekund czekając na update), a między próbami
// prosimy o kolejną wiadomość — to rozgrzewa kolejkę update'ów.
export const CHAT_ID_DETECT_ATTEMPTS = 4;

export const TELEGRAM_LONGPOLL_TIMEOUT_S = 5;

export function telegramApiUrl(botToken, method) {
  return `https://api.telegram.org/bot${botToken}/${method}`;
}

// === I/O shell: getUpdates Bot API → sparsowany JSON albo null (warn, bez przerywania) ===
// Komunikaty błędów NIE zawierają URL-a — w path żyje token (jak w lib/telegram.js).
export async function fetchTelegramUpdates(botToken, longPollTimeoutS = 0) {
  try {
    const method = longPollTimeoutS > 0 ? `getUpdates?timeout=${longPollTimeoutS}` : 'getUpdates';
    // Klient musi dać zapas ponad long-poll serwera, inaczej ucięlibyśmy własne oczekiwanie.
    const clientTimeoutMs = TELEGRAM_API_TIMEOUT_MS + longPollTimeoutS * 1000;
    const res = await fetch(telegramApiUrl(botToken, method), {
      signal: AbortSignal.timeout(clientTimeoutMs),
    });
    return await res.json();
  } catch (error) {
    console.log(`[warn] Nie udało się pobrać getUpdates z api.telegram.org (${error.name}).`);
    return null;
  }
}

// === I/O shell: testowa wiadomość Telegram → true tylko przy ok:true w BODY odpowiedzi ===
// Stan faktyczny, nie kod HTTP (learned pattern: fałszywe sygnały statusów) — Bot API
// potrafi zwrócić 200 z ok:false. Pad wysyłki NIGDY nie przerywa setupu (warn u callera).
export async function sendTelegramTestMessage(botToken, chatId) {
  try {
    const res = await fetch(telegramApiUrl(botToken, 'sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: '✅ Puls połączony z Telegramem' }),
      signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
    });
    const json = await res.json();
    return json?.ok === true;
  } catch (error) {
    console.log(`[warn] Wysyłka testowa do api.telegram.org nie doszła (${error.name}).`);
    return false;
  }
}

// Komunikat ręcznego fallbacku — auto-detekcja to wygoda, ręczne wpisanie to
// ścieżka pierwszej klasy (learned pattern: zewnętrzne API projektuj z fallbackiem).
export function buildManualChatIdMessage() {
  return [
    '[info] Nie wykryto wiadomości do bota — podaj chat ID ręcznie.',
    '       Najszybciej: napisz do @userinfobot na Telegramie — odpisze "Id: <liczba>".',
    '       Ta liczba to Twój chat ID (rozmowa 1:1 z botem: chat ID = Twoje user ID).',
    '       Albo w przeglądarce: https://api.telegram.org/bot<TOKEN>/getUpdates → znajdź "chat":{"id":...}.',
  ].join('\n');
}

// === I/O shell: auto-detekcja chat ID przez getUpdates + potwierdzenie, ręczny fallback ===
// Mechanizm ask obsługuje tty-handoff (curl|bash) — NIE czytamy stdin bezpośrednio.
export async function askTelegramChatId(rl, botToken) {
  await ask(rl, 'Napisz teraz cokolwiek do swojego bota na Telegramie, potem wciśnij Enter: ');

  // Poll z long-pollem zamiast jednego strzału — świeży bot bywa laggy. Między
  // próbami prosimy o kolejną wiadomość, bo to rozgrzewa kolejkę update'ów.
  let detected = null;
  for (let attempt = 1; attempt <= CHAT_ID_DETECT_ATTEMPTS; attempt++) {
    detected = extractChatIdFromUpdates(
      await fetchTelegramUpdates(botToken, TELEGRAM_LONGPOLL_TIMEOUT_S)
    );
    if (detected) break;
    if (attempt < CHAT_ID_DETECT_ATTEMPTS) {
      console.log(`[info] Jeszcze nie widzę wiadomości (próba ${attempt}/${CHAT_ID_DETECT_ATTEMPTS}) — wyślij ją do bota jeszcze raz...`);
    }
  }

  if (detected) {
    const useDetected = (await ask(rl, `Wykryto chat ID: ${detected}. Użyć? [T/n]: `, 'T')).toLowerCase();
    if (useDetected === 't') {
      return detected;
    }
  } else {
    console.log(buildManualChatIdMessage());
  }
  return ask(rl, 'Chat ID (puste = pomiń Telegram): ');
}

// === I/O shell: pełna konfiguracja kanału Telegram (token → chat ID → test-send) ===
export async function askTelegramSettings(rl) {
  const token = await ask(rl, 'Telegram bot token (puste = pomiń): ');
  if (!token) {
    console.log('[info] Pominięto Telegram.');
    return { token: '', chatId: '' };
  }
  const chatId = await askTelegramChatId(rl, token);
  if (!chatId) {
    console.log('[info] Pominięto Telegram (brak chat ID).');
    return { token, chatId: '' };
  }
  const sent = await sendTelegramTestMessage(token, chatId);
  console.log(
    sent
      ? '[ok] Wiadomość testowa wysłana — sprawdź Telegram.'
      : '[warn] Wiadomość testowa nie doszła — sprawdź token i chat ID; poprawisz je w dashboardzie (Ustawienia powiadomień).',
  );
  return { token, chatId };
}

// === I/O shell: pytania o powiadomienia — opt-in, potem wybór JEDNEGO kanału ===
// Feedback z testów operatora: nie pytamy o oba kanały po kolei — user wybiera
// Discord ALBO Telegram; drugi kanał można dodać później w dashboardzie
// (Ustawienia powiadomień), executor i tak obsługuje oba niezależnie per job.
export async function askNotificationSettings(rl) {
  const answers = { discordWebhookUrl: '', telegramBotToken: '', telegramChatId: '' };
  const want = (await ask(rl, 'Chcesz otrzymywać powiadomienia po zakończeniu zadań? [T/n]: ', 'T')).toLowerCase();
  if (want !== 't') {
    console.log('[info] Pominięto powiadomienia — skonfigurujesz je w dashboardzie (Ustawienia powiadomień).');
    return answers;
  }
  const channel = parseNotifyChannelChoice(await ask(rl, 'Kanał powiadomień — [1] Discord, [2] Telegram: '));
  if (channel === 'discord') {
    answers.discordWebhookUrl = await ask(rl, 'Discord webhook URL (puste = pomiń): ');
    if (!answers.discordWebhookUrl) {
      console.log('[info] Pominięto Discord.');
    }
  } else if (channel === 'telegram') {
    const { token, chatId } = await askTelegramSettings(rl);
    answers.telegramBotToken = token;
    answers.telegramChatId = chatId;
  } else {
    console.log('[info] Nierozpoznany wybór — pominięto powiadomienia (skonfigurujesz je w dashboardzie).');
  }
  return answers;
}

// === I/O shell: zapis payloadu powiadomień do state lokalnej DB ===
// Wołany PO smoke-teście (baza zweryfikowana); getDb() otwiera połączenie lazy po
// db.close() ze smoke-testu, migrate() jest idempotentny.
export function persistNotifySettings(payload) {
  const db = require('../lib/db');
  for (const [key, value] of Object.entries(payload)) {
    db.setState(key, value);
  }
  db.close();
}

// === I/O shell: push konfiguracji na VPS przez współdzielony lib/notify-push ===
// Kontrakt pushNotifySettings: nigdy nie rzuca — zawsze { ok, reason? }, zapis
// potwierdzany GET-em po PUT. Pad pushu NIGDY nie przerywa setupu (warn + podpowiedź).
export async function pushNotifySettingsToVps(vpsUrl, payload) {
  const { pushNotifySettings } = require('../lib/notify-push');
  console.log('[info] Wysyłam konfigurację powiadomień na VPS...');
  const result = await pushNotifySettings({ vpsUrl, settings: payload });
  if (result.ok) {
    console.log('[ok] VPS ma konfigurację powiadomień (potwierdzone odczytem po zapisie).');
    return;
  }
  if (result.reason === 'endpoint_missing') {
    console.log(
      '[warn] VPS ma starszą wersję serwera (brak endpointu ustawień) — nocny auto-update (02:00) ją podniesie. '
      + 'Potem wyślij konfigurację z dashboardu: Ustawienia powiadomień → „Wyślij na VPS".',
    );
    return;
  }
  console.log(
    `[warn] Push na VPS nie powiódł się (${result.reason}) — wyślij później z dashboardu: `
    + 'Ustawienia powiadomień → „Wyślij na VPS".',
  );
}
