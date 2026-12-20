# Puls w Obsidianie (Launcher + claude-cron)

Spec dla `claude-cron` i `obsidian-claude-launcher`. Plan zaakceptowany przez Kacpra 02.11.2026, powstał z analizy OpenBota (github.com/openbot-hub/openbot, v0.58.0). Uzupełniony 03.11.2026 o ustalenia z roastu, pomysły z Rerun (github.com/rerun-build/rerun) i listę zagrożeń. Kodu jeszcze nie ruszamy.

> **Zasada nadrzędna: żadna obecna funkcja Pulsa nie wypada.** Launcher dostaje wszystko, co ma dziś dashboard, plus nowe funkcje z tego dokumentu. Licencje: OpenBot to PolyForm Noncommercial, Rerun to AGPL-3.0, więc z obu bierzemy **pomysły, nie kod**.

## Ustalenia (01.11)

1. Panel Pulsa = **własny ekran pluginu** w Obsidianie (nie osadzona strona `localhost`). Plugin rozmawia z Pulsem przez jego API (`/api/jobs`, `/api/runs/*`, `/api/settings/*`, `/api/status`).
2. Kod ekranów żyje w **Launcherze** (jedna instalacja przez BRAT).
3. Jedna ikona Pulsa w lewym pasku Obsidiana otwiera kartę. W karcie wąski pasek ikon **bez podpisów** (podpowiedź po najechaniu), jak w OpenBocie. Ikony Lucide, te same co w Obsidianie.
4. **Puls chodzi także przy zamkniętym Obsidianie** → autostart systemowy (launchd na Macu, Harmonogram zadań na Windowsie) zamiast obecnego hooka `UserPromptSubmit`. To realizacja odłożonego „Unit 10” z zadania `rownolegle-joby` (moduł `lib/platform.js` już istnieje, nie jest wpięty w ścieżkę usera).
5. Nazewnictwo w interfejsie: **„rutyna”** zamiast „job/zadanie”, **„serwer”** zamiast „VPS”.
6. Przełącznik serwerów w lewym górnym rogu karty: „Lokalny” / „Serwer”. Połączenie na razie przez Tailscale.
7. Nie przenosimy z OpenBota: Zadania (jednorazowe zlecenia w tle, Kacper ma to w sesjach w tle Claude Code), Marketplace. To funkcje OpenBota, Puls ich nie miał. Na sam koniec: Przepływy pracy.

## Ustalenia z roastu (02–03.11)

1. **Usypianie komputera.** Keep-awake staje się ustawieniem w Ustawieniach: domyślnie **włączony**, „Także na baterii” domyślnie **wyłączone** (dla nowych i migrowanych instalacji; zmiana opisana w notce do aktualizacji). Blokadą zarządza serwer w `lib/keep-awake.js`, nie plist:
   - Mac: `caffeinate -i -w <pid serwera>` (blokuje usypianie z bezczynności; zamknięta klapa nadal usypia). Stan zasilania z `pmset -g batt` przy tyknięciu heartbeatu.
   - Windows: **Power Request API** jak w Chromium (`PowerCreateRequest` → `PowerSetRequest(PowerRequestExecutionRequired)` → `PowerClearRequest`) zamiast dzisiejszego `SetThreadExecutionState`, na które skarżyli się kursanci z Akademii. Stan zasilania z `GetSystemPowerStatus`.
   - Stan blokady widoczny w `/api/status` (`keep_awake: { held, method, error }`) i w Launcherze; błąd ładowania nie może być cichy.
   - Uśpienie ≠ wyłączenie: po wybudzeniu zaległa rutyna odpala się raz (tak jak dziś, croner + karencja 45 s), niezależnie od polityki przegapionych przebiegów.
