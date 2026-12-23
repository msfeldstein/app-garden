// Appdock transcript viewer backend: lists and parses every app's editor (FlipChat) agent runs.
// Each run = <state>/jobs/<run>.log (raw Claude Code stream-json, or Antigravity NDJSON for the oldest
// Library runs) + <run>.err (stderr) + <run>.meta.json (prompt, steers, timing, outcome; written by
// flipchat.py, or by notes/transcripts-work/import_history.py for runs made before 2026-12-08).
// Read-only: nothing here writes to the state dirs.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = process.env.HOME || os.homedir();
const SHARE = path.join(HOME, '.local', 'share');
const TRASH = path.join(HOME, 'apps', '.trash');
const PAGE = path.join(__dirname, 'public', 'transcripts.html');
const MAX_TEXT = 200000;          // per tool output / text block sent to the browser
const ID_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const RUN_RE = /^[A-Za-z0-9_-]{1,64}$/;

const SELF = { slug: 'app-garden', name: 'App Garden', port: 80 }; // the home page's own editor
function loadExistingApps() {
  try { return JSON.parse(fs.readFileSync(path.join(HOME, '.config', 'appdock', 'existing-apps.json'), 'utf8')) || {}; } catch (_) { return {}; }
}
function stateDirFor(app) {
  if (app.slug === SELF.slug) return path.join(SHARE, 'appdock-flipchat', SELF.slug);
  if (app.state_dir) return app.state_dir;
  const ex = loadExistingApps()[app.slug];
  if (ex && ex.stateDir) return ex.stateDir;
  if (app.kind === 'managed') return path.join(SHARE, 'appdock-flipchat', app.slug);
  return null;
}

// All transcript sources: registry apps (with an editor) + deleted apps whose editor state is in the trash.
function sources(registry) {
  const out = [];
  if (!registry.apps.some((a) => a.slug === SELF.slug)) out.push({ id: SELF.slug, name: SELF.name, port: SELF.port, dir: stateDirFor(SELF), deleted: false });
  for (const a of registry.apps) {
    const dir = stateDirFor(a);
    if (dir) out.push({ id: a.slug, name: a.name, port: a.port, dir, deleted: false });
  }
  let trash = [];
  try { trash = fs.readdirSync(TRASH); } catch (_) {}
  for (const d of trash.sort()) {
    const dir = path.join(TRASH, d, '.appdock-flipchat-state');
    if (!fs.existsSync(path.join(dir, 'jobs'))) continue;
    const m = d.match(/^(.*)-(\d{8})-(\d{6})$/);
    const id = 'deleted-' + d.toLowerCase();
    if (!ID_RE.test(id)) continue;
    out.push({ id, name: m ? m[1] : d, dir, deleted: true, deleted_at: m ? `${m[2].slice(0, 4)}-${m[2].slice(4, 6)}-${m[2].slice(6, 8)}` : '' });
  }
  return out;
}

function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return dflt; } }
function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; } }
function clip(s, n = MAX_TEXT) {
  s = typeof s === 'string' ? s : JSON.stringify(s, null, 2);
  if (s == null) return '';
  return s.length > n ? s.slice(0, n) + `\n… [${s.length - n} more characters cut by the viewer; see Raw]` : s;
}

function currentJob(src) {
  const st = readJson(path.join(src.dir, 'state.json'), {});
  const cj = st && st.current_job;
  return cj && !cj.finalized ? cj : null;
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const s = line.trim(); if (!s) continue;
    try { out.push(JSON.parse(s)); } catch (_) { out.push({ __raw: s }); }
  }
  return out;
}

