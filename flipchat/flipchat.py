"""Shared FlipChat backend (the pencil / flip-to-agent editor) for App Garden apps.

One copy of this file serves all apps. Each app loads its own module instance with a config dict
injected as the module global APP before execution:
  - Appdock apps: ~/appdock/flipchat/sidecar.py (profile "appdock", docker compose restarts)
  - External apps: optional per-app shim loading this module with a custom APP config dict
"""

import hashlib
import ipaddress
import json
import os
import pwd
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time

# ── Configuration constants ──────────────────────────────────────────────────

# Per-app configuration is injected as the module global APP before execution (see module docstring).
APP = globals().get("APP") or {}
PROFILE = APP.get("profile", "appdock")
FLIPCHAT_USERS = set(APP.get("flipchat_users") or {"owner", "mike"})
APP_SLUG = APP.get("slug", "default")
APP_NAME = APP.get("name", APP_SLUG)
APP_DESC = APP.get("description", "")
APP_PORT = APP.get("port", 0)
APP_INTERNAL_PORT = APP.get("internal_port", 0)
COMPOSE_PROJECT = APP.get("compose_project", f"app-{APP_SLUG}")

APPDOCK_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENT_HOME = os.path.expanduser("~")
AGENT_USER = os.environ.get("USER") or pwd.getpwuid(os.getuid()).pw_name
AGENT_BIN = shutil.which("claude") or os.path.join(AGENT_HOME, ".local", "bin", "claude")
GENIMAGE_BIN = os.path.join(APPDOCK_DIR, "tools", "genimage")
AGENT_MODEL = "claude-opus-5-5"

# Rules every app's editor agent gets (appended to the app's own system prompt).
COMMON_RULES = (
    "\n\nHow you work (all apps):\n"
    "- Every finished editor run is committed to git in this folder automatically (you don't need to commit). "
    "The owner may ask you to undo something or go back to how it was; use the git history to do that: "
    "`git log --oneline -15`, `git show <hash>`, `git diff`, then `git revert --no-edit <hash>` for a whole earlier "
    "change or `git checkout <hash> -- <file>` for specific files. Undo exactly what he means. Never use "
    "`git reset --hard`, never rewrite history, and never check out or revert data files (user data is not in git).\n"
    "- Edit files with the Read/Edit/Write tools, not Bash. Never edit by line numbers with `sed -i` "
    "(e.g. `sed -i '120,140d'`); use Edit with the exact text instead.\n"
    "- While working on multi-step changes, send brief one-sentence plain-English progress updates at key moments "
    "(e.g. what you're looking into or building next) — still no file names, paths, line numbers or code unless asked "
    "— then finish with a concise final summary from the owner's point of view.\n"
    "- screens.json is the map of screens and flows used by the design canvas. When you add, remove or rename "
    "screens, or change how you get from one to another, update it in the same run. If this app has a UI and no "
    "screens.json yet, create one (format: version, app, device iphone|ipad|desktop, groups, screens with id/label/group/"
    "path/optional localStorage/steps such as wait, waitFor, click, eval, and flows from/to/label). Its capture steps "
    "must stay read-only (only navigate, switch tabs, open panels or scroll; never create, change or delete real data).\n"
    "- Showing images in your reply: the chat renders markdown images inline. Put ![short description](/absolute/path.png) "
    "on its own line for a PNG, JPEG, GIF or WebP file in this app's folder, the chat's uploads folder or the generated-images "
    "folder ($FLIPCHAT_GENERATED_DIR), or ![short description](https://...) for an image on the web. This is the one place "
    "where a file path in your reply is fine (it shows as the picture, not as text). Images the owner attaches are listed with "
    "their paths in his message.\n"
    "- Generating or editing images: ONLY when the owner asks you to generate, draw, create or edit an image/picture/icon, run "
    f"`{GENIMAGE_BIN} \"detailed prompt\"` (add `-i /path/to/image` one or more times to edit or use "
    "reference images, `--aspect 16:9` for a shape; `--provider openai` uses ChatGPT's gpt-image-1 if an OpenAI key is set, "
    "the default is Gemini). It saves the image in $FLIPCHAT_GENERATED_DIR and prints the path and the markdown line to show "
    "it; show the result in your reply. If he wants it in the app, copy it into the app's folder and use the copy. If it "
    "reports a billing, quota or missing-key error, tell him that plainly instead of working around it.\n"
    "- Web apps on an iPhone home screen: never use <meta name=\"apple-mobile-web-app-status-bar-style\" "
    "content=\"black-translucent\">; on current iOS it makes the viewport shorter than the screen by the status-bar height "
    "(WebKit bug 313800) and leaves a dead band at the bottom. Leave it out (or use \"default\") and pad bars with "
    "env(safe-area-inset-*). After changing it, the home-screen icon must be removed and re-added.\n"
    "- Adding a Claude Code agent inside an app: the host's logged-in Claude Code account is bind-mounted at "
    "`/home/node/.claude` (with `HOME=/home/node`), so don't ask the user for an API key or token. Install "
    "`@anthropic-ai/claude-code` in the Dockerfile (prefer `node:22-slim` when adding Claude Code) and mount "
    "`${HOME}/.claude:/home/node/.claude` with `HOME: /home/node` in `compose.yaml` if an older app "
    "doesn't have it yet.\n"
    "- App icon: if this app has a UI and no icon yet (`public/icon.svg` or `public/icon.png`), create a clean, "
    "distinctive `public/icon.svg` (square 512x512 viewBox, full-bleed background, crisp minimal graphic matching "
    "the app's purpose) and link it in `public/index.html` with `<link rel=\"icon\" type=\"image/svg+xml\" "
    "href=\"/icon.svg\">` so App Garden shows it on the home launcher.\n"
    "- The editor pencil is on by default. If the owner wants it hidden and opened from the app's own UI (e.g. a "
    "debug menu): add `<meta name=\"flipchat-pencil\" content=\"hidden\">` to the page (or call "
    "`FlipChat.hidePencil()`), and call `FlipChat.open()` from his button (also `FlipChat.close()`, `.toggle()`, "
    "`.showPencil()`, `.isOpen()`, `.isRunning()`, `FlipChat.ready`; window events `flipchat:ready|open|close|running`). "
    "Guard with `window.FlipChat &&` since the editor script is injected by the proxy.\n"
    "- Keep CLAUDE.md in this folder current: when you learn something non-obvious about this app (structure, "
    "gotchas, how changes take effect), add it there briefly, or fix what's outdated.\n"
)
_DISALLOWED_TOOLS = ("CronCreate,CronDelete,CronList,RemoteTrigger,PushNotification,ScheduleWakeup,"
                     "EnterWorktree,ExitWorktree,SendMessage,ListAgents,Monitor,DesignSync,ReportFindings,NotebookEdit")
AGENT_FLAGS = [
    "--output-format", "stream-json",
    "--verbose",
    "--model", AGENT_MODEL,
    "--settings", '{"fastMode": true}',
    "--permission-mode", "bypassPermissions",
    "--strict-mcp-config",                     # no MCP servers (and no claude.ai connectors)
    "--disallowedTools", _DISALLOWED_TOOLS,
    "--append-system-prompt", (APP.get("system_prompt") or (
        f"You are the built-in editor chat of the owner's '{APP_NAME}' web app (one of his self-hosted Appdock apps). "
        "The owner does not care which files were edited. When you reply, describe what changed "
        "in the app from his point of view, in a few short plain sentences or a short list. "
        "Do not mention file names, paths, line numbers, function names or code, and do not include "
        "links (especially file:// links), unless he explicitly asks for those details. "
        "While working on multi-step changes, send brief one-sentence plain-English progress updates at key moments "
        "(still no file names, paths, line numbers or code), then finish with a concise summary. "
        "If you changed something, end by telling him to press Reload."
    )) + COMMON_RULES,
]
SESSION_IDLE_MAX_SEC = 45 * 60      # resume the Claude session only if it was used recently...
SESSION_CONTEXT_MAX = 80_000        # ...and its context is still small; otherwise start fresh with a chat recap
AUTH_ERROR_TEXT = (f"Claude's login on this host has expired, so the editor can't run right now. To fix it, open a "
                   f"terminal on the host and run `claude auth login` as {AGENT_USER} (it opens a browser sign-in), "
                   "then send your message again.")
_AUTH_PATTERNS = ("failed to authenticate", "claude auth login", "authentication_error", "oauth token has expired",
                  "invalid api key", "please run /login", "not logged in")
AGENT_RESUME_FLAG = "--resume"
WORK_DIR = APP.get("work_dir") or os.path.join(AGENT_HOME, "apps", APP_SLUG)
STATE_DIR = APP.get("state_dir") or os.path.join(AGENT_HOME, ".local", "share", "appdock-flipchat", APP_SLUG)
JOBS_DIR = os.path.join(STATE_DIR, "jobs")
HISTORY_FILE = os.path.join(STATE_DIR, "history.json")
STATE_FILE = os.path.join(STATE_DIR, "state.json")
CHECKS_DIR = os.path.join(STATE_DIR, "checks")
UPLOADS_DIR = os.path.join(STATE_DIR, "uploads")     # images attached in the chat (outside the app's source)
GENERATED_DIR = os.path.join(STATE_DIR, "generated") # images made by tools/genimage during editor runs
ASSET_MAX_BYTES = 30_000_000
_ASSET_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
UPLOAD_MAX_BYTES = 15_000_000                        # per image (the client downscales phone photos first)
UPLOAD_MAX_PER_MSG = 8
_UPLOAD_TYPES = {"image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif"}
_UPLOAD_MIME = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp", "gif": "image/gif"}
_UPLOAD_ID_RE = re.compile(r"^[0-9]{10}-[0-9a-f]{12}\.(jpg|png|webp|gif)$")
RESTART_LOG = os.path.join(WORK_DIR, ".appdock", "last-restart.log")

UNIT_PREFIX = APP.get("unit_prefix") or f"appdock-fc-{APP_SLUG}-"
SYSTEMD_USER = bool(APP.get("systemd_user", True))      # agent units in the user manager (else system units with --uid)
_SYSTEMCTL_SCOPE = ["--user"] if SYSTEMD_USER else []
# Restart on Reload: {"mode": "docker"} (Appdock) or {"mode": "systemd", "service": ..., "user": bool, "unit_prefix": ...}
RESTART = APP.get("restart") or {"mode": "docker"}
# "trigger" = App Garden (~/appdock) editing itself: Reload runs RESTART["check"] (syntax + smoke test), then writes
# RESTART["file"]; the root path unit appdock-safe-restart.path restarts appdock, health-checks it and rolls back
# to the last good commit if it does not come back. Notes from that watchdog land in the chat via RESTART["note_file"].
_SELF_RESTART = RESTART.get("mode") in ("systemd", "trigger")
BACKEND_SPEC = APP.get("backend_spec")     # None = walk WORK_DIR (Appdock); else [(subdir, exts, names), ...]
# Background checks after a run: URL to load (defaults to the Appdock app's internal port).
CHECK_URL = APP.get("check_url") or (f"http://127.0.0.1:{APP_INTERNAL_PORT}/" if APP_INTERNAL_PORT else "")
CHECK_SCRIPT = os.path.join(APPDOCK_DIR, "flipchat", "check_app.js")
GIT_MAX_FILE = 5_000_000            # never commit files bigger than this
RUNTIME_MAX_SEC = 1800

