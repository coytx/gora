<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Self-hosted orchestrator for AI coding agents.</b><br>
One request becomes a plan. Claude Code, Codex, Kimi and local models run it in parallel on your server. You answer their questions from your phone and undo anything you don't like.</p>

<p align="center">
  <a href="https://github.com/coytx/gora/releases"><img alt="Release" src="https://img.shields.io/github/v/release/coytx/gora?include_prereleases"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue"></a>
</p>

<p align="center">
  <b>English</b> &middot;
  <a href="README.ru.md">Русский</a> &middot;
  <a href="README.de.md">Deutsch</a> &middot;
  <a href="README.fr.md">Français</a> &middot;
  <a href="README.es.md">Español</a> &middot;
  <a href="README.it.md">Italiano</a> &middot;
  <a href="README.pt.md">Português</a> &middot;
  <a href="README.pl.md">Polski</a> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>English is the source; translations may lag behind.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="A request is typed, five tasks appear, an agent's question opens, the result card is shown" width="100%">
</p>

Gora is an open-source desktop, web and Android app backed by one server you run yourself. You describe a goal in chat; a planner splits it into up to 50 tasks with dependencies; each task runs as its own agent on its own git branch, 8 at a time by default.

- **Your subscriptions, any vendor.** Claude, ChatGPT and Kimi plans, API keys and local models side by side. When one hits its limit, the task continues on the next engine in your order.
- **Agents ask, you decide.** A question arrives as a card on your phone or in Telegram. Finished work is applied with one-click Undo.
- **Nothing leaves your server.** No analytics, no error reporting, no hosted backend. Code, files and tokens stay in one directory you back up.

**Status:** 0.0.x, used daily by its authors, rough edges expected. No iPhone app; builds are unsigned.

## Quick start

You need a Linux machine with SSH (a VPS or a home server) and at least one of: a Claude, ChatGPT or Kimi subscription, an API key, or a local model.

