// Tytuł i treść wiadomości pisze INNY członek zespołu, a lądują w plikach, w których `%% … %%`
// i początek linii mają znaczenie dla parsera: kotwica wątku, granica bloku, checkbox.

// U+200B budowany z kodu, nie wklejony do źródła: niewidzialny znak w pliku źródłowym
// jest pułapką dla każdego, kto go później czyta lub edytuje.
export const ZERO_WIDTH = String.fromCharCode(0x200b);

// Dla człowieka wygląda tak samo, dla parsera przestaje być markerem. Wzorzec z lookaheadem,
// bo `replaceAll('%%', …)` zostawiał `%%` wewnątrz `%%%`.
export function neutralizeMarkers(text) {
  return String(text ?? '').replace(/%(?=%)/g, `%${ZERO_WIDTH}`);
}

// Tytuł zawsze zajmuje jedną linię: druga stałaby się osobną linią Skrzynki.
export function neutralizeTitle(title) {
  // eslint-disable-next-line no-control-regex -- właśnie te znaki łamią linię
  return neutralizeMarkers(String(title ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim());
}
