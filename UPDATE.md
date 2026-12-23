# Updating App Garden (Agent-Ready Guide)

App Garden is designed so you can freely customize it (including with its own built-in pencil editor) and still pull upstream improvements cleanly.

## Golden Rules

1. **Never delete or overwrite** `registry.json`, `~/apps/*`, `~/.config/appdock/*`, or `.env`. All of these are gitignored or outside the repo.
2. **Never restart `appdock` while an editor job is running.** Check first:
   ```bash
   systemctl --user list-units 'appdock-fc-*' --state=running --no-legend
   ```
   If any `appdock-fc-*` unit is active, wait for it to finish before restarting.
3. **Never rewrite history** with `git reset --hard` or force-pushing over local edits.

## Step 1: Check local state and save any uncommitted work

```bash
cd ~/appdock
git status --short
```

If there are uncommitted tracked changes, commit them first so git can merge cleanly:

```bash
git add -u
git commit -m "Save local App Garden customizations before update"
```

## Step 2: Fetch and inspect upstream changes

```bash
git fetch origin
git log --oneline HEAD..origin/main
```

If there are no new commits, you're already up to date.

## Step 3: Merge `origin/main` (preserving local customizations)

```bash
git merge origin/main
```

If there are merge conflicts:
- Inspect each conflicted file (`git diff --name-only --diff-filter=U`).
- Keep **both** upstream bugfixes/features and the user's intentional local customizations (such as theme tweaks, layout changes, or custom endpoints).
- Mark resolved files with `git add <file>` and finish with `git commit`.

## Step 4: Run pre-restart verification

```bash
bash ops/check.sh
```

Fix any syntax or smoke-test errors before restarting.

## Step 5: Safe restart

Trigger the watchdog safe-restart (automatically rolls back to `appdock-last-good` if health checks fail):

```bash
date +%s > ~/appdock/.appdock/restart-request
```

Wait a few seconds, then confirm the service is healthy:

```bash
systemctl is-active appdock
curl -sSf http://127.0.0.1/api/apps >/dev/null && echo "OK"
cat ~/appdock/.appdock/last-restart.log | tail -n 10
```

If you haven't installed `appdock-safe-restart.path`, you can restart manually after `ops/check.sh` passes:

```bash
sudo systemctl restart appdock
git tag -f appdock-last-good HEAD
```
