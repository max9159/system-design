#!/usr/bin/env node
// Auto Markdown preview for Claude Code hooks.
//   node md-preview.cjs record   <- PostToolUse (Write|Edit): queue the .md path touched by the agent
//   node md-preview.cjs open     <- Stop: render each queued .md to HTML once and open it in the default browser
// Kill switch: env CLAUDE_MD_PREVIEW=0, or create a file named "disabled" next to this script.
// Never blocks the session: every path exits 0 and prints nothing to stdout.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

const HOOK_DIR = __dirname;
const QUEUE_DIR = path.join(HOOK_DIR, 'queue');
const HTML_DIR = path.join(HOOK_DIR, 'html');
const MAX_TABS_PER_TURN = 5;
const MD_EXT = /\.(md|markdown)$/i;

// Browser libraries: pinned versions from jsDelivr. The SRI hash makes the browser reject a changed file.
const CDN = 'https://cdn.jsdelivr.net/npm/';
const LIBS = {
  cssLight: ['github-markdown-css@5.8.1/github-markdown-light.css', 'sha384-1OvkOJbErPn5c5EUXI8yk4/631aHO2Mr3O4LNSG5Nt44u95e0H52qZdeg68ntum6'],
  cssDark: ['github-markdown-css@5.8.1/github-markdown-dark.css', 'sha384-zK5tmCaB05WYuRfCHaMrOJAgIErORoIojJtB/QOoQIRe2Q+W6X6J0hAgE9ajtQT4'],
  marked: ['marked@15.0.12/marked.min.js', 'sha384-948ahk4ZmxYVYOc+rxN1H2gM1EJ2Duhp7uHtZ4WSLkV4Vtx5MUqnV+l7u9B+jFv+'],
  purify: ['dompurify@3.2.4/dist/purify.min.js', 'sha384-eEu5CTj3qGvu9PdJuS+YlkNi7d2XxQROAFYOr59zgObtlcux1ae1Il3u7jvdCSWu'],
  mermaid: ['mermaid@11.4.1/dist/mermaid.min.js', 'sha384-rbtjAdnIQE/aQJGEgXrVUlMibdfTSa4PQju4HDhN3sR2PmaKFzhEafuePsl9H/9I'],
};

// Paths that get written often and should never pop a browser tab.
const CLAUDE_CONFIG_DIR = path.resolve(HOOK_DIR, '..', '..'); // <CONFIG_DIR>, e.g. ~/.claude
const EXCLUDE_DIRS = [CLAUDE_CONFIG_DIR, os.tmpdir()].map(norm);
const EXCLUDE_SEGMENTS = /[\\/](node_modules|\.git)[\\/]/i;

function norm(p) {
  return path.resolve(p).toLowerCase();
}

function isDisabled() {
  return process.env.CLAUDE_MD_PREVIEW === '0' || fs.existsSync(path.join(HOOK_DIR, 'disabled'));
}

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function queueFile(sessionId) {
  const safe = String(sessionId || 'default').replace(/[^\w.-]/g, '_');
  return path.join(QUEUE_DIR, `${safe}.txt`);
}

function shouldPreview(filePath) {
  if (!filePath || !MD_EXT.test(filePath)) return false;
  if (EXCLUDE_SEGMENTS.test(filePath)) return false;
  const n = norm(filePath);
  return !EXCLUDE_DIRS.some((d) => n === d || n.startsWith(d + path.sep));
}

function record(input) {
  const ti = input.tool_input || {};
  const tr = input.tool_response || {};
  let filePath = ti.file_path || tr.filePath;
  if (!filePath) return;
  if (!path.isAbsolute(filePath) && input.cwd) filePath = path.join(input.cwd, filePath);
  if (!shouldPreview(filePath)) return;
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.appendFileSync(queueFile(input.session_id), path.resolve(filePath) + '\n', 'utf8');
}

function splitFrontMatter(md) {
  const m = md.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return m ? { front: m[1], body: md.slice(m[0].length) } : { front: '', body: md };
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function toScriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/[\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16));
}

// ---- Preview page ------------------------------------------------------------
// HEAD_JS, PAGE_CSS and PAGE_JS are String.raw so backslashes stay as written.
// They must not contain a backtick or a dollar sign followed by an opening brace.

