// Appdock design canvas: HTTP routes (required by ~/appdock/server.js). LAN/Tailscale only (server.js checks IPs).
//   /canvas                     index of apps
//   /canvas/<slug>              tldraw canvas for one app
//   /canvas/static/*            built bundle + self-hosted tldraw assets
//   /api/canvas/<slug>/state    manifest + capture + markup + versions (optionally ?rev=<commit>)
//   /api/canvas/<slug>/shot/<id>.png[?rev=]   screenshot (current or from a version)
//   /api/canvas/<slug>/status   capture state
//   POST /api/canvas/<slug>/refresh   start a background recapture
//   POST /api/canvas/<slug>/markup    save the markup layer
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const lib = require('./lib');

const DIR = __dirname;
const STATIC = path.join(DIR, 'public-build');
const SLUG_RE = /^[a-z0-9-]{1,40}$/;
const SHOT_RE = /^[A-Za-z0-9_-]{1,80}$/;
const REV_RE = /^[0-9a-f]{7,40}$/;
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.html': 'text/html; charset=utf-8' };

function send(res, code, body, type, extra) {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': type || 'application/json', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...(extra || {}) });
  res.end(b);
}
function readBody(req, max = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > max) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
}
function licenseKey() { try { return fs.readFileSync(path.join(lib.HOME, '.config', 'appdock', 'tldraw-license-key'), 'utf8').trim(); } catch (_) { return ''; } }

