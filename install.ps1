<#
.SYNOPSIS
    GOD-X Universal Installer Bootstrap for Windows 10 & Windows 11 (PowerShell).

.DESCRIPTION
    Safely validates Windows environment prerequisites, verifies release archive integrity
    with SHA-256 before extraction, preserves bun.lock, secures .env file permissions to the
    current user account, and hands off final 8-step initialization and health verification to
    the native GOD-X CLI (`node bin/godx.mjs install`).

    Safety guarantees:
    - Never silently installs, upgrades, or downgrades host Node.js or Python.
    - Never extracts or executes unverified downloads (requires a real SHA-256 manifest or digest).
    - Never exposes GOD-X publicly by default (binds to 127.0.0.1:3000).
    - Never installs privileged services without explicit user approval.
    - Never modifies ARTEX or deletes/regenerates bun.lock.

.EXAMPLE
    # Run directly inside a cloned or extracted GOD-X repository:
    .\install.ps1

.EXAMPLE
    # Install from a verified local archive + SHA-256 manifest:
    .\install.ps1 -ArchivePath .\godx-release.tar.gz -ManifestPath .\SHA256SUMS -InstallDir "$env:USERPROFILE\god-x"

.EXAMPLE
    # Server deployment mode (without auto-launching a browser):
    .\install.ps1 -Mode server -NoBrowser
#>

