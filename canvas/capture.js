#!/usr/bin/env node
// Deterministic screen capture for the Appdock design canvas.
// Usage: node capture.js <slug> [--reason "text"] [--only id,id]
// Reads <app work dir>/screens.json, renders every screen in headless Chromium (fresh incognito context per screen,
// side-effect endpoints blocked), saves real screenshots + element boxes into ~/.local/share/appdock-canvas/<slug>/
// and commits a canvas version (git) if anything changed. Prints one JSON line.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const os = require('os');
function loadPuppeteer() {
  const candidates = [
    'puppeteer-core',
    path.join(os.homedir(), '.npm-global/lib/node_modules/puppeteer-core'),
    '/usr/local/lib/node_modules/puppeteer-core',
    '/usr/lib/node_modules/puppeteer-core',
  ];
  for (const c of candidates) {
    try { return require(c); } catch (_) {}
  }
  return null;
}
const puppeteer = loadPuppeteer();
if (!puppeteer) {
  console.log(JSON.stringify({ ok: false, error: 'puppeteer-core is not installed' }));
  process.exit(0);
}
const lib = require('./lib');

const DEVICES = {
  iphone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
  ipad: { width: 820, height: 1180, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    ua: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
  desktop: { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false, ua: '' },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const globToRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');

async function runStep(page, st) {
  if (st.wait) await sleep(st.wait);
  if (st.waitFor) await page.waitForSelector(st.waitFor, { timeout: st.timeout || 15000, visible: true });
  if (st.waitForImage) await page.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0; }, { timeout: st.timeout || 20000 }, st.waitForImage);
  if (st.click) { await page.waitForSelector(st.click, { timeout: st.timeout || 10000, visible: true }); await page.click(st.click); }
  if (st.tap) { await page.waitForSelector(st.tap, { timeout: 10000, visible: true }); await page.tap(st.tap); }
  if (st.type) { await page.type(st.type[0], st.type[1]); }
  if (st.press) await page.keyboard.press(st.press);
  if (st.eval) await page.evaluate(st.eval);
  if (st.scrollTo) await page.evaluate((s) => { const e = document.querySelector(s); if (e) e.scrollIntoView({ block: 'start' }); }, st.scrollTo);
  if (st.scrollY != null) await page.evaluate((y) => window.scrollTo(0, y), st.scrollY);
  if (st.goto) await page.goto(new URL(st.goto, page.url()).href, { waitUntil: 'networkidle2', timeout: 25000 });
}

// Visible elements worth naming (so markup can say "the Download button" rather than "some pixels").
function collectElements() {
  const out = [];
  const sel = 'button,a,input,select,textarea,label,h1,h2,h3,h4,img,canvas,video,[role=button],[onclick],li,p,span,div';
  const seen = new Set();
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
    const tag = el.tagName.toLowerCase();
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
    const interactive = /^(button|a|input|select|textarea|label)$/.test(tag) || el.getAttribute('role') === 'button' || el.onclick;
    if ((tag === 'div' || tag === 'span' || tag === 'li' || tag === 'p') && !own && !interactive) continue;
    let id = tag + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : '');
    const text = (el.getAttribute('aria-label') || own || el.getAttribute('placeholder') || el.getAttribute('alt') || el.value || '').toString().slice(0, 80);
    const key = id + '|' + Math.round(r.x) + '|' + Math.round(r.y);
    if (seen.has(key)) continue; seen.add(key);
    out.push({ el: id, text, interactive: !!interactive, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
    if (out.length > 300) break;
  }
  return out;
}

