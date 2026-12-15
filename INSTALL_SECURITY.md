# GOD-X Installer Security & Verification Model

This document details the integrity checks, permission safeguards, runtime boundaries, and operational guarantees enforced across `install.ps1`, `install.sh`, and `src/cli/universalInstaller.ts`.

---

## 1. Download & Release Integrity Verification

- **SHA-256 verification before extraction:** Whenever GOD-X is installed or updated from an archive (`--archive` / `--archive-url` / `-ArchivePath` / `-ArchiveUrl`), the installer requires a matching SHA-256 manifest (`SHA256SUMS` or JSON manifest) or explicit 64-character SHA-256 digest.
- **Fail-closed behavior:** Missing manifests, missing entries, malformed digests, path traversal keys (`../`), or hash mismatches abort installation immediately before any file is extracted or executed.
- **HTTPS-only remote fetches:** Non-HTTPS remote URLs are rejected outright.
- **Isolated temporary directories:** Archives are downloaded and checked inside per-user isolated temp directories (`mktemp -d` + `chmod 700` on Linux/macOS; GUID per-user temp path on Windows) and cleaned up automatically via `trap` / `finally`.
- **No fabricated release metadata:** Neither script invents fake GitHub release URLs, tags, checksums, or signing keys.

---

## 2. Secret Protection & File Permissions

- **Restrictive `.env` permissions:**
  - **Linux & macOS:** `chmod 600 .env` (owner read/write only).
  - **Windows:** `icacls .env /inheritance:r /grant:r "<current-user>:(R,W)"`.
- **Existing configuration preservation:** Re-running the installer or applying updates never overwrites existing `.env` secrets. `runSafeUpdate()` explicitly rejects any manifest attempting to overwrite `.env` or `.env.*`.
- **Log and audit redaction:** All diagnostic logs (`godx-server.log`) and audit records (`install-audit.jsonl`) pass through `redactSecrets()` so API keys (`GEMINI_API_KEY`, `AIza...`), Bearer tokens, and private keys are masked as `[REDACTED]`.

---

## 3. Loopback-First Network Default

- GOD-X defaults to `HOST=127.0.0.1` and `PORT=3000`.
- Attempting to configure `HOST=0.0.0.0` or `HOST=::` through the automated installer is blocked so the platform is never exposed publicly without an authenticated TLS reverse proxy.
- `godx install` and `godx start` never report `READY` until live health verification succeeds against `/api/health`.

---

## 4. Privilege & Runtime Boundaries

- **No silent privilege escalation:** User-space installation works without `sudo` or Administrator privileges. Writing a `systemd` service unit requires explicit `--install-service` plus `--approve-privileged` (or interactive approval) and generates a hardened unit (`NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `Environment=HOST=127.0.0.1`).
- **No silent runtime upgrades/downgrades:** If host Node.js is outside the verified dependency range (`>= 22.13.0 < 25.0.0`), the installer prints manual installation instructions rather than mutating global system runtimes.
- **Lockfile integrity:** `bun.lock` is preserved (`npm install --no-package-lock`); no unauthorized `package-lock.json` is generated and `package.json` dependencies are untouched.
- **Policy-gated repair:** `godx repair` uses Phase 2 `RemediationExecutor` and `RepairPolicyEngine` — strictly typed allowlisted actions only, zero free-form AI shell command execution, and approval gates for medium/high-risk changes.
- **ARTEX isolation:** ARTEX remains disabled (`GOD_ARTEX_ENABLED="false"`) and untouched throughout installation, update, repair, and uninstall.
