# Środowisko budowy Pulsa 2.0

Jak budować i testować 2.0 tak, żeby produkcyjny Puls (Mac: agent launchd, port 7777, katalog `~/Documents/Kodowanie/claude-cron`; serwer: cron o 02:00) działał bez zmian przez cały czas budowy. Plan funkcji: [`docs/brainstorms/2026-11-02-puls-w-obsidianie-requirements.md`](../brainstorms/2026-11-02-puls-w-obsidianie-requirements.md), sekcja „Środowisko budowy i testów”.

## Gałęzie

| Gałąź | Co na niej jest | Kto z niej czyta |
|---|---|---|
| `main` | obecna wersja 1.x; tylko poprawki i dokumentacja | produkcja na Macu (przycisk aktualizacji robi `git pull` bieżącej gałęzi), serwer do czasu przełączenia na `stable` |
| `stable` | sprawdzona wersja dla kursantów i serwera; przesuwana świadomym fast-forwardem | serwer po przełączeniu, później updater i Launcher |
| `v2` | cała praca nad 2.0 | nikt z produkcji |
| `feature/*` | pojedyncza funkcja 2.0, PR do `v2` | — |

Kod 2.0 trafia na `main` dopiero przy wydaniu, gdy przejdzie wszystkie poziomy testów.

## Zasady

- W katalogu produkcji (`claude-cron`) nie robimy `git checkout`, `git switch`, `git pull` ani `git reset`. `git fetch` i `git worktree add` są bezpieczne, bo nie zmieniają plików produkcji.
- Na koncie Kacpra nie uruchamiamy `setup.mjs`, `install.sh` ani `installMac()`: nadpisują profil powłoki, pliki `.claude` vaulta i agenta launchd, czyli produkcję. Instalację testujemy na osobnym koncie macOS albo w maszynie wirtualnej, na innym porcie niż 7777.
- Instancja testowa startuje wyłącznie przez `scripts/dev/test-instance.sh`. Zwykłe `npm start` w worktree odziedziczyłoby z profilu powłoki prawdziwy vault, adres serwera i tokeny.

## Jednorazowe przygotowanie (Mac)

```bash
cd ~/Documents/Kodowanie/claude-cron
git fetch origin
git worktree add ../claude-cron-dev v2

cd ../claude-cron-dev
PATH="$PWD/../claude-cron/.node/node-v22.17.0-darwin-arm64/bin:$PATH" npm ci
```

`git worktree` przy okazji pilnuje bezpieczeństwa: gałęzi `v2`, wybranej w worktree, git nie pozwoli wybrać w katalogu produkcji.

## Instancja testowa

```bash
cd ~/Documents/Kodowanie/claude-cron-dev
scripts/dev/test-instance.sh          # panel: http://127.0.0.1:7787
```

- Port 7787, testowy vault `~/puls-test-vault` (tworzony przy starcie), baza w `data/` worktree.
- Zamiast `claude` działa atrapa (`scripts/dev/fake-claude.mjs`), więc nie idzie limit konta. Zachowanie atrapy ustawiasz w treści promptu rutyny: `[atrapa:sleep=30]` (długi przebieg), `[atrapa:fail]` (porażka), `[atrapa:answer=[[no-update]]]` (dokładna odpowiedź).
- Prawdziwy `claude` tylko świadomie: `PULS_TEST_REAL_CLAUDE=1 scripts/dev/test-instance.sh`.
- Bezpieczniki: skrypt odmawia startu na porcie 7777, z katalogu, z którego działa produkcja (`repo_dir` w `/api/status`), i na zajętym porcie.
- Instancja testowa się nie aktualizuje (ani sama, ani przyciskiem). Nowy kod: `git pull` w worktree i ponowny start skryptu.

## Test migracji na kopii prawdziwej bazy

```bash
cd ~/Documents/Kodowanie/claude-cron-dev
node scripts/dev/copy-prod-db.mjs     # przy zatrzymanej instancji testowej
scripts/dev/test-instance.sh
```

Produkcyjna baza jest otwierana tylko do odczytu. Kopia od razu ma wyłączone wszystkie rutyny i usunięte klucze powiadomień (Discord/Telegram). Rutyn skryptowych z kopii nie uruchamiaj ręcznie: ich `command` wskazuje skrypty w katalogu produkcji. Baza skrzynki (`inbox.db`) nie jest kopiowana.

## Przełączenie produkcji na 2.0

1. Wszystkie poziomy testów z planu przeszły na `v2`.
2. Spokojny dzień na Macu: kopia `data/`, zapisanie bieżącego SHA (`git -C ~/Documents/Kodowanie/claude-cron rev-parse HEAD`), instalacja 2.0 (to jest też migracja z hooka na autostart).
3. Powrót: przywrócenie zapisanego SHA i kopii `data/` (migracje bazy idą tylko do przodu).
4. Kilka dni pracy bez problemów, potem `v2` → `main` i fast-forward `stable` dla kursantów.

## Serwer: przełączenie na `stable` (krok 0, robi Kacper)

Cron serwera o 02:00 robi zwykłe `git pull` bieżącej gałęzi i restart usługi (`build_cron_cmd` w `scripts/install-vps.sh`). Do czasu przełączenia serwer idzie za `main`, dlatego na `main` nie trafia kod 2.0. Przełączenie (jako user daemona, w katalogu instalacji, domyślnie `~claude/claude-cron`):

```bash
sudo -u claude git -C ~claude/claude-cron fetch origin stable
sudo -u claude git -C ~claude/claude-cron checkout stable
sudo -u claude git -C ~claude/claude-cron status -sb   # ma pokazać: ## stable...origin/stable
```

Kod na `stable` jest dziś identyczny z `main`, więc przełączenie niczego w działaniu serwera nie zmienia. Od tej chwili nocny `git pull` bierze tylko to, co świadomie przesuniemy na `stable`.
