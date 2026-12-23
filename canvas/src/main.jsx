import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { Tldraw, toRichText, renderPlaintextFromRichText, AssetRecordType, createShapeId, createBindingId, useEditor, useValue } from 'tldraw';
import { getAssetUrls } from '@tldraw/assets/selfHosted';
import 'tldraw/tldraw.css';
import './canvas.css';

const SLUG = decodeURIComponent(location.pathname.replace(/^\/canvas\/?/, '').split('/')[0] || '');
const API = '/api/canvas/' + encodeURIComponent(SLUG);
const assetUrls = getAssetUrls({ baseUrl: '/canvas/static/tldraw-assets' });
const CFG = window.CANVAS_CONFIG || {};
const QS = new URLSearchParams(location.search);
const REV = QS.get('rev') || '';
const TEST = QS.get('test') === '1';

async function getJson(u, opts) {
  const r = await fetch(u, { cache: 'no-store', ...opts });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
  return d;
}

// ---------------------------------------------------------------- layout: one row per group, flow order inside
const GAP_X = 220, GAP_Y = 300, PAD = 70, LABEL_H = 56;
function layout(manifest, capture) {
  const screens = (manifest.screens || []).filter((s) => capture.byId[s.id]);
  const flows = manifest.flows || [];
  const order = new Map();
  const first = screens[0] && screens[0].id;
  // BFS depth from the first screen (and any unreached screens after)
  const depth = new Map();
  const q = [];
  for (const s of screens) if (!depth.has(s.id)) {
    depth.set(s.id, s.id === first ? 0 : (depth.size ? Math.max(...depth.values()) + 1 : 0)); q.push(s.id);
    while (q.length) { const id = q.shift(); for (const f of flows) if (f.from === id && !depth.has(f.to)) { depth.set(f.to, depth.get(id) + 1); q.push(f.to); } }
  }
  screens.forEach((s, i) => order.set(s.id, i));
  const groups = (manifest.groups && manifest.groups.length ? manifest.groups : [{ id: '_', label: manifest.app || '' }]);
  const pos = {}; const frames = [];
  let y = 0;
  for (const g of groups) {
    const gs = screens.filter((s) => (s.group || groups[0].id) === g.id || (!groups.some((x) => x.id === s.group) && g === groups[0]))
      .sort((a, b) => order.get(a.id) - order.get(b.id));   // manifest order = intended reading order
    if (!gs.length) continue;
    let x = PAD, rowH = 0;
    for (const s of gs) {
      const c = capture.byId[s.id];
      pos[s.id] = { x, y: y + PAD + LABEL_H, w: c.w, h: c.h };
      x += c.w + GAP_X; rowH = Math.max(rowH, c.h);
    }
    frames.push({ id: g.id, label: g.label || g.id, x: 0, y, w: x - GAP_X + PAD, h: rowH + PAD * 2 + LABEL_H });
    y += rowH + PAD * 2 + LABEL_H + GAP_Y;
  }
  return { pos, frames };
}

const baseId = (kind, id) => createShapeId('base-' + kind + '-' + id);