SYSTEMD_RUN_BIN = "/usr/bin/systemd-run"
SYSTEMCTL_BIN = "/bin/systemctl"
RUNUSER_BIN = "/usr/sbin/runuser"
GIT_BIN = "/usr/bin/git"
DOCKER_BIN = "/usr/bin/docker"

ALLOWED_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("100.64.0.0/10"),
)

PROMPT_PREAMBLE = APP.get("prompt_preamble") or (
    f"You are editing the owner's self-hosted web app '{APP_NAME}'"
    + (f" ({APP_DESC})" if APP_DESC else "") +
    f" in the current directory ({WORK_DIR}). "
    "It is a Docker Compose app (compose.yaml + Dockerfile) whose source folder is bind-mounted into the container at /app. "
    f"The container listens on port 3000; Appdock publishes it on 127.0.0.1:{APP_INTERNAL_PORT} and serves it to the "
    f"owner on port {APP_PORT} through a proxy that injects this editor (never remove or depend on that). "
    "The starter is a zero-dependency Node server (server.js) serving static files from public/; see CLAUDE.md. "
    "You may restructure it freely: add npm dependencies (package.json), switch frameworks, or add services such as "
    "a database or cache by editing compose.yaml (keep the web service named 'web', keep its port mapping "
    f"127.0.0.1:{APP_INTERNAL_PORT}:3000, give new services no host ports, persist data in ./data or named volumes). "
    "Make the change the user asks for and keep edits focused. Rules: only touch files inside this directory; "
    "never touch other apps (~/apps/*), Appdock itself (~/appdock), other Docker containers/projects, or any system or user "
    "service; don't run sudo; don't run docker compose up/down/restart yourself (Appdock rebuilds and restarts this app "
    "when the user presses Reload: static files under public/ need no restart; other code changes trigger a restart; "
    "changes to Dockerfile, compose.yaml or dependency files trigger a rebuild). "
    "You may read the app's logs with `docker compose -p " + COMPOSE_PROJECT + " logs --tail 100`; the last rebuild/restart "
    f"output is in .appdock/last-restart.log. Don't delete user data in data/. Never print secrets. "
    "When done, briefly say what changed in the app (not which files) and remind the user to press Reload."
    "\n\nUser request:\n\n"
)

_JOB_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_SAFE_CODE_EXTS = (".py", ".html", ".js", ".css")

# ── Process-level state ──────────────────────────────────────────────────────

BOOT_ID = secrets.token_hex(8)
_lock = threading.RLock()


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


# Files Appdock snapshots / watches: everything under WORK_DIR except dot-dirs, data/, node_modules, binaries.
_SKIP_DIRS = {"node_modules", "data", "__pycache__", "dist", "build", "venv", ".venv"}
_CODE_EXTS = (".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".html", ".htm", ".css", ".md", ".py",
              ".sh", ".yaml", ".yml", ".toml", ".txt", ".svg", ".sql", ".webmanifest", ".vue", ".svelte", ".ini", ".conf")
_CODE_NAMES = ("Dockerfile", "Makefile", ".dockerignore", ".gitignore")
_REBUILD_NAMES = ("Dockerfile", "compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml",
                  "package.json", "package-lock.json", "requirements.txt", ".dockerignore")
_STATIC_DIRS = ("public",)
_MAX_FILE = 2_000_000


def _walk_code_files():
    out = []
    for root, dirs, files in os.walk(WORK_DIR):
        rel_root = os.path.relpath(root, WORK_DIR)
        depth = 0 if rel_root == "." else rel_root.count(os.sep) + 1
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in _SKIP_DIRS and depth < 6)
        for name in sorted(files):
            if ".bak" in name or not (name.endswith(_CODE_EXTS) or name in _CODE_NAMES):
                continue
            if name.startswith(".") and name not in _CODE_NAMES:
                continue
            rel = name if rel_root == "." else os.path.join(rel_root, name)
            fp = os.path.join(WORK_DIR, rel)
            try:
                if os.path.islink(fp) or not os.path.isfile(fp) or os.path.getsize(fp) > _MAX_FILE:
                    continue
            except OSError:
                continue
            out.append(rel)
    return out


def _spec_files(spec, allow_symlinks):
    """Files matching [(subdir, exts, names)] (non-recursive), skipping dotfiles and *.bak*."""
    out = []
    for item in spec:
        sub, exts = item[0], tuple(item[1])
        names = tuple(item[2]) if len(item) > 2 else ()
        d = os.path.join(WORK_DIR, sub)
        try:
            entries = os.listdir(d)
        except OSError:
            continue
        for name in sorted(entries):
            if name.startswith(".") or ".bak" in name or not (name.endswith(exts) or name in names):
                continue
            rel = os.path.join(sub, name) if sub else name
            fp = os.path.join(WORK_DIR, rel)
            if os.path.isfile(fp) and (allow_symlinks or not os.path.islink(fp)):
                out.append(rel)
    return out


def _hash_py_files():
    """Return {relpath: sha256} for files whose change needs a restart on Reload."""
    hashes = {}
    if BACKEND_SPEC is not None:
        for rel in _spec_files(BACKEND_SPEC, allow_symlinks=True):
            try:
                hashes[rel] = _sha256_file(os.path.join(WORK_DIR, rel))
            except OSError:
                pass
        return hashes
    for rel in _walk_code_files():
        if rel.split(os.sep, 1)[0] in _STATIC_DIRS or rel.endswith(".md"):
            continue
        try:
            hashes[rel] = _sha256_file(os.path.join(WORK_DIR, rel))
        except OSError:
            pass
    return hashes


_INITIAL_PY_HASHES = _hash_py_files()


def _backend_py_changes():
    """Return (any_changed: bool, changed_existing_files: list[str], deleted_files: list[str])."""
    current = _hash_py_files()
    changed = [
        name for name, digest in current.items()
        if _INITIAL_PY_HASHES.get(name) != digest
    ]
    deleted = [
        name for name in _INITIAL_PY_HASHES
        if name not in current
    ]
    return bool(changed or deleted), sorted(changed), sorted(deleted)


# ── Ownership & state dir helpers ────────────────────────────────────────────

def _agent_uid_gid():
    try:
        pw = pwd.getpwnam(AGENT_USER)
        return pw.pw_uid, pw.pw_gid
    except KeyError:
        return 1000, 1000


def _chown_to_agent(path):
    if os.geteuid() == 0:
        uid, gid = _agent_uid_gid()
        try:
            os.chown(path, uid, gid)
        except OSError:
            pass


def _ensure_state_dirs():
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    try:
        os.chmod(STATE_DIR, 0o700)
    except OSError:
        pass
    _chown_to_agent(STATE_DIR)
    os.makedirs(JOBS_DIR, mode=0o700, exist_ok=True)
    _chown_to_agent(JOBS_DIR)
    os.makedirs(GENERATED_DIR, mode=0o700, exist_ok=True)
    _chown_to_agent(GENERATED_DIR)


def _read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _write_json(path, data):
    _ensure_state_dirs()
    tmp = path + ".tmp." + secrets.token_hex(4)
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    _chown_to_agent(tmp)
    os.replace(tmp, path)


def _load_state():
    data = _read_json(STATE_FILE, {})
    return data if isinstance(data, dict) else {}


def _save_state(state):
    _write_json(STATE_FILE, state)


def _load_history():
    data = _read_json(HISTORY_FILE, [])
    return data if isinstance(data, list) else []


def _save_history(messages):
    _write_json(HISTORY_FILE, messages)


# ── Git: every finished run is a plain commit in the app's own folder ────────
# (Replaces the old snapshots.git + Undo button. The owner asks the agent to undo; it uses this history.)

_GIT_ID = ["-c", "user.name=Appdock editor", "-c", "user.email=editor@appgarden.local", "-c", "commit.gpgsign=false"]
_DEFAULT_GITIGNORE = "node_modules/\ndata/\n.appdock/\n.env\n.env.*\n__pycache__/\n*.pyc\n*.log\n*.bak*\n"
_EXCLUDE_MARK = "# appdock-editor safety rules (managed by flipchat.py)"
_EXCLUDE_RULES = [
    ".env", ".env.*", "*.env", "*.pem", "*.key", "*.p12", "id_rsa*", "*secret*", "*token*.json", "*credentials*",
    "*.sqlite", "*.sqlite3", "*.db", "*.db-journal", "*.db-wal", "*.db-shm",
    "node_modules/", "data/", ".appdock/", "__pycache__/", "*.pyc", "*.bak", "*.bak-*", "*.bak.*", "*.log",
    "*.mp4", "*.mov", "*.mkv", "*.mp3", "*.m4a", "*.m4b", "*.flac", "*.wav", "*.zip", "*.tgz", "*.tar", "*.tar.gz",
    "*.7z", "*.epub", "*.cbz", "*.cbr", "*.pdf", "*.iso", "*.heic",
]


def _run_as_agent(cmd, timeout=60, input_data=None, text=True, cwd=None, env=None):
    if os.geteuid() == 0:
        full_cmd = [RUNUSER_BIN, "-u", AGENT_USER, "--"] + list(cmd)
    else:
        full_cmd = list(cmd)
    return subprocess.run(
        full_cmd,
        input=input_data,
        capture_output=True,
        text=text,
        timeout=timeout,
        cwd=cwd,
        env=env,
    )


def _git(args, timeout=60):
    return _run_as_agent([GIT_BIN, "-C", WORK_DIR] + _GIT_ID + list(args), timeout=timeout, cwd=WORK_DIR)


def _write_as_agent(path, content, append=False):
    with open(path, "a" if append else "w", encoding="utf-8") as f:
        f.write(content)
    _chown_to_agent(path)


def _ensure_git_repo():
    """git init the app folder if needed (with a safe .gitignore) and keep the managed exclude rules present."""
    if not os.path.isdir(os.path.join(WORK_DIR, ".git")):
        r = _git(["init", "-q", "-b", "main"])
        if r.returncode != 0:
            raise RuntimeError(f"git init failed: {(r.stderr or '').strip()[:300]}")
        gi = os.path.join(WORK_DIR, ".gitignore")
        if not os.path.exists(gi):
            _write_as_agent(gi, _DEFAULT_GITIGNORE)
    ex = os.path.join(WORK_DIR, ".git", "info", "exclude")
    try:
        cur = open(ex, encoding="utf-8").read() if os.path.exists(ex) else ""
    except OSError:
        cur = ""
    if _EXCLUDE_MARK not in cur:
        os.makedirs(os.path.dirname(ex), exist_ok=True)
        _chown_to_agent(os.path.dirname(ex))
        _write_as_agent(ex, ("\n" if cur and not cur.endswith("\n") else "") + _EXCLUDE_MARK + "\n" +
                        "\n".join(_EXCLUDE_RULES) + "\n", append=True)


def _git_head():
    r = _git(["rev-parse", "--verify", "-q", "HEAD"], timeout=15)
    return r.stdout.strip() if r.returncode == 0 else ""


def _git_pathspecs():
    """What the per-run commit covers: everything (Appdock apps) or the app's snapshot_spec code files."""
    spec = APP.get("snapshot_spec")
    if not spec:
        return ["."]
    out = []
    for sub, exts, names in spec:
        pre = (sub.strip("/") + "/") if sub else ""
        out += [f":(glob){pre}*{e}" for e in exts] + [f"{pre}{n}" for n in names]
    return out + [".gitignore", "CLAUDE.md"]


