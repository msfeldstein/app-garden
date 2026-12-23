#!/usr/bin/env python3
"""Appdock FlipChat sidecar: loopback-only HTTP server for the shared flip-to-agent editor.

appdock/server.js proxies each app's /__flipchat/api/<endpoint> here as /api/flipchat/<endpoint>,
with X-Flipchat-Client (real client IP) and X-Flipchat-App (app slug). One flipchat.py module
instance is loaded per app with its own config/state. Up to 3 agent jobs may run concurrently
across different apps (at most one per app).
Auth = flipchat's IP allowlist (loopback, RFC1918, Tailscale 100.64/10); there are no user accounts.
"""
import http.server
import importlib.util
import json
import os
import re
import threading
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
APPDOCK = os.path.dirname(HERE)
REGISTRY = os.path.join(APPDOCK, "registry.json")
HOME = os.path.expanduser("~")
PORT = int(os.environ.get("FLIPCHAT_PORT", "8779"))
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
SELF_SLUG = "app-garden"   # the home page itself (server.js routes its /__flipchat/api/* here with this slug)
MAX_CONCURRENT_JOBS = 3

_mods = {}
_mods_lock = threading.Lock()
_send_lock = threading.Lock()   # serializes the "is any job running anywhere?" check + launch


def _registry_app(slug):
    try:
        with open(REGISTRY, "r", encoding="utf-8") as f:
            reg = json.load(f)
    except Exception:
        return None
    for a in reg.get("apps", []):
        if a.get("slug") == slug and a.get("kind") == "managed":
            return a
    return None


def _self_module():
    """App Garden (~/appdock) editing itself: config in self_config.py."""
    with _mods_lock:
        mod = _mods.get(SELF_SLUG)
        if mod is not None:
            return mod
        cspec = importlib.util.spec_from_file_location("appgarden_self_config", os.path.join(HERE, "self_config.py"))
        cmod = importlib.util.module_from_spec(cspec)
        cspec.loader.exec_module(cmod)
        spec = importlib.util.spec_from_file_location("flipchat_app_garden", os.path.join(HERE, "flipchat.py"))
        mod = importlib.util.module_from_spec(spec)
        mod.APP = dict(cmod.CONFIG)
        spec.loader.exec_module(mod)
        _mods[SELF_SLUG] = mod
        return mod


def _module_for(slug):
    if not SLUG_RE.match(slug or ""):
        return None
    if slug == SELF_SLUG:
        return _self_module()
    app = _registry_app(slug)
    if not app:
        return None
    with _mods_lock:
        mod = _mods.get(slug)
        key = (app.get("created"), app.get("port"), app.get("internal_port"), app.get("name"), app.get("description"))
        if mod is not None and getattr(mod, "_APPDOCK_KEY", None) == key:
            return mod
        cfg = {
            "slug": slug,
            "name": app.get("name", slug),
            "description": app.get("description", ""),
            "port": app.get("port"),
            "internal_port": app.get("internal_port"),
            "compose_project": f"app-{slug}",
            "work_dir": os.path.join(HOME, "apps", slug),
            "state_dir": os.path.join(HOME, ".local", "share", "appdock-flipchat", slug),
        }
        spec = importlib.util.spec_from_file_location(f"flipchat_{slug.replace('-', '_')}", os.path.join(HERE, "flipchat.py"))
        mod = importlib.util.module_from_spec(spec)
        mod.APP = cfg
        spec.loader.exec_module(mod)
        mod._APPDOCK_KEY = key
        _mods[slug] = mod
        return mod


def _running_elsewhere(slug):
    """Return sorted slugs of other apps with a running agent job."""
    state_root = os.path.join(HOME, ".local", "share", "appdock-flipchat")
    candidates = set()
    try:
        candidates.update(os.listdir(state_root))
    except OSError:
        pass
    with _mods_lock:
        candidates.update(_mods.keys())
    candidates.discard(slug)
    busy = []
    for other in sorted(candidates):
        mod = _module_for(other)
        if mod is None:
            continue
        try:
            running, _ = mod._reconcile_current_job()
        except Exception:
            running = False
        if running:
            busy.append(other)
    return busy


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _prep(self):
        peer = self.client_address[0] if self.client_address else ""
        if peer not in ("127.0.0.1", "::1"):
            return None
        real = (self.headers.get("X-Flipchat-Client") or "").strip()
        self.client_address = (real or "0.0.0.0", 0)
        return (self.headers.get("X-Flipchat-App") or "").strip()

    def _require_user(self):
        return "owner"

    def send_json(self, data, code=200, cache_seconds=30, no_store=False):
        body = json.dumps(data, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _route(self, method):
        slug = self._prep()
        if slug is None:
            return self.send_json({"error": "forbidden"}, 403)
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.startswith("/api/flipchat/"):
            return self.send_json({"error": "not found"}, 404)
        mod = _module_for(slug)
        if mod is None:
            return self.send_json({"error": "unknown app"}, 404)
        if method == "GET":
            return mod.handle_get(self, parsed, urllib.parse.parse_qs(parsed.query))
        if parsed.path == "/api/flipchat/send":
            with _send_lock:
                busy = _running_elsewhere(slug)
                if len(busy) >= MAX_CONCURRENT_JOBS:
                    apps_list = ", ".join(f"'{s}'" for s in busy)
                    return self.send_json({"error": f"The editor is already working on {len(busy)} other apps ({apps_list}). "
                                                    f"Up to {MAX_CONCURRENT_JOBS} agent jobs can run at a time; wait for one to finish "
                                                    "(or stop one) and try again."}, 409)
                return mod.handle_post(self, parsed)
        return mod.handle_post(self, parsed)

    def do_GET(self):
        return self._route("GET")

    def do_POST(self):
        return self._route("POST")


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True


if __name__ == "__main__":
    os.makedirs(os.path.join(HOME, ".local", "share", "appdock-flipchat"), mode=0o700, exist_ok=True)
    srv = Server(("127.0.0.1", PORT), Handler)

    def _preload():
        # Load every editor now (not on first request) so a job that kept running across an appdock restart
        # gets its watcher back (commit + history) right away.
        try:
            _self_module()
        except Exception as e:
            print("flipchat sidecar: app-garden editor failed to load:", e, flush=True)
        try:
            for d in os.listdir(os.path.join(HOME, ".local", "share", "appdock-flipchat")):
                if d != SELF_SLUG:
                    try:
                        _module_for(d)
                    except Exception:
                        pass
        except OSError:
            pass
    threading.Thread(target=_preload, daemon=True).start()
    srv.serve_forever()