[CmdletBinding()]
param(
    [ValidateSet("laptop", "server", "development")]
    [string]$Mode = "laptop",

    [string]$InstallDir = "",

    [string]$SourceDir = "",

    [string]$ArchivePath = "",

    [string]$ArchiveUrl = "",

    [string]$ManifestPath = "",

    [string]$ManifestUrl = "",

    [string]$ExpectedSha256 = "",

    [switch]$InstallService,

    [switch]$ApprovePrivileged,

    [switch]$SkipDeps,

    [switch]$NoStart,

    [switch]$NoBrowser,

    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Show-Usage {
    Write-Host ""
    Write-Host "GOD-X Universal Installer (Windows 10/11 PowerShell)" -ForegroundColor Cyan
    Write-Host "=====================================================" -ForegroundColor DarkCyan
    Write-Host ""
    Write-Host "Usage:"
    Write-Host "  .\install.ps1 [options]"
    Write-Host ""
    Write-Host "Options:"
    Write-Host "  -Mode <laptop|server|development>   Install profile (default: laptop)"
    Write-Host "  -InstallDir <path>                  Target directory (default: current repo or %USERPROFILE%\god-x)"
    Write-Host "  -SourceDir <path>                   Existing local GOD-X source directory"
    Write-Host "  -ArchivePath <path>                 Local .zip or .tar.gz release archive"
    Write-Host "  -ArchiveUrl <url>                   HTTPS URL to a published release archive (requires manifest or -ExpectedSha256)"
    Write-Host "  -ManifestPath <path>                Local SHA-256 manifest (JSON or SHA256SUMS)"
    Write-Host "  -ManifestUrl <url>                  HTTPS URL to a SHA-256 manifest (JSON or SHA256SUMS)"
    Write-Host "  -ExpectedSha256 <hex>               Expected 64-character SHA-256 hex digest for the archive"
    Write-Host "  -InstallService                     Generate a Windows service setup plan (requires -ApprovePrivileged)"
    Write-Host "  -ApprovePrivileged                  Explicitly approve privileged service registration steps"
    Write-Host "  -SkipDeps                           Skip dependency installation step"
    Write-Host "  -NoStart                            Install and verify build without starting the server"
    Write-Host "  -NoBrowser                          Start server without opening the default browser"
    Write-Host "  -Help                               Show this help text"
    Write-Host ""
    Write-Host "Supported Runtime Requirements:"
    Write-Host "  OS:      Windows 10 (build 19041+) or Windows 11 (x64 / arm64)"
    Write-Host "  Node.js: >= 22.13.0 and < 25.0.0 (Node.js 22 LTS or 24 LTS)"
    Write-Host "  Python:  Optional (3.10 - 3.13 for Sentinel Agent)"
    Write-Host ""
}

if ($Help) {
    Show-Usage
    exit 0
}

function Write-Step {
    param([string]$Message)
    Write-Host "[GOD-X] $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "  [OK]   $Message" -ForegroundColor Green
}

function Write-WarnLine {
    param([string]$Message)
    Write-Host "  [WARN] $Message" -ForegroundColor Yellow
}

function Write-Fail {
    param(
        [string]$Summary,
        [string]$Cause,
        [string]$Recovery
    )
    Write-Host ""
    Write-Host "GOD-X installation stopped safely." -ForegroundColor Red
    Write-Host "  What failed:   $Summary" -ForegroundColor Red
    Write-Host "  Probable cause: $Cause" -ForegroundColor Yellow
    Write-Host "  Safe recovery:  $Recovery" -ForegroundColor Cyan
    Write-Host ""
}

function Test-IsGodxRepo {
    param([string]$CandidateDir)
    if ([string]::IsNullOrWhiteSpace($CandidateDir)) { return $false }
    if (-not (Test-Path -LiteralPath $CandidateDir -PathType Container)) { return $false }
    $pkg = Join-Path $CandidateDir "package.json"
    $bin = Join-Path $CandidateDir "bin\godx.mjs"
    return (Test-Path -LiteralPath $pkg -PathType Leaf) -and (Test-Path -LiteralPath $bin -PathType Leaf)
}

function Parse-SemVer {
    param([string]$Raw)
    if ($Raw -match '(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?') {
        return @{
            Major      = [int]$Matches[1]
            Minor      = [int]$Matches[2]
            Patch      = [int]$Matches[3]
            Prerelease = [string]$Matches[4]
        }
    }
    return $null
}

function Resolve-ExpectedSha256FromManifest {
    param(
        [string]$ManifestFilePath,
        [string]$ArchiveFileName
    )
    $raw = Get-Content -LiteralPath $ManifestFilePath -Raw -Encoding UTF8
    $trimmed = $raw.Trim()

    # JSON manifest format (e.g. archive.sha256, sha256, or files[] array)
    if ($trimmed.StartsWith("{")) {
        $parsed = $trimmed | ConvertFrom-Json
        if ($parsed.PSObject.Properties.Name -contains "archive" -and $null -ne $parsed.archive) {
            if ($parsed.archive.PSObject.Properties.Name -contains "sha256" -and $parsed.archive.sha256) {
                return ([string]$parsed.archive.sha256).Trim().ToLowerInvariant()
            }
        }
        if ($parsed.PSObject.Properties.Name -contains "sha256" -and $parsed.sha256) {
            return ([string]$parsed.sha256).Trim().ToLowerInvariant()
        }
        if ($parsed.PSObject.Properties.Name -contains "files" -and $parsed.files) {
            foreach ($entry in $parsed.files) {
                if ($entry.path -eq $ArchiveFileName -or (Split-Path -Leaf $entry.path) -eq $ArchiveFileName) {
                    if ($entry.sha256) {
                        return ([string]$entry.sha256).Trim().ToLowerInvariant()
                    }
                }
            }
        }
        return $null
    }

    # SHA256SUMS line format: <64-hex>  <filename>
    foreach ($line in ($raw -split "`r?`n")) {
        $clean = $line.Trim()
        if ([string]::IsNullOrWhiteSpace($clean) -or $clean.StartsWith("#")) { continue }
        if ($clean -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
            $hash = $Matches[1].ToLowerInvariant()
            $file = $Matches[2].Trim()
            if ($file -eq $ArchiveFileName -or (Split-Path -Leaf $file) -eq $ArchiveFileName) {
                return $hash
            }
        }
    }
    return $null
}

function Set-RestrictedEnvAcl {
    param([string]$EnvPath)
    if (-not (Test-Path -LiteralPath $EnvPath -PathType Leaf)) { return }
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    try {
        & icacls.exe $EnvPath /inheritance:r /grant:r "${currentUser}:(R,W)" | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Ok "Restricted .env permissions to current user ($currentUser)."
        } else {
            Write-WarnLine "Could not tighten .env ACL automatically (icacls exit code $LASTEXITCODE)."
        }
    } catch {
        Write-WarnLine "Could not invoke icacls on .env: $($_.Exception.Message)"
    }
}

$tempDir = $null