def git_commit_all(message):
    """Stage everything (minus ignored/oversized files) and commit if anything changed. Returns the new hash or ""."""
    with _lock:
        _ensure_git_repo()
        specs = _git_pathspecs()
        if specs == ["."]:
            r = _git(["add", "-A"], timeout=120)
        else:
            # External apps with snapshot_spec: commit only code files (their folders may also hold user data)
            st = _git(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--"] + specs, timeout=60)
            files = [e[3:] for e in (st.stdout or "").split("\0") if len(e) > 3]
            if not files:
                return ""
            r = _git(["add", "-A", "--"] + files, timeout=120)
        if r.returncode != 0:
            raise RuntimeError(f"git add failed: {(r.stderr or '').strip()[:300]}")
        staged = _git(["diff", "--cached", "--name-only", "--diff-filter=AM", "-z"], timeout=30)
        big = []
        for rel in [x for x in (staged.stdout or "").split("\0") if x]:
            try:
                if os.path.getsize(os.path.join(WORK_DIR, rel)) > GIT_MAX_FILE:
                    big.append(rel)
            except OSError:
                pass
        if big:
            _git(["rm", "--cached", "-q", "--"] + big, timeout=30)
            _write_as_agent(os.path.join(WORK_DIR, ".git", "info", "exclude"),
                            "".join("/" + re.sub(r"([*?\[\]!#])", r"\\\1", b) + "\n" for b in big), append=True)
        if _git(["diff", "--cached", "--quiet"], timeout=30).returncode == 0:
            return ""
        c = _git(["commit", "-q", "--no-verify", "-m", message], timeout=60)
        if c.returncode != 0:
            raise RuntimeError(f"git commit failed: {(c.stderr or c.stdout or '').strip()[:300]}")
        return _git_head()


def _changed_files_between(a, b):
    """Files changed from commit a to commit b (a may be '' for a brand-new repo)."""
    if not b or a == b:
        return []
    if a:
        r = _git(["diff", "--name-only", "--no-renames", a, b], timeout=30)
    else:
        r = _git(["show", "--name-only", "--format=", b], timeout=30)
    return sorted({ln.strip() for ln in (r.stdout or "").splitlines() if ln.strip()}) if r.returncode == 0 else []


# ── Systemd unit / job lifecycle helpers ─────────────────────────────────────

def _unit_name(job_id):
    return f"{UNIT_PREFIX}{job_id}.service"


def _is_unit_active(job_id):
    """Return True if the transient systemd unit for job_id is still active."""
    try:
        res = subprocess.run(
            [SYSTEMCTL_BIN] + _SYSTEMCTL_SCOPE + ["is-active", _unit_name(job_id)],
            capture_output=True,
            text=True,
            timeout=5,
        )
        state = res.stdout.strip()
        return state in ("active", "activating", "reloading")
    except Exception:
        return False


def _job_log_path(job_id):
    return os.path.join(JOBS_DIR, f"{job_id}.log")


def _job_err_path(job_id):
    return os.path.join(JOBS_DIR, f"{job_id}.err")


# ── Per-run transcript metadata (jobs/<run_id>.meta.json next to the raw stream-json .log) ──
# The .log holds Claude Code's full stream-json output (assistant text, thinking, tool_use, tool_result,
# result with cost/duration). It does not contain what we sent in, so the prompt, steers, timing and outcome
# are recorded here. Read by the Appdock transcript viewer (~/appdock/transcripts.js). Never raises.

def _run_meta_path(run_id):
    return os.path.join(JOBS_DIR, f"{run_id}.meta.json")


def _update_run_meta(run_id, append=None, **fields):
    try:
        p = _run_meta_path(run_id)
        data = _read_json(p, {})
        if not isinstance(data, dict):
            data = {}
        data.setdefault("run_id", run_id)
        data.setdefault("app", APP_SLUG)
        data.setdefault("app_name", APP_NAME)
        data.setdefault("profile", PROFILE)
        data.update(fields)
        for key, item in (append or {}).items():
            lst = data.get(key) if isinstance(data.get(key), list) else []
            lst.append(item)
            data[key] = lst
        data["meta_version"] = 1
        _write_json(p, data)
    except Exception:
        pass


# ── Steering: agent stdin is a FIFO we hold open; extra user messages are written into it ──

_stdin = {}                      # run_id -> {"fd": int, "last_write": float}
_stdin_lock = threading.Lock()


def _job_fifo_path(job_id):
    return os.path.join(JOBS_DIR, f"{job_id}.in")


def _user_msg_line(text):
    """One stream-json user message (plain text)."""
    return (json.dumps({"type": "user", "message": {"role": "user", "content": text},
                        "parent_tool_use_id": None, "session_id": ""}) + "\n").encode("utf-8")


def _write_all(fd, data, timeout=10.0):
    """Write all bytes to a non-blocking fd, waiting for room up to timeout. Returns True on success."""
    import select
    deadline = time.time() + timeout
    while data:
        try:
            n = os.write(fd, data)
            data = data[n:]
        except BlockingIOError:
            left = deadline - time.time()
            if left <= 0:
                return False
            select.select([], [fd], [], min(left, 1.0))
    return True


def _write_stdin(run_id, text):
    """Write a user message into a running agent's stdin. Returns True on success."""
    with _stdin_lock:
        ent = _stdin.get(run_id)
        if not ent:
            return False
        try:
            if not _write_all(ent["fd"], _user_msg_line(text), timeout=15.0):
                return False
        except OSError:
            return False
        ent["last_write"] = time.time()
        return True


def _last_log_event_type(run_id):
    try:
        with open(_job_log_path(run_id), "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 65536))
            lines = [l for l in f.read().splitlines() if l.strip()]
        return json.loads(lines[-1]).get("type") if lines else None
    except Exception:
        return None


def _stdin_closer(run_id):
    """Close the agent's stdin once it has finished its turn (so it exits), and clean up the FIFO."""
    started = time.time()
    while True:
        time.sleep(1.0)
        with _stdin_lock:
            ent = _stdin.get(run_id)
            if not ent:
                break
            idle = time.time() - ent["last_write"] > 1.5
            done_turn = idle and _last_log_event_type(run_id) == "result"
            gone = time.time() - started > 10 and not _is_unit_active(run_id)
            if done_turn or gone or time.time() - started > RUNTIME_MAX_SEC + 60:
                try:
                    os.close(ent["fd"])
                except OSError:
                    pass
                _stdin.pop(run_id, None)
                break
    while time.time() - started < RUNTIME_MAX_SEC + 120 and _is_unit_active(run_id):
        time.sleep(2)
    try:
        os.unlink(_job_fifo_path(run_id))
    except OSError:
        pass


# ── NDJSON stream-json parser ────────────────────────────────────────────────

def _truncate(text, limit=80):
    s = " ".join(str(text).split())
    if len(s) <= limit:
        return s
    return s[: max(1, limit - 1)].rstrip() + "…"


def _extract_param_dicts(su):
    """Collect candidate parameter dicts from step_update (preferring tool_info.parameters)."""
    dicts = []
    tool_info = su.get("tool_info")
    if isinstance(tool_info, dict):
        for k in ("parameters", "arguments", "args", "input", "tool_input", "params"):
            v = tool_info.get(k)
            if isinstance(v, str):
                try:
                    v = json.loads(v)
                except Exception:
                    v = None
            if isinstance(v, dict):
                dicts.append(v)
        dicts.append(tool_info)
    for k in ("parameters", "arguments", "args", "input", "tool_input", "params"):
        v = su.get(k)
        if isinstance(v, str):
            try:
                v = json.loads(v)
            except Exception:
                v = None
        if isinstance(v, dict):
            dicts.append(v)
    dicts.append(su)
    return dicts


def _format_tool_label(tool_name, su):
    """Build a short readable progress label like 'edit_file server.py' or 'run_command: grep -n …'."""
    name = str(tool_name or "step").strip()
    path_keys = (
        "Path", "path", "AbsolutePath", "absolute_path",
        "TargetFile", "target_file", "FilePath", "file_path",
        "file", "File", "SearchPath", "DirectoryPath", "ScriptPath",
    )
    text_keys = (
        "CommandLine", "command", "cmd",
        "Query", "query", "Pattern", "pattern",
        "toolSummary", "tool_summary", "summary", "title", "Description", "description",
        "url", "Url", "Prompt", "prompt",
    )

    param_dicts = _extract_param_dicts(su)

    for d in param_dicts:
        for k in path_keys:
            val = d.get(k)
            if isinstance(val, str) and val.strip():
                raw = val.strip().rstrip("/")
                base = os.path.basename(raw) or raw
                return _truncate(f"{name} {base}", 80)

    for d in param_dicts:
        for k in text_keys:
            val = d.get(k)
            if isinstance(val, str) and val.strip():
                return _truncate(f"{name}: {val.strip()}", 80)

    return _truncate(name, 80)


_FRIENDLY_TOOL = {
    "Read": "Looking through the app…", "Grep": "Looking through the app…", "Glob": "Looking through the app…",
    "LS": "Looking through the app…", "Edit": "Making changes…", "MultiEdit": "Making changes…",
    "Write": "Making changes…", "NotebookEdit": "Making changes…", "Bash": "Checking things…",
    "WebFetch": "Looking something up…", "WebSearch": "Looking something up…", "TodoWrite": "Planning…",
    "Task": "Working…",
}


def _claude_tool_label(block):
    return _FRIENDLY_TOOL.get(str(block.get("name") or ""), "Working…")


def _parse_claude_event(obj):
    """Claude Code stream-json (--verbose). Returns parse tuple, or None if not a Claude event."""
    t = obj.get("type")
    if "event" in obj or t not in ("system", "assistant", "user", "result", "rate_limit_event", "stream_event"):
        return None
    sid = obj.get("session_id")
    if t == "system":
        if obj.get("subtype") == "init":
            return {"type": "init", "conversation_id": sid}, sid, False
        return None, sid, False
    if t == "assistant":
        msg = obj.get("message") if isinstance(obj.get("message"), dict) else {}
        blocks = msg.get("content") if isinstance(msg.get("content"), list) else []
        mid = msg.get("id") or "m"
        texts = [b.get("text", "").strip() for b in blocks
                 if isinstance(b, dict) and b.get("type") == "text"
                 and isinstance(b.get("text"), str) and b.get("text").strip()]
        if texts:
            return {"type": "text", "step_index": mid, "text": "\n\n".join(texts)}, sid, False
        for i, b in enumerate(blocks):
            if isinstance(b, dict) and b.get("type") == "tool_use":
                return {"type": "progress", "step_index": b.get("id") or f"{mid}-{i}", "state": "DONE",
                        "label": _claude_tool_label(b)}, sid, False
        return None, sid, False
    if t == "result":
        ok = (not obj.get("is_error")) and obj.get("subtype") == "success"
        resp = obj.get("result")
        if not isinstance(resp, str):
            resp = ""
        if not ok and not resp:
            errs = obj.get("errors")
            resp = "; ".join(map(str, errs)) if isinstance(errs, list) and errs else str(obj.get("subtype") or "error")
        return {"type": "result", "status": "SUCCESS" if ok else "ERROR", "response": resp}, sid, True
    return None, sid, False


def parse_stream_line(raw_line):
    """Parse one NDJSON line from agy --output-format stream-json.

    Returns (ui_event_or_None, conversation_id_or_None, is_result_bool).
    """
    line = raw_line.strip()
    if not line:
        return None, None, False

    try:
        obj = json.loads(line)
    except Exception:
        # Stray non-JSON stdout line
        return {"type": "progress", "label": _truncate(line, 80)}, None, False

    if not isinstance(obj, dict):
        return None, None, False

    claude_ev = _parse_claude_event(obj)
    if claude_ev is not None:
        return claude_ev

    ev = str(obj.get("event") or obj.get("type") or "").lower()
    cid = obj.get("conversation_id")

    if ev == "init":
        init_obj = obj.get("init") if isinstance(obj.get("init"), dict) else {}
        cid = cid or init_obj.get("conversation_id")
        return {"type": "init", "conversation_id": cid}, cid, False

    if ev == "result":
        res = obj.get("result") if isinstance(obj.get("result"), dict) else obj
        cid = cid or res.get("conversation_id")
        status = str(res.get("status") or obj.get("status") or "SUCCESS")
        response = res.get("response")
        if response is None:
            response = res.get("text") or res.get("error") or obj.get("response") or ""
        return {
            "type": "result",
            "status": status,
            "response": str(response),
        }, cid, True

    if ev == "error":
        msg = obj.get("error") or obj.get("message") or "Agent error"
        if isinstance(msg, dict):
            msg = msg.get("message") or json.dumps(msg)[:200]
        return {"type": "error", "message": str(msg)}, cid, False

    if ev == "step_update":
        su = obj.get("step_update") if isinstance(obj.get("step_update"), dict) else obj
        step_index = su.get("step_index")
        step_type = str(su.get("step_type") or su.get("type") or "")
        state = str(su.get("state") or "")
        st_lower = step_type.lower()

        if st_lower in ("user_input", "system", "metadata"):
            return None, cid, False

        text_delta = su.get("text_delta")
        if st_lower in ("agent_response", "assistant_response", "assistant", "response", "text", "message"):
            if isinstance(text_delta, str) and text_delta:
                return {
                    "type": "text_delta",
                    "step_index": step_index,
                    "text": text_delta,
                }, cid, False
            full_text = su.get("text")
            if isinstance(full_text, str) and full_text:
                return {
                    "type": "text",
                    "step_index": step_index,
                    "text": full_text,
                }, cid, False
            return None, cid, False

        if st_lower in ("thinking", "thought", "reasoning", "planner_thought"):
            if state.upper() in ("ACTIVE", "PENDING", "RUNNING", "IN_PROGRESS", "QUEUED"):
                return None, cid, False
            return {
                "type": "progress",
                "step_index": step_index,
                "state": state,
                "label": "Thinking…",
            }, cid, False

        # Emit only one line per tool step (skip ACTIVE/PENDING; show DONE/ERROR/etc.)
        if state.upper() in ("ACTIVE", "PENDING", "RUNNING", "IN_PROGRESS", "QUEUED"):
            return None, cid, False

        tool_info = su.get("tool_info") if isinstance(su.get("tool_info"), dict) else {}
        tool_name = (
            su.get("tool_name")
            or tool_info.get("name")
            or tool_info.get("tool_name")
            or su.get("name")
            or su.get("tool")
            or step_type
            or "step"
        )
        label = _format_tool_label(tool_name, su)
        return {
            "type": "progress",
            "step_index": step_index,
            "state": state,
            "label": label,
        }, cid, False

    # Unknown JSON event — ignore silently unless it has a clear short message
    if ev and ev not in ("ping", "heartbeat", "usage", "metrics"):
        msg = obj.get("message")
        if isinstance(msg, str) and msg.strip():
            return {"type": "progress", "label": _truncate(f"{ev}: {msg.strip()}", 80)}, cid, False
    return None, cid, False


def _summarize_job_log(job_id, stopped=False):
    """Parse the full log/err for a completed job to extract final reply & progress."""
    log_path = _job_log_path(job_id)
    err_path = _job_err_path(job_id)

    conversation_id = None
    result_response = None
    result_status = None
    result_parts = []
    errors = []
    text_by_step = {}
    step_order = []
    progress_by_step = {}
    progress_order = []

    if os.path.isfile(log_path):
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    ev, cid, is_res = parse_stream_line(line)
                    if cid:
                        conversation_id = cid
                    if not ev:
                        continue
                    etype = ev.get("type")
                    if etype == "text_delta":
                        idx = ev.get("step_index", 0)
                        if idx not in text_by_step:
                            text_by_step[idx] = []
                            step_order.append(idx)
                        text_by_step[idx].append(ev.get("text", ""))
                    elif etype == "text":
                        idx = ev.get("step_index", 0)
                        tval = ev.get("text", "")
                        if idx not in text_by_step:
                            step_order.append(idx)
                            text_by_step[idx] = [tval]
                        elif tval and tval != "".join(text_by_step[idx]):
                            text_by_step[idx].append("\n\n" + tval)
                    elif etype == "progress":
                        idx = ev.get("step_index")
                        label = ev.get("label", "")
                        if not label or label == "Thinking…":
                            continue
                        key = idx if idx is not None else f"anon-{len(progress_order)}"
                        if key not in progress_by_step:
                            progress_order.append(key)
                        progress_by_step[key] = label
                    elif etype == "error":
                        errors.append(ev.get("message", "Error"))
                    elif is_res:
                        result_status = ev.get("status")
                        result_response = ev.get("response")
                        if (result_response or "").strip():
                            result_parts.append(result_response.strip())
        except OSError:
            pass

    err_tail = ""
    if os.path.isfile(err_path):
        try:
            with open(err_path, "r", encoding="utf-8", errors="replace") as f:
                err_text = f.read().strip()
            if err_text:
                err_tail = err_text[-600:]
        except OSError:
            pass

    progress_lines = [progress_by_step[k] for k in progress_order][-30:]
    text_parts = [
        "".join(text_by_step[idx]).strip()
        for idx in step_order
        if "".join(text_by_step[idx]).strip()
    ]
    accumulated_text = "\n\n".join(text_parts)
    interim = []

    if stopped:
        status = "stopped"
        if len(text_parts) > 1:
            interim = text_parts[:-1]
            final_text = text_parts[-1] + "\n\n(Stopped by user.)"
        else:
            final_text = (text_parts[0] + "\n\n(Stopped by user.)") if text_parts else "Stopped by user."
    elif result_response is not None:
        st_upper = (result_status or "SUCCESS").upper()
        status = "success" if st_upper in ("SUCCESS", "OK", "COMPLETED") else "error"
        parts = list(text_parts)
        for rp in result_parts:
            if not parts or parts[-1] != rp:
                parts.append(rp)
        if len(parts) > 1:
            interim = parts[:-1]
            final_text = parts[-1]
        else:
            final_text = parts[0] if parts else f"Finished ({result_status})."
    elif text_parts:
        status = "error" if errors else "success"
        if len(text_parts) > 1:
            interim = text_parts[:-1]
            final_text = text_parts[-1]
        else:
            final_text = text_parts[0]
    elif errors:
        status = "error"
        final_text = "\n".join(errors)
    elif err_tail:
        status = "error"
        final_text = f"Agent exited with an error:\n{err_tail}"
    else:
        status = "error"
        final_text = "Agent finished without producing a response."

    return {
        "conversation_id": conversation_id,
        "status": status,
        "text": final_text,
        "interim": interim,
        "progress": progress_lines,
    }


def _image_kind(data):
    """Detect the image type from magic bytes (never trust the declared type alone)."""
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return ""


def _save_upload(data):
    kind = _image_kind(data)
    if not kind:
        raise ValueError("Only JPEG, PNG, WebP or GIF images are supported.")
    _ensure_state_dirs()
    os.makedirs(UPLOADS_DIR, mode=0o700, exist_ok=True)
    _chown_to_agent(UPLOADS_DIR)
    img_id = f"{int(time.time())}-{secrets.token_hex(6)}.{kind}"
    fp = os.path.join(UPLOADS_DIR, img_id)
    with open(fp, "wb") as f:
        f.write(data)
    try:
        os.chmod(fp, 0o600)
    except OSError:
        pass
    _chown_to_agent(fp)
    return img_id


def _clean_image_ids(raw):
    """Validate a list of uploaded image ids from a request. Returns (ids, error)."""
    if raw in (None, ""):
        return [], ""
    if not isinstance(raw, list):
        return [], "images must be a list"
    if len(raw) > UPLOAD_MAX_PER_MSG:
        return [], f"At most {UPLOAD_MAX_PER_MSG} images per message."
    ids = []
    for x in raw:
        if not isinstance(x, str) or not _UPLOAD_ID_RE.match(x) or not os.path.isfile(os.path.join(UPLOADS_DIR, x)):
            return [], "Unknown image; please attach it again."
        if x not in ids:
            ids.append(x)
    return ids, ""


def _with_images(message, image_ids):
    """The agent's prompt text: the user's words plus the absolute paths of attached images."""
    if not image_ids:
        return message
    paths = "\n".join("- " + os.path.join(UPLOADS_DIR, i) for i in image_ids)
    head = message if message else "(The user sent only image(s), no text. Look at them and respond to what they show.)"
    return (head + "\n\nAttached image(s) from the user. Open each one with the Read tool to see it before answering:\n"
            + paths + "\nThese files are chat attachments outside the app. If the user wants an image used in the app, "
            "copy it into this app's folder (for example with Bash cp) and reference the copy; never reference these "
            "paths from the app itself.")


def _build_history_recap(history, exclude_job_id=None, max_messages=10, max_total_chars=2400):
    """Build a compact truncated recap of recent chat messages for a fresh conversation."""
    items = [
        m for m in (history or [])
        if isinstance(m, dict) and (not exclude_job_id or m.get("job_id") != exclude_job_id)
    ]
    if not items:
        return ""
    recent = items[-max_messages:]
    lines = []
    total = 0
    for m in recent:
        role = "User" if m.get("role") == "user" else "Assistant"
        text = " ".join(str(m.get("text") or "").split())
        if m.get("images"):
            text = (text + " " if text else "") + f"[{len(m['images'])} image(s) attached]"
        if not text:
            continue
        if len(text) > 220:
            text = text[:219].rstrip() + "…"
        entry = f"{role}: {text}"
        if total + len(entry) > max_total_chars:
            break
        lines.append(entry)
        total += len(entry) + 1
    if not lines:
        return ""
    return "Recent chat history (for context):\n" + "\n".join(lines) + "\n\n"


def _build_prompt(message, recap=""):
    if recap:
        marker = "\n\nUser request:\n\n"
        if PROMPT_PREAMBLE.endswith(marker):
            prefix = PROMPT_PREAMBLE[:-len(marker)]
            return f"{prefix}\n\n{recap}User request:\n\n{message}"
        return f"{PROMPT_PREAMBLE}{recap}{message}"
    return PROMPT_PREAMBLE + message


def _launch_agent_unit(run_id, full_prompt, conversation_id=None):
    """Create log/err files and launch a transient systemd unit running the agent."""
    log_path = _job_log_path(run_id)
    err_path = _job_err_path(run_id)
    for p in (log_path, err_path):
        with open(p, "wb"):
            pass
        try:
            os.chmod(p, 0o600)
        except OSError:
            pass
        _chown_to_agent(p)

    uid, _ = _agent_uid_gid()

    # Prompt goes in over a FIFO (stream-json input) so later messages can steer the run.
    fifo = _job_fifo_path(run_id)
    stdin_fd = None
    try:
        if os.path.exists(fifo):
            os.unlink(fifo)
        os.mkfifo(fifo, 0o600)
        _chown_to_agent(fifo)
        stdin_fd = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)   # RDWR: never blocks, and keeps the pipe open for steering
        try:
            import fcntl
            fcntl.fcntl(stdin_fd, 1031, 1 << 20)   # F_SETPIPE_SZ: 1 MiB so a long prompt fits before the agent starts reading
        except OSError:
            pass
        if not _write_all(stdin_fd, _user_msg_line(full_prompt), timeout=0.5):
            raise OSError("prompt did not fit the agent's stdin pipe")
    except OSError:
        if stdin_fd is not None:
            try:
                os.close(stdin_fd)
            except OSError:
                pass
        stdin_fd = None

    if stdin_fd is not None:
        agy_cmd = [AGENT_BIN, "-p", "--input-format", "stream-json"] + list(AGENT_FLAGS)
    else:
        agy_cmd = [AGENT_BIN, "-p", full_prompt] + list(AGENT_FLAGS)
    if conversation_id:
        agy_cmd.extend([AGENT_RESUME_FLAG, str(conversation_id)])

    cmd = [
        SYSTEMD_RUN_BIN,
    ] + (["--user"] if SYSTEMD_USER else [f"--uid={AGENT_USER}", f"--gid={AGENT_USER}"]) + [
        f"--unit={UNIT_PREFIX}{run_id}",
        "--collect",
        "-p", f"WorkingDirectory={WORK_DIR}",
        "-p", f"RuntimeMaxSec={RUNTIME_MAX_SEC}",
        "-p", f"StandardOutput=file:{log_path}",
        "-p", f"StandardError=file:{err_path}",
    ] + (["-p", f"StandardInput=file:{fifo}"] if stdin_fd is not None else []) + [
        "-E", f"HOME={AGENT_HOME}",
        "-E", f"USER={AGENT_USER}",
        "-E", f"XDG_RUNTIME_DIR=/run/user/{uid}",
        "-E", f"PATH={AGENT_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin",
        "-E", "ENABLE_CLAUDEAI_MCP_SERVERS=false",
        "-E", f"FLIPCHAT_GENERATED_DIR={GENERATED_DIR}",
        "-E", f"FLIPCHAT_UPLOADS_DIR={UPLOADS_DIR}",
        "-E", "GIT_AUTHOR_NAME=Appdock editor", "-E", "GIT_AUTHOR_EMAIL=editor@appgarden.local",
        "-E", "GIT_COMMITTER_NAME=Appdock editor", "-E", "GIT_COMMITTER_EMAIL=editor@appgarden.local",
    ] + agy_cmd

    def _drop_stdin():
        if stdin_fd is not None:
            try:
                os.close(stdin_fd)
            except OSError:
                pass
            try:
                os.unlink(fifo)
            except OSError:
                pass

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    except Exception as e:
        _drop_stdin()
        return False, f"Failed to launch agent: {e}"

    if res.returncode != 0:
        _drop_stdin()
        err_msg = (res.stderr or res.stdout or "systemd-run failed").strip()
        return False, f"Failed to start agent unit: {err_msg}"
    if stdin_fd is not None:
        with _stdin_lock:
            _stdin[run_id] = {"fd": stdin_fd, "last_write": time.time()}
        threading.Thread(target=_stdin_closer, args=(run_id,), daemon=True).start()
    _update_run_meta(
        run_id,
        launched_at=time.time(),
        unit=_unit_name(run_id),
        work_dir=WORK_DIR,
        model=AGENT_MODEL,
        resumed_session=conversation_id or None,
        full_prompt=full_prompt,
        argv=[a for a in agy_cmd if a != full_prompt],
    )
    return True, ""


def _is_conversation_error(run_id):
    """Return True if a finished attempt failed due to a missing/stale conversation."""
    log_path = _job_log_path(run_id)
    err_path = _job_err_path(run_id)

    saw_init = False
    saw_success_result = False
    error_chunks = []

    if os.path.isfile(log_path):
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        obj = json.loads(s)
                    except Exception:
                        error_chunks.append(s)
                        continue
                    if not isinstance(obj, dict):
                        continue
                    ev = str(obj.get("event") or obj.get("type") or "").lower()
                    if ev == "system" and obj.get("subtype") == "init":
                        saw_init = True
                    elif ev == "result" and "event" not in obj and not isinstance(obj.get("result"), dict):
                        if (not obj.get("is_error")) and obj.get("subtype") == "success":
                            saw_success_result = True
                        else:
                            error_chunks.append(json.dumps(obj))
                    elif ev == "init":
                        saw_init = True
                    elif ev == "error":
                        error_chunks.append(json.dumps(obj))
                    elif ev == "result":
                        res = obj.get("result") if isinstance(obj.get("result"), dict) else obj
                        st = str(res.get("status") or obj.get("status") or "").upper()
                        if st in ("SUCCESS", "OK", "COMPLETED"):
                            saw_success_result = True
                        else:
                            error_chunks.append(json.dumps(obj))
        except OSError:
            pass

    if saw_success_result:
        return False

    if os.path.isfile(err_path):
        try:
            with open(err_path, "r", encoding="utf-8", errors="replace") as f:
                err_txt = f.read().strip()
            if err_txt:
                error_chunks.append(err_txt)
        except OSError:
            pass

    combined = "\n".join(error_chunks).lower()
    if any(p in combined for p in _AUTH_PATTERNS):
        return False

    if "no conversation found" in combined:
        return True
    if "requested entity was not found" in combined:
        return True
    if "not_found" in combined:
        return True
    if "conversation" in combined and any(
        tok in combined for tok in ("not found", "expired", "stale", "invalid", "does not exist", "unknown", "404")
    ):
        return True
    if "404" in combined and any(
        tok in combined for tok in ("not found", "entity", "conversation", "session", "status", "http", "code")
    ):
        return True

    # Exited before producing an init event while --conversation was passed
    if not saw_init:
        return True

    return False


def _maybe_retry_conversation(job_id):
    """If job_id failed with a conversation-level error, quietly retry ONCE with a fresh conversation."""
    with _lock:
        state = _load_state()
        cj = state.get("current_job")
        if not isinstance(cj, dict) or cj.get("id") != job_id:
            return False
        if cj.get("finalized") or cj.get("stopped") or cj.get("retried"):
            return False
        if not cj.get("used_conversation_id"):
            return False

        run_id = cj.get("run_id") or job_id
        if not _is_conversation_error(run_id):
            return False

        # Clear stale conversation id and retry once with compact history recap
        state.pop(_session_keys(cj.get("test"))[0], None)
        history = _load_history()
        recap = _build_history_recap(history, exclude_job_id=job_id)
        msg = cj.get("message") or ""
        for st in cj.get("steers") or []:
            msg += "\n\n" + st
        full_prompt = _build_prompt(msg, recap=recap)

        retry_run_id = f"{job_id}-r1"
        ok, _ = _launch_agent_unit(retry_run_id, full_prompt, conversation_id=None)
        cj["retried"] = True
        if ok:
            _update_run_meta(run_id, retried_as=retry_run_id, status="retried")
            _update_run_meta(retry_run_id, job_id=job_id, prompt=cj.get("message") or "", retry_of=run_id,
                             started_at=time.time(), status="running",
                             steers=[{"text": t, "ts": None} for t in (cj.get("steers") or [])])
            cj["run_id"] = retry_run_id
            cj["unit"] = _unit_name(retry_run_id)
            cj["used_conversation_id"] = None
            state["current_job"] = cj
            _save_state(state)
            return True

        state["current_job"] = cj
        _save_state(state)
        return False


def _run_metrics(run_id):
    """Per-run numbers from the stream-json log: cost, time, turns, tool calls, context size, session, auth failure."""
    m = {"cost_usd": 0.0, "duration_ms": 0, "turns": 0, "tools": 0, "context_tokens": None,
         "session_id": None, "auth_error": False}
    err_bits = []
    ok_result = False
    try:
        with open(_job_log_path(run_id), "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    o = json.loads(line)
                except Exception:
                    err_bits.append(line[:500])
                    continue
                if not isinstance(o, dict):
                    continue
                t = o.get("type")
                if o.get("session_id"):
                    m["session_id"] = o["session_id"]
                if t == "assistant":
                    msg = o.get("message") or {}
                    for b in msg.get("content") or []:
                        if isinstance(b, dict) and b.get("type") == "tool_use":
                            m["tools"] += 1
                    u = msg.get("usage") or {}
                    ctx = sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_read_input_tokens",
                                                            "cache_creation_input_tokens"))
                    if ctx:
                        m["context_tokens"] = ctx + int(u.get("output_tokens") or 0)
                elif t == "result":
                    m["duration_ms"] += int(o.get("duration_ms") or 0)
                    m["turns"] += int(o.get("num_turns") or 0)
                    mu = o.get("model_usage_since_last_result")
                    if isinstance(mu, dict) and mu:
                        m["cost_usd"] += sum(float((v or {}).get("costUSD") or 0) for v in mu.values())
                    else:
                        m["cost_usd"] = float(o.get("total_cost_usd") or 0)   # cumulative; best effort
                    if o.get("is_error") or o.get("subtype") != "success":
                        err_bits.append(str(o.get("result") or "") + " " + json.dumps(o.get("errors") or ""))
                    else:
                        ok_result = True
                elif t == "system" and o.get("subtype") in ("api_error", "error"):
                    err_bits.append(json.dumps(o)[:800])
    except OSError:
        pass
    try:
        with open(_job_err_path(run_id), "r", encoding="utf-8", errors="replace") as f:
            err_bits.append(f.read()[-3000:])
    except OSError:
        pass
    blob = "\n".join(err_bits).lower()
    m["auth_error"] = (not ok_result) and any(p in blob for p in _AUTH_PATTERNS)
    m["cost_usd"] = round(m["cost_usd"], 4)
    return m


