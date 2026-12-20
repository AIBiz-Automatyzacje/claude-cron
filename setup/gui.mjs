// Setup Pulsa — Okna systemowe: wybór folderu (osascript/FolderBrowserDialog) i otwarcie przeglądarki.
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export function sanitizeDroppedPath(input) {
  // Drag & drop z Findera dodaje cudzysłowy / escape'y / spacje — czyścimy.
  let value = input.replace(/['"\\]/g, '').trim();
  if (value.startsWith('~')) {
    value = path.join(os.homedir(), value.slice(1));
  }
  return value;
}

// === Pure helper: komenda natywnego okna wyboru folderu per OS ===
// darwin → osascript 'choose folder' (Finder); win32 → PowerShell FolderBrowserDialog.
// Zwraca null dla platform bez GUI pickera (np. linux/VPS) → caller spada do pytania tekstowego.
export function buildFolderPickerCommand(platform, promptText) {
  const text = String(promptText ?? '');
  if (platform === 'darwin') {
    const escaped = text.replace(/"/g, '\\"');
    return {
      cmd: 'osascript',
      args: ['-e', `POSIX path of (choose folder with prompt "${escaped}")`],
    };
  }
  if (platform === 'win32') {
    const escaped = text.replace(/'/g, "''");
    const script =
      // OutputEncoding PRZED czymkolwiek: domyślnie PowerShell pisze na stdout w OEM
      // codepage konsoli (cp852 na polskim Windowsie), a spawnSync dekoduje jako UTF-8.
      // Ścieżka „...\Mój asystent" wracała wtedy z U+FFFD i setup odrzucał ją jako
      // nieistniejący folder — awaria wyglądała jak zły wybór usera, nie jak bug.
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;' +
      'Add-Type -AssemblyName System.Windows.Forms;' +
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog;' +
      `$f.Description = '${escaped}';` +
      // Niewidoczna forma-właściciel z TopMost: FolderBrowserDialog nie ma własnego
      // TopMost, a bez ownera potrafi otworzyć się ZA oknem terminala. Dla usera
      // instalator po prostu wisi — spawnSync blokuje, dopóki ktoś nie kliknie OK.
      '$owner = New-Object System.Windows.Forms.Form;' +
      '$owner.TopMost = $true;' +
      'try {' +
      'if ($f.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }' +
      '} finally { $owner.Dispose() }';
    return {
      cmd: 'powershell',
      args: ['-NoProfile', '-Command', script],
    };
  }
  return null;
}

// === Pure helper: wynik pickera → ścieżka albo null ===
// Anulowanie okna: osascript kończy status!=0; PowerShell status=0 z pustym stdout.
// Brak binarki/GUI: spawnSync zwraca { status: null, error }. Wszystkie → null (fallback).
export function parseFolderPickerResult(result) {
  if (!result || result.status !== 0 || typeof result.stdout !== 'string') {
    return null;
  }
  const value = result.stdout.trim();
  if (!value) return null;
  // Siatka bezpieczeństwa na wypadek, gdyby wymuszony UTF-8 gdzieś nie zadziałał:
  // U+FFFD w ścieżce znaczy, że dekodowanie poszło złym kodowaniem. Taka ścieżka
  // NIGDY nie wskaże realnego folderu, więc lepiej spaść do pytania tekstowego
  // niż zabić setup komunikatem „folder nie istnieje".
  if (value.includes('�')) return null;
  return value;
}

// === Pure helper: komenda otwarcia URL-a w domyślnej przeglądarce per OS ===
// darwin → `open <url>`; win32 → `cmd /c start "" <url>` (pusty tytuł, by start nie
// potraktował URL-a jako tytułu okna). Każda inna platforma (linux/headless) → null:
// caller NIE spawnuje i polega na wypisanym linku. Best-effort — brak detekcji DISPLAY.
export function buildOpenBrowserCommand(platform, url) {
  const target = String(url ?? '');
  if (platform === 'darwin') {
    return { cmd: 'open', args: [target] };
  }
  if (platform === 'win32') {
    return { cmd: 'cmd', args: ['/c', 'start', '', target] };
  }
  return null;
}

// === I/O shell: odpal natywne okno wyboru folderu (DI: spawn) ===
export function pickFolderGui(promptText, spawn = spawnSync) {
  const command = buildFolderPickerCommand(process.platform, promptText);
  if (!command) {
    return null;
  }
  // spawnSync nie rzuca przy braku binarki — zwraca { status: null, error } → parse da null.
  const result = spawn(command.cmd, command.args, { encoding: 'utf8' });
  return parseFolderPickerResult(result);
}