try {
    Write-Host ""
    Write-Host "  ██████╗  ██████╗ ██████╗        ██╗  ██╗" -ForegroundColor Cyan
    Write-Host " ██╔════╝ ██╔═══██╗██╔══██╗       ╚██╗██╔╝" -ForegroundColor Cyan
    Write-Host " ██║  ███╗██║   ██║██║  ██║█████╗  ╚███╔╝ " -ForegroundColor Cyan
    Write-Host " ██║   ██║██║   ██║██║  ██║╚════╝  ██╔██╗ " -ForegroundColor Cyan
    Write-Host " ╚██████╔╝╚██████╔╝██████╔╝       ██╔╝ ██╗" -ForegroundColor Cyan
    Write-Host "  ╚═════╝  ╚═════╝ ╚═════╝        ╚═╝  ╚═╝" -ForegroundColor Cyan
    Write-Host "  Universal Installer Bootstrap (Windows) — Mode: $Mode" -ForegroundColor DarkCyan
    Write-Host ""

    # 1. Operating System & CPU Architecture Check
    Write-Step "Checking Windows platform and architecture..."
    $osInfo = [System.Environment]::OSVersion.Version
    if ($osInfo.Major -lt 10) {
        Write-Fail `
            -Summary "Unsupported Windows version ($($osInfo.ToString()))." `
            -Cause "GOD-X requires Windows 10 (build 19041+) or Windows 11." `
            -Recovery "Upgrade to Windows 10 20H1+ or Windows 11 before installing GOD-X."
        exit 1
    }
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($arch -notin @("AMD64", "ARM64")) {
        Write-Fail `
            -Summary "Unsupported CPU architecture ($arch)." `
            -Cause "GOD-X supports 64-bit Windows on x64 (AMD64) and ARM64." `
            -Recovery "Run GOD-X on a 64-bit Windows 10/11 system."
        exit 1
    }
    Write-Ok "Windows $($osInfo.Major).$($osInfo.Minor) (build $($osInfo.Build)) — $arch"

    # 2. Runtime Compatibility Check (Never silently install/upgrade Node or Python)
    Write-Step "Checking Node.js, package manager, and optional Python..."
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    }
    if (-not $nodeCmd) {
        Write-Fail `
            -Summary "Node.js was not found on PATH." `
            -Cause "GOD-X requires Node.js >= 22.13.0 and < 25.0.0 (22 LTS or 24 LTS). This installer will not silently modify your system runtimes." `
            -Recovery "Install Node.js 22 LTS from https://nodejs.org/ (or run: winget install OpenJS.NodeJS.LTS), open a new PowerShell window, and re-run .\install.ps1."
        exit 1
    }

    $nodeVersionRaw = (& $nodeCmd.Source --version 2>&1).Trim()
    $nodeSemVer = Parse-SemVer $nodeVersionRaw
    if (-not $nodeSemVer) {
        Write-Fail `
            -Summary "Could not parse Node.js version ($nodeVersionRaw)." `
            -Cause "Unexpected output from node --version." `
            -Recovery "Verify your Node.js installation and ensure Node.js 22.13+ LTS is on PATH."
        exit 1
    }

    $isTooOld = ($nodeSemVer.Major -lt 22) -or ($nodeSemVer.Major -eq 22 -and $nodeSemVer.Minor -lt 13)
    if ($isTooOld) {
        Write-Fail `
            -Summary "Unsupported Node.js version $nodeVersionRaw." `
            -Cause "GOD-X dependencies require Node.js >= 22.13.0 and < 25.0.0. Existing host runtimes are never overwritten automatically." `
            -Recovery "Install Node.js 22 LTS (recommended: 22.14+ LTS) via https://nodejs.org/ or nvm-windows, then re-run .\install.ps1."
        exit 1
    }
    if ($nodeSemVer.Major -ge 25 -or -not [string]::IsNullOrWhiteSpace($nodeSemVer.Prerelease)) {
        Write-WarnLine "Detected Node.js $nodeVersionRaw (outside tested LTS range >=22.13.0 <25.0.0). Proceeding with caution."
    } else {
        Write-Ok "Node.js $nodeVersionRaw (supported LTS range >=22.13.0 <25.0.0)"
    }

    $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCmd) {
        $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    }
    if (-not $npmCmd) {
        Write-Fail `
            -Summary "npm CLI (npm.cmd) was not found on PATH." `
            -Cause "npm is required to install dependencies when bun is not used." `
            -Recovery "Reinstall Node.js 22 LTS from https://nodejs.org/ (which bundles npm.cmd) and open a new PowerShell window."
        exit 1
    }
    $npmVersionRaw = (& $npmCmd.Source --version 2>&1).Trim()
    Write-Ok "npm $npmVersionRaw ($($npmCmd.Source))"

    $pythonCmd = Get-Command python.exe -ErrorAction SilentlyContinue
    if (-not $pythonCmd) { $pythonCmd = Get-Command py.exe -ErrorAction SilentlyContinue }
    if ($pythonCmd) {
        $pyVer = (& $pythonCmd.Source --version 2>&1).Trim()
        Write-Ok "Optional Python detected: $pyVer (Sentinel Agent tested with Python 3.10 - 3.13)"
    } else {
        Write-WarnLine "Optional Python not detected (not required for core GOD-X dashboard/server)."
    }

    # 3. Privilege Guardrail for Service Registration
    if ($InstallService -and -not $ApprovePrivileged) {
        Write-Fail `
            -Summary "Privileged service setup requires explicit approval." `
            -Cause "-InstallService was passed without -ApprovePrivileged." `
            -Recovery "Re-run with -InstallService -ApprovePrivileged if you want GOD-X to prepare service configuration, or omit -InstallService for a standard user-space installation."
        exit 1
    }

    # 4. Resolve Verified Source Directory or Verified Release Archive
    Write-Step "Locating verified GOD-X source..."
    $targetDir = ""
    $scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

    $useArchive = (-not [string]::IsNullOrWhiteSpace($ArchivePath)) -or (-not [string]::IsNullOrWhiteSpace($ArchiveUrl))

    if (-not $useArchive) {
        if (-not [string]::IsNullOrWhiteSpace($SourceDir) -and (Test-IsGodxRepo $SourceDir)) {
            $targetDir = (Resolve-Path -LiteralPath $SourceDir).Path
        } elseif (Test-IsGodxRepo $scriptRoot) {
            $targetDir = (Resolve-Path -LiteralPath $scriptRoot).Path
        } elseif (Test-IsGodxRepo (Get-Location).Path) {
            $targetDir = (Resolve-Path -LiteralPath (Get-Location).Path).Path
        } elseif (-not [string]::IsNullOrWhiteSpace($InstallDir) -and (Test-IsGodxRepo $InstallDir)) {
            $targetDir = (Resolve-Path -LiteralPath $InstallDir).Path
        } else {
            Write-Fail `
                -Summary "No verified local GOD-X repository or verified release archive was provided." `
                -Cause "This bootstrap script never downloads unverified code or invents unverified release URLs/checksums." `
                -Recovery "Either clone the repository (git clone https://github.com/DIVYANSH327/God-ai-.git && cd God-ai- && .\install.ps1) OR pass -ArchivePath <file> -ManifestPath <SHA256SUMS|manifest.json> (or -ArchiveUrl + -ManifestUrl)."
            exit 1
        }
        Write-Ok "Using verified local GOD-X directory: $targetDir"
    } else {
        if ([string]::IsNullOrWhiteSpace($InstallDir)) {
            $InstallDir = Join-Path $env:USERPROFILE "god-x"
        }

        # Require a real SHA-256 verification source before downloading/extracting anything
        if ([string]::IsNullOrWhiteSpace($ManifestPath) -and [string]::IsNullOrWhiteSpace($ManifestUrl) -and [string]::IsNullOrWhiteSpace($ExpectedSha256)) {
            Write-Fail `
                -Summary "Archive integrity verification input is missing." `
                -Cause "Installing from an archive requires -ManifestPath, -ManifestUrl, or -ExpectedSha256 so SHA-256 can be verified before extraction." `
                -Recovery "Provide the published SHA-256 manifest via -ManifestPath or -ManifestUrl (or -ExpectedSha256 <64-hex>) and re-run."
            exit 1
        }

        $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("godx-install-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

        $resolvedArchive = ""
        if (-not [string]::IsNullOrWhiteSpace($ArchiveUrl)) {
            if (-not $ArchiveUrl.StartsWith("https://", [System.StringComparison]::OrdinalIgnoreCase)) {
                Write-Fail `
                    -Summary "Insecure archive URL rejected." `
                    -Cause "Remote archive downloads must use HTTPS." `
                    -Recovery "Use an https:// URL or a verified local -ArchivePath."
                exit 1
            }
            $archiveFileName = Split-Path -Leaf ([System.Uri]$ArchiveUrl).AbsolutePath
            if ([string]::IsNullOrWhiteSpace($archiveFileName)) { $archiveFileName = "godx-release.tar.gz" }
            $resolvedArchive = Join-Path $tempDir $archiveFileName
            Write-Step "Downloading archive over HTTPS to isolated temporary directory..."
            Invoke-WebRequest -Uri $ArchiveUrl -OutFile $resolvedArchive -UseBasicParsing
        } else {
            if (-not (Test-Path -LiteralPath $ArchivePath -PathType Leaf)) {
                Write-Fail `
                    -Summary "Archive file not found: $ArchivePath" `
                    -Cause "The specified -ArchivePath does not exist." `
                    -Recovery "Check the file path and re-run .\install.ps1."
                exit 1
            }
            $resolvedArchive = (Resolve-Path -LiteralPath $ArchivePath).Path
        }

        $expectedDigest = ""
        if (-not [string]::IsNullOrWhiteSpace($ExpectedSha256)) {
            $expectedDigest = $ExpectedSha256.Trim().ToLowerInvariant()
        } else {
            $resolvedManifest = ""
            if (-not [string]::IsNullOrWhiteSpace($ManifestUrl)) {
                if (-not $ManifestUrl.StartsWith("https://", [System.StringComparison]::OrdinalIgnoreCase)) {
                    Write-Fail `
                        -Summary "Insecure manifest URL rejected." `
                        -Cause "Remote checksum manifests must use HTTPS." `
                        -Recovery "Use an https:// manifest URL or a local -ManifestPath."
                    exit 1
                }
                $resolvedManifest = Join-Path $tempDir "manifest.sha256"
                Write-Step "Downloading SHA-256 manifest over HTTPS..."
                Invoke-WebRequest -Uri $ManifestUrl -OutFile $resolvedManifest -UseBasicParsing
            } else {
                if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
                    Write-Fail `
                        -Summary "Manifest file not found: $ManifestPath" `
                        -Cause "The specified -ManifestPath does not exist." `
                        -Recovery "Provide a valid SHA-256 manifest file and re-run."
                    exit 1
                }
                $resolvedManifest = (Resolve-Path -LiteralPath $ManifestPath).Path
            }
            $expectedDigest = Resolve-ExpectedSha256FromManifest -ManifestFilePath $resolvedManifest -ArchiveFileName (Split-Path -Leaf $resolvedArchive)
        }

        if ([string]::IsNullOrWhiteSpace($expectedDigest) -or $expectedDigest -notmatch '^[a-f0-9]{64}$') {
            Write-Fail `
                -Summary "Could not resolve a valid 64-character SHA-256 digest for $(Split-Path -Leaf $resolvedArchive)." `
                -Cause "The checksum manifest did not contain a matching SHA-256 entry." `
                -Recovery "Verify that the manifest matches the archive filename and re-run."
            exit 1
        }

        Write-Step "Verifying archive SHA-256 integrity before extraction..."
        $actualDigest = (Get-FileHash -LiteralPath $resolvedArchive -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualDigest -ne $expectedDigest) {
            Write-Fail `
                -Summary "SHA-256 integrity check FAILED for $(Split-Path -Leaf $resolvedArchive)." `
                -Cause "Expected $expectedDigest but computed $actualDigest. Extraction aborted for safety." `
                -Recovery "Re-download the archive and manifest from the official source and verify the checksum."
            exit 1
        }
        Write-Ok "SHA-256 verified: $actualDigest"

        $extractStaging = Join-Path $tempDir "extract"
        New-Item -ItemType Directory -Path $extractStaging -Force | Out-Null

        if ($resolvedArchive.EndsWith(".zip", [System.StringComparison]::OrdinalIgnoreCase)) {
            Expand-Archive -LiteralPath $resolvedArchive -DestinationPath $extractStaging -Force
        } else {
            $tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue
            if (-not $tarCmd) {
                Write-Fail `
                    -Summary "tar.exe is not available to extract .tar.gz archives." `
                    -Cause "Windows 10 build 17063+ includes bsdtar (tar.exe)." `
                    -Recovery "Use a .zip archive or ensure C:\Windows\System32\tar.exe is on PATH."
                exit 1
            }
            & $tarCmd.Source -xzf $resolvedArchive -C $extractStaging
            if ($LASTEXITCODE -ne 0) {
                Write-Fail `
                    -Summary "Archive extraction failed (tar exit code $LASTEXITCODE)." `
                    -Cause "The archive may be corrupted or use an unsupported compression format." `
                    -Recovery "Re-download the verified archive and re-run."
                exit 1
            }
        }

        $extractedRoot = $extractStaging
        if (-not (Test-IsGodxRepo $extractedRoot)) {
            $subDirs = @(Get-ChildItem -LiteralPath $extractStaging -Directory)
            if ($subDirs.Count -eq 1 -and (Test-IsGodxRepo $subDirs[0].FullName)) {
                $extractedRoot = $subDirs[0].FullName
            }
        }

        if (-not (Test-IsGodxRepo $extractedRoot)) {
            Write-Fail `
                -Summary "Extracted archive does not contain a valid GOD-X workspace (missing package.json or bin/godx.mjs)." `
                -Cause "Archive structure did not match expected GOD-X layout." `
                -Recovery "Ensure you are installing from an official GOD-X release archive."
            exit 1
        }

        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
        # Copy verified files while preserving any existing user .env file
        Get-ChildItem -LiteralPath $extractedRoot -Force | ForEach-Object {
            if ($_.Name -eq ".env" -and (Test-Path -LiteralPath (Join-Path $InstallDir ".env"))) {
                Write-Ok "Preserving existing .env configuration in $InstallDir"
                return
            }
            Copy-Item -LiteralPath $_.FullName -Destination $InstallDir -Recurse -Force
        }
        $targetDir = (Resolve-Path -LiteralPath $InstallDir).Path
        Write-Ok "Installed verified source into: $targetDir"
    }

    # 5. Free Disk Space Check (minimum 512 MB recommended)
    $driveName = (Split-Path -Qualifier $targetDir).TrimEnd(':')
    $psDrive = Get-PSDrive -Name $driveName -ErrorAction SilentlyContinue
    if ($psDrive -and $psDrive.Free -lt 536870912) {
        $freeMb = [math]::Round($psDrive.Free / 1MB)
        Write-WarnLine "Low disk space on drive ${driveName}: (${freeMb} MB free; 512 MB+ recommended)."
    }

    # 6. Delegate 8-Step Installation, Dependency Resolution (preserving bun.lock),
    #    Secure .env Setup, Build, and Health Verification to GOD-X CLI
    Write-Step "Launching GOD-X 8-step Universal Installer..."
    $cliEntry = Join-Path $targetDir "bin\godx.mjs"
    $cliArgs = @($cliEntry, "install", "--mode", $Mode)
    if ($SkipDeps) { $cliArgs += "--skip-deps" }
    if ($NoStart) { $cliArgs += "--no-start" }
    if ($NoBrowser) { $cliArgs += "--no-browser" }
    if ($InstallService) { $cliArgs += "--install-service" }
    if ($ApprovePrivileged) { $cliArgs += "--approve-privileged" }

    Push-Location -LiteralPath $targetDir
    try {
        & $nodeCmd.Source @cliArgs
        $cliExit = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    # Tighten .env ACL to current user even if .env was created during CLI install
    Set-RestrictedEnvAcl -EnvPath (Join-Path $targetDir ".env")

    if ($cliExit -ne 0) {
        Write-Fail `
            -Summary "GOD-X CLI installer exited with code $cliExit." `
            -Cause "One of the installation or verification checks failed (details printed above)." `
            -Recovery "Run 'node bin\godx.mjs doctor' inside $targetDir to diagnose and retry."
        exit $cliExit
    }

    Write-Host ""
    Write-Ok "GOD-X Windows bootstrap completed cleanly."
    Write-Host "  Daily commands inside ${targetDir}:" -ForegroundColor Cyan
    Write-Host "    godx doctor            # Verify system and health"
    Write-Host "    godx start             # Start GOD-X (http://127.0.0.1:3000)"
    Write-Host "    godx start --foreground # Run with live terminal logs"
    Write-Host "    godx status            # Check server status"
    Write-Host "    godx stop              # Stop server cleanly"
    Write-Host "    godx logs              # Inspect runtime logs"
    Write-Host ""
    exit 0
} finally {
    if ($tempDir -and (Test-Path -LiteralPath $tempDir)) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