def _session_keys(test):
    """Test runs keep their own Claude session chain so they never resume or pollute the real conversation."""
    if test:
        return "test_conversation_id", "test_conversation_last_used", "test_conversation_context"
    return "conversation_id", "conversation_last_used", "conversation_context"


def _finalize_job(job_id):
    """Idempotently finalize a finished job: summary, git commit, history entry, metrics, background checks."""
    with _lock:
        state = _load_state()
        cj = state.get("current_job")
        if not isinstance(cj, dict) or cj.get("id") != job_id:
            return None
        if cj.get("finalized"):
            return cj

        run_id = cj.get("run_id") or job_id
        test = bool(cj.get("test"))
        stopped = bool(cj.get("stopped"))
        summary = _summarize_job_log(run_id, stopped=stopped)
        met = _run_metrics(run_id)
        if met["auth_error"] and not stopped:
            summary["status"] = "error"
            summary["text"] = AUTH_ERROR_TEXT
        k_id, k_used, k_ctx = _session_keys(test)
        if summary["conversation_id"] and not met["auth_error"]:
            state[k_id] = summary["conversation_id"]
            state[k_used] = time.time()
            state[k_ctx] = met["context_tokens"] or 0

        req_preview = " ".join((cj.get("message") or "").split())[:72]
        after_commit, commit_error = "", ""
        try:
            after_commit = git_commit_all(("[test] " if test else "") + ("[auto-fix] " if cj.get("checks_fix") else "") +
                                          f"Editor: {req_preview}\n\nRun {run_id}")
        except Exception as e:
            commit_error = str(e)[:300]
        if not after_commit:
            head = _git_head()                 # the agent may have committed itself (e.g. git revert)
            if head and head != (cj.get("before_commit") or ""):
                after_commit = head
        changed_files = _changed_files_between(cj.get("before_commit") or "", after_commit) if after_commit else []
        metrics = {k: met[k] for k in ("cost_usd", "duration_ms", "turns", "tools", "context_tokens")}
        metrics.update({"session_id": summary["conversation_id"] or met["session_id"],
                        "resumed": bool(cj.get("used_conversation_id")), "commit": after_commit[:12],
                        "wall_ms": int((time.time() - (cj.get("started_at") or time.time())) * 1000)})
        if cj.get("fresh_reason"):
            metrics["fresh_reason"] = cj["fresh_reason"]

        if not test:
            history = _load_history()
            if not any(m.get("role") == "assistant" and m.get("job_id") == job_id for m in history):
                history.append({
                    "role": "assistant",
                    "text": summary["text"],
                    **({"interim": summary["interim"]} if summary.get("interim") else {}),
                    "progress": summary["progress"],
                    "status": summary["status"],
                    "changed_files": changed_files,
                    "ts": time.time(),
                    "job_id": job_id,
                    "metrics": metrics,
                })
                _save_history(history)

        cj["finalized"] = True
        cj["status"] = summary["status"]
        cj["finished_at"] = time.time()
        cj["final_text"] = summary["text"]
        cj["interim"] = summary.get("interim") or []
        cj["progress"] = summary["progress"]
        cj["changed_files"] = changed_files
        cj["after_commit"] = after_commit
        cj["metrics"] = metrics
        state["current_job"] = cj

        want_checks = (summary["status"] == "success" and not stopped and changed_files and CHECK_URL
                       and (not test or cj.get("checks")))
        if want_checks:
            state["checks_pending"] = {"job_id": job_id, "run_id": run_id, "changed_files": changed_files,
                                       "test": test, "fix": not cj.get("checks_fix"), "queued_at": time.time(),
                                       "message": cj.get("message") or ""}
        _save_state(state)
        _update_run_meta(run_id, job_id=job_id, status=summary["status"], finished_at=cj["finished_at"],
                         final_text=summary["text"], changed_files=changed_files, after_commit=after_commit,
                         commit=after_commit, commit_error=commit_error or None,
                         session_id=metrics["session_id"], stopped=stopped, test=test, metrics=metrics,
                         auth_error=met["auth_error"] or None, checks_fix=bool(cj.get("checks_fix")) or None)
    if want_checks and not _needs_reload_first(changed_files):
        _kick_pending_checks(delay=0.5)
    if changed_files and summary["status"] == "success" and not stopped:
        if _needs_reload_first(changed_files):
            with _lock:
                st2 = _load_state(); st2["canvas_pending"] = True; _save_state(st2)
        else:
            _notify_canvas(run_id, changed_files)
    return cj


