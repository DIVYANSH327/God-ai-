# Installing GOD-X on Linux

This guide covers **Ubuntu**, **Debian**, **Fedora**, **RHEL / Rocky / AlmaLinux**, **Arch Linux**, and **Alpine Linux** on `x86_64` (`x64`) and `aarch64` (`arm64`).

---

## 1. Prerequisites

Install **Node.js 22 LTS** (`>= 22.13.0` and `< 25.0.0`) using your preferred method (recommended: `nvm` or official NodeSource/distro packages):

```bash
# Example using nvm (user-space, no root required):
nvm install 22
nvm use 22
node --version   # Must be >= v22.13.0 and < v25.0.0
npm --version
```

> **Note:** `./install.sh` never silently upgrades or downgrades system Node.js or Python.

---

## 2. Standard Linux Laptop / Workstation Installation

```bash
git clone https://github.com/DIVYANSH327/God-ai-.git
cd God-ai-
chmod +x install.sh
./install.sh
```

### Installing from a Verified `.tar.gz` Archive

```bash
./install.sh \
  --archive ./godx-release.tar.gz \
  --manifest ./SHA256SUMS \
  --install-dir "$HOME/god-x"
```

Before extracting any archive, `./install.sh` verifies SHA-256 using `sha256sum` inside a `chmod 700` temporary directory and cleans up automatically on exit or failure.

---

## 3. What Gets Configured

- **Dependencies:** Installed while preserving `bun.lock` (`npm install --no-package-lock`).
- **Environment:** `.env` created (or preserved if already present) with `HOST="127.0.0.1"`, `PORT="3000"`, `GOD_ARTEX_ENABLED="false"`, and restricted permissions (`chmod 600 .env`).
- **Runtime state & logs:** Stored in `~/.local/state/god-x/` (or `$GOD_RUNTIME_DIR`).
- **Dashboard:** `http://127.0.0.1:3000` (health verified via `GET /api/health`).

---

## 4. Daily Commands

```bash
# Optional global command link:
npm link

# Daily usage:
godx doctor
godx start
godx start --foreground
godx status
godx logs
godx stop
```

---

## 5. Troubleshooting

- **Missing write permission:** Install into a user-owned folder such as `$HOME/god-x`, or set `GOD_RUNTIME_DIR="$HOME/.godx-runtime"`.
- **Port 3000 occupied:** Start or install on another local port:
  ```bash
  node bin/godx.mjs install --port 3001
  ```
- **Diagnostics & self-healing:** Run `godx doctor` or `godx repair` (read-only diagnosis by default).