function buildBase(editor, st) {
  const { manifest, capture, version } = st;
  capture.byId = Object.fromEntries((capture.screens || []).filter((s) => s.w).map((s) => [s.id, s]));
  const { pos, frames } = layout(manifest, capture);
  const shapes = [], assets = [], bindings = [];
  for (const f of frames) shapes.push({ id: baseId('frame', f.id), type: 'frame', x: f.x, y: f.y, isLocked: true, meta: { base: true, group: f.id },
    props: { w: f.w, h: f.h, name: f.label } });
  for (const s of manifest.screens || []) {
    const p = pos[s.id]; if (!p) continue;
    const c = capture.byId[s.id];
    const aid = AssetRecordType.createId('scr-' + s.id + '-' + (c.hash || 'x'));
    assets.push({ id: aid, typeName: 'asset', type: 'image', meta: {}, props: { name: s.id + '.png', src: `${API}/shot/${encodeURIComponent(s.id)}.png?h=${c.hash || ''}${st.rev ? '&rev=' + st.rev : ''}`, w: c.w, h: c.h, mimeType: 'image/png', isAnimated: false } });
    shapes.push({ id: baseId('label', s.id), type: 'text', x: p.x, y: p.y - 52, isLocked: true, meta: { base: true, screen: s.id },
      props: { richText: toRichText((s.label || s.id) + (c.last_error ? '  ⚠ not updated' : '')), size: 'l', font: 'sans', color: c.last_error ? 'red' : 'black', autoSize: true, scale: 1 } });
    shapes.push({ id: baseId('screen', s.id), type: 'image', x: p.x, y: p.y, isLocked: true, meta: { base: true, screen: s.id, hash: c.hash },
      props: { assetId: aid, w: p.w, h: p.h } });
  }
  // Cross-row arrows leave from the bottom/top edge, spread along it in target order, so fans stay readable.
  const flowsIn = (manifest.flows || []).filter((f) => pos[f.from] && pos[f.to]);
  const cross = (f) => Math.abs(pos[f.from].y - pos[f.to].y) > 1;
  const spread = (list, key, self) => { const l = list.slice().sort((p, q) => pos[key(p)].x - pos[key(q)].x); const k = l.indexOf(self); return l.length < 2 ? 0.5 : 0.2 + 0.6 * k / (l.length - 1); };
  (manifest.flows || []).forEach((f, i) => {
    const a = pos[f.from], b = pos[f.to]; if (!a || !b) return;
    const down = b.y > a.y;
    const skipping = (g) => !cross(g) && Math.abs(pos[g.from].x - pos[g.to].x) > pos[g.from].w + GAP_X + 10;
    // same-row jumps run under the row (left-to-right) or over it (right-to-left), leaving from the edge
    const skipRow = skipping(f) ? (b.x > a.x ? 1 : 0) : null;
    const skipSpread = (key, self) => { const l = flowsIn.filter((g) => skipping(g) && (pos[g.to].x > pos[g.from].x) === (b.x > a.x) && key(g) === key(self)); const k = l.sort((p, q) => Math.abs(pos[p.to].x - pos[p.from].x) - Math.abs(pos[q.to].x - pos[q.from].x)).indexOf(self); return l.length < 2 ? 0.5 : 0.25 + 0.5 * k / (l.length - 1); };
    const sAnchor = skipRow !== null ? { x: skipSpread((g) => g.from, f), y: skipRow } : cross(f) ? { x: spread(flowsIn.filter((g) => g.from === f.from && cross(g) && (pos[g.to].y > a.y) === down), (g) => g.to, f), y: down ? 1 : 0 } : { x: 0.5, y: 0.5 };
    const eAnchor = skipRow !== null ? { x: 0.5, y: skipRow } : cross(f) ? { x: spread(flowsIn.filter((g) => g.to === f.to && cross(g) && (pos[g.from].y < b.y) === down), (g) => g.from, f), y: down ? 0 : 1 } : { x: 0.5, y: 0.5 };
    const id = baseId('flow', i + '-' + f.from + '-' + f.to);
    const sx = a.x + a.w / 2, sy = a.y + a.h / 2, ex = b.x + b.w / 2, ey = b.y + b.h / 2;
    const reverse = (manifest.flows || []).some((g) => g.from === f.to && g.to === f.from);
    const skips = Math.abs(sy - ey) < 1 && Math.abs(sx - ex) > a.w + GAP_X + 10;   // same row, jumps over a screen
    // skipping arrows arc over the row (left-to-right) or under it (right-to-left), longer jumps arc higher
    const hops = Math.round(Math.abs(sx - ex) / (a.w + GAP_X));
    const bend = f.from === f.to ? 120 : skips ? (50 + 40 * hops) : reverse ? 70 : 0;
    // fan-out (one screen -> many): put each label nearer its target so labels don't pile up at the hub
    const sib = (manifest.flows || []).filter((g) => g.from === f.from && pos[g.to]);
    const labelPosition = sib.length > 2 && Math.abs(sy - ey) > 1 ? 0.72 : 0.5;
    shapes.push({ id, type: 'arrow', x: sx, y: sy, isLocked: true, meta: { base: true, flow: i },
      props: { start: { x: 0, y: 0 }, end: { x: ex - sx, y: ey - sy }, richText: toRichText(f.label || ''), color: 'blue', size: 'l', font: 'sans', labelPosition, bend, arrowheadEnd: 'arrow' } });
    for (const [term, to] of [['start', f.from], ['end', f.to]]) bindings.push({ id: createBindingId(), type: 'arrow', fromId: id, toId: baseId('screen', to),
      props: { terminal: term, normalizedAnchor: term === 'start' ? sAnchor : eAnchor, isExact: false, isPrecise: cross(f) || skipRow !== null } });
  });
  editor.run(() => {
    const old = editor.getCurrentPageShapes().filter((s) => s.meta && s.meta.base).map((s) => s.id);
    const keep = new Set(shapes.map((s) => s.id));
    const stale = old.filter((id) => !keep.has(id));
    if (stale.length) { editor.updateShapes(stale.map((id) => ({ id, type: editor.getShape(id).type, isLocked: false }))); editor.deleteShapes(stale); }
    editor.createAssets(assets.filter((a) => !editor.getAsset(a.id)));
    const existing = shapes.filter((s) => editor.getShape(s.id)), fresh = shapes.filter((s) => !editor.getShape(s.id));
    if (existing.length) {
      editor.updateShapes(existing.map((s) => ({ id: s.id, type: s.type, isLocked: false })));
      // remove old arrow bindings so they get recreated
      for (const s of existing) if (s.type === 'arrow') editor.deleteBindings(editor.getBindingsFromShape(s.id, 'arrow'));
      editor.updateShapes(existing);
    }
    editor.createShapes(fresh);
    editor.createBindings(bindings);
    // frames first (bottom), everything else above
    editor.sendToBack(frames.map((f) => baseId('frame', f.id)));
  }, { history: 'ignore', ignoreShapeLock: true });
}