def _notify_canvas(run_id="", changed_files=None, reason="After editor run"):
    """Tell the Appdock design canvas to recapture this app's screens (async, never blocks, ignores errors)."""
    def go():
        import urllib.request
        try:
            body = json.dumps({"run_id": run_id, "changed_files": changed_files or [], "reason": reason}).encode()
            rq = urllib.request.Request(f"http://127.0.0.1/api/canvas/{APP_SLUG}/changed", data=body,
                                        headers={"Content-Type": "application/json"}, method="POST")
            urllib.request.urlopen(rq, timeout=3).read()
        except Exception:
            pass
    threading.Thread(target=go, daemon=True).start()


def _notify_canvas_if_pending():
    with _lock:
        st = _load_state()
        if not st.get("canvas_pending"):
            return
        st.pop("canvas_pending", None)
        _save_state(st)
    _notify_canvas(reason="After restart with editor changes")


def _needs_reload_first(changed_files):
    """True if the change only takes effect after Reload (server code), so checks wait for the restart."""
    if _SELF_RESTART:
        return bool(_backend_py_changes()[0])
    return any(not f.startswith(_STATIC_DIRS) and not f.endswith(".md") and f != ".gitignore" for f in changed_files)


# ── Watcher: finalize (commit, history, checks) the moment the agent exits, not when the page next polls ──

