<!-- omit in toc -->
# Claude Code Markdown Preview Hook — Full Design and Implementation

> After the agent writes or edits a `.md` file with Write or Edit, this hook renders it to HTML at the end of the turn and opens it in the default browser. It replaces switching to VS Code or Cursor and opening Markdown Preview by hand. If you only want to install it, the [quick start](../README.md#quick-start) is enough.

- Status: in use (Windows 11 + Node v22 + global Claude Code hooks). The first version loaded its libraries from a local folder; the version in this folder loads them from a CDN. On 2026-12-18 a new Claude Code session installed it by following the README, and a second new session triggered it, which opened the preview in Chrome. See §12.3 for each result and §12.4 for what was not tested
- Implemented: 2026-12-14
- Applies to: Claude Code (CLI and IDE extension). Needs only Node.js, with no npm install. Verified only on Windows so far

<!-- omit in toc -->
## 📋 Table of Contents

- [1. Problem and goals](#1-problem-and-goals)
- [2. Design decisions](#2-design-decisions)
- [3. Architecture](#3-architecture)
- [4. File layout](#4-file-layout)
- [5. Hook configuration (settings.json)](#5-hook-configuration-settingsjson)
- [6. Hook stdin contract](#6-hook-stdin-contract)
- [7. Script design details](#7-script-design-details)
- [8. HTML preview page design](#8-html-preview-page-design)
- [9. Security](#9-security)
- [10. Front-end libraries (CDN)](#10-front-end-libraries-cdn)
- [11. Installation steps](#11-installation-steps)
- [12. Verification and test results](#12-verification-and-test-results)
- [13. Pitfalls hit during implementation](#13-pitfalls-hit-during-implementation)
- [14. Known limitations](#14-known-limitations)
- [15. Disabling, removing, and customizing](#15-disabling-removing-and-customizing)
- [16. Full source: md-preview.cjs](#16-full-source-md-previewcjs)
- [17. Markdown test fixture](#17-markdown-test-fixture)

---

## 1. Problem and goals

**The problem**: after the agent creates or updates a Markdown file (a design doc, a handoff, an analysis report), you have to switch to VS Code or Cursor, find the file, and open it as HTML with a Markdown Preview extension. With many files this gets tedious.

**Goals**

| # | Requirement | Description |
|---|---|---|
| G1 | Automatic | No manual step after the agent writes or edits a Markdown file |
| G2 | Viewed in a browser | The rendered result appears in a browser, not inside the editor |
| G3 | No tab flood | Editing the same file several times in one turn opens one tab, and it shows the final version |
| G4 | Rendering quality | GitHub styling, GFM tables, Mermaid diagrams, YAML front matter, TOC anchors |
| G5 | Content stays local | Markdown content is never uploaded. The page contacts only the CDN, to fetch its libraries (remote resources that the Markdown itself references are the exception; see §14, item 12) |
| G6 | Stays out of the agent's way | A hook failure must not block the session, and nothing may be injected into the model's context |

**Non-goals**: live-reloading a single tab, and catching changes made by other agents (Codex, the Cursor agent) or by saving a file by hand.

## 2. Design decisions

| Decision | Choice | Rejected alternatives and why |
|---|---|---|
| Trigger | **Claude Code hooks** (`PostToolUse` + `Stop`) | A file-watching daemon: needs an extra background process, also opens the browser when a person saves a file, and can't tell whether the agent made the change |
| When to open | **Once at the end of each turn (`Stop`), deduplicated by file** | Opening on every write: the agent often makes several Edits to one file, so you would get a pile of tabs showing half-finished content. Live reload in a single tab: needs a local HTTP server and is the most complex option |
| Scope | **Global user settings** (`<CONFIG_DIR>/settings.json`) | A single project: this is a personal reading habit and has nothing to do with any one project |
| Rendering | **Render in the browser, with pinned libraries loaded from a CDN (jsDelivr) and checked with SRI** | Storing the libraries locally: works offline, but adds about 2.6 MB of third-party files to copy, license, and upgrade. Static conversion in Node (markdown-it): needs npm install, and Mermaid is hard to turn into an image locally |
| Passing the Markdown | **Embed the source in the HTML as JSON at render time** | Reading the .md with `fetch()`: Chrome blocks this on `file://` pages because of CORS |
| Opening the page | **`cmd /c start "" "<html>"`** (hands it to the OS default `.html` handler) | Hard-coding the Chrome path: not portable. VS Code CLI: can't trigger an extension's "Open in Browser" command from outside |

> What the CDN sees: the browser downloads JS and CSS files from jsDelivr, as it does for any website. The Markdown is embedded in the local HTML file and is not part of those requests.

## 3. Architecture

### 3.1 Flow (sequence)

```mermaid
sequenceDiagram
    autonumber
    participant A as Claude Code Agent
    participant CC as Claude Code Harness
    participant R as md-preview.cjs record
    participant Q as queue/<session_id>.txt
    participant O as md-preview.cjs open
    participant H as html/<name>-<hash>.html
    participant B as Default browser
    participant J as jsDelivr CDN

    A->>CC: Write / Edit foo.md
    CC->>R: PostToolUse (stdin JSON)
    R->>R: filter by extension / excluded paths
    R->>Q: append absolute path
    A->>CC: Edit foo.md again, Write bar.md ...
    CC->>R: PostToolUse ×N
    R->>Q: append ×N (may repeat)
    A-->>CC: turn ends
    CC->>O: Stop (stdin JSON)
    O->>Q: read, then delete
    O->>O: dedupe + drop deleted files + cap at 5
    O->>H: renderHtml(): embed md, reference CDN libraries
    O->>B: cmd /c start "" H (detached)
    B->>J: GET pinned libraries (or browser cache)
    J-->>B: JS / CSS, checked against SRI hashes
    B->>B: marked → DOMPurify → heading id → mermaid.run() → page controls
```

### 3.2 Components (flowchart)

```mermaid
flowchart LR
    subgraph CC[Claude Code]
      PTU["PostToolUse<br/>matcher: Write / Edit / MultiEdit"]
      STOP["Stop"]
    end
    subgraph HOOK["CONFIG_DIR/hooks/md-preview/"]
      SCRIPT["md-preview.cjs"]
      QUEUE[("queue/*.txt")]
      HTML[("html/*.html")]
    end
    BROWSER["Default browser<br/>file://"]
    CDN["jsDelivr CDN<br/>marked · DOMPurify · mermaid · github-markdown-css"]

    PTU -- "node md-preview.cjs record" --> SCRIPT
    STOP -- "node md-preview.cjs open" --> SCRIPT
    SCRIPT -- append --> QUEUE
    SCRIPT -- read + delete --> QUEUE
    SCRIPT -- write --> HTML
    SCRIPT -- "cmd start" --> BROWSER
    BROWSER -- load --> HTML
    BROWSER -- "script src = https://... + SRI" --> CDN
```

### 3.3 Key design principles

1. **Two phases**: `record` only records and never renders, because it runs on every Edit and must be very fast. `open` does the rendering and opening, once per turn.
2. **Isolated by session**: queue files are named after `session_id`, so Claude Code sessions running at the same time never open each other's files.
3. **Output stays out of the repo**: HTML goes into `html/` in the hook folder, so it never shows up in any repo's `git status`.
4. **Stable file names**: the HTML file name is `<md file name>-<first 10 characters of sha1(normalized absolute path)>.html`, so the same Markdown file always overwrites the same HTML. `html/` grows only with the number of different Markdown files, and nothing cleans it up automatically (see §14).
5. **Never blocks**: every path exits 0 and prints nothing to stdout. JSON on a Stop hook's stdout could be read as `decision: block`, and `PostToolUse` output could be injected into the model's context.

## 4. File layout

```text
<CONFIG_DIR>/                         # ~/.claude by default, or the directory set in CLAUDE_CONFIG_DIR
├── settings.json                     # add the hooks block here (§5)
└── hooks/
    └── md-preview/
        ├── md-preview.cjs            # the only program (§16)
        ├── disabled                  # (optional) turns everything off while it exists
        ├── queue/                    # created at run time: <session_id>.txt, one absolute md path per line
        └── html/                     # created at run time: <name>-<hash10>.html
```

> The script works out `<CONFIG_DIR>` with `path.resolve(__dirname, '..', '..')` so that it can ignore Markdown inside the Claude config directory. **The script must live in `<CONFIG_DIR>/hooks/md-preview/`.** If you put it at a different depth, change the `CLAUDE_CONFIG_DIR` constant.

## 5. Hook configuration (settings.json)

Templates: [`settings.windows.example.json`](../claude-settings/settings.windows.example.json) and [`settings.macos-linux.example.json`](../claude-settings/settings.macos-linux.example.json).

Merge this into the top level of `<CONFIG_DIR>/settings.json`. **Don't overwrite** an existing `hooks` key; if you already have `PostToolUse` or `Stop` arrays, append these two objects to them.

**Windows** (use forward slashes in paths to avoid JSON escaping problems, and replace `<you>` with your account name):

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Write|Edit|MultiEdit",
        "hooks": [
          {
            "type": "command",
            "command": "node \"C:/Users/<you>/.claude/hooks/md-preview/md-preview.cjs\" record",
            "timeout": 10
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"C:/Users/<you>/.claude/hooks/md-preview/md-preview.cjs\" open",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

**macOS/Linux**: change the commands to `node "$HOME/.claude/hooks/md-preview/md-preview.cjs" record` and `open`. The script already has branches for `open` and `xdg-open`.

What the settings mean:

| Field | Value | Reason |
|---|---|---|
| `PostToolUse.matcher` | `Write\|Edit\|MultiEdit` | Covers every file tool that writes files. `MultiEdit` may no longer exist in newer versions; keeping it does no harm |
| `Stop` | No matcher | The Stop event doesn't take a matcher |
| `timeout` | 10 / 30 seconds | A safety net. Normally record takes < 100ms and open < 500ms |
| Command form | `node "<abs path>" <mode>` | The same form as an existing statusLine setting that is known to work on Windows. Doesn't depend on bash or jq |

## 6. Hook stdin contract

Claude Code passes JSON to the hook on stdin. The script uses only these fields:

| Mode | Field | Used for |
|---|---|---|
| record | `session_id` | Choosing the queue file name |
| record | `tool_input.file_path` | Path of the file that was written (main source) |
| record | `tool_response.filePath` | Fallback source |
| record | `cwd` | Turning `file_path` into an absolute path when it is relative |
| open | `session_id` | Finding this session's queue file |

> The examples below are **illustrative**. They follow the Claude Code hook documentation and were not captured from real calls. The script depends only on the fields in the table, so it doesn't matter whether the others are present. Testing confirmed only that `session_id` and `tool_input.file_path` can be read correctly from a real PostToolUse call.

Example `PostToolUse` input:

```json
{
  "session_id": "<session-uuid>",
  "cwd": "D:\\GitHub\\some-repo",
  "hook_event_name": "PostToolUse",
  "tool_name": "Edit",
  "tool_input": { "file_path": "D:\\GitHub\\some-repo\\docs\\design.md", "old_string": "...", "new_string": "..." },
  "tool_response": { "filePath": "D:\\GitHub\\some-repo\\docs\\design.md" }
}
```

Example `Stop` input:

```json
{ "session_id": "<session-uuid>", "hook_event_name": "Stop", "stop_hook_active": false }
```

Output contract: **stdout is always empty and the exit code is always 0**. The exception is when the program itself can't load, such as a syntax error; Claude Code then only shows a non-blocking error.

## 7. Script design details

### 7.1 Entry point and safeguards

```text
main
 ├─ isDisabled()?  env CLAUDE_MD_PREVIEW=0, or hooks/md-preview/disabled exists → stop here
 ├─ readStdin()    JSON fails to parse → treat as {}
 ├─ argv[2] == 'record' → record(input)
 ├─ argv[2] == 'open'   → open(input)
 └─ all wrapped in try/catch, ending with process.exit(0)
```

### 7.2 record (PostToolUse)

1. Get the path from `tool_input.file_path`, falling back to `tool_response.filePath`. Relative paths are made absolute using `cwd`.
2. Filter with `shouldPreview()`:
   - The extension must match `/\.(md|markdown)$/i`.
   - Paths containing `\node_modules\` or `\.git\` are excluded.
   - Anything under `<CONFIG_DIR>` is excluded. Auto-memory, `MEMORY.md`, plans, skills, and agent definitions are written often and would keep opening tabs.
   - Anything under `os.tmpdir()` is excluded: session scratchpads and temporary files.
   - Paths go through `path.resolve().toLowerCase()` before comparison, because Windows paths are case-insensitive.
3. `appendFileSync(queue/<session_id>.txt, absPath + '\n')`. It only appends, without reading or deduplicating, to stay as fast as possible.
4. `session_id` is cleaned with `/[^\w.-]/g → _` before it becomes a file name, which prevents path traversal.

### 7.3 open (Stop)

1. Read `queue/<session_id>.txt` and stop if it doesn't exist. Most turns don't touch Markdown, so they cost a single `existsSync`.
2. **Delete the queue file before processing it.** Even if rendering fails later, the same batch won't reopen every turn.
3. Deduplicate using the normalized path as the key, and drop files that no longer exist (the agent wrote them and then deleted them).
4. Cap at `MAX_TABS_PER_TURN = 5`, so an agent that produces many Markdown files at once doesn't open a pile of tabs.
5. Each file has its own try/catch, so one file that fails to render doesn't affect the others.
6. `renderHtml()` writes `html/<name>-<hash>.html`, then `openInBrowser()` opens it.

### 7.4 Opening the browser (Windows details)

```js
spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${htmlPath}"`],
      { detached: true, stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true })
child.unref()
```

- `start "" "<path>"`: the first `""` is the window title. Without it, a path containing spaces is mistaken for the title.
- `windowsVerbatimArguments: true`: stops Node from escaping the quotes again, which would garble what `start` receives.
- `detached` + `stdio: 'ignore'` + `unref()`: lets the hook `exit(0)` immediately instead of waiting for the browser.
- `/d`: skips cmd AutoRun registry scripts. `/s`: keeps the quotes after `/c` as they are.
- The default `.html` handler decides which program opens. Use the command below to check that it isn't an editor. If it is VS Code or Cursor, `start` opens the editor instead of a browser, and you need to launch the browser executable directly:

  ```powershell
  (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.html\UserChoice').ProgId
  # Expected: ChromeHTML / MSEdgeHTM / FirefoxHTML-...
  ```

- For testing, set `CLAUDE_MD_PREVIEW_NO_OPEN=1` to generate the HTML without opening a browser.

## 8. HTML preview page design

### 8.1 `file://` restrictions and workarounds

| Restriction | Workaround |
|---|---|
| A `file://` page can't `fetch()` local files (Chrome CORS) | Embed the Markdown source in a `<script>` as a JSON string at render time |
| The HTML lives in the hook folder, so relative images and links in the Markdown would break | `<base href="file:///<folder containing the md>/">`. The libraries use absolute `https://` URLs, so `<base>` doesn't affect them |
| `<base>` makes `#anchor` links resolve to the Markdown folder and leave the page; marked v15 also doesn't generate heading ids | After rendering, give each heading a GitHub-style slug id, intercept clicks on `a[href^="#"]`, and call `scrollIntoView()` instead |

### 8.2 Page structure

```text
<head>
  meta charset=utf-8 (required for non-ASCII text)
  <base href=folder containing the md>
  github-markdown-light.css and github-markdown-dark.css from the CDN (one is switched off with media="not all")
  <script> apply the saved theme, sidebar width and sidebar state before the page is drawn (no flash)
  <style> page layout and controls, colored through CSS variables for each theme
<body>
  #progress, #sidebar (title, filter box, contents list, resize handle), #toolbar, #btn-top
  <main> .preview-meta: absolute md path + render time
         <details> front matter (YAML front matter, if any, is shown separately so marked doesn't misread it as <hr> + heading)
         #content
<script> marked → purify → mermaid (classic scripts from the CDN, loaded in order)
<script>
  md = <embedded JSON>
  1. marked and DOMPurify loaded?
       yes → content.innerHTML = DOMPurify.sanitize(marked.parse(md, {gfm:true}))
       no  → show a notice and the Markdown source as plain text
  2. heading slug ids (Unicode-safe: \p{L}\p{N}; duplicates get -1, -2)
  3. intercept #anchor clicks; web links open in a new tab
  4. if mermaid loaded: pre>code.language-mermaid → div.mermaid, keeping each source; draw with the current theme
  5. page controls (§8.4), inside try/catch so a bug there can't blank the preview
```

### 8.3 Front matter

The regular expression `^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?` allows for a UTF-8 BOM and CRLF. The extracted YAML appears in a collapsed `<details>`, and only the body goes to marked.

### 8.4 Page controls

The page adds a few reading aids with plain DOM code and no extra library:

| Control | How it works |
|---|---|
| **Contents sidebar** | Built from the heading ids in step 2, indented by level. Each entry is an `a[href="#id"]` handled by the same click interceptor as other in-page links. A filter box narrows the list (Esc clears it). Hidden when the document has fewer than two headings |
| **Current section** | On scroll, the last heading above the top 80px is highlighted, and the list scrolls to keep it visible. Updates run once per animation frame |
| **Resizable sidebar** | Drag the right edge, or focus it and use the arrow keys (20px steps). The width is clamped to 180–640px, stored, and reset by double-clicking the edge |
| **Show or hide the sidebar** | The toolbar button. On wide windows the choice is remembered. Below 900px the sidebar starts hidden and opens over the page; choosing a section or pressing Esc closes it |
| **Theme** | The toolbar button cycles Auto (follow the system), Light, and Dark. It switches which github-markdown-css file applies and sets `data-theme` on `<html>`, which drives the page's CSS variables. Mermaid diagrams are redrawn from their saved source, because their colors are fixed when they are drawn |
| **Back to top** | A round button in the lower right, shown after 400px of scrolling |
| **Reading progress** | A 2px bar along the top edge |
| **Copy buttons** | Each code block gets a Copy button on hover. It uses the Clipboard API and falls back to `document.execCommand('copy')` |
| **Print** | Print styles hide the sidebar and controls |

Settings are kept in `localStorage` under keys that start with `mdPreview.` (`theme`, `sidebar`, `sidebarWidth`). In Chrome and Edge every `file://` page shares that storage, so a choice made in one preview applies to all of them, and an open tab follows a theme change made in another tab (tested in Edge; other browsers may keep each file separate). Smooth scrolling is turned off when the system asks for reduced motion.

## 9. Security

| Threat | Mitigation |
|---|---|
| Markdown containing `</script>` breaks out of the embedded `<script>` block | After `JSON.stringify()`, replace `<` with `\u003c` |
| Markdown containing U+2028 or U+2029 (treated as line breaks by older JS, which breaks string literals) | Also converted to `\u2028` / `\u2029` escape sequences |
| Raw HTML, `<script>`, `onerror=`, and so on inside the Markdown (marked doesn't sanitize by default) | Run `DOMPurify.sanitize()` before setting `innerHTML` |
| Injection through click handlers or HTML labels in Mermaid diagrams | `securityLevel: 'strict'` |
| HTML injection through file names or paths | `<title>`, the sidebar title, the path in the meta line, and the front matter all go through `escapeHtml()` |
| HTML injection through heading text in the contents sidebar | Entries are built with `createElement` and `textContent`, never `innerHTML` |
| Path traversal through `session_id` | Keep only `[\w.-]` |
| The CDN serves a changed or malicious library | Versions are pinned and every `<link>` and `<script>` has an SRI `integrity` hash, so the browser refuses a file that doesn't match |
| Data leaving the machine | The Markdown is written only to the local hook folder and is never sent to the CDN. **Not fully blocked**: the browser still loads remote resources, such as images, that the Markdown references (§14, item 12) |

> VS Code's built-in preview has a stricter CSP. This page sets no CSP, so DOMPurify is the security boundary. That is an acceptable risk for viewing documents produced by your own agent.

## 10. Front-end libraries (CDN)

The preview page loads four packages from jsDelivr (five files: github-markdown-css comes as a light and a dark stylesheet, so the page can switch themes). Nothing needs to be downloaded or copied at install time.

| Package | Version | File | License |
|---|---|---|---|
| [marked](https://github.com/markedjs/marked) | 15.0.12 | `marked.min.js` (UMD, about 40 KB) | MIT |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.2.4 | `dist/purify.min.js` (UMD, about 22 KB) | Apache-2.0 or MPL-2.0 |
| [mermaid](https://github.com/mermaid-js/mermaid) | 11.4.1 | `dist/mermaid.min.js` (IIFE, about 2.5 MB) | MIT |
| [github-markdown-css](https://github.com/sindresorhus/github-markdown-css) | 5.8.1 | `github-markdown-light.css` and `github-markdown-dark.css` (about 21 KB each) | MIT |

The URLs and hashes are in the `LIBS` constant in [`md-preview.cjs`](../scripts/md-preview.cjs). Three details matter:

- **Pinned versions**: each URL names an exact version, so a new release can't change the page without you knowing.
- **SRI**: the `integrity` attribute holds the file's SHA-384 hash. If the CDN ever serves different content, the browser refuses to run it.
- **`crossorigin="anonymous"`**: required for SRI on a file from another origin. It works from a `file://` page because jsDelivr allows requests from any origin.

If marked or DOMPurify can't be loaded, the page shows a notice and the Markdown source instead of a blank page. If only mermaid is missing, diagrams stay as code blocks and everything else renders.

To upgrade a library, change its version in `LIBS` and replace the hash:

```bash
curl -fsSL https://cdn.jsdelivr.net/npm/marked@15.0.12/marked.min.js | openssl dgst -sha384 -binary | openssl base64 -A
# put "sha384-" in front of the output
```

- Use UMD or IIFE builds, not ESM: the page's script reads the globals `marked`, `DOMPurify`, and `mermaid`.
- marked changed its published file layout in v16 (checked on 2026-12-14: `marked@16/marked.min.js` returns 404 and `marked@16/lib/marked.umd.js` returns 200). To upgrade, use `lib/marked.umd.js` and confirm that it sets the global `marked`.
- For mermaid, use `dist/mermaid.min.js`, not `mermaid.esm.min.mjs`.

## 11. Installation steps

1. Check that Node.js is installed (`node -v`; v22 on the machine used here).
2. Create `<CONFIG_DIR>/hooks/md-preview/` and put [`md-preview.cjs`](../scripts/md-preview.cjs) in it.
3. Merge the hooks into `<CONFIG_DIR>/settings.json` as described in §5.
   - **Windows PowerShell 5.1**: don't read or write settings.json with `Get-Content` / `Set-Content`. PS 5.1 decodes UTF-8 using the system ANSI code page, so non-ASCII text such as `—` turns into garbage, and writing it back corrupts the file. Use an editor or Node.
4. Validate the JSON:
   ```bash
   node -e "const s=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(Object.keys(s.hooks))" "<CONFIG_DIR>/settings.json"
   ```
5. Start a new Claude Code session to be sure the hooks are loaded. If `<CONFIG_DIR>/settings.json` already existed when a running session started, that session usually picks up the change too; opening `/hooks` once also works.
6. Confirm that a browser is the default program for `.html` (§7.4).

## 12. Verification and test results

### 12.1 Pipe test (no browser)

The commands in §12.1 and §12.2 are for bash. On Windows, run them in Git Bash.

```bash
H="<CONFIG_DIR>/hooks/md-preview"
# Run from claude-code-md-preview/. The md must really exist (open skips missing files)
# and must not be in the system temp directory (record ignores it)
# 1) record: md in a repo is queued; temp directory, CONFIG_DIR, and non-md files are not
node -p "JSON.stringify({session_id:'t1',cwd:process.cwd(),tool_input:{file_path:'scripts/fixtures/preview-fixture.md'}})" | node "$H/md-preview.cjs" record
cat "$H/queue/t1.txt"
# 2) open: generates the HTML and clears the queue without opening a browser
echo '{"session_id":"t1"}' | CLAUDE_MD_PREVIEW_NO_OPEN=1 node "$H/md-preview.cjs" open
ls "$H/html" "$H/queue"      # html/ has preview-fixture-<hash>.html; queue/ has no t1.txt
```

### 12.2 Rendering check (DOM dump from headless Edge)

```bash
"/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" --headless=new --disable-gpu \
  --virtual-time-budget=8000 --dump-dom "file:///<CONFIG_DIR>/hooks/md-preview/html/<file>.html" > dom.html
grep -o '<h[12] id="[^"]*"' dom.html                       # heading ids
grep -o '<div class="mermaid" data-processed="true"><svg' dom.html   # mermaid rendered
grep -c '<script>alert' dom.html                           # should be 0 (DOMPurify works)
```

### 12.3 Test results (2026-12-14)

The original run used the first version, with local libraries, and a fixture and file names in Chinese. On 2026-12-17 the rendering checks were repeated with the CDN version and the current fixture, which uses accented Latin letters for the same non-ASCII checks. The rows after the first twelve were added on 2026-12-17 and 2026-12-18.

| Item | Result |
|---|---|
| record filtering: md in a repo is queued; md under `%TEMP%`, `MEMORY.md` under `<CONFIG_DIR>`, and `.ts` files are not | ✅ |
| The same file queued under different path spellings (`D:/...` and `D:\...`) → only one HTML file | ✅ |
| The queue file is deleted after open | ✅ |
| Non-ASCII headings, GFM tables, front matter in `<details>` | ✅ |
| Mermaid flowchart rendered as SVG (`data-processed="true"`) | ✅ |
| `</script><script>alert(1)</script>` inside the Markdown neither broke out nor ran | ✅ |
| Non-ASCII heading ids match the TOC links | ✅ |
| This document itself: both Mermaid diagrams (sequence and flowchart) render as SVG with no syntax error, and every TOC `href="#…"` has a matching heading id | ✅ |
| Relative image: `![x](./a.png)` loads correctly through `<base href>` (confirmed with a headless screenshot) | ✅ |
| Really opening the page (open mode run by hand, without `NO_OPEN`): for a path with spaces and Chinese characters, Chrome opened a window titled with the file name (confirmed through `MainWindowTitle` from `Get-Process chrome`) | ✅ |
| Chain in a real session: Write `selftest.md` → PostToolUse queues it (the queue file is named after the real session id) → Stop processes the queue at the end of the turn and produces `selftest-<hash>.html` | ✅ |
| Whether the browser tab really opened at the moment of Stop in the row above | ⚠️ Not observed by a program at the time; see the 2026-12-18 row below |
| CDN version: all four libraries load from a `file://` page with SRI, and the fixture renders completely | ✅ |
| CDN unreachable (simulated with an invalid host name): the page shows the notice and the Markdown source, and the embedded `<script>` does not run | ✅ |
| Wrong SRI hash for mermaid: the browser rejects the file, the diagram stays as a code block, and the rest renders | ✅ |
| Installing from the README (2026-12-18): a new Claude Code session, given only the README, found the config directory through `CLAUDE_CONFIG_DIR`, replaced the script, and passed §12.1 and §12.2. Its notes on unclear steps were used to revise the quick start | ✅ |
| Real session with the CDN version (2026-12-18): a second new session (`claude -p`) wrote a `.md` file. When its turn ended, Stop produced the HTML, the queue was cleared, and Chrome's front window changed to the file's preview. The page loaded all four libraries from the CDN and rendered the table and Mermaid diagram | ✅ |
| Page controls (2026-12-18, headless Edge at 1400×900 running a test script inside this document's preview): the sidebar listed all 33 headings; choosing "8.3 Front matter" scrolled the heading to 16px from the top and highlighted it; the filter, Esc, and the no-match message worked; dragging set the width to 455px, and a drag past the limit stopped at 640px; arrow keys and double-click reset worked; hiding the sidebar moved the content to the left edge and was remembered; Back to top returned to 0; all 4 web links got `target="_blank"`; every one of the 14 code blocks got a Copy button | ✅ |
| Theme (2026-12-18): Auto → Light → Dark switched the stylesheet and page colors, and a second preview opened with the same browser profile started in Dark. With the system in dark mode, one click from Auto to Light redrew the fixture's Mermaid diagram: a node's fill changed from `rgb(31, 32, 32)` to `rgb(236, 236, 255)` | ✅ |
| Real session with the page controls (2026-12-18): a new session (`claude -p`) wrote a long `.md` file with 9 headings. Stop produced the HTML and Chrome's front window changed to the file's preview. The same test script then found 9 sidebar entries, a redrawn diagram, and working resize | ✅ |
| Narrow window (600px): the sidebar starts hidden and the toolbar stays visible (screenshot) | ✅ |
| CDN unreachable and wrong mermaid hash, repeated with the page controls: the fallback text appears and the sidebar hides itself; without mermaid the diagrams stay as code and the rest works | ✅ |

### 12.4 Not tested (keep this in mind when citing this document)

| Item | Current basis |
|---|---|
| A turn interrupted with Esc doesn't trigger Stop (§14, item 2) | Inferred, not tested |
| Write/Edit calls from a subagent are queued under the same `session_id` (§14, item 8) | Inferred, not tested |
| The macOS/Linux `open` / `xdg-open` branches and the `$HOME` path form | Not tested; only run on Windows |
| Minimum Node version | Only run on Node v22.22.0. The program uses no API introduced after v18 |
| An interactive session (as opposed to `claude -p`) with the CDN version | The first version was used interactively; the CDN version was tested only with `claude -p`. The hook code is the same in both modes |
| The Copy button with a real click | Headless Edge refused both the Clipboard API and `execCommand` because there was no user action. A real click should work, but this hasn't been checked |
| The current-section highlight, progress bar, and Back to top button updating on their own while scrolling | Headless Edge doesn't run animation frames, so the test forced an update with a resize event; after that all three were correct |
| Dragging with a real mouse | Tested with synthetic pointer events only |
| `hook_event_name`, `stop_hook_active`, and the `tool_response` structure in the §6 stdin examples | Illustrative; no real payload was captured |
| Whether the `MultiEdit` tool still exists in the current Claude Code version | Not confirmed. A matcher that lists a nonexistent tool name does no harm |

## 13. Pitfalls hit during implementation

| # | Symptom | Cause | Fix |
|---|---|---|---|
| 1 | `SyntaxError: Invalid regular expression: missing /` | When the file was written, `\u2028` became an **actual** U+2028 character. JS treats it as a line break, which cut the regular expression short | Use only ASCII escape sequences in the source (`/[\u2028\u2029]/g`), and check with a script that the file has no non-ASCII characters |
| 2 | In the same way, `\uFEFF` and `\u4e00-\u9fff` became actual characters | Same as above (not fatal, but invisible characters are hard to maintain) | Changed back to escape sequences |
| 3 | settings.json read through PowerShell shows `â€”` | PS 5.1 decodes UTF-8 using the ANSI code page | Read and write it with the Edit tool or Node, not `Set-Content` |
| 4 | Clicking a TOC anchor goes somewhere else | `<base href>` makes `#x` resolve to the Markdown folder, and marked v15 doesn't generate heading ids | Generate slug ids and intercept clicks on hash links |
| 5 | `new_page` in the Chrome DevTools MCP can't connect to the browser | A problem in the test environment, unrelated to this hook | Verify the DOM with headless Edge and `--dump-dom` instead |

## 14. Known limitations

1. **Markdown the agent writes through Bash or PowerShell is missed** (heredoc, `sed -i`, `Set-Content`): the matcher only sees the Write, Edit, and MultiEdit tools.
2. **A turn you interrupt with Esc is not expected to trigger Stop** (not tested): the queue stays and is opened at the end of the next turn that finishes normally.
3. **Each turn opens a new tab**: there is no live reload, so editing the same file in a later turn opens another tab. The HTML file itself is overwritten, so pressing F5 in the old tab also shows the latest version.
4. **At most 5 tabs per turn**: files beyond that are not opened, and they aren't carried over because the queue has already been cleared.
5. **All of `<CONFIG_DIR>` is excluded**: Markdown for plans, skills, and agents isn't previewed either. Change `EXCLUDE_DIRS` if you want it.
6. **Links between Markdown files**: clicking a link to another `.md` opens it as plain text, not rendered.
7. **Claude Code only**: Codex, the Cursor agent, and manual edits don't trigger it.
8. **Writes by subagents**: expected to be queued in the same session and opened together when the main agent's turn ends (not tested).
9. **The Mermaid bundle is large (2.5 MB)**: the first preview has to download it, and later ones normally use the browser cache. It is also parsed every time a page opens, which takes a few hundred milliseconds. This is acceptable.
10. **No automatic cleanup**: `html/` gains one file for each different Markdown file. If a session ends before Stop runs (for example, you close the terminal), its queue file is orphaned in `queue/`. The volume is tiny; empty both folders by hand if you need to.
11. **Verified only on Windows**: the macOS/Linux branches are written but not tested (§12.4).
12. **Remote resources referenced by the Markdown trigger network requests**: DOMPurify blocks scripts, not external resources. Tested on 2026-12-17 with a `![](http://…)` image, `url()` in an inline style, and `<video src>`: opening the preview made the browser send a request to each address. Any data in the URL is sent along with it. A CSP that restricts external sources could help, but it must allow the page's inline script and the jsDelivr files (not implemented, not tested).
13. **Needs access to the CDN**: if you are offline without a cached copy, or your network blocks jsDelivr, the page shows the Markdown source instead of the rendered result (§10). To work offline, see §15.

## 15. Disabling, removing, and customizing

**To pause it**, do one of these:

- Create an empty file `<CONFIG_DIR>/hooks/md-preview/disabled` (delete it to resume)
- Set the environment variable `CLAUDE_MD_PREVIEW=0` (for example in headless or CI sessions)

**To remove it completely**, remove the two hook objects from settings.json (or use the `/hooks` UI), then delete `<CONFIG_DIR>/hooks/md-preview/`.

**What you can customize** (all in `md-preview.cjs`):

| Constant / location | Default | Purpose |
|---|---|---|
| `MAX_TABS_PER_TURN` | `5` | Maximum number of tabs opened per turn |
| `MD_EXT` | `/\.(md\|markdown)$/i` | Which extensions are previewed |
| `EXCLUDE_DIRS` | `<CONFIG_DIR>`, `os.tmpdir()` | Excluded directories |
| `EXCLUDE_SEGMENTS` | `node_modules`, `.git` | Excluded path segments |
| `<style>` in `renderHtml()` | Maximum width 980px | Page styling |
| `LIBS` | Pinned jsDelivr versions | Library versions and SRI hashes (§10) |
| `PAGE_CSS` | Sidebar 280px, breakpoint 900px | Page layout, colors for each theme, and the controls |
| `PAGE_JS` | See §8.4 | Behavior of the page controls |
| `localStorage` keys `mdPreview.*` | Not set | Saved theme and sidebar settings; delete them in the browser's developer tools to start fresh |
| `openInBrowser()` | OS default program | Change it to always open a specific browser |

**Possible extensions**:

- **Live reload**: run a local HTTP server and push changes over SSE, so a tab opens the first time and only receives updates after that.
- **Working offline**: download the four files next to the script and make `renderHtml()` point to them with `pathToFileURL()`. The first version of this hook worked that way.
- **Syntax highlighting**: add highlight.js to `LIBS`, load it in `renderHtml()`, and call `hljs.highlightAll()` after marked.
- **Also catching Markdown written through Bash**: add a `Bash` matcher to PostToolUse and compare `git status --porcelain` before and after. This is expensive and not recommended.

## 16. Full source: md-preview.cjs

Path: `<CONFIG_DIR>/hooks/md-preview/md-preview.cjs` (CommonJS, no external dependencies, tested on Node v22). The listing below matches [`scripts/md-preview.cjs`](../scripts/md-preview.cjs) and is here for easy reading. To install, copy the file itself. If you have an agent rewrite the program, watch out for the escape-sequence problem in §13, item 1.

```js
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
```

## 17. Markdown test fixture

File: [`scripts/fixtures/preview-fixture.md`](../scripts/fixtures/preview-fixture.md). It checks non-ASCII text, front matter, tables, Mermaid, XSS protection, heading ids, and TOC links. Copy it to a folder whose **path contains spaces and non-ASCII characters** (for example `naïve dir/tést doc.md`) to test the quoting for `start ""` as well.

````markdown
---
status: active
---
# Café Test Title

Accented text (naïve, résumé) with `code` and **bold**. </script><script>alert(1)</script>

| A | B |
|---|---|
| 1 | 2 |

```mermaid
flowchart LR
  A[Gatekeeper] --> B[Orchestrator] --> C[Sidecar]
```

```ts
const x: number = 1;
```

## Section Two: Überblick

[back to title](#café-test-title) [to section two](#section-two-überblick)
````
