<div align="center">
  <h1>CaDt-DataLens</h1>
  <p><b>A Windows desktop workspace built around an agent harness</b></p>
  <p>Local-first · Portable single EXE · Multi-format viewer and editor</p>
  <p><a href="https://gitee.com/candysweet-cdt/CaDt-DataLens"><img src="https://img.shields.io/badge/repo-Gitee-C71D23" alt="Gitee"></a> <a href="https://github.com/candysweet-cdt/CaDt-DataLens"><img src="https://img.shields.io/badge/mirror-GitHub-181717?logo=github" alt="GitHub"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License"></a> <a href="https://gitee.com/candysweet-cdt/CaDt-DataLens/releases"><img src="https://img.shields.io/badge/download-Gitee_Releases-C71D23" alt="Download"></a> <a href="#system-requirements"><img src="https://img.shields.io/badge/platform-Windows-0078D6?logo=windows" alt="Platform"></a> <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.26%2B-00ADD8?logo=go" alt="Go"></a> <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.18%2B-339933?logo=nodedotjs" alt="Node.js"></a></p>
  <p><a href="README.md">简体中文</a> | English · <a href="CHANGELOG.md">Changelog</a></p>
  <p><a href="#overview">Overview</a> · <a href="#repository">Repository</a> · <a href="#features">Features</a> · <a href="#quick-start">Quick start</a> · <a href="#usage">Usage</a> · <a href="#documentation">Documentation</a> · <a href="#building-from-source">Building from source</a> · <a href="#project-structure">Project structure</a> · <a href="#known-limitations">Known limitations</a> · <a href="#contributing">Contributing</a> · <a href="#license">License</a> · <a href="#third-party-components">Third-party components</a></p>
</div>

![Main window](docs/screenshots/main-dark.png)

## Overview

CaDt-DataLens lets you give an agent a task, inspect the source data, follow tool calls, review changes and keep editing in the same window.

For example, if a JSON configuration fails to import, ask the agent to compare it with a working sample. Check the original values in the tree view, agree on which fields to change, then ask for a patch and review the diff.

The **agent harness** gathers workspace context for the model, coordinates tool calls under your permission settings and brings results back into the conversation. See [Product and architecture](docs/agent-harness.md) (Chinese).

You can view and edit files without configuring a model. When you use a remote model, its provider receives the prompts, file excerpts and tool results included in the request.

- **Tech stack**: Go + Wails v3 + native TypeScript (built with Vite). The UI and the built-in browser reuse the system WebView2 — no bundled Chromium, no bundled Node, no project indexing.
- **Size**: installer ~17 MB, portable build ~38 MB (measured on the current build artifacts in this repository; builds with devtools are larger).
- **Changes**: see [CHANGELOG.md](CHANGELOG.md) (Chinese).

## Repository

| Platform | URL | Notes |
| --- | --- | --- |
| **Gitee (primary)** | <https://gitee.com/candysweet-cdt/CaDt-DataLens> | Primary development repository; [Issues](https://gitee.com/candysweet-cdt/CaDt-DataLens/issues), [Releases](https://gitee.com/candysweet-cdt/CaDt-DataLens/releases) and the in-app "check for updates" all point here |
| **GitHub (mirror)** | <https://github.com/candysweet-cdt/CaDt-DataLens> | Code mirror |

## Features

### Agent host