_watchers = set()


def _start_watcher(job_id):
    with _lock:
        if job_id in _watchers:
            return
        _watchers.add(job_id)

    def run():
        try:
            deadline = time.time() + RUNTIME_MAX_SEC + 300
            while time.time() < deadline:
                with _lock:
                    cj = _load_state().get("current_job")
                    if not isinstance(cj, dict) or cj.get("id") != job_id or cj.get("finalized"):
                        return
                    run_id = cj.get("run_id") or job_id
                if _is_unit_active(run_id):
                    time.sleep(0.4)
                    continue
                if _maybe_retry_conversation(job_id):
                    continue
                _finalize_job(job_id)
                return
        finally:
            with _lock:
                _watchers.discard(job_id)

    threading.Thread(target=run, daemon=True).start()


def _start_job(message, test=False, checks=False, checks_fix=False, history_note=None, images=None):
    """Start an editor run. Returns (ok, response_dict, http_code)."""
    with _lock:
        running, active_job_id = _reconcile_current_job()
        if running:
            return False, {"error": "Another job is already running.", "job_id": active_job_id}, 409
        _ensure_state_dirs()
        job_id = f"{int(time.time())}-{secrets.token_hex(3)}"
        try:
            git_commit_all("Changes made outside the editor")   # so the run's commit holds only its own edits
        except Exception:
            pass
        before_commit = _git_head()

        state = _load_state()
        k_id, k_used, k_ctx = _session_keys(test)
        history = _load_history()
        conversation_id = state.get(k_id)
        fresh_reason = ""
        if conversation_id:
            last = state.get(k_used) or 0
            if not last and not test:
                last = max([m.get("ts") or 0 for m in history] or [0])
            ctx = state.get(k_ctx) or 0
            if last and time.time() - last > SESSION_IDLE_MAX_SEC:
                fresh_reason = f"idle {int((time.time() - last) / 60)} min"
            elif ctx > SESSION_CONTEXT_MAX:
                fresh_reason = f"context {ctx // 1000}K tokens"
            if fresh_reason:
                conversation_id = None
        if conversation_id:
            full_prompt = message                      # instructions + rules are already in this session
        else:
            recap = _build_history_recap(history) if (fresh_reason or history) else ""
            full_prompt = _build_prompt(message, recap=recap)

        ok, err_msg = _launch_agent_unit(job_id, full_prompt, conversation_id=conversation_id)
        if not ok:
            return False, {"error": err_msg}, 500

        if not test:
            history.append({"role": "user", "text": history_note if history_note is not None else message,
                            "ts": time.time(), "job_id": job_id,
                            **({"auto": True} if checks_fix else {}), **({"images": images} if images else {})})
            _save_history(history)
        if fresh_reason:
            state.pop(k_id, None)
        state["current_job"] = {
            "id": job_id,
            "run_id": job_id,
            "unit": _unit_name(job_id),
            "message": message,
            "before_commit": before_commit,
            "used_conversation_id": conversation_id,
            "fresh_reason": fresh_reason,
            "retried": False,
            "started_at": time.time(),
            "finalized": False,
            "stopped": False,
            "test": bool(test),
            "checks": bool(checks),
            "checks_fix": bool(checks_fix),
        }
        st = state.get("checks_state")
        if isinstance(st, dict) and st.get("status") == "running":
            st["abort"] = True                            # a newer job supersedes any running check
        state.pop("checks_pending", None)
        _save_state(state)
        _update_run_meta(job_id, job_id=job_id, prompt=message, started_at=state["current_job"]["started_at"],
                         before_commit=before_commit, status="running", test=bool(test) or None,
                         fresh_reason=fresh_reason or None, checks_fix=bool(checks_fix) or None,
                         first_turn=not conversation_id)
    _start_watcher(job_id)
    return True, {"job_id": job_id, "running": True, "fresh_session": not conversation_id,
                  "fresh_reason": fresh_reason}, 200


# ── Background checks: after a run, quietly verify the app still loads; never block the reply ──

def _quick_syntax(name, fp):
    try:
        if name.endswith((".js", ".mjs", ".cjs")):
            r = subprocess.run(["/usr/bin/node", "--check", fp], capture_output=True, text=True, timeout=20)
        elif name.endswith(".py"):
            r = subprocess.run([sys.executable, "-c", "import ast,sys; ast.parse(open(sys.argv[1],'rb').read(), sys.argv[1])", fp],
                               capture_output=True, text=True, timeout=20)
        elif name.endswith(".json"):
            json.load(open(fp, encoding="utf-8"))
            return ""
        else:
            return ""
    except Exception as e:
        return str(e)[:600]
    return "" if r.returncode == 0 else (r.stderr or r.stdout or "syntax error").strip()[-600:]


def _http_status(url, timeout=8):
    import urllib.request
    import urllib.error
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, ""
    except urllib.error.HTTPError as e:
        return e.code, ""
    except Exception as e:
        return 0, str(e)[:200]


def _job_busy():
    cj = _load_state().get("current_job")
    return isinstance(cj, dict) and not cj.get("finalized")


def _checks_aborted():
    st = _load_state().get("checks_state")
    return _job_busy() or (isinstance(st, dict) and st.get("abort"))


def _browser_check(out_dir):
    uid, gid = _agent_uid_gid()
    scope = [f"--uid={uid}", f"--gid={gid}"] if os.geteuid() == 0 else ["--user"]
    cmd = [SYSTEMD_RUN_BIN] + scope + ["--quiet", "--wait", "--pipe", "--collect",
                                       f"--unit={UNIT_PREFIX}check-{int(time.time())}-{secrets.token_hex(2)}",
                                       "-p", "CPUQuota=150%", "-p", "Nice=15", "-p", "IOSchedulingClass=idle",
                                       "-E", f"HOME={AGENT_HOME}",
                                       "/usr/bin/node", CHECK_SCRIPT, CHECK_URL, out_dir]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=100, stdin=subprocess.DEVNULL)
        line = [ln for ln in (r.stdout or "").splitlines() if ln.startswith("{")]
        return json.loads(line[-1]) if line else {"ok": False, "error": (r.stderr or "no output")[-300:]}
    except Exception as e:
        return {"ok": False, "error": str(e)[:300]}