// 16px icons (paths only, so the source stays ASCII).
const ICON = {
  menu: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12v1.5H2zM2 7.25h12v1.5H2zM2 11.5h12V13H2z"/></svg>',
  auto: '<svg class="i-auto" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0a8 8 0 1 0 0 16A8 8 0 0 0 8 0zm0 1.5v13a6.5 6.5 0 0 1 0-13z"/></svg>',
  light: '<svg class="i-light" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3.2"/><path d="M7.25 0h1.5v2.5h-1.5zM7.25 13.5h1.5V16h-1.5zM0 7.25h2.5v1.5H0zM13.5 7.25H16v1.5h-2.5zM2.1 3.2l1.1-1.1 1.8 1.8-1.1 1.1zM11 12.1l1.1-1.1 1.8 1.8-1.1 1.1zM2.1 12.8l1.8-1.8 1.1 1.1-1.8 1.8zM11 3.9l1.8-1.8 1.1 1.1-1.8 1.8z"/></svg>',
  dark: '<svg class="i-dark" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 .5a7.5 7.5 0 1 0 9.5 9.5A6 6 0 0 1 6 .5z"/></svg>',
  up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l6 6-1.1 1.1-4.15-4.15V14h-1.5V4.95L3.1 9.1 2 8z"/></svg>',
};

// Runs in <head> before the page is drawn: applies the saved theme and sidebar
// state so the page doesn't flash, and defines mdpApplyTheme() for PAGE_JS.
const HEAD_JS = String.raw`
(function () {
  var root = document.documentElement;
  function get(k) { try { return localStorage.getItem('mdPreview.' + k); } catch (e) { return null; } }
  window.mdpApplyTheme = function (pref) {
    if (pref !== 'light' && pref !== 'dark') pref = 'auto';
    var dark = pref === 'dark' || (pref === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.setAttribute('data-pref', pref);
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    document.getElementById('css-light').media = dark ? 'not all' : 'all';
    document.getElementById('css-dark').media = dark ? 'all' : 'not all';
  };
  window.mdpApplyTheme(get('theme'));
  var w = parseInt(get('sidebarWidth'), 10);
  if (w >= 180 && w <= 640) root.style.setProperty('--sw', w + 'px');
  if (get('sidebar') === 'closed' || window.matchMedia('(max-width: 900px)').matches) root.classList.add('sb-closed');
})();
`;

