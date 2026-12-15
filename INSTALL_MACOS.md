# Installing GOD-X on macOS (Apple Silicon & Intel)

This guide covers **macOS** on both **Apple Silicon (`arm64` — M1/M2/M3/M4)** and **Intel (`x86_64`)** Macs.

---

## 1. Prerequisites

Install **Node.js 22 LTS** (`>= 22.13.0` and `< 25.0.0`):

```bash
# Using Homebrew:
brew install node@22

# Or using nvm:
nvm install 22
nvm use 22

node --version   # Must be >= v22.13.0 and < v25.0.0
npm --version
```

> `./install.sh` never silently modifies your Homebrew, nvm, or system Node.js/Python installations.

---

## 2. Standard macOS Installation

```bash
git clone https://github.com/DIVYANSH327/God-ai-.git
cd God-ai-
chmod +x install.sh
./install.sh
```

### Installing from a Verified Release Archive

```bash
./install.sh \
  --archive ./godx-release.tar.gz \
  --manifest ./SHA256SUMS \
  --install-dir "$HOME/god-x"
```

On macOS, `./install.sh` automatically uses `shasum -a 256` to verify archive integrity before extracting anything.

---

## 3. Running GOD-X

```bash
node bin/godx.mjs doctor
node bin/godx.mjs start
```

Or link the CLI command once:

```bash
npm link
godx start
```

GOD-X binds strictly to `http://127.0.0.1:3000` by default and protects `.env` with `chmod 600`.

---

## 4. Optional User-Space `launchd` Background Agent

GOD-X includes a user-space `launchd` template generator (`generateLaunchdPlist` in `src/cli/universalInstaller.ts`) bound to `127.0.0.1:3000` with `RunAtLoad` set to `false` by default so background startup is always opt-in.

---

## 5. Verification Disclosure

macOS (`darwin`, `arm64` Apple Silicon and `x64` Intel) detection and `shasum -a 256` compatibility paths were validated via static inspection and simulated unit tests on Linux x64. **Native execution on macOS hardware has not been executed from this build container.**