// ---------------------------------------------------------------- markup persistence (user shapes only)
function markupRecords(editor) {
  const shapes = editor.getCurrentPageShapes().filter((s) => !(s.meta && s.meta.base));
  const ids = new Set(shapes.map((s) => s.id));
  const bindings = [];
  for (const s of shapes) for (const b of editor.getBindingsFromShape(s.id, 'arrow')) bindings.push(b);
  const assets = shapes.map((s) => s.props && s.props.assetId && editor.getAsset(s.props.assetId)).filter(Boolean);
  return { shapes: shapes.map((s) => ({ ...s })), bindings, assets };
}

const blobToDataUrl = (blob) => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
const fmtTime = (t) => new Date(t * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function pendingMarkup(editor) {
  return editor.getCurrentPageShapes().filter((s) => !(s.meta && s.meta.base) && !(s.meta && s.meta.round));
}

// Gather marks per screen, render each marked screen with its marks to PNG.
async function collectRound(editor) {
  const marks = pendingMarkup(editor);
  const screens = editor.getCurrentPageShapes().filter((s) => s.meta && s.meta.base && s.type === 'image');
  const byScreen = new Map(); const general = [];
  for (const m of marks) {
    const b = editor.getShapePageBounds(m.id); if (!b) continue;
    let best = null, bestOv = 0;
    for (const sc of screens) {
      const sb = editor.getShapePageBounds(sc.id);
      const ov = Math.max(0, Math.min(b.maxX, sb.maxX) - Math.max(b.minX, sb.minX)) * Math.max(0, Math.min(b.maxY, sb.maxY) - Math.max(b.minY, sb.minY));
      const near = ov > 0 ? ov : (b.minX < sb.maxX + 120 && b.maxX > sb.minX - 120 && b.minY < sb.maxY + 60 && b.maxY > sb.minY - 60 ? 0.0001 : 0);
      if (near > bestOv) { bestOv = near; best = sc; }
    }
    const text = m.props && m.props.richText ? renderPlaintextFromRichText(editor, m.props.richText).trim() : '';
    if (!best) { if (text) general.push(text); continue; }
    if (!byScreen.has(best.id)) byScreen.set(best.id, { sc: best, marks: [], texts: [], boxes: [] });
    const e = byScreen.get(best.id);
    const sb = editor.getShapePageBounds(best.id);
    e.marks.push(m.id); if (text) e.texts.push(text);
    e.boxes.push({ x: Math.round(b.minX - sb.minX), y: Math.round(b.minY - sb.minY), w: Math.round(b.width), h: Math.round(b.height), type: m.type });
  }
  const out = [];
  for (const e of byScreen.values()) {
    const { blob } = await editor.toImage([e.sc.id, ...e.marks], { format: 'png', background: true, padding: 32, scale: 1.5 });
    out.push({ id: e.sc.meta.screen, png: await blobToDataUrl(blob), texts: e.texts, boxes: e.boxes });
  }
  return { screens: out, general, shape_ids: marks.map((m) => m.id), markup: { shapes: marks } };
}

function SendSheet({ onClose, onSent }) {
  const editor = useEditor();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const n = pendingMarkup(editor).length;
  const go = async () => {
    setBusy(true); setErr('');
    try {
      const round = await collectRound(editor);
      const d = await getJson(API + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...round, note, test: TEST }) });
      editor.run(() => editor.updateShapes(round.shape_ids.map((id) => ({ id, type: editor.getShape(id).type, opacity: 0.45, meta: { ...editor.getShape(id).meta, round: d.round.id } }))));
      onSent(d.round); onClose();
    } catch (e) { setErr(e.message); setBusy(false); }
  };
  return (
    <div className="cv-sheet" onPointerDown={(e) => e.stopPropagation()}>
      <div className="cv-sheet-card">
        <b>Send markup to the agent</b>
        <div className="cv-sub" style={{ margin: '4px 0 8px' }}>{n} mark{n === 1 ? '' : 's'}. Each marked screen is sent as a picture with your marks.{TEST ? ' (test run)' : ''}</div>
        <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything to add? (optional)" rows={3} />
        {err && <div className="cv-errline">{err}</div>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 }}>
          <button className="cv-btn" onClick={onClose}>Cancel</button>
          <button className="cv-btn primary" disabled={busy || (!n && !note.trim())} onClick={go}>{busy ? 'Sending…' : 'Send'}</button>
        </div>
      </div>
    </div>
  );
}

