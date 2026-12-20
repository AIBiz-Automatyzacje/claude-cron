// ============================================
//  CLAUDE-CRON — Wspólny setup (Mac/Win/Linux)
//
//  Jedna ścieżka konfiguracji uruchamiana przez portable Node z .node/
//  (handoff z install.sh / install.ps1). Zadania:
//   1. Warunek wstępny: Claude Code w PATH (handoff, NIE instaluje).
//   2. Pytania konfiguracyjne (VPS, workspace, autostart, powiadomienia
//      Discord/Telegram, podstawowe taski).
//   3. Generowanie hooka autostartu z ABSOLUTNĄ ścieżką portable Node
//      (koniec gołego 'node' w detached procesie) + --disable-warning.
//   4. Idempotentny merge wpisu hooka do {workspace}/.claude/settings.json.
//   5. Smoke-test typów DB (lib/db) — wczesne wykrycie niekompatybilności.
//
//  Plik jest ESM (Node test runner). Logika żyje w setup/*.mjs (port, env, hook,
//  vps, notify, gui, server, install); tu zostaje main() i re-eksport publicznych
//  helperów testowanych w setup.test.mjs. I/O to cienka skorupa w main().
// ============================================

import { createInterface } from 'node:readline/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Re-eksport rdzenia kodu zaproszenia: jedno źródło prawdy żyje w scripts/inbox/invite.mjs
// (współdzielone z CLI instalatora VPS), ale publiczna powierzchnia setup.mjs zostaje bez zmian.
export { parseInviteCode, upsertDotenvLine } from './scripts/inbox/invite.mjs';

// Moduły setupu (setup/*.mjs). setup.mjs zostaje entry-pointem instalatorów i jedyną
// publiczną powierzchnią dla testów: niżej re-eksport tego, co eksportował przed podziałem.
export { resolveNodeBinPath, detectPortableNodeBin, upsertEnvLine, buildGetUserEnvCommand, readEnvLineValue, buildSetUserEnvCommand } from './setup/env.mjs';
export { buildFolderPickerCommand, parseFolderPickerResult, buildOpenBrowserCommand } from './setup/gui.mjs';
export { mergeHookIntoSettings, removeHookFromSettings, mergeEnvIntoSettings, buildHookSource, buildStaleHookPortWarning, stripBom } from './setup/hook.mjs';
export { copySkillDir, isClaudeInstalled, matchJobIdsByName, registerPulsHomeEnv, writePulsHomePointer, defaultPulsHomePointer, resolveInstallVersionInput, askInboxInvite } from './setup/install.mjs';
export { buildNotificationSettingsPayload, extractChatIdFromUpdates, parseNotifyChannelChoice } from './setup/notify.mjs';
export { DEFAULT_DASHBOARD_PORT, PORT_STATE, PORT_RESOLVE_ATTEMPTS, STATUS_PAYLOAD_MAX_BYTES, buildDashboardUrl, parsePortAnswer, isPulsStatusPayload, isSameInstallation, classifyPortState, buildOtherPulsMessage, buildPortBusyMessage, buildPortReuseMessage, resolveDashboardPort, probeDashboardPort, pickInitialPort } from './setup/port.mjs';
export { NODE_VERSION } from './setup/shared.mjs';
export { buildVpsUrl, resolveSavedVpsUrl, buildVpsHostPrompt, resolveVpsChoice } from './setup/vps.mjs';
import { detectPortableNodeBin, persistEnvVar, resolveShellRc } from './setup/env.mjs';
import { pickFolderGui, sanitizeDroppedPath } from './setup/gui.mjs';
import { registerHook, warnIfHookPortStale, writeHook } from './setup/hook.mjs';
import { askInboxInvite, buildClaudeHandoffMessage, defaultClaudeProbe, installPulsSkill, isClaudeInstalled, persistInstallVersion, persistPulsHome, runSmokeTest, seedStarterJobsWithReport, syncSeededSchedulesOnRunningServer } from './setup/install.mjs';
import { askNotificationSettings, buildNotificationSettingsPayload, persistNotifySettings, pushNotifySettingsToVps } from './setup/notify.mjs';
import { DEFAULT_DASHBOARD_PORT, probeDashboardPort, resolveDashboardPort, resolveInitialPort } from './setup/port.mjs';
import { startServerAndOpen } from './setup/server.mjs';
import { REPO_DIR, ask, readPersistedEnv } from './setup/shared.mjs';
import { buildVpsHostPrompt, resolveSavedVpsUrl, resolveVpsChoice } from './setup/vps.mjs';

