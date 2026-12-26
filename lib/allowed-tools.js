// Lista dozwolonych narzędzi per rutyna. Puste pole = rutyna może wszystko
// (`--dangerously-skip-permissions`, jak przed 2.0). Niepuste ogranicza rutynę do wpisanych
// narzędzi — głównie dla webhooków, bo tam treść promptu przysyła ktoś z zewnątrz.
//
// Samo `--allowedTools` niczego nie ogranicza przy pominiętych zgodach, stąd inny tryb:
//   --permission-mode dontAsk  co wymagałoby zgody, jest odrzucane (w tle nikt nie kliknie),
//   --tools                    zestaw wbudowanych narzędzi; reguły `allow` z ustawień vaulta
//                              i `allowed-tools` skilla nie dołożą nic spoza niego,
//   --allowedTools             zgoda na wpisane narzędzia, także `Bash(git *)` i MCP.

const ALLOWED_TOOLS_MAX = 1000;
const FORMAT_HINT = 'allowed_tools: nazwy narzędzi po przecinku, np. Read, Edit, Bash(git *), mcp__serwer__*';

// Wzorzec w nawiasie trafia do argv, nie do powłoki; bez nawiasów i znaków sterujących,
// żeby jedna pozycja nie udawała dwóch.
const BUILTIN = /^([A-Z][A-Za-z]{1,63})(\([^()\x00-\x1f\x7f]+\))?$/;
// Gwiazdkę CLI przyjmuje dopiero po nazwie serwera — `mcp__*` po cichu nic by nie dał.
const MCP = /^mcp__[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*(?:__(?:\*|[A-Za-z0-9_-]+\*?))?$/;

// Przecinek wewnątrz nawiasu należy do wzorca, a nie rozdziela pozycji.
function splitTools(text) {
  return text.split(/,(?![^()]*\))/).map((t) => t.trim()).filter(Boolean);
}

function normalizeAllowedTools(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: '' };
  if (typeof value !== 'string' || value.length > ALLOWED_TOOLS_MAX) return { ok: false, error: FORMAT_HINT };
  const tools = [...new Set(splitTools(value))];
  // Same przecinki albo spacje to pomyłka: zapisane jako '' zdjęłyby ograniczenie po cichu.
  if (!tools.length || !tools.every((t) => BUILTIN.test(t) || MCP.test(t))) return { ok: false, error: FORMAT_HINT };
  return { ok: true, value: tools.join(', ') };
}

function permissionArgs(allowedTools) {
  const tools = splitTools(String(allowedTools || ''));
  if (!tools.length) return ['--dangerously-skip-permissions'];
  const builtin = [...new Set(tools.map((t) => BUILTIN.exec(t)).filter(Boolean).map((m) => m[1]))];
  return ['--permission-mode', 'dontAsk', '--tools', builtin.join(','), '--allowedTools', tools.join(',')];
}

module.exports = { ALLOWED_TOOLS_MAX, normalizeAllowedTools, permissionArgs };
