// Appdock: home page + "New app" launcher on :80, per-app proxies (inject the flip-to-agent editor),
// and the shared FlipChat sidecar. Node 22, no npm dependencies.
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');
const transcripts = require('./transcripts'); // agent transcript viewer (/transcripts, /api/transcripts)
const canvas = require('./canvas/routes'); // design canvas (/canvas, /api/canvas)

const ROOT = __dirname;
const HOME = process.env.HOME || os.homedir();
const APPS = path.join(HOME, 'apps');
const TRASH = path.join(APPS, '.trash');
const REG = path.join(ROOT, 'registry.json');
const LOGS = path.join(ROOT, 'logs');
const TEMPLATE = path.join(ROOT, 'template');
const FC_DIR = path.join(ROOT, 'flipchat');
const FC_STATE = path.join(HOME, '.local', 'share', 'appdock-flipchat');
const HOME_PORT = parseInt(process.env.PORT || '80', 10);
const HOST = process.env.HOST || '0.0.0.0';
const FC_PORT = parseInt(process.env.FLIPCHAT_PORT || '8779', 10);
const PORT_MIN = 8100, PORT_MAX = 8999, INTERNAL_MIN = 18100, INTERNAL_MAX = 18999;
const HTTPS_MIN = 9100, HTTPS_MAX = 9999;
const DOCKER = '/usr/bin/docker';
const GIT = '/usr/bin/git';
const TAILSCALE = '/usr/bin/tailscale';
function detectTailscaleHost() {
  if (process.env.APPDOCK_TS_HOST !== undefined) return process.env.APPDOCK_TS_HOST.trim();
  try {
    const out = execFileSync(TAILSCALE, ['status', '--json'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    const st = JSON.parse(out);
    const dns = st && st.Self && st.Self.DNSName;
    if (dns) return String(dns).replace(/\.$/, '');
  } catch (_) {}
  return '';
}
const TS_HOST = detectTailscaleHost();
// App Garden's own editor (the pencil on the home page) runs as this flipchat app slug; see flipchat/self_config.py.
const SELF_SLUG = 'app-garden';
// Show the built-in self-editor pencil on the home page.
const HOME_EDITOR = true;
// APPDOCK_SMOKE=1: pre-restart smoke test instance (ops/check.sh) on a spare port: no sidecar, no per-app proxies.
const SMOKE = !!process.env.APPDOCK_SMOKE;

const log = (...a) => console.log(new Date().toISOString(), ...a);
fs.mkdirSync(LOGS, { recursive: true });
fs.mkdirSync(TRASH, { recursive: true });

// ------------------------------------------------------------------ registry
const REG_EXAMPLE = path.join(ROOT, 'registry.example.json');
function defaultRegistry() {
  try { const r = JSON.parse(fs.readFileSync(REG_EXAMPLE, 'utf8')); if (Array.isArray(r.apps)) return r; } catch (_) {}
  return { nextPort: 8100, apps: [] };
}
function loadRegistry() {
  try { const r = JSON.parse(fs.readFileSync(REG, 'utf8')); if (Array.isArray(r.apps)) return r; } catch (_) {}
  const seed = defaultRegistry();
  saveRegistry(seed); return seed;
}
function saveRegistry(r) {
  const tmp = REG + '.tmp' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2) + '\n');
  fs.renameSync(tmp, REG);
}
let registry = loadRegistry();
const getApp = (slug) => registry.apps.find((a) => a.slug === slug);
function updateApp(slug, patch) {
  const a = getApp(slug); if (!a) return null;
  Object.assign(a, patch); saveRegistry(registry); return a;
}

// ------------------------------------------------------------------ auth (IP allowlist, same as flipchat)
function ipAllowed(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  if (ip === '::1' || ip.startsWith('127.')) return true;
  const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [+m[1], +m[2]];
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}
function originAllowed(req) {
  const o = req.headers.origin; if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch (_) { return false; }
}