const PAGE_CSS = String.raw`
:root { --sw: 280px; }
html[data-theme="light"] { --bg: #ffffff; --fg: #1f2328; --muted: #59636e; --border: #d1d9e0; --panel: #f6f8fa; --hover: #eaeef2; --accent: #0969da; --active: #ddf4ff; color-scheme: light; }
html[data-theme="dark"] { --bg: #0d1117; --fg: #f0f6fc; --muted: #9198a1; --border: #3d444d; --panel: #151b23; --hover: #262c36; --accent: #4493f8; --active: #1b2a3c; color-scheme: dark; }
body { margin: 0; background: var(--bg); color: var(--fg); }
#main { margin-left: var(--sw); transition: margin-left .15s; }
.sb-closed #main, .no-toc #main { margin-left: 0; }
.markdown-body { box-sizing: border-box; max-width: 980px; margin: 0 auto; padding: 32px 45px 96px; }
.markdown-body :is(h1, h2, h3, h4, h5, h6) { scroll-margin-top: 16px; }
.preview-meta { font-size: 12px; color: var(--muted); margin: 0 96px 16px 0; word-break: break-all; }
.mermaid { background: transparent; text-align: center; }
.ui, .ui button, .ui input { font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; }
#progress { position: fixed; top: 0; left: 0; height: 2px; width: 0; background: var(--accent); z-index: 30; }
#sidebar { position: fixed; top: 0; bottom: 0; left: 0; width: var(--sw); box-sizing: border-box; display: flex; flex-direction: column; background: var(--panel); border-right: 1px solid var(--border); z-index: 20; transition: transform .15s; }
.sb-closed #sidebar { transform: translateX(-100%); }
.no-toc #sidebar, .no-toc #btn-toc { display: none; }
#sidebar header { padding: 14px 14px 8px; }
#doc-title { font-weight: 600; word-break: break-all; margin-bottom: 8px; }
#toc-filter { width: 100%; box-sizing: border-box; padding: 5px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--fg); }
#toc { position: relative; flex: 1; overflow-y: auto; margin: 0; padding: 4px 8px 16px; list-style: none; }
#toc a { display: block; padding: 3px 8px; border-radius: 6px; color: var(--fg); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#toc a:hover { background: var(--hover); }
#toc a.active { background: var(--active); color: var(--accent); font-weight: 600; }
#toc .empty { padding: 3px 8px; color: var(--muted); }
#resizer { position: absolute; top: 0; right: -3px; width: 6px; height: 100%; cursor: col-resize; }
#resizer:hover, #resizer:focus-visible, #resizer.dragging { background: var(--accent); opacity: .5; outline: none; }
.dragging-sb, .dragging-sb * { cursor: col-resize !important; user-select: none; }
.dragging-sb #main, .dragging-sb #sidebar { transition: none; }
#toolbar { position: fixed; top: 10px; right: 12px; display: flex; gap: 6px; z-index: 25; }
.btn { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); color: var(--fg); cursor: pointer; }
.btn:hover { background: var(--hover); }
.btn svg { width: 16px; height: 16px; fill: currentColor; }
#btn-theme svg { display: none; }
html[data-pref="auto"] #btn-theme .i-auto, html[data-pref="light"] #btn-theme .i-light, html[data-pref="dark"] #btn-theme .i-dark { display: block; }
#btn-top { position: fixed; right: 16px; bottom: 16px; z-index: 25; width: 40px; height: 40px; padding: 0; justify-content: center; border-radius: 50%; opacity: 0; pointer-events: none; transition: opacity .2s; }
#btn-top.show { opacity: 1; pointer-events: auto; }
.code-wrap { position: relative; }
.copy-btn { position: absolute; top: 8px; right: 8px; height: 26px; padding: 0 8px; font-size: 12px !important; opacity: 0; transition: opacity .15s; }
.code-wrap:hover .copy-btn, .copy-btn:focus-visible { opacity: 1; }
@media (max-width: 900px) {
  #main { margin-left: 0; }
  #sidebar { width: min(var(--sw), 85vw); box-shadow: 0 8px 24px rgba(0, 0, 0, .3); }
  #resizer { display: none; }
  .markdown-body { padding: 56px 16px 80px; }
  .preview-meta { margin-right: 0; }
}
@media print {
  #sidebar, #toolbar, #btn-top, #progress, .copy-btn { display: none !important; }
  #main { margin-left: 0 !important; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

// Runs after the libraries. Order: content, heading ids, links, diagrams, then the
// page controls, which are wrapped in try/catch so a bug there can't blank the preview.
const PAGE_JS = String.raw`
(function () {
  var root = document.documentElement;
  var el = document.getElementById('content');
  var smooth = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  var narrow = window.matchMedia('(max-width: 900px)');
  function get(k) { try { return localStorage.getItem('mdPreview.' + k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem('mdPreview.' + k, v); } catch (e) {} }

  // 1. Content
  if (window.marked && window.DOMPurify) {
    el.innerHTML = DOMPurify.sanitize(marked.parse(md, { gfm: true }));
  } else {
    // CDN unreachable: show the source instead of a blank page.
    var pre = document.createElement('pre');
    pre.style.whiteSpace = 'pre-wrap';
    pre.textContent = 'Could not load the libraries from cdn.jsdelivr.net. Showing the Markdown source.\n\n' + md;
    el.replaceChildren(pre);
  }

  // 2. GitHub-style heading ids, so TOC links work.
  var headings = Array.prototype.slice.call(el.querySelectorAll('h1,h2,h3,h4,h5,h6'));
  var used = {};
  headings.forEach(function (h) {
    var id = h.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    if (used[id] !== undefined) id += '-' + ++used[id]; else used[id] = 0;
    h.id = id;
  });

  // 3. Links. <base> points at the md folder, so handle #links in the page.
  document.addEventListener('click', function (e) {
    var a = e.target.closest('a[href^="#"]');
    if (!a) return;
    e.preventDefault();
    var t = document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)));
    if (t) t.scrollIntoView({ behavior: smooth });
    if (narrow.matches && a.closest('#toc')) root.classList.add('sb-closed');
  });
  // Web links open in a new tab, so the preview stays open.
  el.querySelectorAll('a[href^="http://"], a[href^="https://"]').forEach(function (a) {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });

  // 4. Mermaid. Keep each diagram's source so it can be redrawn when the theme changes.
  var diagrams = [];
  if (window.mermaid) {
    el.querySelectorAll('pre > code.language-mermaid').forEach(function (code) {
      var div = document.createElement('div');
      div.className = 'mermaid';
      div.textContent = code.textContent;
      diagrams.push({ el: div, src: code.textContent });
      code.parentElement.replaceWith(div);
    });
  }
  function drawDiagrams() {
    if (!window.mermaid || !diagrams.length) return;
    diagrams.forEach(function (d) { d.el.removeAttribute('data-processed'); d.el.textContent = d.src; });
    mermaid.initialize({ startOnLoad: false, theme: root.getAttribute('data-theme') === 'dark' ? 'dark' : 'default', securityLevel: 'strict' });
    mermaid.run({ nodes: diagrams.map(function (d) { return d.el; }) }).catch(function (e) { console.error(e); });
  }
  drawDiagrams();

  // 5. Page controls
  try {
    // Copy buttons on code blocks
    el.querySelectorAll('pre').forEach(function (pre) {
      var code = pre.querySelector('code');
      if (!code) return;
      var wrap = document.createElement('div');
      wrap.className = 'code-wrap';
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn copy-btn';
      b.textContent = 'Copy';
      b.addEventListener('click', function () {
        copyText(code.textContent).then(function () { b.textContent = 'Copied'; }, function () { b.textContent = 'Copy failed'; })
          .then(function () { setTimeout(function () { b.textContent = 'Copy'; }, 1500); });
      });
      wrap.appendChild(b);
    });
    function copyText(s) {
      // The Clipboard API can refuse (for example when the page isn't focused), so fall back.
      if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(s).catch(function () { return legacyCopy(s); });
      return legacyCopy(s);
    }
    function legacyCopy(s) {
      return new Promise(function (ok, fail) {
        var ta = document.createElement('textarea');
        ta.value = s;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var done = false;
        try { done = document.execCommand('copy'); } catch (e) {}
        ta.remove();
        if (done) ok(); else fail();
      });
    }

    // Contents sidebar
    var toc = document.getElementById('toc');
    var filter = document.getElementById('toc-filter');
    var items = [];
    if (headings.length < 2) root.classList.add('no-toc');
    var minLevel = 6;
    headings.forEach(function (h) { minLevel = Math.min(minLevel, +h.tagName.charAt(1)); });
    headings.forEach(function (h) {
      var level = +h.tagName.charAt(1);
      var li = document.createElement('li');
      var a = document.createElement('a');
      a.setAttribute('href', '#' + encodeURIComponent(h.id));
      a.textContent = h.textContent.trim();
      a.title = a.textContent;
      a.style.paddingLeft = (8 + (level - minLevel) * 14) + 'px';
      li.appendChild(a);
      toc.appendChild(li);
      items.push({ h: h, a: a, li: li });
    });
    var empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No matching sections';
    empty.hidden = true;
    toc.appendChild(empty);
    filter.addEventListener('input', function () {
      var q = filter.value.trim().toLowerCase();
      var shown = 0;
      items.forEach(function (it) {
        var hit = !q || it.a.textContent.toLowerCase().indexOf(q) !== -1;
        it.li.hidden = !hit;
        if (hit) shown++;
      });
      empty.hidden = shown > 0;
    });
    filter.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { filter.value = ''; filter.dispatchEvent(new Event('input')); }
    });

    // Show or hide the sidebar. The choice is remembered on wide windows only.
    document.getElementById('btn-toc').addEventListener('click', function () {
      var open = root.classList.contains('sb-closed');
      root.classList.toggle('sb-closed', !open);
      if (!narrow.matches) set('sidebar', open ? 'open' : 'closed');
    });
    narrow.addEventListener('change', function (e) {
      root.classList.toggle('sb-closed', e.matches || get('sidebar') === 'closed');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && narrow.matches) root.classList.add('sb-closed');
    });

    // Resize the sidebar by dragging its edge, or with the arrow keys. Double-click resets.
    var resizer = document.getElementById('resizer');
    function width() { return parseInt(getComputedStyle(root).getPropertyValue('--sw'), 10) || 280; }
    function setWidth(w) {
      w = Math.max(180, Math.min(640, Math.round(w)));
      root.style.setProperty('--sw', w + 'px');
      resizer.setAttribute('aria-valuenow', String(w));
      return w;
    }
    resizer.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      try { resizer.setPointerCapture(e.pointerId); } catch (err) {}
      resizer.classList.add('dragging');
      root.classList.add('dragging-sb');
      function move(ev) { setWidth(ev.clientX); }
      function up(ev) {
        try { resizer.releasePointerCapture(ev.pointerId); } catch (err) {}
        resizer.removeEventListener('pointermove', move);
        resizer.removeEventListener('pointerup', up);
        resizer.classList.remove('dragging');
        root.classList.remove('dragging-sb');
        set('sidebarWidth', String(width()));
      }
      resizer.addEventListener('pointermove', move);
      resizer.addEventListener('pointerup', up);
    });
    resizer.addEventListener('keydown', function (e) {
      var step = e.key === 'ArrowLeft' ? -20 : e.key === 'ArrowRight' ? 20 : 0;
      if (!step) return;
      e.preventDefault();
      set('sidebarWidth', String(setWidth(width() + step)));
    });
    resizer.addEventListener('dblclick', function () {
      root.style.removeProperty('--sw');
      set('sidebarWidth', '');
      resizer.setAttribute('aria-valuenow', String(width()));
    });
    resizer.setAttribute('aria-valuenow', String(width()));

    // Highlight the current section, reading progress, and the back-to-top button.
    var progress = document.getElementById('progress');
    var topBtn = document.getElementById('btn-top');
    var current = null;
    var ticking = false;
    function keepVisible(a) {
      var t = a.offsetTop, b = t + a.offsetHeight;
      if (t < toc.scrollTop) toc.scrollTop = t - 8;
      else if (b > toc.scrollTop + toc.clientHeight) toc.scrollTop = b - toc.clientHeight + 8;
    }
    function onScroll() {
      ticking = false;
      var max = document.documentElement.scrollHeight - window.innerHeight;
      progress.style.width = (max > 0 ? Math.min(100, window.scrollY / max * 100) : 0) + '%';
      topBtn.classList.toggle('show', window.scrollY > 400);
      if (!items.length) return;
      var active = items[0];
      var atBottom = max > 0 && window.scrollY >= max - 2;
      for (var i = 0; i < items.length; i++) {
        var y = items[i].h.getBoundingClientRect().top;
        if (y <= 80 || (atBottom && y < window.innerHeight)) active = items[i];
        else if (!atBottom) break;
      }
      if (active !== current) {
        if (current) current.a.classList.remove('active');
        active.a.classList.add('active');
        current = active;
        keepVisible(active.a);
      }
    }
    window.addEventListener('scroll', function () {
      if (!ticking) { ticking = true; requestAnimationFrame(onScroll); }
    }, { passive: true });
    window.addEventListener('resize', onScroll);
    onScroll();
    topBtn.addEventListener('click', function () { window.scrollTo({ top: 0, behavior: smooth }); });

    // Theme: Auto (follow the system), Light, Dark. Shared by every preview tab.
    var labels = { auto: 'Auto', light: 'Light', dark: 'Dark' };
    var order = ['auto', 'light', 'dark'];
    var themeBtn = document.getElementById('btn-theme');
    var themeLabel = document.getElementById('theme-label');
    function applyTheme(pref) {
      var before = root.getAttribute('data-theme');
      window.mdpApplyTheme(pref);
      var p = root.getAttribute('data-pref');
      themeLabel.textContent = labels[p];
      themeBtn.title = 'Theme: ' + labels[p] + '. Click to change.';
      if (root.getAttribute('data-theme') !== before) drawDiagrams();
    }
    applyTheme(root.getAttribute('data-pref'));
    themeBtn.addEventListener('click', function () {
      var next = order[(order.indexOf(root.getAttribute('data-pref')) + 1) % order.length];
      set('theme', next);
      applyTheme(next);
    });
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
      if (root.getAttribute('data-pref') === 'auto') applyTheme('auto');
    });
    window.addEventListener('storage', function (e) {
      if (e.key === 'mdPreview.theme') applyTheme(e.newValue);
    });
  } catch (e) {
    console.error(e);
  }
})();
`;

function renderHtml(mdPath) {
  const { front, body } = splitFrontMatter(fs.readFileSync(mdPath, 'utf8'));
  const lib = (name, attr) => `${attr}="${CDN}${LIBS[name][0]}" integrity="${LIBS[name][1]}" crossorigin="anonymous"`;
  const baseHref = pathToFileURL(path.dirname(mdPath) + path.sep).href;
  const title = path.basename(mdPath);
  const stamp = new Date().toLocaleString();
  return `<!DOCTYPE html>
