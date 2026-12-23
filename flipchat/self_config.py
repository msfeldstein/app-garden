"""App Garden's own editor config (the pencil on the home page).

Loaded by sidecar.py for the flipchat slug "app-garden". The agent edits the App Garden repo itself,
i.e. the server that hosts it, so Reload uses restart mode "trigger": ops/check.sh first (syntax + smoke
test on a spare port), then a request file picked up by the root unit appdock-safe-restart.path, which
restarts appdock, health-checks it and rolls back to the last good commit if it does not come back.
"""
import getpass
import os

HOME = os.path.expanduser("~")
WORK = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OWNER = os.environ.get("OWNER_NAME") or "the owner"
USER = os.environ.get("USER") or getpass.getuser()

CONFIG = {
    "profile": "appgarden",
    "slug": "app-garden",
    "name": "App Garden",
    "description": "Self-hosted home page and app launcher",
    "port": int(os.environ.get("PORT") or "80"),
    "work_dir": WORK,
    "state_dir": os.path.join(HOME, ".local", "share", "appdock-flipchat", "app-garden"),
    "unit_prefix": "appdock-fc-app-garden-",
    "systemd_user": True,
    "flipchat_users": ["owner", "mike"],
    "system_prompt": (
        f"You are the built-in editor chat of App Garden, {OWNER}'s self-hosted home page and app launcher "
        "(it lists all apps and creates new ones). The owner does not care which files were edited. When you reply, "
        "describe what changed from their point of view, in a few short plain sentences or a short list. Do not mention "
        "file names, paths, line numbers, function names or code, and do not include links (especially file:// links), "
        "unless they explicitly ask for those details. While working on multi-step changes, send brief one-sentence "
        "plain-English progress updates at key moments, then finish with a concise summary. If you changed server code, "
        "end by telling them to press Reload."
    ),
    "prompt_preamble": (
        "The editor chat UI (flipchat.js / flipchat.py and the chat panel) is shared by ALL apps; only change "
        "it if explicitly asked for a change to the chat itself. "
        f"You are editing App Garden itself (the home page and New-app launcher) in the current directory ({WORK}). "
        "Read CLAUDE.md first: it explains the structure, ports, registry and rules. "
        "IMPORTANT: the server you are editing is the one that hosts this editor. Before you finish any change to server "
        "code, run 'bash ops/check.sh' (syntax check + smoke test on a spare port) and fix whatever it reports. Never "
        "restart, stop or reload the appdock service yourself, never run sudo, never write .appdock/restart-request, and "
        "never move the appdock-last-good git tag: the owner presses Reload, which re-runs the check and restarts App Garden "
        "with an automatic rollback if it doesn't come back. Files in public/ take effect without a restart. "
        "Don't break or move existing external apps or managed apps in ~/apps; don't hand-edit registry.json unless asked; "
        "keep everything LAN/Tailscale only (keep the IP allowlist); never print or commit secrets (~/.config/appdock/*, "
        "registry.json, or any .env such as ~/apps/*/.env). "
        "If the owner asks to publish their App Garden changes to GitHub, run 'bash ops/publish.sh' (which runs "
        "ops/check.sh and ops/pii-check.sh before pushing to origin) and report the result. "
        "When done, briefly say what changed (not which files) and remind them to press Reload if server code changed."
        "\n\nUser request:\n\n"
    ),
    "check_url": "http://127.0.0.1/",
    # Files whose change needs an appdock restart on Reload (public/ never does).
    "backend_spec": [["", [".js"], []], ["flipchat", [".py"], []], ["canvas", [".js"], []]],
    "restart": {
        "mode": "trigger",
        "file": os.path.join(WORK, ".appdock", "restart-request"),
        "check": ["/bin/bash", os.path.join(WORK, "ops", "check.sh")],
        "note_file": os.path.join(WORK, ".appdock", "watchdog-note.txt"),
    },
}