// ------------------------------------------------------------------ helpers
function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 100000) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: process.env });
    let out = '';
    p.stdout.on('data', (d) => { out += d; if (opts.logStream) opts.logStream.write(d); });
    p.stderr.on('data', (d) => { out += d; if (opts.logStream) opts.logStream.write(d); });
    const t = opts.timeout ? setTimeout(() => p.kill('SIGTERM'), opts.timeout) : null;
    p.on('close', (code) => { if (t) clearTimeout(t); resolve({ code, out }); });
    p.on('error', (e) => { if (t) clearTimeout(t); resolve({ code: -1, out: String(e) }); });
  });
}
function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '0.0.0.0', () => s.close(() => resolve(true)));
  });
}
const reserved = new Set();
async function allocPort(min, max, preferred) {
  const used = new Set(registry.apps.flatMap((a) => [a.port, a.internal_port, a.https_port]).filter(Boolean));
  if (preferred && preferred >= min && preferred <= max && !used.has(preferred) && !reserved.has(preferred)) {
    if (await portFree(preferred)) { reserved.add(preferred); return preferred; }
  }
  for (let p = min; p <= max; p++) {
    if (used.has(p) || reserved.has(p)) continue;
    if (await portFree(p)) { reserved.add(p); return p; }
  }
  throw new Error('no free port');
}
async function tailscaleServeOn(httpsPort, port) {
  if (SMOKE || !httpsPort || !port) return;
  const r = await run(TAILSCALE, ['serve', '--bg', '--https=' + httpsPort, 'http://127.0.0.1:' + port], { timeout: 15000 });
  if (r.code !== 0) log(`tailscale serve :${httpsPort} -> :${port} failed:`, r.out.trim());
  else log(`tailscale serve https://${TS_HOST}:${httpsPort} -> http://127.0.0.1:${port}`);
}
async function tailscaleServeOff(httpsPort) {
  if (SMOKE || !httpsPort) return;
  const r = await run(TAILSCALE, ['serve', '--https=' + httpsPort, 'off'], { timeout: 15000 });
  if (r.code !== 0) log(`tailscale serve :${httpsPort} off failed:`, r.out.trim());
  else log(`tailscale serve :${httpsPort} off`);
}
function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (r) => { r.resume(); resolve(true); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}
function slugify(name) {
  let s = String(name).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
  if (!s || !/^[a-z0-9]/.test(s)) s = 'app' + (s ? '-' + s : '');
  return s;
}
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function tailFile(p, bytes = 4000) {
  try { const b = fs.readFileSync(p); return b.slice(Math.max(0, b.length - bytes)).toString('utf8'); } catch (_) { return ''; }
}

// ------------------------------------------------------------------ health
const health = new Map(); // slug -> {up, at}
async function refreshHealth() {
  await Promise.all(registry.apps.map(async (a) => {
    const up = await probe(a.kind === 'managed' ? a.internal_port : a.port);
    health.set(a.slug, { up, at: Date.now() });
  }));
}
setInterval(() => refreshHealth().catch(() => {}), 15000).unref();