function History({ st, onClose }) {
  const [sel, setSel] = useState(null);
  const rounds = (st && st.rounds) || [];
  const vs = (st && st.versions) || [];
  const capById = {};
  const rd = sel && rounds.find((r) => r.id === sel);
  return (
    <div className="cv-panel" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <div className="cv-panel-head"><b>History</b><button className="cv-btn" onClick={onClose}>Done</button></div>
      {rd ? (
        <div className="cv-panel-body">
          <button className="cv-link" onClick={() => setSel(null)}>‹ All versions</button>
          <div className="cv-h">Markup round {rd.n} · {fmtTime(rd.created)} · {rd.status}{rd.test ? ' · test' : ''}</div>
          {rd.note && <div className="cv-quote">“{rd.note}”</div>}
          {rd.final_text && <div className="cv-reply">{rd.final_text}</div>}
          {rd.screens.map((id) => (
            <div key={id} className="cv-ba">
              <figure><figcaption>Before (your marks)</figcaption><img src={`${API}/round/${rd.id}/${id}.png`} /></figure>
              <figure><figcaption>After</figcaption>{rd.after_version ? <img src={`${API}/shot/${id}.png?rev=${rd.after_version}`} /> : <div className="cv-sub">{rd.status === 'failed' ? 'No new version' : 'Working…'}</div>}</figure>
            </div>
          ))}
          {rd.job_id && <a className="cv-link" href={`/transcripts/${SLUG}/${rd.job_id}`} target="_blank">Agent transcript ›</a>}
        </div>
      ) : (
        <div className="cv-panel-body">
          {rounds.length > 0 && <div className="cv-h">Markup rounds</div>}
          {rounds.map((r) => (
            <button key={r.id} className="cv-row" onClick={() => setSel(r.id)}>
              <span>Round {r.n}{r.note ? ': ' + r.note.slice(0, 60) : ''}</span><span className="cv-sub">{fmtTime(r.created)} · {r.status}{r.test ? ' · test' : ''}</span>
            </button>
          ))}
          <div className="cv-h">Canvas versions</div>
          {vs.map((v, i) => (
            <a key={v.hash} className="cv-row" href={i === 0 ? `/canvas/${SLUG}` : `/canvas/${SLUG}?rev=${v.hash}`}>
              <span>{v.subject}</span><span className="cv-sub">{fmtTime(v.time)}{v.app_commit ? ' · app ' + v.app_commit.slice(0, 7) : ''}{i === 0 ? ' · current' : ''}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function TopBar({ st, reload }) {
  const editor = useEditor();
  const [cap, setCap] = useState(null);
  const [sheet, setSheet] = useState(false);
  const [hist, setHist] = useState(false);
  const [toast, setToast] = useState('');
  const prev = useRef({});
  const isPen = useValue('pen', () => editor.getInstanceState().isPenMode, [editor]);
  const pending = useValue('pending', () => pendingMarkup(editor).length, [editor]);
  useEffect(() => {
    if (REV) return;
    let t, stop = false;
    const tick = async () => {
      try {
        const d = await getJson(API + '/status');
        const p = prev.current;
        const r0 = d.rounds && d.rounds[0];
        if (p.head && d.head && p.head !== d.head) reload();
        if (r0 && p.r0 && p.r0.id === r0.id && p.r0.status !== r0.status && (r0.status === 'done' || r0.status === 'failed')) {
          // resolved: archive its marks (they live in the round now) and show the agent's reply
          const ids = editor.getCurrentPageShapes().filter((s) => s.meta && s.meta.round === r0.id).map((s) => s.id);
          if (r0.status === 'done' && ids.length) editor.deleteShapes(ids);
          setToast((r0.status === 'done' ? 'Round ' + r0.n + ' done: ' : 'Round ' + r0.n + ' failed: ') + (r0.final_text || r0.error || ''));
          reload();
        }
        prev.current = { head: d.head, r0 };
        if (!stop) setCap(d);
      } catch (_) {}
      if (!stop) t = setTimeout(tick, 2000);
    };
    tick(); return () => { stop = true; clearTimeout(t); };
  }, []);
  const running = cap && cap.capture && cap.capture.state === 'running';
  const r0 = cap && cap.rounds && cap.rounds[0];
  const agentBusy = r0 && (r0.status === 'running' || r0.status === 'recapturing' || r0.status === 'sending');
  const refresh = async () => { await getJson(API + '/refresh', { method: 'POST' }); setCap({ ...(cap || {}), capture: { state: 'running', done: 0, total: 0 } }); };
  const nv = st && st.versions ? st.versions.length : 0;
  const v = st && st.versions && st.versions[0];
  let sub = '';
  if (REV) { const i = (st && st.versions || []).findIndex((x) => x.hash.startsWith(REV)); sub = i >= 0 ? `Old version ${nv - i} of ${nv} (read only)` : 'Old version'; }
  else if (agentBusy) sub = r0.status === 'recapturing' ? `Round ${r0.n}: updating screens…` : `Round ${r0.n}: agent working…`;
  else if (running) sub = `Updating screens… ${cap.capture.done || 0}/${cap.capture.total || '?'}`;
  else if (cap && cap.capture && cap.capture.last && cap.capture.last.ok === false && !cap.capture.last.cancelled)
    sub = `Last update failed${cap.capture.last.failed && cap.capture.last.failed.length ? ' (' + cap.capture.last.failed.length + ' screens kept from before)' : ''}: ${String(cap.capture.last.error || (cap.capture.last.failed || []).map((f) => f.id).join(', ')).slice(0, 80)}`;
  else if (v) sub = `Version ${nv} · ${fmtTime(v.time)}`;
  const viewOnly = st && !st.app.editor;
  return (
    <>
      <div className="cv-top" onPointerDown={(e) => e.stopPropagation()}>
        <a className="cv-btn" href={REV ? `/canvas/${SLUG}` : '/canvas'} title={REV ? 'Back to current' : 'All apps'}>‹</a>
        <div className="cv-title"><b>{st ? st.app.name : SLUG}</b><span className="cv-sub">{sub}</span></div>
        {!REV && <button className="cv-btn" disabled={running} onClick={refresh}>{running ? 'Updating…' : 'Refresh'}</button>}
        <button className="cv-btn" onClick={() => setHist(!hist)}>History</button>
        {!REV && <button className={'cv-btn' + (isPen ? ' on' : '')} onClick={() => editor.updateInstanceState({ isPenMode: !isPen })} title="Pencil draws, fingers move the canvas">✎</button>}
        {!REV && viewOnly && <span className="cv-badge" title="Marks you draw are saved on the canvas, but there is no agent to send them to.">View only: {st.app.name} has no editor</span>}
        {!REV && st && st.app.editor && <button className="cv-btn primary" disabled={agentBusy || !pending} onClick={() => setSheet(true)}>{agentBusy ? 'Agent working…' : `Send to agent${pending ? ' (' + pending + ')' : ''}`}</button>}
      </div>
      {toast && <div className="cv-toast" onPointerDown={(e) => { e.stopPropagation(); setToast(''); }}>{toast}<span className="cv-sub"> (tap to close)</span></div>}
      {sheet && <SendSheet onClose={() => setSheet(false)} onSent={(rd) => { setCap({ ...(cap || {}), rounds: [{ ...rd, status: 'running' }, ...((cap && cap.rounds) || [])] }); prev.current.r0 = { ...rd, status: 'running' }; }} />}
      {hist && <History st={st} onClose={() => setHist(false)} />}
    </>
  );
}

function App() {
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const editorRef = useRef(null);
  const saveTimer = useRef(null);
  const loaded = useRef(false);

  const load = useCallback(async () => {
    try {
      const d = await getJson(API + '/state' + (REV ? '?rev=' + encodeURIComponent(REV) : ''));
      setSt(d);
      const editor = editorRef.current;
      if (editor) apply(editor, d);
    } catch (e) { setErr(e.message); }
  }, []);

  function apply(editor, d) {
    buildBase(editor, d);
    if (!loaded.current) {
      loaded.current = true;
      const m = d.markup || {};
      editor.run(() => {
        if (m.assets && m.assets.length) editor.store.put(m.assets);
        if (m.shapes && m.shapes.length) editor.store.put(m.shapes.filter((s) => !s.parentId || s.parentId.startsWith('page:') || editor.getShape(s.parentId) || m.shapes.some((x) => x.id === s.parentId)));
        if (m.bindings && m.bindings.length) editor.store.put(m.bindings.filter((b) => editor.getShape(b.fromId) && editor.getShape(b.toId)));
      }, { history: 'ignore' });
      const cam = JSON.parse(localStorage.getItem('cv-cam-' + SLUG) || 'null');
      if (cam) editor.setCamera(cam); else editor.zoomToFit({ animation: { duration: 0 } });
    }
  }

  const onMount = useCallback((editor) => {
    editorRef.current = editor;
    window.cvEditor = editor;
    editor.setCurrentTool(REV ? 'hand' : 'draw');
    if (REV) editor.updateInstanceState({ isReadonly: true });
    editor.updateInstanceState({ isGridMode: false });
    editor.user.updateUserPreferences({ colorScheme: 'light', edgeScrollSpeed: 0 });
    if (st) apply(editor, st); else load();
    if (!REV) editor.store.listen(() => {
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        fetch(API + '/markup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(markupRecords(editor)) }).catch(() => {});
      }, 1200);
    }, { source: 'user', scope: 'document' });
    let camT; editor.store.listen(() => { clearTimeout(camT); camT = setTimeout(() => localStorage.setItem('cv-cam-' + SLUG, JSON.stringify(editor.getCamera())), 500); }, { scope: 'session' });
    // Pen mode: Apple Pencil draws; one finger pans (tldraw ignores touch in pen mode; two-finger pinch still zooms).
    const el = editor.getContainer();
    let last = null, tid = null; const touches = new Set();
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return;
      touches.add(e.pointerId);
      if (touches.size > 1) { tid = null; last = null; return; }   // second finger: leave it to tldraw's pinch
      if (editor.getInstanceState().isPenMode && tid === null) { tid = e.pointerId; last = { x: e.clientX, y: e.clientY }; }
    }, true);
    el.addEventListener('pointermove', (e) => {
      if (e.pointerId !== tid || !last || editor.inputs.getIsPinching()) return;
      const c = editor.getCamera();
      editor.setCamera({ x: c.x + (e.clientX - last.x) / c.z, y: c.y + (e.clientY - last.y) / c.z, z: c.z });
      last = { x: e.clientX, y: e.clientY };
    }, true);
    const end = (e) => { touches.delete(e.pointerId); if (e.pointerId === tid) { tid = null; last = null; } };
    el.addEventListener('pointerup', end, true); el.addEventListener('pointercancel', end, true);
  }, [st]);

  return (
    <div className="cv-root">
      {err && <div className="cv-err">{err}</div>}
      <Tldraw onMount={onMount} assetUrls={assetUrls} licenseKey={CFG.licenseKey || undefined} inferDarkMode={false}
        components={{ SharePanel: () => <TopBar st={st} reload={load} />, PageMenu: null, MainMenu: null, HelpMenu: null, DebugPanel: null, DebugMenu: null }} />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
