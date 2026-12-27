#!/usr/bin/env bash
# Instancja testowa Pulsa 2.0, uruchamiana ręcznie z worktree (np. ../claude-cron-dev).
#
# Środowisko jest czyszczone (`env -i`): bez tego serwer odziedziczyłby z profilu powłoki
# prawdziwy vault, adres produkcyjnego serwera, tokeny skrzynki i powiadomień, a rutyny
# testowe pisałyby do produkcji. Zmienne, których tu nie ma, NIE przechodzą do serwera.
#
# Ustawienia (zmienne opcjonalne):
#   PULS_TEST_PORT         port instancji (domyślnie 7787; 7777 jest odrzucany)
#   PULS_TEST_VAULT        testowy vault (domyślnie ~/puls-test-vault, tworzony przy starcie)
#   PULS_TEST_REAL_CLAUDE  1 = prawdziwy `claude` zamiast atrapy (zużywa limit konta!)
#   PULS_TEST_NODE         ścieżka do node 22.13–24 (domyślnie portable Node z .node/)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROD_PORT=7777
PORT="${PULS_TEST_PORT:-7787}"
VAULT="${PULS_TEST_VAULT:-$HOME/puls-test-vault}"

die() { echo "test-instance: $*" >&2; exit 1; }

[ "$PORT" = "$PROD_PORT" ] && die "port $PROD_PORT należy do produkcyjnego Pulsa, wybierz inny"

# Bezpiecznik: produkcja działa z katalogu, który podaje w /api/status (repo_dir).
# Ten sam katalog = ta sama baza w data/ i ten sam kod, więc odmawiamy.
prod_dir="$(curl -s -m 2 "http://127.0.0.1:$PROD_PORT/api/status" 2>/dev/null \
  | sed -n 's/.*"repo_dir":"\([^"]*\)".*/\1/p' || true)"
[ -n "$prod_dir" ] && [ "$prod_dir" = "$ROOT" ] \
  && die "$ROOT to katalog produkcyjnego Pulsa; uruchom skrypt z worktree"

if curl -s -m 2 -o /dev/null "http://127.0.0.1:$PORT/api/status" 2>/dev/null; then
  die "port $PORT jest zajęty (działa już inna instancja?)"
fi

find_node() {
  if [ -n "${PULS_TEST_NODE:-}" ]; then echo "$PULS_TEST_NODE"; return; fi
  local candidate
  # Portable Node worktree, potem produkcji (tylko odczyt binarki), potem systemowy.
  for candidate in "$ROOT"/.node/*/bin/node "$ROOT"/../claude-cron/.node/*/bin/node; do
    [ -x "$candidate" ] && { echo "$candidate"; return; }
  done
  command -v node || true
}
NODE="$(find_node)"
[ -x "$NODE" ] || die "nie znalazłem node; ustaw PULS_TEST_NODE"

if [ "${PULS_TEST_REAL_CLAUDE:-0}" = "1" ]; then
  CLAUDE_BIN="$(command -v claude || true)"
  [ -n "$CLAUDE_BIN" ] || die "PULS_TEST_REAL_CLAUDE=1, ale nie ma \`claude\` w PATH"
  echo "test-instance: UWAGA, prawdziwy claude ($CLAUDE_BIN) zużywa limit konta" >&2
else
  CLAUDE_BIN="$ROOT/scripts/dev/fake-claude.mjs"
fi

[ -d "$ROOT/node_modules" ] || die "brak node_modules; uruchom najpierw: npm ci"

mkdir -p "$ROOT/data" "$VAULT/.claude/skills"

echo "test-instance: http://127.0.0.1:$PORT  (kod: $ROOT, vault: $VAULT)"

# Katalog node na czele PATH: atrapa CLI startuje przez `#!/usr/bin/env node`.
# CLAUDE_CRON_DEV_INSTANCE=1: żadnych aktualizacji, także z przycisku — przełączyłyby worktree na
# gałąź kanału (stable). CLAUDE_CRON_AUTO_UPDATE=0: automat w przerwie (#11) w ogóle nie startuje.
exec env -i \
  HOME="$HOME" USER="${USER:-}" LANG="${LANG:-en_US.UTF-8}" TERM="${TERM:-dumb}" \
  PATH="$(dirname "$NODE"):/usr/bin:/bin:/usr/sbin:/sbin" \
  CLAUDE_CRON_PORT="$PORT" \
  CLAUDE_CRON_WORKSPACE="$VAULT" \
  CLAUDE_CRON_DB_PATH="$ROOT/data/claude-cron.db" \
  CLAUDE_CRON_INBOX_DB_PATH="$ROOT/data/inbox.db" \
  CLAUDE_CRON_INBOX_BLOBS_DIR="$ROOT/data/inbox-blobs" \
  CLAUDE_CRON_CLAUDE_BIN="$CLAUDE_BIN" \
  CLAUDE_CRON_AUTO_UPDATE="0" \
  CLAUDE_CRON_DEV_INSTANCE="1" \
  "$NODE" --disable-warning=ExperimentalWarning "$ROOT/server.js"