2. **Domyślna polityka przegapionych przebiegów: „Uruchom po starcie”** (`run_on_wake = 1`, decyzja z zadania `nocny-restart-przegapione-joby`). Z OpenBota bierzemy wygląd formularza, nie jego domyślne „pomiń”. Wyjątek do rozważenia: rutyny co N minut domyślnie „pomiń”.
3. **Launcher łączy się z każdą instancją bezpośrednio** (lokalna: `localhost:<port>`, serwer: adres Tailscale), przez `requestUrl` z API Obsidiana albo moduł `http` z Node, **nigdy przez zwykły `fetch`** (wysyła `Origin: app://obsidian.md`, a guard w `server.js` odrzuca każdą zmianę z obcego Originu kodem 403). Proxy `/api/vps/*` zostaje tylko dla panelu w przeglądarce. Przy okazji usuwamy `Access-Control-Allow-Origin: *` z `server.js` (dziś każda strona w przeglądarce może odczytać przez GET listę rutyn i output przebiegów).
4. **Refaktor per obszar**: pierwsza faza każdego kroku to czyste przenosiny bez zmiany zachowania (cały `npm test` zielony przed i po, osobny commit), dopiero potem nowa funkcja. Szczegóły w sekcji „Refaktor”.
5. **Migracja z hooka tylko przez ponowny setup** (przycisk w Launcherze albo ręcznie). Instalacja autostartu i usunięcie hooka to jedna nierozdzielna operacja. Serwer nigdy nie migruje się sam (ładowałby drugi serwer na tym samym porcie i edytował `.claude/settings.json` vaulta, który jest w gicie).
6. **Updater wie, kto zarządza procesem.** Pod launchd / Harmonogramem zadań tylko kończy proces (albo `launchctl kickstart -k`), a start zostawia systemowi. Dziś sam podnosi serwer przez `exec`, co przy `KeepAlive` dałoby wyścig o port.
7. **Przycisk „Zainstaluj Pulsa” instaluje SHA przypięte do wydania Launchera** (to, z którym przeszło smoke). Instalator nie trafia do linii komend (`irm | iex` / `curl | bash`): Launcher zapisuje skrypt do pliku i odpala go przez `-File` / `bash <plik>`; każdy `spawn` w try/catch z komunikatem dla człowieka.
8. **Kanał aktualizacji `stable`.** `main` zostaje gałęzią roboczą (mergują do niej różne sesje). Na `stable` trafia sprawdzone SHA przez świadomy fast-forward. Updater, cron na serwerze i przypięcia Launchera biorą wersje tylko ze `stable`. Istniejące klony trzeba raz przełączyć (updater robi `git pull --ff-only` na bieżącej gałęzi, nie na `REPO_REF`). OpenBot ma to samo: Ustawienia → Aktualizacje → kanał „Stabilny”.
9. **Negocjacja możliwości.** `/api/status` zwraca `capabilities[]` (wzór: `/health` w Rerun), a Launcher ukrywa to, czego dana instancja nie umie, zamiast się wywracać. Instancja bez tego pola = zestaw bazowy.

## Ekrany

- **Rutyny**: lista + formularz wzorowany na OpenBocie: przełącznik Aktywna, Nazwa, „Kiedy uruchamiać” z zakładkami Harmonogram / Webhook, wybór klikami (Codziennie / w dni robocze / co tydzień + godzina) z opisem zdaniem („W dni robocze o 8:30”), cron jako opcja zaawansowana, **wybór skilla** (jak dziś) i Instrukcja, podpowiedź o cichej rutynie, „Gdy konto osiągnie limit” (zaczekaj do resetu / pomiń), „Gdy komputer był wyłączony w zaplanowanym czasie” (uruchom po starcie / pomiń; z dopiskiem, że uśpienie tej opcji nie dotyczy), przycisk **„Uruchom test”** (ręczny test nigdy nie jest cichy).
- **Harmonogram**: kalendarz miesiąca z rutynami; przy każdym przebiegu jednolinijkowa notatka z wyniku („skrzynka pusta”). Pusty stan z przyciskiem „Utwórz rutynę”.
- **Użycie**: koszt dzienny, sumy, podział na rutynę / model / dzień. Koszt przy subskrypcji podpisany jako „równowartość API”, obok tokeny. Do tego **pule limitów konta**: okno 5 h, tygodniowe i tygodniowe per model, z czasem resetu i godziną odczytu.
- **Historia**: statusy jak w OpenBocie: Czeka, Pracuje, Wymaga uwagi, Udany, Nieudany, Przerwany, Anulowany oraz zbiorcze „Pominięto N przebiegów (od–do): komputer był wyłączony”, „Uruchomiono z opóźnieniem”. Przycisk **„Przerwij”** przy trwającym przebiegu.
- **Ustawienia**: powiadomienia, skrzynka zespołu, serwer, **ile rutyn naraz**, **aktualizacje** (przycisk „Zaktualizuj”, stan kanału), **zasilanie** (keep-awake, także na baterii).