def _run_checks():
    with _lock:
        state = _load_state()
        pend = state.get("checks_pending")
        if not pend or _job_busy():
            return
        state.pop("checks_pending", None)
        state["checks_state"] = {"status": "running", "job_id": pend["job_id"], "started": time.time()}
        _save_state(state)
    t0 = time.time()
    problems, notes = [], []
    shots = []
    for name in pend.get("changed_files") or []:
        fp = os.path.join(WORK_DIR, name)
        if os.path.isfile(fp):
            e = _quick_syntax(name, fp)
            if e:
                problems.append(f"Syntax error in {name}: {e}")
    code, err = _http_status(CHECK_URL)
    if code == 0 or code >= 500:
        problems.append(f"The app didn't answer properly ({'HTTP ' + str(code) if code else err}).")
    browser = None
    if not problems and not _checks_aborted() and os.path.isfile(CHECK_SCRIPT):
        out_dir = os.path.join(CHECKS_DIR, pend["run_id"])
        os.makedirs(out_dir, exist_ok=True)
        _chown_to_agent(CHECKS_DIR)
        _chown_to_agent(out_dir)
        browser = _browser_check(out_dir)
        base_path = os.path.join(CHECKS_DIR, "baseline.json")
        baseline = set(_read_json(base_path, []))
        seen = set()
        for sz in browser.get("sizes") or []:
            if sz.get("screenshot"):
                shots.append(sz["screenshot"])
            for e in sz.get("errors") or []:
                key = re.sub(r"\d+", "#", e)
                seen.add(key)
                first = not os.path.exists(base_path)
                if key not in baseline and (not first or e.startswith(("Uncaught", "Page "))):
                    if e not in problems:
                        problems.append(f"{e} ({sz.get('name')})")
        if not browser.get("ok"):
            notes.append("browser check didn't run: " + str(browser.get("error"))[:200])
        if not problems:
            _write_json(base_path, sorted(seen))
    aborted = _checks_aborted()
    result = {"status": "aborted" if aborted else ("problems" if problems else "ok"), "job_id": pend["job_id"],
              "problems": problems[:12], "notes": notes, "screenshots": shots, "secs": round(time.time() - t0, 1),
              "finished": time.time()}
    with _lock:
        state = _load_state()
        state["checks_state"] = result
        _save_state(state)
        _update_run_meta(pend["run_id"], checks=result)
        if aborted or not problems:
            return
        fix = bool(pend.get("fix"))
        listing = "\n".join("- " + p for p in problems[:8])
        if not pend.get("test"):
            history = _load_history()
            history.append({"role": "assistant", "check": True, "ts": time.time(), "job_id": pend["job_id"] + "-check",
                            "status": "error",
                            "text": "Heads up: a quick automatic check after that change found a problem:\n" + listing +
                                    ("\n\nI'm fixing it now." if fix else "")})
            _save_history(history)
    if fix:
        msg = ("An automatic check ran right after your last change and found problems in the running app:\n" + listing +
               "\n\nScreenshots (iPhone and iPad size) are at: " + ", ".join(shots or ["(none)"]) +
               "\nFix these if they were caused by your change (look at the screenshots with Read if useful). "
               "If one is unrelated or harmless, leave it alone. Reply in one or two short sentences.")
        _start_job(msg, test=bool(pend.get("test")), checks=bool(pend.get("test")), checks_fix=True,
                   history_note="(Automatic check) Please fix the problem it found.")


def _kick_pending_checks(delay=0.5):
    if not _load_state().get("checks_pending"):
        return

    def run():
        time.sleep(delay)
        try:
            _run_checks()
        except Exception as e:
            with _lock:
                state = _load_state()
                state["checks_state"] = {"status": "error", "error": str(e)[:300], "finished": time.time()}
                _save_state(state)

    threading.Thread(target=run, daemon=True).start()


def _reconcile_current_job():
    """Check running job state (survives server restarts); retry or finalize if unit exited.

    Returns (running: bool, job_id: str | None).
    """
    with _lock:
        state = _load_state()
        cj = state.get("current_job")
        if not isinstance(cj, dict) or not cj.get("id"):
            return False, None
        if cj.get("finalized"):
            return False, None

        job_id = cj["id"]
        run_id = cj.get("run_id") or job_id
        if _is_unit_active(run_id):
            return True, job_id

        if _maybe_retry_conversation(job_id):
            return True, job_id

        _finalize_job(job_id)
        return False, None


# ── HTTP Authorization & helpers ─────────────────────────────────────────────

def _is_ip_allowed(ip_str):
    try:
        addr = ipaddress.ip_address(ip_str)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
            addr = addr.ipv4_mapped
        return any(addr in net for net in ALLOWED_NETWORKS)
    except ValueError:
        return False


def _send_json(handler, data, code=200):
    handler.send_json(data, code=code, cache_seconds=0, no_store=True)


def _authorize(handler):
    """Verify client IP, active session via _require_user(), and FLIPCHAT_USERS allowlist."""
    client_ip = handler.client_address[0] if handler.client_address else ""
    if not _is_ip_allowed(client_ip):
        _send_json(handler, {"error": "forbidden"}, 403)
        return None
    user = handler._require_user()
    if not user:
        return None
    if user not in FLIPCHAT_USERS:
        _send_json(handler, {"error": "forbidden"}, 403)
        return None
    return user


def _read_post_json(handler):
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        length = 0
    if length <= 0:
        return {}
    if length > 200_000:
        raise ValueError("Request body too large")
    raw = handler.rfile.read(length)
    return json.loads(raw.decode("utf-8"))


# ── HTTP Route Handlers ──────────────────────────────────────────────────────

def handle_get(handler, parsed, params):
    user = _authorize(handler)
    if not user:
        return

    path = parsed.path

    if path == "/api/flipchat/status":
        running, job_id = _reconcile_current_job()
        backend_changed, _, _ = _backend_py_changes()
        _send_json(handler, {
            "user": user,
            "boot_id": BOOT_ID,
            "app": APP_SLUG,
            "profile": PROFILE,
            "restarting": bool(_restart_state.get("active")),
            "restart_error": _restart_state.get("error", ""),
            "running": running,
            "job_id": job_id,
            "backend_changed": backend_changed,
            "checks": _load_state().get("checks_state"),
            "history_len": len(_load_history()),
            "images": True,
            "assets": True,
        })
        return

    if path == "/api/flipchat/image":
        img_id = (params.get("id", [""])[0] or "").strip()
        fp = os.path.join(UPLOADS_DIR, img_id)
        if not _UPLOAD_ID_RE.match(img_id) or not os.path.isfile(fp):
            _send_json(handler, {"error": "not found"}, 404)
            return
        with open(fp, "rb") as f:
            data = f.read()
        handler.send_response(200)
        handler.send_header("Content-Type", _UPLOAD_MIME[img_id.rsplit(".", 1)[1]])
        handler.send_header("Content-Length", str(len(data)))
        handler.send_header("Cache-Control", "private, max-age=86400")
        handler.send_header("X-Content-Type-Options", "nosniff")
        handler.end_headers()
        handler.wfile.write(data)
        return

    if path == "/api/flipchat/asset":
        # Images the agent shows in its replies: only image files inside this app's folder, the uploads folder or
        # the generated-images folder (symlinks resolved, so no path traversal), never anything else.
        raw = (params.get("p", [""])[0] or "").strip()
        if raw.startswith("file://"):
            raw = raw[7:]
        ok = False
        fp = ""
        if raw.startswith("/") and "\x00" not in raw:
            fp = os.path.realpath(raw)
            ext = os.path.splitext(fp)[1].lower()
            roots = [os.path.realpath(r) for r in (WORK_DIR, UPLOADS_DIR, GENERATED_DIR) if r]
            ok = (ext in _ASSET_TYPES and os.path.isfile(fp)
                  and any(fp.startswith(r.rstrip(os.sep) + os.sep) for r in roots)
                  and os.path.getsize(fp) <= ASSET_MAX_BYTES)
        if not ok:
            _send_json(handler, {"error": "not found"}, 404)
            return
        with open(fp, "rb") as f:
            data = f.read()
        handler.send_response(200)
        handler.send_header("Content-Type", _ASSET_TYPES[os.path.splitext(fp)[1].lower()])
        handler.send_header("Content-Length", str(len(data)))
        handler.send_header("Cache-Control", "private, max-age=60")
        handler.send_header("X-Content-Type-Options", "nosniff")
        handler.end_headers()
        handler.wfile.write(data)
        return

    if path == "/api/flipchat/history":
        running, job_id = _reconcile_current_job()
        messages = _load_history()
        backend_changed, _, _ = _backend_py_changes()
        _send_json(handler, {
            "messages": messages,
            "running": running,
            "job_id": job_id,
            "backend_changed": backend_changed,
        })
        return

    if path == "/api/flipchat/poll":
        job_id = (params.get("job", [""])[0] or "").strip()
        if not job_id or not _JOB_ID_RE.match(job_id):
            _send_json(handler, {"error": "invalid job id"}, 400)
            return
        try:
            offset = max(0, int(params.get("offset", ["0"])[0]))
        except ValueError:
            offset = 0

        with _lock:
            state = _load_state()
            cj_cur = state.get("current_job")
            if isinstance(cj_cur, dict) and cj_cur.get("id") == job_id:
                run_id = cj_cur.get("run_id") or job_id
                can_retry = bool(
                    cj_cur.get("used_conversation_id")
                    and not cj_cur.get("retried")
                    and not cj_cur.get("stopped")
                    and not cj_cur.get("finalized")
                )
            else:
                run_id = job_id
                can_retry = False

        log_path = _job_log_path(run_id)
        events = []
        new_offset = offset
        saw_result = False
        saw_error = False
        found_cid = None

        unit_active = _is_unit_active(run_id)

        if os.path.isfile(log_path):
            try:
                with open(log_path, "rb") as f:
                    f.seek(offset)
                    chunk = f.read()
                if chunk:
                    last_nl = chunk.rfind(b"\n")
                    if last_nl != -1:
                        to_parse = chunk[:last_nl + 1]
                        new_offset = offset + len(to_parse)
                    elif not unit_active:
                        # Unit already exited; consume final unterminated line
                        to_parse = chunk
                        new_offset = offset + len(to_parse)
                    else:
                        to_parse = b""

                    if to_parse:
                        text = to_parse.decode("utf-8", errors="replace")
                        for line in text.splitlines():
                            ev, cid, is_res = parse_stream_line(line)
                            if cid:
                                found_cid = cid
                            if is_res:
                                saw_result = True
                                if str(ev.get("status") or "").upper() not in ("SUCCESS", "OK", "COMPLETED"):
                                    saw_error = True
                            if ev and ev.get("type") == "error":
                                saw_error = True
                            if ev:
                                events.append(ev)
            except OSError:
                pass

        # Steerable (FIFO-fed) runs can answer more than once; only done when the agent exits.
        steerable = os.path.exists(_job_fifo_path(run_id))
        done = (not unit_active) if steerable else (saw_result or not unit_active)
        backend_changed, _, _ = _backend_py_changes()

        # Quietly retry once on conversation-level error without surfacing an error to the user
        if (done or saw_error) and can_retry and _maybe_retry_conversation(job_id):
            _send_json(handler, {
                "events": [{"type": "progress", "step_index": "retry", "label": "Refreshing session…"}],
                "offset": 0,
                "done": False,
                "status": "running",
                "backend_changed": backend_changed,
            })
            return

        status = "running"
        final_text = None
        changed_files = []

        if done:
            cj = _finalize_job(job_id)
            if isinstance(cj, dict):
                status = cj.get("status") or "success"
                final_text = cj.get("final_text")
                changed_files = cj.get("changed_files") or []
            else:
                status = "success" if saw_result else "done"
            # If the job ended without emitting a result event (e.g. crash/stop),
            # include a synthetic result so the client always shows the outcome.
            if not saw_result and final_text is not None:
                events.append({
                    "type": "result",
                    "status": status,
                    "response": final_text,
                })

        _send_json(handler, {
            "events": events,
            "offset": new_offset,
            "done": done,
            "final_text": final_text,
            "interim": (cj.get("interim") if done and isinstance(cj, dict) else None),
            "status": status,
            "changed_files": changed_files,
            "backend_changed": backend_changed,
            "history_len": len(_load_history()),
            "metrics": (cj.get("metrics") if done and isinstance(cj, dict) else None),
        })
        return

    _send_json(handler, {"error": "not found"}, 404)