1. **Install the app.** Download it for macOS, Windows or Linux from [Releases](https://github.com/coytx/gora/releases). Builds are unsigned: on macOS right-click, Open (or `xattr -dr com.apple.quarantine /Applications/Gora.app`); on Windows, More info, Run anyway. `SHA256SUMS` is attached to each release.
2. **Install the server.** In the app, connect to your Linux machine over SSH. Gora checks it, installs Docker if missing, pulls `ghcr.io/coytx/gora-server`, starts it and pairs, showing every step ([details](deploy/installer/README.md)).
3. **Connect an engine and send a request.** Sign in to a provider or add a key, open a project and write what you want built.

<details>
<summary>Server by hand (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

The server listens on `127.0.0.1:4820` only. Reach it through an SSH tunnel (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard or Tailscale, or a TLS reverse proxy. Never expose port 4820 directly.
</details>

<details>
<summary>Build the desktop app from source</summary>

Needs Node.js 22+ with npm, Python 3 (with `setuptools` on Python 3.12+) and a C/C++ toolchain. On macOS: Xcode Command Line Tools with the licence accepted.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # optional: Claude Code binary, only for Claude agent mode
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, then `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Over HTTPS it installs as an app ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** a prebuilt APK comes after the mobile client redesign. Until then build it from [android/](android/README.md) (`npm ci`, `npm run build:apk`) and pair by the QR code shown in the desktop app.
- **Telegram:** create a bot with @BotFather, paste the token in the settings and pair with a one-time code. Roles and commands: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Features

### One request, many agents at once

The planner writes tasks with dependencies; independent ones start together, and tasks that touch the same files wait for each other. Each task gets its own git branch and worktree, and its own engine: Claude Code, Codex, Kimi, another ACP agent, an OpenAI-compatible endpoint or a local model.

<img src="docs/assets/readme/gif-orchestration.gif" alt="A request is sent, tasks appear one after another, a click opens the live steps of a Codex task" width="100%">

### Questions reach your phone

An agent that needs a decision asks and waits. The question shows up on the phone as a card with reply buttons, so work does not have to wait until you are back at your desk.

<img src="docs/assets/readme/gif-phone.gif" alt="The phone shows two tasks waiting for a decision; tapping Reply opens the chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Four phone screens: the project list, a project's menu, agents at work, and the mockups of a bakery site" width="100%">

<sub>The redesigned Android client: projects, everything inside a project, working agents and mockups. Its source is not in <code>android/</code> yet, and its interface is in Russian for now.</sub>

### A map of your code, drawn from the code

Gora scans the project and draws endpoints, services and tables, who calls whom, with sequence diagrams. Extractors exist for Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy and Zod. Agents read the same map.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="The code map of the current version: app, endpoints, tables and an outside service with the calls between them" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="The code map, the process grid, and a sequence diagram of the Orders flow" width="100%">

### Blueprint: screens are designed before they are built

The Blueprint tab next to the map is a design canvas. Agents draw the screens of a project there: desktop and phone versions side by side, grouped into sections and put together from the project's own UI kit. Colours and fonts live in the project brand. You can move things by hand, ask the AI for a change, and approve a screen before it becomes code.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="A project chat with an agent's question on the left, the drawn order page in the Blueprint tab on the right" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="The Blueprint canvas: layers, the order page and checkout in desktop and phone sizes, the project brand with its colours and fonts" width="100%">

### Preview and review next to the chat

Run the dev server beside the chat, check it at phone, tablet and laptop sizes, pick an element and ask an agent to change it. Finished work is applied; the diff is there if you want to read it, and Undo reverts it.

<img src="docs/assets/readme/gif-preview.gif" alt="The preview pane in Auto, Phone, Tablet and Laptop sizes" width="100%">

### Automations

Run a prompt on a schedule or on an event, for example a new commit on the main branch.

<img src="docs/assets/readme/gif-automations.gif" alt="The New automation dialog; the trigger changes from a schedule to an event" width="100%">

## Also in the box

- **Limits in one place.** The limits bar shows all your subscriptions together; when one is full, the task moves to the next engine.
- **Design canvas.** Agents draw screens in a compact scene language with a kit of 29 app components, 160 icons and the Geist font; a layout lint, screenshots in light and dark and a critic pass check every board before it is shown. The editor looks and works like a design tool, also on a phone. Figma import through a plugin.
- **Telegram.** Talk to agents and answer their questions with buttons. With Telegram Business the bot answers customers and sends you lead cards ([docs](docs/telegram-bot.md)).
- **Agent on your Mac (macOS only).** Files, terminal, apps and screen, each a separate grant you give, every action logged, Stop at any time.
- **Plugins and MCP on one page.** Bundles of skills and MCP servers with real server status; every install says what happened. Add your own servers, skills and slash commands.
- **Sign in with GitHub.** Connect your account in Settings (device code, no token to paste) and create a project straight from one of your repositories.
- **Private projects.** Hide a project behind a 4–6 digit PIN.
- **Your own exit IP.** Send the server's outbound traffic through your own VDS; Gora sets it up over SSH and shows the status in the status bar.
- **Housekeeping.** A nightly cleanup removes finished task worktrees, stopped containers and stale artifacts.
- **Workspace.** Calendar, finance, people, notes, boards, memory shared by agents, an encrypted vault and a file disk.
- **And more:** plan mode and sub-agents, integrated terminal and file viewer, voice dictation, a `gora` command line tool for agents on the server, Studio for images, video and sound.
- **12 interface languages.** Russian, English, German, French, Spanish, Italian, Portuguese, Polish, Dutch, Ukrainian, Czech, Swedish. The web client installs as an app; Android pairs by QR code.

| Engine | Connects through |
|---|---|
| Claude Code | subscription or API key |
| Codex | ChatGPT subscription or API key |
| Kimi | subscription or API key |
| Cursor, OpenCode, Qwen | their own CLI |
| Any OpenAI-compatible endpoint, local models | your URL and key |
| Custom ACP agents | a command you configure |

## How it works

`request → plan (≤ 50 tasks, dependencies) → agents in parallel (own branch each) → questions to you → apply → Undo`

```
  Desktop (Electron)      Web (PWA)        Android
           \                 |                /
            +--- tRPC over SSH tunnel / VPN / TLS ---+
                             |
                   Gora server (Node, SQLite)
            profiles, files, runs, tokens, vault
              /              |               \
      agent engines     git worktrees     optional sidecars
   Claude Code, Codex,  one per task      voice, local models,
   Kimi, ACP agents,                      Telegram bot
   OpenAI-compatible,
   local models
```

The server plans, starts agents, keeps their runs going while your laptop sleeps, and stores everything in one profile directory (a SQLite database, files, vault, run logs) that you back up like any database. Subscriptions work through each provider's official tool and your own sign-in; credentials stay on your server.

## Is Gora for you?

**Yes, if** you pay for more than one AI subscription, want agents working while your laptop is closed, and want code and tokens on your own machine.

**Not yet, if you want:**

- an editor with AI autocomplete (Gora has none; use it next to your IDE);
- agents in someone else's cloud with nothing to host (you need a server);
- an iPhone app (there is only the web client);
- signed installers (on the roadmap).

Gora talks only to services you configure: agent providers and model endpoints with your own keys, your server, and optional public CDNs if you enable them. The AI touches your computer only through tools you grant.

## FAQ

### What happens when two agents touch the same file?

Gora tries to keep them from doing it at the same time. When the main agent creates a task it lists the paths the task may change (`scopePaths`). If a new writing task overlaps an active one (same file, or one path inside the other's folder), Gora orders it after the earlier task automatically, and it starts by itself when that one is done. Read-only plan tasks are never held back, and a task parked on a question for you does not block anyone.

The limits: this works on the paths the main agent declared, at file and folder level, not line level. It does not watch what an agent actually edits, so an undeclared edit is not caught here. It is also not a global scheduler: it orders a new task against the tasks already active in the same project chat. If a plan ends up mostly serial because of broad paths, Gora tells the main agent, which is told to narrow the paths or move the shared files into one task.

### And if the same file still changes in two places?

The conflict surfaces when finished work is merged into the main branch. Gora merges one task at a time per project, in the order they finished. If a merge conflicts, it is aborted (your main branch is left untouched) and the task's own agent is asked once to merge the current main branch into its copy, resolve every overlap keeping both intents, re-run its checks and report done again. Gora then merges it again by itself. A human is not required; if the agent cannot fix it, the card shows the conflicting files and the main chat is told.

### Who checks the work before it lands on main? Do you test the combined result?

Each task agent runs its own checks in its own worktree before reporting done (typecheck, tests, whatever the project defines in `.gora/checks.yaml`). The checks go through a ledger that fingerprints the inputs, so a passing check is not repeated until its inputs change, and a failure is never cached.

Testing the combined result of several tasks before an automatic merge (a merge queue that runs your tests on the sum of the changes and catches incompatible APIs) is coming in one of the next updates. For now, a merge that is textually clean but semantically incompatible can reach main. What exists instead: the main agent is told to run the checks and fix the integration itself after helpers finish; tasks that build on another one (`dependsOn`) start with the prerequisite's finished work already merged into their worktree; and every automatic merge is its own commit with an Undo button. A project can also switch to manual mode, where you review and accept each result yourself.

### What about migrations and shared files that "belong" to nobody?

There is no special migration lock. The same mechanisms apply: declare the migrations folder in the scope of the task that owns it, and tasks that declare it too are queued behind it. If your own change breaks a test or fixture outside your scope (for example a "last migration" assertion), the task agent is told to fix it with the smallest edit and list it in its report instead of stopping to ask. Questions about money, deleting, publishing, credentials or anything irreversible still go to you.

### Do merges need a rebase by hand?

No. Finished work is merged (not rebased) into the main branch automatically, with a merge commit that "Undo" reverts exactly. If your main folder has unsaved edits, Gora merges beside them in a temporary state and never touches the files you are editing; if the work changes those very files, it waits until you save. Only projects set to manual mode need you to press accept.

### Do worktrees share ports and databases?

Files, no: each task has its own git worktree. The runtime is still shared for now: agents on a server use a rootless Docker daemon and publish test ports from one range (20000-20999 by default). A port block and a throwaway database per task are coming in future updates. Agents are told to name their compose projects, set memory limits, avoid fixed ports and shut their containers down when they finish. Heavy jobs go through a shared queue so they do not exhaust memory, containers can carry a `gora.task` label so they are removed when their task ends, and a reaper stops containers older than 24 hours.

### How do you keep worktrees from stepping on each other in general?

Separate worktree and branch per task, disjoint scope paths, automatic ordering when scopes overlap, helpers that never run git or install packages in someone else's folder, one merge at a time per project, and resource limits for the processes agents start. Anything beyond that is the main agent's job when it splits the work.

### Is "queueing is harder than parallelism" true? Will I spend half the day resolving conflicts?

Queueing is the hard part, and Gora handles the common case only: declared scope overlap becomes ordering. How well it works depends on how well the work is split, and the main agent is told to prefer many small tasks with disjoint paths, to use `dependsOn` only when a task really reads its predecessor's output (a dependent waits for the whole chain), and to do a shared contract task first. In practice conflicts go back to the agent that caused them, not to you.

### Where do the agents run? Do I need to babysit the server?

On a server you own (Linux, Docker). The installer sets up the Gora server, and an optional host script sets up a rootless Docker daemon for agents with memory and CPU ceilings and the reaper above. When you update the server, Gora enters a drain mode first: running tasks save their work in a WIP commit and pause, nothing new starts, and the tasks continue by themselves after the restart. The phone app and desktop reconnect to the same server.

### Are the installers signed? Is self-hosting safe?

Partly. Updates themselves are verified: every release carries a manifest signed with Ed25519, and the app checks that signature against a key built into it, then the sha256 and size of the download, before installing anything. The installers are not signed with Apple or Windows certificates yet. macOS builds from CI are ad-hoc signed (no Apple Developer ID), so Gatekeeper will ask you to confirm the first launch. Windows builds are unsigned and SmartScreen will warn; automatic updates on Windows are off by default and have not been tested on a real Windows machine. The server runs as a container: pin the image by digest in the installer, and verify the `SHA256SUMS` of a release if you download it by hand. Signing the installers with Apple and Windows certificates, and signing the server image, are coming in future updates.

### Myths

**"Half the day goes to resolving conflicts."** Conflicts are resolved by the agent that owns the task, automatically, and only after Gora has already ordered tasks with overlapping declared paths. Logical conflicts that a textual merge cannot see will be caught by the merge queue that tests the combined changes, coming in the next updates; until then the answer is Undo and a better split, not manual rebasing.

**"Multi-agent is empty talk if two agents cannot edit one file at once."** Gora does not try to let two agents write one file at once. It queues them, which is cheaper and safer than merging two live edits: parallel work is for independent files, and shared files go one after another.

## Roadmap

| When | What |
|---|---|
| Next | Prebuilt Android APK in Releases, after the mobile client redesign |
| Next | Signed and notarised macOS builds; signed Windows installer |
| Next | Server image published on every release tag |
| Next | Merge queue that tests the combined changes before auto-merge |
| Next | Per-task port block and throwaway database |
| Next | Signed server image |

Details in [ROADMAP.md](ROADMAP.md).

## Contributing

Pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md); outside contributions require signing the [CLA](CLA.md). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). Bugs and ideas: [open an issue](https://github.com/coytx/gora/issues). Security problems: [SECURITY.md](SECURITY.md). Coding agents: [AGENTS.md](AGENTS.md).

## Licence

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): free to use, study, modify and share. If you distribute Gora or let others use a modified version over a network, offer them your source under the AGPL.
- **Commercial licence** ([COMMERCIAL.md](COMMERCIAL.md)): for proprietary modifications, embedding in a closed product, or offering Gora as a service without sharing source. Contact [partners@dopnex.com](mailto:partners@dopnex.com).

Parts of Gora derive from the Apache-2.0 project 1Code by 21st.dev; notices are in [NOTICE](NOTICE). Third-party components keep their own licences. The names and marks Gora and the snake mark belong to Coytx & Dopnex. Gora is not affiliated with Anthropic, OpenAI, Moonshot AI, Cursor or any other company whose product it can connect to; all names belong to their owners.

---

<p align="center"><sub>Made in Armenia and Russia &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
