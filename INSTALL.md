# Installing App Garden (Agent-Ready Guide)

This guide is written so either a human or a coding agent can install App Garden cleanly on any **Linux machine, Raspberry Pi, or VPS** running `systemd` and Docker.

## Prerequisites

Verify these are installed on the host (ask the user before installing major system packages):

- **Linux with `systemd`** (Debian/Ubuntu/Raspberry Pi OS recommended)
- **Docker** + **Docker Compose v2** (`docker compose version`), with your user in the `docker` group
- **Node.js 22+** (`/usr/bin/node --version`)
- **Python 3.10+** (`/usr/bin/python3 --version`)
- **Git** and **curl**
- **Claude Code CLI** (`claude --version`, usually installed at `~/.local/bin/claude`)

## Step 1: Clone the repository

Clone into `~/appdock` (the default path expected by the service templates):

```bash
git clone https://github.com/msfeldstein/app-garden.git ~/appdock
cd ~/appdock
```

Ensure the apps directory exists:

```bash
mkdir -p ~/apps
```

## Step 2: Sign in to Claude Code on the host

App Garden runs Claude Code using the host user's own Claude Pro/Max subscription login (never an API key). Check whether Claude is already signed in:

```bash
claude auth status
```

If not signed in, run once interactively (prints a browser OAuth URL):

```bash
claude auth login
```

Also make sure user systemd lingering is enabled so FlipChat agent jobs can run as transient user units even when no SSH session is open:

```bash
sudo loginctl enable-linger "$USER"
```

## Step 3: Install systemd units (App Garden + Safe-Restart Watchdog)

Render `appdock.service.template` with the current user's values and install it:

```bash
USER_NAME="$(id -un)"
USER_HOME="$HOME"
USER_UID="$(id -u)"
APPDOCK_DIR="$HOME/appdock"

sed \
  -e "s|{{USER}}|$USER_NAME|g" \
  -e "s|{{HOME}}|$USER_HOME|g" \
  -e "s|{{UID}}|$USER_UID|g" \
  -e "s|{{APPDOCK_DIR}}|$APPDOCK_DIR|g" \
  "$APPDOCK_DIR/appdock.service.template" | sudo tee /etc/systemd/system/appdock.service >/dev/null
```

Install the safe-restart watchdog (used when you press **Reload** after editing App Garden itself):

```bash
sudo install -m 755 "$APPDOCK_DIR/ops/appdock-safe-restart.sh" /usr/local/sbin/appdock-safe-restart
sudo install -m 644 "$APPDOCK_DIR/ops/appdock-safe-restart.service" /etc/systemd/system/appdock-safe-restart.service
sed "s|{{APPDOCK_DIR}}|$APPDOCK_DIR|g" "$APPDOCK_DIR/ops/appdock-safe-restart.path" | sudo tee /etc/systemd/system/appdock-safe-restart.path >/dev/null

git -C "$APPDOCK_DIR" tag -f appdock-last-good HEAD

sudo systemctl daemon-reload
sudo systemctl enable --now appdock.service appdock-safe-restart.path
```

> **Note on port 80:** `appdock.service` uses `AmbientCapabilities=CAP_NET_BIND_SERVICE` so it binds port 80 without running as root. If another service already owns port 80, change `Environment=PORT=80` in `/etc/systemd/system/appdock.service` (for example to `8080`).

## Step 4: Verify the installation

Run the built-in health check and verify the live service:

```bash
cd ~/appdock
bash ops/check.sh
systemctl is-active appdock
curl -sSf http://127.0.0.1/api/apps
curl -sSf http://127.0.0.1/__flipchat/api/status
```

On first boot, `server.js` automatically initializes a fresh, gitignored `registry.json` from `registry.example.json`.

Open `http://<your-host-ip>/` from any device on your LAN or Tailscale tailnet and click **+ Plant** to create your first app.

## Optional: Tailscale HTTPS (tailnet-only)

If you use [Tailscale](https://tailscale.com/), App Garden automatically detects your MagicDNS hostname via `tailscale status --json` (or you can set `APPDOCK_TS_HOST` in the systemd unit) and configures per-app HTTPS ports with `tailscale serve` (tailnet-only — never public Funnel).

Allow your user to manage `tailscale serve` without sudo, and expose the home page on HTTPS 443:

```bash
sudo tailscale set --operator="$USER"
tailscale serve --bg --https=443 http://127.0.0.1:80
```

## Optional: Headless Browser Checks & Design Canvas

Background browser checks (`flipchat/check_app.js`) and the Design Canvas (`/canvas`) use Chromium + `puppeteer-core`. If you want them enabled:

```bash
sudo apt-get install -y chromium
npm install -g puppeteer-core
```

If not installed, App Garden and FlipChat still work normally and skip browser screenshot checks gracefully.

## Optional: Image Generation (`tools/genimage`)

To let editor agents generate images on request, create `~/.config/appdock/genimage.env` (mode `600`) with `GEMINI_API_KEY=...` and/or `OPENAI_API_KEY=...`.

## Optional: Linking Existing External Apps

To link pre-existing apps on the same machine into the launcher, Canvas, and Transcripts without putting local paths in git, add them to `registry.json` with `"kind": "existing"` and optionally describe their local directories in `~/.config/appdock/existing-apps.json` (mode `600`).
