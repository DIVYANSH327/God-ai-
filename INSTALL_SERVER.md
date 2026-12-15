# Installing GOD-X on an Authorized Linux Server / VPS

This guide explains how to deploy GOD-X safely on an **authorized Linux VPS, VM, or cloud server** (Ubuntu, Debian, Fedora, RHEL/Rocky/Alma, Arch, or Alpine) without exposing unauthenticated services to the public internet.

---

## 1. Security Defaults for Server Deployments

- **Loopback-first binding:** GOD-X binds strictly to `127.0.0.1:3000` by default. `HOST=0.0.0.0` and `HOST=::` are blocked during automated setup so the server is never accidentally exposed publicly without authentication and TLS.
- **Zero silent privilege escalation:** Running `--mode server` installs in user-space by default. Writing a `systemd` unit requires passing **both** `--install-service` and explicit administrator approval (`--approve-privileged` or interactive consent).
- **Zero automatic runtime modification:** Host Node.js and Python are never silently upgraded or replaced.
- **Strict secret permissions:** `.env` is enforced at `0600` (`rw-------`).

---

## 2. Clean Authorized VPS Installation Steps

Connect to your authorized Linux server as a non-root operator user (with `Node.js >= 22.13.0 < 25.0.0` installed):

```bash
# 1. Verify Node.js and npm
node --version   # Must be v22.13.0+ (22 LTS or 24 LTS)
npm --version

# 2. Clone the repository (or install from a SHA-256-verified archive)
git clone https://github.com/DIVYANSH327/God-ai-.git ~/god-x
cd ~/god-x

# 3. Run the Universal Installer in server mode (headless, no browser)
chmod +x install.sh
./install.sh --mode server --no-browser
```

Or install from a verified `.tar.gz` release archive + SHA-256 manifest:

```bash
./install.sh \
  --mode server \
  --no-browser \
  --archive ./godx-release.tar.gz \
  --manifest ./SHA256SUMS \
  --install-dir "$HOME/god-x"
```

---

## 3. Accessing the Dashboard Securely (SSH Tunnel — Recommended)

Because GOD-X listens only on `127.0.0.1:3000`, access the dashboard from your laptop via an encrypted SSH tunnel:

```bash
ssh -N -L 3000:127.0.0.1:3000 <operator>@<your-authorized-server>
```

Then open `http://127.0.0.1:3000` in your local browser.

> If you need domain-based HTTPS access for authorized team members, place an authenticated TLS reverse proxy (Nginx or Caddy with TLS 1.2+ and Firebase Authentication enabled) in front of `127.0.0.1:3000`. Keep GOD-X bound to `127.0.0.1`.

---

## 4. Optional Hardened `systemd` Service Setup

GOD-X will **never** touch `/etc/systemd/system` without explicit approval. To generate and write a hardened unit (`NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `Environment=HOST=127.0.0.1`):

```bash
sudo node bin/godx.mjs install \
  --mode server \
  --no-browser \
  --install-service \
  --approve-privileged
```

Then review the generated file before enabling it:

```bash
cat /etc/systemd/system/god-x.service
sudo systemctl daemon-reload
sudo systemctl enable --now god-x.service
sudo systemctl status god-x.service
```

---

## 5. Server Maintenance, Updates & Repair

```bash
# Verify system health and live /api/health
node bin/godx.mjs doctor
node bin/godx.mjs status

# Run Phase 2 AI/Rule Server Diagnostics (read-only by default)
node bin/godx.mjs repair

# Apply a SHA-256-verified update with automatic backup and rollback
node bin/godx.mjs update --source /path/to/extracted-release --manifest /path/to/manifest.json

# Roll back an update manually by backup ID
node bin/godx.mjs update --rollback <backup-id>
```

---

## 6. Verification Disclosure

`--mode server`, `systemd` unit generation, privilege approval gates, and local health verification were tested in an isolated Linux x64 container. **Live `systemctl enable --now` execution on a remote production VPS has not been executed from this build container.**