async function main() {
  console.log('\n🕹️  CLAUDE-CRON — Setup\n========================================\n');

  if (!isClaudeInstalled(defaultClaudeProbe)) {
    console.error(buildClaudeHandoffMessage());
    process.exit(1);
  }
  console.log('[ok] Claude Code znaleziony w PATH.');

  // Wersja PRZED pytaniami: gdy setup padnie w połowie, na dysku i tak zostaje ślad,
  // z jakim kodem maszyna pracuje (fundament diagnostyki i rund testowych).
  persistInstallVersion();

  const nodeBin = detectPortableNodeBin(process.execPath, process.platform, REPO_DIR, process.arch);
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  // Hoisting poza try: odpowiedzi o powiadomieniach trzymamy w zmiennych, a zapis do
  // state i push na VPS robimy dopiero PO smoke-teście DB (za blokiem try/finally).
  let dashboardPort = DEFAULT_DASHBOARD_PORT;
  let vpsUrl = null;
  let notifyPayload = null;
  let wantStarterJobs = false;

  try {
    const workspaceDefault = process.env.CLAUDE_CRON_WORKSPACE || os.homedir();
    let workspace;
    const pickedFolder = pickFolderGui('Wybierz folder workspace (vault) dla Claude-Cron');
    if (pickedFolder) {
      workspace = path.resolve(pickedFolder);
      console.log(`[ok] Wybrano w oknie: ${workspace}`);
    } else {
      // Brak GUI / anulowano okno → pytanie tekstowe (możliwy drag & drop z Findera).
      const workspaceInput = await ask(
        rl,
        `Ścieżka do workspace (możesz przeciągnąć folder z Findera) [${workspaceDefault}]: `,
        workspaceDefault,
      );
      workspace = path.resolve(sanitizeDroppedPath(workspaceInput));
    }
    if (!fs.existsSync(workspace)) {
      console.error(`[error] Folder workspace nie istnieje: ${workspace}`);
      process.exit(1);
    }
    console.log(`[ok] Workspace: ${workspace}`);
    const workspaceLoc = persistEnvVar('CLAUDE_CRON_WORKSPACE', workspace, 'Claude-Cron workspace');
    console.log(`[ok] Zapisano CLAUDE_CRON_WORKSPACE w ${workspaceLoc}`);

    // Port PRZED hookiem i startem serwera — hook wypala port w źródle, więc kolizję
    // trzeba rozstrzygnąć wcześniej. Zapis do env (RC / rejestr Windows) daje serwerowi,
    // dashboardowi i autostartowi JEDNO źródło prawdy; bez tego dashboard pokazywałby
    // link na port, którego serwer nie słucha.
    const portChoice = await resolveDashboardPort({
      initialPort: resolveInitialPort(),
      probePort: probeDashboardPort,
      askPort: (busyPort) => ask(rl, `Port dashboardu (${busyPort} zajęty) — podaj inny: `),
    });
    dashboardPort = portChoice.port;
    if (portChoice.reused) {
      // Reużyty proces to TA instalacja (klasyfikacja porównuje repo_dir), ale biegnie
      // ze STARYM kodem — startServerAndOpen zobaczy żywy ping i nic nie zrestartuje.
      console.log(
        '[info] Na tym porcie działa już Twój Puls — po tej aktualizacji zrestartuj go '
        + '(zamknij proces serwera albo zrestartuj komputer), żeby wziął nowy kod.',
      );
    }
    const portLoc = persistEnvVar('CLAUDE_CRON_PORT', String(dashboardPort), 'Claude-Cron dashboard port');
    console.log(`[ok] Port dashboardu: ${dashboardPort} (zapisano w ${portLoc})`);

    // Re-run instalatora podpowiada ZAPISANY adres VPS (jak port i workspace wyżej) —
    // bez tego pusty Enter kasował konfigurację i setup twierdził „tryb tylko lokalny"
    // mimo działającego VPS-a. Utrwaloną wartość czytamy tym samym modułem co /api/status.
    const savedVpsUrl = resolveSavedVpsUrl({
      persisted: readPersistedEnv('CLAUDE_CRON_VPS_URL'),
      inUse: process.env.CLAUDE_CRON_VPS_URL,
    });
    const vpsHost = await ask(rl, buildVpsHostPrompt(savedVpsUrl));
    const vpsPort = vpsHost ? await ask(rl, 'Port VPS [7777]: ', '7777') : '7777';
    const vpsChoice = resolveVpsChoice({ savedUrl: savedVpsUrl, hostInput: vpsHost, portInput: vpsPort });
    vpsUrl = vpsChoice.url;
    if (vpsChoice.persist) {
      const vpsLoc = persistEnvVar('CLAUDE_CRON_VPS_URL', vpsUrl, 'Claude-Cron VPS connection');
      if (vpsChoice.action === 'repaired') {
        // Głośno, bo user o niczym nie prosił: adres zapisany starą wersją setupu był
        // zniekształcony i przed chwilą go podmieniliśmy.
        console.log(`[ok] VPS: naprawiono zapisany adres „${savedVpsUrl}" → ${vpsUrl} (zapisano w ${vpsLoc})`);
      } else {
        console.log(`[ok] VPS: ${vpsUrl} (zapisano w ${vpsLoc})`);
      }
    } else if (vpsChoice.action === 'kept') {
      // Bez zapisu do RC/rejestru (wartość już tam jest), ALE z ustawieniem w BIEŻĄCYM procesie —
      // `savedUrl` mógł przyjść z `readPersistedEnv`, gdy `process.env` tej sesji jest puste
      // (instalacja pod zsh a re-run w bashu, uruchomienie nieinteraktywne, stary terminal na
      // Windowsie). Serwer spawnowany/wskrzeszany przez TEN run dziedziczy env instalatora, więc
      // bez tej linii dostaje env BEZ adresu i `/api/vps/*` odpowiada 503 „brak env" (R7/R11).
      process.env.CLAUDE_CRON_VPS_URL = vpsUrl;
      // Mowa o wartości ZAPISANEJ — żyjący serwer może mieć w pamięci starszą (env nie
      // propaguje się do działających procesów), dlatego nie obiecujemy tu nic o restarcie.
      console.log(`[ok] VPS bez zmian: ${vpsUrl}`);
    } else {
      console.log('[info] Tryb tylko lokalny — joby działają gdy komputer nie śpi.');
    }

    // Onboarding członka skrzynki zespołowej — PO VPS, bo członek NIE potrzebuje VPS/Tailscale
    // (wkleja jeden kod zaproszenia). Probe waliduje kod ZANIM zapiszemy do .env workspace'u.
    await askInboxInvite(rl, workspace);

    // Powiadomienia idą do state DB (nie env) — zmiana z dashboardu działa bez restartu,
    // a env DISCORD_WEBHOOK_URL/TELEGRAM_* pozostaje fallbackiem dla starych instalacji (R3).
    notifyPayload = buildNotificationSettingsPayload(await askNotificationSettings(rl));

    // Wskaźnik katalogu instalacji — BEZWARUNKOWO (niezależnie od autostartu): to on
    // pozwala skillom w vaulcie znaleźć data/inbox.env bez ręcznego kroku usera. Pad
    // zapisu = warn, nigdy przerwanie setupu — instalacja jest sprawna także bez niego.
    persistPulsHome(workspace, REPO_DIR);

    const installHook = (await ask(rl, 'Zainstalować autostart? [T/n]: ', 'T')).toLowerCase();
    if (installHook === 't') {
      const hookFile = writeHook(workspace, REPO_DIR, nodeBin, dashboardPort);
      const added = registerHook(workspace, hookFile, nodeBin);
      console.log(added ? `[ok] Hook zarejestrowany: ${hookFile}` : '[ok] Hook już zarejestrowany.');
    } else {
      console.log('[info] Pominięto autostart.');
      warnIfHookPortStale(workspace, dashboardPort);
    }

    // Podstawowe taski idą BEZ pytania (decyzja 07.08): to część produktu, nie opcja —
    // daemon i tak doseeduje je przy starcie (seedStarterJobsAtBoot), więc pytanie tutaj
    // dawało tylko iluzję wyboru. Świadome skasowanie taska po instalacji JEST respektowane
    // (sentinel per task w state — skasowany nie wraca). Sam seed dopiero PO smoke-teście DB
    // (za blokiem try/finally), bo baza jest otwierana najwcześniej przy smoke-teście.
    wantStarterJobs = true;
    console.log('[info] Zestaw podstawowych tasków zostanie dodany automatycznie (pomijane: już istniejące i bez zainstalowanego skilla).');

    const reloadHint =
      process.platform === 'win32'
        ? '\n[info] Zmienne zapisane w środowisku użytkownika — otwórz NOWY terminal, by je załadować.'
        : `\n[info] Załaduj zmienne środowiskowe: source ${resolveShellRc()}`;
    console.log(reloadHint);
  } finally {
    rl.close();
  }

  console.log('\n[info] Smoke-test bazy danych...');
  await runSmokeTest();
  console.log('[ok] Smoke-test DB przeszedł — typy zgodne.');

  // Zapis powiadomień do state dopiero teraz — baza zweryfikowana smoke-testem.
  if (notifyPayload) {
    persistNotifySettings(notifyPayload);
    console.log('[ok] Konfiguracja powiadomień zapisana lokalnie (state DB).');
    if (vpsUrl) {
      await pushNotifySettingsToVps(vpsUrl, notifyPayload);
    }
  }

  // Seed podstawowych tasków — w setupie, NIE w migrate() (learned pattern: backfill
  // w migrate() clobberowałby świadome decyzje usera przy każdym boocie).
  if (wantStarterJobs) {
    console.log('\n[info] Dodaję podstawowe taski...');
    const addedNames = seedStarterJobsWithReport();
    if (addedNames.length > 0) {
      // Re-run przy działającym serwerze: bez tego croner nie zna nowych harmonogramów.
      await syncSeededSchedulesOnRunningServer(addedNames, dashboardPort);
    }
  }

  // Skill `puls` do ~/.claude/skills — re-run nadpisuje (aktualizacja treści skilla).
  installPulsSkill();

  // Auto-start serwera + auto-open przeglądarki (Mac/Win). Link wypisany ZAWSZE.
  await startServerAndOpen(nodeBin, REPO_DIR, dashboardPort);

  console.log('\n🕹️  Gotowe!\n');
}

// Uruchamiamy main() tylko gdy plik jest entry-pointem (nie podczas importu w testach).
// realpathSync po obu stronach: na macOS /var to symlink do /private/var, więc goły
// path.resolve(argv[1]) rozjeżdża się z fileURLToPath (setup pod /var/folders/... nie
// odpalałby main). realpath normalizuje symlinki → działa też dla ścieżek symlinkowanych.
const invokedRealPath = process.argv[1] ? fs.realpathSync(process.argv[1]) : '';
if (invokedRealPath && invokedRealPath === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`[error] Setup nie powiódł się: ${error.message}`);
    process.exit(1);
  });
}