- **Workspace awareness**: every turn the AI receives all open tabs (files, the built-in browser, and app views such as plan / diff / memo / terminal), the active file, view mode, caret line/column, selection and visible line range — so "this part" or "here" needs no explaining. To look elsewhere: `get_editor` for the caret / selection / visible range of any tab, `get_content` for the live editor buffer (including unsaved edits), `get_state` for the full tab list, `screenshot` for a region-level layout check. Asking about the data while the AI can see it saves a round of description, for both development and learning.
- **App pages**: usage stats, multi-session orchestration, external tools, agents, activity log, scheduled tasks, patch library, HTTP client and toolbox are ordinary tabs in the content area — side by side with file tabs, not modal dialogs.
- **Tools and infrastructure**: multi-terminal design (one terminal per session, so concurrent coding does not clash), built-in search tools, cognition index and automatic file outlines.
- **MCP and desktop control**: built-in MCP client (with one-click local OCR / TTS / ASR samples) and desktop control — the AI can drive third-party native windows (screenshot / click / type / scroll / clipboard) with per-tool grants and a persistent banner while control mode is on; plugins can register AI tools (up to 50 per plugin, 200 globally, handed out after per-layer authorization).
- **Aligned with mainstream harnesses**: lifecycle hooks, sub-agent sandbox, worktree isolation, multi-agent group chat roundtable, scheduled tasks and timers, session fork / rewind, explicit model configuration.
- **Built-in browser tab**: harness-style browser automation.
- **Novel parts**: a dependency-graph-scheduled multi-session orchestration pipeline (waves + file ownership + independent review), and an on-device classifier based on linear / ONNX (low scores fall back to human approval; model and threshold can be retrained).

Details: [Agent host capabilities](docs/features/agent-host.md) (Chinese).

### Data viewing and development

- **Formats**: JSON / JSONL, YAML, XML / SVG, CSV / TSV, TOML, INI, Markdown, dozens of programming languages, images / video / audio and binary — full list in [supported file types](docs/reference/file-types.md).
- **Views**: switch freely between tree view, code view (Ace: syntax highlighting / folding / bracket matching), plain text, structure outline (code outline by function / section, click to jump), preview, million-row virtual-scrolling table and SQL query — all on the same file.
- **Editing and windows**: code completion, code screenshots, multiple windows and tabs, scratch files (New → Scratch file: pick the language, get the extension, auto-saved under `.cadt/scratch/`), Git graph, writing / reading modes.
- **Screen capture**: a global hotkey (default `Ctrl+Alt+X`, rebindable), the menu / command palette / tray or `--screenshot` freezes every monitor at once. Window auto-detect and a magnifier color readout; annotations include rectangle / ellipse / solid and dashed lines / single and double-headed arrows / pen / highlighter / numbered markers / multi-line text / mosaic and blur / eraser, all re-editable after drawing. Copy, save, pin to desktop (pins zoom and change opacity), delayed capture, remember last selection, optional mouse pointer in the image; text recognition goes through the OCR capability slot under External tools; a capture can also be attached to the AI input (never auto-sent) or opened in-app as an image tab.
- **Dev tools**: data toolbox (timestamp / Base64 / URL / Hex / Unicode / JWT / Cron / JSON↔YAML), HTTP request page (collections / environment variables / cURL import / response diff), regex tester (Worker-isolated against catastrophic backtracking), batch conversion queue, CSV / TSV column-level masking export, file hashes (MD5 / SHA family), copy JSON path at cursor and cursor navigation history (`Alt+←` / `Alt+→`), image info and color picker.
- **Extensible**: plugins can register new formats, views and themes.

Details: [Data viewing and development](docs/features/data-viewing.md) (Chinese).

### Run and database

- Scans local interpreters and compilers, then runs Python / Node / Go / Java / C / C++ and a dozen other languages with `F5`.
- Supports stdin interaction, click-to-jump on error paths, ANSI colors, exit code and elapsed time, plus GBK transcoding.
- Built-in Maven tool window (lifecycles / dependencies / plugins / modules, run any goal, effective-pom and effective-settings), plus SQLite / MySQL / MariaDB / Redis clients (read-only by default, controlled writes, two-step confirmation for DDL).

Details: [Run and database](docs/features/run-and-database.md) (Chinese).

### Data safety