### Parzystość z dashboardem

Każda funkcja dzisiejszego panelu w przeglądarce ma swoje miejsce w Launcherze. Luki w pierwszej wersji specu wzięły się z tego, że ekrany przepisano z OpenBota (tam skille należą do agenta, równoległość jest per agent, a przerywanie jest w widoku rozmowy).

| Dashboard dziś | Launcher |
|---|---|
| Zaplanowane zadania, Nowe zadanie | Rutyny |
| Dostępne skille | Rutyny → wybór skilla w formularzu |
| Historia uruchomień, przerwanie przebiegu | Historia + „Przerwij” |
| Ile zadań naraz | Ustawienia |
| Przycisk aktualizacji | Ustawienia → Aktualizacje |
| Powiadomienia (+ wysyłka na serwer) | Ustawienia → Powiadomienia |
| Zespół skrzynki, kod zaproszenia | Ustawienia → Skrzynka zespołu |
| Rutyny skryptowe (`job_type: 'script'`), webhooki | Rutyny |

## Funkcje do dodania w Pulsie

| # | Funkcja | Co zmieniamy w Pulsie | Wpływ |
|---|---|---|---|
| 1 | Instalacja bez pytań (`--yes`, `--workspace`, `--port auto`, ścieżka do `claude`) | `setup.mjs` | Launcher instaluje Pulsa jednym przyciskiem |
| 2 | Autostart systemowy + migracja z hooka | `lib/platform.js` (wpięcie), `setup.mjs`, `lib/updater.js` | Puls działa przy zamkniętym Obsidianie; znika wyścig dwóch procesów o port |
| 3 | Keep-awake jako ustawienie | `lib/keep-awake.js`, ustawienie zasilania w `state` | Naprawia usypianie Windowsa; odczyt zasilania raz na minutę |
| 4 | Kanał `stable` + przypięta instalacja | `lib/updater.js`, cron w `install-vps.sh` | Kursanci dostają tylko sprawdzone wersje |
| 5 | API dla Launchera: `capabilities`, stan keep-awake | `server.js` | Launcher działa także ze starszym Pulsem; usunięcie `ACAO: *` zamyka wyciek do obcych stron |
| 6 | Użycie (koszt, model, dzień) | nowe kolumny w `runs`, zapis przy końcu przebiegu | Zapytania po kolumnach zamiast parsowania outputu (dziś koszt jest tylko w surowym `stdout`) |
| 7 | Ciche rutyny `[[no-update]]` + zgłoszenie porażki `[[failed: powód]]` | `lib/executor.js`, powiadomienia | Mniej szumu; status „Nieudany” także przy kodzie wyjścia 0 |
| 8 | Notatka z wyniku | nowa kolumna w `runs` | Jedno zdanie przy każdym przebiegu do kalendarza |
| 9 | Limit konta: czekaj do resetu / pomiń | odczyt `rate_limit_event` w executorze, wstrzymanie w schedulerze | Po trafieniu limitu wstrzymane są wszystkie rutyny Claude; limit to wstrzymanie, nigdy retry |
| 10 | Pominięte przebiegi z wpisem w historii | scheduler (`run_on_wake` już jest) | Zbiorczy wpis zamiast ciszy |
| 11 | Aktualizacja w przerwie | `lib/updater.js`, scheduler | Nowe przebiegi czekają na restart, zaległe z tego okna odpalają się raz |
| 12 | Nowe statusy w Historii | `lib/db.js` | Panel w przeglądarce też musi je pokazać, choćby surowo |
| 13 | Kopiuj diagnostykę + „Sprawdzam Twój komputer” | endpoint diagnostyczny (bez tokenów, `~/.claude` i treści) | Szybsza pomoc kursantom |
| 14 | Parzystość z dashboardem | po stronie Pulsa nic, API istnieje | Ekrany w Launcherze |
| 15 | Pule limitów konta | ten sam parser co #6/#9; ostatni odczyt okien w `state` | Widok zużycia okien 5 h / tydzień / tydzień per model |

### Szczegóły wybranych funkcji