function publicApp(a, host) {
  const h = health.get(a.slug);
  const httpsUrl = (TS_HOST && a.https_port) ? `https://${TS_HOST}:${a.https_port}/` : null;
  const httpUrl = `http://${host}:${a.port}/`;
  return {
    slug: a.slug, name: a.name, description: a.description || '', port: a.port,
    https_port: a.https_port || null, https_url: httpsUrl, kind: a.kind,
    state: a.state || null, up: h ? h.up : null, created: a.created || null,
    url: httpsUrl || httpUrl, http_url: httpUrl,
  };
}
function reqHostname(req) {
  const h = String(req.headers.host || '127.0.0.1');
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

// ------------------------------------------------------------------ app lifecycle
function compose(slug, args, opts = {}) {
  return run(DOCKER, ['compose', '-p', `app-${slug}`, ...args], { cwd: path.join(APPS, slug), ...opts });
}
function writeTemplate(dir, vars) {
  const walk = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, ent.name), d = path.join(dst, ent.name);
      if (ent.isDirectory()) walk(s, d);
      else fs.writeFileSync(d, fs.readFileSync(s, 'utf8').replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in vars ? vars[k] : m)));
    }
  };
  walk(TEMPLATE, dir);
}
async function gitHead(slug) {
  const r = await run(GIT, ['rev-parse', 'HEAD'], { cwd: path.join(APPS, slug), timeout: 5000 });
  return r.code === 0 ? r.out.trim() : '';
}
function startInitialPrompt(slug, prompt) {
  if (SMOKE || !prompt) return Promise.resolve({ ok: false, skipped: true });
  return new Promise((resolve) => {
    const iconNote = '\n\nAlso create a clean, distinctive app icon at public/icon.svg (square 512x512 viewBox, full-bleed background, crisp minimal graphic matching this app\x27s purpose) and link it in public/index.html with <link rel="icon" type="image/svg+xml" href="/icon.svg">.';
    const body = Buffer.from(JSON.stringify({ message: prompt + iconNote }), 'utf8');
    const req = http.request({
      host: '127.0.0.1', port: FC_PORT, path: '/api/flipchat/send', method: 'POST', timeout: 15000,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': body.length,
        'X-Flipchat-App': slug, 'X-Flipchat-Client': '127.0.0.1',
      },
    }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          log(`initial prompt started for ${slug}`);
          resolve({ ok: true });
        } else {
          log(`initial prompt for ${slug} failed (${res.statusCode}):`, out.slice(0, 200));
          resolve({ ok: false, status: res.statusCode, error: out.slice(0, 200) });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => { log(`initial prompt for ${slug} error:`, e.message); resolve({ ok: false, error: e.message }); });
    req.end(body);
  });
}
const building = new Set();
async function buildApp(slug, rebuild = true, followUp = false) {
  if (building.has(slug)) return;
  building.add(slug);
  const headBefore = await gitHead(slug);
  updateApp(slug, { state: 'building' });
  const logPath = path.join(LOGS, `${slug}.log`);
  const ls = fs.createWriteStream(logPath, { flags: 'a' });
  ls.write(`\n=== ${new Date().toISOString()} docker compose up -d${rebuild ? ' --build' : ''}\n`);
  const args = ['up', '-d', '--remove-orphans'];
  if (rebuild) args.push('--build', '--renew-anon-volumes');
  const r = await compose(slug, args, { logStream: ls, timeout: 15 * 60 * 1000 });
  ls.write(`=== exit ${r.code}\n`); ls.end();
  building.delete(slug);
  if (!getApp(slug)) return;
  updateApp(slug, { state: r.code === 0 ? 'running' : 'error' });
  for (let i = 0; i < 30 && r.code === 0; i++) { if (await probe(getApp(slug).internal_port)) break; await new Promise((s) => setTimeout(s, 1000)); }
  iconCache.delete(slug);
  await refreshHealth();
  log(`build ${slug}: exit ${r.code}`);
  if (!followUp && getApp(slug)) {
    const headAfter = await gitHead(slug);
    if (headBefore && headAfter && headAfter !== headBefore) {
      log(`build ${slug}: editor committed during build, rebuilding with latest code`);
      buildApp(slug, true, true);
    }
  }
}
async function createApp(name, description, initialPrompt) {
  name = String(name || '').trim().slice(0, 60);
  description = String(description || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  initialPrompt = String(initialPrompt || '').trim().slice(0, 4000);
  if (!name) throw Object.assign(new Error('Name is required.'), { code: 400 });
  const base = slugify(name);
  let slug = base;
  for (let i = 2; getApp(slug) || fs.existsSync(path.join(APPS, slug)); i++) slug = `${base}-${i}`;
  const port = await allocPort(PORT_MIN, PORT_MAX);
  const internal = await allocPort(INTERNAL_MIN, INTERNAL_MAX);
  const httpsPort = await allocPort(HTTPS_MIN, HTTPS_MAX, port + 1000);
  try {
    const dir = path.join(APPS, slug);
    writeTemplate(dir, {
      SLUG: slug, PORT: String(port), INTERNAL_PORT: String(internal),
      NAME_HTML: escHtml(name), DESC_HTML: escHtml(description), NAME_MD: name, DESC_MD: description,
      DESC_JSON: JSON.stringify(description).slice(1, -1),
    });
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true }); // mountpoint owned by the user, not root
    await run(GIT, ['init', '-q', '-b', 'main'], { cwd: dir });
    await run(GIT, ['add', '-A'], { cwd: dir });
    await run(GIT, ['-c', 'user.name=Appdock', '-c', 'user.email=appdock@appgarden.local', 'commit', '-q', '-m', `Create ${name} from Appdock starter`], { cwd: dir });
    const app = { slug, name, description, port, internal_port: internal, https_port: httpsPort, kind: 'managed', state: 'building', created: new Date().toISOString() };
    registry.apps.push(app); saveRegistry(registry);
    openProxy(app);
    await tailscaleServeOn(httpsPort, port);
    buildApp(slug, true);
    if (initialPrompt) startInitialPrompt(slug, initialPrompt);
    log(`created ${slug} on :${port} (https :${httpsPort}) -> 127.0.0.1:${internal}${initialPrompt ? ' (with initial prompt)' : ''}`);
    return app;
  } finally { reserved.delete(port); reserved.delete(internal); reserved.delete(httpsPort); }
}
async function agentRunning(slug) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(FC_STATE, slug, 'state.json'), 'utf8'));
    const cj = st.current_job;
    if (!cj || cj.finalized) return false;
    const r = await run('/bin/systemctl', ['--user', 'is-active', cj.unit || `appdock-fc-${slug}-${cj.run_id || cj.id}.service`]);
    return /^(active|activating)/.test(r.out.trim());
  } catch (_) { return false; }
}
async function deleteApp(slug) {
  const a = getApp(slug);
  if (await agentRunning(slug)) throw Object.assign(new Error('An editor job is running in this app; stop it first.'), { code: 409 });
  const logPath = path.join(LOGS, `${slug}.log`);
  const ls = fs.createWriteStream(logPath, { flags: 'a' });
  ls.write(`\n=== ${new Date().toISOString()} delete: docker compose down\n`);
  const r = await compose(slug, ['down', '--remove-orphans'], { logStream: ls, timeout: 5 * 60 * 1000 });
  ls.end();
  if (r.code !== 0) throw Object.assign(new Error('docker compose down failed: ' + r.out.slice(-500)), { code: 500 });
  closeProxy(slug);
  if (a && a.https_port) await tailscaleServeOff(a.https_port);
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dest = path.join(TRASH, `${slug}-${ts}`);
  if (fs.existsSync(path.join(APPS, slug))) fs.renameSync(path.join(APPS, slug), dest);
  // Archive the editor's chat/snapshot state with the app so a future app with the same name starts fresh.
  const fcState = path.join(FC_STATE, slug);
  if (fs.existsSync(fcState)) { try { fs.mkdirSync(dest, { recursive: true }); fs.renameSync(fcState, path.join(dest, '.appdock-flipchat-state')); } catch (e) { log('archive fc state failed', e.message); } }
  registry.apps = registry.apps.filter((x) => x.slug !== slug); saveRegistry(registry);
  health.delete(slug);
  log(`deleted ${slug} -> ${dest}`);
  return { trashed_to: dest, port: a.port };
}

