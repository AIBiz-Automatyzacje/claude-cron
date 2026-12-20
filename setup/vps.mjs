// Setup Pulsa — Adres instancji VPS: budowa, naprawa zapisanego adresu, decyzja zapisz/zostaw/lokalnie.
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

// === Pure helper: budowa URL-a VPS z hosta + portu (lustro setup.sh:97-107) ===
// Pusty/biały host → null (tryb tylko lokalny, env nie zapisywany).
export function buildVpsUrl(host, port) {
  const trimmedHost = typeof host === 'string' ? host.trim() : '';
  if (!trimmedHost) {
    return null;
  }
  // Pytamy o „Tailscale IP", ale user równie dobrze wkleja to, co ma pod ręką:
  // cały adres z dashboardu (`http://100.x.y.z:7777`) albo host z portem. Bez
  // normalizacji doklejany schemat dawał `http://http://100.x.y.z:7777` — adres
  // zapisywał się do rejestru, wracał jako podpowiedź „bez zmian" i Puls nigdy
  // nie łączył się z VPS-em, a nic w setupie o tym nie krzyczało.
  let value = trimmedHost.replace(/\/+$/, '');
  // Pętla, nie pojedyncze dopasowanie: w rejestrze siedzą już adresy z podwojonym
  // schematem (`http://http://...`) zapisane starą wersją setupu — re-run ma je
  // naprawić, a nie przepisać dalej.
  let scheme = '';
  for (;;) {
    const match = value.match(/^([a-z][a-z0-9+.-]*):\/\//i);
    if (!match) break;
    scheme = match[1].toLowerCase();
    value = value.slice(match[0].length);
  }
  if (!scheme) scheme = 'http';
  // Ogon ścieżki z wklejonego adresu dashboardu (`.../jobs`) — do bazowego URL-a
  // VPS-a nie należy, a doklejony psułby każde wywołanie API.
  value = value.split('/')[0];
  // Port z hosta wygrywa z osobną odpowiedzią: user, który wkleił pełny adres,
  // podał port świadomie, a na pytanie o port najczęściej wciska Enter (domyślne).
  // Wyjątek na IPv6 w nawiasach ([::1]:7777) — tam dwukropków jest więcej.
  const hostPortMatch = value.match(/^(.+?):(\d+)$/);
  const inlinePort = hostPortMatch && !value.startsWith('[') ? hostPortMatch[2] : '';
  if (inlinePort) value = hostPortMatch[1];
  if (!value) return null;
  const resolvedPort = inlinePort || String(port || '').trim() || '7777';
  return `${scheme}://${value}:${resolvedPort}`;
}

// === Pure helper: który adres VPS jest „zapisany" dla potrzeb podpowiedzi ===
// Pierwszeństwo ma wartość UTRWALONA (RC shellu / rejestr Windows), bo to ją zobaczy
// następny proces; `process.env` bieżącej sesji bywa nieświeże (udokumentowana pułapka:
// docs/solutions/deployment-issues/2026-07-07-stale-env-vps-url-hook-respawn-serwera.md).
// Brak obu → null („nie ma adresu"), co dopiero uprawnia komunikat o trybie lokalnym.
export function resolveSavedVpsUrl({ persisted, inUse } = {}) {
  const saved = typeof persisted === 'string' ? persisted.trim() : '';
  if (saved) return saved;
  const current = typeof inUse === 'string' ? inUse.trim() : '';
  return current || null;
}

// === Pure helper: treść pytania o host VPS ===
// Z zapisanym adresem podpowiadamy go w nawiasach — pusty Enter (czyli także instalacja
// nieinteraktywna pod `curl|bash`, gdzie readline dostaje EOF) ZACHOWUJE konfigurację.
export function buildVpsHostPrompt(savedUrl) {
  const saved = typeof savedUrl === 'string' ? savedUrl.trim() : '';
  return saved
    ? `Tailscale IP VPS-a [Enter = bez zmian: ${saved}]: `
    : 'Tailscale IP VPS-a (puste = tryb tylko lokalny): ';
}

// === Pure helper: odpowiedzi o VPS → decyzja (adres + czy zapisywać env + komunikat) ===
// Trzy rozłączne stany:
//  - pusty host przy zapisanym adresie → 'kept': nic nie nadpisujemy, „bez zmian";
//  - pusty host bez zapisanego adresu → 'none': dopiero TU „tryb tylko lokalny";
//  - podany host → 'set': nowy adres nadpisuje stary (sanityzacja jak dziś, buildVpsUrl).
// `persist` mówi callerowi, czy w ogóle dotykać env — przepisywanie tej samej wartości
// byłoby zbędnym zapisem do RC i myliłoby komunikatem o „zapisaniu" tego, co już było.
export function resolveVpsChoice({ savedUrl, hostInput, portInput } = {}) {
  const saved = typeof savedUrl === 'string' ? savedUrl.trim() : '';
  const url = buildVpsUrl(hostInput, portInput);

  if (!url) {
    if (!saved) return { url: null, action: 'none', persist: false };
    // Czwarty stan: zapisany adres jest zniekształcony (podwojony schemat ze starej
    // wersji setupu). Enter nie może go zostawić w spokoju — Puls z takim URL-em
    // milczy, a user widzi „bez zmian" i myśli, że jest połączony.
    const repaired = buildVpsUrl(saved, '');
    if (repaired && repaired !== saved) {
      return { url: repaired, action: 'repaired', persist: true };
    }
    return { url: saved, action: 'kept', persist: false };
  }
  return { url, action: 'set', persist: true };
}