- **#7 Ciche rutyny** (wzór: `routine-quiet-runs.ts` w OpenBocie): marker liczy się tylko jako **cała** odpowiedź po `trim()`; marker wpisuje użytkownik w instrukcję, Puls nic nie dokleja do promptu; ręczny „Uruchom test” nigdy nie jest cichy; ciche przebiegi zawsze widoczne w Historii (zwinięte).
- **#9 Limit konta** (wzór: `claude-client.ts` w OpenBocie, `provider-errors.ts` w Rerun): w `stream-json` przychodzi `rate_limit_event` z `rate_limit_info.status === "rejected"` i `resetsAt` (sekundy epoch) oraz wiadomość `assistant` z `error: "rate_limit"`. Odróżniamy limit planu (resetuje się → czekamy) od wyczerpanego salda (nie resetuje się → błąd). Zapas: rozpoznanie z tekstu („You've hit your session limit · resets 3pm”) i stały kod błędu w `runs`.
- **#10 Pominięte przebiegi**: jeden zbiorczy wpis (od, do, liczba), jak w OpenBocie. Znacznik „odpalone” zapisywany **przed** startem przebiegu (wzór: Rerun `runtime/scheduler.ts`), żeby rutyna padająca przy przygotowaniu nie odpalała się co tick.
- **#11 Aktualizacja w przerwie** (wzór: `idle-restart.ts` w OpenBocie): przy synchronizacji skrzynki co minutę i `max_concurrent > 1` przerwa może nie nadejść, więc czekając na restart **wstrzymujemy nowe przebiegi**, zapisujemy okno wstrzymania, a po restarcie zaległe z tego okna odpalają się raz. Górny limit czekania, po nim rezygnacja i ponowna próba.
- **#15 Pule limitów**: źródło wyłącznie pasywne (okna `five_hour`, `seven_day` i per model z `rate_limit_event` każdego przebiegu). Aktywny odczyt przez eksperymentalne API SDK pomijamy. Pula jest wspólna dla całego konta (Claude Code kursanta, lokalny Puls, serwer), więc Launcher pokazuje najświeższy odczyt z instancji z godziną, nie sumę.

## Refaktor

Zasada: najpierw przenosiny bez zmiany zachowania, potem funkcja. Ruszamy tylko pliki, których dotyka spec.

| Plik dziś | Po refaktorze | Przed funkcją | Co to daje |
|---|---|---|---|
| `setup.mjs` (1562 linie) | `setup/`: flagi, pytania, autostart, stary hook | #1, #2 | Tryb bez pytań nie miesza się z interaktywnym (instalator pobiera tarball całego repo, więc podział jest bezpieczny) |
| `server.js` (1252) | `routes/`: rutyny, przebiegi, ustawienia, skrzynka, aktualizacja; w `server.js` tylko kompozycja i kolejność guardów | #5 | Nowe endpointy w małych plikach, kontrakt bezpieczeństwa w jednym miejscu |
| `lib/executor.js` + `notify-format.extractResult` | `lib/stream-json.js`: jeden parser (wynik, koszt, model, limit, markery), parsowanie na żywo | #6–#9, #15 | Output parsowany raz; nie gubimy danych przez obcinanie `stdout` |
| `lib/scheduler.js` (721) | `lib/run-holds.js` (wybudzenie, limit, aktualizacja) + `lib/missed-runs.js` | #9–#11 | Jedna bramka zamiast trzech mechanizmów czekania |
| `public/app.js` (2098) | zależy od decyzji o panelu (patrz „Otwarte”) | — | Jeśli panel dostaje nowe funkcje, dzielimy przy pierwszej z nich |
| `install-vps.sh`, `inbox-db.js` | bez zmian | — | Duże, ale stabilne i niedotykane przez spec |

## Instalacja z pluginu: czy się da

Tak. `setup.mjs` zadaje dziś 6 pytań i każde ma wartość, którą plugin zna, sensowną wartość domyślną albo może przejść do ekranu Ustawienia po instalacji.

| Pytanie w `setup.mjs` | Dziś | Z pluginu |
|---|---|---|
| Folder workspace (okno wyboru) | kursant wskazuje vault | plugin zna ścieżkę vaulta, podaje sam |
| Port (tylko gdy 7777 zajęty) | pytanie o inny port | plugin wybiera wolny port sam; Puls zapisuje go w znanym pliku, Launcher go czyta |
| Tailscale IP serwera | puste = tylko lokalnie | domyślnie lokalnie; serwer dodaje się później w przełączniku serwerów |
| Kod zaproszenia do skrzynki | puste = pomiń | domyślnie pomiń; pole w Ustawieniach |
| Powiadomienia Discord/Telegram | token, chat ID | domyślnie powiadomienia systemowe/Obsidiana; Discord i Telegram w Ustawieniach |
| Autostart [T/n] | hook w Claude Code | zawsze tak, ale autostart systemowy |