(async () => {
  const args = process.argv.slice(2);
  const slug = args[0];
  const reason = args.includes('--reason') ? args[args.indexOf('--reason') + 1] : 'capture';
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
  const cancelOnJob = args.includes('--cancel-on-job');
  const app = lib.appInfo(slug);
  if (!app) { console.log(JSON.stringify({ ok: false, error: 'unknown app ' + slug })); process.exit(1); }
  const manifest = lib.readManifest(app);
  if (!manifest) { console.log(JSON.stringify({ ok: false, error: 'no screens.json for ' + slug })); process.exit(1); }
  const dir = lib.canvasDir(slug);
  lib.ensureRepo(dir);
  fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'elements'), { recursive: true });
  const lockF = path.join(dir, '.capture.lock');
  try { fs.writeFileSync(lockF, String(process.pid), { flag: 'wx' }); }
  catch (_) {
    const pid = parseInt(fs.readFileSync(lockF, 'utf8'), 10);
    let alive = false; try { process.kill(pid, 0); alive = true; } catch (_) {}
    if (alive) { console.log(JSON.stringify({ ok: false, error: 'capture already running', pid })); process.exit(0); }
    fs.writeFileSync(lockF, String(process.pid));
  }
  const cleanup = () => { try { fs.unlinkSync(lockF); } catch (_) {} };
  process.on('exit', cleanup);
  const status = (o) => { try { fs.writeFileSync(path.join(dir, '.capture-status.json'), JSON.stringify({ ...o, pid: process.pid, ts: Date.now() / 1000 })); } catch (_) {} };

  const dev = DEVICES[manifest.device] || DEVICES.iphone;
  const base = (manifest.base_url || app.captureUrl).replace(/\/$/, '');
  const blocks = (manifest.block || []).map(globToRe);
  const t0 = Date.now();
  const results = [];
  let cancelled = false;
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new',
    args: ['--no-sandbox', ...(manifest.webgl ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--disable-gpu']), '--disable-dev-shm-usage', '--renderer-process-limit=2', '--no-first-run', '--mute-audio', '--js-flags=--max-old-space-size=256'] });
  const hardStop = setTimeout(() => { console.log(JSON.stringify({ ok: false, error: 'capture timed out' })); process.exit(2); }, 10 * 60 * 1000);
  try {
    const screens = (manifest.screens || []).filter((s) => !only || only.includes(s.id));
    let i = 0;
    for (const sc of screens) {
      i++;
      if (cancelOnJob && lib.editorBusy(slug)) { cancelled = true; break; }
      status({ state: 'running', reason, done: i - 1, total: screens.length, current: sc.label || sc.id });
      const ctx = await browser.createBrowserContext();
      const page = await ctx.newPage();
      const errors = [];
      try {
        await page.setUserAgent(dev.ua || (await browser.userAgent()));
        await page.setViewport({ width: sc.width || dev.width, height: sc.height || dev.height, deviceScaleFactor: dev.deviceScaleFactor, isMobile: dev.isMobile, hasTouch: dev.hasTouch });
        if (app.captureCookies) await page.setCookie(...app.captureCookies.map((c) => ({ ...c, url: base })));
        // a service worker would fetch on the page's behalf, out of reach of the interception below (Library has one)
        await page.setBypassServiceWorker(true);
        await page.setRequestInterception(true);
        page.on('request', (rq) => {
          const u = new URL(rq.url());
          if (u.origin === new URL(base).origin && blocks.some((re) => re.test(u.pathname))) return rq.abort('blockedbyclient');
          // read-only exploration: never let the page POST/PUT/DELETE to the app unless the manifest allows it
          if (u.origin === new URL(base).origin && !/^(GET|HEAD|OPTIONS)$/.test(rq.method()) && !(manifest.allow_writes || []).some((g) => globToRe(g).test(u.pathname))) return rq.abort('blockedbyclient');
          // the Library's local token only ever goes to the app itself, never to other origins
          if (app.captureHeaders && sc.auth !== false && u.origin === new URL(base).origin) return rq.continue({ headers: { ...rq.headers(), ...app.captureHeaders } });
          rq.continue();
        });
        page.on('pageerror', (e) => errors.push('Uncaught: ' + String(e.message || e).slice(0, 200)));
        const ls = { ...(manifest.localStorage || {}), ...(sc.localStorage || {}) };
        await page.evaluateOnNewDocument((ls, hide) => {
          try { for (const [k, v] of Object.entries(ls)) localStorage.setItem(k, v); } catch (_) {}
          // read-only capture: beacons can slip past request interception
          try { if (navigator.sendBeacon) navigator.sendBeacon = () => true; } catch (_) {}
          // hide the editor overlay injected by Appdock / the apps' own FlipChat button
          document.addEventListener('DOMContentLoaded', () => {
            const st = document.createElement('style');
            st.textContent = '#flipchat-root,#flipchat-btn,#flipchat-fab,.fc-fab,[id^="flipchat-"]:not(#flipchat-front){display:none!important}' + (hide || '');
            document.head.appendChild(st);
          });
        }, ls, manifest.hide_css || '');
        await page.goto(base + (sc.path || '/'), { waitUntil: 'networkidle2', timeout: 25000 });
        for (const st of sc.steps || []) await runStep(page, st);
        await sleep(sc.settle != null ? sc.settle : 300);
        const file = path.join(dir, 'shots', sc.id + '.png');
        const buf = await page.screenshot({ fullPage: !!sc.fullPage });
        const old = fs.existsSync(file) ? fs.readFileSync(file) : null;
        if (!old || !old.equals(buf)) fs.writeFileSync(file, buf);
        const els = await page.evaluate(collectElements);
        fs.writeFileSync(path.join(dir, 'elements', sc.id + '.json'), JSON.stringify(els));
        const vp = page.viewport();
        results.push({ id: sc.id, ok: true, w: vp.width, h: sc.fullPage ? Math.round(buf.readUInt32BE(20) / vp.deviceScaleFactor) : vp.height,
          hash: crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12), errors, url: page.url().replace(base, '') });
      } catch (e) {
        results.push({ id: sc.id, ok: false, error: String(e.message || e).slice(0, 300), errors });
      }
      await ctx.close();
    }
  } finally {
    clearTimeout(hardStop);
    await browser.close().catch(() => {});
  }
  if (cancelled) {   // an editor job started: drop this capture; that job's finish triggers a fresh one
    try { lib.git(dir, ['checkout', '--', 'shots', 'elements']); } catch (_) {}   // put back the last committed shots
    status({ state: 'idle', last: { ok: false, cancelled: true } }); cleanup();
    console.log(JSON.stringify({ ok: false, cancelled: true, app: slug })); process.exit(0);
  }
  // Keep old shots of screens that failed this time; drop shots of screens removed from the manifest (full runs only).
  if (!only) {
    const ids = new Set((manifest.screens || []).map((s) => s.id));
    for (const f of fs.readdirSync(path.join(dir, 'shots'))) if (!ids.has(f.replace(/\.png$/, ''))) fs.unlinkSync(path.join(dir, 'shots', f));
    for (const f of fs.readdirSync(path.join(dir, 'elements'))) if (!ids.has(f.replace(/\.json$/, ''))) fs.unlinkSync(path.join(dir, 'elements', f));
  }
  const prev = lib.readJson(path.join(dir, 'capture.json'), { screens: [] });
  const byId = new Map(prev.screens.map((s) => [s.id, s]));
  for (const r of results) if (r.ok || !byId.has(r.id)) byId.set(r.id, r); else byId.get(r.id).last_error = r.error;
  const appCommit = lib.appCommit(app);
  const cap = { app: slug, device: manifest.device || 'iphone', captured_at: Date.now() / 1000, app_commit: appCommit, reason,
    screens: (manifest.screens || []).map((s) => byId.get(s.id)).filter(Boolean) };
  // Nothing looks different (same screens, same pixels, same map): keep the current version instead of adding an empty one.
  const sig = (c) => JSON.stringify((c.screens || []).map((x) => [x.id, x.hash, x.w, x.h]));
  const prevManifest = lib.readJson(path.join(dir, 'manifest.json'), null);
  if (prev.screens.length && sig(prev) === sig(cap) && JSON.stringify(prevManifest) === JSON.stringify(manifest)) {
    const out = { ok: results.every((r) => r.ok), app: slug, secs: (Date.now() - t0) / 1000, unchanged: true, commit: lib.versions(dir, 1)[0] && lib.versions(dir, 1)[0].hash, failed: results.filter((r) => !r.ok) };
    status({ state: 'idle', last: out }); cleanup(); console.log(JSON.stringify(out)); return;
  }
  fs.writeFileSync(path.join(dir, 'capture.json'), JSON.stringify(cap, null, 2));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const commit = lib.commitVersion(dir, `${reason} (app ${appCommit ? appCommit.slice(0, 8) : 'n/a'})`, { kind: 'capture', app_commit: appCommit, reason });
  const out = { ok: results.every((r) => r.ok), app: slug, secs: (Date.now() - t0) / 1000, commit, failed: results.filter((r) => !r.ok) };
  status({ state: 'idle', last: out });
  cleanup();
  console.log(JSON.stringify(out));
})().catch((e) => { console.log(JSON.stringify({ ok: false, error: String(e.stack || e).slice(0, 500) })); process.exit(1); });
