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
  css: ['github-markdown-css@5.8.1/github-markdown.css', 'sha384-fykOnyQrzwZG6n5lS8ztU9pMfq4/l7OGFRYvFfTfkaulaTazR46JUlMnH5yl/EQq'],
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

function renderHtml(mdPath) {
  const { front, body } = splitFrontMatter(fs.readFileSync(mdPath, 'utf8'));
  const lib = (name, attr) => `${attr}="${CDN}${LIBS[name][0]}" integrity="${LIBS[name][1]}" crossorigin="anonymous"`;
  const baseHref = pathToFileURL(path.dirname(mdPath) + path.sep).href;
  const title = path.basename(mdPath);
  const stamp = new Date().toLocaleString();
  return `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<base href="${baseHref}">
<link rel="stylesheet" ${lib('css', 'href')}>
<style>
  body { margin: 0; background: #fff; }
  @media (prefers-color-scheme: dark) { body { background: #0d1117; } }
  .markdown-body { box-sizing: border-box; max-width: 980px; margin: 0 auto; padding: 32px 45px; }
  .preview-meta { font-size: 12px; opacity: .6; margin-bottom: 16px; word-break: break-all; }
  .mermaid { background: transparent; text-align: center; }
</style>
</head><body>
<article class="markdown-body">
  <div class="preview-meta">${escapeHtml(mdPath)} &middot; rendered ${escapeHtml(stamp)}</div>
  ${front ? `<details><summary>front matter</summary><pre><code>${escapeHtml(front)}</code></pre></details>` : ''}
  <div id="content"></div>
</article>
<script ${lib('marked', 'src')}></script>
<script ${lib('purify', 'src')}></script>
<script ${lib('mermaid', 'src')}></script>
<script>
  const md = ${toScriptJson(body)};
  const el = document.getElementById('content');
  if (window.marked && window.DOMPurify) {
    el.innerHTML = DOMPurify.sanitize(marked.parse(md, { gfm: true }));
  } else {
    // CDN unreachable: show the source instead of a blank page.
    const pre = document.createElement('pre');
    pre.style.whiteSpace = 'pre-wrap';
    pre.textContent = 'Could not load the libraries from cdn.jsdelivr.net. Showing the Markdown source.\\n\\n' + md;
    el.replaceChildren(pre);
  }
  // GitHub-style heading ids so TOC links work; <base> points at the md folder, so handle #links in-page.
  const used = {};
  el.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((h) => {
    let id = h.textContent.trim().toLowerCase().replace(/[^\\p{L}\\p{N}\\s_-]/gu, '').replace(/\\s/g, '-');
    if (used[id] !== undefined) id += '-' + ++used[id]; else used[id] = 0;
    h.id = id;
  });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    e.preventDefault();
    const t = document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)));
    if (t) t.scrollIntoView();
  });
  if (window.mermaid) el.querySelectorAll('pre > code.language-mermaid').forEach((code) => {
    const div = document.createElement('div');
    div.className = 'mermaid';
    div.textContent = code.textContent;
    code.parentElement.replaceWith(div);
  });
  if (window.mermaid) {
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'default', securityLevel: 'strict' });
    mermaid.run({ querySelector: '.mermaid' }).catch((e) => console.error(e));
  }
</script>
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
