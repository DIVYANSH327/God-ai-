# Safely Uninstalling GOD-X

GOD-X provides a built-in safe uninstall workflow that **always previews changes**, **requires explicit confirmation**, and **preserves user data by default**.

---

## 1. Preview What Will Be Removed (Safe Dry Run)

Running `godx uninstall` without `--confirm-uninstall` makes **zero changes** and prints a clear preview of:
- Runtime/build artifacts that will be removed (`dist/`, `server-state.json`).
- User data that will be **preserved** (`.env`, `backups/`, `install-audit.jsonl`, `godx-server.log`).

```bash
node bin/godx.mjs uninstall
# or, if globally linked:
godx uninstall
```

---

## 2. Standard Safe Uninstall (Preserves `.env`, Backups & Logs)

```bash
node bin/godx.mjs uninstall --confirm-uninstall
```

This will:
1. Stop any running GOD-X server process cleanly.
2. Remove build artifacts (`dist/`) and ephemeral runtime state (`server-state.json`).
3. **Keep** your `.env`, update backups, diagnostic logs, and source directory intact so you can reinstall or audit later without losing configuration.

---

## 3. Full Data Purge (Optional — Irreversible)

If you also want to delete `.env`, update backups, audit logs, and server logs, pass `--purge-user-data` explicitly alongside `--confirm-uninstall`:

```bash
node bin/godx.mjs uninstall --confirm-uninstall --purge-user-data
```

---

## 4. Removing Optional Global CLI Link, System Service & Folder

1. **Unlink global `godx` command (if you ran `npm link`):**
   ```bash
   npm unlink -g god-x
   ```
2. **Remove optional Linux `systemd` service (if you approved one):**
   ```bash
   sudo systemctl disable --now god-x.service
   sudo rm -f /etc/systemd/system/god-x.service
   sudo systemctl daemon-reload
   ```
3. **Delete the GOD-X directory (optional final cleanup):**
   - Linux / macOS:
     ```bash
     rm -rf ~/god-x
     ```
   - Windows (PowerShell):
     ```powershell
     Remove-Item -Recurse -Force "$env:USERPROFILE\god-x"
     ```