// ------------------------------------------------------------------ app icons (home-screen grid)
// GET /api/apps/<slug>/icon: the app's own apple-touch-icon / manifest icon / favicon, found by asking the app
// itself on loopback and cached in memory. 404 = none (the page then shows a generated initial tile).
const iconCache = new Map(); // slug -> {at, buf, type} | {at, none: true}
const iconPending = new Map();
const ICON_TTL = 6 * 3600 * 1000, ICON_MISS_TTL = 20 * 1000;
function loopGet(port, p, { max = 3000000, timeout = 2500, redirects = 2 } = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout, headers: { 'User-Agent': 'AppGarden-icon/1', Accept: '*/*' } }, (r) => {
      if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && redirects > 0) {
        r.resume();
        try {
          const u = new URL(r.headers.location, 'http://127.0.0.1:' + port + p);
          if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return resolve(loopGet(Number(u.port) || port, u.pathname + u.search, { max, timeout, redirects: redirects - 1 }));
        } catch (_) {}
        return resolve(null);
      }
      const chunks = []; let n = 0;
      r.on('data', (c) => { n += c.length; if (n > max) { req.destroy(); resolve(null); } else chunks.push(c); });
      r.on('end', () => resolve({ status: r.statusCode, type: String(r.headers['content-type'] || ''), buf: Buffer.concat(chunks) }));
      r.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
