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
    B->>B: marked → DOMPurify → heading id → mermaid.run()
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
    CDN["jsDelivr CDN<br/>marked · DOMPurify · mermaid · github-markdown.css"]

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
  github-markdown.css from the CDN (light/dark through prefers-color-scheme)
<body>
  .preview-meta: absolute md path + render time
  <details> front matter (YAML front matter, if any, is shown separately so marked doesn't misread it as <hr> + heading)
  #content
<script> marked → purify → mermaid (classic scripts from the CDN, loaded in order)
<script>
  md = <embedded JSON>
  marked and DOMPurify loaded?
    yes → content.innerHTML = DOMPurify.sanitize(marked.parse(md, {gfm:true}))
    no  → show a notice and the Markdown source as plain text
  heading slug ids (Unicode-safe: \p{L}\p{N}; duplicates get -1, -2)
  intercept #anchor clicks
  if mermaid loaded: pre>code.language-mermaid → div.mermaid
  mermaid.initialize({ theme: follows the system light/dark setting, securityLevel: 'strict' }); mermaid.run()
```

### 8.3 Front matter

The regular expression `^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?` allows for a UTF-8 BOM and CRLF. The extracted YAML appears in a collapsed `<details>`, and only the body goes to marked.

## 9. Security

| Threat | Mitigation |
|---|---|
| Markdown containing `</script>` breaks out of the embedded `<script>` block | After `JSON.stringify()`, replace `<` with `\u003c` |
| Markdown containing U+2028 or U+2029 (treated as line breaks by older JS, which breaks string literals) | Also converted to `\u2028` / `\u2029` escape sequences |
| Raw HTML, `<script>`, `onerror=`, and so on inside the Markdown (marked doesn't sanitize by default) | Run `DOMPurify.sanitize()` before setting `innerHTML` |
| Injection through click handlers or HTML labels in Mermaid diagrams | `securityLevel: 'strict'` |
| HTML injection through file names or paths | `<title>`, the path in the meta line, and the front matter all go through `escapeHtml()` |
| Path traversal through `session_id` | Keep only `[\w.-]` |
| The CDN serves a changed or malicious library | Versions are pinned and every `<link>` and `<script>` has an SRI `integrity` hash, so the browser refuses a file that doesn't match |
| Data leaving the machine | The Markdown is written only to the local hook folder and is never sent to the CDN. **Not fully blocked**: the browser still loads remote resources, such as images, that the Markdown references (§14, item 12) |

> VS Code's built-in preview has a stricter CSP. This page sets no CSP, so DOMPurify is the security boundary. That is an acceptable risk for viewing documents produced by your own agent.

## 10. Front-end libraries (CDN)

The preview page loads four libraries from jsDelivr. Nothing needs to be downloaded or copied at install time.

| Package | Version | File | License |
|---|---|---|---|
| [marked](https://github.com/markedjs/marked) | 15.0.12 | `marked.min.js` (UMD, about 40 KB) | MIT |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.2.4 | `dist/purify.min.js` (UMD, about 22 KB) | Apache-2.0 or MPL-2.0 |
| [mermaid](https://github.com/mermaid-js/mermaid) | 11.4.1 | `dist/mermaid.min.js` (IIFE, about 2.5 MB) | MIT |
| [github-markdown-css](https://github.com/sindresorhus/github-markdown-css) | 5.8.1 | `github-markdown.css` (about 30 KB) | MIT |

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

### 12.4 Not tested (keep this in mind when citing this document)

| Item | Current basis |
|---|---|
| A turn interrupted with Esc doesn't trigger Stop (§14, item 2) | Inferred, not tested |
| Write/Edit calls from a subagent are queued under the same `session_id` (§14, item 8) | Inferred, not tested |
| The macOS/Linux `open` / `xdg-open` branches and the `$HOME` path form | Not tested; only run on Windows |
| Minimum Node version | Only run on Node v22.22.0. The program uses no API introduced after v18 |
| An interactive session (as opposed to `claude -p`) with the CDN version | The first version was used interactively; the CDN version was tested only with `claude -p`. The hook code is the same in both modes |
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
