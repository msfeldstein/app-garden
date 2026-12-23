#!/bin/bash
# App Garden safe restart + watchdog.
# Installed copy: /usr/local/sbin/appdock-safe-restart (root-owned, so the editor agent can't break it).
# Source: ops/appdock-safe-restart.sh. Started by appdock-safe-restart.path when the editor's Reload
# writes <APPDOCK_DIR>/.appdock/restart-request (also fine to run by hand with sudo).
#  1. restart appdock; 2. health check (/, /api/apps, editor status) for up to 30 s;
#  3. healthy -> tag HEAD appdock-last-good; unhealthy -> restore the tree of appdock-last-good as a NEW commit
#     (history is kept, nothing is rewritten), restart again, and leave a note for the chat.
set -u
D="${APPDOCK_DIR:-}"
if [ -z "$D" ]; then
  D="$(systemctl show -p WorkingDirectory --value appdock.service 2>/dev/null || true)"
fi
U="${APPDOCK_USER:-}"
if [ -z "$U" ]; then
  U="$(systemctl show -p User --value appdock.service 2>/dev/null || true)"
fi
[ -n "$U" ] || U="$(stat -c '%U' "$D" 2>/dev/null || id -un)"
[ -n "$D" ] || D="/home/$U/appdock"
S="$D/.appdock"
LOG="$S/last-restart.log"
NOTE="$S/watchdog-note.txt"
mkdir -p "$S"; chown "$U:$U" "$S"
exec >"$LOG" 2>&1
chown "$U:$U" "$LOG"
g() { runuser -u "$U" -- /usr/bin/git -C "$D" -c user.name="App Garden watchdog" -c user.email=watchdog@appgarden.local -c commit.gpgsign=false "$@"; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1$1"; }
healthy() {
  for i in $(seq 1 30); do
    sleep 1
    [ "$(code /)" = 200 ] && [ "$(code /api/apps)" = 200 ] && [ "$(code /__flipchat/api/status)" = 200 ] && return 0
  done
  return 1
}
note() { printf '%s\n' "$1" >"$NOTE"; chown "$U:$U" "$NOTE"; chmod 644 "$NOTE"; }
echo "$(date '+%F %T %Z') restart requested"
head=$(g rev-parse -q --short --verify HEAD)
systemctl restart appdock.service
if healthy; then
  g tag -f appdock-last-good HEAD >/dev/null && echo "healthy; appdock-last-good = $head"
  exit 0
fi
echo "UNHEALTHY after restart at $head"
journalctl -u appdock.service -n 30 --no-pager -o cat
good=$(g rev-parse -q --short --verify 'appdock-last-good^{commit}')
if [ -z "$good" ] || [ "$good" = "$head" ]; then
  echo "no earlier good version to roll back to"
  note "Heads up: App Garden did not come back cleanly after the restart, and there is no earlier working version to roll back to. Ask me to look at .appdock/last-restart.log."
  exit 1
fi
if ! g diff --quiet || ! g diff --cached --quiet; then g stash push -q -m "watchdog $(date +%s): uncommitted changes before rollback"; fi
g read-tree -u --reset "$good" && g commit -q --no-verify --allow-empty -m "Watchdog: health check failed after restart; restored last good version $good (was $head)"
echo "rolled back to $good as $(g rev-parse --short HEAD)"
# Write the note before restarting: the editor reads it once, when it starts.
note "Heads up: App Garden didn't come back after that restart, so I put back the last version that worked. Your last change is undone, but it's still in the history, so I can look at what went wrong and try again."
systemctl restart appdock.service
if healthy; then
  g tag -f appdock-last-good HEAD >/dev/null
  echo "healthy after rollback"
  exit 0
fi
echo "STILL UNHEALTHY after rollback"
note "Heads up: App Garden didn't come back after the restart, even after rolling back to the last version that worked. The details are in .appdock/last-restart.log."
exit 1