// ---------------------------------------------------------------- background capture (CPU-capped, one per app)
const running = new Map();   // slug -> child
const again = new Map();     // slug -> merged request that arrived while a capture was running
function editorBusy(slug) {
  const app = lib.appInfo(slug); if (!app) return false;
  return lib.editorBusy(slug);
}
function startCapture(slug, reason, opts = {}) {
  if (running.has(slug)) {
    // merge with any earlier queued request: full beats partial, keep every onDone, keep force
    const q = again.get(slug);
    const only = q ? (q.opts.only && opts.only ? [...new Set([...q.opts.only, ...opts.only])] : null) : (opts.only || null);
    const dones = [...(q ? q.dones : []), ...(opts.onDone ? [opts.onDone] : [])];
    again.set(slug, { reason: opts.onDone ? reason : (q ? q.reason : reason), dones, opts: { force: !!(opts.force || (q && q.opts.force)), only, cancelOnJob: !!(opts.cancelOnJob && (!q || q.opts.cancelOnJob)) } });
    return { queued: true };
  }
  if (!opts.force && editorBusy(slug)) { setTimeout(() => startCapture(slug, reason, opts), 5000); return { deferred: true }; }
  const uid = process.getuid();
  const env = { ...process.env, XDG_RUNTIME_DIR: `/run/user/${uid}`, HOME: lib.HOME };
  const args = ['--user', '--scope', '--quiet', '--collect', `--unit=appdock-canvas-${slug}-${Date.now()}`, '-p', 'CPUQuota=150%',
    '/usr/bin/nice', '-n', '15', '/usr/bin/node', path.join(DIR, 'capture.js'), slug, '--reason', reason || 'Refresh', ...(opts.only ? ['--only', opts.only.join(',')] : []), ...(opts.cancelOnJob ? ['--cancel-on-job'] : [])];
  let child;
  try { child = spawn('/usr/bin/systemd-run', args, { env, cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (_) { child = spawn('/usr/bin/nice', ['-n', '15', ...args.slice(args.indexOf('/usr/bin/node'))], { env, cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] }); }
  running.set(slug, child);
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  child.on('exit', () => {
    running.delete(slug);
    try { fs.appendFileSync(path.join(lib.canvasDir(slug), '..', 'capture.log'), `${new Date().toISOString()} ${slug} ${out.trim().slice(-600)}\n`); } catch (_) {}
    // cancelled because an editor job started: try again once the job is over (that job may not change anything itself)
    if (/"cancelled":true/.test(out)) { setTimeout(() => startCapture(slug, reason, opts), 5000); return; }
    if (opts.onDone) { try { opts.onDone(out); } catch (_) {} }
    if (again.has(slug)) {
      const q = again.get(slug); again.delete(slug);
      startCapture(slug, q.reason || 'Update after changes', { ...q.opts, onDone: q.dones.length ? (o) => q.dones.forEach((d) => { try { d(o); } catch (_) {} }) : null });
    }
  });
  return { started: true };
}

// ---------------------------------------------------------------- markup -> agent rounds
const http = require('http');
function httpJson(method, url, body, timeout = 20000, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const rq = http.request(url, { method, timeout, headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, (rs) => {
      const chunks = []; rs.on('data', (c) => chunks.push(c));
      rs.on('end', () => { let j = {}; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {} resolve({ code: rs.statusCode, body: j }); });
    });
    rq.on('error', reject); rq.on('timeout', () => rq.destroy(new Error('timeout')));
    if (data) rq.write(data); rq.end();
  });
}
const roundsDir = (slug) => path.join(lib.canvasDir(slug), 'rounds');
function readRound(slug, id) { return lib.readJson(path.join(roundsDir(slug), id, 'round.json'), null); }
function writeRound(slug, rd) { fs.writeFileSync(path.join(roundsDir(slug), rd.id, 'round.json'), JSON.stringify(rd, null, 2)); }
function listRounds(slug) {
  try { return fs.readdirSync(roundsDir(slug)).map((id) => readRound(slug, id)).filter(Boolean).sort((a, b) => b.created - a.created); } catch (_) { return []; }
}

// Which captured elements does a mark cover? (element boxes are in CSS px of the screenshot)
function elementsUnder(slug, screenId, boxes) {
  const els = lib.readJson(path.join(lib.canvasDir(slug), 'elements', screenId + '.json'), []);
  const hits = [];
  for (const b of boxes) {
    const cand = els.filter((e) => e.x < b.x + b.w && e.x + e.w > b.x && e.y < b.y + b.h && e.y + e.h > b.y)
      .map((e) => ({ e, area: e.w * e.h, ov: (Math.min(e.x + e.w, b.x + b.w) - Math.max(e.x, b.x)) * (Math.min(e.y + e.h, b.y + b.h) - Math.max(e.y, b.y)) }))
      .filter((c) => c.ov > 0)
      .sort((a, b2) => (b2.ov / Math.max(b2.area, b.w * b.h)) - (a.ov / Math.max(a.area, b.w * b.h)));
    for (const c of cand.slice(0, 3)) {
      const label = `${c.e.el}${c.e.text ? ' "' + c.e.text + '"' : ''} at (${c.e.x},${c.e.y}) ${c.e.w}x${c.e.h}`;
      if (!hits.includes(label)) hits.push(label);
    }
  }
  return hits.slice(0, 12);
}

function buildMessage(slug, app, rd, manifest) {
  const scr = Object.fromEntries((manifest.screens || []).map((s) => [s.id, s]));
  const lines = [
    `The owner marked up the design canvas of this app (canvas round ${rd.n}). Please make the changes requested.`,
    `For each marked screen there is an image of the current screen with his drawing/handwriting on top. Look at every image with the Read tool before changing anything; his marks are the instructions (circles/arrows point at things, crossed-out = remove, handwriting = what to do).`,
    '',
  ];
  for (const s of rd.screens) {
    const m = scr[s.id] || {};
    lines.push(`Screen "${m.label || s.id}" (id ${s.id}, ${manifest.device || 'iphone'} size, reached via ${m.path || '/'}${m.steps && m.steps.length ? ' + steps in screens.json' : ''}):`);
    lines.push(`- Marked-up image: ${s.image}`);
    if (s.elements && s.elements.length) lines.push(`- His marks are over: ${s.elements.join('; ')}`);
    if (s.texts && s.texts.length) lines.push(`- Text he typed on this screen: ${s.texts.map((t) => JSON.stringify(t)).join(', ')}`);
    lines.push('');
  }
  if (rd.general && rd.general.length) lines.push(`Notes not attached to a screen: ${rd.general.map((t) => JSON.stringify(t)).join(', ')}`, '');
  if (rd.note) lines.push(`His message: ${rd.note}`, '');
  lines.push(`screens.json in the app folder is the canvas's map of screens and flows (how to reach each screen, transitions). If you add, remove or rename screens or change how you get between them, update screens.json too (keep capture read-only: no steps that create or delete real data). The canvas recaptures the screens automatically after you finish.`);
  lines.push(`Reply briefly with what you changed.`);
  return lines.join('\n');
}

async function sendRound(slug, body) {
  const app = lib.appInfo(slug);
  if (!app || !app.editor) throw Object.assign(new Error('This app has no editor agent.'), { code: 400 });
  const manifest = lib.readManifest(app) || { screens: [] };
  const dir = lib.canvasDir(slug); lib.ensureRepo(dir);
  const rounds = listRounds(slug);
  if (rounds.some((r) => r.status === 'running')) throw Object.assign(new Error('The agent is still working on the last markup.'), { code: 409 });
  const n = rounds.length + 1;
  const id = `r${String(n).padStart(3, '0')}-${Date.now().toString(36)}`;
  const rdir = path.join(roundsDir(slug), id); fs.mkdirSync(rdir, { recursive: true });
  const rd = { id, n, created: Date.now() / 1000, status: 'sending', note: String(body.note || '').slice(0, 4000), test: !!body.test,
    general: (body.general || []).map(String).slice(0, 50), screens: [], shape_ids: body.shape_ids || [], before_version: lib.versions(dir, 1)[0]?.hash || null,
    app_commit_before: lib.appCommit(app) };
  for (const s of body.screens || []) {
    if (!SHOT_RE.test(s.id) || !s.png) continue;
    const img = path.join(rdir, `${s.id}.png`);
    fs.writeFileSync(img, Buffer.from(String(s.png).replace(/^data:image\/png;base64,/, ''), 'base64'));
    rd.screens.push({ id: s.id, image: img, boxes: s.boxes || [], texts: (s.texts || []).map(String), elements: elementsUnder(slug, s.id, s.boxes || []) });
  }
  if (!rd.screens.length && !rd.general.length && !rd.note) throw Object.assign(new Error('Nothing to send: draw on a screen first.'), { code: 400 });
  fs.writeFileSync(path.join(rdir, 'markup.json'), JSON.stringify(body.markup || { shapes: [] }));
  rd.message = buildMessage(slug, app, rd, manifest);
  writeRound(slug, rd);
  const r = await httpJson('POST', app.editor + 'send', { message: rd.message, test: rd.test }, 20000, app.captureHeaders || {});
  if (r.code !== 200 || !r.body.job_id) {
    rd.status = 'failed'; rd.error = r.body.error || ('editor HTTP ' + r.code); writeRound(slug, rd);
    throw Object.assign(new Error(r.code === 409 ? 'The editor is busy with another job; try again when it finishes.' : rd.error), { code: r.code === 409 ? 409 : 502 });
  }
  rd.status = 'running'; rd.job_id = r.body.job_id; writeRound(slug, rd);
  lib.commitVersion(dir, `Markup round ${n} sent to the agent`, { kind: 'markup-sent', round: id, app_commit: rd.app_commit_before });
  watchRound(slug, id);
  return rd;
}

function watchRound(slug, id) {
  const app = lib.appInfo(slug);
  const tick = async () => {
    const rd = readRound(slug, id); if (!rd || rd.status !== 'running') return;
    try {
      const st = await httpJson('GET', app.editor + 'status', null, 20000, app.captureHeaders || {});
      if (st.code === 200 && st.body.running && st.body.job_id === rd.job_id) return setTimeout(tick, 2000);
      const pr = await httpJson('GET', app.editor + `poll?job=${encodeURIComponent(rd.job_id)}&offset=0`, null, 60000, app.captureHeaders || {});
      if (pr.code === 200 && !pr.body.done) return setTimeout(tick, 2000);
      rd.final_text = pr.body.final_text || ''; rd.job_status = pr.body.status; rd.changed_files = pr.body.changed_files || [];
      rd.finished = Date.now() / 1000; rd.app_commit_after = lib.appCommit(app);
      rd.status = 'recapturing'; writeRound(slug, rd);
      // speed: re-shoot the screens marked first so the round resolves quickly; the rest follow in the background
      const ids = new Set(((lib.readManifest(app) || {}).screens || []).map((x) => x.id));
      const only = rd.screens.map((x) => x.id).filter((x) => ids.has(x));
      startCapture(slug, `After markup round ${rd.n}`, { force: true, only: only.length ? only : null, onDone: (out) => {
        const r2 = readRound(slug, id); r2.status = rd.job_status === 'error' ? 'failed' : 'done';
        let res = {}; try { res = JSON.parse(String(out).trim().split('\n').filter((l) => l.startsWith('{')).pop() || '{}'); } catch (_) {}
        if (!res.ok) r2.capture_error = res.error || String(out).slice(-300);
        r2.after_version = lib.versions(lib.canvasDir(slug), 1)[0]?.hash || null;
        writeRound(slug, r2);
        lib.commitVersion(lib.canvasDir(slug), `Markup round ${r2.n} resolved`, { kind: 'markup', round: id, app_commit: r2.app_commit_after, job_id: r2.job_id });
        if (only.length) scheduleAuto(slug, `Other screens after markup round ${r2.n}`);
      } });
    } catch (e) { setTimeout(tick, 4000); }
  };
  setTimeout(tick, 1500);
}
// resume watching rounds after an Appdock restart
if (!process.env.APPDOCK_SMOKE) setTimeout(() => { for (const a of lib.apps()) for (const rd of listRounds(a.slug)) if (rd.status === 'running') watchRound(a.slug, rd.id); }, 3000);

// ---------------------------------------------------------------- auto recapture after editor runs (debounced)
const autoTimers = new Map();
function scheduleAuto(slug, reason) {
  clearTimeout(autoTimers.get(slug));
  autoTimers.set(slug, setTimeout(() => {
    autoTimers.delete(slug);
    if (!lib.readManifest(lib.appInfo(slug) || {})) return;
    // a markup round recaptures by itself when it finishes
    if (listRounds(slug).some((r) => r.status === 'running' || r.status === 'recapturing')) return;
    startCapture(slug, reason || 'After editor run', { cancelOnJob: true });
  }, 4000));
}

// ---------------------------------------------------------------- state
function state(slug, rev) {
  const app = lib.appInfo(slug); if (!app) return null;
  const dir = lib.canvasDir(slug);
  const readAt = (f, dflt) => {
    if (!rev) return lib.readJson(path.join(dir, f), dflt);
    try { return JSON.parse(lib.git(dir, ['show', `${rev}:${f}`])); } catch (_) { return dflt; }
  };
  const manifest = readAt('manifest.json', null) || lib.readManifest(app);
  return {
    app: { slug, name: app.name, port: app.port, editor: !!app.editor },
    manifest: manifest || { screens: [], flows: [] },
    capture: readAt('capture.json', { screens: [] }),
    markup: readAt('markup.json', { shapes: [], bindings: [], assets: [] }),
    versions: lib.versions(dir, 300),
    rounds: listRounds(slug).map((r) => ({ id: r.id, n: r.n, status: r.status, created: r.created, finished: r.finished, job_id: r.job_id, test: r.test,
      note: r.note, final_text: r.final_text, screens: r.screens.map((s) => s.id), shape_ids: r.shape_ids, before_version: r.before_version, after_version: r.after_version, error: r.error })),
    rev: rev || null,
  };
}

function indexPage() {
  const rows = lib.apps().map((a) => {
    const cap = lib.readJson(path.join(lib.canvasDir(a.slug), 'capture.json'), null);
    const first = cap && cap.screens && cap.screens.find((s) => s.ok !== false && s.w);
    const n = cap ? cap.screens.length : 0;
    const man = lib.readJson(path.join(lib.canvasDir(a.slug), 'manifest.json'), null);
    const nf = man && man.flows ? man.flows.length : 0;
    const info = lib.appInfo(a.slug);
    return `<a class="card" href="/canvas/${a.slug}">${first ? `<img src="/api/canvas/${a.slug}/shot/${first.id}.png?h=${first.hash}" alt="">` : '<div class="ph">No screens yet</div>'}
      <div class="nm">${a.name.replace(/</g, '&lt;')}</div><div class="mt">${n ? n + ' screens · ' + nf + ' flows' : 'not captured yet'}${info && !info.editor ? ' · view only' : ''}${cap ? ' · ' + new Date(cap.captured_at * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' }) : ''}</div></a>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Design canvas</title>
<style>body{margin:0;font:16px -apple-system,system-ui,sans-serif;background:#f2f2f7;color:#1c1c1e}header{padding:calc(14px + env(safe-area-inset-top)) 18px 6px}h1{margin:4px 0;font-size:26px}a{color:#0a84ff;text-decoration:none}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:14px;padding:12px 18px 40px}.card{background:#fff;border-radius:14px;overflow:hidden;color:inherit;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.card img,.ph{display:block;width:100%;aspect-ratio:390/600;object-fit:cover;object-position:top;background:#e5e5ea}.ph{display:flex;align-items:center;justify-content:center;color:#8e8e93;font-size:13px}.nm{font-weight:600;padding:8px 10px 0}.mt{font-size:13px;color:#6e6e73;padding:0 10px 10px}</style></head>
<body><header><a href="/">‹ Apps</a><h1>Design canvas</h1><div style="color:#6e6e73;font-size:14px">Every screen of every app, with the flows between them. Mark up with Apple Pencil and send it to the app's editor.</div></header><div class="grid">${rows}</div></body></html>`;
}
function canvasPage(slug) {
  const cfg = { slug, licenseKey: licenseKey() || null };
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes"><title>${slug} · canvas</title><link rel="stylesheet" href="/canvas/static/canvas.css?v=${buildStamp()}"></head>
<body><div id="root"></div><script>window.CANVAS_CONFIG=${JSON.stringify(cfg)}</script><script type="module" src="/canvas/static/canvas.js?v=${buildStamp()}"></script></body></html>`;
}
function buildStamp() { try { return Math.round(fs.statSync(path.join(STATIC, 'canvas.js')).mtimeMs).toString(36); } catch (_) { return '0'; } }

// ---------------------------------------------------------------- router
function handle(req, res, url) {
  const p = url.pathname;
  if (p === '/canvas' || p === '/canvas/') { send(res, 200, indexPage(), MIME['.html']); return true; }
  if (p.startsWith('/canvas/static/')) {
    const rel = decodeURIComponent(p.slice('/canvas/static/'.length));
    const f = path.normalize(path.join(STATIC, rel));
    if (!f.startsWith(STATIC + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { send(res, 404, { error: 'not found' }); return true; }
    const immutable = url.searchParams.has('v') || rel.startsWith('tldraw-assets/');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
    fs.createReadStream(f).pipe(res); return true;
  }
  let m = p.match(/^\/canvas\/([a-z0-9-]+)\/?$/);
  if (m) { if (!lib.appInfo(m[1])) { send(res, 404, 'No such app', 'text/plain'); return true; } send(res, 200, canvasPage(m[1]), MIME['.html']); return true; }
  m = p.match(/^\/api\/canvas\/([a-z0-9-]+)\/(state|status|refresh|markup|send|changed|shot\/([A-Za-z0-9_-]+)\.png|round\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\.png)$/);
  if (!m) { if (p.startsWith('/api/canvas')) { send(res, 404, { error: 'not found' }); return true; } return false; }
  const [, slug, what, shotId, roundId, roundShot] = m;
  if (!SLUG_RE.test(slug) || !lib.appInfo(slug)) { send(res, 404, { error: 'No such app' }); return true; }
  const dir = lib.canvasDir(slug);
  const rev = url.searchParams.get('rev');
  if (rev && !REV_RE.test(rev)) { send(res, 400, { error: 'bad rev' }); return true; }
  if (what === 'state' && req.method === 'GET') { send(res, 200, state(slug, rev)); return true; }
  if (what === 'status' && req.method === 'GET') {
    const st = lib.readJson(path.join(dir, '.capture-status.json'), { state: 'idle' });
    if (st.state === 'running' && !running.has(slug)) { let alive = false; try { process.kill(st.pid, 0); alive = true; } catch (_) {} if (!alive) st.state = 'idle'; }
    send(res, 200, { capture: st, editor_busy: editorBusy(slug), rounds: listRounds(slug).slice(0, 3).map((r) => ({ id: r.id, n: r.n, status: r.status, final_text: r.final_text, job_id: r.job_id, error: r.error })), head: (lib.versions(dir, 1)[0] || {}).hash || null }); return true;
  }
  if (what.startsWith('shot/') && req.method === 'GET') {
    if (!SHOT_RE.test(shotId)) { send(res, 400, { error: 'bad id' }); return true; }
    let buf = null;
    if (rev) { try { buf = lib.git(dir, ['show', `${rev}:shots/${shotId}.png`], { encoding: null }); } catch (_) {} }
    else { try { buf = fs.readFileSync(path.join(dir, 'shots', shotId + '.png')); } catch (_) {} }
    if (!buf) { send(res, 404, { error: 'no shot' }); return true; }
    send(res, 200, buf, 'image/png', { 'Cache-Control': (rev || url.searchParams.get('h')) ? 'public, max-age=31536000, immutable' : 'no-cache' });
    return true;
  }
  if (what.startsWith('round/') && req.method === 'GET') {
    const f = path.join(roundsDir(slug), roundId, roundShot + '.png');
    if (!SHOT_RE.test(roundId) || !SHOT_RE.test(roundShot) || !fs.existsSync(f)) { send(res, 404, { error: 'not found' }); return true; }
    send(res, 200, fs.readFileSync(f), 'image/png', { 'Cache-Control': 'public, max-age=31536000, immutable' }); return true;
  }
  if (what === 'send' && req.method === 'POST') {
    readBody(req, 60 * 1024 * 1024).then((b) => sendRound(slug, JSON.parse(b.toString('utf8'))))
      .then((rd) => send(res, 200, { ok: true, round: { id: rd.id, n: rd.n, job_id: rd.job_id, status: rd.status } }))
      .catch((e) => send(res, e.code || 500, { error: String(e.message || e) }));
    return true;
  }
  if (what === 'changed' && req.method === 'POST') {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (ip !== '127.0.0.1' && ip !== '::1') { send(res, 403, { error: 'local only' }); return true; }
    readBody(req, 100000).then((b) => { let d = {}; try { d = JSON.parse(b.toString('utf8') || '{}'); } catch (_) {} scheduleAuto(slug, String(d.reason || 'After editor run').slice(0, 80)); send(res, 200, { ok: true }); })
      .catch(() => send(res, 400, { error: 'bad body' }));
    return true;
  }
  if (what === 'refresh' && req.method === 'POST') { send(res, 200, startCapture(slug, 'Manual refresh', { force: true })); return true; }
  if (what === 'markup' && req.method === 'POST') {
    readBody(req).then((b) => {
      const d = JSON.parse(b.toString('utf8'));
      if (!d || !Array.isArray(d.shapes)) throw new Error('bad markup');
      lib.ensureRepo(dir);
      fs.writeFileSync(path.join(dir, 'markup.json'), JSON.stringify({ shapes: d.shapes, bindings: d.bindings || [], assets: d.assets || [], saved_at: Date.now() / 1000 }));
      send(res, 200, { ok: true, count: d.shapes.length });
    }).catch((e) => send(res, 400, { error: String(e.message || e) }));
    return true;
  }
  send(res, 405, { error: 'method not allowed' }); return true;
}

module.exports = { handle, startCapture, state };