- **Patch mechanism**: changes are reviewable and revertible; environment variables are injected automatically so secrets never land in plain text.
- **Permissions and sandbox**: four permission tiers with an approval chain; sub-agent commands run in a Windows restricted-token sandbox and fail closed.
- **Activity log**: opens / saves / deletes / settings changes / tab and view switches / AI tool runs and approvals are recorded monthly under `activity/*.jsonl` — filterable and exportable, never containing file bodies or secrets.
- **Databases**: read-only by default, two-step confirmation for dangerous statements.
- **Multiple windows**: when several windows share one workspace, closing one of them keeps directory change notifications flowing to the rest.

Details: [Data safety and permissions](docs/features/security.md) (Chinese).

### Screenshots

> All screenshots come from a real Windows 11 machine (mostly the dark theme, plus one light-theme shot). Click an image to see it full size.

| Main window (light theme) | AI assistant + built-in browser tab |
| --- | --- |
| ![Main window (light)](docs/screenshots/main-light.png) | ![AI assistant + browser](docs/screenshots/ai-browser.png) |
| **AI sessions / group chats**: one independent generation stream per session, with groups, queueing, interjection and delivery | **Table view**: million-row virtual scrolling, per-column filters and column stats |
| ![AI assistant panel](docs/screenshots/ai-panel.png) | ![Table view](docs/screenshots/table-view.png) |
| **Database client**: SQLite / MySQL / MariaDB / Redis, read-only by default plus controlled writes | **Maven tool window**: lifecycles, dependencies, plugins, modules and build output |
| ![Database](docs/screenshots/database.png) | ![Maven](docs/screenshots/maven.png) |
| **Run panel**: run with `F5`, ANSI colors, GBK transcoding, clickable errors | **Git graph**: swimlane topology, ref tree, commit details and diff |
| ![Run panel](docs/screenshots/run-panel.png) | ![Git graph](docs/screenshots/git-graph.png) |
| **HTTP client**: any method, environments, cURL import, collections and history | **Multi-session orchestration**: dependency waves, file-ownership isolation, independent review |
| ![HTTP client](docs/screenshots/api-client.png) | ![Orchestration](docs/screenshots/orchestration.png) |
| **Usage stats**: token heatmap, daily trend, model share | **Activity log**: state-changing operations from the user and the AI |
| ![Usage stats](docs/screenshots/usage-stats.png) | ![Activity log](docs/screenshots/activity-log.png) |
| **External tools**: search / fetch / OCR / speech, each with a selectable source | **Desktop control**: the AI drives third-party windows, one grant per tool |
| ![External tools](docs/screenshots/external-tools.png) | ![Desktop control](docs/screenshots/desktop-control.png) |
| **On-device classifier**: ONNX semantic score + threshold, low scores go to human approval | **Code outline**: structure view listing functions and sections, click to jump |
| ![On-device classifier](docs/screenshots/local-classifier.png) | ![Code outline](docs/screenshots/code-outline.png) |
| **Scratch files**: New → Scratch file, language = extension, no naming, auto-saved | **Editor only**: the full-width code view with the AI panel collapsed |
| ![Scratch file menu](docs/screenshots/new-file-menu.png) | ![Editor](docs/screenshots/editor.png) |

## Quick start

### Download and install