// ---------------------------------------------------------------- summary (list view), cached by mtime/size
const sumCache = new Map();
function runSummary(src, runId, cj) {
  const log = path.join(src.dir, 'jobs', runId + '.log');
  const metaP = path.join(src.dir, 'jobs', runId + '.meta.json');
  let st, mst;
  try { st = fs.statSync(log); } catch (_) { return null; }
  try { mst = fs.statSync(metaP); } catch (_) {}
  const key = `${log}|${st.mtimeMs}|${st.size}|${mst ? mst.mtimeMs : 0}`;
  const running = !!(cj && (cj.run_id || cj.id) === runId);
  const hit = sumCache.get(log);
  let s;
  if (hit && hit.key === key) s = { ...hit.s };
  else {
    const meta = readJson(metaP, {});
    const evs = parseLines(readText(log));
    let result = null, init = null, tools = 0, agent = 'claude', model = meta.model || '', errText = '';
    for (const o of evs) {
      if (o.event) agent = 'antigravity';
      if (o.type === 'system' && o.subtype === 'init') { init = o; model = o.model || model; }
      if (o.type === 'assistant') for (const b of (o.message && o.message.content) || []) if (b.type === 'tool_use') tools++;
      if (o.type === 'result') result = o;
      if (o.event === 'init') init = o;
      if (o.event === 'step_update') { /* counted below */ }
      if (o.event === 'result') result = o.result || o;
    }
    if (agent === 'antigravity') {
      const steps = new Map();
      for (const o of evs) if (o.event === 'step_update') { const u = o.step_update || {}; steps.set(u.step_index, u.step_type); }
      tools = [...steps.values()].filter((t) => !/user_input|agent_response|planner|thinking|system|metadata/i.test(String(t))).length;
      model = model || 'antigravity';
    }
    const started = meta.started_at || meta.launched_at || parseInt(runId, 10) || st.mtimeMs / 1000;
    // Claude's total_cost_usd is cumulative for a resumed session; the per-run cost is in
    // model_usage_since_last_result (newer CLI) or is the delta from the previous run (filled in listRuns).
    let status, durationS = null, cost = null, sessionCost = null, turns = null;
    const sessionId = (init && (init.session_id || init.conversation_id)) || meta.session_id || null;
    if (result && agent === 'claude') {
      status = result.subtype === 'success' && !result.is_error ? 'success' : 'error';
      if (status === 'error') errText = String(result.result || result.subtype || '').slice(0, 300);
      durationS = result.duration_ms != null ? result.duration_ms / 1000 : null;
      sessionCost = result.total_cost_usd != null ? result.total_cost_usd : null;
      const since = result.model_usage_since_last_result;
      if (since && typeof since === 'object') cost = Object.values(since).reduce((t, u) => t + (u.costUSD || 0), 0);
      if (!meta.resumed_session && meta.launched_at && cost == null) cost = sessionCost;
      turns = result.num_turns != null ? result.num_turns : null;
    } else if (result) {
      status = /SUCCESS|OK|COMPLETED/i.test(String(result.status)) ? 'success' : 'error';
      turns = result.num_turns != null ? result.num_turns : null;   // duration_seconds is cumulative: use wall time
    } else status = meta.status && meta.status !== 'running' ? meta.status : 'incomplete';
    if (meta.stopped) status = 'stopped';
    if (meta.retried_as) status = 'retried';
    if (durationS == null) durationS = Math.max(0, (meta.finished_at || st.mtimeMs / 1000) - started);
    const prompt = meta.prompt || '';
    s = {
      run_id: runId, job_id: meta.job_id || runId.replace(/-r\d+$/, ''), started_at: started, session_id: sessionId, session_cost_usd: sessionCost,
      finished_at: meta.finished_at || st.mtimeMs / 1000, duration_s: durationS, cost_usd: cost, turns,
      status, error: errText, prompt_line: prompt.split('\n').find((l) => l.trim()) || '', prompt_known: !!prompt,
      tool_count: tools, agent, model, steers: (meta.steers || []).length, retry_of: meta.retry_of || null,
      changed_files: (meta.changed_files || []).length, imported: !!meta.imported, bytes: st.size,
      test: !!meta.test, fresh_reason: meta.fresh_reason || null, checks_fix: !!meta.checks_fix,
      resumed: !!meta.resumed_session, commit: String(meta.commit || meta.after_commit || '').slice(0, 12) || null,
      checks: meta.checks ? meta.checks.status : null,
    };
    sumCache.set(log, { key, s: { ...s } });
  }
  if (running) { s.status = 'running'; s.duration_s = Math.max(0, Date.now() / 1000 - s.started_at); }
  return s;
}

