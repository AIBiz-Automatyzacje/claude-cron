// Setup Pulsa — Utrwalanie zmiennych środowiskowych (RC shellu na Mac/Linux, rejestr użytkownika na Windows) i ścieżka portable Node.
// Wydzielone z setup.mjs bez zmiany zachowania; publiczna powierzchnia nadal
// re-eksportowana z setup.mjs (testy i instalatory wołają setup.mjs).

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NODE_VERSION } from './shared.mjs';

// === Pure helper: ścieżka binarki portable Node (layout install.sh / install.ps1) ===
// darwin/linux: <base>/node-v<ver>-<platform>-<arch>/bin/node
// win32:        <base>\node-v<ver>-win-<arch>\node.exe
export function resolveNodeBinPath(platform, baseDir, nodeVersion, arch) {
  if (platform === 'win32') {
    const distName = `node-v${nodeVersion}-win-${arch}`;
    return path.win32.join(baseDir, distName, 'node.exe');
  }
  if (platform === 'darwin' || platform === 'linux') {
    const distName = `node-v${nodeVersion}-${platform}-${arch}`;
    return path.posix.join(baseDir, distName, 'bin', 'node');
  }
  throw new Error(`Nieobsługiwana platforma: ${platform} (oczekiwano darwin/linux/win32).`);
}

// === Pure helper: wykrycie binarki Node do wypalenia w hooku ===
// Preferuje process.execPath (dokładnie ten portable Node, który odpalił setup.mjs).
// Fallback: zbudowanie ścieżki z layoutu .node/, gdy execPath nie wskazuje na .node/.
export function detectPortableNodeBin(execPath, platform, repoDir, arch) {
  // nodeBase joinem platformy DOCELOWEJ (param), nie runnera — inaczej budowa
  // ścieżki dla innej platformy miesza separatory (\repo\.node/node-v.../bin/node)
  const joiner = platform === 'win32' ? path.win32 : path.posix;
  const nodeBase = joiner.join(repoDir, '.node');
  if (execPath && execPath.includes(`${path.sep}.node${path.sep}`)) {
    return execPath;
  }
  return resolveNodeBinPath(platform, nodeBase, NODE_VERSION, arch);
}

// === Pure helper: upsert `export VAR="value"` w treści shell RC (zsh/bash) ===
// Zwraca nową treść pliku. Gdy linia `export VAR=...` już istnieje — podmienia ją
// (idempotentny re-run nie duplikuje). Gdy nie ma — dopisuje na końcu z komentarzem.
// Lustro logiki ze starego setup.sh (grep -q + sed | echo >>).
// UWAGA: format tej linii CZYTA `lib/persisted-env.js` (`parsePersistedExport`) — panel
// pokazuje adres zapisany obok adresu w użyciu. To świadoma druga implementacja (ten plik
// jest ESM, server.js CommonJS — synchroniczny import nie przejdzie), więc zmiana formatu
// zapisu MUSI trafić tam. Precedens: `INBOX_CODE_PREFIX` w server.js vs scripts/inbox/invite.mjs.
export function upsertEnvLine(rcContent, varName, value, comment) {
  const content = typeof rcContent === 'string' ? rcContent : '';
  const exportLine = `export ${varName}=${JSON.stringify(value)}`;
  const lineRegex = new RegExp(`^export ${varName}=.*$`, 'm');

  if (lineRegex.test(content)) {
    return content.replace(lineRegex, exportLine);
  }

  const prefix = content.length > 0 && !content.endsWith('\n') ? `${content}\n` : content;
  const commentLine = comment ? `# ${comment}\n` : '';
  return `${prefix}\n${commentLine}${exportLine}\n`;
}

// Pure: komenda odczytu User-scoped env var z rejestru Windows (HKCU\Environment).
export function buildGetUserEnvCommand(varName) {
  const script = `[Environment]::GetEnvironmentVariable(${psSingleQuote(varName)}, 'User')`;
  return { cmd: 'powershell', args: ['-NoProfile', '-Command', script] };
}

