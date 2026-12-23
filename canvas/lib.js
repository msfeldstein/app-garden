// Shared helpers for the Appdock design canvas (server module + capture script).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = process.env.HOME || os.homedir();
const ROOT = path.resolve(__dirname, '..');
const REGISTRY = path.join(ROOT, 'registry.json');
const CANVAS_ROOT = path.join(HOME, '.local', 'share', 'appdock-canvas');
const EXISTING_CFG = path.join(HOME, '.config', 'appdock', 'existing-apps.json');
function loadExisting() { return readJson(EXISTING_CFG, {}) || {}; }

function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return dflt; } }

function apps() {
  const r = readJson(REGISTRY, { apps: [] });
  return (Array.isArray(r) ? r : r.apps || []).map((a) => appInfo(a.slug, a)).filter(Boolean);
}

function appInfo(slug, reg) {
  if (!reg) {
    const r = readJson(REGISTRY, { apps: [] });
    reg = (Array.isArray(r) ? r : r.apps || []).find((a) => a.slug === slug);
  }
  if (!reg) return null;
  const ex = loadExisting()[slug] || {};
  const managed = reg.kind === 'managed';
  const info = {
    slug, name: reg.name || slug, port: reg.port, kind: reg.kind,
    workDir: managed ? path.join(HOME, 'apps', slug) : ex.workDir || null,
    captureUrl: managed ? `http://127.0.0.1:${reg.internal_port}` : ex.captureUrl || `http://127.0.0.1:${reg.port}`,
    editor: managed ? `http://127.0.0.1:${reg.port}/__flipchat/api/` : ex.editor || null,
  };
  const tokFile = reg.capture_token_file || ex.captureTokenFile;
  if (tokFile) {
    const tok = (() => { try { return fs.readFileSync(tokFile, 'utf8').trim(); } catch (_) { return ''; } })();
    if (tok) info.captureHeaders = { 'X-Appdock-Token': tok };
  }
  return info;
}

// screens.json lives in the app's repo; apps without an editable repo keep it in the canvas dir.
function manifestPath(app) {
  if (app.workDir && fs.existsSync(path.join(app.workDir, 'screens.json'))) return path.join(app.workDir, 'screens.json');
  const alt = path.join(canvasDir(app.slug), 'screens.json');
  if (fs.existsSync(alt)) return alt;
  return app.workDir ? path.join(app.workDir, 'screens.json') : alt;
}
function readManifest(app) { return readJson(manifestPath(app), null); }

function canvasDir(slug) { return path.join(CANVAS_ROOT, slug); }

const GIT_ID = ['-c', 'user.name=Appdock canvas', '-c', 'user.email=canvas@appgarden.local', '-c', 'commit.gpgsign=false'];
function git(dir, args, opts = {}) {
  return execFileSync('/usr/bin/git', ['-C', dir, ...GIT_ID, ...args], { encoding: opts.encoding === null ? null : 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
}
function ensureRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, '.git'))) {
    git(dir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dir, '.gitignore'), '.capture.lock\n.capture-status.json\nmarkup.autosave.json\nsend/tmp/\n');
  }
}
function appCommit(app) {
  if (!app.workDir || !fs.existsSync(path.join(app.workDir, '.git'))) return '';
  try { return execFileSync('/usr/bin/git', ['-C', app.workDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (_) { return ''; }
}
// Commit the canvas dir if anything changed. meta is stored as git trailers-ish JSON in the message body.
function commitVersion(dir, subject, meta) {
  ensureRepo(dir);
  git(dir, ['add', '-A']);
  try { git(dir, ['diff', '--cached', '--quiet']); return ''; } catch (_) { /* has changes */ }
  git(dir, ['commit', '-q', '--no-verify', '-m', subject, '-m', 'canvas-meta: ' + JSON.stringify(meta || {})]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}
function versions(dir, limit = 200) {
  if (!fs.existsSync(path.join(dir, '.git'))) return [];
  let out = '';
  try { out = git(dir, ['log', `-${limit}`, '--format=%H%x1f%ct%x1f%s%x1f%b%x1e']); } catch (_) { return []; }
  return out.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [hash, ct, subject, body] = r.split('\x1f');
    const m = /canvas-meta: (\{.*\})/.exec(body || '');
    let meta = {}; try { meta = m ? JSON.parse(m[1]) : {}; } catch (_) {}
    return { hash, time: +ct, subject, ...meta };
  });
}

function editorStateFile(slug) {
  const ex = loadExisting()[slug];
  if (ex && ex.stateDir) return path.join(ex.stateDir, 'state.json');
  return path.join(HOME, '.local/share/appdock-flipchat', slug, 'state.json');
}
function editorBusy(slug) { const cj = (readJson(editorStateFile(slug), {}) || {}).current_job; return !!(cj && !cj.finalized); }

module.exports = { editorBusy, editorStateFile, HOME, CANVAS_ROOT, readJson, apps, appInfo, manifestPath, readManifest, canvasDir, git, ensureRepo, appCommit, commitVersion, versions };
