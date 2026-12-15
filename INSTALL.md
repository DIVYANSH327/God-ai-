# GOD-X Universal Installation Guide

Install, configure, start, diagnose, update, and remove **GOD-X** on Windows 10/11, Linux (Ubuntu, Debian, Fedora, RHEL, Arch, Alpine), macOS (Apple Silicon & Intel), and authorized Linux servers.

---

## 1. Requirements

| Component | Supported Version | Notes |
| --- | --- | --- |
| **Node.js** | `>= 22.13.0` and `< 25.0.0` (Node.js 22 LTS or 24 LTS) | Derived directly from repository dependencies. The installer never silently overwrites host Node.js. |
| **Package Manager** | `npm` (bundled with Node.js) or `bun` | `bun.lock` is preserved; `npm install --no-package-lock` is used by default. |
| **CPU Architecture** | `x64` (`x86_64`) or `arm64` (`aarch64`) | 32-bit architectures are rejected safely. |
| **Python (Optional)** | `3.10` – `3.13` | Only needed for the optional Python Sentinel Agent. Core GOD-X runs without Python. |
| **Disk / RAM** | 512 MB+ RAM, 250 MB+ free disk | Recommended 1 GB+ free disk for dependencies and build artifacts. |

---

## 2. Quick Start by Platform

### Windows 10 / 11 (PowerShell)

```powershell
git clone https://github.com/DIVYANSH327/God-ai-.git
cd God-ai-
.\install.ps1
```

> **Remote one-liner note:** Once `install.ps1` and a published release archive + SHA-256 manifest are committed and published on `main`, you can also verify and run it from PowerShell (see [INSTALL_WINDOWS.md](./INSTALL_WINDOWS.md)).

### Linux & macOS (Terminal)

```bash
git clone https://github.com/DIVYANSH327/God-ai-.git
cd God-ai-
./install.sh
```

> **Remote archive installation:** To install from a published `.tar.gz` archive, always pass a real SHA-256 manifest (`--manifest` or `--manifest-url`) or `--sha256 <64-hex>`. The installer refuses to extract unverified archives.

### Authorized Linux Server / VPS

```bash
git clone https://github.com/DIVYANSH327/God-ai-.git
cd God-ai-
./install.sh --mode server --no-browser
```

See [INSTALL_SERVER.md](./INSTALL_SERVER.md) for SSH tunnel access, hardened `systemd` setup, and reverse proxy guidance.

---

## 3. Install Modes

| Mode | Flag | Purpose |
| --- | --- | --- |
| **Laptop** (default) | `--mode laptop` | Personal Windows/Linux/macOS workstation. Configures `127.0.0.1:3000`, checks dependencies, verifies `/api/health`. |
| **Server** | `--mode server` | Authorized headless Linux/VPS deployment. Keeps `127.0.0.1:3000` loopback-first and requires explicit `--approve-privileged` before writing any `systemd` unit. |
| **Development** | `--mode development` | Local contributor setup with test/lint/build command summary. |

---

## 4. Daily GOD-X Commands

After installing (and optionally linking the CLI globally with `npm link` inside the repo, or running via `node bin/godx.mjs <command>`):

```bash
godx install             # Run the 8-step verified installation workflow
godx doctor              # Verify Node.js, npm, dependencies, .env, port, and health route
godx start               # Start GOD-X locally (http://127.0.0.1:3000) and verify health
godx start --foreground  # Start with live terminal logs (recommended for first-time debugging)
godx status              # Show server PID, uptime, and live /api/health status
godx stop                # Stop the running server cleanly
godx restart             # Restart and re-verify health
godx logs                # View redacted runtime and startup logs
godx repair              # Run Phase 2 Server Intelligence diagnostics (read-only by default)
godx update              # Update safely from a SHA-256-verified source with automatic rollback
godx version             # Show installed version, supported runtime range, and lockfile strategy
godx uninstall           # Preview & safely remove runtime/build files (preserves .env & backups)
```

---

## 5. Platform Guides & Reference Docs

- [Windows 10 / 11 Guide](./INSTALL_WINDOWS.md)
- [Linux Guide (Ubuntu, Debian, Fedora, RHEL, Arch, Alpine)](./INSTALL_LINUX.md)
- [macOS Guide (Apple Silicon & Intel)](./INSTALL_MACOS.md)
- [Authorized Server / VPS Guide](./INSTALL_SERVER.md)
- [Safe Uninstall Guide](./UNINSTALL.md)
- [Installer Security & Verification Model](./INSTALL_SECURITY.md)
