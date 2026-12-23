#!/bin/bash
# App Garden pre-restart check: syntax of every server file + a smoke test of server.js on a spare port.
# Exit 0 = safe to restart appdock. Run by the editor agent before it finishes, and by Reload before restarting.
set -u
cd "$(dirname "$0")/.." || exit 1
fail=0
for f in server.js transcripts.js canvas/routes.js canvas/lib.js canvas/capture.js flipchat/flipchat.js flipchat/check_app.js; do
  [ -f "$f" ] || continue
  if ! out=$(/usr/bin/node --check "$f" 2>&1); then echo "Syntax error in $f:"; echo "$out" | tail -12; fail=1; fi
done
for f in flipchat/*.py; do
  if ! out=$(/usr/bin/python3 -c 'import ast,sys; ast.parse(open(sys.argv[1]).read(), sys.argv[1])' "$f" 2>&1); then echo "Syntax error in $f:"; echo "$out" | tail -8; fail=1; fi
done
for f in registry.json public/manifest.webmanifest; do
  [ -f "$f" ] || continue
  if ! /usr/bin/python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$f" 2>/dev/null; then echo "Invalid JSON: $f"; fail=1; fi
done
[ "$fail" = 0 ] || exit 1

# Smoke test: a second copy of server.js on 127.0.0.1:<spare port> (APPDOCK_SMOKE=1: no editor sidecar, no app proxies).
P=""
for c in $(seq 18080 18089); do
  if ! /usr/bin/ss -ltnH "sport = :$c" 2>/dev/null | grep -q .; then P=$c; break; fi
done
[ -n "$P" ] || { echo "No spare port for the smoke test"; exit 1; }
LOG=$(mktemp /tmp/appgarden-smoke.XXXXXX)
APPDOCK_SMOKE=1 PORT=$P HOST=127.0.0.1 timeout 30 /usr/bin/node server.js >"$LOG" 2>&1 &
pid=$!
ok=0
for i in $(seq 1 60); do
  sleep 0.25
  kill -0 "$pid" 2>/dev/null || break
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$P/")" = 200 ] && { ok=1; break; }
done
if [ "$ok" = 1 ]; then
  for u in /api/apps /transcripts /canvas /manifest.webmanifest /__flipchat/flipchat.js; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "http://127.0.0.1:$P$u")
    [ "$code" = 200 ] || { echo "Smoke test: GET $u returned $code"; ok=0; }
  done
  if grep -q 'const HOME_EDITOR = true' server.js; then
    curl -s --max-time 4 "http://127.0.0.1:$P/" | grep -q '/__flipchat/flipchat.js' || { echo "Smoke test: the home page no longer loads the editor (pencil)"; ok=0; }
  fi
else
  echo "Smoke test: server.js did not start and answer on a spare port. Its output:"
  tail -25 "$LOG"
fi
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
rm -f "$LOG"
[ "$ok" = 1 ] && echo "check ok" && exit 0
exit 1