function iconCandidates(html, base) {
  const out = [], manifests = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const attr = (k) => { const m = tag.match(new RegExp('\\b' + k + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i')); return m ? (m[2] ?? m[3] ?? m[4] ?? '') : ''; };
    const rel = attr('rel').toLowerCase(), href = attr('href');
    if (!href) continue;
    const size = parseInt(attr('sizes'), 10) || 0;
    if (rel.includes('apple-touch-icon')) out.push({ href, score: 1000 + size });
    else if (rel.split(/\s+/).includes('manifest')) manifests.push(href);
    else if (rel.split(/\s+/).includes('icon')) out.push({ href, score: (/\.svg/i.test(href) ? 300 : 0) + size });
  }
  return { out, manifests };
}
function samePath(href, base) {
  try { const u = new URL(href, base); if (u.origin !== new URL(base).origin) return null; return u.pathname + u.search; } catch (_) { return null; }
}
async function findIcon(app) {
  const port = app.kind === 'managed' ? app.internal_port : app.port;
  const base = 'http://127.0.0.1:' + port + '/';
  let cands = [];
  const page = await loopGet(port, '/', { max: 1500000 });
  if (page && /html/i.test(page.type)) {
    const { out, manifests } = iconCandidates(page.buf.toString('utf8'), base);
    cands = out;
    for (const mh of manifests.slice(0, 1)) {
      const mp = samePath(mh, base); if (!mp) continue;
      const mr = await loopGet(port, mp, { max: 200000 });
      try {
        const mj = JSON.parse(mr.buf.toString('utf8'));
        for (const ic of mj.icons || []) if (ic && ic.src) cands.push({ href: new URL(ic.src, new URL(mp, base)).href, score: 500 + (parseInt(ic.sizes, 10) || 0) });
      } catch (_) {}
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const paths = [...new Set([...cands.map((c) => samePath(c.href, base)).filter(Boolean), '/icon.svg', '/icon.png', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/favicon.ico'])];
  for (const p of paths.slice(0, 8)) {
    const r = await loopGet(port, p);
    if (r && r.status === 200 && /^image\//i.test(r.type) && r.buf.length > 200) return { buf: r.buf, type: r.type.split(';')[0] };
  }
  return null;
}
async function appIcon(app) {
  const c = iconCache.get(app.slug);
  if (c && Date.now() - c.at < (c.none ? ICON_MISS_TTL : ICON_TTL)) return c;
  if (!iconPending.has(app.slug)) {
    iconPending.set(app.slug, findIcon(app).catch(() => null).then((r) => {
      const v = r ? { at: Date.now(), buf: r.buf, type: r.type } : { at: Date.now(), none: true };
      // Keep a known icon while the app is briefly down.
      if (v.none && c && !c.none) { c.at = Date.now() - ICON_TTL + ICON_MISS_TTL; return c; }
      iconCache.set(app.slug, v); return v;
    }).finally(() => iconPending.delete(app.slug)));
  }
  return iconPending.get(app.slug);
}

// ------------------------------------------------------------------ flipchat sidecar
let fcProc = null, stopping = false;
function startSidecar() {
  try {
    fcProc = spawn('/usr/bin/python3', [path.join(FC_DIR, 'sidecar.py')], {
      cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, FLIPCHAT_PORT: String(FC_PORT) },
    });
    fcProc.on('exit', (code) => { log('flipchat sidecar exited', code); fcProc = null; if (!stopping) setTimeout(startSidecar, 2000); });
  } catch (e) { log('sidecar failed', e.message); }
}
function proxyFlipchat(slug, req, res, rest) {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!ipAllowed(ip)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'GET' && req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
  if (req.method === 'POST' && !originAllowed(req)) return sendJson(res, 403, { error: 'Forbidden' });
  const headers = { 'x-flipchat-client': ip, 'x-flipchat-app': slug };
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
  if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
  const up = http.request({ host: '127.0.0.1', port: FC_PORT, path: '/api/flipchat/' + rest, method: req.method, headers }, (ur) => {
    res.writeHead(ur.statusCode || 502, { 'Content-Type': ur.headers['content-type'] || 'application/json', 'Cache-Control': 'no-store' });
    ur.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) sendJson(res, 502, { error: 'Editor backend unavailable' }); else res.end(); });
  req.pipe(up);
}

// ------------------------------------------------------------------ per-app proxy
function fcTag() {
  let v = 0; try { v = Math.floor(fs.statSync(path.join(FC_DIR, 'flipchat.js')).mtimeMs); } catch (_) {}
  return `<script src="/__flipchat/flipchat.js?v=${v}" defer></script>`;
}
function inject(html) {
  const tag = fcTag();
  const idx = html.toLowerCase().lastIndexOf('</body>');
  return idx === -1 ? html + tag : html.slice(0, idx) + tag + html.slice(idx);
}
function decode(buf, enc) {
  enc = String(enc || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return buf;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  if (enc === 'deflate') { try { return zlib.inflateSync(buf); } catch (_) { return zlib.inflateRawSync(buf); } }
  throw new Error('unsupported encoding ' + enc);
}
function downPage(app) {
  const st = app.state || 'down';
  const logTail = st === 'building' || st === 'error' ? tailFile(path.join(LOGS, `${app.slug}.log`), 2500) : '';
  const msg = st === 'building' ? 'Building… this page refreshes by itself.' : st === 'stopped' ? 'This app is stopped. Start it from the App Garden home page.'
    : 'The app is not answering right now. Use the pencil to ask the editor to fix it, or check the logs.';
  return inject(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(app.name)}: ${escHtml(st)}</title>${st === 'building' ? '<script>setInterval(function(){if(!document.documentElement.classList.contains("fc-flipped")&&!document.querySelector("#flipchat-pop.fc-open"))location.reload();},3000);<\/script>' : ''}
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;margin:0;padding:64px 24px;background:#f5f5f7;color:#1c1c1e}
main{max-width:640px;margin:auto}pre{background:#1c1c1e;color:#e5e5ea;padding:12px;border-radius:10px;overflow:auto;font-size:12px;white-space:pre-wrap}</style></head>
<body><main><h1>${escHtml(app.name)}</h1><p>${escHtml(msg)}</p>${logTail ? `<pre>${escHtml(logTail)}</pre>` : ''}</main></body></html>`);
}
function handleAppRequest(slug, req, res) {
  const app = getApp(slug);
  if (!app) { res.writeHead(404); return res.end('No such app'); }
  const url = req.url || '/';
  if (url === '/__flipchat/flipchat.js' || url.startsWith('/__flipchat/flipchat.js?')) {
    return fs.readFile(path.join(FC_DIR, 'flipchat.js'), (err, data) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }
  if (url.startsWith('/__flipchat/api/')) return proxyFlipchat(slug, req, res, url.slice('/__flipchat/api/'.length));
  if (url === '/__flipchat/transcripts' || url.startsWith('/__flipchat/transcripts/') || url.startsWith('/__flipchat/transcripts?')) {
    const host = String(req.headers.host || '').replace(/:\d+$/, '') || 'localhost';
    res.writeHead(302, { Location: `http://${host}/transcripts/${encodeURIComponent(slug)}`, 'Cache-Control': 'no-store' });
    return res.end();
  }

  const headers = { ...req.headers };
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  headers['x-forwarded-for'] = headers['x-forwarded-for'] ? headers['x-forwarded-for'] + ', ' + ip : ip;
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-forwarded-proto'] = 'http';
  const up = http.request({ host: '127.0.0.1', port: app.internal_port, path: url, method: req.method, headers }, (ur) => {
    const ct = String(ur.headers['content-type'] || '');
    const isHtml = /text\/html/i.test(ct) && req.method !== 'HEAD' && ![204, 304].includes(ur.statusCode);
    if (!isHtml) { res.writeHead(ur.statusCode, ur.rawHeaders.length ? rawToObj(ur.rawHeaders) : ur.headers); return ur.pipe(res); }
    const chunks = []; let n = 0;
    ur.on('data', (c) => { chunks.push(c); n += c.length; });
    ur.on('end', () => {
      const out = { ...ur.headers };
      let body = Buffer.concat(chunks);
      try {
        const html = decode(body, ur.headers['content-encoding']).toString('utf8');
        body = Buffer.from(inject(html), 'utf8');
        delete out['content-encoding'];
      } catch (e) { log('inject skipped', slug, e.message); }
      delete out['content-length']; delete out['transfer-encoding'];
      out['content-length'] = body.length;
      res.writeHead(ur.statusCode, out); res.end(body);
    });
    ur.on('error', () => res.destroy());
  });
  up.on('error', () => {
    if (res.headersSent) return res.destroy();
    const body = Buffer.from(downPage(app));
    res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
  });
  req.pipe(up);
}
function rawToObj(raw) {
  // Preserve multi-value headers such as set-cookie.
  const o = {};
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i].toLowerCase(), v = raw[i + 1];
    if (k === 'set-cookie') (o[k] = o[k] || []).push(v);
    else if (o[k] !== undefined) o[k] += ', ' + v; else o[k] = v;
  }
  return o;
}
function handleUpgrade(slug, req, sock, head) {
  const app = getApp(slug);
  if (!app || (req.url || '').startsWith('/__flipchat/')) return sock.destroy();
  const up = net.connect(app.internal_port, '127.0.0.1', () => {
    let h = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) h += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    up.write(h + '\r\n'); if (head && head.length) up.write(head);
    sock.pipe(up).pipe(sock);
  });
  up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
}
const proxies = new Map(); // slug -> server
function openProxy(app) {
  if (proxies.has(app.slug)) return;
  const srv = http.createServer((req, res) => handleAppRequest(app.slug, req, res));
  srv.on('upgrade', (req, sock, head) => handleUpgrade(app.slug, req, sock, head));
  srv.on('error', (e) => { log(`proxy ${app.slug} :${app.port} error`, e.message); proxies.delete(app.slug); setTimeout(() => { if (getApp(app.slug)) openProxy(getApp(app.slug)); }, 10000); });
  srv.listen(app.port, HOST, () => log(`proxy ${app.slug} listening on :${app.port} -> 127.0.0.1:${app.internal_port}`));
  proxies.set(app.slug, srv);
}
function closeProxy(slug) {
  const srv = proxies.get(slug); if (!srv) return;
  proxies.delete(slug); srv.close(); if (srv.closeAllConnections) srv.closeAllConnections();
}


// ------------------------------------------------------------------ publish to GitHub
function remoteToWebUrl(url) {
  if (!url) return '';
  const ssh = url.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
  if (ssh) return 'https://' + ssh[1] + '/' + ssh[2];
  return url.replace(/\.git$/, '');
}

async function getPublishStatus() {
  const rem = await run(GIT, ['remote', 'get-url', 'origin'], { cwd: ROOT, timeout: 5000 });
  if (rem.code !== 0 || !rem.out.trim()) {
    return { configured: false, remoteUrl: '', webUrl: '', branch: '', ahead: 0, dirty: false, dirtyFiles: [], commits: [], piiOk: true, piiIssues: [] };
  }
  const remoteUrl = rem.out.trim();
  const webUrl = remoteToWebUrl(remoteUrl);
  const br = await run(GIT, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, timeout: 5000 });
  const branch = br.code === 0 ? br.out.trim() : 'main';

  // Unpushed commits relative to origin/<branch>
  let commits = [];
  const up = await run(GIT, ['rev-parse', '--verify', 'origin/' + branch], { cwd: ROOT, timeout: 5000 });
  const logRange = up.code === 0 ? ['log', 'origin/' + branch + '..HEAD', '--format=%h%x1f%s%x1f%ci', '-n', '30'] : ['log', '--format=%h%x1f%s%x1f%ci', '-n', '30'];
  const lg = await run(GIT, logRange, { cwd: ROOT, timeout: 5000 });
  if (lg.code === 0 && lg.out.trim()) {
    commits = lg.out.trim().split('\n').filter(Boolean).map((line) => {
      const [hash, subject, date] = line.split('\x1f');
      return { hash: hash || '', subject: subject || '', date: date || '' };
    });
  }

  // Tracked dirty files only (never untracked/ignored files like registry.json)
  const st = await run(GIT, ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, timeout: 5000 });
  const dirtyFiles = st.code === 0 && st.out.trim()
    ? st.out.trim().split('\n').filter(Boolean).map((l) => l.slice(3).trim())
    : [];

  // Fast PII & secret scan
  const pii = await run('/bin/bash', [path.join(ROOT, 'ops', 'pii-check.sh')], { cwd: ROOT, timeout: 15000 });
  const piiOk = pii.code === 0;
  const piiIssues = piiOk ? [] : pii.out.trim().split('\n').filter(Boolean).slice(0, 20);

  return {
    configured: true,
    remoteUrl,
    webUrl,
    branch,
    ahead: commits.length,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
    commits,
    piiOk,
    piiIssues,
  };
}

let publishing = false;
async function publishChanges(message) {
  if (publishing) throw Object.assign(new Error('Publish already in progress.'), { code: 409 });
  publishing = true;
  try {
    const status = await getPublishStatus();
    if (!status.configured) throw Object.assign(new Error('Git remote "origin" is not configured.'), { code: 400 });
    const msg = String(message || '').trim().slice(0, 200);
    if (status.dirty) {
      if (!msg) throw Object.assign(new Error('Enter a commit message for your uncommitted changes first.'), { code: 400 });
      const add = await run(GIT, ['add', '-u'], { cwd: ROOT, timeout: 15000 });
      if (add.code !== 0) throw Object.assign(new Error('git add failed: ' + add.out.trim().slice(-300)), { code: 500 });
      const cm = await run(GIT, ['commit', '-m', msg], { cwd: ROOT, timeout: 15000 });
      if (cm.code !== 0) throw Object.assign(new Error('git commit failed: ' + cm.out.trim().slice(-300)), { code: 500 });
    }
    const chk = await run('/bin/bash', [path.join(ROOT, 'ops', 'check.sh')], { cwd: ROOT, timeout: 60000 });
    if (chk.code !== 0) throw Object.assign(new Error('Pre-publish check failed:\n' + chk.out.trim().slice(-500)), { code: 400 });

    const pii = await run('/bin/bash', [path.join(ROOT, 'ops', 'pii-check.sh')], { cwd: ROOT, timeout: 15000 });
    if (pii.code !== 0) throw Object.assign(new Error('PII / secret check failed:\n' + pii.out.trim().slice(-500)), { code: 400 });

    const push = await run(GIT, ['push', 'origin', status.branch], { cwd: ROOT, timeout: 60000 });
    if (push.code !== 0) throw Object.assign(new Error('git push failed:\n' + push.out.trim().slice(-500)), { code: 500 });

    const head = await run(GIT, ['rev-parse', 'HEAD'], { cwd: ROOT, timeout: 5000 });
    const commit = head.code === 0 ? head.out.trim() : '';
    const shortCommit = commit.slice(0, 7);
    const url = status.webUrl && commit ? status.webUrl + '/commit/' + commit : status.webUrl;
    log('published', shortCommit, 'to', status.remoteUrl);
    return { ok: true, commit, shortCommit, branch: status.branch, pushed: true, url };
  } finally {
    publishing = false;
  }
}

// ------------------------------------------------------------------ home server (:80)
async function handleHome(req, res) {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!ipAllowed(ip)) { res.writeHead(403); return res.end('Forbidden'); }
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return fs.readFile(path.join(ROOT, 'public', 'index.html'), (err, data) => {
        if (err) { res.writeHead(500); return res.end('missing index'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(HOME_EDITOR ? inject(data.toString('utf8')) : data.toString('utf8'));
      });
    }
    // App Garden's own flip-to-agent editor (same shared FlipChat as every app, slug app-garden)
    if (p === '/__flipchat/flipchat.js') {
      return fs.readFile(path.join(FC_DIR, 'flipchat.js'), (err, data) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(data);
      });
    }
    if (p.startsWith('/__flipchat/api/')) return proxyFlipchat(SELF_SLUG, req, res, req.url.slice('/__flipchat/api/'.length));
    if (p === '/__flipchat/transcripts' || p.startsWith('/__flipchat/transcripts/')) {
      res.writeHead(302, { Location: '/transcripts/' + SELF_SLUG, 'Cache-Control': 'no-store' }); return res.end();
    }
    // App Factory icons + web app manifest (static, read-only)
    if (req.method === 'GET' || req.method === 'HEAD') {
      const ICON_ALIASES = { '/favicon.ico': 'icons/favicon.ico', '/apple-touch-icon.png': 'icons/apple-touch-icon.png', '/apple-touch-icon-precomposed.png': 'icons/apple-touch-icon.png', '/manifest.webmanifest': 'manifest.webmanifest' };
      let rel = ICON_ALIASES[p];
      const im = p.match(/^\/icons\/([a-z0-9-]+\.(?:png|ico))$/);
      if (!rel && im) rel = 'icons/' + im[1];
      if (rel) {
        const types = { png: 'image/png', ico: 'image/x-icon', webmanifest: 'application/manifest+json' };
        return fs.readFile(path.join(ROOT, 'public', rel), (err, data) => {
          if (err) { res.writeHead(404); return res.end(); }
          res.writeHead(200, { 'Content-Type': types[rel.split('.').pop()], 'Content-Length': data.length, 'Cache-Control': 'public, max-age=86400' });
          res.end(req.method === 'HEAD' ? undefined : data);
        });
      }
    }
    if (transcripts.handle(req, res, url, registry)) return;
    if (canvas.handle(req, res, url)) return;
    if (req.method === 'GET' && p === '/api/publish/status') {
      return sendJson(res, 200, await getPublishStatus());
    }
    if (req.method === 'POST' && p === '/api/publish') {
      if (!originAllowed(req)) return sendJson(res, 403, { error: 'Forbidden' });
      const body = await readBody(req).catch(() => ({}));
      return sendJson(res, 200, await publishChanges(body.message));
    }
    if (req.method === 'GET' && p === '/api/apps') {
      if (url.searchParams.get('fresh') === '1' || [...health.values()].length < registry.apps.length) await refreshHealth();
      const host = reqHostname(req);
      return sendJson(res, 200, { host, apps: registry.apps.map((a) => publicApp(a, host)) });
    }
    if (p === '/api/apps' && req.method === 'POST') {
      if (!originAllowed(req)) return sendJson(res, 403, { error: 'Forbidden' });
      const body = await readBody(req);
      const app = await createApp(body.name, body.description, body.initial_prompt);
      return sendJson(res, 201, { app: publicApp(app, reqHostname(req)) });
    }
    const im2 = req.method === 'GET' && p.match(/^\/api\/apps\/([a-z0-9-]+)\/icon$/);
    if (im2) {
      const app = getApp(im2[1]);
      if (!app) return sendJson(res, 404, { error: 'No such app' });
      const ic = await appIcon(app);
      if (!ic || ic.none) { res.writeHead(404, { 'Cache-Control': 'max-age=300' }); return res.end(); }
      res.writeHead(200, { 'Content-Type': ic.type, 'Content-Length': ic.buf.length, 'Cache-Control': 'max-age=3600' });
      return res.end(ic.buf);
    }
    const m = p.match(/^\/api\/apps\/([a-z0-9-]+)(?:\/(stop|start|rebuild|logs))?$/);
    if (m) {
      const [, slug, action] = m;
      const app = getApp(slug);
      if (!app) return sendJson(res, 404, { error: 'No such app' });
      if (req.method === 'GET' && action === 'logs') {
        return sendJson(res, 200, { log: tailFile(path.join(LOGS, `${slug}.log`), 20000) });
      }
      if (req.method === 'GET' && !action) return sendJson(res, 200, { app: publicApp(app, reqHostname(req)) });
      if (req.method !== 'POST' && req.method !== 'DELETE') return sendJson(res, 405, { error: 'Method not allowed' });
      if (!originAllowed(req)) return sendJson(res, 403, { error: 'Forbidden' });
      if (app.kind !== 'managed') return sendJson(res, 400, { error: 'Existing apps are link-only.' });
      const body = await readBody(req).catch(() => ({}));
      if (body.confirm !== slug) return sendJson(res, 400, { error: `Confirmation required: send {"confirm": "${slug}"}.` });
      if (req.method === 'DELETE' && !action) return sendJson(res, 200, await deleteApp(slug));
      if (action === 'stop') {
        const r = await compose(slug, ['stop'], { timeout: 120000 });
        updateApp(slug, { state: r.code === 0 ? 'stopped' : app.state }); await refreshHealth();
        return sendJson(res, r.code === 0 ? 200 : 500, r.code === 0 ? { ok: true } : { error: r.out.slice(-500) });
      }
      if (action === 'start' || action === 'rebuild') { buildApp(slug, action === 'rebuild'); return sendJson(res, 202, { ok: true, state: 'building' }); }
      return sendJson(res, 404, { error: 'not found' });
    }
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    log('error', req.method, req.url, e.message);
    if (!res.headersSent) sendJson(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message });
  }
}

// ------------------------------------------------------------------ boot
if (!SMOKE) startSidecar();
const home = http.createServer(handleHome);
home.listen(HOME_PORT, HOST, () => log(`Appdock home on http://${HOST}:${HOME_PORT}`));
if (!SMOKE) for (const a of registry.apps) if (a.kind === 'managed') openProxy(a);
refreshHealth().catch(() => {});

function shutdown() {
  if (stopping) return process.exit(0);
  stopping = true;
  log('shutting down');
  if (fcProc) fcProc.kill('SIGTERM');
  home.close(); for (const s of proxies.values()) s.close();
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
