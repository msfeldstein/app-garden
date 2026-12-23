# App Garden

Self-hosted home page, app launcher, and AI-editable Docker Compose app builder.
LAN + Tailscale only — never expose to the public internet.

## Architecture
- `server.js`: Node 22, zero npm dependencies, systemd service `appdock.service` (runs as host user with `CAP_NET_BIND_SERVICE`).
  - Serves the home page (`public/index.html`), `/api/apps`, `/api/publish/*`, `/transcripts`, and `/canvas`.
  - Opens one HTTP proxy per managed app on its port, injecting `/__flipchat/flipchat.js` into HTML responses.
  - Manages the single Python FlipChat sidecar (`flipchat/sidecar.py`, port 8779 on 127.0.0.1).
  - Auto-detects Tailscale MagicDNS hostname via `tailscale status --json` (or `APPDOCK_TS_HOST`).
- `public/`: static home page (`index.html`, `transcripts.html`, `icons/`, `manifest.webmanifest`). Edits here take effect on browser reload with no server restart.
- `registry.json` (gitignored): source of truth for apps and ports; auto-initialized from `registry.example.json` on fresh installs. Managed apps live in `~/apps/<slug>`.
- `flipchat/`: shared flip-to-agent editor (`flipchat.py`, `flipchat.js`, `sidecar.py`, `self_config.py`, `check_app.js`).
  Only change `flipchat.js` or `flipchat.py` if explicitly asked for a change to the editor itself; it is shared by every app.
- `template/`: starter files copied into `~/apps/<slug>` when planting a new app.
- `canvas/`: design canvas (`/canvas`, tldraw + headless Chromium captures).
- `transcripts.js`: read-only agent transcript viewer (`/transcripts`).
- `ops/`:
  - `ops/check.sh`: syntax check + smoke test of `server.js` on a spare port.
  - `ops/pii-check.sh`: deterministic scanner blocking personal paths, hostnames, IPs, secrets, or forbidden tracked files.
  - `ops/publish.sh`: runs `ops/check.sh` + `ops/pii-check.sh` and pushes `main` to `origin`.
  - `ops/appdock-safe-restart.sh`: root-owned watchdog that restarts `appdock`, health-checks it, and rolls back to `appdock-last-good` on failure.

## Rules when editing App Garden
- Never break or move existing external apps or managed apps in `~/apps/*`.
- Never commit `registry.json`, `.env`, `appdock.service`, keys, tokens, or personal hostnames/paths.
- Keep everything LAN/Tailscale only (preserve `ipAllowed()` and `originAllowed()`).
- **Safe self-edits:**
  1. Edits in `public/` take effect immediately on browser refresh.
  2. Before finishing any change to `server.js`, `transcripts.js`, `canvas/*.js`, or `flipchat/*.py`, run `bash ops/check.sh` and fix any errors.
  3. Never restart `appdock.service` yourself from inside the editor, never run `sudo`, never write `.appdock/restart-request`, and never move `appdock-last-good`. The owner clicks **Reload**, which runs `ops/check.sh` and triggers the safe-restart watchdog.
- **Publishing changes to GitHub:**
  - From the home page: whenever there are unpushed commits or uncommitted tracked edits, a **Publish (N)** pill appears in the header and opens the Publish modal.
  - From chat or terminal: run `bash ops/publish.sh` (or `bash ops/publish.sh --commit "message"`). It refuses to push if `ops/check.sh` or `ops/pii-check.sh` fails.