Download the latest release from [Gitee Releases](https://gitee.com/candysweet-cdt/CaDt-DataLens/releases) (GitHub mirror: [candysweet-cdt/CaDt-DataLens](https://github.com/candysweet-cdt/CaDt-DataLens)). The source tree may be ahead of the latest release; for stable use, refer to Releases. The in-app "check for updates" also reads Gitee Releases.

| Form | Notes |
| --- | --- |
| **Installer** (`*-installer.exe`) | NSIS package, installs per-user into `%LOCALAPPDATA%\Programs\CaDt-DataLens` with **no administrator rights**. Detects and silently installs the WebView2 runtime. Optional components: file associations, Explorer context menu (checked by default, written to HKCU), Agent Skill, user PATH, desktop shortcut (unchecked by default). A reinstall reuses the previous directory; uninstalling removes registry integration but keeps the configuration under `%APPDATA%\CandySweet\CaDt-DataLens` and the `plugins\` folder. |
| **Portable** (single exe) | Writes no registry entries; configuration still lives in `%APPDATA%\CandySweet\CaDt-DataLens`. File associations, context menu, PATH and Agent Skill can all be enabled on demand under *Settings → System integration*. |

### System requirements

- Windows 10 / 11 (WebView2 Runtime required; bundled with Windows 11, and the installer adds it on Windows 10 if missing).
- No administrator rights, and no separate Node / Chromium / database / interpreter install (the run-code feature uses interpreters already on the machine).

### First launch

**Try a read-only comparison.** Once you have configured a model, press `Alt+9` and drag two non-sensitive JSON samples into the AI input area. Ask “Compare these files by field path. List missing fields and type mismatches. Leave both files unchanged.” Verify one result against the source before continuing.

1. Double-click the exe for the welcome page, then drag a file in or press `Ctrl+O`; you can also pass a file path on the command line (see [CLI reference](docs/reference/cli.md)).
2. `Ctrl+Shift+P` opens the command palette, `Alt+9` toggles the AI panel, `F5` runs the current file.
3. To make the app the default handler for `.json` and friends, Windows 11 requires picking it once under "Open with" and ticking "Always".

## Usage

### Command line

```bat
CaDt-DataLens.exe "D:\data\sample.json:42:8"
CaDt-DataLens.exe --convert config.yaml --to json --stdout > config.json
CaDt-DataLens.exe --ai-session=<id>
```

Supports open-and-locate (`path[:line[:column]]`, `--line` / `--column` / `--goto`), targeted opening (`--open-settings` / `--ai-session` / `--memo`), window shapes (`--new-window` / `--ai-float` / `--debug-console` / `--harness` / `--quit` / `--screenshot`) and headless subcommands (`--convert`, `--check-patch` / `--apply-patch` / `--revert-patch`, `--integrate` / `--unintegrate`). Full reference and exit codes: [CLI reference](docs/reference/cli.md).

### Supported file types

JSON / JSONL, YAML, XML / SVG, CSV / TSV, TOML, INI / Properties, Markdown, patches, dozens of programming languages, images / video / audio and binary; unrecognized binary is shown as plain text or read-only hex. Full extension list and available views: [supported file types](docs/reference/file-types.md).

## Documentation

The documentation is written in Chinese.

| Document | Content |
| --- | --- |
| [Data viewing and development](docs/features/data-viewing.md) | Formats and views, editing and files, appearance, multiple files |
| [Run and database](docs/features/run-and-database.md) | Running code, database clients |
| [Agent host capabilities](docs/features/agent-host.md) | Lifecycle hooks, full AI assistant capabilities |
| [Data safety and permissions](docs/features/security.md) | Localization, permissions, patches, worktree, sandbox, conservative handling |
| [Keyboard shortcuts](docs/reference/shortcuts.md) | Three key styles, global hotkeys, terminal and Git keys |
| [Supported file types](docs/reference/file-types.md) | Extensions and available views, file size thresholds |
| [CLI reference](docs/reference/cli.md) | All switches, headless subcommands, exit codes |
| [Known limitations](docs/reference/known-limits.md) | Platform, files, multiple windows, running code, sandbox boundaries |
| [Tutorial](docs/tutorial.md) | Search ignore tables, lifecycle hooks, JSONPath, memo locators, cognition index |
| [Plugin development guide](docs/plugins/README.md) | Plugin contract, trust model, bundled examples |
| [Bundled Agent Skills](docs/skills/README.md) | Skills shipped with the repository |
| [Sample data](docs/samples/README.md) | Synthetic samples per format, ready to open |
| [Repository layout](docs/repo-layout.md) | Per-file / per-package responsibilities and hidden constraints |
| [CHANGELOG.md](CHANGELOG.md) | Version history |

## Building from source

Prerequisites:

- Windows 10 / 11 (WebView2 Runtime required)
- Go 1.26+
- Node.js 22.18+ (native type stripping, needed to run the `.ts` frontend tests directly)
- Wails CLI v3.1.0+ (`wails3`, used to generate Windows icon / manifest / version resources)

```bash
go install github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0
# primary repository (Gitee) or the GitHub mirror — pick one
git clone https://gitee.com/candysweet-cdt/CaDt-DataLens.git
# git clone https://github.com/candysweet-cdt/CaDt-DataLens.git
cd CaDt-DataLens
cd frontend && npm install && npm run build && cd ..   # required on a fresh clone: dist is gitignored and go:embed fails without it
powershell -ExecutionPolicy Bypass -File tools/rebuild-exe.ps1
```

- `tools/rebuild-exe.ps1` runs the Go and frontend test gates first, then builds `build/bin/CaDt-DataLens.exe` and replaces the portable copy `datalens.exe` in the repository root; `wails3 doctor` checks the environment.
- The pre-commit gate is `powershell -NoProfile -File tools/check.ps1` (double-click entry: `tools/check.cmd`).
- Installer: `tools\build-installer.cmd` (needs NSIS 3 and signtool), output `build/bin/CaDt-DataLens-<version>-amd64-installer.exe`.
- Build variant: `-IncludeMCP` compiles in the v3 built-in MCP server (external agents drive the app UI over Streamable HTTP, including heavyweight tools such as `js_eval`), writing the token and endpoint to `<app data dir>\mcp-server.json`; **the standard build does not contain that endpoint at all**.
- Frontend-only work can run against mock data in a browser: `cd frontend && npm run dev`, open `http://localhost:5173/`, with mock scenario parameters such as `?jsonl` `?yaml` `?csv` `?large` `?gbk` (uses `mock://samples/`, never touches real files).

## Project structure

```text
CaDt-DataLens/
├── main.go  app_core.go  app_window.go  app_infra.go  app_dialogs.go
│                       application core and lifecycle (version source of truth: appVersion in app_core.go)
├── host.go  embed_assets.go
│                       host wiring: Wails runtime compatibility layer, engine dependency injection, three go:embed entries
├── window_host.go  window_factory.go  window_geometry.go  window_close.go  window_aux.go
│                       window host: registry and cross-window delivery, window creation, geometry memory, tray and quit, aux windows and hotkeys
├── platform_windows.go  platform_other.go
│                       platform glue (always paired; the _other stub must compile too)
├── convert_cli.go  bridge_app.go  app_lifecycle.go  app_field_bindings.go  devtools_support_windows*.go
│                       CLI, binding shells, lifecycle and devtools variants
├── internal/          pure engines, 100+ packages (AI / storage / search / terminal / patch / sandbox / database / MCP / window…),
│                       zero Wails framework dependency, dependencies injected only via New(Deps)
├── frontend/          native TypeScript frontend: src/main.ts is the composition root, everything else is grouped by domain —
│                       core/ editor/ ai/ shell/ settings/ bridge/ terminal/ explorer/ reading/ …
├── docs/              feature docs, reference tables, plugins and skills, sample data, screenshots
├── tools/  scripts/   gates, one-shot rebuild, installer and signing, cross-harness command guard, model training scripts
├── build/             Wails build resources, NSIS scripts, build/bin output
└── testdata/  third_party/   guard baselines and locally patched dependency (go-webview2)
```

Per-file / per-package responsibilities and hidden constraints: [docs/repo-layout.md](docs/repo-layout.md) (three volumes: Go backend / frontend / docs).

## Known limitations

- Windows only; macOS / Linux are only guaranteed to cross-compile and have not been validated.
- Files above 10 MB open read-only, files above 100 MB are refused; image preview is capped at 32 MB and the media byte view shows only the first 1 MB.
- Multiple windows are native windows inside one process: settings are shared, but the list of open files is not synchronized automatically; when several instances run at once, memos and AI sessions use write leases.
- Running code handles a single file, is not a full interactive terminal, and never installs dependencies for you.
- **The AI sub-agent command sandbox is a guard against accidents, not an isolation guarantee**: reads and network access are unrestricted, hardlink aliases can bypass capability SIDs, and the rule layer cannot see shells started from inside AI-authored scripts.

Full list and details: [known limitations](docs/reference/known-limits.md).

## Contributing

Issues and PRs are welcome.

- **Issues**: use the templates in [.github/ISSUE_TEMPLATE](.github/ISSUE_TEMPLATE). Bug reports must include reproduction steps, version and environment, and **a repository-wide scan for the same pattern** (so a fix is not applied to one spot only); feature requests must state which layer is touched, whether a new dependency is needed, and the acceptance criteria.
- **Pull requests**:
  - Pass the gate first: `powershell -NoProfile -File tools/check.ps1` (it only judges, never fixes; only maintainers may skip it with `-Skip -Reason`).
  - Use conventional commits with a Chinese description, one topic per commit.
  - **Hard rule: changes submitted as a PR must not touch shared documents such as `CHANGELOG.md`, `README.md` or `docs/`** — these files are shared globally, so PR changes almost always conflict with local work. The merging side writes the documentation locally after the PR lands; a PR that is purely documentation (errata / additions) is exempt.
- **Maintainer-only files** (soft convention — non-maintainers should check with the maintainer first): `CHANGELOG.md`, `README.md`, the version source of truth and its synced artifacts, bundled skills `docs/skills/**/SKILL.md`, and the AI tool / MCP definition files.

## License

The project code is open source under **Apache License 2.0**; see [LICENSE](LICENSE) and [NOTICE](NOTICE).

- Full third-party license notes: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
- Bundled fonts use the SIL Open Font License 1.1: [frontend/public/fonts/OFL.txt](frontend/public/fonts/OFL.txt).
- jsoneditor uses Apache License 2.0: [frontend/public/vendor/LICENSE.jsoneditor](frontend/public/vendor/LICENSE.jsoneditor) and [NOTICE.jsoneditor](frontend/public/vendor/NOTICE.jsoneditor).
- Product names appearing in themes (Darcula, IDEA, …) only identify where a colour scheme came from; this project is not affiliated with JetBrains.

## Third-party components

| License | Components |
| --- | --- |
| MIT | [Wails v3](https://github.com/wailsapp/wails) · [js-yaml](https://github.com/nodeca/js-yaml) · [fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) · [Papa Parse](https://github.com/mholt/PapaParse) · [markdown-it](https://github.com/markdown-it/markdown-it) · [KaTeX](https://katex.org/) · [@vscode/markdown-it-katex](https://github.com/microsoft/vscode-markdown-it-katex) · [go-pty](https://github.com/aymanbagabas/go-pty) |
| Apache-2.0 | [jsoneditor](https://github.com/josdejong/jsoneditor) · [DOMPurify](https://github.com/cure53/DOMPurify) |
| BSD-3-Clause | [Ace editor](https://ace.c9.io/) language modes · [highlight.js](https://highlightjs.org/) · [smol-toml](https://github.com/squirrelchat/smol-toml) |
| OFL-1.1 | [Inter](https://github.com/rsms/inter) · [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) · [Fira Code](https://github.com/tonsky/FiraCode) |
| Lazy-loaded (`public/vendor/`) | ECharts 6 · ELK.js 0.12 · mermaid · word cloud pair · xterm — license texts in [frontend/public/vendor/licenses/](frontend/public/vendor/licenses/) and each library's own directory |

Full Go dependency versions: [go.mod](go.mod) / [go.sum](go.sum).

<div align="center">
  <img src="frontend/public/brand/banner-light.png" width="60%" alt="CandySweet">
  <p>
    <sub>OraSkyC · CandySweet</sub><br>
    <sub>Copyright © 2026 CandySweet · All Rights Reserved</sub>
  </p>
</div>