<html lang="en" data-theme="light" data-pref="auto"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<base href="${baseHref}">
<link id="css-light" rel="stylesheet" ${lib('cssLight', 'href')}>
<link id="css-dark" rel="stylesheet" media="not all" ${lib('cssDark', 'href')}>
<script>${HEAD_JS}</script>
<style>${PAGE_CSS}</style>
</head><body>
<div id="progress" class="ui"></div>
<nav id="sidebar" class="ui" aria-label="Contents">
  <header>
    <div id="doc-title">${escapeHtml(title)}</div>
    <input id="toc-filter" type="search" placeholder="Filter sections" aria-label="Filter sections" autocomplete="off">
  </header>
  <ul id="toc"></ul>
  <div id="resizer" role="separator" aria-orientation="vertical" aria-label="Resize contents" aria-valuemin="180" aria-valuemax="640" tabindex="0" title="Drag to resize. Double-click to reset."></div>
</nav>
<div id="toolbar" class="ui">
  <button id="btn-toc" class="btn" type="button" title="Show or hide contents" aria-label="Show or hide contents">${ICON.menu}</button>
  <button id="btn-theme" class="btn" type="button">${ICON.auto}${ICON.light}${ICON.dark}<span id="theme-label">Auto</span></button>
</div>
<button id="btn-top" class="btn ui" type="button" title="Back to top" aria-label="Back to top">${ICON.up}</button>
<main id="main">
<article class="markdown-body">
  <div class="preview-meta">${escapeHtml(mdPath)} &middot; rendered ${escapeHtml(stamp)}</div>
  ${front ? `<details><summary>front matter</summary><pre><code>${escapeHtml(front)}</code></pre></details>` : ''}
  <div id="content"></div>
