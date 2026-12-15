# Installing GOD-X on Windows 10 & Windows 11

This guide covers clean installation of GOD-X on **Windows 10 (build 19041+)** and **Windows 11** (`x64` and `ARM64`) using PowerShell or Command Prompt.

---

## 1. Prerequisites

1. **Install Node.js 22 LTS** (`>= 22.13.0` and `< 25.0.0`):
   - Download from [https://nodejs.org/](https://nodejs.org/), **or** install via `winget`:
     ```powershell
     winget install OpenJS.NodeJS.LTS
     ```
   - Open a **new** PowerShell window and verify:
     ```powershell
     node --version   # Expected: v22.13.0 or newer 22.x / 24.x LTS
     npm --version    # Expected: 10.x or 11.x
     ```
2. **Git for Windows** (if cloning from GitHub):
   ```powershell
   winget install Git.Git
   ```
3. *(Optional)* **Python 3.10 – 3.13** only if you plan to run the optional Sentinel Agent.

> **Important:** `install.ps1` will **never** silently install, upgrade, or downgrade Node.js or Python on your machine.

---

## 2. Standard Laptop Installation (Recommended)

Open PowerShell in the folder where you want GOD-X installed:

```powershell
git clone https://github.com/DIVYANSH327/God-ai-.git
cd God-ai-
.\install.ps1
```

If Windows PowerShell restricts local script execution, run with a single-command process bypass (does not weaken machine-wide policy):

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

### What `install.ps1` Does

1. Checks Windows 10/11 version and 64-bit CPU architecture (`AMD64` / `ARM64`).
2. Checks `node.exe` (`>=22.13.0 <25.0.0`) and `npm.cmd` (Windows-safe command resolution).
3. Runs the 8-step GOD-X Universal Installer (`node bin\godx.mjs install --mode laptop`), preserving `bun.lock` (`npm install --no-package-lock`).
4. Creates `.env` bound safely to `127.0.0.1:3000` (preserving any existing keys) and restricts `.env` NTFS permissions to your Windows user account via `icacls`.
5. Starts GOD-X and verifies real `HTTP 200` responses from `http://127.0.0.1:3000/api/health`.

---

## 3. Installing from a Verified Release Archive

If installing from a downloaded `.zip` or `.tar.gz` release archive, you **must** supply a matching SHA-256 manifest (`SHA256SUMS` or JSON manifest) or explicit 64-character SHA-256 hash:

```powershell
.\install.ps1 `
  -ArchivePath .\godx-release.tar.gz `
  -ManifestPath .\SHA256SUMS `
  -InstallDir "$env:USERPROFILE\god-x"
```

The script verifies `Get-FileHash -Algorithm SHA256` before extracting any file and aborts immediately if the checksum does not match.

---

## 4. Registering the `godx` Command Globally (Optional)

Inside your GOD-X directory:

```powershell
npm link
godx doctor
godx start
```

Or run directly without global linking:

```powershell
node bin\godx.mjs doctor
node bin\godx.mjs start --foreground
```

---

## 5. Windows Troubleshooting

- **First-time startup debugging:** Run `godx start --foreground --no-browser` to see live stdout/stderr directly in your terminal.
- **Inspect runtime logs:** Logs are stored in `%LOCALAPPDATA%\GOD-X\runtime\godx-server.log` (run `godx logs`).
- **Port 3000 already in use:** Re-run with a different local port:
  ```powershell
  node bin\godx.mjs install --port 3001
  ```
- **Node.js Alpha/Canary (e.g., Node 27 Alpha):** GOD-X displays a clear warning; switch to Node.js 22 LTS if native modules or startup behave unexpectedly.

---

## 6. Verification Disclosure

Windows PowerShell script syntax, `npm.cmd` resolution, and Windows platform detection were validated via static inspection and cross-platform automated unit tests on Linux x64. **Native execution on a live Windows 10/11 desktop host has not been executed from this build container** and should be confirmed on target Windows hardware.
