# Puls w Obsidianie (Launcher + claude-cron)

Spec dla `claude-cron` i `obsidian-claude-launcher`. Plan zaakceptowany przez Kacpra 02.11.2026, powstał z analizy OpenBota (github.com/openbot-hub/openbot, v0.58.0). Uzupełniony 03.11.2026 o ustalenia z roastu, pomysły z Rerun (github.com/rerun-build/rerun) i listę zagrożeń. **Przegląd 20.12.2026**: oba repozytoria przejrzane ponownie (OpenBot v0.92.0, Rerun v0.43.0) razem z changelogiem i dokumentacją Claude Code; zmiany planu opisuje sekcja „Przegląd 20.12”, a poprawione miejsca w tekście mają dopisek *(20.12)*. Kodu jeszcze nie ruszamy.

## Stan prac i następny krok (20.12.2026)

> Zacznij od tej sekcji po powrocie do zadania. Szczegóły uzasadnień są niżej w dokumencie.

**Gdzie jesteśmy (20.12 wieczór):** kroki 1–5 zrobione na gałęziach `v2` obu repo, CI zielone na 3 systemach. Nic nie jest wydane: `main`/`stable` Pulsa i `main` Launchera bez zmian, produkcja na Macu i serwer nietknięte.

| Krok | Puls (`v2`) | Launcher (`v2`) |
|---|---|---|
| 1. Instalacja i autostart | #19–#26: CI, refaktor `setup.mjs`, `--yes`, launchd/schtasks, keep-awake, kanał `stable`, cron serwera przez updater, bez `ACAO: *`, #17, rollback | — |
| 2. API dla Launchera | #27–#31: `routes/`, kontrakt guardów, `capabilities`, `data/instance.json`, token API (tylko ruch z sieci) | #1: karta Pulsa, klient, „Zainstaluj Pulsa” |
| 3. Rutyny | #33 | #2: lista + szczegóły, kompakt/szeroki |
| 4. Harmonogram, Użycie, Historia, Ustawienia | #34 model + powiadomienia, #35 tokeny, `/api/usage`, `/api/schedule` | #3: cztery ekrany |
| 5. Scheduler i limity | #36 ciche rutyny, #37 limit konta (wstrzymanie, `--resume`, wait/skip), #38 skrypt sprawdzający (#16), #39 pominięte jako jeden wpis (#10), #40 aktualizacja w przerwie (#11), #41 odporność timera (#18, #19) | #4 powiadomienia i Limity konta, #5 skrypt sprawdzający i okno pominięć, #6 aktualizacja w przerwie |

**Audyt całości (21.12):** poprawki kolejki, restartu, limitów, bezpieczeństwa API, aktualizacji (brak cofania bety do `stable`), szybkości kalendarza i widoków Launchera. Keep-awake zgodnie z ustaleniem 1: domyślnie tylko na zasilaczu, na Windowsie Power Request API.

Testy przy każdym PR: jednostkowe, `[Własność]` (fast-check), e2e HTTP na żywym procesie z atrapą CLI, różnicowe tras (`scripts/dev/porownaj-trasy.mjs`) przy zmianach routera i schematu.

**Poza zakresem tej rundy (świadomie):** status „Wymaga uwagi” (Puls nie ma dziś zdarzenia, które by go ustawiało — przebiegi idą z `--dangerously-skip-permissions`), diagnostyka #13, czekanie na sieć po wybudzeniu #20 ponad obecną karencję 45 s (R11), #21 wznowienie tylko na tym samym koncie (dziś: nieudane wznowienie = przebieg od nowa).