</article>
</main>
<script ${lib('marked', 'src')}></script>
<script ${lib('purify', 'src')}></script>
<script ${lib('mermaid', 'src')}></script>
<script>
const md = ${toScriptJson(body)};
${PAGE_JS}</script>
</body></html>`;
}

function htmlPathFor(mdPath) {
  const hash = crypto.createHash('sha1').update(norm(mdPath)).digest('hex').slice(0, 10);
  const base = path.basename(mdPath).replace(/\.(md|markdown)$/i, '').replace(/[^\w.\-\u4e00-\u9fff]/g, '_');
  return path.join(HTML_DIR, `${base}-${hash}.html`);
}

function openInBrowser(htmlPath) {
  if (process.env.CLAUDE_MD_PREVIEW_NO_OPEN === '1') return;
  const child =
    process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${htmlPath}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [htmlPath], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

function open(input) {
  const qf = queueFile(input.session_id);
  if (!fs.existsSync(qf)) return;
  const lines = fs.readFileSync(qf, 'utf8').split(/\r?\n/).filter(Boolean);
  fs.unlinkSync(qf);
  const seen = new Set();
  const files = [];
  for (const f of lines) {
    const key = norm(f);
    if (seen.has(key) || !fs.existsSync(f)) continue;
    seen.add(key);
    files.push(f);
  }
  fs.mkdirSync(HTML_DIR, { recursive: true });
  for (const f of files.slice(0, MAX_TABS_PER_TURN)) {
    try {
      const out = htmlPathFor(f);
      fs.writeFileSync(out, renderHtml(f), 'utf8');
      openInBrowser(out);
    } catch {
      // one bad file must not stop the others
    }
  }
}

try {
  if (!isDisabled()) {
    const mode = process.argv[2];
    const input = readStdin();
    if (mode === 'record') record(input);
    else if (mode === 'open') open(input);
  }
} catch {
  // never block the session
}
process.exit(0);
