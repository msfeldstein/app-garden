#!/bin/bash
# Safe publish helper for App Garden:
#   ops/publish.sh [--commit "Commit message"]
# Runs ops/check.sh and ops/pii-check.sh, then pushes main to origin.
set -euo pipefail
cd "$(dirname "$0")/.."

COMMIT_MSG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --commit|-m)
      COMMIT_MSG="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

REMOTE_URL=$(git remote get-url origin 2>/dev/null || true)
if [ -z "$REMOTE_URL" ]; then
  echo "Error: git remote 'origin' is not configured." >&2
  exit 1
fi

BRANCH=$(git rev-parse --abbrev-ref HEAD)

# Check working tree state (tracked changes only)
DIRTY=$(git status --porcelain --untracked-files=no)
if [ -n "$DIRTY" ]; then
  if [ -n "$COMMIT_MSG" ]; then
    git add -u
    git commit -m "$COMMIT_MSG"
  else
    echo "Error: working tree has uncommitted tracked changes. Commit them first or pass --commit \"message\"." >&2
    echo "$DIRTY" >&2
    exit 1
  fi
fi

echo "Running pre-publish checks (ops/check.sh)..."
bash ops/check.sh

echo "Running PII & secret scan (ops/pii-check.sh)..."
bash ops/pii-check.sh

echo "Pushing $BRANCH to origin ($REMOTE_URL)..."
git push origin "$BRANCH"

HEAD_HASH=$(git rev-parse --short HEAD)
echo "Published $HEAD_HASH to $REMOTE_URL ($BRANCH)"
