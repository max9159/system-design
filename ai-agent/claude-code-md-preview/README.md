<!-- omit in toc -->
# Claude Code Markdown Preview Hook
> After the agent writes or edits a `.md` file with Write or Edit, this hook renders it to HTML at the end of the turn and opens it in your default browser, with a contents sidebar, light and dark themes, and other reading aids. This folder holds the write-up, the script, and the settings templates you need to install it.

<!-- omit in toc -->
## 📋 Table of Contents

- [What each folder is for](#what-each-folder-is-for)
- [What you will learn](#what-you-will-learn)
- [Quick start](#quick-start)

![The preview page showing docs/design.md, with the contents sidebar on the left and the toolbar on the right](./docs/images/preview.png)

## What each folder is for

| Folder | Purpose | What to do when installing |
|---|---|---|
| [`docs/`](./docs/) | Documentation: the [full design and implementation](./docs/design.md), plus images | Nothing; it is only for reading |
| [`claude-settings/`](./claude-settings/) | Templates for the Claude Code hooks setting, one for [Windows](./claude-settings/settings.windows.example.json) and one for [macOS/Linux](./claude-settings/settings.macos-linux.example.json) | **Merge** the contents into `<CONFIG_DIR>/settings.json` |
| [`scripts/`](./scripts/) | The hook itself: [`md-preview.cjs`](./scripts/md-preview.cjs), a single file with no npm dependencies | **Copy** the file to `<CONFIG_DIR>/hooks/md-preview/` |
| [`scripts/fixtures/`](./scripts/fixtures/) | Test document: [`preview-fixture.md`](./scripts/fixtures/preview-fixture.md), for checking rendering and XSS protection | Nothing; it is only for testing |

`<CONFIG_DIR>` is the Claude Code config directory: `~/.claude` by default, or the directory `CLAUDE_CONFIG_DIR` points to if you set it.

## What you will learn

The hook is small, but building it runs into several problems that are common when writing Claude Code hooks. Read the topics in order, or pick the ones you need:

| Topic | Key points | Section |
|---|---|---|
| Splitting work between two hook events | `PostToolUse` only records and `Stop` does the work, so many file writes become one action per turn | [§3](./docs/design.md#3-architecture), [§7](./docs/design.md#7-script-design-details) |
| A hook that stays out of the agent's way | Empty stdout, exit code 0 on every path, a kill switch, and state kept separate by `session_id` | [§3.3](./docs/design.md#33-key-design-principles), [§6](./docs/design.md#6-hook-stdin-contract) |
| A local web page without a server | What `file://` does to `fetch`, `<base>`, and anchors, and how to work around it | [§8](./docs/design.md#8-html-preview-page-design) |
| Putting untrusted content into HTML | Escaping JSON inside `<script>`, DOMPurify, and Mermaid's `strict` mode | [§9](./docs/design.md#9-security) |
| Loading libraries from a CDN safely | Pinned versions, SRI hashes, and a readable fallback when the CDN can't be reached | [§10](./docs/design.md#10-front-end-libraries-cdn) |
| Opening a file from Node on Windows | Quoting for `start ""`, `windowsVerbatimArguments`, and detached child processes | [§7.4](./docs/design.md#74-opening-the-browser-windows-details) |
| Reading aids without a framework | A contents sidebar that tracks the current section and can be resized, a theme switch that also redraws diagrams, and settings saved in `localStorage` | [§8.4](./docs/design.md#84-page-controls) |
| Verifying a hook | Piping stdin, dumping the DOM from a headless browser, and listing what was not tested | [§12](./docs/design.md#12-verification-and-test-results) |

Before you start, you should be able to edit `settings.json` and read basic Node.js.

## Quick start

You need Node.js (check with `node -v`) and a network that can reach `cdn.jsdelivr.net`, where the preview page loads its libraries from. Your Markdown is not sent there. Run the commands from this folder.

**1. Copy the script into your config directory**

The commands use `CLAUDE_CONFIG_DIR` if it is set, and `~/.claude` otherwise, then print the folder they used. Use that same folder in step 2.

Windows (PowerShell):

```powershell
$cfg = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { "$env:USERPROFILE\.claude" }
$dest = "$cfg\hooks\md-preview"
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item -Force .\scripts\md-preview.cjs $dest
$cfg
```

macOS/Linux (not tested yet):

```bash
cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
dest="$cfg/hooks/md-preview"
mkdir -p "$dest" && cp scripts/md-preview.cjs "$dest/"
echo "$cfg"
```

> Don't point the hook straight at this repo. The script treats the directory two levels above its own folder as the Claude config directory and ignores any Markdown inside it. Run from the repo, it would ignore the wrong directory and create `queue/` and `html/` here.

**2. Add the hooks to `settings.json`**

Open `settings.json` in the folder printed in step 1, and add the `hooks` block from the template for your OS in [`claude-settings/`](./claude-settings/):

- **Fix the paths**: the template's commands point to `C:/Users/<you>/.claude/...` (Windows) or `$HOME/.claude/...` (macOS/Linux). Change them to the folder from step 1, keeping `/hooks/md-preview/md-preview.cjs` at the end. Forward slashes work on Windows too.
- **If you already have a `hooks` key**, don't replace it. Add the two objects to the existing `PostToolUse` and `Stop` arrays ([§5](./docs/design.md#5-hook-configuration-settingsjson)).
- **If both entries are already there** with the same commands, as when you reinstall or upgrade, leave `settings.json` as it is. Copying the script was enough.
- **On Windows PowerShell 5.1**, edit the file in an editor or with Node, not with `Get-Content` / `Set-Content`, which can corrupt non-ASCII text ([§11](./docs/design.md#11-installation-steps)).

Upgrading from the first version, which kept its libraries in a `vendor/` folder next to the script? That folder is no longer used, and you can delete it.

**3. Try it in a new session**

Start a new Claude Code session. A session that is already running usually picks up the change too, but a new one always does. Ask Claude to write a `.md` file in any project; the preview page opens in your browser when the turn ends. If it doesn't, use [§12.1](./docs/design.md#121-pipe-test-no-browser) to check each stage.

To pause or remove the hook, see [§15](./docs/design.md#15-disabling-removing-and-customizing).
