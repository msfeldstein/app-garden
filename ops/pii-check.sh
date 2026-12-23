#!/bin/bash
# Fast, deterministic PII & secret scanner over all git-tracked files in App Garden.
# Exit 0 = clean; Exit 1 = personal/Pi/secret matches found (prints file:line:match).
set -u
cd "$(dirname "$0")/.." || exit 1

fail=0

# 1. Forbidden tracked files
while IFS= read -r f; do
  case "$f" in
    registry.json|.env|.env.*|appdock.service|*.key|*.pem)
      if [ "$f" != ".env.example" ]; then
        echo "FORBIDDEN TRACKED FILE: $f"
        fail=1
      fi
      ;;
  esac
done < <(git ls-files)

# 2. Scan tracked text files (skipping binary assets, built tldraw bundle, and this scanner itself)
STRICT_PAT='(/home/msfeldstein|feldpi|tail8b57b|192\.168\.([1-9][0-9]*\.[0-9]+|0\.[1-9][0-9]*)|100\.116\.[0-9]+\.[0-9]+|panelhouse|remote-control|20P5AJ|grokbot|sk-ant-|ghp_[A-Za-z0-9]|gho_[A-Za-z0-9]|AIzaSy[A-Za-z0-9_-]|BEGIN[ A-Z]*PRIVATE KEY|tldraw-202)'
NAME_PAT='(msfeldstein|feldstein|\bmichael\b)'

while IFS= read -r f; do
  [ -f "$f" ] || continue
  case "$f" in
    ops/pii-check.sh|canvas/public-build/*|*.png|*.ico|*.jpg|*.jpeg|*.webp|*.woff2|*.svg) continue ;;
  esac

  if out=$(grep -inE "$STRICT_PAT" "$f" 2>/dev/null); then
    while IFS= read -r line; do
      echo "$f:$line"
    done <<< "$out"
    fail=1
  fi

  if out=$(grep -inE "$NAME_PAT" "$f" 2>/dev/null); then
    while IFS= read -r line; do
      # Allow the canonical public GitHub repo reference in docs
      case "$f" in
        README.md|INSTALL.md|UPDATE.md|CLAUDE.md)
          cleaned=$(printf '%s' "$line" | sed -E 's#https?://github\.com/msfeldstein/app-garden[^[:space:])]*##Ig; s#msfeldstein/app-garden##Ig')
          if ! printf '%s' "$cleaned" | grep -iqE "$NAME_PAT"; then
            continue
          fi
          ;;
      esac
      echo "$f:$line"
      fail=1
    done <<< "$out"
  fi
done < <(git ls-files)

if [ "$fail" = 0 ]; then
  echo "pii-check ok"
  exit 0
fi
exit 1
