// Shared FlipChat frontend (pencil / flip-to-agent editor) for App Garden apps.
// Managed apps receive it at /__flipchat/flipchat.js; external apps can symlink or serve this file directly.
// Per-app layout options are keyed on the "profile" returned by the status endpoint.
(function () {
  'use strict';

  // Loaded as /__flipchat/flipchat.js (App Garden proxy) or /flipchat.js (standalone/external apps).
  const SCRIPT_URL = (function () {
    try { return new URL((document.currentScript && document.currentScript.src) || '/flipchat.js', window.location.href); }
    catch (_) { return new URL('/flipchat.js', window.location.href); }
  })();
  const UNDER_APPDOCK = SCRIPT_URL.pathname.indexOf('/__flipchat/') === 0;
  const API = UNDER_APPDOCK ? '/__flipchat/api/' : '/api/flipchat/';
  let PROFILE = 'appdock';
  const LONG_PRESS_MS = 500;

  // Never run inside iframes (e.g. epub.js reader iframe) or twice
  if (window.top !== window) return;
  if (window.__flipchatLoaded) return;
  window.__flipchatLoaded = true;

  // ── Public API for the host app ─────────────────────────────────────────────
  // The pencil is on by default. An app can hide it and open the editor from its own UI (e.g. a debug menu):
  //   <meta name="flipchat-pencil" content="hidden">      hide the pencil from the first paint
  //   FlipChat.open() / .close() / .toggle()              flip to / from the editor chat
  //   FlipChat.hidePencil() / .showPencil()               (while the chat is open the close button always shows)
  //   FlipChat.isOpen() / .isRunning() / FlipChat.ready (Promise, resolves once the editor is available)
  //   window events 'flipchat:ready', 'flipchat:open', 'flipchat:close', 'flipchat:running' (detail.running)
  // If the editor is unavailable (not allowed / disabled), ready never resolves and the calls do nothing.
  (function () {
    const m = document.querySelector('meta[name="flipchat-pencil"]');
    const v = (m && m.getAttribute('content') || '').toLowerCase();
    if (v === 'hidden' || v === 'off' || v === 'false' || v === 'none') {
      document.documentElement.classList.add('fc-pencil-off');
    }
  })();
  let fcReadyResolve = null;
  const fcReady = new Promise(function (r) { fcReadyResolve = r; });
  function fcEmit(name, detail) {
    try { window.dispatchEvent(new CustomEvent('flipchat:' + name, { detail: detail || {} })); } catch (_) {}
  }
  window.FlipChat = {
    ready: fcReady,
    open: function () { return fcReady.then(function () { if (!isFlipped && !isAnimating) { closePopoverSafe(); flipToBack(); } }); },
    close: function () { return fcReady.then(function () { if (isFlipped && !isAnimating) return flipToFront(false); }); },
    toggle: function () { return fcReady.then(function () { return isFlipped ? window.FlipChat.close() : window.FlipChat.open(); }); },
    hidePencil: function () { document.documentElement.classList.add('fc-pencil-off'); },
    showPencil: function () { document.documentElement.classList.remove('fc-pencil-off'); },
    isOpen: function () { return isFlipped; },
    isRunning: function () { return running; },
  };
  function closePopoverSafe() { try { if (popOpen) closePopover(); } catch (_) {} }

  const OLD_CORNER_KEY = 'flipchat_corner';
  const RELOADED_JOB_KEY = 'flipchat_reloaded_job';
  const ICON_PENCIL_PATH =
    'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 0 0 0-1.41l-2.34-2.34a.996.996 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z';
  const ICON_CHECK_PATH = 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';
  const POLL_MS = 500;
  const RESTART_POLL_MS = 500;
  const RESTART_TIMEOUT_MS = 600000;

  let isFlipped = false;
  let isAnimating = false;
  let historyLoaded = false;
  let savedScrollY = 0;
  let savedBodyInline = null;

  let running = false;
  let currentJobId = null;
  let pollOffset = 0;
  let pollTimer = null;
  let backendChanged = false;
  let latestChangedJobId = null;
  let currentBootId = null;

  // Live streaming turn state
  let liveTurn = null;
  let attachBtn = null, fileInputEl = null, attachStripEl = null;
  let imagesSupported = false;
  let assetsSupported = false;   // backend serves image files the agent shows (status.assets)
  let attachMenuEl = null;   // backend says it accepts images (status.images); otherwise no attach UI
  let pendingImages = [];        // [{blob, url, id}] shown as thumbnails in the composer
  let preparingImages = 0;
  let uploadBusy = false;
  let pendingSendImages = [];    // image ids of a steer that arrived just as the run finished
  let pendingSend = null;   // steer that arrived just as the run finished; sent as a new message
  let lastUserPrompt = null; // { text, images, userWrap } of the latest user turn (for Retry on error)
  let resultCount = 0;

  // DOM refs
  let fabBtn = null;
  let fabIconPath = null;
  let backEl = null;
  let topBarEl = null;
  let statusPill = null;
  let statusText = null;
  let msgList = null;
  let emptyStateEl = null;
  let inlineReloadWrap = null;
  let APP_SLUG = '';
  let inputEl = null;
  let sendBtn = null;
  let stopBtn = null;
  let toastEl = null;

  // ── Bootstrap: check auth & status before injecting anything ──────────────

  async function init() {
    let status;
    try {
      const resp = await fetch(API + 'status', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!resp.ok) return; // 401/403 or disabled: render nothing
      status = await resp.json();
    } catch (_) {
      return;
    }

    // Clear any legacy corner persistence from earlier versions
    try { localStorage.removeItem(OLD_CORNER_KEY); } catch (_) {}

    currentBootId = status.boot_id || null;
    PROFILE = status.profile || (UNDER_APPDOCK ? 'appdock' : 'library');
    APP_SLUG = status.app || '';
    document.documentElement.classList.add('fc-profile-' + PROFILE);
    running = !!status.running;
    currentJobId = status.job_id || null;
    backendChanged = !!status.backend_changed;
    imagesSupported = !!status.images;
    assetsSupported = !!status.assets;

    applyPageClass();
    injectStyles();
    buildUI();
    positionFab();
    updateRunningUI();
    watchPageLayout();
    loadHistory(); // preload so the chat is already rendered (and scrolled) before the first flip
    fcReadyResolve();
    fcEmit('ready');
  }

  // ── Page identification & per-page collision-free top-left offsets ────────

  function pageName() {
    const p = (window.location.pathname || '/').toLowerCase();
    const last = p.split('/').pop() || '';
    return last || 'index.html';
  }

  function applyPageClass() {
    const pg = pageName().replace(/\.html$/, '').replace(/[^a-z0-9_-]/g, '');
    if (pg) {
      document.documentElement.classList.add('fc-page-' + pg);
    }
  }

  function getFabOffsets() {
    if (PROFILE === 'pinned' || PROFILE === 'sketchpad') {
      // Profiles with a reserved slot on the far right of their top bar stay pinned there.
      return { top: 8, right: 8 };
    }
    if (PROFILE === 'library') {
      // Top-right, just left of each page's own top-right control (measured at 375px wide)
      const pg = pageName();
      if (pg === 'index.html') return { top: 13, right: 16 };     // always in the corner; gear shifts left on Home (see styles)
      if (pg === 'audiobook.html') return { top: 10, right: 64 };  // left of the menu button
      if (pg === 'music.html') return { top: 12, right: 56 };      // left of the hamburger
      if (pg === 'ereader.html') {
        const hasUi = document.body && document.body.classList.contains('ui');
        return { top: hasUi ? 52 : 10, right: 12 };                // below the reading toolbar when open
      }
      if (pg === 'reader.html') return { top: 8, right: 40 };      // left of the page counter
      return { top: 12, right: 12 };
    }
    // Appdock apps: pinned to the top-right corner.
    return { top: 12, right: 12 };
  }

  function positionFab(vvOffsetTop) {
    if (!fabBtn) return;
    const off = getFabOffsets();
    const extraY = typeof vvOffsetTop === 'number' && vvOffsetTop ? Math.round(vvOffsetTop) : 0;
    // Sits in the page's normal top bar (scrolls away with it); pinned only while the chat side is showing
    fabBtn.style.position = (isFlipped || isAnimating) ? 'fixed' : 'absolute';
    fabBtn.style.left = 'auto';
    fabBtn.style.right = 'calc(' + off.right + 'px + env(safe-area-inset-right))';
    fabBtn.style.top = off.abs ? (off.top + (extraY || 0)) + 'px' : extraY
      ? 'calc(' + (off.top + extraY) + 'px + env(safe-area-inset-top))'
      : 'calc(' + off.top + 'px + env(safe-area-inset-top))';

  }

  function watchPageLayout() {
    if (PROFILE !== 'library') return;
    const pg = pageName();
    if (pg === 'ereader.html' && document.body && window.MutationObserver) {
      const obs = new MutationObserver(function () {
        if (!isFlipped) positionFab();
      });
      obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    } else if (pg === 'index.html' && window.MutationObserver) {
      const landing = document.getElementById('p-landing');
      if (landing) {
        const obs = new MutationObserver(function () {
          if (!isFlipped) positionFab();
        });
        obs.observe(landing, { attributes: true, attributeFilter: ['class'] });
      }
    }
  }

  // ── Styles ────────────────────────────────────────────────────────────────

  function injectStyles() {
    const style = document.createElement('style');
    style.id = 'flipchat-styles';
    style.textContent = `
html.fc-page-index #p-landing .nv-title-btn { margin-right: 42px; }
/* Nudge page titles on pages where our top-left button sits beside the title */

#flipchat-btn {
  position: fixed;
  width: 36px;
  height: 36px;
  /* Lock the size: host apps often style every button (e.g. min-height: 44px), which stretched the pencil */
  min-width: 36px !important;
  max-width: 36px !important;
  min-height: 36px !important;
  max-height: 36px !important;
  box-sizing: border-box !important;
  flex: none;
  border-radius: 18px;
  border: 0;
  background: rgba(118, 118, 128, 0.24);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  color: #F2A93B;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  margin: 0;
  cursor: pointer;
  z-index: 2147483002;
  -webkit-user-select: none;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  transition: opacity 0.18s ease, top 0.2s ease, right 0.2s ease;
}
#flipchat-btn:active {
  opacity: 0.6;
}
/* App hid the pencil (FlipChat.hidePencil / meta flipchat-pencil): keep only the close button while the chat is open */
html.fc-pencil-off #flipchat-btn:not(.fc-in-chat) { display: none !important; }
#flipchat-btn.fc-hidden {
  opacity: 0;
  pointer-events: none;
}
#flipchat-btn.fc-busy {
  pointer-events: none;
}
#flipchat-btn svg {
  width: 19px;
  height: 19px;
  display: block;
  pointer-events: none;
}
#flipchat-btn .fc-fab-dot {
  position: absolute;
  top: 0;
  right: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #F2A93B;
  border: 1.5px solid #0b0b0d;
  display: none;
  animation: fc-pulse 1.3s ease-in-out infinite;
}
#flipchat-btn.fc-running .fc-fab-dot {
  display: block;
}

@keyframes fc-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.82); }
}

#flipchat-back {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 2147483001;
  background: #0b0b0d;
  color: #f2f2f7;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  font-size: 15px;
  line-height: 1.45;
  display: flex;
  flex-direction: column;
  -webkit-backface-visibility: hidden;
  backface-visibility: hidden;
  transform: perspective(1200px) rotateY(-180deg);
  visibility: hidden;
  pointer-events: none;
  overscroll-behavior: contain;
  -webkit-text-size-adjust: 100%;
}
#flipchat-back, #flipchat-back * {
  box-sizing: border-box;
}

.fc-topbar {
  flex-shrink: 0;
  padding: calc(12px + env(safe-area-inset-top)) calc(14px + env(safe-area-inset-right)) 8px calc(14px + env(safe-area-inset-left));
  display: flex;
  align-items: center;
  justify-content: flex-start;
  min-height: calc(56px + env(safe-area-inset-top));
  background: linear-gradient(180deg, rgba(11, 11, 13, 0.96) 70%, rgba(11, 11, 13, 0));
}

.fc-tx-link {
  order: -1; margin-right: 6px; pointer-events: auto; font-size: 12px; font-weight: 600; line-height: 1.4; padding: 3px 9px; border-radius: 999px;
  border: 1px solid rgba(142,142,147,0.35); background: rgba(253,246,227,0.92); color: #657b83; text-decoration: none;
  box-shadow: 0 1px 3px rgba(0,0,0,0.08); -webkit-tap-highlight-color: transparent;
}
.fc-pill {
  display: none;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: rgba(142, 142, 147, 0.16);
  color: #aeaeb2;
}
.fc-pill-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #8e8e93;
}
.fc-pill.fc-working {
  display: inline-flex;
  background: rgba(242, 169, 59, 0.16);
  color: #F2A93B;
}
.fc-pill.fc-working .fc-pill-dot {
  background: #F2A93B;
  animation: fc-pulse 1.2s ease-in-out infinite;
}
.fc-pill.fc-error {
  display: inline-flex;
  background: rgba(255, 69, 58, 0.18);
  color: #ff6961;
}
.fc-pill.fc-error .fc-pill-dot {
  background: #ff453a;
}

.fc-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  padding: 4px calc(12px + env(safe-area-inset-right)) 14px calc(12px + env(safe-area-inset-left));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fc-empty {
  margin: auto;
  text-align: center;
  max-width: 280px;
  color: #8e8e93;
  font-size: 14px;
  line-height: 1.5;
  padding: 20px 10px;
}

.fc-msg {
  display: flex;
  flex-direction: column;
  max-width: 88%;
}
.fc-msg.fc-user {
  align-self: flex-start;
  align-items: flex-start;
  max-width: 94%;
}
.fc-msg.fc-assistant,
.fc-msg.fc-system {
  align-self: flex-start;
  align-items: flex-start;
  max-width: 94%;
}

.fc-bubble {
  padding: 9px 12px;
  border-radius: 14px;
  word-break: break-word;
  overflow-wrap: anywhere;
  white-space: normal;
  font-size: 14.5px;
  line-height: 1.45;
}
.fc-msg.fc-user .fc-bubble {
  background: #3a2b14;
  border: 1px solid rgba(242, 169, 59, 0.32);
  color: #fff8eb;
  border-bottom-right-radius: 4px;
}
.fc-msg.fc-assistant .fc-bubble {
  background: #1c1c1e;
  border: 1px solid rgba(255, 255, 255, 0.08);
  color: #f2f2f7;
  border-bottom-left-radius: 4px;
}
.fc-msg.fc-assistant.fc-msg-err .fc-bubble,
.fc-msg.fc-system.fc-msg-err .fc-bubble {
  background: rgba(255, 69, 58, 0.14);
  border: 1px solid rgba(255, 69, 58, 0.38);
  color: #ffb4ae;
}
.fc-msg.fc-system .fc-bubble {
  background: rgba(142, 142, 147, 0.14);
  border: 1px solid rgba(255, 255, 255, 0.08);
  color: #c7c7cc;
  font-size: 13px;
}

.fc-bubble p {
  margin: 0 0 6px 0;
}
.fc-bubble p:last-child {
  margin-bottom: 0;
}
.fc-bubble code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.88em;
  background: rgba(255, 255, 255, 0.09);
  padding: 1px 4px;
  border-radius: 4px;
}
.fc-bubble pre.fc-codeblock {
  margin: 6px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: #0d0d10;
  border: 1px solid rgba(255, 255, 255, 0.08);
  overflow-x: auto;
  max-width: 100%;
}
.fc-bubble pre.fc-codeblock code {
  background: none;
  padding: 0;
  font-size: 12.5px;
  white-space: pre;
}

.fc-bubble .fc-h { font-weight: 700; margin: 8px 0 4px; line-height: 1.3; }
.fc-bubble .fc-h1 { font-size: 17px; }
.fc-bubble .fc-h2 { font-size: 16px; }
.fc-bubble .fc-h3 { font-size: 15px; }
.fc-bubble ul, .fc-bubble ol { margin: 4px 0 6px; padding-left: 20px; }
.fc-bubble li { margin: 2px 0; }
.fc-bubble a { color: #F2A93B; text-decoration: underline; word-break: break-word; }
.fc-bubble blockquote { margin: 4px 0; padding-left: 10px; border-left: 2px solid rgba(255,255,255,0.2); color: #c7c7cc; }
.fc-bubble hr { border: 0; border-top: 1px solid rgba(255,255,255,0.15); margin: 8px 0; }
.fc-bubble > :first-child { margin-top: 0; }
.fc-progress-line { display: none; }
.fc-progress-line:last-child { display: block; }
.fc-progress {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 5px;
  padding: 4px 8px;
  border-left: 2px solid rgba(242, 169, 59, 0.35);
  color: #8e8e93;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  max-width: 100%;
}
.fc-progress-line {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.fc-inline-reload {
  align-self: flex-start;
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 2px;
  max-width: 94%;
}
.fc-reload-btn {
  appearance: none;
  border: 0;
  border-radius: 18px;
  padding: 8px 16px;
  background: #F2A93B;
  color: #000;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  -webkit-tap-highlight-color: transparent;
}
.fc-reload-btn:active:not(:disabled) {
  opacity: 0.72;
}
.fc-reload-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.fc-reload-err {
  display: none;
  padding: 8px 10px;
  border-radius: 10px;
  background: rgba(255, 69, 58, 0.14);
  border: 1px solid rgba(255, 69, 58, 0.38);
  color: #ffb4ae;
  font-size: 13px;
  white-space: pre-wrap;
  word-break: break-word;
}

.fc-composer {
  flex-shrink: 0;
  background: #141417;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  padding: 8px calc(10px + env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) calc(10px + env(safe-area-inset-left));
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.fc-input {
  flex: 1;
  min-height: 38px;
  max-height: 120px;
  resize: none;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 18px;
  background: #242428;
  color: #fff;
  font-family: inherit;
  font-size: 16px;
  line-height: 1.35;
  padding: 8px 13px;
  outline: none;
  overflow-y: auto;
}
.fc-input:focus {
  border-color: rgba(242, 169, 59, 0.6);
}
.fc-input::placeholder {
  color: #8e8e93;
}
.fc-send-btn {
  appearance: none;
  border: 0;
  border-radius: 18px;
  height: 38px;
  padding: 0 15px;
  background: #F2A93B;
  color: #000;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
  -webkit-tap-highlight-color: transparent;
}
.fc-send-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.fc-stop-btn {
  appearance: none;
  border: 1px solid rgba(255, 69, 58, 0.45);
  border-radius: 19px;
  width: 38px;
  height: 38px;
  padding: 0;
  background: rgba(255, 69, 58, 0.18);
  color: #ff6961;
  display: none;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  -webkit-tap-highlight-color: transparent;
}
.fc-stop-btn:active:not(:disabled) {
  opacity: 0.65;
}
.fc-stop-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.fc-stop-btn.fc-visible {
  display: inline-flex;
}

#flipchat-toast {
  position: fixed;
  left: 50%;
  bottom: calc(28px + env(safe-area-inset-bottom));
  transform: translateX(-50%);
  z-index: 2147483005;
  background: rgba(28, 28, 30, 0.94);
  color: #f2f2f7;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 999px;
  padding: 9px 16px;
  font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  font-size: 13.5px;
  font-weight: 500;
  box-shadow: 0 6px 22px rgba(0, 0, 0, 0.5);
  max-width: calc(100vw - 32px);
  text-align: center;
  display: none;
}
#flipchat-toast.fc-toast-err {
  border-color: rgba(255, 69, 58, 0.55);
  color: #ff9f98;
  cursor: pointer;
}

/* ── Light theme for the chat side (visually distinct from the dark app) ── */
#flipchat-back { background: #f2f2f7; color: #1c1c1e; color-scheme: light; }
#flipchat-back .fc-topbar { background: linear-gradient(180deg, rgba(242,242,247,0.97) 70%, rgba(242,242,247,0)); }
#flipchat-back .fc-empty { color: #8e8e93; }
#flipchat-back .fc-pill { background: rgba(60,60,67,0.08); color: #6e6e73; }
#flipchat-back .fc-pill.fc-working { background: rgba(242,169,59,0.18); color: #9a5b00; }
#flipchat-back .fc-msg.fc-user .fc-bubble { background: #ffe9c7; border: 1px solid rgba(201,125,0,0.22); color: #1c1c1e; }
#flipchat-back .fc-msg.fc-assistant .fc-bubble { background: #ffffff; border: 1px solid rgba(60,60,67,0.10); color: #1c1c1e; box-shadow: 0 1px 2px rgba(0,0,0,0.04); }
#flipchat-back .fc-msg.fc-system .fc-bubble { background: rgba(60,60,67,0.06); border: 1px solid rgba(60,60,67,0.08); color: #48484a; }
#flipchat-back .fc-msg.fc-assistant.fc-msg-err .fc-bubble,
#flipchat-back .fc-msg.fc-system.fc-msg-err .fc-bubble { background: #fff1f0; border: 1px solid rgba(255,59,48,0.35); color: #b3261e; }
#flipchat-back .fc-bubble code { background: rgba(60,60,67,0.08); color: #1c1c1e; }
#flipchat-back .fc-bubble pre.fc-codeblock { background: #f6f6f8; border: 1px solid rgba(60,60,67,0.12); color: #1c1c1e; }
#flipchat-back .fc-bubble pre.fc-codeblock code { background: transparent; }
#flipchat-back .fc-bubble a { color: #b86e00; }
#flipchat-back .fc-bubble blockquote { border-left-color: rgba(60,60,67,0.25); color: #48484a; }
#flipchat-back .fc-bubble hr { border-top-color: rgba(60,60,67,0.15); }
#flipchat-back .fc-progress { color: #6e6e73; border-left-color: rgba(201,125,0,0.45); }
#flipchat-back .fc-reload-btn { background: #F2A93B; color: #1c1c1e; box-shadow: 0 1px 3px rgba(0,0,0,0.12); }
#flipchat-back .fc-reload-err { background: #fff1f0; border-color: rgba(255,59,48,0.35); color: #b3261e; }
#flipchat-back .fc-composer { background: rgba(249,249,251,0.96); border-top: 1px solid rgba(60,60,67,0.12); }
#flipchat-back .fc-input { background: #ffffff; color: #1c1c1e; border: 1px solid rgba(60,60,67,0.18); }
#flipchat-back .fc-input:focus { border-color: rgba(201,125,0,0.6); }
#flipchat-back .fc-input::placeholder { color: #a1a1a6; }
#flipchat-back .fc-send-btn { background: #F2A93B; color: #1c1c1e; }
#flipchat-back .fc-stop-btn { background: #fff1f0; border-color: rgba(255,59,48,0.5); color: #ff3b30; }
#flipchat-btn.fc-in-chat { background: #ffffff; color: #b86e00; box-shadow: 0 1px 4px rgba(0,0,0,0.15); border-color: rgba(60,60,67,0.12); }

/* ── No reserved header: messages fill to the top and scroll under the status bar ── */
#flipchat-back .fc-topbar {
  position: absolute; top: 0; left: 0; right: 0; z-index: 2;
  min-height: 0 !important; height: calc(env(safe-area-inset-top) + 14px);
  padding: calc(env(safe-area-inset-top) + 6px) 0 0 calc(14px + env(safe-area-inset-left));
  align-items: flex-start; pointer-events: none;
  background: linear-gradient(180deg, rgba(242,242,247,0.95) 0%, rgba(242,242,247,0.75) 65%, rgba(242,242,247,0) 100%);
}
#flipchat-back .fc-pill { pointer-events: none; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
#flipchat-back .fc-messages { padding-top: calc(env(safe-area-inset-top) + 34px); }

/* ── Paper terminal theme (Solarized Light) ── */
#flipchat-back { background: #fdf6e3; color: #586e75;
  font-family: "SF Mono", ui-monospace, Menlo, Monaco, "JetBrains Mono", "DejaVu Sans Mono", monospace; font-size: 13.5px; line-height: 1.5; }
#flipchat-back .fc-topbar { background: linear-gradient(180deg, rgba(253,246,227,0.96) 0%, rgba(253,246,227,0.75) 65%, rgba(253,246,227,0) 100%); }
#flipchat-back .fc-messages { gap: 12px; }
#flipchat-back .fc-empty { color: #93a1a1; font-family: inherit; }
#flipchat-back .fc-msg { max-width: 100% !important; align-self: stretch !important; }
#flipchat-back .fc-msg .fc-bubble { background: transparent !important; border: 0 !important; box-shadow: none !important;
  border-radius: 0 !important; padding: 0 !important; max-width: 100% !important; font-family: inherit; font-size: inherit; }
/* User line: prompt hangs in the left gutter; content is a normal block (a flex row put every pasted paragraph in its own 1-char column) */
#flipchat-back .fc-msg.fc-user .fc-bubble { color: #073642; display: block; position: relative; font-weight: 700;
  padding-left: calc(3ch + 8px) !important; min-width: 0; }
#flipchat-back .fc-msg.fc-user .fc-bubble::before { content: "~ $"; color: #859900; font-weight: 700; position: absolute; left: 0; top: 0; }
#flipchat-back .fc-msg.fc-user .fc-bubble p { white-space: pre-wrap; }
#flipchat-back .fc-msg.fc-assistant .fc-bubble { color: #586e75; }
#flipchat-back .fc-msg.fc-system .fc-bubble { color: #93a1a1; }
#flipchat-back .fc-msg.fc-assistant.fc-msg-err .fc-bubble,
#flipchat-back .fc-msg.fc-system.fc-msg-err .fc-bubble { color: #dc322f; }
#flipchat-back .fc-bubble p { margin: 0 0 6px; }
#flipchat-back .fc-bubble strong, #flipchat-back .fc-bubble .fc-h { color: #cb4b16; }
#flipchat-back .fc-bubble li::marker { color: #2aa198; }
#flipchat-back .fc-bubble ul, #flipchat-back .fc-bubble ol { padding-left: 18px; }
#flipchat-back .fc-bubble code { background: #eee8d5; color: #073642; font-family: inherit; }
#flipchat-back .fc-bubble pre.fc-codeblock { background: #eee8d5; border: 1px solid #e4dcc3; color: #073642; font-family: inherit; }
#flipchat-back .fc-bubble a { color: #268bd2; }
#flipchat-back .fc-bubble blockquote { border-left-color: #e4dcc3; color: #93a1a1; }
#flipchat-back .fc-progress { border-left: 0; padding: 0; color: #93a1a1; font-family: inherit; font-size: inherit; }
#flipchat-back .fc-progress-line::before { content: "⠋ "; animation: fc-spin 1s steps(1) infinite; }
@keyframes fc-spin { 0%{content:"⠋ "} 20%{content:"⠙ "} 40%{content:"⠹ "} 60%{content:"⠸ "} 80%{content:"⠴ "} }
#flipchat-back .fc-pill, #flipchat-back .fc-pill.fc-working { background: #eee8d5; color: #93a1a1; font-family: inherit; box-shadow: none; }
#flipchat-back .fc-reload-btn { background: #268bd2; color: #fdf6e3; border-radius: 4px; box-shadow: none; font-family: inherit; font-weight: 700; }
#flipchat-back .fc-reload-err { background: #fdf6e3; border: 1px solid #dc322f; color: #dc322f; font-family: inherit; }
#flipchat-back .fc-msg.fc-live { align-self: stretch; min-width: 0; }
#flipchat-back .fc-updates-host { align-self: stretch; min-width: 0; max-width: 100%; }
#flipchat-back .fc-updates { margin-bottom: 6px; min-width: 0; max-width: 100%; }
#flipchat-back .fc-updates-toggle {
  appearance: none; border: 0; background: transparent; padding: 4px 0; margin: 0;
  min-height: 32px; width: 100%; max-width: 100%; min-width: 0; display: flex; align-items: center; gap: 6px;
  font-family: inherit; font-size: 12.5px; line-height: 1.35; color: #93a1a1;
  cursor: pointer; text-align: left; -webkit-tap-highlight-color: transparent; touch-action: manipulation;
}
#flipchat-back .fc-updates-toggle:active { color: #586e75; }
#flipchat-back .fc-updates-caret { flex: none; font-size: 11px; color: #93a1a1; }
#flipchat-back .fc-updates-label { flex: none; font-weight: 600; }
#flipchat-back .fc-updates-preview {
  flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
  color: #839496; font-weight: 400;
}
/* Open: the list below already shows every update, so hide the one-line preview of the latest */
#flipchat-back .fc-updates.fc-open .fc-updates-preview { display: none; }
#flipchat-back .fc-updates.fc-open .fc-updates-toggle { align-items: center; }
#flipchat-back .fc-updates-list {
  margin: 4px 0 6px 4px; padding-left: 10px; border-left: 2px solid #e4dcc3;
  display: flex; flex-direction: column; gap: 6px; color: #657b83; font-size: 12.5px;
  min-width: 0; overflow-wrap: anywhere; word-break: break-word;
}
#flipchat-back .fc-updates-list[hidden] { display: none; }
#flipchat-back .fc-updates-item p { margin: 0 0 4px; }
#flipchat-back .fc-updates-item p:last-child { margin-bottom: 0; }
#flipchat-back .fc-msg.fc-live .fc-bubble.fc-working-line { color: #93a1a1; font-size: 12.5px; }
#flipchat-back .fc-retry-row { margin-top: 8px; display: flex; }
#flipchat-back .fc-retry-btn {
  appearance: none; display: inline-flex; align-items: center; gap: 5px;
  min-height: 36px; padding: 7px 14px; border-radius: 5px;
  border: 1px solid #dc322f; background: #eee8d5; color: #dc322f;
  font-family: inherit; font-size: 13px; font-weight: 700; line-height: 1.2;
  cursor: pointer; -webkit-tap-highlight-color: transparent; touch-action: manipulation;
}
#flipchat-back .fc-retry-btn:active:not(:disabled) { background: #dc322f; color: #fdf6e3; }
#flipchat-back .fc-retry-btn:disabled { opacity: 0.45; cursor: default; }
@media (hover: hover) {
  #flipchat-back .fc-retry-btn:hover:not(:disabled) { background: #dc322f; color: #fdf6e3; }
}
#flipchat-back .fc-composer { background: #eee8d5; border-top: 1px solid #e4dcc3; align-items: center; }
/* Library: terminal prompt in the composer. Others: bottom padding = only the part of the home-indicator
   inset inside the visible viewport (0 in the home-screen app). */
html.fc-profile-library #flipchat-back .fc-composer::before { content: "~ $"; color: #859900; font-weight: 700; flex: none; }
html:not(.fc-profile-library) #flipchat-back .fc-composer { padding-bottom: calc(6px + max(0px, env(safe-area-inset-bottom) - (100lvh - 100dvh))); }
html:not(.fc-profile-library) #flipchat-back .fc-composer:focus-within { padding-bottom: 6px; }

/* ── Long-press popover (inline chat without flipping) ── */
#flipchat-btn { -webkit-touch-callout: none; touch-action: manipulation; }
#flipchat-btn svg, #flipchat-btn span { pointer-events: none; -webkit-user-drag: none; }
#flipchat-pop {
  position: fixed; z-index: 2147483003; width: min(340px, calc(100vw - 20px)); max-height: min(60vh, 460px);
  display: none; flex-direction: column; gap: 8px; padding: 10px; border-radius: 12px;
  background: rgba(253,246,227,0.98); color: #586e75; border: 1px solid #e4dcc3;
  box-shadow: 0 8px 30px rgba(0,0,0,0.22), 0 1px 3px rgba(0,0,0,0.12);
  font-family: "SF Mono", ui-monospace, Menlo, Monaco, "DejaVu Sans Mono", monospace; font-size: 13px; line-height: 1.45;
  -webkit-touch-callout: none; transform-origin: top right; animation: fc-pop-in 0.14s ease-out;
}
#flipchat-pop.fc-open { display: flex; }
@keyframes fc-pop-in { from { opacity: 0; transform: scale(0.92); } to { opacity: 1; transform: scale(1); } }
#flipchat-pop .fc-pop-scroll { overflow-y: auto; -webkit-overflow-scrolling: touch; display: flex; flex-direction: column; gap: 8px; min-height: 0; }
#flipchat-pop .fc-pop-user { color: #073642; font-weight: 700; white-space: pre-wrap; word-break: break-word; }
#flipchat-pop .fc-pop-user::before { content: "~ $ "; color: #859900; }
#flipchat-pop .fc-pop-asst { white-space: pre-wrap; word-break: break-word; }
#flipchat-pop .fc-pop-asst.fc-pop-working { color: #93a1a1; }
#flipchat-pop .fc-pop-empty { color: #93a1a1; }
#flipchat-pop .fc-pop-row { display: flex; gap: 6px; align-items: center; }
#flipchat-pop .fc-pop-input { flex: 1; min-width: 0; font: inherit; font-size: 16px; padding: 7px 8px; border-radius: 6px;
  border: 1px solid #e4dcc3; background: #fdf6e3; color: #073642; outline: none; -webkit-user-select: text; user-select: text; }
#flipchat-pop .fc-pop-send, #flipchat-pop .fc-pop-reload { font: inherit; font-weight: 700; border: 0; border-radius: 6px; padding: 7px 10px; cursor: pointer; }
#flipchat-pop .fc-pop-send { background: transparent; color: #268bd2; }
#flipchat-pop .fc-pop-reload { background: #268bd2; color: #fdf6e3; align-self: flex-start; }
#flipchat-pop .fc-pop-asst.fc-pop-err { color: #dc322f; }
#flipchat-pop .fc-pop-retry { font: inherit; font-weight: 700; border: 1px solid #dc322f; border-radius: 6px; padding: 7px 12px; min-height: 36px;
  background: #fdf6e3; color: #dc322f; cursor: pointer; align-self: flex-start; -webkit-tap-highlight-color: transparent; touch-action: manipulation; }
#flipchat-pop .fc-pop-retry:active:not(:disabled) { background: #dc322f; color: #fdf6e3; }
#flipchat-pop .fc-pop-reload:disabled, #flipchat-pop .fc-pop-send:disabled, #flipchat-pop .fc-pop-retry:disabled { opacity: 0.45; cursor: default; }
#flipchat-back .fc-input { background: transparent; border: 0; color: #073642; caret-color: #586e75; font-family: inherit; font-size: 16px; padding-left: 4px; box-shadow: none; }
#flipchat-back .fc-input:focus { border: 0; outline: none; box-shadow: none; }
#flipchat-back .fc-input::placeholder { color: #93a1a1; }
#flipchat-back .fc-send-btn { background: transparent; color: #268bd2; font-family: inherit; font-weight: 700; }
#flipchat-back .fc-stop-btn { background: #fdf6e3; border-color: #dc322f; color: #dc322f; }
/* ── Image attachments (photo button, paste, drag-drop) ── */
#flipchat-back .fc-composer { flex-wrap: wrap; }
#flipchat-back .fc-input { min-width: 0; }
.fc-attach-btn { appearance: none; border: 0; background: transparent; width: 34px; height: 38px; padding: 0; flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center; color: #268bd2; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.fc-attach-btn:disabled { opacity: 0.4; cursor: default; }
.fc-attach-strip { order: -1; flex: 0 0 100%; display: flex; gap: 10px; overflow-x: auto; padding: 8px 8px 4px 2px; box-sizing: border-box; }
.fc-attach-item { position: relative; flex: none; width: 60px; height: 60px; }
.fc-attach-item img { width: 60px; height: 60px; object-fit: cover; border-radius: 8px; border: 1px solid #e4dcc3; display: block; background: #fdf6e3; }
.fc-attach-item.fc-busy img { opacity: 0.45; }
.fc-attach-x { position: absolute; top: -7px; right: -7px; width: 22px; height: 22px; border-radius: 11px; border: 0; padding: 0;
  background: #073642; color: #fdf6e3; font: 700 14px/22px -apple-system, system-ui, sans-serif; cursor: pointer; text-align: center; }
#flipchat-back .fc-msg-images { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
#flipchat-back .fc-msg-images img { max-width: min(160px, 100%); max-height: 160px; border-radius: 6px; border: 1px solid #e4dcc3;
  display: block; object-fit: cover; cursor: zoom-in; background: #eee8d5; }
#flipchat-back.fc-dragover { outline: 3px dashed #268bd2; outline-offset: -8px; }
#flipchat-viewer { position: fixed; inset: 0; z-index: 2147483600; background: rgba(0,0,0,0.92); display: flex;
  align-items: center; justify-content: center; cursor: zoom-out; -webkit-tap-highlight-color: transparent; }
#flipchat-viewer img { max-width: 100vw; max-height: 100vh; object-fit: contain; }
#flipchat-back .fc-bubble img.fc-inline-img { display: block; max-width: 100%; max-height: 360px; width: auto; height: auto; margin: 6px 0;
  border-radius: 6px; border: 1px solid #e4dcc3; cursor: zoom-in; background: #eee8d5; }
#flipchat-back .fc-bubble .fc-img-missing { color: #93a1a1; font-style: italic; }
.fc-attach-menu { position: fixed; z-index: 2147483300; background: #fdf6e3; border: 1px solid #e4dcc3; border-radius: 10px;
  box-shadow: 0 6px 24px rgba(0,0,0,0.18); padding: 4px; display: flex; flex-direction: column; min-width: 210px; }
.fc-attach-menu button { appearance: none; border: 0; background: transparent; text-align: left; padding: 12px 12px; border-radius: 7px;
  font: 600 15px/1.2 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: #073642; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.fc-attach-menu button:active { background: #eee8d5; }
#flipchat-btn.fc-in-chat { background: #eee8d5; color: #268bd2; border: 1px solid #e4dcc3; border-radius: 6px; box-shadow: none; }
`;
    document.head.appendChild(style);
  }

  // ── Build DOM (appended to document.documentElement, sibling of body) ─────

  function setFabIcon(inChat) {
    if (fabIconPath) {
      fabIconPath.setAttribute('d', inChat ? ICON_CHECK_PATH : ICON_PENCIL_PATH);
    }
    if (fabBtn) fabBtn.classList.toggle('fc-in-chat', !!inChat);
    if (fabBtn) {
      fabBtn.setAttribute('aria-label', inChat ? 'Done' : 'Edit app');
    }
  }

  function buildUI() {
    const svgNS = 'http://www.w3.org/2000/svg';

    // Top-left toggle button (sibling of gear icon, stays visible on both front and back)
    fabBtn = document.createElement('button');
    fabBtn.id = 'flipchat-btn';
    fabBtn.type = 'button';

    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '19');
    svg.setAttribute('height', '19');
    fabIconPath = document.createElementNS(svgNS, 'path');
    fabIconPath.setAttribute('fill', 'currentColor');
    svg.appendChild(fabIconPath);
    fabBtn.appendChild(svg);
    setFabIcon(false);

    const fabDot = document.createElement('span');
    fabDot.className = 'fc-fab-dot';
    fabBtn.appendChild(fabDot);

    // Prevent underlying tap zones (comic/epub/video) from firing
    fabBtn.addEventListener('touchstart', function (e) {
      e.stopPropagation();
    }, { passive: true });
    fabBtn.addEventListener('pointerdown', function (e) {
      e.stopPropagation();
      startLongPress(e);
    });
    fabBtn.addEventListener('pointermove', function (e) {
      if (lpStart && (Math.abs(e.clientX - lpStart.x) > 10 || Math.abs(e.clientY - lpStart.y) > 10)) cancelLongPress();
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (t) {
      fabBtn.addEventListener(t, cancelLongPress);
    });
    // Mouse/pen hover opens the quick chat (touch keeps press-and-hold; iOS taps report pointerType "touch").
    fabBtn.addEventListener('pointerenter', function (e) {
      if (!isHoverPointer(e)) return;
      clearHoverTimers();
      if (popOpen || isFlipped || isAnimating) return;
      hoverOpenTimer = setTimeout(function () {
        hoverOpenTimer = null;
        if (popOpen || isFlipped || isAnimating) return;
        openPopover();
        popViaHover = true;
        popPinned = false;
      }, HOVER_OPEN_MS);
    });
    fabBtn.addEventListener('pointerleave', function (e) {
      if (!isHoverPointer(e)) return;
      if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
      scheduleHoverClose();
    });
    fabBtn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    fabBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (lpFired) { lpFired = false; e.preventDefault(); return; }   // the long press already opened the popover
      if (isAnimating) return;
      if (popOpen && popViaHover && !popPinned) closePopover();   // hover peek: a click still flips to the editor
      else if (popOpen) { closePopover(); return; }   // while the popover is open, the pencil only closes it
      if (isFlipped) {
        flipToFront(false);
      } else {
        flipToBack();
      }
    });
    document.documentElement.appendChild(fabBtn);

    // Back panel
    backEl = document.createElement('div');
    backEl.id = 'flipchat-back';
    backEl.setAttribute('role', 'dialog');
    backEl.setAttribute('aria-label', 'App chat');

    // Minimal top spacer bar (clears the shared top-left button, minimal status pill on right)
    topBarEl = document.createElement('div');
    topBarEl.className = 'fc-topbar';

    statusPill = document.createElement('div');
    statusPill.className = 'fc-pill';
    const dot = document.createElement('span');
    dot.className = 'fc-pill-dot';
    statusText = document.createElement('span');
    statusText.textContent = '';
    statusPill.appendChild(dot);
    statusPill.appendChild(statusText);
    topBarEl.appendChild(statusPill);

    // Full agent transcripts (every run, with tool calls) live on the Appdock home server (:80).
    if (APP_SLUG) {
      const txLink = document.createElement('a');
      txLink.className = 'fc-tx-link';
      txLink.id = 'fc-tx-link';
      txLink.textContent = 'Transcripts';
      txLink.title = 'See every editor run in full, including tool calls';
      txLink.href = location.protocol + '//' + location.hostname + '/transcripts/' + encodeURIComponent(APP_SLUG);
      txLink.target = '_blank';
      txLink.rel = 'noopener';
      topBarEl.appendChild(txLink);

      // Design canvas: every screen of this app + flows, markup with Apple Pencil (served by Appdock on :80).
      const cvLink = document.createElement('a');
      cvLink.className = 'fc-tx-link';
      cvLink.id = 'fc-cv-link';
      cvLink.textContent = 'Canvas';
      cvLink.title = 'All screens of this app on a canvas; mark them up with Apple Pencil';
      cvLink.href = location.protocol + '//' + location.hostname + '/canvas/' + encodeURIComponent(APP_SLUG);
      cvLink.target = '_blank';
      cvLink.rel = 'noopener';
      topBarEl.appendChild(cvLink);
    }

    // Message list
    msgList = document.createElement('div');
    msgList.className = 'fc-messages';

    emptyStateEl = document.createElement('div');
    emptyStateEl.className = 'fc-empty';
    emptyStateEl.textContent = 'Ask to change anything in this app.';
    msgList.appendChild(emptyStateEl);

    // Composer
    const composer = document.createElement('div');
    composer.className = 'fc-composer';

    inputEl = document.createElement('textarea');
    inputEl.className = 'fc-input';
    inputEl.rows = 1;
    inputEl.placeholder = 'Ask to edit this app\u2026';
    inputEl.setAttribute('autocomplete', 'off');
    inputEl.addEventListener('input', function () { autoResizeInput(); syncComposerButtons(); });
    inputEl.addEventListener('keydown', function (e) {
      const isMobile =
        window.matchMedia('(pointer: coarse)').matches ||
        ('ontouchstart' in window && window.innerWidth < 768);
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isMobile) {
        e.preventDefault();
        handleSend();
      }
    });
    inputEl.addEventListener('focus', function () {
      setTimeout(syncVisualViewport, 120);
      setTimeout(syncVisualViewport, 350);
    });

    sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'fc-send-btn';
    sendBtn.textContent = 'Send';
    sendBtn.addEventListener('click', handleSend);

    stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'fc-stop-btn';
    stopBtn.setAttribute('aria-label', 'Stop');
    stopBtn.title = 'Stop';
    const stopSvg = document.createElementNS(svgNS, 'svg');
    stopSvg.setAttribute('viewBox', '0 0 24 24');
    stopSvg.setAttribute('width', '14');
    stopSvg.setAttribute('height', '14');
    const stopRect = document.createElementNS(svgNS, 'rect');
    stopRect.setAttribute('x', '5');
    stopRect.setAttribute('y', '5');
    stopRect.setAttribute('width', '14');
    stopRect.setAttribute('height', '14');
    stopRect.setAttribute('rx', '2.5');
    stopRect.setAttribute('fill', 'currentColor');
    stopSvg.appendChild(stopRect);
    stopBtn.appendChild(stopSvg);
    stopBtn.addEventListener('click', handleStop);

    if (imagesSupported) {
      attachStripEl = document.createElement('div');
      attachStripEl.className = 'fc-attach-strip';
      attachStripEl.style.display = 'none';
      fileInputEl = document.createElement('input');
      fileInputEl.type = 'file';
      fileInputEl.accept = 'image/*';
      fileInputEl.multiple = true;
      fileInputEl.style.display = 'none';
      fileInputEl.addEventListener('change', function () {
        const files = Array.prototype.slice.call(fileInputEl.files || []);
        fileInputEl.value = '';
        addImageFiles(files);
      });
      attachBtn = document.createElement('button');
      attachBtn.type = 'button';
      attachBtn.className = 'fc-attach-btn';
      attachBtn.setAttribute('aria-label', 'Attach photo');
      attachBtn.title = 'Attach photo';
      const aSvg = document.createElementNS(svgNS, 'svg');
      aSvg.setAttribute('viewBox', '0 0 24 24');
      aSvg.setAttribute('width', '22');
      aSvg.setAttribute('height', '22');
      aSvg.setAttribute('fill', 'none');
      aSvg.setAttribute('stroke', 'currentColor');
      aSvg.setAttribute('stroke-width', '2');
      aSvg.setAttribute('stroke-linecap', 'round');
      aSvg.setAttribute('stroke-linejoin', 'round');
      [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.5' }],
       ['circle', { cx: '9', cy: '10', r: '1.8' }],
       ['path', { d: 'M21 16l-5-5-9 9' }]].forEach(function (sp) {
        const el = document.createElementNS(svgNS, sp[0]);
        Object.keys(sp[1]).forEach(function (k) { el.setAttribute(k, sp[1][k]); });
        aSvg.appendChild(el);
      });
      attachBtn.appendChild(aSvg);
      attachBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (navigator.clipboard && typeof navigator.clipboard.read === 'function') toggleAttachMenu();
        else if (fileInputEl) fileInputEl.click();
      });
      document.addEventListener('paste', onPasteImages, true);
      const hasFiles = function (e) {
        const t = e.dataTransfer && e.dataTransfer.types;
        return !!t && Array.prototype.indexOf.call(t, 'Files') !== -1;
      };
      backEl.addEventListener('dragover', function (e) {
        if (!hasFiles(e)) return;
        e.preventDefault();
        backEl.classList.add('fc-dragover');
      });
      backEl.addEventListener('dragleave', function (e) {
        if (e.target === backEl || !backEl.contains(e.relatedTarget)) backEl.classList.remove('fc-dragover');
      });
      backEl.addEventListener('drop', function (e) {
        if (!hasFiles(e)) return;
        e.preventDefault();
        backEl.classList.remove('fc-dragover');
        addImageFiles(Array.prototype.slice.call(e.dataTransfer.files || []));
      });
      composer.appendChild(attachStripEl);
      composer.appendChild(fileInputEl);
      composer.appendChild(attachBtn);
    }
    composer.appendChild(inputEl);
    composer.appendChild(sendBtn);
    composer.appendChild(stopBtn);

    backEl.appendChild(topBarEl);
    backEl.appendChild(msgList);
    backEl.appendChild(composer);
    document.documentElement.appendChild(backEl);
    applyBackGeometry(false);

    // Toast element (for reload restart progress)
    toastEl = document.createElement('div');
    toastEl.id = 'flipchat-toast';
    document.documentElement.appendChild(toastEl);

    // VisualViewport listener for iOS keyboard safety
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncVisualViewport);
      window.visualViewport.addEventListener('scroll', syncVisualViewport);
    }
    window.addEventListener('resize', syncVisualViewport);
  }

  function applyBackGeometry(syncFab) {
    if (!backEl) return;
    const vv = window.visualViewport;
    const h = Math.round(vv ? vv.height : window.innerHeight);
    const t = Math.round(vv ? vv.offsetTop : 0);
    backEl.style.top = t + 'px';
    backEl.style.height = h + 'px';
    if (syncFab) {
      positionFab(t);
    }
  }

  function syncVisualViewport() {
    if (!backEl || !isFlipped || isAnimating) return;
    applyBackGeometry(true);
  }

  function autoResizeInput() {
    if (!inputEl) return;
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + 'px';
  }

  // ── 3D Flip Animation (with midpoint opacity swap) ────────────────────────

  function flipDuration() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 120 : 600;
  }

  // A transform on <body> makes it the containing block for position:fixed children (tab bar,
  // search button), so they jump to the bottom of the whole page during the flip and flash.
  // Measure them before, then offset them with the independent `translate` property so they
  // stay exactly where they were on screen for the whole flip; undo once the app is flat again.
  // Classic iOS linen, painted on <html> (the canvas behind the rotating app) only while flipping/flipped.
  const LINEN_NOISE = "url(\"data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160">' +
    '<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.9 0.04" numOctaves="2" seed="3"/>' +
    '<feColorMatrix values="0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 0 0.52  0 0 0 0.55 0"/></filter>' +
    '<rect width="100%" height="100%" filter="url(#n)"/>' +
    '<filter id="m"><feTurbulence type="fractalNoise" baseFrequency="0.04 0.9" numOctaves="2" seed="7"/>' +
    '<feColorMatrix values="0 0 0 0 0.45  0 0 0 0 0.45  0 0 0 0 0.47  0 0 0 0.45 0"/></filter>' +
    '<rect width="100%" height="100%" filter="url(#m)" opacity="0.8"/></svg>') + "\")";
  const LINEN_BG = LINEN_NOISE + ", " +
    "repeating-linear-gradient(0deg, rgba(255,255,255,0.025) 0 1px, rgba(0,0,0,0.05) 1px 2px), " +
    "repeating-linear-gradient(90deg, rgba(255,255,255,0.02) 0 1px, rgba(0,0,0,0.045) 1px 2px), " +
    "radial-gradient(ellipse at center, #3a3c41 0%, #26272b 100%)";
  let savedHtmlBg = null;
  function showLinen(on) {
    const h = document.documentElement;
    if (on) {
      if (savedHtmlBg === null) savedHtmlBg = { bg: h.style.background, att: h.style.backgroundAttachment };
      h.style.background = LINEN_BG;
      h.style.backgroundColor = '#2b2c30';
      h.style.backgroundAttachment = 'fixed';
    } else if (savedHtmlBg !== null) {
      h.style.background = savedHtmlBg.bg || '';
      h.style.backgroundAttachment = savedHtmlBg.att || '';
      savedHtmlBg = null;
    }
  }

  let pinnedFixed = [];
  function collectFixed() {
    const out = [];
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.closest && el.closest('#flipchat-back')) continue;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' || cs.display === 'none') continue;
      out.push({ el: el, r: el.getBoundingClientRect(), prev: el.style.translate });
    }
    return out;
  }
  function pinFixed(list) {
    unpinFixed();
    for (const it of list) {
      const r1 = it.el.getBoundingClientRect();
      const dx = Math.round(it.r.left - r1.left), dy = Math.round(it.r.top - r1.top);
      if (dx || dy) { it.el.style.translate = dx + 'px ' + dy + 'px'; pinnedFixed.push(it); }
    }
  }
  function unpinFixed() {
    for (const it of pinnedFixed) it.el.style.translate = it.prev || '';
    pinnedFixed = [];
  }

  // Thin slab edges (≈8px) so the card has thickness at the 90° point instead of vanishing.
  const EDGE_T = 8;
  let edgeEls = null;
  function edgeTf(el, deg, z) {
    const w = window.innerWidth;
    return 'perspective(1200px) translateZ(' + (z || 0) + 'px) rotateY(' + deg + 'deg) translateX(' + (el._side * w / 2) + 'px) rotateY(' + (el._side * 90) + 'deg)';
  }
  // Card recedes toward the linen (~0.88x at the midpoint) while turning, then comes back.
  const FLIP_DEPTH = -160;
  function cardTf(el, deg, z) {
    return 'perspective(1200px) translateZ(' + (z || 0) + 'px) rotateY(' + deg + 'deg)';
  }
  // op = [opacityBefore90, opacityAfter90] swaps instantly at exactly the 90deg keyframe,
  // in the same timeline as the rotation, so one face is always fully opaque.
  function flipAnim(el, tf, from, to, dur, op) {
    el.style.transition = 'none';
    el.style.transform = tf(el, to, 0);
    if (!el.animate) return;
    const a = op ? op[0] : 1, b = op ? op[1] : 1;
    const mid = tf(el, (from + to) / 2, FLIP_DEPTH);
    el.animate([
      { transform: tf(el, from, 0), opacity: a, offset: 0 },
      { transform: mid, opacity: a, offset: 0.5 },
      { transform: mid, opacity: b, offset: 0.5 },
      { transform: tf(el, to, 0), opacity: b, offset: 1 },
    ], { duration: dur, easing: 'ease-in-out' });
  }
  function ensureEdges() {
    if (edgeEls) return edgeEls;
    edgeEls = [1, -1].map(function (side) {
      const el = document.createElement('div');
      el._side = side;
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = 'position:fixed;top:0;left:calc(50% - ' + (EDGE_T / 2) + 'px);width:' + EDGE_T + 'px;' +
        'z-index:2147483000;pointer-events:none;visibility:hidden;backface-visibility:hidden;-webkit-backface-visibility:hidden;' +
        'background:linear-gradient(90deg,#141416 0%,#3b3b40 45%,#2a2a2e 70%,#111113 100%);' +
        'box-shadow:inset 0 0 0 0.5px rgba(255,255,255,0.08);';
      document.documentElement.appendChild(el);
      return el;
    });
    return edgeEls;
  }
  function edgeStart(deg) {
    const h = Math.round(window.visualViewport ? window.visualViewport.height : window.innerHeight);
    ensureEdges().forEach(function (el) {
      el.style.height = h + 'px';
      el.style.transition = 'none';
      el.style.transform = edgeTf(el, deg);
      el.style.visibility = 'visible';
    });
  }
  function edgeAnimate(from, to, dur) {
    ensureEdges().forEach(function (el) { flipAnim(el, edgeTf, from, to, dur); });
  }
  function edgeHide() {
    if (!edgeEls) return;
    edgeEls.forEach(function (el) { el.style.visibility = 'hidden'; el.style.transition = 'none'; });
  }

  function focusInput() {
    if (!inputEl || document.activeElement === inputEl) return;
    try { inputEl.focus({ preventScroll: true }); } catch (e) { try { inputEl.focus(); } catch (e2) {} }
  }

  function flipToBack() {
    if (isFlipped || isAnimating || !document.body) return;
    isAnimating = true;

    const body = document.body;
    const dur = flipDuration();
    savedScrollY = window.scrollY || document.documentElement.scrollTop || 0;

    if (!savedBodyInline) {
      savedBodyInline = {
        transform: body.style.transform,
        transformOrigin: body.style.transformOrigin,
        transition: body.style.transition,
        backfaceVisibility: body.style.backfaceVisibility,
        webkitBackfaceVisibility: body.style.webkitBackfaceVisibility,
        pointerEvents: body.style.pointerEvents,
        opacity: body.style.opacity,
      };
    }

    fabBtn.classList.add('fc-busy');
    positionFab(0);

    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const originY = Math.round(savedScrollY + vh / 2);
    body.style.transformOrigin = '50% ' + originY + 'px';
    body.style.backfaceVisibility = 'hidden';
    body.style.webkitBackfaceVisibility = 'hidden';
    body.style.transition = 'none';
    body.style.opacity = savedBodyInline.opacity || '';
    const fixedBefore = collectFixed();
    showLinen(true);
    body.style.transform = 'perspective(1200px) rotateY(0deg)';
    pinFixed(fixedBefore);

    applyBackGeometry(false);
    backEl.style.visibility = 'visible';
    if (msgList) msgList.scrollTop = msgList.scrollHeight; // start at the bottom, no jump after the flip
    backEl.style.pointerEvents = 'none';
    backEl.style.transition = 'none';
    backEl.style.opacity = '0';
    backEl.style.transform = 'perspective(1200px) rotateY(-180deg)';
    // Focus the text field now, while still inside the tap (iOS only raises the keyboard from a user gesture).
    focusInput();

    edgeStart(0);
    // Force reflow so start states commit before transition
    void body.offsetWidth;

    requestAnimationFrame(function () {
      flipAnim(body, cardTf, 0, 180, dur, [1, 0]);
      flipAnim(backEl, cardTf, -180, 0, dur, [0, 1]);
      edgeAnimate(0, 180, dur);

      setTimeout(function () {
        body.style.opacity = '0';
        backEl.style.opacity = '1';
        setFabIcon(true);
      }, Math.round(dur / 2));

      setTimeout(function () {
        body.style.opacity = '0';
        backEl.style.opacity = '1';
        backEl.style.transition = 'none';
        backEl.style.transform = 'none';
        backEl.style.pointerEvents = 'auto';
        body.style.pointerEvents = 'none';
        edgeHide();
        fabBtn.classList.remove('fc-busy');
        setFabIcon(true);
        isFlipped = true;
        isAnimating = false;
        fcEmit('open');
        syncVisualViewport();
        scrollToBottom(true);
        focusInput();
      }, dur + 20);
    });

    if (!historyLoaded) {
      loadHistory();
    } else if (running && currentJobId && !pollTimer) {
      startPolling(currentJobId, pollOffset);
    }
  }

  function flipToFront(hideBtnForReload) {
    if (!isFlipped || isAnimating || !document.body) {
      return Promise.resolve();
    }
    isAnimating = true;

    return new Promise(function (resolve) {
      const body = document.body;
      const dur = flipDuration();

      const hadFocus = !!(document.activeElement && backEl.contains(document.activeElement));
      if (hadFocus) {
        try { document.activeElement.blur(); } catch (_) {}
      }

      if (hideBtnForReload) {
        fabBtn.classList.add('fc-hidden');
      } else {
        fabBtn.classList.add('fc-busy');
      }
      positionFab(0);

      const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
      const originY = Math.round(savedScrollY + vh / 2);
      if (!hadFocus) {
        applyBackGeometry(false);
      }
      backEl.style.pointerEvents = 'none';
      backEl.style.transition = 'none';
      backEl.style.opacity = '1';
      backEl.style.transform = 'perspective(1200px) rotateY(0deg)';

      body.style.transformOrigin = '50% ' + originY + 'px';
      body.style.backfaceVisibility = 'hidden';
      body.style.webkitBackfaceVisibility = 'hidden';
      body.style.transition = 'none';
      body.style.opacity = '0';
      body.style.transform = 'perspective(1200px) rotateY(180deg)';
      edgeStart(180);

      void body.offsetWidth;

      requestAnimationFrame(function () {
        flipAnim(body, cardTf, 180, 0, dur, [0, 1]);
        flipAnim(backEl, cardTf, 0, -180, dur, [1, 0]);
        edgeAnimate(180, 0, dur);

        setTimeout(function () {
          backEl.style.opacity = '0';
          body.style.opacity = (savedBodyInline && savedBodyInline.opacity) || '';
          setFabIcon(false);
        }, Math.round(dur / 2));

        setTimeout(function () {
          // Remove transform & inline styles from body completely so fixed elements behave normally
          const orig = savedBodyInline || {};
          body.style.transform = orig.transform || '';
          body.style.transformOrigin = orig.transformOrigin || '';
          body.style.transition = orig.transition || '';
          body.style.backfaceVisibility = orig.backfaceVisibility || '';
          body.style.webkitBackfaceVisibility = orig.webkitBackfaceVisibility || '';
          body.style.pointerEvents = orig.pointerEvents || '';
          body.style.opacity = orig.opacity || '';
          savedBodyInline = null;
          unpinFixed();
          showLinen(false);
          edgeHide();

          backEl.style.opacity = '0';
          backEl.style.visibility = 'hidden';
          backEl.style.transition = 'none';
          backEl.style.transform = 'perspective(1200px) rotateY(-180deg)';

          fabBtn.classList.remove('fc-busy');
          setFabIcon(false);
          if (!hideBtnForReload) {
            fabBtn.classList.remove('fc-hidden');
            positionFab(0);
          }
          isFlipped = false;
          isAnimating = false;
          fcEmit('close');
          if (!hideBtnForReload) positionFab(0);
          resolve();
        }, dur + 20);
      });
    });
  }

  // ── Safe Markdown-subset Renderer (no innerHTML!) ─────────────────────────

  function safeHref(url) {
    const u = String(url || '').trim();
    return /^https?:\/\//i.test(u) ? u : null;
  }

  // Inline markdown -> DOM nodes (code, links, bold, italic). Never uses innerHTML.
  // Images in messages: ![alt](src) and bare image links. Local files (absolute paths or file://) are served by the
  // backend's /asset endpoint (only images inside the app folder, uploads or generated folders).
  const IMG_INLINE_RE = /!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|(^|\s)((?:https?:\/\/|file:\/\/|\/(?:home|tmp)\/)[^\s<>()"']+?\.(?:png|jpe?g|gif|webp)(?:\?[^\s<>()"']*)?)(?=$|[\s.,;:!?])/gi;

  function resolveImageSrc(u) {
    u = String(u || '').trim();
    if (!u) return null;
    if (/^https?:\/\/[^\s"'<>]+$/i.test(u)) return u;
    if (/^file:\/\//i.test(u)) u = decodeURI(u.replace(/^file:\/\//i, ''));
    if (u.indexOf(API) === 0) return u;
    if (/^\/(home|tmp|var|srv|opt|root|mnt|media)\//.test(u)) return assetsSupported ? API + 'asset?p=' + encodeURIComponent(u) : null;
    if (/^\/[^\/]/.test(u)) return u;            // the app's own URL path
    return null;
  }

  function makeInlineImage(src, alt) {
    const im = document.createElement('img');
    im.className = 'fc-inline-img';
    im.src = src;
    im.alt = alt || 'Image';
    im.loading = 'lazy';
    im.addEventListener('click', function () { openImageViewer(im.src); });
    im.addEventListener('load', function () { if (msgList && isNearBottom()) scrollToBottom(true); });
    im.addEventListener('error', function () {
      const sp = document.createElement('span');
      sp.className = 'fc-img-missing';
      sp.textContent = '[image not available' + (alt ? ': ' + alt : '') + ']';
      if (im.parentNode) im.parentNode.replaceChild(sp, im);
    });
    return im;
  }

  function appendInlineSafe(parent, text) {
    text = String(text || '');
    if (!/!\[|\.(png|jpe?g|gif|webp)/i.test(text)) return appendInlineCore(parent, text);
    IMG_INLINE_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = IMG_INLINE_RE.exec(text)) !== null) {
      const isMd = m[2] !== undefined;
      const src = resolveImageSrc(isMd ? m[2] : m[4]);
      if (!src) continue;
      const start = isMd ? m.index : m.index + (m[3] || '').length;
      if (start > last) appendInlineCore(parent, text.slice(last, start));
      parent.appendChild(makeInlineImage(src, isMd ? m[1] : ''));
      last = m.index + m[0].length;
    }
    if (last < text.length) appendInlineCore(parent, text.slice(last));
  }

  function appendInlineCore(parent, text) {
    const re = /(`[^`\n]+`)|\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(\*\*|__)(?=\S)([^\n]+?\S)\4|(\*|_)(?=\S)([^\n*_]+?\S)\6(?![A-Za-z0-9])|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) {
        const code = document.createElement('code');
        code.textContent = m[1].slice(1, -1);
        parent.appendChild(code);
      } else if (m[2] !== undefined) {
        const href = safeHref(m[3]);
        if (href) {
          const a = document.createElement('a');
          a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
          appendInlineSafe(a, m[2]);
          parent.appendChild(a);
        } else {
          appendInlineSafe(parent, m[2]); // file:// etc -> label only
        }
      } else if (m[4]) {
        const strong = document.createElement('strong');
        appendInlineSafe(strong, m[5]);
        parent.appendChild(strong);
      } else if (m[6]) {
        const em = document.createElement('em');
        appendInlineSafe(em, m[7]);
        parent.appendChild(em);
      } else if (m[8]) {
        const a = document.createElement('a');
        a.href = m[8]; a.target = '_blank'; a.rel = 'noopener noreferrer';
        a.textContent = m[8];
        parent.appendChild(a);
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  // Block markdown: fenced code, headings, lists, quotes, rules, paragraphs.
  function renderSafeText(container, rawText) {
    container.textContent = '';
    const lines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    let para = [];
    const flushPara = () => {
      if (!para.length) return;
      const p = document.createElement('p');
      para.forEach((ln, k) => { if (k) p.appendChild(document.createElement('br')); appendInlineSafe(p, ln); });
      container.appendChild(p);
      para = [];
    };
    const listRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
    while (i < lines.length) {
      const line = lines[i];
      const fence = line.match(/^\s*```/);
      if (fence) {
        flushPara();
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++;
        const pre = document.createElement('pre');
        pre.className = 'fc-codeblock';
        const code = document.createElement('code');
        code.textContent = buf.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }
      if (!line.trim()) { flushPara(); i++; continue; }
      const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (h) {
        flushPara();
        const el = document.createElement('div');
        el.className = 'fc-h fc-h' + Math.min(h[1].length, 3);
        appendInlineSafe(el, h[2]);
        container.appendChild(el);
        i++; continue;
      }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flushPara(); container.appendChild(document.createElement('hr')); i++; continue;
      }
      if (/^\s{0,3}>\s?/.test(line)) {
        flushPara();
        const bq = document.createElement('blockquote');
        const buf = [];
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s{0,3}>\s?/, '')); i++; }
        renderSafeText(bq, buf.join('\n'));
        container.appendChild(bq);
        continue;
      }
      const lm = line.match(listRe);
      if (lm) {
        flushPara();
        const ordered = /\d/.test(lm[2]);
        const list = document.createElement(ordered ? 'ol' : 'ul');
        if (ordered) { const n = parseInt(lm[2], 10); if (n > 1) list.start = n; }
        let li = null;
        while (i < lines.length) {
          const cur = lines[i];
          const cm = cur.match(listRe);
          if (cm && (/\d/.test(cm[2]) === ordered) && cm[1].length < 2) {
            li = document.createElement('li');
            appendInlineSafe(li, cm[3]);
            list.appendChild(li);
            i++;
          } else if (li && cur.trim() && /^\s+/.test(cur)) {
            const sub = cur.match(listRe);
            if (sub) {
              let ul = li.querySelector(':scope > ul, :scope > ol');
              if (!ul) { ul = document.createElement(/\d/.test(sub[2]) ? 'ol' : 'ul'); li.appendChild(ul); }
              const sli = document.createElement('li'); appendInlineSafe(sli, sub[3]); ul.appendChild(sli);
            } else {
              li.appendChild(document.createElement('br')); appendInlineSafe(li, cur.trim());
            }
            i++;
          } else break;
        }
        container.appendChild(list);
        continue;
      }
      para.push(line);
      i++;
    }
    flushPara();
  }

  // ── Message Rendering & Inline Reload ─────────────────────────────────────

  function hideEmptyState() {
    if (emptyStateEl && emptyStateEl.parentNode) {
      emptyStateEl.parentNode.removeChild(emptyStateEl);
    }
  }

  function showEmptyState() {
    if (emptyStateEl && !emptyStateEl.parentNode) {
      msgList.appendChild(emptyStateEl);
    }
  }

  function isNearBottom() {
    if (!msgList) return true;
    return msgList.scrollHeight - msgList.scrollTop - msgList.clientHeight < 90;
  }

  function scrollToBottom(force) {
    if (!msgList) return;
    if (force || isNearBottom()) {
      msgList.scrollTop = msgList.scrollHeight;
    }
  }

  function removeInlineReload() {
    if (inlineReloadWrap && inlineReloadWrap.parentNode) {
      inlineReloadWrap.parentNode.removeChild(inlineReloadWrap);
    }
    inlineReloadWrap = null;
  }

  function hasUnloadedChanges() {
    if (running) return false;
    if (backendChanged) return true;
    if (!latestChangedJobId) return false;
    try {
      return localStorage.getItem(RELOADED_JOB_KEY) !== latestChangedJobId;
    } catch (_) {
      return true;
    }
  }

  function syncInlineReloadButton(forceScroll) {
    removeInlineReload();
    if (!msgList || !hasUnloadedChanges()) return;

    const svgNS = 'http://www.w3.org/2000/svg';
    const wrap = document.createElement('div');
    wrap.className = 'fc-inline-reload';
    wrap.id = 'fc-inline-reload';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fc-reload-btn';

    const icon = document.createElementNS(svgNS, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('width', '15');
    icon.setAttribute('height', '15');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '2.4');
    icon.setAttribute('stroke-linecap', 'round');
    icon.setAttribute('stroke-linejoin', 'round');
    const p1 = document.createElementNS(svgNS, 'path');
    p1.setAttribute('d', 'M21 12a9 9 0 1 1-2.64-6.36');
    const p2 = document.createElementNS(svgNS, 'polyline');
    p2.setAttribute('points', '21 3 21 9 15 9');
    icon.appendChild(p1);
    icon.appendChild(p2);

    btn.appendChild(icon);
    btn.appendChild(document.createTextNode('Reload'));

    const errEl = document.createElement('div');
    errEl.className = 'fc-reload-err';

    btn.addEventListener('click', function () {
      handleReload(btn, errEl);
    });

    wrap.appendChild(btn);
    wrap.appendChild(errEl);
    msgList.appendChild(wrap);
    inlineReloadWrap = wrap;

    scrollToBottom(!!forceScroll);
  }

  // ── Image attachments ──────────────────────────────────────────────────────
  const IMG_MAX_EDGE = 2000;
  const IMG_MAX_COUNT = 8;

  function imageUrl(id) { return API + 'image?id=' + encodeURIComponent(id); }

  function loadImageEl(src) {
    return new Promise(function (resolve, reject) {
      const im = new Image();
      im.onload = function () { resolve(im); };
      im.onerror = function () { reject(new Error('This browser can\u2019t read that image format')); };
      im.src = src;
    });
  }

  // Downscale big photos to ~2000px JPEG on the client (HEIC works wherever the browser can decode it, e.g. Safari).
  async function prepareImage(file) {
    const type = String(file.type || '').toLowerCase();
    if (type === 'image/gif' && file.size <= 8000000) return file;
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImageEl(url);
      const w = img.naturalWidth, h = img.naturalHeight;
      if (!w || !h) throw new Error('Empty image');
      const webOk = type === 'image/jpeg' || type === 'image/png' || type === 'image/webp';
      if (webOk && Math.max(w, h) <= IMG_MAX_EDGE && file.size <= 1500000) return file;
      const scale = Math.min(1, IMG_MAX_EDGE / Math.max(w, h));
      const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(img, 0, 0, cw, ch);
      const blob = await new Promise(function (res) { c.toBlob(res, 'image/jpeg', 0.85); });
      if (!blob) throw new Error('Couldn\u2019t process that image');
      return blob;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Paste: listen on the whole document while the editor is open (iOS long-press > Paste, Cmd-V). Safari often
  // leaves clipboardData.files empty and only fills items (or the reverse), and some pasted images have no type,
  // so collect file entries from both, de-duplicated. If the event carries nothing readable, fall back to the
  // async Clipboard API (navigator.clipboard.read), which also backs the "Paste image" menu item.
  function clipboardImageFiles(cd) {
    const out = [];
    const seen = {};
    const add = function (f) {
      if (!f) return;
      const t = String(f.type || '');
      if (t && !/^image\//i.test(t)) return;
      const k = (f.name || '') + '|' + f.size + '|' + t;
      if (seen[k]) return;
      seen[k] = true;
      out.push(f);
    };
    let i;
    if (cd.files) for (i = 0; i < cd.files.length; i++) add(cd.files[i]);
    if (cd.items) for (i = 0; i < cd.items.length; i++) {
      const it = cd.items[i];
      if (it && it.kind === 'file' && (!it.type || /^image\//i.test(it.type))) { try { add(it.getAsFile()); } catch (_) {} }
    }
    return out;
  }

  function onPasteImages(e) {
    if (!imagesSupported || !isFlipped || !backEl) return;
    if (e.target && e.target.nodeType === 1 && !backEl.contains(e.target) && e.target !== document.body) return;
    const cd = e.clipboardData;
    if (!cd) return;
    const files = clipboardImageFiles(cd);
    let text = '';
    try { text = cd.getData('text/plain') || ''; } catch (_) {}
    if (files.length) {
      const junkText = !text.trim() || (text.length < 400 &&
        (/^\s*(https?:|file:|blob:|data:)\S*\s*$/i.test(text) || /\.(png|jpe?g|gif|webp|heic|heif|tiff?)\s*$/i.test(text.trim())));
      if (junkText) e.preventDefault();
      addImageFiles(files, true);
      return;
    }
    const types = Array.prototype.slice.call(cd.types || []);
    if (!text && (types.length === 0 || types.some(function (t) { return /^image\//i.test(t) || t === 'Files'; }))) {
      e.preventDefault();
      pasteImageFromClipboard(true);
    }
  }

  async function pasteImageFromClipboard(quiet) {
    if (!(navigator.clipboard && typeof navigator.clipboard.read === 'function')) {
      if (!quiet) showToast('This browser can\u2019t read images from the clipboard.', true);
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      const files = [];
      for (let i = 0; i < items.length; i++) {
        const t = (items[i].types || []).find(function (x) { return /^image\//i.test(x); });
        if (!t) continue;
        const blob = await items[i].getType(t);
        files.push(new File([blob], 'pasted.' + ((t.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '')), { type: t }));
      }
      if (files.length) addImageFiles(files, true);
      else if (!quiet) showToast('There\u2019s no image on the clipboard.', true);
    } catch (err) {
      if (!quiet) showToast('Couldn\u2019t read the clipboard: ' + (err && err.message ? err.message : String(err)), true);
    }
  }

  function closeAttachMenu() {
    if (attachMenuEl && attachMenuEl.parentNode) attachMenuEl.parentNode.removeChild(attachMenuEl);
    attachMenuEl = null;
    document.removeEventListener('pointerdown', onAttachMenuOutside, true);
  }

  function onAttachMenuOutside(e) {
    if (attachMenuEl && !attachMenuEl.contains(e.target) && e.target !== attachBtn && !(attachBtn && attachBtn.contains(e.target))) closeAttachMenu();
  }

  function toggleAttachMenu() {
    if (attachMenuEl) { closeAttachMenu(); return; }
    const menu = document.createElement('div');
    menu.className = 'fc-attach-menu';
    const item = function (label, fn) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', function (e) { e.stopPropagation(); closeAttachMenu(); fn(); });
      menu.appendChild(b);
    };
    item('Photo library or camera', function () { if (fileInputEl) fileInputEl.click(); });
    item('Paste image', function () { pasteImageFromClipboard(false); });
    document.documentElement.appendChild(menu);
    const r = attachBtn.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.round(r.left)) + 'px';
    menu.style.bottom = Math.round(window.innerHeight - r.top + 6) + 'px';
    attachMenuEl = menu;
    setTimeout(function () { document.addEventListener('pointerdown', onAttachMenuOutside, true); }, 0);
  }

  async function addImageFiles(files, fromPaste) {
    if (!imagesSupported) return;
    const imgs = (files || []).filter(function (f) {
      return f && (/^image\//i.test(f.type || '') || /\.(heic|heif|jpe?g|png|gif|webp)$/i.test(f.name || '') ||
        (fromPaste && !f.type));
    });
    if (!imgs.length) return;
    let room = IMG_MAX_COUNT - pendingImages.length - preparingImages;
    if (imgs.length > room) showToast('Up to ' + IMG_MAX_COUNT + ' images per message.', true);
    for (let i = 0; i < imgs.length && room > 0; i++, room--) {
      preparingImages++;
      syncComposerButtons();
      try {
        const blob = await prepareImage(imgs[i]);
        pendingImages.push({ blob: blob, url: URL.createObjectURL(blob), id: null });
      } catch (err) {
        showToast('Couldn\u2019t add image: ' + (err && err.message ? err.message : String(err)), true);
      } finally {
        preparingImages--;
        renderAttachStrip();
        syncComposerButtons();
      }
    }
  }

  function renderAttachStrip() {
    if (!attachStripEl) return;
    attachStripEl.textContent = '';
    attachStripEl.style.display = pendingImages.length ? '' : 'none';
    pendingImages.forEach(function (it, idx) {
      const item = document.createElement('div');
      item.className = 'fc-attach-item' + (uploadBusy ? ' fc-busy' : '');
      const im = document.createElement('img');
      im.src = it.url;
      im.alt = 'Image to send';
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'fc-attach-x';
      x.textContent = '\u00d7';
      x.setAttribute('aria-label', 'Remove image');
      x.disabled = uploadBusy;
      x.addEventListener('click', function () {
        const gone = pendingImages.splice(idx, 1)[0];
        if (gone && gone.blob) { try { URL.revokeObjectURL(gone.url); } catch (_) {} }
        renderAttachStrip();
        syncComposerButtons();
      });
      item.appendChild(im);
      item.appendChild(x);
      attachStripEl.appendChild(item);
    });
  }

  function clearPendingImages() {
    pendingImages.forEach(function (it) { if (it.blob) { try { URL.revokeObjectURL(it.url); } catch (_) {} } });
    pendingImages = [];
    renderAttachStrip();
  }

  async function uploadPendingImages() {
    const ids = [];
    for (let i = 0; i < pendingImages.length; i++) {
      const it = pendingImages[i];
      if (!it.id) {
        const resp = await fetch(API + 'upload', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': it.blob.type || 'image/jpeg' },
          body: it.blob,
        });
        const d = await resp.json().catch(function () { return {}; });
        if (!resp.ok || !d.id) throw new Error(d.error || ('Upload failed (' + resp.status + ')'));
        it.id = d.id;
      }
      ids.push(it.id);
    }
    return ids;
  }

  function restoreImageIds(ids) {
    (ids || []).forEach(function (id) { pendingImages.push({ blob: null, url: imageUrl(id), id: id }); });
    renderAttachStrip();
  }

  function openImageViewer(src) {
    const v = document.createElement('div');
    v.id = 'flipchat-viewer';
    const im = document.createElement('img');
    im.src = src;
    im.alt = 'Attached image';
    v.appendChild(im);
    const close = function () {
      if (v.parentNode) v.parentNode.removeChild(v);
      document.removeEventListener('keydown', onKey, true);
    };
    const onKey = function (e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    v.addEventListener('click', close);
    document.addEventListener('keydown', onKey, true);
    document.documentElement.appendChild(v);
  }

  function appendMessage(role, text, opts) {
    opts = opts || {};
    hideEmptyState();
    removeInlineReload();
    const shouldScroll = opts.forceScroll || isNearBottom();

    const wrap = document.createElement('div');
    wrap.className = 'fc-msg fc-' + role + (opts.error ? ' fc-msg-err' : '');

    if (Array.isArray(opts.interim) && opts.interim.length) {
      const ub = makeUpdatesBlock(opts.interim, false, false);
      if (ub) wrap.appendChild(ub);
    }

    const bubble = document.createElement('div');
    bubble.className = 'fc-bubble';
    renderSafeText(bubble, text);
    if (Array.isArray(opts.images) && opts.images.length) {
      const box = document.createElement('div');
      box.className = 'fc-msg-images';
      opts.images.forEach(function (id) {
        if (typeof id !== 'string') return;
        const im = document.createElement('img');
        im.src = imageUrl(id);
        im.alt = 'Attached image';
        im.loading = 'lazy';
        im.addEventListener('click', function () { openImageViewer(im.src); });
        im.addEventListener('load', function () { if (shouldScroll && isNearBottom()) scrollToBottom(true); });
        box.appendChild(im);
      });
      bubble.appendChild(box);
    }
    wrap.appendChild(bubble);
    if (opts.error && opts.retry) {
      attachRetryButton(wrap, opts.retry);
    }

    msgList.appendChild(wrap);
    if (shouldScroll) scrollToBottom(true);
    return wrap;
  }

  function attachRetryButton(wrap, retryPayload) {
    if (!wrap || !retryPayload) return;
    const text = typeof retryPayload.text === 'string' ? retryPayload.text : '';
    const images = Array.isArray(retryPayload.images) ? retryPayload.images.slice() : [];
    if (!text && !images.length) return;
    const payload = {
      text: text,
      images: images,
      userWrap: retryPayload.userWrap || null,
      immediate: !!retryPayload.immediate,
    };
    const prev = wrap.querySelector('.fc-retry-row');
    if (prev && prev.parentNode) prev.parentNode.removeChild(prev);
    wrap._fcRetry = payload;
    const row = document.createElement('div');
    row.className = 'fc-retry-row';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fc-retry-btn';
    btn.textContent = '↻ Retry';
    btn.disabled = !!running || uploadBusy || preparingImages > 0;
    btn.addEventListener('click', function () { handleRetry(payload, wrap); });
    row.appendChild(btn);
    wrap.appendChild(row);
  }

  function syncRetryButtons() {
    if (!msgList) return;
    const dis = !!running || uploadBusy || preparingImages > 0;
    const btns = msgList.querySelectorAll('.fc-retry-btn');
    for (let i = 0; i < btns.length; i++) btns[i].disabled = dis;
  }

  function makeUpdatesBlock(items, liveMode, expanded, onToggle) {
    const clean = (Array.isArray(items) ? items : [])
      .map(function (x) { return String(x || '').trim(); })
      .filter(Boolean);
    if (!clean.length) return null;
    const box = document.createElement('div');
    box.className = 'fc-updates' + (expanded ? ' fc-open' : '');
    let isOpen = !!expanded;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fc-updates-toggle';
    btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');

    const caret = document.createElement('span');
    caret.className = 'fc-updates-caret';
    caret.textContent = isOpen ? '\u25be' : '\u25b8';

    const label = document.createElement('span');
    label.className = 'fc-updates-label';
    label.textContent = clean.length === 1 ? '1 update' : (clean.length + ' updates');

    btn.appendChild(caret);
    btn.appendChild(label);

    if (liveMode) {
      const prev = document.createElement('span');
      prev.className = 'fc-updates-preview';
      prev.textContent = '\u00b7 ' + clean[clean.length - 1].replace(/\s+/g, ' ');
      btn.appendChild(prev);
    }

    const list = document.createElement('div');
    list.className = 'fc-updates-list';
    list.hidden = !isOpen;
    clean.forEach(function (msg) {
      const it = document.createElement('div');
      it.className = 'fc-updates-item';
      renderSafeText(it, msg);
      list.appendChild(it);
    });

    btn.addEventListener('click', function () {
      isOpen = !isOpen;
      list.hidden = !isOpen;
      box.classList.toggle('fc-open', isOpen);
      caret.textContent = isOpen ? '\u25be' : '\u25b8';
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      if (typeof onToggle === 'function') onToggle(isOpen);
    });

    box.appendChild(btn);
    box.appendChild(list);
    return box;
  }

  function ensureLiveTurn() {
    if (liveTurn) return liveTurn;
    hideEmptyState();
    removeInlineReload();
    const wrap = document.createElement('div');
    wrap.className = 'fc-msg fc-assistant fc-live';

    const updatesHost = document.createElement('div');
    updatesHost.className = 'fc-updates-host';
    const bubbleEl = document.createElement('div');
    bubbleEl.className = 'fc-bubble fc-working-line';
    bubbleEl.textContent = 'Working\u2026';

    wrap.appendChild(updatesHost);
    wrap.appendChild(bubbleEl);
    msgList.appendChild(wrap);
    scrollToBottom(true);

    liveTurn = {
      wrap: wrap,
      updatesHost: updatesHost,
      bubbleEl: bubbleEl,
      textByStep: Object.create(null),
      stepOrder: [],
      expanded: false,
      hasText: false,
    };
    return liveTurn;
  }

  function liveParts(turn) {
    return turn.stepOrder
      .map(function (k) { return turn.textByStep[k].trim(); })
      .filter(Boolean);
  }

  function updateLiveText(stepIndex, text, isDelta) {
    const turn = ensureLiveTurn();
    const key = stepIndex !== undefined && stepIndex !== null ? String(stepIndex) : '0';
    if (!Object.prototype.hasOwnProperty.call(turn.textByStep, key)) {
      turn.textByStep[key] = '';
      turn.stepOrder.push(key);
    }
    if (isDelta) {
      turn.textByStep[key] = turn.textByStep[key] + text;
    } else if (turn.textByStep[key] && text && turn.textByStep[key] !== text) {
      turn.textByStep[key] = turn.textByStep[key] + '\n\n' + text;
    } else {
      turn.textByStep[key] = text;
    }
    turn.hasText = true;
    const parts = liveParts(turn);
    turn.updatesHost.textContent = '';
    const ub = makeUpdatesBlock(parts, true, turn.expanded, function (open) { turn.expanded = open; });
    if (ub) turn.updatesHost.appendChild(ub);
    if (popOpen) renderPopover();
    scrollToBottom(false);
  }

  function finalizeLiveTurn(finalText, isError, retryPayload, interimList) {
    const turn = ensureLiveTurn();
    turn.wrap.classList.remove('fc-live');
    turn.bubbleEl.classList.remove('fc-working-line');
    if (isError) {
      turn.wrap.classList.add('fc-msg-err');
    }
    const parts = liveParts(turn);
    let interim = Array.isArray(interimList) ? interimList : null;
    if (!interim && parts.length > 1) {
      interim = parts.slice(0, -1);
    }
    const text = (finalText && String(finalText).trim()) ||
      (parts.length ? parts[parts.length - 1] : '') ||
      (isError ? 'Agent encountered an error.' : 'Done.');
    turn.updatesHost.textContent = '';
    if (interim && interim.length) {
      const ub = makeUpdatesBlock(interim, false, false);
      if (ub) turn.updatesHost.appendChild(ub);
    }
    renderSafeText(turn.bubbleEl, text);
    if (isError && retryPayload !== false) {
      const rp = retryPayload || (lastUserPrompt ? {
        text: lastUserPrompt.text,
        images: lastUserPrompt.images,
        userWrap: lastUserPrompt.userWrap,
        immediate: false,
      } : null);
      if (rp) attachRetryButton(turn.wrap, rp);
    }
    liveTurn = null;
    scrollToBottom(false);
  }

  // ── Status & Controls State ───────────────────────────────────────────────

  function setStatus(mode, label) {
    if (!statusPill || !statusText) return;
    statusPill.classList.remove('fc-working', 'fc-error');
    if (mode === 'working') statusPill.classList.add('fc-working');
    if (mode === 'error') statusPill.classList.add('fc-error');
    statusText.textContent = label || '';
  }

  // While working: empty box shows Stop; typing swaps in Send, which steers the running request.
  function syncComposerButtons() {
    const hasText = !!(inputEl && inputEl.value.trim()) || pendingImages.length > 0 || preparingImages > 0;
    if (sendBtn) {
      sendBtn.style.display = (!running || hasText) ? '' : 'none';
      sendBtn.disabled = uploadBusy || preparingImages > 0;
      sendBtn.textContent = uploadBusy ? 'Sending\u2026' : 'Send';
    }
    if (attachBtn) attachBtn.disabled = uploadBusy;
    if (stopBtn) {
      stopBtn.classList.toggle('fc-visible', running && !hasText);
    }
    if (inputEl) {
      inputEl.placeholder = running ? 'Add to this request\u2026' : 'Ask to edit this app\u2026';
    }
    syncRetryButtons();
  }

  let fcLastRunning = null;
  function updateRunningUI() {
    if (fcLastRunning !== running) { fcLastRunning = running; fcEmit('running', { running: running }); }
    if (fabBtn) {
      fabBtn.classList.toggle('fc-running', running);
    }
    if (popOpen) renderPopover();
    syncComposerButtons();
    if (running) {
      setStatus('working', 'Working\u2026');
      removeInlineReload();
    } else if (statusPill && !statusPill.classList.contains('fc-error')) {
      setStatus('idle', '');
    }
  }

  // ── API Actions ───────────────────────────────────────────────────────────

  // Background checks run after a reply; if one finds a problem it adds a note to the chat and may start a
  // quick fix run. Notice those (cheaply) while the chat is idle.
  var knownHistoryLen = null;
  var idleWatchBusy = false;
  setInterval(async function () {
    if (running || idleWatchBusy || !historyLoaded || document.hidden) return;
    idleWatchBusy = true;
    try {
      const resp = await fetch(API + 'status', { credentials: 'same-origin', cache: 'no-store' });
      if (resp.ok) {
        const st = await resp.json();
        if (!running && ((st.running && st.job_id) || (typeof st.history_len === 'number' && knownHistoryLen !== null && st.history_len !== knownHistoryLen))) {
          await loadHistory();
        }
      }
    } catch (_) {}
    idleWatchBusy = false;
  }, 5000);

  async function loadHistory() {
    try {
      const resp = await fetch(API + 'history', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!resp.ok) return;
      const data = await resp.json();
      historyLoaded = true;

      if (typeof data.backend_changed === 'boolean') {
        backendChanged = data.backend_changed;
      }

      msgList.textContent = '';
      inlineReloadWrap = null;
      latestChangedJobId = null;
      lastUserPrompt = null;

      const messages = Array.isArray(data.messages) ? data.messages : [];
      knownHistoryLen = messages.length;
      if (messages.length === 0) {
        showEmptyState();
      } else {
        for (let i = 0; i < messages.length; i++) {
          const m = messages[i];
          if (m.role === 'user') {
            const imgs = Array.isArray(m.images) ? m.images.slice() : [];
            const uWrap = appendMessage('user', m.text || '', {
              images: imgs.length ? imgs : null,
              error: false,
              forceScroll: false,
            });
            lastUserPrompt = { text: m.text || '', images: imgs, userWrap: uWrap };
          } else {
            if (Array.isArray(m.changed_files) && m.changed_files.length > 0 && m.job_id) {
              latestChangedJobId = m.job_id;
            }
            const isErr = m.status === 'error';
            let retry = null;
            if (isErr && !m.check) {
              let src = null;
              if (m.job_id) {
                for (let j = i - 1; j >= 0; j--) {
                  if (messages[j].role === 'user' && messages[j].job_id === m.job_id && !messages[j].steer) {
                    src = messages[j];
                    break;
                  }
                }
              }
              if (!src) {
                for (let j = i - 1; j >= 0; j--) {
                  if (messages[j].role === 'user') { src = messages[j]; break; }
                }
              }
              if (src) {
                retry = {
                  text: src.text || '',
                  images: Array.isArray(src.images) ? src.images.slice() : [],
                  userWrap: null,
                  immediate: false,
                };
              }
            }
            appendMessage('assistant', m.text || '', {
              images: null,
              interim: Array.isArray(m.interim) ? m.interim : null,
              error: isErr,
              retry: retry,
              forceScroll: false,
            });
          }
        }
      }

      running = !!data.running;
      currentJobId = data.job_id || null;
      updateRunningUI();

      if (running && currentJobId) {
        ensureLiveTurn();
        startPolling(currentJobId, 0);
      } else {
        syncInlineReloadButton(true);
      }
      scrollToBottom(true);
    } catch (_) {}
  }

  async function handleSteer(text, imageIds) {
    imageIds = imageIds || [];
    inputEl.value = '';
    autoResizeInput();
    const bubble = appendMessage('user', text, { forceScroll: true, images: imageIds });
    if (liveTurn && liveTurn.wrap) {
      msgList.appendChild(liveTurn.wrap);   // keep the "Working…" reply below the new message
      scrollToBottom(true);
    }
    syncComposerButtons();
    try {
      const resp = await fetch(API + 'steer', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(imageIds.length ? { message: text, images: imageIds } : { message: text }),
      });
      if (resp.ok) return;
      const data = await resp.json().catch(function () { return {}; });
      if (data.not_running) {
        // Run is wrapping up: send this as a normal message once it finishes.
        if (bubble && bubble.parentNode) bubble.parentNode.removeChild(bubble);
        if (text) pendingSend = (pendingSend ? pendingSend + '\n\n' : '') + text;
        pendingSendImages = pendingSendImages.concat(imageIds);
        if (!running) flushPendingSend();
        return;
      }
      throw new Error(data.error || ('Request failed (' + resp.status + ')'));
    } catch (err) {
      if (bubble && bubble.parentNode) bubble.parentNode.removeChild(bubble);
      if (inputEl && !inputEl.value.trim()) { inputEl.value = text; autoResizeInput(); }
      restoreImageIds(imageIds);
      syncComposerButtons();
      showToast('Couldn\u2019t send: ' + (err && err.message ? err.message : String(err)), false);
    }
  }

  function flushPendingSend() {
    if ((!pendingSend && !pendingSendImages.length) || running || !inputEl) return;
    const queued = pendingSend || '';
    const queuedImages = pendingSendImages;
    pendingSend = null;
    pendingSendImages = [];
    const typed = inputEl.value;
    inputEl.value = queued;
    handleSend(queuedImages).then(function () {
      if (typed.trim() && !inputEl.value.trim()) { inputEl.value = typed; autoResizeInput(); syncComposerButtons(); }
    });
  }

  async function handleSend(queuedImageIds) {
    if (!inputEl || uploadBusy || preparingImages > 0) return;
    const text = inputEl.value.trim();
    let imageIds = Array.isArray(queuedImageIds) ? queuedImageIds : [];
    const uploadFirst = !imageIds.length && pendingImages.length > 0;
    if (!text && !imageIds.length && !uploadFirst) return;
    if (uploadFirst) {
      uploadBusy = true;
      renderAttachStrip();
      syncComposerButtons();
      try {
        imageIds = await uploadPendingImages();
      } catch (err) {
        uploadBusy = false;
        renderAttachStrip();
        syncComposerButtons();
        showToast('Couldn\u2019t upload image: ' + (err && err.message ? err.message : String(err)), true);
        return;
      }
      uploadBusy = false;
      clearPendingImages();
      syncComposerButtons();
    }
    if (running) return handleSteer(text, imageIds);

    inputEl.value = '';
    autoResizeInput();
    return sendPrompt(text, imageIds);
  }

  async function sendPrompt(text, imageIds) {
    imageIds = Array.isArray(imageIds) ? imageIds.slice() : [];
    if (!text && !imageIds.length) return;
    setStatus('working', 'Working\u2026');
    const userWrap = appendMessage('user', text, { forceScroll: true, images: imageIds });
    lastUserPrompt = { text: text, images: imageIds, userWrap: userWrap };

    running = true;
    resultCount = 0;
    updateRunningUI();
    ensureLiveTurn();

    try {
      const resp = await fetch(API + 'send', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(imageIds.length ? { message: text, images: imageIds } : { message: text }),
      });
      const data = await resp.json().catch(function () { return {}; });
      if (!resp.ok) {
        running = false;
        finalizeLiveTurn(data.error || ('Request failed (' + resp.status + ')'), true, {
          text: text,
          images: imageIds,
          userWrap: userWrap,
          immediate: true,
        });
        setStatus('error', 'Error');
        updateRunningUI();
        syncInlineReloadButton(false);
        return;
      }
      currentJobId = data.job_id;
      pollOffset = 0;
      startPolling(currentJobId, 0);
    } catch (err) {
      running = false;
      finalizeLiveTurn('Network error: ' + (err && err.message ? err.message : String(err)), true, {
        text: text,
        images: imageIds,
        userWrap: userWrap,
        immediate: true,
      });
      setStatus('error', 'Error');
      updateRunningUI();
      syncInlineReloadButton(false);
    }
  }

  async function handleRetry(payload, errWrap) {
    if (!payload || running || uploadBusy || preparingImages > 0) return;
    if (errWrap) {
      const row = errWrap.querySelector('.fc-retry-row');
      if (row && row.parentNode) row.parentNode.removeChild(row);
      delete errWrap._fcRetry;
      if (payload.immediate) {
        if (errWrap.parentNode) errWrap.parentNode.removeChild(errWrap);
        if (payload.userWrap && payload.userWrap.parentNode === msgList) {
          msgList.removeChild(payload.userWrap);
        }
      }
    }
    await sendPrompt(payload.text || '', Array.isArray(payload.images) ? payload.images.slice() : []);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling(jobId, offset) {
    stopPolling();
    pollOffset = offset || 0;
    pollOnce(jobId);
  }

  async function pollOnce(jobId) {
    if (!running || currentJobId !== jobId) return;
    try {
      const url = API + 'poll?job=' + encodeURIComponent(jobId) + '&offset=' + pollOffset;
      const resp = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 403) {
          running = false;
          setStatus('error', 'Error');
          finalizeLiveTurn('Session expired. Reload to log in again.', true, false);
          updateRunningUI();
          return;
        }
        pollTimer = setTimeout(function () { pollOnce(jobId); }, POLL_MS * 2);
        return;
      }

      const data = await resp.json();
      if (typeof data.offset === 'number') {
        pollOffset = data.offset;
      }
      if (typeof data.backend_changed === 'boolean') {
        backendChanged = data.backend_changed;
      }

      const events = Array.isArray(data.events) ? data.events : [];
      let resultEvent = null;
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (!ev || !ev.type) continue;
        if (ev.type === 'text_delta') {
          updateLiveText(ev.step_index, ev.text || '', true);
        } else if (ev.type === 'text') {
          updateLiveText(ev.step_index, ev.text || '', false);
        } else if (ev.type === 'result') {
          resultEvent = ev;
          // A steered run may answer more than once; show each answer as it arrives.
          if (!data.done && ev.response) updateLiveText('result-' + (resultCount++), ev.response, false);
        }
      }

      if (data.done) {
        stopPolling();
        if (typeof data.history_len === 'number') knownHistoryLen = data.history_len;
        const finishedJobId = currentJobId;
        running = false;
        currentJobId = null;

        if (Array.isArray(data.changed_files) && data.changed_files.length > 0 && finishedJobId) {
          latestChangedJobId = finishedJobId;
        }

        const st = String(data.status || (resultEvent && resultEvent.status) || 'success').toLowerCase();
        const isErr = st === 'error' || st === 'failed';
        finalizeLiveTurn(data.final_text || (resultEvent ? resultEvent.response : ''), isErr, undefined, Array.isArray(data.interim) ? data.interim : null);
        setStatus(isErr ? 'error' : 'idle', isErr ? 'Error' : '');
        updateRunningUI();
        syncInlineReloadButton(true);
        flushPendingSend();
        return;
      }

      pollTimer = setTimeout(function () { pollOnce(jobId); }, POLL_MS);
    } catch (_) {
      pollTimer = setTimeout(function () { pollOnce(jobId); }, POLL_MS * 2);
    }
  }

  async function handleStop() {
    if (!running) return;
    pendingSend = null;
    pendingSendImages = [];
    stopBtn.disabled = true;
    try {
      await fetch(API + 'stop', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      stopPolling();
      running = false;
      currentJobId = null;
      finalizeLiveTurn('Stopped by user.', false);
      setStatus('idle', '');
      updateRunningUI();
      syncInlineReloadButton(false);
    } catch (_) {
      setStatus('error', 'Error');
    } finally {
      stopBtn.disabled = false;
    }
  }

  // ── Reload + Server Restart + Cache Busting ───────────────────────────────

  function showToast(text, isError) {
    if (!toastEl) return;
    toastEl.textContent = text;
    toastEl.classList.toggle('fc-toast-err', !!isError);
    toastEl.style.display = 'block';
    toastEl.onclick = isError ? function () { window.location.reload(); } : null;
  }

  function hideToast() {
    if (!toastEl) return;
    toastEl.style.display = 'none';
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function waitForNewBoot(oldBootId) {
    const deadline = Date.now() + RESTART_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(RESTART_POLL_MS);
      try {
        const resp = await fetch(API + 'status', {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (resp.ok) {
          const st = await resp.json();
          if (st && st.boot_id && st.boot_id !== oldBootId) {
            return true;
          }
        }
      } catch (_) {
        // Server is restarting; keep polling
      }
    }
    return false;
  }

  async function bustAllCaches() {
    if (window.caches && typeof window.caches.keys === 'function') {
      try {
        const keys = await window.caches.keys();
        await Promise.all(keys.map(function (k) { return window.caches.delete(k); }));
      } catch (_) {}
    }

    const urls = new Set();
    urls.add(window.location.href);
    const origin = window.location.origin;

    const scripts = document.querySelectorAll('script[src]');
    for (let i = 0; i < scripts.length; i++) {
      try {
        const u = new URL(scripts[i].getAttribute('src'), window.location.href);
        if (u.origin === origin) urls.add(u.href);
      } catch (_) {}
    }

    const links = document.querySelectorAll('link[rel="stylesheet"][href]');
    for (let i = 0; i < links.length; i++) {
      try {
        const u = new URL(links[i].getAttribute('href'), window.location.href);
        if (u.origin === origin) urls.add(u.href);
      } catch (_) {}
    }

    await Promise.all(
      Array.from(urls).map(function (u) {
        return fetch(u, { cache: 'reload', credentials: 'same-origin' }).catch(function () {});
      })
    );
  }

  async function handleReload(btn, errEl) {
    if (running) return;
    btn.disabled = true;
    if (errEl) {
      errEl.style.display = 'none';
      errEl.textContent = '';
    }

    let data;
    try {
      const resp = await fetch(API + 'prepare-reload', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      data = await resp.json().catch(function () { return {}; });
      if (!resp.ok) {
        const msg = data.error || ('Reload failed (' + resp.status + ')');
        if (errEl) {
          errEl.textContent = msg;
          errEl.style.display = 'block';
        }
        setStatus('error', 'Error');
        btn.disabled = false;
        scrollToBottom(true);
        return;
      }
    } catch (err) {
      const msg = 'Could not prepare reload: ' + (err && err.message ? err.message : String(err));
      if (errEl) {
        errEl.textContent = msg;
        errEl.style.display = 'block';
      }
      setStatus('error', 'Error');
      btn.disabled = false;
      scrollToBottom(true);
      return;
    }

    // Mark the latest changed job as reloaded so the inline button hides after reload
    if (latestChangedJobId) {
      try { localStorage.setItem(RELOADED_JOB_KEY, latestChangedJobId); } catch (_) {}
    }

    // Flip back to the front first, wait for animation to end
    await flipToFront(true);

    if (data && data.restart) {
      showToast(data.rebuild ? 'Rebuilding app\u2026' : 'Restarting app\u2026', false);
      const oldBoot = data.boot_id || currentBootId;
      const ok = await waitForNewBoot(oldBoot);
      if (!ok) {
        showToast('Server restart timed out \u2014 tap to reload', true);
        fabBtn.classList.remove('fc-hidden');
        btn.disabled = false;
        return;
      }
      showToast('Refreshing app\u2026', false);
    }

    await bustAllCaches();
    hideToast();
    window.location.reload();
  }

  // ── Long press on the pencil: compact inline chat (latest exchange + quick input) ──
  // Persistent: it does not block or dismiss on page interaction; tapping the pencil again closes it.

  let lpTimer = null;
  let lpStart = null;
  let lpFired = false;
  let popEl = null, popScroll = null, popUserEl = null, popAsstEl = null, popInput = null, popSend = null, popReloadWrap = null;
  let popOpen = false;
  let popObserver = null;
  // Hover (mouse/pen) opening of the quick chat
  const HOVER_OPEN_MS = 250, HOVER_CLOSE_MS = 400;
  let hoverOpenTimer = null, hoverCloseTimer = null;
  let popViaHover = false;   // opened by hovering the pencil (closes again when the pointer leaves)
  let popPinned = false;     // the user started using it (focus/typing/sent): stays until dismissed or outside click

  function isHoverPointer(e) { return !!e && (e.pointerType === 'mouse' || e.pointerType === 'pen'); }

  function clearHoverTimers() {
    if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
    if (hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = null; }
  }

  function popInUse() {
    return popPinned || (popInput && (document.activeElement === popInput || !!(popInput.value || '').trim()));
  }

  function scheduleHoverClose() {
    if (hoverCloseTimer) clearTimeout(hoverCloseTimer);
    hoverCloseTimer = null;
    if (!popOpen || !popViaHover) return;
    hoverCloseTimer = setTimeout(function () {
      hoverCloseTimer = null;
      if (!popOpen || !popViaHover || popInUse()) return;
      if ((fabBtn && fabBtn.matches(':hover')) || (popEl && popEl.matches(':hover'))) return;
      closePopover();
    }, HOVER_CLOSE_MS);
  }

  function onPopOutsideDown(e) {
    if (!popOpen || !popViaHover || !popPinned) return;
    if ((popEl && popEl.contains(e.target)) || (fabBtn && fabBtn.contains(e.target))) return;
    closePopover();
  }

  function startLongPress(e) {
    cancelLongPress();
    lpFired = false;
    if (isFlipped || isAnimating) return;
    if (e && e.button !== undefined && e.button !== 0) return;
    lpStart = { x: e.clientX, y: e.clientY };
    lpTimer = setTimeout(function () {
      lpTimer = null;
      lpFired = true;
      try { if (navigator.vibrate) navigator.vibrate(10); } catch (_) {}
      openPopover();
    }, LONG_PRESS_MS);
  }

  function cancelLongPress() {
    if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
    lpStart = null;
  }

  function buildPopover() {
    popEl = document.createElement('div');
    popEl.id = 'flipchat-pop';
    popEl.setAttribute('role', 'dialog');
    popEl.setAttribute('aria-label', 'Quick chat');
    ['pointerdown', 'touchstart', 'click'].forEach(function (t) {
      popEl.addEventListener(t, function (e) { e.stopPropagation(); }, t === 'touchstart' ? { passive: true } : false);
    });

    popScroll = document.createElement('div');
    popScroll.className = 'fc-pop-scroll';
    popUserEl = document.createElement('div');
    popUserEl.className = 'fc-pop-user';
    popAsstEl = document.createElement('div');
    popAsstEl.className = 'fc-pop-asst';
    popReloadWrap = document.createElement('div');
    popScroll.appendChild(popUserEl);
    popScroll.appendChild(popAsstEl);
    popScroll.appendChild(popReloadWrap);

    const row = document.createElement('form');
    row.className = 'fc-pop-row';
    popInput = document.createElement('input');
    popInput.className = 'fc-pop-input';
    popInput.type = 'text';
    popInput.autocomplete = 'off';
    popInput.setAttribute('enterkeyhint', 'send');
    popSend = document.createElement('button');
    popSend.type = 'submit';
    popSend.className = 'fc-pop-send';
    popSend.textContent = 'Send';
    row.appendChild(popInput);
    row.appendChild(popSend);
    row.addEventListener('submit', function (e) { e.preventDefault(); sendFromPopover(); });

    popEl.appendChild(popScroll);
    popEl.appendChild(row);
    document.documentElement.appendChild(popEl);
    popEl.addEventListener('pointerenter', function (e) {
      if (isHoverPointer(e) && hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = null; }
    });
    popEl.addEventListener('pointerleave', function (e) { if (isHoverPointer(e)) scheduleHoverClose(); });
    popInput.addEventListener('focus', function () { if (popViaHover) popPinned = true; });
    popInput.addEventListener('input', function () { if (popViaHover) popPinned = true; });
    // A hover-opened quick chat that is in use closes on a click outside it (the long-press one never did).
    document.addEventListener('pointerdown', onPopOutsideDown, true);

    // Stays open while the user keeps using the app (no backdrop, outside taps pass through);
    // only the pencil (or Escape) closes it.
    document.addEventListener('keydown', function (e) { if (popOpen && e.key === 'Escape') closePopover(); });
  }

  function placePopover() {
    if (!popEl || !fabBtn) return;
    const r = fabBtn.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    popEl.style.top = Math.round(Math.max(8, r.bottom + 8)) + 'px';
    popEl.style.right = Math.round(Math.max(10, vw - r.right)) + 'px';
    popEl.style.left = 'auto';
  }

  function latestExchange() {
    const msgs = msgList ? Array.prototype.slice.call(msgList.querySelectorAll('.fc-msg')) : [];
    let lastUser = -1;
    for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].classList.contains('fc-user')) { lastUser = i; break; } }
    const textOf = function (el) { const b = el.querySelector('.fc-bubble'); return ((b || el).textContent || '').trim(); };
    let asst = null;
    for (let i = msgs.length - 1; i > lastUser; i--) { if (!msgs[i].classList.contains('fc-user')) { asst = msgs[i]; break; } }
    if (!asst && lastUser < 0) {
      for (let i = msgs.length - 1; i >= 0; i--) { if (!msgs[i].classList.contains('fc-user')) { asst = msgs[i]; break; } }
    }
    return {
      user: lastUser >= 0 ? textOf(msgs[lastUser]) : '',
      assistant: asst ? textOf(asst) : '',
      error: !!(asst && asst.classList.contains('fc-msg-err')),
      retry: asst && asst._fcRetry ? asst._fcRetry : null,
      errWrap: asst || null,
    };
  }

  function renderPopover() {
    if (!popEl) return;
    const ex = latestExchange();
    popUserEl.style.display = ex.user ? '' : 'none';
    popUserEl.textContent = ex.user;
    let asst = ex.assistant;
    const lp = running && liveTurn ? liveParts(liveTurn) : [];
    const working = running && (!asst || asst === 'Working\u2026');
    if (running && lp.length) asst = lp[lp.length - 1] + ' (Working\u2026)';
    else if (!asst) asst = running ? 'Working\u2026' : (ex.user ? '' : 'No messages yet. Ask for a change below.');
    popAsstEl.textContent = asst;
    popAsstEl.className = 'fc-pop-asst' + (working ? ' fc-pop-working' : '') + (ex.error ? ' fc-pop-err' : '') + (!ex.user && !running ? ' fc-pop-empty' : '');
    popReloadWrap.textContent = '';
    if (!running && ex.error && ex.retry) {
      const rbtn = document.createElement('button');
      rbtn.type = 'button';
      rbtn.className = 'fc-pop-retry';
      rbtn.textContent = '↻ Retry';
      rbtn.disabled = uploadBusy || preparingImages > 0;
      rbtn.addEventListener('click', function () {
        if (popViaHover) popPinned = true;
        handleRetry(ex.retry, ex.errWrap);
      });
      popReloadWrap.appendChild(rbtn);
    }
    if (!running && hasUnloadedChanges()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fc-pop-reload';
      btn.textContent = 'Reload';
      btn.addEventListener('click', function () { closePopover(); handleReload(btn, null); });
      popReloadWrap.appendChild(btn);
    }
    popInput.placeholder = running ? 'Add to this request\u2026' : 'Ask to edit this app\u2026';
    popScroll.scrollTop = popScroll.scrollHeight;
  }

  function openPopover() {
    if (!popEl) buildPopover();
    popViaHover = false;
    popPinned = false;
    placePopover();
    renderPopover();
    popEl.classList.add('fc-open');
    popOpen = true;
    if (!popObserver && window.MutationObserver && msgList) {
      popObserver = new MutationObserver(function () { if (popOpen) renderPopover(); });
    }
    if (popObserver) popObserver.observe(msgList, { childList: true, subtree: true, characterData: true });
    if (!historyLoaded) loadHistory();
  }

  function closePopover() {
    if (!popEl) return;
    popEl.classList.remove('fc-open');
    popOpen = false;
    popViaHover = false;
    popPinned = false;
    clearHoverTimers();
    if (popObserver) popObserver.disconnect();
    try { popInput.blur(); } catch (_) {}
  }

  async function sendFromPopover() {
    const text = (popInput.value || '').trim();
    if (!text || !inputEl) return;
    popInput.value = '';
    if (popViaHover) popPinned = true;     // keep it open while the reply streams in
    popSend.disabled = true;
    try {
      inputEl.value = text;
      await handleSend();
    } finally {
      popSend.disabled = false;
      renderPopover();
    }
  }

  // Start once DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