**Decyzje Kacpra z 20.12**
- Rutyna przerwana limitem konta jest po resecie **wznawiana** (`claude -p --resume <session_id>`), nie zaczynana od nowa (#9).
- **Przepływy pracy w Obsidian Canvas wypadają** z planu (dawny krok 6).
- Cała 2.0 powstaje na gałęzi **`v2`** (PR-y z `feature/*`); na `main` trafia dopiero przy wydaniu, po wszystkich poziomach testów. Na `main` zostają tylko poprawki 1.x i dokumentacja.
- Przełączenie serwera na `stable` robi Kacper (to zmiana na produkcji).
- Katalog produkcyjny na Macu (`~/Documents/Kodowanie/claude-cron`) **celowo zostaje za GitHubem**: ma niezacommitowaną zmianę w tym pliku, przez którą `git pull` i przycisk aktualizacji w panelu odmawiają. Nic się przez to nie psuje (na `main` są tylko zmiany w dokumentacji). Wyrównanie, gdy będzie potrzebne: `git checkout -- docs/brainstorms/2026-11-02-puls-w-obsidianie-requirements.md && git pull --ff-only` w tym katalogu.

**Krok 0: stan**

| Element | Stan |
|---|---|
| Gałąź `stable` na GitHubie | ✅ = `main` (`64aad1d`), kod identyczny z produkcją |
| Gałąź `v2` na GitHubie | ✅ instancja testowa, atrapa CLI, kopia bazy, instrukcja [`docs/operator/srodowisko-v2.md`](../operator/srodowisko-v2.md) |
| Worktree `~/Documents/Kodowanie/claude-cron-dev` (gałąź `v2`) | ✅ założony, `npm ci` zrobione, instancja testowa sprawdzona na 7787 (produkcja na 7777 bez restartu) |
| Testowy vault `~/puls-test-vault` | ✅ tworzony przez `scripts/dev/test-instance.sh` |
| Serwer przełączony na `stable` | ✅ 20.12 (na prośbę Kacpra): `## stable...origin/stable`, rewizja `64aad1d`, bez restartu. Nocny `git pull` idzie teraz za `stable`. Wpis crona u roota niesprawdzony (wymaga hasła) |

**Następny krok** (wszystko poniżej czeka na zgodę Kacpra)
1. Przegląd całości na instancji testowej (`scripts/dev/test-instance.sh`, port 7787) i w Obsidianie z Launcherem z gałęzi `v2`.
2. Wydanie na kanał `beta` dla Filipa (po skończeniu kroków 1–5, decyzja z 20.12). Przy wydaniu Launchera `v2` → `main` cofnąć revert `58767dc`.
3. Ostateczny test: przełączenie produkcji Kacpra na 2.0 według „Przełączenie produkcji na 2.0” w `docs/operator/srodowisko-v2.md` (kopia `data/`, zapisany SHA, powrót).

**Decyzje Kacpra z 20.12 (po południu)**

Propozycje z oceny planu i otwarte pytania, rozstrzygnięte:
1. **Wydajemy po kawałku**: krok 1 (autostart, keep-awake, `stable`) wychodzi osobno, przed Launcherem.
2. **Panel w przeglądarce zamrożony** na obecnych funkcjach; nowe funkcje tylko w Launcherze. Nic w panelu nie może się zepsuć do wydania stabilnej 2.0 (zamyka pytanie z „Otwarte”).
3. **Token API w kroku 2**, zanim Launcher zacznie instalować Pulsa kursantom (zagrożenie #15).
4. **GitHub Actions**: `npm test` na macOS, Windowsie i Linuksie przy każdym PR, wchodzi na początku kroku 1.
5. **Kanał `beta`** przed `stable`, przy wydaniu kroku 1 (pierwszy tester: Filip).
6. **Przegapione przebiegi**: rutyny częstsze niż co godzinę domyślnie „Pomiń”, rzadsze domyślnie „Uruchom po starcie”; do zmiany per rutyna.
7. **Aktualizacje instalują się same** w przerwie (#11), z przyciskiem „Zrestartuj teraz”.
8. **Notatka z wyniku (#8)**: wyciągana z odpowiedzi agenta, bez dodatkowego wywołania Haiku (zamyka pytanie z „Otwarte”).
9. **Test instalacji na Macu**: na VM z macOS brakuje miejsca na dysku Kacpra. Propozycja: instalator na macOS i Windowsie testujemy w GitHub Actions (czysta maszyna przy każdym przebiegu); ostateczny test to przełączenie produkcji Kacpra na 2.0 według „Przełączenie produkcji na 2.0” w `docs/operator/srodowisko-v2.md` (kopia `data/`, zapisany SHA, powrót).

**Makiety Launchera**: Figma, plik „Puls — Launcher (makiety)”, strona „v3 — z audytu (odważna)” (https://www.figma.com/design/Apnu0rB2hFuIyRElufEiS8), zatwierdzone 20.12. Projektowane pod wąską kartę Obsidiana (~680 px), ikony Hugeicons (MIT), Użycie w tokenach (bez dolarów), Harmonogram z liczbą przebiegów w komórce. Odrzucone: „Tętno dnia”, linia ostatnich przebiegów, „partytura dnia”, „taśma pulsu”. Przed krokiem 2 do dorobienia: rozwinięty przełącznik serwerów, brak połączenia z Pulsem, pusty stan, rozwinięty przebieg w Historii, rutyna z webhookiem i skryptem.

> **Zasada nadrzędna: żadna obecna funkcja Pulsa nie wypada.** Launcher dostaje wszystko, co ma dziś dashboard, plus nowe funkcje z tego dokumentu. Licencje: OpenBot to PolyForm Noncommercial, Rerun to AGPL-3.0, więc z obu bierzemy **pomysły, nie kod**.

## Ustalenia (01.11)

1. Panel Pulsa = **własny ekran pluginu** w Obsidianie (nie osadzona strona `localhost`). Plugin rozmawia z Pulsem przez jego API (`/api/jobs`, `/api/runs/*`, `/api/settings/*`, `/api/status`).
2. Kod ekranów żyje w **Launcherze** (jedna instalacja przez BRAT).
3. Jedna ikona Pulsa w lewym pasku Obsidiana otwiera kartę. W karcie wąski pasek ikon **bez podpisów** (podpowiedź po najechaniu), jak w OpenBocie. Ikony Lucide, te same co w Obsidianie.
4. **Puls chodzi także przy zamkniętym Obsidianie** → autostart systemowy (launchd na Macu, Harmonogram zadań na Windowsie) zamiast obecnego hooka `UserPromptSubmit`. To realizacja odłożonego „Unit 10” z zadania `rownolegle-joby` (moduł `lib/platform.js` już istnieje, nie jest wpięty w ścieżkę usera).
5. Nazewnictwo w interfejsie: **„rutyna”** zamiast „job/zadanie”, **„serwer”** zamiast „VPS”.
6. Przełącznik serwerów w lewym górnym rogu karty: „Lokalny” / „Serwer”. Połączenie na razie przez Tailscale.
7. Nie przenosimy z OpenBota: Zadania (jednorazowe zlecenia w tle, Kacper ma to w sesjach w tle Claude Code), Marketplace. To funkcje OpenBota, Puls ich nie miał. *(20.12)* Przepływy pracy (wcześniej „na sam koniec”, w Obsidian Canvas) wypadają z planu, decyzja Kacpra.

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
9. **Negocjacja możliwości.** `/api/status` zwraca `capabilities[]` (wzór: `/health` w Rerun), a Launcher ukrywa to, czego dana instancja nie umie, zamiast się wywracać. Instancja bez tego pola = zestaw bazowy. *(20.12)* Przy ponownym sprawdzaniu Launcher trzyma ostatnią znaną listę do czasu nowej odpowiedzi, nie czyści jej wcześniej (OpenBot miał przez to fałszywe „nieobsługiwane” przy wolnym serwerze).

## Ekrany

- **Rutyny**: lista + formularz wzorowany na OpenBocie: przełącznik Aktywna, Nazwa, „Kiedy uruchamiać” z zakładkami Harmonogram / Webhook, wybór klikami (Codziennie / w dni robocze / co tydzień + godzina) z opisem zdaniem („W dni robocze o 8:30”), cron jako opcja zaawansowana, **wybór skilla** (jak dziś) i Instrukcja, podpowiedź o cichej rutynie, „Gdy konto osiągnie limit” (zaczekaj do resetu / pomiń), „Gdy komputer był wyłączony w zaplanowanym czasie” (uruchom po starcie / pomiń; z dopiskiem, że uśpienie tej opcji nie dotyczy), przycisk **„Uruchom test”** (ręczny test nigdy nie jest cichy).
- **Harmonogram**: kalendarz miesiąca z rutynami; przy każdym przebiegu jednolinijkowa notatka z wyniku („skrzynka pusta”). Pusty stan z przyciskiem „Utwórz rutynę”.
- **Użycie**: koszt dzienny, sumy, podział na rutynę / model / dzień. Koszt przy subskrypcji podpisany jako „równowartość API”, obok tokeny. Do tego **pule limitów konta**: okno 5 h, tygodniowe i tygodniowe per model, z czasem resetu i godziną odczytu.
- **Historia**: statusy jak w OpenBocie: Czeka, Pracuje, Wymaga uwagi, Udany, Nieudany, Przerwany, Anulowany oraz zbiorcze „Pominięto N przebiegów (od–do)” z powodem, „Uruchomiono z opóźnieniem”. *(20.12)* Powód piszemy tylko, gdy Puls go zna (poprzedni przebieg jeszcze trwał, limit konta, aktualizacja). Gdy nie zna, wpis mówi „nie uruchomiono o zaplanowanej porze”, a nie „komputer był wyłączony” (OpenBot wycofał ten tekst, bo timer staje też przy włączonym komputerze). Przycisk **„Przerwij”** przy trwającym przebiegu.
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
| 16 | Skrypt sprawdzający przed przebiegiem *(20.12)* | nowa kolumna `check_script` w `jobs`, scheduler | Rutyna „nic nowego” nie zużywa limitu konta |
| 17 | Dokończenie przebiegu przerwanego restartem *(20.12)* | `reapOrphanedRuns`, scheduler | Rutyna przerwana aktualizacją albo awarią nie przepada do następnego dnia |

### Szczegóły wybranych funkcji

- **#7 Ciche rutyny** (wzór: `routine-quiet-runs.ts` w OpenBocie): marker liczy się tylko jako **cała** odpowiedź po `trim()`; marker wpisuje użytkownik w instrukcję, Puls nic nie dokleja do promptu; ręczny „Uruchom test” nigdy nie jest cichy; ciche przebiegi zawsze widoczne w Historii (zwinięte). *(20.12)* Modele piszą czasem podróbki markera (`[NO_UPDATE]`, `(no update)`, `[[]]`). OpenBot zwija je tylko, gdy cała odpowiedź ma kształt markera (nawiasy, najwyżej 24 znaki); zwykłe krótkie zdanie, np. „Brak odpowiedzi.”, zostaje raportem. Rutyny skryptowe (`job_type: 'script'`) powiadamiają domyślnie tylko o porażce (tak robi Rerun).
- **#9 Limit konta** (wzór: `claude-client.ts` w OpenBocie, `provider-errors.ts` w Rerun): w `stream-json` przychodzi `rate_limit_event` z `rate_limit_info.status === "rejected"` i `resetsAt` (sekundy epoch) oraz wiadomość `assistant` z `error: "rate_limit"`. Odróżniamy limit planu (resetuje się → czekamy) od wyczerpanego salda (nie resetuje się → błąd). Zapas: rozpoznanie z tekstu („You've hit your session limit · resets 3pm”) i stały kod błędu w `runs`. *(20.12)* Uzupełnienia:
  - **Jedna bramka dla każdego wejścia.** Rerun miał błąd: harmonogram czekał na limit, a webhook startował na wyczerpanym planie. U nas cron, webhook i zaległe po wybudzeniu przechodzą przez tę samą bramkę w `lib/run-holds.js`; tylko ręczny „Uruchom test” może ją ominąć, z ostrzeżeniem.
  - **Zwolnienie tylko na dowód.** Wstrzymanie kończy się po `resetsAt` albo po przebiegu, który **zaczął się po** wstrzymaniu i przeszedł. Przebieg rozpoczęty przed limitem, który akurat się skończył, niczego nie dowodzi (OpenBot wracał przez to za wcześnie i od razu dostawał odmowę).
  - **Okno tygodniowe** to `seven_day` (w Claude Code „Current week (all models)”), a limity per model przychodzą w `model_scoped`. Nie używamy `seven_day_opus`: OpenBot pokazywał przez to Opusa z 0% przy działających zapytaniach.
  - **Sygnały częściowo udokumentowane.** Dokumentacja Claude Code opisuje teraz kategorie `error` (`rate_limit`, `billing_error`, `authentication_failed`…), teksty komunikatów limitu i zdarzenie `system/api_retry`. Przy `CLAUDE_CODE_RETRY_WATCHDOG=1` CLI samo czeka na reset i wysyła w `api_retry` pole `usage_limit.resets_at` (od v2.1.348). Watchdoga **nie włączamy** w rutynach: trzymałby proces i miejsce w `max_concurrent` godzinami. Wstrzymanie zostaje po stronie Pulsa.
  - **Wznowienie zamiast powtórki** (Rerun, `limit_resumes`): przebieg przerwany limitem w połowie można po resecie kontynuować przez `claude -p --resume <session_id>`, zamiast zaczynać od zera. **Decyzja (20.12): wznawiamy.** Puls zapisuje `session_id` w `runs`; po resecie limitu przebieg kontynuuje tę samą rozmowę. Od nowa tylko wtedy, gdy wznowienie się nie uda (inne konto, zagrożenie #21, albo brak sesji).
- **#10 Pominięte przebiegi**: jeden zbiorczy wpis (od, do, liczba), jak w OpenBocie. *(20.12)* Wpis dostaje też pominięcie z powodu wciąż trwającego poprzedniego przebiegu i z powodu limitu, a skleja się tylko z bezpośrednio poprzednim pominięciem z tego samego powodu (OpenBot `769e1bccd`). Znacznik „odpalone” zapisywany **przed** startem przebiegu (wzór: Rerun `runtime/scheduler.ts`), żeby rutyna padająca przy przygotowaniu nie odpalała się co tick.
- **#11 Aktualizacja w przerwie** (wzór: `idle-restart.ts` w OpenBocie) *(20.12, zmienione)*: poprzednia wersja planu wstrzymywała nowe przebiegi już na czas czekania na przerwę. OpenBot zrobił dokładnie to i wycofał (`bc2c408d8`): przy ciągłej pracy żadna rutyna nie ruszyła aż do ręcznego anulowania. Nowa wersja:
  - Czekanie na przerwę **nie wstrzymuje** rutyn. Przerwa = `/api/status` nie pokazuje żadnego trwającego przebiegu (wzór: Rerun `f7c1d639`, 10 minut czekania).
  - Wstrzymanie zaczyna się dopiero przy faktycznym restarcie i jest zapisane w `state`. Rutyna, która wypadła w tym oknie, odpala się raz po starcie, o ile restart trwał najwyżej 30 minut; dłuższa przerwa idzie zwykłą polityką przegapionych przebiegów.
  - Przy oknie „czekam na przerwę” przycisk **„Zrestartuj teraz”** z ostrzeżeniem, że trwające przebiegi zostaną przerwane (OpenBot `44bd8cff3`). Bez niego aktualizacja mogła czekać bez końca.
  - Po górnym limicie czekania: rezygnacja i ponowna próba przy następnym sprawdzeniu, nie wymuszony restart.
- **#16 Skrypt sprawdzający przed przebiegiem** *(20.12, nowe)*, wzór: OpenBot `66ec3741f` (routine check scripts) i Rerun (rutyna-komenda bez modelu). Rutyna Claude może mieć krótki skrypt, który Puls odpala przed zaplanowanym przebiegiem. Gdy ostatnia linia wyjścia to `{"wakeAgent": false}`, przebieg kończy się bez wywołania modelu, jako cichy wpis w Historii. Każdy inny wynik, błąd, przekroczony czas albo brak skryptu = przebieg normalny. Ręczny test i webhooki skryptu nie używają. Dla rutyn typu „sprawdź skrzynkę co 15 minut” oszczędza to limit konta, który dziś idzie na odpowiedź „nic nowego”. Skrypt uruchamiamy tą samą ścieżką co `job_type: 'script'`.
- **#17 Dokończenie przebiegu przerwanego restartem** *(20.12, nowe)*, wzór: OpenBot `940088152`. Dziś `reapOrphanedRuns()` oznacza taki przebieg jako `killed` i na tym koniec. Dla rutyn z „Uruchom po starcie” Puls raz ponawia przebieg po restarcie, z dopiskiem w prompcie „sprawdź, co już zrobiłeś, zanim zrobisz to ponownie”. Drugi restart tego samego przebiegu nie daje trzeciej próby. Nie dotyczy testów, webhooków, rutyn skryptowych i rutyn edytowanych w trakcie przebiegu.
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
| OpenBot | https://github.com/openbot-hub/openbot | spec zaczęty na `v0.58.0` (01.11.2026; repo wcześniej pod adresem `nightly-labs/openbot`). *(20.12)* Commita `0521634` nie ma już w historii repo, link nie działa; punktem odniesienia jest tag. Przegląd: [`036fa61`](https://github.com/openbot-hub/openbot/tree/036fa61f8) z 20.12.2026 (v0.92.0 + 134) | PolyForm Noncommercial 1.0.0 | ekrany, formularz rutyny, limity konta, restart w przerwie |
| Rerun | https://github.com/rerun-build/rerun | [`a6d63a4`](https://github.com/rerun-build/rerun/tree/a6d63a4) z 02.11.2026; przegląd [`74363f1`](https://github.com/rerun-build/rerun/tree/74363f16) z 19.12.2026 (v0.43.0 + 19) | AGPL-3.0 | powiadomienia o awariach, rollback, kody błędów, diagnostyka |
| Claude Code | [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md), dokumentacja [headless](https://code.claude.com/docs/en/headless), [errors](https://code.claude.com/docs/en/errors), [env-vars](https://code.claude.com/docs/en/env-vars) | v2.1.353 z 20.12.2026 | — | pola `stream-json`, limity, `--resume` |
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
| Incydenty w powiadomieniach (pierwsza porażka, wyciszenie, „działa znowu”) | `apps/ui/lib/notifications/incidents.ts` | powiadomienia. *(20.12)* Rerun zawęził to dalej: o awarii danego agenta mail idzie tylko za pierwszym razem i najwyżej raz w tygodniu; osobno alert przy serii porażek jednej rutyny |
| *(20.12)* Pauza przy limicie i wznowienie rozmowy po resecie | `limit_resumes` w bazie silnika, commit `14e9e1b3` | #9 (opcja) |
| *(20.12)* Rutyna-komenda bez modelu, powiadomienie tylko o porażce | commit `cb34205c` | #7, #16 |
| *(20.12)* Aktualizacja czeka, aż `/health` nie pokaże żadnego przebiegu (max 10 min, `--force`) | commit `f7c1d639` | #11 |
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
| 4 | `KeepAlive` + błąd przy starcie | Restart co 10 s w nieskończoność, log bez limitu | Limit restartów, rotacja logu, błąd widoczny w Launcherze. *(20.12)* Gdy nie ma do czego wrócić, nie zostawiamy Pulsa martwego: ponowna próba po 5 minutach (Rerun `31e101a5`) |
| 5 | `--port auto` | Launcher łączy się z nieaktualnym portem | Port w znanym pliku (jak wskaźnik `~/.claude-cron-home`) |
| 6 | 🔴 Cron na serwerze: `git pull && … && systemctl restart` o 02:00 (`scripts/install-vps.sh`, `build_cron_cmd`) | Zabija trwające rutyny, omija #11, idzie za bieżącą gałęzią zamiast `stable` | Cron woła updater Pulsa (ta sama ścieżka co przycisk) |
| 7 | Przejście klonów na `stable` | Kursant z lokalną zmianą zostaje na `main` bez sygnału | Updater zgłasza w `/api/status`, że nie przełączył kanału |
| 8 | Długa rutyna przy aktualizacji w przerwie | Aktualizacja czeka godzinami | Górny limit czekania, potem rezygnacja i ponowna próba; „Zrestartuj teraz” dla człowieka. *(20.12)* Rutyny w tym czasie działają normalnie (patrz #11) |
| 9 | Brak rollbacku | Zła wersja na `stable` = pętla restartów u wszystkich naraz | Zapamiętanie poprzedniego SHA, powrót po N nieudanych startach. *(20.12)* Lekcje z Rerun: na systemd ≥ 254 `OnFailure` odpala się po **każdej** awarii z restartem, więc jedna awaria cofała wersję; rollback dopiero po limicie startów (`RestartMode=direct`, 5 startów w 300 s). Poprzednie SHA zwalniamy dopiero, gdy nowa wersja przepracuje 5 minut |
| 10 | `rate_limit_event`, koszt i model to nieudokumentowane pola CLI | Nowa wersja Claude Code po cichu psuje Użycie, limit i pule | Parser odporny na braki, testy na nagranych przykładach, zapas z tekstu, „brak danych” zamiast błędu |
| 11 | 🔴 Output obcinany do końcówki (`truncate` w `lib/executor.js`) | Przy długich przebiegach ginie początkowa wiadomość z modelem | Parsowanie na żywo w trakcie przebiegu |
| 12 | Koszt przy subskrypcji to równowartość API, nie rachunek | Ekran Użycie straszy kosztami, których kursant nie płaci | Podpis „równowartość API” + tokeny |
| 13 | 🔴 Retry przy limicie (`max_retries`) | Każde ponowienie od razu pada na tym samym limicie | Limit = wstrzymanie do resetu, nigdy retry |
| 14 | `requestUrl` w Obsidianie może wysyłać `Origin` | Wszystkie zapisy z Launchera dostają 403 | Krótki test na początku kroku 2 |
| 15 | API bez uwierzytelnienia, chroni je tylko sieć | Każdy w tailnecie kursanta może założyć rutynę, czyli uruchomić dowolny kod | Token API jako osobny krok w planie |
| 16 | Ciche rutyny czytające cudze treści (maile) | Wstrzyknięta treść wycisza ważny przebieg | Ciche przebiegi zawsze w Historii; dla takich rutyn cichość domyślnie wyłączona |
| 17 | Przenosiny `server.js` → `routes/` | Zmieniona kolejność guardów otwiera dziurę bez żadnego czerwonego testu | Test kontraktu kolejności napisany przed refaktorem |
| 18 | *(20.12)* Timer schedulera ginie po wyjątku (błąd odczytu bazy, zła strefa czasowa albo cron jednej rutyny) | Wszystkie rutyny stają po cichu do restartu | Każde tyknięcie w try/catch, zawsze ustawiamy następne; zła rutyna jest pomijana z wpisem, reszta chodzi (OpenBot `03f5efe89`, Rerun `7c75e331`) |
| 19 | *(20.12)* Skok zegara przy starcie (zegar cofnięty, potem korekta) | Rutyna odpala się w kółko albo wcale; 100% CPU | Minimalny odstęp między odpaleniami według zegara monotonicznego, znacznik slotu niezależny od czasu ściennego (OpenBot `50a70c3a2`) |
| 20 | *(20.12)* Wybudzenie Maca bez sieci („dark wake”) | Zaległe rutyny startują offline i padają na DNS | Po wybudzeniu czekamy na sieć przed zaległymi; odliczanie czasu w czasie czuwania, nie ściennym (OpenBot `ef4bfff7e`) |
| 21 | *(20.12)* `claude -p --resume` sesji z innego konta | Od nowszych wersji CLI odmawia kontynuacji sesji innego konta albo klucza API | Wznawiamy (#9) tylko na tym samym koncie; inaczej przebieg od nowa |

## Środowisko budowy i testów

Cel: obecny Puls Kacpra (Mac i serwer) działa bez zmian przez cały czas budowy.

### Ochrona produkcji

- **Produkcyjny Puls na Macu działa z głównego katalogu tego repo** (agent launchd `com.claude-cron.daemon`, port 7777, baza w `data/`). Przełączenie gałęzi albo `git pull` w tym katalogu podmienia kod, który załaduje się przy najbliższym restarcie. W trakcie budowy nie robimy tam ani jednego, ani drugiego.
- **Kod powstaje w osobnym worktree** (np. `../claude-cron-dev`), na gałęziach `feature/*`. Ma własne `data/`, bo katalog jest w `.gitignore`. *(20.12)* Cała 2.0 idzie na gałąź `v2` (PR-y z `feature/*`), a na `main` dopiero przy wydaniu. Instrukcja, skrypt instancji testowej i atrapa CLI: [`docs/operator/srodowisko-v2.md`](../operator/srodowisko-v2.md).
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

## Przegląd 20.12

Od 02.11 OpenBot dostał ok. 5400 commitów (v0.58 → v0.92), Rerun ok. 2300 (→ v0.43). Wszystkie pliki, na które powołuje się spec, nadal istnieją. Kod Pulsa od czasu planu się nie zmienił (ostatni commit z kodem: 28.10), więc zagrożenia oznaczone 🔴 są dalej aktualne.

**Co zmieniamy w planie**

1. **#11 Aktualizacja w przerwie: odwrócona decyzja.** Czekanie na przerwę nie wstrzymuje już rutyn, wstrzymanie obejmuje tylko sam restart. OpenBot wdrożył nasz wcześniejszy pomysł i musiał go wycofać.
2. **#9 Limit konta**: jedna bramka dla crona, webhooka i zaległych; zwolnienie tylko na dowód; okno tygodniowe z `seven_day` + `model_scoped`; watchdog CLI świadomie wyłączony.
3. **Teksty pominięć** bez zgadywania przyczyny („nie uruchomiono o zaplanowanej porze”).
4. **Zagrożenie #10 maleje**: część pól jest już w dokumentacji Claude Code (`total_cost_usd` z podziałem na modele w wyniku, kategorie `error`, `system/api_retry`). `rate_limit_event` dalej nie ma opisu, więc parser odporny na braki zostaje.
5. **Rollback na serwerze**: konkretne ustawienia systemd z doświadczeń Rerun (zagrożenie #9).

**Co dodajemy**

- #16 Skrypt sprawdzający przed przebiegiem (oszczędza limit).
- #17 Dokończenie przebiegu przerwanego restartem.
- Zagrożenia #18–#21: odporność timera, skok zegara, wybudzenie bez sieci, `--resume` między kontami.

**Co obserwujemy, bez zmian w planie**

- OpenBot usunął w listopadzie kanwę rutyn (`c53881297`). Po tej obserwacji Kacper zdecydował, że Przepływy pracy w Obsidian Canvas wypadają z planu (dawny krok 6).
- OpenBot zaczął dopisywać do promptu rutyny zasadę „najpierw to, co wymaga użytkownika, potem najwyżej 3 punkty”. U nas Puls nic nie dokleja do promptu, więc najwyżej jako wskazówka w szablonie instrukcji.
- Claude Code ma własne harmonogramy: rutyny w chmurze (od kwietnia 2026) i zaplanowane zadania w aplikacji desktopowej. Przewagą Pulsa zostaje praca na plikach vaulta na własnym komputerze i serwerze, bez chmury; warto to mówić wprost w opisie Launchera.
- Nowe kroki w kolejności: #16 wchodzi do kroku 5 (ten sam scheduler), #17 do kroku 1 (razem z autostartem, bo restarty systemowe staną się częstsze). Zagrożenia #18–#20 wchodzą do kroku 5, przy refaktorze `run-holds.js`.

## Kolejność

Krok 0 chroni obecną instalację. Każdy następny zaczyna się od fazy refaktoru obszaru, którego dotyka.

0. Przygotowanie: gałąź `stable` na obecnej wersji, serwer Kacpra przełączony na `stable`, worktree i instancja testowa (sekcja „Środowisko budowy i testów”).
1. `claude-cron`: refaktor `setup.mjs` → tryb instalacji bez pytań + autostart systemowy z migracją z hooka, keep-awake jako ustawienie, kanał `stable`, cron serwera przez updater, usunięcie `ACAO: *`, *(20.12)* dokończenie przebiegu przerwanego restartem (#17). Zagrożenia #1–#9.
2. Launcher: test `requestUrl` (zagrożenie #14), ikona Pulsa, karta z paskiem ikon, przełącznik Lokalny/Serwer, przycisk „Zainstaluj Pulsa” (przypięte SHA). Po stronie Pulsa: refaktor `server.js` → `routes/`, `capabilities` w `/api/status`.
3. Launcher: ekran Rutyny (z wyborem skilla i „Uruchom test”).
4. Launcher: Harmonogram, Użycie, Historia, Ustawienia (pełna parzystość z dashboardem).
5. `claude-cron`: refaktor `stream-json.js` i `run-holds.js` → ciche rutyny, limit, pominięte przebiegi, notatka z wyniku, aktualizacja w przerwie, koszty i pule limitów, *(20.12)* skrypt sprawdzający (#16), odporność schedulera (zagrożenia #18–#20).

## Otwarte

- **Panel w przeglądarce**: zachowuje wszystkie obecne funkcje. Do decyzji: czy nowe funkcje trafiają też do niego (wtedy podwójny koszt frontu i refaktor `public/app.js`), czy tylko do Launchera.
- **Notatka z wyniku (#8)**: wywołanie Haiku po przebiegu (jak w Rerun; koszt i zużycie tej samej puli limitu) czy wyciąganie zdania z odpowiedzi agenta bez dodatkowego wywołania.
- **Token API** (zagrożenie #15): kiedy i w jakiej formie.
- **Na później**: zatwierdzanie akcji przez człowieka (wzór Rerun, `--resume`), sekrety per rutyna, incydenty w powiadomieniach.
- Ekran pierwszego uruchomienia Launchera („Sprawdzam Twój komputer”: Claude Code, logowanie, plugin asystenta, Puls, przycisk „Napraw”) i „Kopiuj diagnostykę”: do wpięcia w plan.