// === Pure helper: wartość `export VAR="..."` z treści RC (lustro upsertEnvLine) ===
export function readEnvLineValue(rcContent, varName) {
  const match = String(rcContent ?? '').match(new RegExp(`^export ${varName}=(.*)$`, 'm'));
  if (!match) return null;
  const raw = match[1].trim();
  try {
    return String(JSON.parse(raw));
  } catch {
    return raw.replace(/^["']|["']$/g, '');
  }
}

// === I/O shell: wartość utrwalona przez POPRZEDNI setup (RC powłoki / rejestr HKCU) ===
export function readPersistedEnvVar(varName) {
  if (process.platform === 'win32') {
    const { cmd, args } = buildGetUserEnvCommand(varName);
    const result = spawnSync(cmd, args, { encoding: 'utf-8' });
    return result.status === 0 ? String(result.stdout ?? '').trim() : null;
  }
  const rcFile = resolveShellRc();
  if (!fs.existsSync(rcFile)) return null;
  return readEnvLineValue(fs.readFileSync(rcFile, 'utf-8'), varName);
}

// Plik RC powłoki do persystencji env na Unix (zsh domyślny na macOS; bash jako fallback).
export function resolveShellRc() {
  const shell = process.env.SHELL || '';
  const rcName = shell.includes('bash') ? '.bashrc' : '.zshrc';
  return path.join(os.homedir(), rcName);
}

// Pure: escape stringa do literału PowerShell w pojedynczych cudzysłowach ('' = literalny ').
export function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Pure: komenda ustawienia User-scoped env var na Windows (rejestr HKCU\Environment).
// Lustro odczytu: `lib/persisted-env.js` woła `[Environment]::GetEnvironmentVariable(..., 'User')`
// z tym samym scope — zmiana scope'u tutaj musi trafić tam (panel porównuje obie wartości).
// Widoczna w NOWYCH procesach bez `source`. Pojedyncze cudzysłowy: backslashe ścieżek
// (C:\Users\...) zostają dosłowne, inaczej niż przy JSON/double-quote.
export function buildSetUserEnvCommand(varName, value) {
  const script = `[Environment]::SetEnvironmentVariable(${psSingleQuote(varName)}, ${psSingleQuote(value)}, 'User')`;
  return { cmd: 'powershell', args: ['-NoProfile', '-Command', script] };
}

// Windows: zapis do User Environment (rejestr). DI na spawn dla testowalności.
export function persistUserEnvWin32(varName, value, spawn = spawnSync) {
  const { cmd, args } = buildSetUserEnvCommand(varName, value);
  const result = spawn(cmd, args, { encoding: 'utf-8' });
  if (result.status !== 0) {
    const detail = result.stderr || result.error?.message || `kod ${result.status}`;
    throw new Error(`Nie udało się zapisać ${varName} w środowisku użytkownika Windows: ${detail}`);
  }
}

// Persystuje zmienną środowiskową per platforma i ustawia ją też w bieżącym procesie
// (by autostart serwera w TEJ sesji widział wartość). Zwraca opis lokalizacji do komunikatu.
// Windows → User Environment (rejestr); Unix → export w shell RC (idempotentnie).
export function persistEnvVar(varName, value, comment) {
  if (process.platform === 'win32') {
    persistUserEnvWin32(varName, value);
    process.env[varName] = value;
    return 'środowisku użytkownika Windows (otwórz nowy terminal)';
  }
  const rcFile = resolveShellRc();
  const current = fs.existsSync(rcFile) ? fs.readFileSync(rcFile, 'utf-8') : '';
  fs.writeFileSync(rcFile, upsertEnvLine(current, varName, value, comment), 'utf-8');
  process.env[varName] = value;
  return rcFile;
}