function listRuns(src) {
  let files = [];
  try { files = fs.readdirSync(path.join(src.dir, 'jobs')); } catch (_) { return []; }
  const cj = src.deleted ? null : currentJob(src);
  const runs = [];
  for (const f of files) {
    if (!f.endsWith('.log')) continue;
    const r = runSummary(src, f.slice(0, -4), cj);
    if (r) runs.push(r);
  }
  runs.sort((a, b) => a.started_at - b.started_at || (a.run_id > b.run_id ? 1 : -1));
  const lastTotal = new Map();
  for (const r of runs) {
    if (r.session_cost_usd == null || !r.session_id) continue;
    if (r.cost_usd == null) {
      const prev = lastTotal.get(r.session_id);
      r.cost_usd = prev != null && r.session_cost_usd >= prev ? r.session_cost_usd - prev : r.session_cost_usd;
      r.cost_estimated = prev == null;
    }
    lastTotal.set(r.session_id, r.session_cost_usd);
  }
  return runs.reverse();
}

// ---------------------------------------------------------------- detail parsing
function toolResultText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : JSON.stringify(b))).join('\n');
  return c == null ? '' : JSON.stringify(c, null, 2);
}

function parseClaude(evs) {
  const items = [], tools = new Map();
  for (const o of evs) {
    if (o.__raw) { items.push({ kind: 'raw', text: clip(o.__raw) }); continue; }
    const sub = o.parent_tool_use_id || null;
    if (o.type === 'system') {
      if (o.subtype === 'init') {
        items.push({ kind: 'init', model: o.model, cwd: o.cwd, session_id: o.session_id, permission_mode: o.permissionMode,
          version: o.claude_code_version, tools: o.tools || [], mcp: (o.mcp_servers || []).map((m) => m.name + ':' + m.status) });
      } else {
        const text = o.text || o.message || o.status || o.subtype || '';
        items.push({ kind: 'note', subtype: o.subtype || '', text: clip(typeof text === 'string' ? text : JSON.stringify(text), 2000), sub,
          detail: o.subtype === 'notification' ? null : clip(JSON.stringify(o, null, 2), 4000) });
      }
      continue;
    }
    if (o.type === 'assistant') {
      for (const b of (o.message && o.message.content) || []) {
        if (b.type === 'text') items.push({ kind: 'assistant', text: clip(b.text), sub });
        else if (b.type === 'thinking') items.push({ kind: 'thinking', text: clip(b.thinking || ''), sub });
        else if (b.type === 'redacted_thinking') items.push({ kind: 'thinking', text: '', sub });
        else if (b.type === 'tool_use') {
          const t = { kind: 'tool', id: b.id, name: b.name, input: b.input, output: null, is_error: false, sub };
          tools.set(b.id, t); items.push(t);
        } else items.push({ kind: 'raw', text: clip(JSON.stringify(b, null, 2)) });
      }
      continue;
    }
    if (o.type === 'user') {
      const c = o.message && o.message.content;
      if (typeof c === 'string') { items.push({ kind: 'user', label: 'Message', text: clip(c), sub }); continue; }
      for (const b of c || []) {
        if (b.type === 'tool_result') {
          const t = tools.get(b.tool_use_id);
          const text = clip(toolResultText(b.content));
          if (t) { t.output = text; t.is_error = !!b.is_error; }
          else items.push({ kind: 'note', text: 'Tool result (no matching call): ' + text.slice(0, 2000), sub });
        } else if (b.type === 'text') items.push({ kind: 'user', label: 'Message', text: clip(b.text), sub });
      }
      continue;
    }
    if (o.type === 'result') {
      items.push({ kind: 'result', subtype: o.subtype, is_error: !!o.is_error, duration_ms: o.duration_ms, duration_api_ms: o.duration_api_ms,
        num_turns: o.num_turns, cost_usd: o.total_cost_usd, usage: o.usage, text: clip(o.result || ''), stop_reason: o.stop_reason,
        permission_denials: o.permission_denials || [] });
      continue;
    }
    if (o.type === 'rate_limit_event') {
      const i = o.rate_limit_info || {};
      if (i.status && i.status !== 'allowed') items.push({ kind: 'note', subtype: 'rate_limit', text: `Rate limit: ${i.status} (${i.rateLimitType || ''})` });
      continue;
    }
    if (o.type === 'stream_event') continue;
    items.push({ kind: 'note', subtype: o.type || '?', text: clip(JSON.stringify(o), 2000) });
  }
  return items;
}