Odwołujemy się do nazw funkcji w `setup.mjs` (`askInboxInvite`, `askNotificationSettings` itd.), nie do numerów linii, bo te zmienią się przy refaktorze.

Rutyny startowe (memory-update, reflect, skill-scout) już idą bez pytania.

Co trzeba dopisać w `claude-cron`:
1. Tryb bez pytań: flagi `--workspace <ścieżka> --port auto --yes` i pominięcie okna wyboru folderu. `setup.mjs` nie czyta dziś `process.argv`, więc parsowanie flag to nowy kod; okno wyboru folderu (`osascript` / `FolderBrowserDialog`) pokazuje się niezależnie od TTY.
2. Autostart systemowy zamiast hooka: wpięcie istniejącego `lib/platform.js` + poprawki z sekcji „Zagrożenia” (#1–#4).
3. Plugin przekazuje absolutną ścieżkę do binarki `claude` **na obu systemach** (na Windowsie problem PATH, na Macu aplikacja okienkowa ma ubogi `PATH`, który plist zamraża).
4. Zmienne środowiskowe podane wprost w definicji usługi. Plist zamraża je w chwili instalacji, więc zmiana ustawienia, które siedzi w env, wymaga przepisania definicji (pułapka z `docs/solutions/deployment-issues/2026-07-07-stale-env-vps-url-hook-respawn-serwera.md`).

## Inspiracje

### Źródła

Ścieżki plików w tej sekcji odnoszą się do podanych commitów; na głównych gałęziach mogły się od tego czasu zmienić.

| Projekt | Link | Przeglądana wersja | Licencja | Po co |
|---|---|---|---|---|
| OpenBot | https://github.com/openbot-hub/openbot | [`0521634`](https://github.com/openbot-hub/openbot/tree/0521634) z 02.11.2026 (spec zaczęty na v0.58.0; repo wcześniej pod adresem `nightly-labs/openbot`) | PolyForm Noncommercial 1.0.0 | ekrany, formularz rutyny, limity konta, restart w przerwie |
| Rerun | https://github.com/rerun-build/rerun | [`a6d63a4`](https://github.com/rerun-build/rerun/tree/a6d63a4) z 02.11.2026 | AGPL-3.0 | powiadomienia o awariach, rollback, kody błędów, diagnostyka |
| Chromium | [power_save_blocker_win.cc](https://github.com/chromium/chromium/blob/main/services/device/wake_lock/power_save_blocker/power_save_blocker_win.cc) | `main` z 02.11.2026 | BSD-3-Clause | blokada usypiania na Windowsie (Power Request API) |

### OpenBot

- Keep-awake: `src/main/keep-awake.ts` (ustawienie, tylko na zasilaczu, opcja „także na baterii”).
- Brak demona w tle: rutyny chodzą tylko przy otwartej aplikacji; Puls idzie dalej z autostartem systemowym.
- Polityka przegapionych przebiegów (`missedPolicy`) i zbiorczy wpis: `src/backend/routine-store.ts`.
- Restart w przerwie z wstrzymaniem rutyn: `src/main/idle-restart.ts`.
- Limit konta i okna limitów: `src/backend/claude-client.ts` (`rate_limit_event`, `unifiedWindows`).
- Ciche przebiegi i zgłoszenie porażki: `src/backend/agent/routine-quiet-runs.ts` (`[[no-update]]`, `routine_report_failure`).
- Negocjacja możliwości serwera: `src/renderer/src/features/servers/server-capabilities.ts`.
- Kanał aktualizacji „Stabilny” w Ustawieniach.

### Rerun

| Pomysł | Gdzie w Rerun | Dla Pulsa |
|---|---|---|
| Znacznik „odpalone” przed startem | `apps/engine/src/runtime/scheduler.ts` | #10 |
| Zwijanie powtórek tylko dla crona, webhook zawsze nowy | `apps/engine/src/runtime/scheduler.ts`, `trigger-runner.ts` | scheduler |
| Jedno miejsce kończące przebieg, osierocone z powodem „restart” | `apps/engine/src/runtime/loop.ts`, `reconcile.ts` | #11 |
| Stałe kody błędów z tekstu CLI | `apps/engine/src/runtime/provider-errors.ts` | #9 (zapas) |
| Incydenty w powiadomieniach (pierwsza porażka, wyciszenie, „działa znowu”) | `apps/ui/lib/notifications/incidents.ts` | powiadomienia |
| Tytuł i „nic do zgłoszenia” po fakcie (wywołanie Haiku) | `apps/ui/lib/ai/generate-run-title.ts` | #8 (jedna z opcji) |
| Zatwierdzanie bez wiszącego procesu (koniec tury + `--resume`) | `apps/engine/src/tools/builtin/hitl.ts` | na później |
| Środowisko CLI jako czysty transport (wyłączony wewnętrzny cron, zadania w tle) | `apps/engine/src/agents/providers.ts` | powtarzalność; **bez** wyłączania `CLAUDE.md` i skilli |
| Sekrety niewidoczne dla modelu (`${KEY}`) | `apps/engine/src/tools/mcp-resolve.ts` | na później |
| Aktualizacja z rollbackiem, odrzucana przy trwających przebiegach | `apps/engine/src/cli/commands/release.ts`, `http/routes/update.ts` | #4, #11 |
| `/health` z `capabilities`, commitem, stanem aktualizacji | `apps/engine/src/http/routes/health.ts` | #5 |
| Diagnostyka `{name, ok, detail}` tylko do odczytu | `apps/engine/src/datadir/checks.ts` | #13 |

## Zagrożenia

🔴 = potwierdzone w kodzie Pulsa. Największe ryzyka (#1, #2, #6) psują Pulsa po cichu i wchodzą do kroku 1.

| # | Zagrożenie | Co się zepsuje | Zabezpieczenie |
|---|---|---|---|
| 1 | 🔴 Plist zamraża `PATH` instalującego procesu (`lib/platform.js`, `PLIST_ENV_KEYS`), a binarka to gołe `claude` (`lib/config.js`) | Po instalacji z Launchera Puls nie znajduje `claude`, każda rutyna pada | Absolutna ścieżka do `claude` w definicji usługi na obu systemach |
| 2 | Zadanie z `schtasks /Create` ma domyślnie „tylko na zasilaczu” i limit 72 h | Na baterii Puls nie wstaje, ginie po odłączeniu zasilacza i po 3 dniach | Definicja zadania z XML z wyłączonymi tymi ustawieniami |
| 3 | 🔴 `installWin` używa `/RL HIGHEST` i systemowego `node` | Bez admina zadanie się nie utworzy; widać okno konsoli, jego zamknięcie zabija Pulsa | Uprawnienia standardowe, portable Node, start bez okna |
| 4 | `KeepAlive` + błąd przy starcie | Restart co 10 s w nieskończoność, log bez limitu | Limit restartów, rotacja logu, błąd widoczny w Launcherze |
| 5 | `--port auto` | Launcher łączy się z nieaktualnym portem | Port w znanym pliku (jak wskaźnik `~/.claude-cron-home`) |
| 6 | 🔴 Cron na serwerze: `git pull && … && systemctl restart` o 02:00 (`scripts/install-vps.sh`, `build_cron_cmd`) | Zabija trwające rutyny, omija #11, idzie za bieżącą gałęzią zamiast `stable` | Cron woła updater Pulsa (ta sama ścieżka co przycisk) |
| 7 | Przejście klonów na `stable` | Kursant z lokalną zmianą zostaje na `main` bez sygnału | Updater zgłasza w `/api/status`, że nie przełączył kanału |
| 8 | Długa rutyna przy aktualizacji w przerwie | Aktualizacja czeka godzinami, wstrzymane przebiegi się piętrzą | Górny limit czekania, potem rezygnacja i ponowna próba |
| 9 | Brak rollbacku | Zła wersja na `stable` = pętla restartów u wszystkich naraz | Zapamiętanie poprzedniego SHA, powrót po N nieudanych startach |
| 10 | `rate_limit_event`, koszt i model to nieudokumentowane pola CLI | Nowa wersja Claude Code po cichu psuje Użycie, limit i pule | Parser odporny na braki, testy na nagranych przykładach, zapas z tekstu, „brak danych” zamiast błędu |
| 11 | 🔴 Output obcinany do końcówki (`truncate` w `lib/executor.js`) | Przy długich przebiegach ginie początkowa wiadomość z modelem | Parsowanie na żywo w trakcie przebiegu |
| 12 | Koszt przy subskrypcji to równowartość API, nie rachunek | Ekran Użycie straszy kosztami, których kursant nie płaci | Podpis „równowartość API” + tokeny |
| 13 | 🔴 Retry przy limicie (`max_retries`) | Każde ponowienie od razu pada na tym samym limicie | Limit = wstrzymanie do resetu, nigdy retry |
| 14 | `requestUrl` w Obsidianie może wysyłać `Origin` | Wszystkie zapisy z Launchera dostają 403 | Krótki test na początku kroku 2 |
| 15 | API bez uwierzytelnienia, chroni je tylko sieć | Każdy w tailnecie kursanta może założyć rutynę, czyli uruchomić dowolny kod | Token API jako osobny krok w planie |
| 16 | Ciche rutyny czytające cudze treści (maile) | Wstrzyknięta treść wycisza ważny przebieg | Ciche przebiegi zawsze w Historii; dla takich rutyn cichość domyślnie wyłączona |
| 17 | Przenosiny `server.js` → `routes/` | Zmieniona kolejność guardów otwiera dziurę bez żadnego czerwonego testu | Test kontraktu kolejności napisany przed refaktorem |

## Środowisko budowy i testów

Cel: obecny Puls Kacpra (Mac i serwer) działa bez zmian przez cały czas budowy.

### Ochrona produkcji

- **Produkcyjny Puls na Macu działa z głównego katalogu tego repo** (agent launchd `com.claude-cron.daemon`, port 7777, baza w `data/`). Przełączenie gałęzi albo `git pull` w tym katalogu podmienia kod, który załaduje się przy najbliższym restarcie. W trakcie budowy nie robimy tam ani jednego, ani drugiego.
- **Kod powstaje w osobnym worktree** (np. `../claude-cron-dev`), na gałęziach `feature/*`. Ma własne `data/`, bo katalog jest w `.gitignore`.
- **Serwer przechodzi na `stable` przed pierwszym merge'em kodu do `main`.** Instalator zakłada na nim cron o 02:00, który robi `git pull` bieżącej gałęzi i restart.
- **Na koncie Kacpra nie uruchamiamy `setup.mjs`, `install.sh` ani `installMac()`.** Setup nadpisuje profil powłoki, `~/.claude-cron-home` i pliki w `.claude` vaulta, a `installMac()` usuwa agenta `com.claude-cron.daemon`, czyli produkcję.
- Bezpiecznik do kroku 1: setup odmawia działania, gdy na tym samym koncie działa już Puls z innego katalogu (`repo_dir` w `/api/status`).

### Instancja testowa

Uruchamiana ręcznie z worktree, skryptem z jawnie ustawionymi zmiennymi. Bez tego odziedziczyłaby z profilu powłoki prawdziwy vault i adres produkcyjnego serwera.

| Zmienna | Wartość w testach |
|---|---|
| `CLAUDE_CRON_PORT` | 7787 |
| `CLAUDE_CRON_WORKSPACE` | osobny testowy vault |
| `CLAUDE_CRON_DB_PATH`, `CLAUDE_CRON_INBOX_DB_PATH`, `CLAUDE_CRON_INBOX_BLOBS_DIR` | pliki w `data/` worktree |
| `CLAUDE_CRON_CLAUDE_BIN` | atrapa CLI; prawdziwy `claude` tylko świadomie, bo zużywa limit konta |
| `CLAUDE_CRON_VPS_URL`, `WEBHOOK_BASE_URL`, `INBOX_HUB_URL`, `INBOX_TOKEN` | puste |
| `DISCORD_WEBHOOK_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | puste |

### Poziomy testów

| Poziom | Gdzie | Co sprawdza |
|---|---|---|
| 1. Testy automatyczne | worktree, `npm test` | logika, migracje bazy, kolejność guardów, parser na nagranych outputach CLI |
| 2. Instancja testowa | worktree, port 7787 | API i rutyny na żywo |
| 3. Launcher | osobny testowy vault w Obsidianie, wskazujący port 7787 | ekrany, przełącznik serwerów, `requestUrl` (zagrożenie #14) |
| 4. Instalacja na Macu | maszyna wirtualna z macOS; prostsza opcja to osobne konto na tym samym Macu | instalacja z Launchera, launchd, `PATH` (zagrożenie #1), migracja z hooka |
| 5. Windows | maszyna wirtualna i prawdziwy laptop | Harmonogram zadań (#2, #3), antywirus; usypianie i bateria tylko na laptopie (`powercfg /requests`) |
| 6. Serwer | osobny testowy VPS albo wirtualny Ubuntu | instalacja, cron przez updater (#6), rollback, kanał `stable` |
| 7. Wydanie | komputery Kacpra | smoke przed przesunięciem `stable` dla kursantów |

Osobne konto na tym samym Macu ma własny profil i agentów launchd, ale **porty są wspólne dla całego komputera**. Port 7777 będzie zajęty przez produkcję, więc testowa instalacja musi dostać inny.

## Jak OpenBot robi serwery (dla porównania)

- Własny serwer: jedna komenda instalacji na Ubuntu, logowanie kodem z maila, serwer sam pojawia się na liście w aplikacji (`docs/self-hosted-server.md`).
- Serwer kupiony u nich: każdy serwer to piaskownica w usłudze boat (boat.dev), z własnym planem w Stripe (Starter / Standard / Pro = rozmiar maszyny). Konta i zarządzanie serwerami chodzą na Cloudflare Workers + D1. Serwer usypia po 15 minutach bez użycia i budzi się przy otwarciu aplikacji, przed zaplanowaną rutyną albo przy wiadomości z Telegrama/Discorda/Slacka (`docs/hosted-servers.md`).
- U nas na razie Tailscale. Logowanie kodem z maila wymagałoby własnej usługi pośredniczącej, osobny projekt.

## Kolejność

Krok 0 chroni obecną instalację. Każdy następny zaczyna się od fazy refaktoru obszaru, którego dotyka.

0. Przygotowanie: gałąź `stable` na obecnej wersji, serwer Kacpra przełączony na `stable`, worktree i instancja testowa (sekcja „Środowisko budowy i testów”).
1. `claude-cron`: refaktor `setup.mjs` → tryb instalacji bez pytań + autostart systemowy z migracją z hooka, keep-awake jako ustawienie, kanał `stable`, cron serwera przez updater, usunięcie `ACAO: *`. Zagrożenia #1–#9.
2. Launcher: test `requestUrl` (zagrożenie #14), ikona Pulsa, karta z paskiem ikon, przełącznik Lokalny/Serwer, przycisk „Zainstaluj Pulsa” (przypięte SHA). Po stronie Pulsa: refaktor `server.js` → `routes/`, `capabilities` w `/api/status`.
3. Launcher: ekran Rutyny (z wyborem skilla i „Uruchom test”).
4. Launcher: Harmonogram, Użycie, Historia, Ustawienia (pełna parzystość z dashboardem).
5. `claude-cron`: refaktor `stream-json.js` i `run-holds.js` → ciche rutyny, limit, pominięte przebiegi, notatka z wyniku, aktualizacja w przerwie, koszty i pule limitów.
6. Na koniec: Przepływy pracy (pomysł: przepływ rysowany w Obsidian Canvas, Puls czyta plik `.canvas`).

## Otwarte

- **Panel w przeglądarce**: zachowuje wszystkie obecne funkcje. Do decyzji: czy nowe funkcje trafiają też do niego (wtedy podwójny koszt frontu i refaktor `public/app.js`), czy tylko do Launchera.
- **Notatka z wyniku (#8)**: wywołanie Haiku po przebiegu (jak w Rerun; koszt i zużycie tej samej puli limitu) czy wyciąganie zdania z odpowiedzi agenta bez dodatkowego wywołania.
- **Token API** (zagrożenie #15): kiedy i w jakiej formie.
- **Na później**: zatwierdzanie akcji przez człowieka (wzór Rerun, `--resume`), sekrety per rutyna, incydenty w powiadomieniach.
- Ekran pierwszego uruchomienia Launchera („Sprawdzam Twój komputer”: Claude Code, logowanie, plugin asystenta, Puls, przycisk „Napraw”) i „Kopiuj diagnostykę”: do wpięcia w plan.