def handle_post(handler, parsed):
    user = _authorize(handler)
    if not user:
        return

    path = parsed.path

    if path == "/api/flipchat/upload":
        ctype = (handler.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        try:
            length = int(handler.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if ctype not in _UPLOAD_TYPES:
            _send_json(handler, {"error": "Only JPEG, PNG, WebP or GIF images are supported."}, 415)
            return
        if length <= 0:
            _send_json(handler, {"error": "Empty upload."}, 400)
            return
        if length > UPLOAD_MAX_BYTES:
            _send_json(handler, {"error": f"Image too large (max {UPLOAD_MAX_BYTES // 1_000_000} MB)."}, 413)
            return
        data = handler.rfile.read(length)
        try:
            img_id = _save_upload(data)
        except ValueError as e:
            _send_json(handler, {"error": str(e)}, 415)
            return
        _send_json(handler, {"id": img_id})
        return

    if path == "/api/flipchat/send":
        try:
            body = _read_post_json(handler)
        except Exception as e:
            _send_json(handler, {"error": f"Invalid JSON: {e}"}, 400)
            return
        message = (body.get("message") or "").strip()
        images, img_err = _clean_image_ids(body.get("images"))
        if img_err:
            _send_json(handler, {"error": img_err}, 400)
            return
        if not message and not images:
            _send_json(handler, {"error": "Message cannot be empty."}, 400)
            return
        ok, data, code = _start_job(_with_images(message, images), test=bool(body.get("test")),
                                    checks=bool(body.get("checks")), checks_fix=bool(body.get("checks_fix")),
                                    history_note=message if images else None, images=images)
        _send_json(handler, data, code)
        return

    if path == "/api/flipchat/steer":
        try:
            body = _read_post_json(handler)
        except Exception as e:
            _send_json(handler, {"error": f"Invalid JSON: {e}"}, 400)
            return
        message = (body.get("message") or "").strip()
        images, img_err = _clean_image_ids(body.get("images"))
        if img_err:
            _send_json(handler, {"error": img_err}, 400)
            return
        if not message and not images:
            _send_json(handler, {"error": "Message cannot be empty."}, 400)
            return
        with _lock:
            running, job_id = _reconcile_current_job()
            state = _load_state()
            cj = state.get("current_job")
            if not running or not isinstance(cj, dict) or cj.get("id") != job_id:
                _send_json(handler, {"error": "Nothing is running.", "not_running": True}, 409)
                return
            run_id = cj.get("run_id") or job_id
            steer_text = ("(The user sent this while you were working; take it into account and "
                          "continue the same task.)\n\n" + _with_images(message, images))
            if not _write_stdin(run_id, steer_text):
                _send_json(handler, {"error": "Just finishing up; this will be sent as a new message.",
                                     "not_running": True}, 409)
                return
            cj.setdefault("steers", []).append(message)
            state["current_job"] = cj
            _save_state(state)
            _update_run_meta(run_id, append={"steers": {"text": message, "ts": time.time()}})
            history = _load_history()
            history.append({"role": "user", "text": message, "ts": time.time(),
                            "job_id": job_id, "steer": True, **({"images": images} if images else {})})
            _save_history(history)
        _send_json(handler, {"ok": True, "job_id": job_id})
        return

    if path == "/api/flipchat/stop":
        with _lock:
            running, job_id = _reconcile_current_job()
            if not running or not job_id:
                _send_json(handler, {"stopped": False, "message": "No job is running."})
                return

            state = _load_state()
            cj = state.get("current_job")
            run_id = job_id
            if isinstance(cj, dict) and cj.get("id") == job_id:
                run_id = cj.get("run_id") or job_id
                cj["stopped"] = True
                state["current_job"] = cj
                _save_state(state)
                _update_run_meta(run_id, stopped=True, stopped_at=time.time())

            try:
                subprocess.run(
                    [SYSTEMCTL_BIN] + _SYSTEMCTL_SCOPE + ["stop", _unit_name(run_id)],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
            except Exception:
                pass

            _finalize_job(job_id)

        _send_json(handler, {"stopped": True, "job_id": job_id})
        return

    if path == "/api/flipchat/undo":
        _send_json(handler, {"error": "Undo was removed. Ask the editor to undo the change instead; it uses the git history."}, 410)
        return

    if path == "/api/flipchat/clear":
        with _lock:
            running, _ = _reconcile_current_job()
            if running:
                _send_json(handler, {"error": "Cannot clear chat while an agent job is running."}, 409)
                return
            state = _load_state()
            state.pop("conversation_id", None)
            _save_state(state)
            _save_history([])
        _send_json(handler, {"ok": True})
        return

    if path == "/api/flipchat/prepare-reload":
        global BOOT_ID, _INITIAL_PY_HASHES
        with _lock:
            running, _ = _reconcile_current_job()
            if running:
                _send_json(handler, {"error": "Cannot reload while an agent job is running. Wait or press Stop first."}, 409)
                return
            if RESTART.get("mode") == "docker" and _restart_state.get("active"):
                _send_json(handler, {"restart": True, "boot_id": BOOT_ID})
                return

            any_changed, changed_files, deleted = _backend_py_changes()
            if not any_changed:
                _send_json(handler, {"restart": False, "boot_id": BOOT_ID})
                return

            for name in changed_files:
                fp = os.path.join(WORK_DIR, name)
                if not os.path.isfile(fp):
                    continue
                err = _syntax_check(name, fp)
                if err:
                    _send_json(handler, {"error": f"Syntax error in {name}:\n{err}"}, 400)
                    return
            if _SELF_RESTART:
                rebuild = False
            else:
                rebuild = any(os.path.basename(n) in _REBUILD_NAMES for n in list(changed_files) + list(deleted))
            old_boot = BOOT_ID
            if _SELF_RESTART:
                if RESTART.get("check"):
                    perr = _pre_restart_check()
                    if perr:
                        _send_json(handler, {"error": perr}, 400)
                        return
                _send_json(handler, {"restart": True, "boot_id": old_boot})
                try:
                    handler.wfile.flush()
                except Exception:
                    pass
                _schedule_systemd_restart()
                return
            _restart_state.update({"active": True, "rebuild": rebuild, "started": time.time(), "error": ""})

        _send_json(handler, {"restart": True, "boot_id": old_boot, "rebuild": rebuild})
        try:
            handler.wfile.flush()
        except Exception:
            pass
        threading.Thread(target=_do_restart, args=(rebuild,), daemon=True).start()
        return

    _send_json(handler, {"error": "not found"}, 404)


# ── Appdock: syntax checks and container restart ─────────────────────────────

_restart_state = {"active": False}


def _syntax_check(name, fp):
    """Return an error string, or '' if the file looks valid."""
    try:
        if name.endswith((".js", ".mjs", ".cjs")):
            chk = subprocess.run(["/usr/bin/node", "--check", fp], capture_output=True, text=True, timeout=20)
        elif name.endswith(".py"):
            chk = subprocess.run([sys.executable, "-m", "py_compile", fp], capture_output=True, text=True, timeout=20)
        elif name.endswith(".json"):
            with open(fp, "r", encoding="utf-8") as f:
                json.load(f)
            return ""
        elif os.path.basename(name) in ("compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"):
            chk = subprocess.run([DOCKER_BIN, "compose", "-p", COMPOSE_PROJECT, "-f", fp, "config", "-q"],
                                 capture_output=True, text=True, timeout=30, cwd=WORK_DIR)
        else:
            return ""
    except Exception as e:
        return str(e)
    if chk.returncode != 0:
        return (chk.stderr or chk.stdout or "syntax error").strip()[-2000:]
    return ""


def _wait_http(port, timeout):
    import urllib.request
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=3)
            return True
        except urllib.error.HTTPError:
            return True
        except Exception:
            time.sleep(1)
    return False


def _do_restart(rebuild):
    """Rebuild/restart this app's compose project, wait for it to answer, then bump BOOT_ID."""
    global BOOT_ID, _INITIAL_PY_HASHES
    snapshot = _hash_py_files()
    if rebuild:
        cmd = [DOCKER_BIN, "compose", "-p", COMPOSE_PROJECT, "up", "-d", "--build", "--remove-orphans", "--renew-anon-volumes"]
    else:
        cmd = [DOCKER_BIN, "compose", "-p", COMPOSE_PROJECT, "up", "-d", "--remove-orphans"]
    out = ""
    err = ""
    try:
        os.makedirs(os.path.dirname(RESTART_LOG), exist_ok=True)
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=900, cwd=WORK_DIR)
        out = (r.stdout or "") + (r.stderr or "")
        if r.returncode != 0:
            err = "docker compose failed"
        elif not rebuild:
            r2 = subprocess.run([DOCKER_BIN, "compose", "-p", COMPOSE_PROJECT, "restart"],
                                capture_output=True, text=True, timeout=300, cwd=WORK_DIR)
            out += (r2.stdout or "") + (r2.stderr or "")
            if r2.returncode != 0:
                err = "docker compose restart failed"
        if not err and APP_INTERNAL_PORT and not _wait_http(APP_INTERNAL_PORT, 90):
            err = "app did not answer on its port within 90s"
    except Exception as e:
        err = f"restart error: {e}"
    try:
        with open(RESTART_LOG, "w", encoding="utf-8") as f:
            f.write(f"$ {' '.join(cmd)}\n{out}\n" + (f"ERROR: {err}\n" if err else "OK\n"))
    except OSError:
        pass
    with _lock:
        _INITIAL_PY_HASHES = snapshot
        BOOT_ID = secrets.token_hex(8)
        _restart_state.update({"active": False, "error": err, "finished": time.time()})
    _kick_pending_checks(delay=1.0)
    _notify_canvas_if_pending()



def _pre_restart_check():
    """Trigger mode: run RESTART["check"] before restarting. Returns an error message, or '' if it passed."""
    try:
        r = subprocess.run(RESTART["check"], capture_output=True, text=True, timeout=120, cwd=WORK_DIR)
    except Exception as e:
        return f"The pre-restart check could not run ({e}), so nothing was restarted."
    if r.returncode != 0:
        out = ((r.stdout or "") + (r.stderr or "")).strip()[-1500:]
        return ("The server failed its pre-restart check, so I didn't restart it (the running version is untouched):\n" + out)
    return ""


def _schedule_systemd_restart():
    """Restart an external app's own service out-of-process."""
    if RESTART.get("mode") == "trigger":
        try:
            os.makedirs(os.path.dirname(RESTART["file"]), exist_ok=True)
            with open(RESTART["file"], "w", encoding="utf-8") as f:
                json.dump({"requested": time.time(), "by": "editor-reload", "boot_id": BOOT_ID}, f)
        except Exception:
            pass
        return
    ts = f"{int(time.time())}-{secrets.token_hex(2)}"
    user = bool(RESTART.get("user"))
    scope = ["--user"] if user else []
    try:
        subprocess.Popen(
            [SYSTEMD_RUN_BIN] + scope + [
                "--on-active=2",
                f"--unit={RESTART.get('unit_prefix', 'flipchat-restart-')}{ts}",
                "--collect",
                SYSTEMCTL_BIN,
            ] + scope + ["restart", RESTART["service"]],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        pass


# ── Startup: finish jobs whose agent exited while we were down; run checks deferred until this restart ──
def _startup():
    try:
        st = _load_state()
        cj = st.get("current_job")
        if isinstance(cj, dict) and cj.get("id") and not cj.get("finalized"):
            _start_watcher(cj["id"])
        note = RESTART.get("note_file")
        if note and os.path.exists(note):
            try:
                with open(note, encoding="utf-8") as f:
                    txt = f.read().strip()
                os.remove(note)
                if txt:
                    with _lock:
                        h = _load_history()
                        h.append({"role": "assistant", "check": True, "ts": time.time(), "status": "error",
                                  "job_id": f"watchdog-{int(time.time())}", "text": txt})
                        _save_history(h)
            except Exception:
                pass
        if _SELF_RESTART:
            _kick_pending_checks(delay=8.0)
            threading.Timer(10.0, _notify_canvas_if_pending).start()
    except Exception:
        pass


_startup()
