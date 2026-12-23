#!/usr/bin/env node
// Background check for the FlipChat editor: load an app in headless Chromium at iPhone and iPad sizes,
// collect uncaught page errors, console errors and failed requests, and save screenshots.
// Usage: node check_app.js <url> <outdir>   -> prints one JSON line {ok, sizes:[{name, errors[], screenshot}], error}
const fs = require('fs');
const path = require('path');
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
const [url, outDir] = process.argv.slice(2);
const SIZES = [
  { name: 'iphone', width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  { name: 'ipad', width: 820, height: 1180, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
];
const UA_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const out = { ok: true, sizes: [] };
  let browser;
  const hardStop = setTimeout(() => { console.log(JSON.stringify({ ok: false, error: 'check timed out', sizes: out.sizes })); process.exit(0); }, 75000);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    browser = await puppeteer.launch({
      executablePath: '/usr/bin/chromium', headless: 'new',
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--renderer-process-limit=1', '--no-first-run', '--mute-audio'],
    });
    for (const sz of SIZES) {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push('Uncaught: ' + String(e && e.message || e).slice(0, 300)));
      page.on('console', (m) => { if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) errors.push('console.error: ' + m.text().slice(0, 300)); });
      page.on('requestfailed', (r) => {
        const u = r.url(); const f = (r.failure() && r.failure().errorText) || '';
        if (!/ERR_ABORTED/.test(f) && !u.startsWith('data:')) errors.push('Request failed: ' + u.replace(/^https?:\/\/[^/]+/, '').slice(0, 160) + ' (' + f + ')');
      });
      page.on('response', (r) => { if (r.status() >= 400 && r.status() !== 401 && r.status() !== 403 && !/(favicon|apple-touch-icon)[^/]*$/.test(r.url()) && !/\/(__flipchat\/api|api\/flipchat)\/asset\b/.test(r.url())) errors.push('HTTP ' + r.status() + ': ' + r.url().replace(/^https?:\/\/[^/]+/, '').slice(0, 160)); });
      page.on('dialog', (d) => d.dismiss().catch(() => {}));
      await page.setUserAgent(UA_IOS);
      await page.setViewport(sz);
      let status = 0;
      try {
        const resp = await page.goto(url, { waitUntil: 'networkidle2', timeout: 25000 });
        status = resp ? resp.status() : 0;
      } catch (e) { errors.push('Page did not finish loading: ' + String(e.message || e).slice(0, 200)); }
      await sleep(1500);
      const shot = path.join(outDir, sz.name + '.png');
      try { await page.screenshot({ path: shot }); } catch (_) {}
      let blank = false;
      try { blank = await page.evaluate(() => !document.body || (document.body.innerText || '').trim().length === 0 && document.body.querySelectorAll('canvas,img,svg,video').length === 0); } catch (_) {}
      if (blank) errors.push('Page looks blank (no text or images rendered)');
      out.sizes.push({ name: sz.name, status, errors: [...new Set(errors)].slice(0, 20), screenshot: shot });
      await page.close();
    }
  } catch (e) { out.ok = false; out.error = String(e && e.message || e).slice(0, 300); }
  try { if (browser) await browser.close(); } catch (_) {}
  clearTimeout(hardStop);
  console.log(JSON.stringify(out));
})();