function parseAgy(evs) {
  const items = [], steps = new Map();
  for (const o of evs) {
    if (o.__raw) { items.push({ kind: 'raw', text: clip(o.__raw) }); continue; }
    if (o.event === 'init') { const i = o.init || {}; items.push({ kind: 'init', model: 'Antigravity', cwd: i.cwd, session_id: o.conversation_id, tools: i.tools || [] }); continue; }
    if (o.event === 'step_update') {
      const u = o.step_update || {};
      const k = u.step_index;
      let it = steps.get(k);
      if (!it) {
        const t = String(u.step_type || 'step');
        if (/user_input/i.test(t)) { steps.set(k, { skip: true }); continue; }
        it = /agent_response|assistant|response|text|message/i.test(t) ? { kind: 'assistant', text: '' }
          : /thinking|thought|reasoning|planner/i.test(t) ? { kind: 'thinking', text: '' }
          : { kind: 'tool', id: 'agy-' + k, name: t, input: {}, output: null, is_error: false };
        steps.set(k, it); items.push(it);
      }
      if (it.skip) continue;
      if (it.kind === 'tool') {
        const { conversation_id, step_index, step_type, state, ...rest } = u;
        it.state = state;
        it.is_error = /ERROR|FAIL/i.test(String(state || ''));
        const ti = rest.tool_info || {};
        if (Object.keys(rest).length) { it.name = rest.tool_name || ti.name || it.name; it.input = ti.parameters || rest; }
        it.output = ti.output != null ? clip(typeof ti.output === 'string' ? ti.output : JSON.stringify(ti.output, null, 2))
          : ti.error != null ? clip(String(ti.error)) : state ? `State: ${state}` : null;
      } else if (typeof u.text_delta === 'string') it.text += u.text_delta;
      else if (typeof u.text === 'string') it.text = u.text;
      continue;
    }
    if (o.event === 'result') {
      const r = o.result || {};
      items.push({ kind: 'result', subtype: r.status, is_error: !/SUCCESS|OK|COMPLETED/i.test(String(r.status)),
        duration_ms: r.duration_seconds != null ? r.duration_seconds * 1000 : null, num_turns: r.num_turns, text: clip(r.response || r.error || '') });
      continue;
    }
    if (o.event === 'error') { items.push({ kind: 'note', subtype: 'error', text: clip(JSON.stringify(o.error || o.message || o), 4000) }); continue; }
    items.push({ kind: 'note', subtype: o.event || '?', text: clip(JSON.stringify(o), 2000) });
  }
  // Antigravity streams no tool inputs for most steps; drop empty response/thinking shells.
  return items.filter((it) => !((it.kind === 'assistant') && !it.text));
}

// A "conversation" = one Claude session; resumed runs chain into it.
function conversations(runs) {
  const by = new Map();
  for (const r of runs) {
    if (!r.session_id) continue;
    let c = by.get(r.session_id);
    if (!c) { c = { session_id: r.session_id, count: 0, first: r.started_at, last: r.started_at, cost_usd: 0, prompt_line: '', test: false, status: r.status }; by.set(r.session_id, c); }
    c.count++; c.cost_usd += r.cost_usd || 0; c.test = c.test || r.test;
    if (r.started_at <= c.first) { c.first = r.started_at; c.prompt_line = r.prompt_line; }
    if (r.started_at >= c.last) { c.last = r.started_at; c.status = r.status; }
  }
  return [...by.values()].sort((a, b) => b.last - a.last);
}

function sessionDetail(src, sid) {
  const runs = listRuns(src).filter((r) => r.session_id === sid).reverse();   // oldest first
  if (!runs.length) return null;
  const parts = runs.map((r) => {
    const d = runDetail(src, r.run_id) || { meta: {}, items: [], stderr: '' };
    const m = d.meta || {};
    return { summary: r, meta: { prompt: m.prompt || '', full_prompt: m.full_prompt || '', steers: m.steers || [], started_at: m.started_at,
      fresh_reason: m.fresh_reason || null, resumed_session: m.resumed_session || null, test: !!m.test, checks: m.checks || null,
      changed_files: m.changed_files || [], retry_of: m.retry_of || null, checks_fix: !!m.checks_fix }, items: d.items, stderr: d.stderr };
  });
  return { app: { id: src.id, name: src.name, deleted: src.deleted }, session_id: sid, runs: parts,
    cost_usd: runs.reduce((t, r) => t + (r.cost_usd || 0), 0) };
}

