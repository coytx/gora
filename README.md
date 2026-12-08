<p align="center">
  <img src="docs/assets/golem-hero.png" alt="The Gora golem" width="288">
</p>

<h1 align="center">Gora</h1>
<p align="center"><b>A whole AI team. In one app, on your server.</b></p>
<p align="center"><i>Made in Armenia and Russia</i></p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue"></a>
  <a href="COMMERCIAL.md"><img alt="Commercial licence available" src="https://img.shields.io/badge/commercial%20licence-available-green"></a>
  <a href="https://github.com/coytx/gora/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/coytx/gora/actions/workflows/ci.yml/badge.svg"></a>
</p>

<p align="center">
  <a href="docs/assets/gora-film.mp4"><img src="docs/assets/gora-film-preview.gif" alt="Gora in 1 minute 50: a night customer chat answered, a lead, a plan, a map of the site, a canvas of screens, agents on three engines, a limit handover, an agent on your Mac, Preview, review, one yes" width="720"></a>
</p>
<p align="center"><a href="docs/assets/gora-film.mp4"><b>Watch the film</b></a> (1:50, 1080p, 60 fps) &middot; <a href="#quick-start">Quick start</a> &middot; <a href="COMMERCIAL.md">Commercial licence</a> &middot; <a href="#how-gora-compares">How Gora compares</a></p>
<p align="center"><sub>Cards of Gora itself are crops of the real interface (light theme, demo data). Staged for the film: the rising Claude limit bar (an injected value), typed text replayed from real captures, and the Telegram chats, the Mac permission dialog with its action log, and the sample screens on the canvas, which are drawn illustrations because they cannot be recorded in the web build.<br>
Music: &ldquo;Dreamy Flashback&rdquo; by Kevin MacLeod (incompetech.com)<br>Licensed under Creative Commons: By Attribution 4.0 License &ndash; <a href="http://creativecommons.org/licenses/by/4.0/">http://creativecommons.org/licenses/by/4.0/</a></sub></p>

Gora is a desktop app (macOS, Windows, Linux), a headless server, a web client and an Android app for working with AI
agents the way you work with a team. You describe the work once. Gora plans it as a list of tasks, splits the tasks across
agents on Claude, Codex, Kimi or local models, and gives every task its own git worktree and its own containers. Agents
ask you when they need a decision, you review the result, and you can undo it. Chats, files, people, calendar and money live
in the same app. The server runs on your own machine, so your code, files and credentials stay with you.

## Gora in numbers

Only figures that are in the code of this repository:

| | |
|---|---|
| **50** | tasks in a single plan (the planner tool accepts up to 50) |
| **8** | tasks running at once by default; configurable from 1 to 50 |
| **12** | interface languages |
| **3** | clients of one server: desktop, web (installs as an app), Android |

## How a request becomes a team

1. **Ask once.** Describe the goal in a chat of a project, for example "Add Apple Pay and EU shipping to the store. Load-test checkout before release."
2. **It plans.** Gora turns the request into tasks and shows them in the Tasks panel with the engine each one runs on.
3. **A team starts.** Agents work in parallel, each in its own git worktree. The task board shows every task by status (draft, in progress, needs your answer, done) and can group by project.
4. **A question reaches you.** When an agent needs a decision it asks, and the question follows you to the phone: "Both carriers cover the EU. They differ in price and speed, so this is your call." The agent waits instead of guessing.
5. **One limit runs out, the others keep working.** The limits bar shows your Claude, ChatGPT and Kimi subscriptions together, and work can move to another engine in the order you set.
6. **Tested. Reviewed. Committed.** The chat shows the steps an agent ran (containers, tests, the commit) and what it changed, and you can review, apply or undo it.
7. **And the rest of your day.** The Space mode keeps people, finances, calendar, files, memory and a vault in the same app.

## Screenshots

Screenshots are taken from a test profile with sample data (the interface is shown in Russian; Gora ships 12 languages).

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshot-hub-light.png" alt="The main chat, light theme"></td>
    <td width="50%"><img src="docs/assets/screenshot-hub-dark.png" alt="The main chat, dark theme, while an agent is answering"></td>
  </tr>
  <tr>
    <td align="center"><sub>Light theme: sidebar sections and the main chat</sub></td>
    <td align="center"><sub>Dark theme: an answer streaming in, with a stop button</sub></td>
  </tr>
</table>

## Features

**Agents**
- Several providers in one app: Claude Code, Codex, Cursor, OpenCode, Qwen, Kimi, custom ACP agents and any
  OpenAI-compatible endpoint, including local models running on your own machine. Switch per chat or per turn.
