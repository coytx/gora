# Changelog

All notable changes to Gora are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may break).

## [Unreleased]

Nothing yet.

## [0.0.122] - 2026-12-30

### Added
- GitHub from Gora: sign in where it is needed, connect a project to a repository and publish a project that has none, from its menu; every refusal is explained in plain words.
- A model API in OpenAI's format on your own server (`/v1/models`, `/v1/chat/completions`), answered by the connected Claude, Codex and OpenAI-compatible connections. Its keys are made in Settings → Devices, name their models and a daily limit, and open nothing else.
- Speech recognition with TinyASR as an optional sidecar (`deploy/tinyasr`): recordings, live dictation on the phone and transcripts in the studio. GigaAM and Whisper stay as the next tries.
- `gora-core`, a sidecar in Rust (`native/`) for the heavy work: the code map, the design canvas and its pictures, files, archives, the file index, run events and chat transcripts. It is built into the server image, and every part has its own switch, off by default; without it Gora works as before. `npm run build:native` builds it for a desktop.

### Changed
- The main chat stays free: helpers work in the background, you can write while they do, and each report comes back once. Stop reaches the helpers too.
- A typed message to the main chat on Claude gets its first words sooner.
- Settings are where people look for them, and labels say what happens. Old links to a page still open it.
- `deploy.sh`: the server image builds in layers that a change in the interface does not rebuild, and `GORA_CUT_BACKGROUND=1` also passes over helpers that have a run of their own.

### Fixed
- Long pauses of a busy server: usage estimates, cleaning passes, the project map and the file index no longer hold the main thread.
- Turns of every engine keep their answer and session when a restart interrupts them, and messages to a task survive a failed start.
- Removing a very long chat no longer holds up the others.
- «Undo», then «add again» brings the whole work back; a rollback touches files only in the chat's own copy.
- Code Mode is refused in plan mode and in sandboxed Codex chats; asset previews and artifacts follow the visibility of their project.
- A report of work asked for in a Telegram group goes back to that chat and thread.
- The nightly cleaning writes to a chat only when it has a new question.

## [0.0.121] - 2026-12-23

### Added
- Helpers of an agent can draw: they get the project's map, design system and canvas, so a mock-up can go to a helper directly.
- Ports that a project's Docker containers publish are listed among its running servers and open in the preview.

### Changed
- A plan of the design canvas holds 400 screens (it was 60) and the canvas shows 1200 boards (it was 400). Past that the tool says so instead of dropping them silently.
- A helper's card shows the model that really ran.

### Fixed
- The connection to the server no longer drops while a very long chat is saved on a busy disk: each tool result is stored once, and database checkpoints stay off the main thread, also for the file index.
- A chat goes on by itself when helpers it started in the background finish, also after a server restart.
- A private project opens right after its code is accepted instead of waiting for every open query.
- Browsers that agents start keep their temporary files in memory instead of wearing out a slow disk.

## [0.0.120] - 2026-12-23

### Added
- Design canvas sections: group the frames of one page (desktop, tablet, phone) into a named section that moves and renames as one; agents place a new screen in a section with `section=`, and one button sorts an existing canvas.
- Agents plan a design before drawing it: who the customer is, the project's UI kit first and screens built from it, brand colours and fonts by name on the canvas, and layout, load and customer checks before a screen is offered for review.
- Board pictures for viewers: a board list and screen-sized, full-resolution pictures of every board, for phones and shared views.
- Code Mode: a tool for every engine that runs one JavaScript snippet calling the agent's other tools, with the same guards and hooks, and returns only the result.
- «Your own answer» on every question an agent asks; text typed in the composer answers the question on screen.
- Folded sidebar: point at a project's icon to see its chats beside it, open one or start a new one (a second tap on touch screens, → from the keyboard).
- Servers: choose which projects may use a server right in its card.
- API models: a «Model context window» setting per provider.
- Optional GigaAM sidecar for Russian speech recognition; Whisper stays for other languages and as the fallback.

### Changed
- «New chat» is a «+» on the project's row and an entry of its menu instead of a row under the project.
- Mac menu bar: Gora's own mark shows that the AI has access to the Mac (it was a bare dot), and the menu is short, with icons, the list of what is allowed in a submenu and a way to the settings.
- «Structure» has four sections; the brand is a panel of the screens, the UI kit a page of the layers, and the server views share one menu. The header, the rail and the controls float over the canvas.
- The canvas stays smooth with hundreds of boards: panning and zooming move finished layers, distant boards are drawn as one picture, and an agent's edit no longer redraws the editor. Large code maps draw flat and only what is in view.
- The server does far less work under load: parsed boards are cached per file, database checkpoints run off the main thread and only when needed, the file index forgets vanished files, and agents are stopped from searching the whole storage.
- Voice conversations answer sooner: fast default voices and a shorter path from speech to the first reply.
- Unnamed helpers of a chat on a top Claude model run on Sonnet by default (`GORA_HELPER_MODEL` changes it).
- Deploys wait for helpers that still work in the background (`GORA_CUT_BACKGROUND=1` skips the wait), and `deploy.sh --switch` moves to an image built earlier. Backups copy the live database in one pass.

### Fixed
- API models no longer condense a chat every few steps or stop until told to continue: Gora uses the model's real context window, keeps the thread when it condenses, and carries on after a cut or lost answer.
- Background work of an agent goes on after a server restart.
- The app window could freeze and grow to gigabytes when two responses overlapped in one chat.
- An open canvas stopped reloading beyond about a hundred boards.
- Changing a brand colour now recolours the drawings that use it.
- A design request sent from the canvas, a canvas call on a closed browser and a new brand could wait for ever.
- The same «applied» notice is no longer posted to the main chat again and again.
- One compaction draws one card; ordinary project chats get the Structure tools their guide describes.
- Plan mode: an agent can write and read its own plan file.

### Security
- The key that signs server-delivered updates was replaced; the updates from GitHub Releases use their own key and are not affected.
- Private projects are left out of Code Mode.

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
