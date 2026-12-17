# Changelog

All notable changes to Gora are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may break).

## [Unreleased]

Nothing yet.

## [0.0.119] - 2026-12-18

### Added
- Board cards get subtasks: a checklist under the description, a «2/5» progress chip on the card, and the same operations for agents through the hub tool.
- Project Files dock: an editor beside the file tree (tree on the right in a wide dock), a header with breadcrumbs, collapse-all, tree toggle and a «…» menu (go to file, tree side, word wrap, autosave, tab size); create files and folders, rename, delete to the server trash.
- Upload from this device into a project folder on the server: drop files or folders from Finder onto the tree or use Upload, sent in 1 MiB chunks with progress and a 200 MB limit.
- Agents can build Rust and native code: a C toolchain in the server image and user toolchains under HOME on PATH.

### Changed
- Pasted long text reaches every engine: the server reads the pasted chip's file and puts its text into the prompt instead of passing a path the agent cannot open.
- Finance: an account balance follows its operations (income adds, expenses and debt payments take; edits, deletes and restores move it back).
- The chat follows a streaming answer smoothly; only the reader scrolling up stops it, and collapsing blocks no longer throw the view up.
- The composer's card stack is one framed block above the composer.

### Fixed
- File lists of large folders no longer freeze the server for 25–35 s and drop every client: project roots for visibility checks are cached.
- fileManager writes refuse any path inside `.git`.

## [0.0.118] - 2026-12-17

### Added
- Design canvas: a kit of 29 app components with states (`comp Screen`, `ListRow`, `QuestionCard`, …), 160 icons drawn from the app's own set, the Geist font, size words (`pad=m r=xl shadow=soft t=sub`) and colour tokens tied to the project's brand.
- Canvas checks before a board is shown: a layout lint (positions in flow, padding on text, screen edges, overlap, small text, touch targets, scale), screenshots at 2× in light and dark, a contact sheet, a critic pass and a review gate; a «Layouts on the canvas» skill for agents.
- The «Structure» editor is one design-tool shell in every section: one header row, a tabbed screens/layers panel, readable layers, a layout that works on a phone.
- Sign in with GitHub: device-code login in Settings, `gh` in the server image, «From GitHub» in the new-project dialog.

### Changed
- Plugins and MCP servers are one settings page with one installed list behind both the catalog and «Installed», real server status, and a result panel after every install.
- The right dock opens with the session tab alone; the other tabs are under «+».
- The Files tab gets a filter, sort order, breadcrumbs, readable rows and one shared row menu.
- New icons for Telegram, Screens, Background tasks, Me and Ultracode; one radius, height and spacing scale for the rail and the floating bars over the canvas.
- Server deploys: a 300 s health start period, a refusal when the checkout is not at the commit being deployed, and `GORA_SKIP_BACKUP=1` to skip the data backup.

## [0.0.117] - 2026-12-16

### Added
- Me / Work: the two sections of the sidebar (formerly Space / Code).
- A session panel in the right dock, open by default: model, effort, branch, context and the project's instructions.
- Outbound traffic through your own VDS: a proxy setting with an on/off switch and a status-bar badge, plus automatic setup of a VDS over SSH (SOCKS5 with dante or microsocks, firewall, key-only login, removal).
- Select several projects at once on «All projects» to archive, restore or delete them for good, with a plan of what will be removed.
- A cleaner system agent and a nightly cleanup pass: finished task worktrees, stopped containers and stale artifacts are removed on a schedule; an idle local model is unloaded.
- Owner questions from the main agent only: a card in the main chat, a «Questions for you» block on the board and on «All projects», and Telegram; helpers no longer ask the owner directly.
- Private projects behind a 4–6 digit PIN, sidebar ordering by hand or by last message.
- Telegram messages keep their formatting (code, bold, lists).
- Liquid glass: the window background around the panels becomes frosted dark glass (vibrancy on macOS, a soft gradient on web and phone); the panels stay solid, with a «Glass» setting.

### Fixed
- A stale model pick sent by a client no longer breaks a Hub turn; the chat's stored model or the default is used instead.
- The branch picker list no longer jumps to the edge of the window while hovering.
- The development container runs with a reaping init, so leftover shells no longer pile up.

## [0.0.116] - 2026-12-10

### Added
- Sub-agents in the Hub: a header button listing running and finished helper runs, and a lane on the task board.
- The coil-snake brand: new app, tray, favicon and PWA icons, and pixel-art snake animations in the chat.
- Updates from GitHub Releases: signed per-platform update manifests are published with each release.

### Fixed
- A pack of latency fixes in the chat and the task runner.
- Agent questions now carry the agent's declared default answer, and a task no longer waits for hours on an unanswered question.
- Background jobs started by a turn survive its end, and the task waits for them instead of reporting done.
- A restart drain now also waits for helper runs.
- Task guidance: test only what changed.

## [0.0.115] - 2026-12-08

### Fixed
- The Intel Mac build did not start ("incompatible architecture (have 'arm64', need 'x86_64')"): its native modules
  (better-sqlite3, node-pty) had been compiled for Apple Silicon. Each Mac architecture is now built on a runner of its
  own CPU, and the release job fails if any native file in a packaged app is for another CPU.
- The Windows installer now lets you choose its language (all 12 interface languages), instead of silently following
  the system language.

### Added
- The first-run wizard starts with a language picker; the default is the system language.
- The release workflow can sign the Windows installers (a certificate in `WIN_CSC_LINK`, Azure Artifact Signing, or
  SignPath) when the secrets exist. Builds stay unsigned otherwise.

## [0.0.114] - 2026-12-05

### Added
- First public release: the desktop app (macOS arm64 and Intel, Windows x64, Linux x64 AppImage and deb), the headless
  server (Docker image `ghcr.io/coytx/gora-server`), the web client, the plugin system, and 12 interface languages.
  The Android source is in `android/`; no Android build is published yet.
- Licensed under AGPL-3.0-only, with a commercial licence available ([COMMERCIAL.md](COMMERCIAL.md)).
- Release automation: a version tag builds the installers on GitHub Actions and attaches them, with SHA256SUMS, to the
  GitHub Release, and publishes the server image.

### Known limitations
- The installers are not signed with a paid certificate: macOS asks for "Open Anyway" (or `xattr -dr com.apple.quarantine`)
  and Windows SmartScreen asks for "More info, Run anyway". See the release notes for the steps.
- The in-app updater does not follow GitHub Releases; update by installing the newer release.
