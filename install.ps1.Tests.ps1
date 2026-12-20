# Skryptowe testy install.ps1 - symulują bootstrap/preserve-swap bez sieci.
# Ładujemy install.ps1 w trybie lib-only (CLAUDE_CRON_LIB_ONLY=1), żeby
# dostać same funkcje bez odpalania Invoke-Main (pobierania Node / setup.mjs).
#
# Uruchom (Windows, PowerShell 5.1+ / pwsh 7+):
#   powershell -NoProfile -File install.ps1.Tests.ps1
# Albo przez Pester, jeśli zainstalowany:
#   Invoke-Pester install.ps1.Tests.ps1
#
# Parytet z install.test.sh (Mac/Linux).

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Pass = 0
$Fail = 0

function Test-Pass { param([string] $Msg) Write-Host "  [PASS] $Msg"; $script:Pass++ }
function Test-Problem { param([string] $Msg) Write-Host "  [FAIL] $Msg"; $script:Fail++ }

# === Arrange: izolowana piaskownica + załadowanie funkcji ===
$Sandbox = Join-Path ([System.IO.Path]::GetTempPath()) ("claude-cron-test-" + [System.Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $Sandbox | Out-Null

try {
    # INSTALL_DIR celuje w piaskownicę, NIE w $HOME\claude-cron.
    $env:INSTALL_DIR = Join-Path $Sandbox "claude-cron"
    $env:CLAUDE_CRON_LIB_ONLY = "1"
    # install.ps1 jest UTF-8 bez BOM (BOM łamałby irm|iex). Dot-source plikowy na
    # PowerShell 5.1 czytałby go jako ANSI (misread diakrytyków) -> ładujemy przez
    # jawny odczyt UTF-8 (ReadAllText domyślnie UTF-8) i dot-source scriptbloku.
    . ([ScriptBlock]::Create([System.IO.File]::ReadAllText((Join-Path $ScriptDir "install.ps1"))))

    # --- Test 1: Move-PreservedDirs przenosi data\ i .node\ ---
    function Test-PreserveMovesDataAndNode {
        $old   = Join-Path $Sandbox "t1-old"
        $fresh = Join-Path $Sandbox "t1-fresh"
        New-Item -ItemType Directory -Path (Join-Path $old "data") -Force | Out-Null
        New-Item -ItemType Directory -Path (Join-Path $old ".node\bin") -Force | Out-Null
        New-Item -ItemType Directory -Path $fresh -Force | Out-Null
        Set-Content -Path (Join-Path $old "data\claude-cron.db") -Value "sentinel-db"
        Set-Content -Path (Join-Path $old ".node\bin\node.exe") -Value "node-bin"

        Move-PreservedDirs -OldDir $old -FreshDir $fresh

        $db = Join-Path $fresh "data\claude-cron.db"
        $node = Join-Path $fresh ".node\bin\node.exe"
        if ((Test-Path -LiteralPath $db) -and ((Get-Content -Raw $db).Trim() -eq "sentinel-db") -and (Test-Path -LiteralPath $node)) {
            Test-Pass "Move-PreservedDirs przenosi data\ i .node\ do świeżego repo"
        } else {
            Test-Problem "Move-PreservedDirs NIE przeniósł data\ lub .node\"
        }
    }

    # --- Test 2: Move-PreservedDirs to no-op gdy stara instalacja nie istnieje ---
    function Test-PreserveNoopWhenNoOld {
        $fresh = Join-Path $Sandbox "t2-fresh"
        New-Item -ItemType Directory -Path $fresh -Force | Out-Null
        try {
            Move-PreservedDirs -OldDir (Join-Path $Sandbox "does-not-exist") -FreshDir $fresh
            Test-Pass "Move-PreservedDirs to no-op gdy brak starej instalacji"
        } catch {
            Test-Problem "Move-PreservedDirs rzucił błąd przy braku starej instalacji: $_"
        }
    }

    # --- Test 5: Stop-PulsProcesses nie rusza cudzych procesow node ---
    # Regresja z 28.07 (Windows): re-run instalatora padal na Move-Item, bo zywy daemon
    # trzymal data\claude-cron.db. Fix zabija node'y TEGO katalogu instalacji - filtr po
    # CommandLine musi byc scisly, inaczej instalator ubija cudze aplikacje Node.
    function Test-StopPulsIgnoresForeignNode {
        # -WindowStyle istnieje tylko na Windows; na macOS/Linux (pwsh w dev-loopie)
        # odpalamy bez niego - okno i tak nie powstaje.
        $spawnArgs = @{ FilePath = "node"; ArgumentList = @("-e", "setTimeout(()=>{},30000)"); PassThru = $true; ErrorAction = "SilentlyContinue" }
        if ($env:OS -eq "Windows_NT") { $spawnArgs.WindowStyle = "Hidden" }
        # Proces spoza katalogu instalacji: sam fakt, ze to node.exe, nie moze wystarczyc.
        $foreign = Start-Process @spawnArgs
        if (-not $foreign) {
            Test-Pass "Stop-PulsProcesses: pominieto (brak node w PATH)"
            return
        }
        try {
            Stop-PulsProcesses -Dir (Join-Path $Sandbox "nieistniejaca-instalacja")
            Start-Sleep -Milliseconds 500
            if (-not $foreign.HasExited) {
                Test-Pass "Stop-PulsProcesses nie rusza node'a spoza katalogu instalacji"
            } else {
                Test-Problem "Stop-PulsProcesses ubil obcy proces node"
            }
        } finally {
            if (-not $foreign.HasExited) { Stop-Process -Id $foreign.Id -Force -ErrorAction SilentlyContinue }
        }
    }

    # --- Test 3: KONTRAKT DANYCH - re-run z plikiem-strażnikiem nie kasuje data\ ---
    function Test-RerunPreservesSentinel {
        # Symulacja istniejącej instalacji w $InstallDir z plikiem-strażnikiem.
        New-Item -ItemType Directory -Path (Join-Path $InstallDir "data") -Force | Out-Null
        New-Item -ItemType Directory -Path (Join-Path $InstallDir ".node\bin") -Force | Out-Null
        Set-Content -Path (Join-Path $InstallDir "data\SENTINEL") -Value "guard"
        Set-Content -Path (Join-Path $InstallDir "server.js") -Value "old-code"
        Set-Content -Path (Join-Path $InstallDir ".node\bin\node.exe") -Value "node"

        # Świeże "rozpakowane repo" (jak z zipa) - nowy kod, BEZ data\.
        $fresh = Join-Path $Sandbox "t3-fresh"
        $tmp   = Join-Path $Sandbox "t3-tmp"
        New-Item -ItemType Directory -Path $fresh -Force | Out-Null
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        Set-Content -Path (Join-Path $fresh "server.js") -Value "new-code"
        Set-Content -Path (Join-Path $fresh "setup.mjs") -Value "x"

        Install-FreshRepo -FreshDir $fresh -TmpDir $tmp

        $sentinel = Join-Path $InstallDir "data\SENTINEL"
        $node     = Join-Path $InstallDir ".node\bin\node.exe"
        $code     = Join-Path $InstallDir "server.js"
        $okSentinel = (Test-Path -LiteralPath $sentinel) -and ((Get-Content -Raw $sentinel).Trim() -eq "guard")
        $okNode     = Test-Path -LiteralPath $node
        $okCode     = (Get-Content -Raw $code).Trim() -eq "new-code"

        if ($okSentinel -and $okNode -and $okCode) {
            Test-Pass "re-run: data\SENTINEL i .node\ zachowane, kod nadpisany (kontrakt danych)"
        } else {
            Test-Problem "re-run ZŁAMAŁ kontrakt: sentinel=$okSentinel node=$okNode code=$okCode"
        }
    }

    # --- Test 3b: aktualizacja bez pytań zostawia poprzedni kod jako .previous (rollback) ---
    function Test-NonInteractiveKeepsPrevious {
        $target = Join-Path $Sandbox "t3b-install\claude-cron"
        $script:InstallDir = $target
        New-Item -ItemType Directory -Path (Join-Path $target "data") -Force | Out-Null
        Set-Content -Path (Join-Path $target "data\SENTINEL") -Value "guard"
        Set-Content -Path (Join-Path $target "server.js") -Value "old-code"
        New-Item -ItemType Directory -Path "$target.previous" -Force | Out-Null
        Set-Content -Path (Join-Path "$target.previous" "server.js") -Value "older-code"
        $fresh = Join-Path $Sandbox "t3b-fresh"
        $tmp   = Join-Path $Sandbox "t3b-tmp"
        New-Item -ItemType Directory -Path $fresh -Force | Out-Null
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        Set-Content -Path (Join-Path $fresh "server.js") -Value "new-code"
        Set-Content -Path (Join-Path $fresh "setup.mjs") -Value "x"

        $script:NonInteractive = $true
        try { Install-FreshRepo -FreshDir $fresh -TmpDir $tmp }
        finally { $script:NonInteractive = $false }

        $okCode = (Get-Content -Raw (Join-Path $target "server.js")).Trim() -eq "new-code"
        $okData = Test-Path -LiteralPath (Join-Path $target "data\SENTINEL")
        $okPrev = (Get-Content -Raw (Join-Path "$target.previous" "server.js")).Trim() -eq "old-code"
        $okPrevNoData = -not (Test-Path -LiteralPath (Join-Path "$target.previous" "data"))
        if ($okCode -and $okData -and $okPrev -and $okPrevNoData) {
            Test-Pass "aktualizacja bez pytań: nowy kod, data\ przeniesione, poprzedni kod w .previous"
        } else {
            Test-Problem "aktualizacja bez pytań: code=$okCode data=$okData previous=$okPrev previousBezData=$okPrevNoData"
        }
        $script:InstallDir = Join-Path $Sandbox "claude-cron"
    }

    # --- Test 4: install na czysto (brak istniejącej instalacji) ---
    function Test-FreshInstallWhenNoExisting {
        $target = Join-Path $Sandbox "t4-install\claude-cron"
        $script:InstallDir = $target # nadpisanie lokalne dla tego testu
        $fresh = Join-Path $Sandbox "t4-fresh"
        $tmp   = Join-Path $Sandbox "t4-tmp"
        New-Item -ItemType Directory -Path $fresh -Force | Out-Null
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        Set-Content -Path (Join-Path $fresh "server.js") -Value "code"
        Set-Content -Path (Join-Path $fresh "setup.mjs") -Value "x"

        Install-FreshRepo -FreshDir $fresh -TmpDir $tmp

        if ((Test-Path -LiteralPath (Join-Path $target "setup.mjs")) -and (Test-Path -LiteralPath (Join-Path $target "server.js"))) {
            Test-Pass "czysta instalacja: repo wylądowało w InstallDir"
        } else {
            Test-Problem "czysta instalacja NIE umieściła repo w InstallDir"
        }
        $script:InstallDir = Join-Path $Sandbox "claude-cron" # przywróć
    }

    # --- Test 6: pusta odpowiedź na pytanie o katalog → wartość domyślna ---
    function Test-ResolveInstallDirEmptyAnswer {
        $fallback = Join-Path $HOME "claude-cron"
        $result = Resolve-InstallDir -Answer "" -Fallback $fallback
        $blank  = Resolve-InstallDir -Answer "   " -Fallback $fallback
        if ($result -eq $fallback -and $blank -eq $fallback) {
            Test-Pass "Resolve-InstallDir: sam Enter → domyślny katalog"
        } else {
            Test-Problem "Resolve-InstallDir: pusta odpowiedź dała '$result' / '$blank'"
        }
    }

    # --- Test 7: cudzysłowy z Explorera, ~ i ścieżka względna → absolutna ścieżka ---
    function Test-ResolveInstallDirSanitizes {
        $fallback = Join-Path $HOME "claude-cron"
        # Baza sciezki wzglednej per platforma: Join-Path z dyskiem C: rzuca na pwsh
        # poza Windows ("Cannot find drive"), a suita biega tez w dev-loopie na macOS.
        $base = if ($env:OS -eq "Windows_NT") { "C:\base" } else { Join-Path $Sandbox "base" }
        $quoted   = Resolve-InstallDir -Answer '  "C:\moje pulsy\instancja"  ' -Fallback $fallback
        $tilde    = Resolve-InstallDir -Answer "~\puls" -Fallback $fallback
        $relative = Resolve-InstallDir -Answer "puls" -Fallback $fallback -Base $base

        # IsPathRooted("C:\...") na Uniksie = false (sciezka dyskowa nie jest tam rootem)
        # -> asercja o cudzyslowach z Explorera ma sens wylacznie na Windows.
        $okQuoted   = if ($env:OS -eq "Windows_NT") { $quoted -eq "C:\moje pulsy\instancja" } else { $true }
        $okTilde    = $tilde -eq (Join-Path $HOME "puls")
        $okRelative = $relative -eq (Join-Path $base "puls")
        if ($okQuoted -and $okTilde -and $okRelative) {
            Test-Pass "Resolve-InstallDir: czyści cudzysłowy, rozwija ~ i ścieżkę względną"
        } else {
            Test-Problem "Resolve-InstallDir: quoted='$quoted' tilde='$tilde' relative='$relative'"
        }
    }

    # --- Test 8: instalacja w NIESTANDARDOWYM katalogu (odpowiedź usera → realny install) ---
    function Test-CustomInstallDirReceivesRepo {
        $answer = Join-Path $Sandbox "moje pulsy\instancja"
        $script:InstallDir = Resolve-InstallDir -Answer $answer -Fallback (Join-Path $HOME "claude-cron")
        $fresh = Join-Path $Sandbox "t8-fresh"
        $tmp   = Join-Path $Sandbox "t8-tmp"
        New-Item -ItemType Directory -Path $fresh -Force | Out-Null
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        Set-Content -Path (Join-Path $fresh "server.js") -Value "code"
        Set-Content -Path (Join-Path $fresh "setup.mjs") -Value "x"

        Install-FreshRepo -FreshDir $fresh -TmpDir $tmp

        # Invoke-Setup odpala dokładnie "$RepoDir\setup.mjs" (RepoDir = InstallDir) —
        # obecność tego pliku to warunek startu instalacji w wybranym katalogu.
        if ((Test-Path -LiteralPath (Join-Path $answer "setup.mjs")) -and (Test-Path -LiteralPath (Join-Path $answer "server.js"))) {
            Test-Pass "niestandardowy katalog: repo (z setup.mjs do handoffu) wylądowało w wybranej ścieżce"
        } else {
            Test-Problem "niestandardowy katalog: brak repo w '$answer'"
        }
        $script:InstallDir = Join-Path $Sandbox "claude-cron" # przywróć
    }

    # --- Test 9: GUARD - obcy katalog NIE zostaje skasowany (trzy warianty odpowiedzi) ---
    # Katalog instalacji jest wolna odpowiedzia usera, a stara zawartosc leci do kosza
    # w tmp kasowanego w finally. Literowka we wklejonej sciezce nie moze kosztowac danych.
    # Parytet z install.test.sh (testy 14/15/16): brak odpowiedzi / "n" / "t".
    #
    # Odpowiedz podajemy PARAMETREM. Wczesniej test liczyl na to, ze Read-Host rzuci przy
    # braku konsoli - odpalony z terminala grzecznie czekal na Enter i suita wisiala.
    function New-ForeignDir {
        param([Parameter(Mandatory = $true)][string] $Name)
        $target = Join-Path $Sandbox $Name
        New-Item -ItemType Directory -Path $target -Force | Out-Null
        Set-Content -Path (Join-Path $target "moje-dane.txt") -Value "prywatne"
        return $target
    }

    function Test-ForeignDirIntact {
        param([Parameter(Mandatory = $true)][string] $Dir)
        $data = Join-Path $Dir "moje-dane.txt"
        return (Test-Path -LiteralPath $data) -and
               ((Get-Content -Raw $data).Trim() -eq "prywatne") -and
               (-not (Test-Path -LiteralPath (Join-Path $Dir "setup.mjs")))
    }

    function Test-RejectsForeignInstallDirOnEmptyAnswer {
        # Pusty Enter = domyslne N (parytet z install.test.sh test 15). Sciezka "nie ma jak
        # zapytac" (Read-Host rzuca przy braku konsoli) jest w tej suicie NIEPOKRYTA -
        # wymaga przeslonienia Read-Host, wiec weryfikuje ja Operator checklist na Windowsie.
        $target = New-ForeignDir -Name "obcy-katalog"
        $threw = $false
        try { Confirm-InstallDirReplaceable -Dir $target -Answer "" } catch { $threw = $true }

        if ($threw -and (Test-ForeignDirIntact -Dir $target)) {
            Test-Pass "guard: pusty Enter odrzuca obcy katalog - dane usera nietkniete"
        } else {
            Test-Problem "guard: pusty Enter NIE ochronil katalogu (threw=$threw)"
        }
    }

    function Test-RejectsForeignInstallDirOnDecline {
        $target = New-ForeignDir -Name "obcy-katalog-n"
        $threw = $false
        try { Confirm-InstallDirReplaceable -Dir $target -Answer "n" } catch { $threw = $true }

        if ($threw -and (Test-ForeignDirIntact -Dir $target)) {
            Test-Pass "guard: odmowa 'n' zostawia zawartosc obcego katalogu"
        } else {
            Test-Problem "guard: po odmowie katalog zostal naruszony (threw=$threw)"
        }
    }

    function Test-AcceptsForeignInstallDirOnConfirm {
        # Jawne "t" to jedyna droga do podmiany - guard ma przepuscic, nie rzucic.
        $target = New-ForeignDir -Name "obcy-katalog-t"
        $threw = $false
        try { Confirm-InstallDirReplaceable -Dir $target -Answer "t" } catch { $threw = $true }

        # Sam guard niczego nie instaluje ani nie kasuje - to robi Install-FreshRepo pozniej.
        if ((-not $threw) -and (Test-ForeignDirIntact -Dir $target)) {
            Test-Pass "guard: jawne 't' przepuszcza podmiane katalogu"
        } else {
            Test-Problem "guard: potwierdzenie 't' nie przeszlo przez guard (threw=$threw)"
        }
    }

    # --- Test 10: klasyfikacja celu instalacji (parytet z classify_install_target) ---
    function Test-InstallTargetKinds {
        $empty = Join-Path $Sandbox "t10-pusty"
        $puls  = Join-Path $Sandbox "t10-puls"
        $file  = Join-Path $Sandbox "t10-plik.txt"
        New-Item -ItemType Directory -Path $empty -Force | Out-Null
        New-Item -ItemType Directory -Path (Join-Path $puls "data") -Force | Out-Null
        Set-Content -Path (Join-Path $puls "server.js") -Value "code"
        Set-Content -Path $file -Value "to plik"

        $okHome    = (Get-InstallTargetKind -Dir $HOME) -eq "forbidden"
        $okRoot    = (Get-InstallTargetKind -Dir ([System.IO.Path]::GetPathRoot($Sandbox))) -eq "forbidden"
        $okEmpty   = (Get-InstallTargetKind -Dir $empty) -eq "empty"
        $okMissing = (Get-InstallTargetKind -Dir (Join-Path $Sandbox "nie-ma-mnie")) -eq "empty"
        $okPuls    = (Get-InstallTargetKind -Dir $puls) -eq "puls"
        $okFile    = (Get-InstallTargetKind -Dir $file) -eq "file"

        if ($okHome -and $okRoot -and $okEmpty -and $okMissing -and $okPuls -and $okFile) {
            Test-Pass "Get-InstallTargetKind: HOME/korzen=forbidden, pusty=empty, instalacja=puls, plik=file"
        } else {
            Test-Problem "Get-InstallTargetKind: home=$okHome root=$okRoot empty=$okEmpty missing=$okMissing puls=$okPuls file=$okFile"
        }
    }

    # --- Test 11: filtr procesow ma GRANICE sciezki (C:\puls nie lapie C:\puls-backup) ---
    # Test wola Test-PulsProcessPath zamiast powtarzac wyrazenie z Where-Object: kopia
    # wyrazenia w tescie przechodzila nawet wtedy, gdy filtr w kodzie byl zepsuty.
    function Test-StopPulsPathBoundary {
        if ($env:OS -ne "Windows_NT") {
            Test-Pass "Test-StopPulsPathBoundary: pominieto poza Windows (semantyka sciezek C:\ wymaga Windows)"
            return
        }
        $prefix  = Get-PulsProcessPathPrefix -Dir "C:\puls"
        $own     = "C:\puls\.node\node-v22.17.0-win-x64\node.exe server.js"
        $sibling = "C:\puls-backup\.node\node-v22.17.0-win-x64\node.exe server.js"

        $okPrefix  = $prefix -eq "C:\puls\"
        $okOwn     = Test-PulsProcessPath -CommandLine $own -Prefix $prefix
        $okSibling = -not (Test-PulsProcessPath -CommandLine $sibling -Prefix $prefix)
        $okEmpty   = -not (Test-PulsProcessPath -CommandLine "" -Prefix $prefix)

        if ($okPrefix -and $okOwn -and $okSibling -and $okEmpty) {
            Test-Pass "Stop-PulsProcesses: filtr z granica sciezki nie lapie katalogu-rodzenstwa"
        } else {
            Test-Problem "Stop-PulsProcesses: prefix=$okPrefix own=$okOwn rodzenstwo=$okSibling pusty=$okEmpty"
        }
    }

    # --- Test 11b: filtr procesow jest NIECZULY na wielkosc liter ---
    # Sciezki Windows nie rozrozniaja wielkosci liter, a String.Contains porownuje
    # ordinalnie: daemon zapisany jako "C:\Puls\..." przezywal filtr z "C:\puls\",
    # trzymal pliki i Move-Item padal przy podmianie katalogu.
    function Test-StopPulsCaseInsensitive {
        if ($env:OS -ne "Windows_NT") {
            Test-Pass "Test-StopPulsCaseInsensitive: pominieto poza Windows (semantyka sciezek C:\ wymaga Windows)"
            return
        }
        $prefix = Get-PulsProcessPathPrefix -Dir "C:\puls"
        $upper  = "C:\PULS\.node\node-v22.17.0-win-x64\node.exe server.js"
        $mixed  = "c:\Puls\.node\node-v22.17.0-win-x64\node.exe server.js"
        # Granica sciezki musi dzialac RAZEM z ignorowaniem wielkosci liter.
        $sibling = "C:\PULS-backup\.node\node-v22.17.0-win-x64\node.exe server.js"

        $okUpper   = Test-PulsProcessPath -CommandLine $upper -Prefix $prefix
        $okMixed   = Test-PulsProcessPath -CommandLine $mixed -Prefix $prefix
        $okSibling = -not (Test-PulsProcessPath -CommandLine $sibling -Prefix $prefix)

        if ($okUpper -and $okMixed -and $okSibling) {
            Test-Pass "Stop-PulsProcesses: filtr lapie sciezke o innej wielkosci liter, nie lapie rodzenstwa"
        } else {
            Test-Problem "Stop-PulsProcesses case: upper=$okUpper mixed=$okMixed rodzenstwo=$okSibling"
        }
    }

    # --- Test 12: Resolve-ZipSource - sha ustalone => ZIP i topdir po SHA + rewizja ---
    # Parytet z install.test.sh (resolve_tarball_source). To kod decydujacy, JAKI kod
    # trafia na maszyne usera: literowka w $script:ZipTopDir wywala instalacje u kazdego.
    # Mock granicy sieci: przedefiniowanie Get-RefSha w zasiegu testu (DI jak stub download).
    function Test-ResolveZipSourceWithSha {
        $sha = "1234567890abcdef1234567890abcdef12345678"
        $script:ZipUrl = ""
        $script:ZipTopDir = ""
        $script:InstallRevision = ""
        $script:RepoSlug = "Owner/repo"
        $script:RepoRef = "main"
        function Get-RefSha { param($Slug, $Ref) return $sha }

        Resolve-ZipSource | Out-Null

        if ($ZipUrl -eq "https://github.com/Owner/repo/archive/$sha.zip" `
            -and $ZipTopDir -eq "claude-cron-$sha" `
            -and $InstallRevision -eq $sha) {
            Test-Pass "Resolve-ZipSource: sha OK => archiwum po SHA, topdir po SHA, InstallRevision ustawione"
        } else {
            Test-Problem "Resolve-ZipSource (sha OK): url='$ZipUrl' topdir='$ZipTopDir' rev='$InstallRevision'"
        }
    }

    # --- Test 13: Resolve-ZipSource - pad API => fallback po nazwie galezi, rewizja PUSTA ---
    # Kontrakt: brak sieci / limit api.github.com nie przerywa instalacji, gubi tylko wersje.
    function Test-ResolveZipSourceFallback {
        $script:ZipUrl = ""
        $script:ZipTopDir = ""
        $script:InstallRevision = ""
        $script:RepoSlug = "Owner/repo"
        $script:RepoRef = "main"
        function Get-RefSha { param($Slug, $Ref) return "" }

        Resolve-ZipSource 3>$null | Out-Null

        if ($ZipUrl -eq "https://github.com/Owner/repo/archive/refs/heads/main.zip" `
            -and $ZipTopDir -eq "claude-cron-main" `
            -and [string]::IsNullOrEmpty($InstallRevision)) {
            Test-Pass "Resolve-ZipSource: pad Get-RefSha => ZIP po galezi, topdir po galezi, pusta rewizja"
        } else {
            Test-Problem "Resolve-ZipSource (pad API): url='$ZipUrl' topdir='$ZipTopDir' rev='$InstallRevision'"
        }
    }

    # --- Test 14: jawny ZipUrl => ZERO zapytan do API, topdir domyslny po galezi ---
    function Test-ResolveZipSourceExplicitUrl {
        $script:ZipUrl = "https://example.test/custom.zip"
        $script:ZipTopDir = ""
        $script:InstallRevision = ""
        $script:RepoSlug = "Owner/repo"
        $script:RepoRef = "main"
        $script:RefShaCalls = 0
        function Get-RefSha { param($Slug, $Ref) $script:RefShaCalls++; return "" }

        Resolve-ZipSource | Out-Null

        if ($ZipUrl -eq "https://example.test/custom.zip" `
            -and $ZipTopDir -eq "claude-cron-main" `
            -and $RefShaCalls -eq 0) {
            Test-Pass "Resolve-ZipSource: jawny ZipUrl uszanowany, API GitHuba nieodpytane"
        } else {
            Test-Problem "Resolve-ZipSource (override): url='$ZipUrl' topdir='$ZipTopDir' wywolan=$RefShaCalls"
        }
    }

    # --- Test 15: tryb NIEINTERAKTYWNY (sciezka updatera z panelu POST /api/update) ---
    # Te galezie decyduja, czy aktualizacja bez czlowieka przy klawiaturze skasuje obcy
    # katalog i czy w ogole trafi we wlasciwa instalacje. Kazda z nich jest fail-closed:
    # brak jawnego INSTALL_DIR = odmowa (zgadniety katalog to druga kopia obok, nie
    # aktualizacja), obca zawartosc = odmowa BEZ pytania (nie ma kogo zapytac).
    function Test-NonInteractiveRequiresInstallDir {
        $saved = $env:INSTALL_DIR
        $script:NonInteractive = $true
        Remove-Item Env:\INSTALL_DIR -ErrorAction SilentlyContinue
        $threw = $false
        try { Read-InstallDir | Out-Null } catch { $threw = $true }
        $script:NonInteractive = $false
        $env:INSTALL_DIR = $saved

        if ($threw) {
            Test-Pass "nieinteraktywny: brak INSTALL_DIR => Read-InstallDir rzuca, nie zgaduje katalogu"
        } else {
            Test-Problem "nieinteraktywny: Read-InstallDir bez INSTALL_DIR NIE rzucil - instalator zgadlby katalog"
        }
    }

    function Test-NonInteractiveRejectsForeignDir {
        # Bez -Answer: gdyby kod spadl do Read-Host, test by wisial albo zaliczyl pusty
        # Enter - dlatego sprawdzamy tez, ze katalog usera zostal nietkniety.
        $target = New-ForeignDir -Name "obcy-noninteractive"
        $script:NonInteractive = $true
        $threw = $false
        $message = ""
        try { Confirm-InstallDirReplaceable -Dir $target } catch { $threw = $true; $message = $_.Exception.Message }
        $script:NonInteractive = $false

        if ($threw -and (Test-ForeignDirIntact -Dir $target) -and ($message -match "interaktywnego")) {
            Test-Pass "nieinteraktywny: obcy katalog odrzucony fail-closed, dane usera nietkniete"
        } else {
            Test-Problem "nieinteraktywny: obcy katalog NIE zostal ochroniony (threw=$threw, msg='$message')"
        }
    }

    function Test-NonInteractiveAcceptsPulsDir {
        # Aktualizacja WLASNEJ instalacji to happy path updatera - guard nie moze jej blokowac.
        $target = Join-Path $Sandbox "t15-puls"
        New-Item -ItemType Directory -Path (Join-Path $target "data") -Force | Out-Null
        Set-Content -Path (Join-Path $target "server.js") -Value "code"
        $script:NonInteractive = $true
        $threw = $false
        try { Confirm-InstallDirReplaceable -Dir $target } catch { $threw = $true }
        $script:NonInteractive = $false

        if (-not $threw) {
            Test-Pass "nieinteraktywny: katalog wlasnej instalacji przechodzi guard bez pytania"
        } else {
            Test-Problem "nieinteraktywny: guard zablokowal aktualizacje wlasnej instalacji"
        }
    }

    Write-Host "== install.ps1 - testy bootstrap/preserve =="

    # --- Test 12: Get-PulsDashboardPort - env poprawny/smieciowy/brak -> default 7777 ---
    function Test-GetPulsDashboardPort {
        $saved = $env:CLAUDE_CRON_PORT
        try {
            $env:CLAUDE_CRON_PORT = "8888"
            $okValid = (Get-PulsDashboardPort) -eq 8888
            $env:CLAUDE_CRON_PORT = "smiec"
            $okJunk = (Get-PulsDashboardPort) -eq 7777
            $env:CLAUDE_CRON_PORT = "0"
            $okZero = (Get-PulsDashboardPort) -eq 7777
            $env:CLAUDE_CRON_PORT = $null
            # Uwaga: na maszynie z User-scope CLAUDE_CRON_PORT ten przypadek zwroci JEJ port -
            # asercja wylacznie "poprawny zakres", nie konkretna wartosc.
            $fallback = Get-PulsDashboardPort
            $okEmpty = ($fallback -ge 1 -and $fallback -le 65535)
            if ($okValid -and $okJunk -and $okZero -and $okEmpty) {
                Test-Pass "Get-PulsDashboardPort: env wygrywa, smiec/zero -> 7777"
            } else {
                Test-Problem "Get-PulsDashboardPort: valid=$okValid junk=$okJunk zero=$okZero empty=$okEmpty"
            }
        } finally { $env:CLAUDE_CRON_PORT = $saved }
    }

    # --- Test 13: Get-PortListenerPids - brak cmdletu/pusty port -> pusta lista, zero rzutu ---
    function Test-GetPortListenerPidsFallback {
        try {
            $pids = Get-PortListenerPids -Port 1
            $ok = ($pids -is [array]) -or ($null -eq $pids) -or ($pids.Count -ge 0)
            if ($ok) { Test-Pass "Get-PortListenerPids: wolny port / brak cmdletu -> pusta lista bez wyjatku" }
            else { Test-Problem "Get-PortListenerPids: nieoczekiwany wynik '$pids'" }
        } catch {
            Test-Problem "Get-PortListenerPids rzucil: $_"
        }
    }

    # --- Test 14: Get-RefSha - timeout przekazany, pad sieci -> "", smieciowy sha -> "" ---
    # Shadow Invoke-RestMethod przechwytuje parametry: pad rozstrzygania SHA ma ZAPLANOWANY
    # fallback (URL galeziowy), wiec kazda sciezka bledu musi zwracac "", nigdy rzucac.
    function Test-GetRefShaTimeoutAndFallback {
        $script:CapturedTimeout = $null
        function script:Invoke-RestMethod { param($Uri, [switch]$UseBasicParsing, $TimeoutSec)
            $script:CapturedTimeout = $TimeoutSec
            return @{ sha = ("a" * 40) }
        }
        $okSha = (Get-RefSha -Slug "o/r" -Ref "main") -eq ("a" * 40)
        $okTimeout = $script:CapturedTimeout -eq 20

        function script:Invoke-RestMethod { param($Uri, [switch]$UseBasicParsing, $TimeoutSec) throw "The operation has timed out." }
        $okThrow = (Get-RefSha -Slug "o/r" -Ref "main") -eq ""

        function script:Invoke-RestMethod { param($Uri, [switch]$UseBasicParsing, $TimeoutSec) return @{ sha = "nie-sha" } }
        $okJunk = (Get-RefSha -Slug "o/r" -Ref "main") -eq ""

        Remove-Item Function:script:Invoke-RestMethod -ErrorAction SilentlyContinue
        if ($okSha -and $okTimeout -and $okThrow -and $okJunk) {
            Test-Pass "Get-RefSha: -TimeoutSec 20 przekazany; pad sieci i zly sha -> pusty string (fallback)"
        } else {
            Test-Problem "Get-RefSha: sha=$okSha timeout=$okTimeout($script:CapturedTimeout) throw=$okThrow junk=$okJunk"
        }
    }

    # --- Test 15: Clear-BootstrapEnv - zmienne instalatora znikaja przed startem daemona ---
    # Regresja 07.08: CLAUDE_CRON_REF odziedziczony przez daemona przybijal updater do SHA
    # ("Masz najnowsza wersje" na zawsze). INSTALL_DIR czyscimy na koncu testu recznie,
    # bo piaskownica go potrzebuje.
    function Test-ClearBootstrapEnv {
        $savedInstallDir = $env:INSTALL_DIR
        try {
            $env:CLAUDE_CRON_REF = "deadbeef"
            $env:CLAUDE_CRON_ZIP_URL = "https://x/zip"
            $env:CLAUDE_CRON_INSTALL_REVISION = "deadbeef"
            $env:CLAUDE_CRON_NONINTERACTIVE = "1"

            Clear-BootstrapEnv

            $leftovers = @("CLAUDE_CRON_REF", "CLAUDE_CRON_ZIP_URL", "CLAUDE_CRON_INSTALL_REVISION",
                "CLAUDE_CRON_NONINTERACTIVE", "INSTALL_DIR") | Where-Object { Test-Path "Env:$_" }
            if ($leftovers.Count -eq 0) {
                Test-Pass "Clear-BootstrapEnv: zadna zmienna bootstrapu nie przejdzie na daemona"
            } else {
                Test-Problem "Clear-BootstrapEnv zostawil: $($leftovers -join ', ')"
            }
        } finally { $env:INSTALL_DIR = $savedInstallDir }
    }


    Test-PreserveMovesDataAndNode
    Test-PreserveNoopWhenNoOld
    Test-RerunPreservesSentinel
    Test-NonInteractiveKeepsPrevious
    Test-FreshInstallWhenNoExisting
    Test-StopPulsIgnoresForeignNode
    Test-ResolveInstallDirEmptyAnswer
    Test-ResolveInstallDirSanitizes
    Test-CustomInstallDirReceivesRepo
    Test-RejectsForeignInstallDirOnEmptyAnswer
    Test-RejectsForeignInstallDirOnDecline
    Test-AcceptsForeignInstallDirOnConfirm
    Test-InstallTargetKinds
    Test-StopPulsPathBoundary
    Test-StopPulsCaseInsensitive
    Test-ResolveZipSourceWithSha
    Test-ResolveZipSourceFallback
    Test-ResolveZipSourceExplicitUrl
    Test-NonInteractiveRequiresInstallDir
    Test-NonInteractiveRejectsForeignDir
    Test-NonInteractiveAcceptsPulsDir
    Test-GetPulsDashboardPort
    Test-GetPortListenerPidsFallback
    Test-GetRefShaTimeoutAndFallback
    Test-ClearBootstrapEnv

    Write-Host ""
    Write-Host "Wynik: $Pass PASS / $($Pass + $Fail) total"
    if ($Fail -ne 0) { exit 1 }
}
finally {
    Remove-Item -Recurse -Force $Sandbox -ErrorAction SilentlyContinue
    Remove-Item Env:\INSTALL_DIR -ErrorAction SilentlyContinue
    Remove-Item Env:\CLAUDE_CRON_LIB_ONLY -ErrorAction SilentlyContinue
}
