# App Garden

A self-hosted personal app launcher and AI-editable app builder powered by **Claude Code** and Docker Compose.

App Garden gives you a home page on port 80 listing all of your apps, a **+ Plant** button that spins up a brand-new Docker Compose app on its own port from a prompt, and a shared **pencil button (FlipChat)** injected into every app — and into App Garden itself — so you can flip any app over and modify it from your phone or desktop by chatting with Claude Code.

> **Platform note:** App Garden runs on the host with `systemd` + Docker Compose (any Linux machine, Raspberry Pi, or VPS). Everything stays on your LAN and/or Tailscale tailnet — never exposed to the public internet.

## Features

- **Home launcher on port 80:** Displays all managed and linked apps with live health status, real app icons, and quick management (Start, Stop, Logs, Delete).
- **One-click app creation (+ Plant):** Creates a new Docker Compose project in `~/apps/<slug>`, assigns ports automatically, starts the container, and optionally kicks off an initial Claude Code build prompt.
- **FlipChat self-editor on every app:** A pencil button flips any app over to a Claude Code editor chat that edits the app's bind-mounted source, commits every run to git, runs background browser checks, and rebuilds on Reload.
- **App Garden self-editor & Publish flow:** App Garden has its own pencil button to edit itself (protected by `ops/check.sh` smoke tests and an automatic rollback watchdog), plus a one-click **Publish** button and `ops/publish.sh` with built-in PII/secret scanning.
- **Design Canvas (`/canvas`) & Transcripts (`/transcripts`):** Visual markup canvas (tldraw + headless Chromium screenshots) and full Claude Code run history for every app.

## Install with your coding agent

Point your own coding agent (Claude Code, Cursor, Codex, etc.) at your Linux host / Raspberry Pi / VPS and tell it:

```text
Clone https://github.com/msfeldstein/app-garden and follow INSTALL.md.
```

You'll sign in with **your own Claude Pro/Max subscription** once on the host (`claude auth login`) — no Anthropic API key required.

## Updating

Because your local apps (`~/apps/*`), `registry.json`, and customizations stay separate, you can safely pull upstream updates while keeping your own edits. Tell your agent:

```text
Update App Garden to the latest version from GitHub by following UPDATE.md.
```

## License

MIT