- Tasks that keep running when you close the window: a turn is re-attached, not repeated.
- Each task can work in its own git worktree, so agents do not step on each other or on you.
- Plan mode, sub-agents, MCP servers, skills, slash commands and personalities.
- Agents ask questions in the chat and wait for your answer instead of guessing.
- A task board that shows every task by status (draft, in progress, needs your answer, done) and archives finished ones.

**Work with the result**
- Diff previews, live tool execution, file viewer, integrated terminal, preview of running dev servers.
- Review, apply or undo what an agent did.
- Studio and design canvas for generated images, video and screens, with a Figma plugin.

**Plugins**
- Install plugins from a recommended list or from a link to an archive. A plugin can bundle skills and MCP servers
  for your agents. The first recommended one is Juice, a design service.

**Personal workspace**
- Notes and diary, calendar, habits and goals, finance, boards, people, memory, reminders and automations.
- An encrypted vault and a file disk backed by your server.
- Voice: dictation and server-side speech.

**Your server, your data**
- One headless server holds profiles, files, runs and tokens. Desktop, web and Android are clients of it.
- Scoped agent tokens and a `gora` command line tool for agents running on the server.
- No telemetry and no hosted backend operated by anyone else. See [Privacy](#privacy).

**Everywhere**
- Desktop app, a web client that installs as an app on a phone or computer, and a native Android app.
- Twelve interface languages: Russian, English, German, French, Spanish, Italian, Dutch, Polish, Portuguese,
  Swedish, Czech and Ukrainian.

## How Gora compares

From public documentation, as of December 2026. Corrections are welcome as pull requests. We list the rows where Gora is behind as well.

<details>
<summary>Comparison table (Gora, Claude Code, Codex, Cursor, 1Code)</summary>

| | Gora | Claude Code | Codex | Cursor | 1Code |
|---|---|---|---|---|---|
| Agents on your own server, around the clock | Yes: your Mac or your server | Partly: SSH to your server, model at Anthropic | Partly: CLI on your machine, cloud tasks at OpenAI | Partly: your worker, Cursor runs the loop | No: local app, cloud sandboxes |
| Models from several vendors in one app | Yes | No: Claude only | No: OpenAI only | Yes | Partly: Claude Code and Codex |
| Works with your Claude and ChatGPT subscriptions | Yes: Claude, ChatGPT, Kimi | Partly: Claude only | Partly: ChatGPT only | No: Cursor plans | Partly: through the agent CLIs |
| Hands a task on when a limit runs out | Yes: in the order you set | No: only on server errors | No: buy credits or use a key | No: wait or upgrade | No |
| Limits of all subscriptions in one bar | Yes | No | No | No | No |
| People, finance, calendar, drive and spaces built in | Yes: Space mode | No | No | No | No |
| Project and backend map generated from code | Yes: Structure | No | No | No | No |
| AI memory across chats | Yes: a memory graph shared by agents | Partly: memory files | Partly: AGENTS.md files | Partly: rules and memories | Partly: CLAUDE.md, AGENTS.md |
| Installs and runs local models for you | Yes: catalogue, download, launch | No | Partly: CLI with Ollama | No | No |
| Images, video and sound | Yes: Studio, your keys or local | No | Partly: images | No | No |
| iPhone app | **No**: Android and web (PWA) only for now | Yes | Yes: in the ChatGPT app | Yes | Partly: web app |
| Chat with it in messengers | **Partly**: in work | Yes: Slack; Telegram and Discord via Channels | Partly: Slack | Partly: Slack, Teams | Partly: Slack |
| Agents in the vendor cloud, no server of your own | **No**: needs your Mac or server | Yes | Yes | Yes | Yes: paid sandboxes |
| Code editor with AI autocomplete | **Partly**: editor, no AI autocomplete | No: IDE extensions | No: IDE extension | Yes: full IDE | No |
| Public marketplace of skills and plugins | **Partly**: curated catalogue | Yes | Yes | Yes | Yes |
| Source code | Yes: AGPL-3.0-only, plus a commercial licence | Closed | CLI is Apache-2.0 | Closed | Apache-2.0 |

</details>

Gora is not affiliated with the products listed; see the trademark note under [Licence](#licence).

## Models and limits

| Provider | Your subscription | Your API key |
|---|---|---|
| Claude Code | yes | yes |
| Codex | yes | yes |
| Kimi | yes | yes |
| Cursor, OpenCode, Qwen | per tool | per tool |
| Custom ACP agents | per agent | per agent |
| Any OpenAI-compatible endpoint | n/a | yes |
| Local models on your machine | n/a | n/a |

Subscriptions work through each providers own official tool and your own sign-in, so the providers rules apply to your usage.
Gora keeps the credentials on your server and does not route them through anyone else.

## Platforms

| Platform | How you get it |
|---|---|
| Desktop (macOS, Windows, Linux) | Prebuilt installers on the [releases page](https://github.com/coytx/gora/releases), or build from source |
| Server (Linux with Docker) | `ghcr.io/coytx/gora-server`, installed from the desktop app or with Docker Compose |
| Web | A web client served in front of your server; installs as an app over HTTPS (`/app/`) |
| Android | Built from [android/](android/); a prebuilt APK is on the roadmap below |

## Quick start

### Desktop

Requires Node.js 22 or newer with npm, Python 3 (with `setuptools` on Python 3.12+) and a C/C++ toolchain for
native modules. On macOS: Xcode Command Line Tools with the licence accepted (`sudo xcodebuild -license accept`).

```bash
git clone https://github.com/coytx/gora.git
cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron, applies dependency patches
npm run claude:download    # optional: Claude Code binary, only for Claude agent mode
npm run dev
```

Prebuilt installers (macOS, Windows, Linux) are on the [releases page](https://github.com/coytx/gora/releases). They are not signed with a paid certificate, so macOS (right-click, Open, or `xattr -dr com.apple.quarantine /Applications/Gora.app`) and Windows SmartScreen (More info, Run anyway) warn on the first launch; each release lists the steps and a `SHA256SUMS` file.

### Server

The server is a Docker image. Releases publish it to `ghcr.io/coytx/gora-server`; the desktop installer uses this
image by default, and `GORA_SERVER_IMAGE` overrides it (another registry, or a locally built image). The image is published
with each tagged release; to use your own build, build it locally (see "With Docker Compose") and point `GORA_SERVER_IMAGE` at it.

**From the desktop app (recommended).** The server installer connects to a Linux machine over SSH, checks it,
installs Docker if needed, pulls the image and starts the server, showing every step. See
[deploy/installer/README.md](deploy/installer/README.md).

**With Docker Compose.** On a machine you control (a home server, a VPS, a spare Mac or Linux box):

```bash
git clone https://github.com/coytx/gora.git && cd gora
docker build -f deploy/server/Dockerfile -t gora-server:local .
# deploy/installer/compose.universal.yml reads GORA_IMAGE, GORA_UID, GORA_GID and GORA_DATA_DIR (default /srv/gora),
# plus a secrets file at $GORA_DATA_DIR/secrets/gora-server.env (mode 0600) holding GORA_PAIR_INTERNAL_SECRET.
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env && chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=gora-server:local GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

The server listens on `127.0.0.1:4820`. Reach it from your computer over an SSH tunnel
(`ssh -L 4820:127.0.0.1:4820 you@your-server.example.com`), a VPN such as WireGuard or Tailscale, or a reverse proxy
with TLS. Do not expose port 4820 to the open internet without TLS and authentication in front.
In the desktop app: Settings, Server, connect, and pair with the one-time code.

### Android

The Android app lives in this repository under [android/](android/). Build the debug APK:

```bash
cd android
npm ci
export JAVA_HOME=/path/to/jdk-17 ANDROID_HOME=/path/to/android-sdk
eval "$(scripts/gen-enroll-key.sh)"     # your own enrolment key for a local build, git-ignored
npm run build:apk                       # android/app/build/outputs/apk/debug/app-universal-debug.apk
```

Full requirements, pairing and the web preview are in [android/README.md](android/README.md). The app pairs with your
server by scanning a QR code shown in the desktop app.

### Web

Build the web client with `npm run build:web:app`, then serve it with
`GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. It proxies to your server, so the browser sees one origin.
Over HTTPS it installs as an app (see [docs/web-pwa.md](docs/web-pwa.md)).

## Self-hosting

- **Where the data lives**: everything is in the server profile directory (a SQLite database, files, vault, run
  logs). Back it up like any database. A backup script is in `deploy/backup/`.
- **Agents' credentials**: each agent provider uses your own account or API key, kept on your server. Gora does not
  proxy them through anyone else.
- **Updates**: pull a new image or tag and recreate the container. The server drains running tasks before restarting.
- **Local models and voice**: optional sidecars in `deploy/` (speech, local LLM). Model weights are not part of
  this repository and have their own licences.
- **Source offer (AGPL)**: if you run a modified server for other people, you must offer them your source. See
  [Licence](#licence).

## Architecture

```
   Desktop (Electron)      Web        Android (android/)
          \                |                 /
           +------ tRPC over an SSH tunnel / VPN / TLS ------+
                              |
                    Gora server (Node, SQLite)
              profiles, files, runs, tokens, vault
               /            |                 \
        agent runtimes   git worktrees     optional sidecars
   Claude Code, Codex,   (one per task)    (voice, local models)
   ACP agents, OpenAI-
   compatible endpoints
```

| Part | Path |
|---|---|
| Electron main process | `src/main` |
| Preload bridge | `src/preload` |
| React UI | `src/renderer` |
| Headless server | `src/server` |
| Shared types and logic | `src/shared` |
| Web client | `src/web` |
| Android app (React Native + native layer) | `android/` |
| Command line tool for agents | `packages/gora-cli` |
| Figma plugin | `packages/figma-plugin` |
| Docker deploy files | `deploy/` |
| DB schema and migrations | `src/main/lib/db/schema`, `drizzle/` |

Contributors and coding agents: see [AGENTS.md](AGENTS.md).

## Privacy

Gora has no analytics and no remote error reporting. The app talks only to services you configure: the agent
providers and model endpoints you add with your own keys (for example OpenRouter, Hugging Face, fal, Replicate,
Groq, Moonshot, OpenAI, Anthropic), your own server, and, if you enable them, public CDNs for optional assets. All of
these are opt-in. Errors stay in local logs.

## FAQ

**Is Gora free?** The source is under the AGPL-3.0, free to use, study, modify and share under that licence. If you need to keep your modifications closed, embed Gora in a closed product or offer it as a service without sharing source, there is a [commercial licence](COMMERCIAL.md): partners@dopnex.com.

**Do I need a server?** The server is what runs your agents and holds your data, and desktop, web and Android are clients of it. You can run it on the same machine as the desktop app, or on a separate Linux machine so agents keep working when your laptop sleeps.

**What does a server need?** Linux with Docker. The installer in [deploy/installer/README.md](deploy/installer/README.md) lists the checks it performs over SSH.

**Which models can I use?** Claude Code, Codex, Kimi, Cursor, OpenCode, Qwen, custom ACP agents, any OpenAI-compatible endpoint and local models. See [Models and limits](#models-and-limits).

**Subscription or API key?** Both work; each provider uses your own account or key, kept on your server.

**What happens when a limit runs out?** The limits bar shows it and a task can move to another engine in the order you set.

**Where does my data go?** To your server and to the providers you configure. There is no analytics and no remote error reporting. See [Privacy](#privacy).

**Can the AI touch my computer?** Only through the tools and permissions you grant, and the Stop button ends a run.

**How do I contribute?** Read [CONTRIBUTING.md](CONTRIBUTING.md); outside contributions require signing the [CLA](CLA.md).

## Roadmap

- **Android APK by 2026-12-12.** A prebuilt APK on the releases page, next to the build-from-source path above.
- iPhone app: not started; the web client installs as an app on a phone or computer (see [docs/web-pwa.md](docs/web-pwa.md)).
- Messenger chat with your agents: in work.
- A tagged release of the server image and the desktop installers (see the [releases page](https://github.com/coytx/gora/releases)).

## Contributing

Pull requests are welcome. Outside contributions require signing the [CLA](CLA.md) (a bot walks you through it).
Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). For security
problems see [SECURITY.md](SECURITY.md).

## Licence

Gora is available under two licences:

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): free to use, study, modify and share. If you distribute Gora, or let
  other people use a modified version over a network, you must make your source available under the AGPL.
- **Commercial licence** ([COMMERCIAL.md](COMMERCIAL.md)): for proprietary modifications, embedding in a closed
  product, or offering Gora as a service without sharing source. Contact
  [partners@dopnex.com](mailto:partners@dopnex.com).

Parts of Gora derive from the Apache-2.0 project 1Code by 21st.dev; their notices are kept in [NOTICE](NOTICE) and
[LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt). Third-party components keep their own licences.

"Gora" and the golem mascot are trademarks of Coytx & Dopnex and are not licensed under the AGPL.

Gora is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI, Moonshot AI, Cursor, JetBrains or any
other company whose product it can connect to. Claude is a trademark of Anthropic. Codex and OpenAI are trademarks
of OpenAI. All other names belong to their owners and are used only to identify compatible products.

**Music in the film:** "Dreamy Flashback" by Kevin MacLeod (incompetech.com). Licensed under Creative Commons: By Attribution 4.0 License, http://creativecommons.org/licenses/by/4.0/ . Details in [docs/assets/AUDIO-LICENSE.txt](docs/assets/AUDIO-LICENSE.txt).


---

<p align="center"><sub>Made in Armenia and Russia &middot; <a href="https://github.com/coytx/gora">github.com/coytx/gora</a> &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