function runDetail(src, runId) {
  const base = path.join(src.dir, 'jobs', runId);
  if (!fs.existsSync(base + '.log')) return null;
  const meta = readJson(base + '.meta.json', {});
  const evs = parseLines(readText(base + '.log'));
  const agy = evs.some((o) => o.event);
  const items = agy ? parseAgy(evs) : parseClaude(evs);
  const stderr = readText(base + '.err').trim();
  const summary = listRuns(src).find((r) => r.run_id === runId) || runSummary(src, runId, null);
  const m = { ...meta }; // full_prompt/argv are useful for harness work; keep them
  const conv = summary && summary.session_id ? conversations(listRuns(src)).find((c) => c.session_id === summary.session_id) : null;
  return { app: { id: src.id, name: src.name, deleted: src.deleted }, summary, meta: m, items, stderr: clip(stderr, 20000),
    conversation: conv ? { session_id: conv.session_id, count: conv.count, cost_usd: conv.cost_usd } : null };
}

// ---------------------------------------------------------------- HTTP
function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

// Returns true if the request was handled. Caller has already checked the IP allowlist.
function handle(req, res, url, registry) {
  const p = url.pathname;
  if (req.method !== 'GET') return false;
  if (p === '/transcripts' || p === '/transcripts/' || /^\/transcripts\/[a-z0-9-]+(\/[A-Za-z0-9_-]+)?\/?$/.test(p) || /^\/transcripts\/[a-z0-9-]+\/session\/[A-Za-z0-9_-]+\/?$/.test(p)) {
    fs.readFile(PAGE, (err, data) => {
      if (err) { res.writeHead(500); return res.end('missing transcripts.html'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(data);
    });
    return true;
  }
  if (!p.startsWith('/api/transcripts')) return false;
  const srcs = sources(registry);
  if (p === '/api/transcripts') {
    const apps = srcs.map((s) => {
      const runs = listRuns(s);
      return { id: s.id, name: s.name, port: s.port || null, deleted: s.deleted, deleted_at: s.deleted_at || '',
        count: runs.length, last: runs[0] ? runs[0].started_at : null, running: runs.some((r) => r.status === 'running'),
        cost_usd: runs.reduce((t, r) => t + (r.cost_usd || 0), 0) };
    });
    const recent = [];
    for (const s of srcs) for (const r of listRuns(s)) recent.push({ ...r, app_id: s.id, app_name: s.name, deleted: s.deleted });
    recent.sort((a, b) => b.started_at - a.started_at);
    sendJson(res, 200, { apps, recent: recent.slice(0, 30) });
    return true;
  }
  const sm = p.match(/^\/api\/transcripts\/([a-z0-9-]+)\/session\/([A-Za-z0-9_-]{1,80})$/);
  if (sm) {
    const src = ID_RE.test(sm[1]) ? srcs.find((s) => s.id === sm[1]) : null;
    const d = src ? sessionDetail(src, sm[2]) : null;
    if (!d) { sendJson(res, 404, { error: 'No such conversation' }); return true; }
    sendJson(res, 200, d); return true;
  }
  const m = p.match(/^\/api\/transcripts\/([a-z0-9-]+)(?:\/([A-Za-z0-9_-]+)(\/raw)?)?$/);
  if (!m) { sendJson(res, 404, { error: 'not found' }); return true; }
  const [, id, runId, raw] = m;
  const src = ID_RE.test(id) ? srcs.find((s) => s.id === id) : null;
  if (!src) { sendJson(res, 404, { error: 'No such app' }); return true; }
  if (!runId) { sendJson(res, 200, { app: { id: src.id, name: src.name, port: src.port || null, deleted: src.deleted }, runs: listRuns(src), conversations: conversations(listRuns(src)) }); return true; }
  if (!RUN_RE.test(runId)) { sendJson(res, 400, { error: 'bad run id' }); return true; }
  if (raw) {
    const f = path.join(src.dir, 'jobs', runId + '.log');
    if (!fs.existsSync(f)) { sendJson(res, 404, { error: 'No such run' }); return true; }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Disposition': `inline; filename="${src.id}-${runId}.jsonl"` });
    fs.createReadStream(f).pipe(res);
    return true;
  }
  const d = runDetail(src, runId);
  if (!d) { sendJson(res, 404, { error: 'No such run' }); return true; }
  sendJson(res, 200, d);
  return true;
}

module.exports = { handle, sources, listRuns, runDetail, conversations, sessionDetail };
