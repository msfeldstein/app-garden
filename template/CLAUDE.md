# {{NAME_MD}}

{{DESC_MD}}

An App Garden app. App Garden (~/appdock) runs it with `docker compose -p app-{{SLUG}}` and serves it on
port {{PORT}} through a proxy that injects the flip-to-agent editor (the pencil button). Don't depend on or remove that script.

## Layout
- `server.js`: zero-dependency Node 22 HTTP server (listens on $PORT=3000 in the container). Serves `public/` and `/api/*`.
- `public/`: static frontend (HTML/CSS/JS, no build step). Edits here show up on reload with no restart.
- `compose.yaml` / `Dockerfile`: the container. The source folder is bind-mounted at /app; `node_modules` lives in the image.
- `screens.json`: the map of screens and flows for the design canvas (/canvas). Update it when screens or the
  ways between them change; capture steps must stay read-only (navigate, switch tabs, open panels; never edit data).
- `data/` (create it if needed): persistent app data, bind-mounted with the source. Never delete it.

## Rules
- Keep the `web` service name and its `127.0.0.1:{{INTERNAL_PORT}}:3000` port mapping.
- Extra services (Postgres, Redis, ...) go in compose.yaml with no host ports; reach them by service name.
- Adding npm deps: edit package.json; App Garden rebuilds the image on Reload.
- Don't run `docker compose up/down/restart` yourself; App Garden does it on Reload. Logs: `docker compose -p app-{{SLUG}} logs --tail 100`.
- Only touch files in this folder.

## iOS Home Screen
- Don't add <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">: on current iOS it makes the
  home-screen app's viewport shorter than the screen by the status-bar height (WebKit bug 313800), leaving a dead band
  at the bottom. Leave the tag out, keep viewport-fit=cover, and pad top/bottom bars with env(safe-area-inset-*).

## Claude Code inside the app
- The host's logged-in Claude Code account is bind-mounted at `/home/node/.claude` (with `HOME=/home/node`).
  Don't ask the user for an Anthropic API key or OAuth token.
- To run Claude Code inside the container, install `@anthropic-ai/claude-code` (in `package.json` or `Dockerfile`)
  and prefer `node:22-slim` as the base image when adding Claude Code. If an older app's `compose.yaml` doesn't
  mount `${HOME}/.claude:/home/node/.claude` (with `HOME: /home/node`) yet, add it there.

## App Icon
- Every app should have a distinctive icon at `public/icon.svg` (square `512x512` viewBox, full-bleed background,
  crisp minimal graphic matching the app's purpose), linked in `public/index.html` with
  `<link rel="icon" type="image/svg+xml" href="/icon.svg">` so App Garden displays it on the launcher.
