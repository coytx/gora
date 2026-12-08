# Contributing to Gora

Thanks for helping. This page tells you how to get a working copy, how to test, and what we need from a pull request.
Coding agents: read [AGENTS.md](AGENTS.md) too.

## Before you start

- **Sign the CLA.** Outside code is accepted only after you sign the [CLA](CLA.md). When you open your first pull
  request a bot comments and walks you through it (one reply, once). We need it because Gora is offered under the AGPL
  and under commercial licences ([COMMERCIAL.md](COMMERCIAL.md)); you keep your copyright.
- **Sign off every commit** (`git commit -s`) to certify the
  [Developer Certificate of Origin](https://developercertificate.org/).
- For anything bigger than a bug fix, **open an issue first** so we can agree on the direction
  before you spend time. Small fixes can go straight to a pull request.
- Be kind: [Code of Conduct](CODE_OF_CONDUCT.md). Security problems go to [SECURITY.md](SECURITY.md), not to issues.

## Get a working copy from a clean clone

Requirements: Node.js 22+ with npm, Python 3 (with `setuptools` on 3.12+), git, a C/C++ toolchain. On macOS the
Xcode Command Line Tools with the licence accepted. Docker is needed only to run the server image.

```bash
git clone https://github.com/coytx/gora.git
cd gora
npm install              # also rebuilds native modules for Electron and applies patches (postinstall)
npm run dev              # Electron with hot reload; uses a separate dev profile and protocol
```

If `postinstall` fails with an Xcode licence error, accept it and run `npm install` again. If it fails inside
`patch-acp-provider`, a dependency changed under the patch: see "Pinned versions and patches" in AGENTS.md.

Claude agent mode needs Anthropic's Claude Code binary: `npm run claude:download`. Other agents need their own CLI or
API key; none are required to start the app.

npm is the only package manager. Do not add bun, pnpm or yarn lockfiles.

## Run the server locally

The headless server is the same code as the desktop's backend. The simplest way to run it is the container flow in
"Server" in the README. To run the bundle directly:

```bash
npm run build:server                                   # bundle into server-dist/server.cjs
node server-dist/server.cjs --profile ./.local-profile --listen 127.0.0.1:4820
```

The native modules (`better-sqlite3`, `node-pty`) are rebuilt for Electron by `npm install`; to run the bundle under
plain Node, rebuild them for Node in a separate checkout, not in the one you use for `npm test`.
Then connect the desktop app or `npm run dev:web` to `http://127.0.0.1:4820`.

## Tests and checks

On Linux, Electron needs its system libraries and a display, and some tests refuse to run as root:

```bash
sudo apt-get install -y libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libgtk-3-0 xvfb xauth   # Debian / Ubuntu names
xvfb-run -a npm test        # run as a normal user, not root; the same prefix works for npm run build:web
```

```bash
npm test                    # vitest on Electron's Node (the only test entry)
npm test src/main/lib/runs  # one directory or file
npm run typecheck           # tsc
npm run build               # electron-vite build
npm run build:server        # server bundle
```

`npm test` must run through the script (not plain `vitest`): native modules are built for Electron's ABI.

The type check has a known baseline of existing errors (`npm run typecheck` is not zero today). CI fails if the number of errors goes **up**. Do not add new
ones, and fix some if you are nearby.

Add or update tests for behaviour you change. Tests use invented data (Northwind, Contour Studio, `*.example`
addresses, `example.com` hosts). Never put real names, hostnames, IP addresses, tokens or paths of your own machine
into code, tests, fixtures or screenshots.

## Bug tracker

Bugs live in [GitHub Issues](https://github.com/coytx/gora/issues), reported with the **Bug report** form. In the app,
**Help, Report a bug** (also Settings, About, and the search palette) opens that form prefilled with the version, OS,
architecture, server version, platform and UI language. The optional "attach the last error text" box is off by default;
the text is shown before it is used and home folder names, IP addresses, e-mails and keys are removed. The app never sends
anything itself: your browser opens the issue form and you press Submit. Set `GORA_ISSUES_URL` to point the app at a
fork's `issues/new` URL.

Labels: `bug`, `needs-triage` (new), `area:desktop|server|web|android|installer`, `platform:mac-arm|mac-intel|windows|linux`,
`priority:high|medium|low`. Maintainers may also keep a project board ("Gora - Bug tracker": Triage, Confirmed,
In progress, Fixed in next release, Done); the labels are the source of truth.

Maintainers: `.github/workflows/issue-triage.yml` labels a new bug (`needs-triage`, platform and area from the form).
To also put new bugs on the board, add the repository secret `ADD_TO_PROJECT_PAT` (a token with `project` write access
to the organisation project) and the repository variable `BUG_TRACKER_PROJECT_URL` (the board's URL). Without them the
workflow still labels the issue and skips the board step.

## Pull request rules

1. Branch from `main`, one topic per pull request, small is better.
2. Commit messages: `type(scope): summary` (for example `fix(chat): keep the draft when switching tabs`).
3. Fill in the pull request template. UI changes need before/after screenshots from demo data.
4. All CI checks must pass: type check, tests, build, secret scan, denylist, CLA.
5. User-visible change: mention it in the pull request description; maintainers update CHANGELOG.md at release time.
6. A maintainer reviews. Expect questions; we merge with a linear history (squash or rebase).

## Code style

- TypeScript strict where possible; follow the surrounding code. No `any` without a reason in a comment.
- React function components and hooks; state with Jotai, Zustand or React Query as the neighbouring code does.
- Database changes: edit the schema in `src/main/lib/db/schema/`, run `npm run db:generate`, commit the migration.
- Every new source file starts with the SPDX header:
  ```
  // SPDX-License-Identifier: AGPL-3.0-only
  // Copyright (C) 2026 Coytx & Dopnex
  ```
- No new telemetry, analytics or phone-home calls. External services must be opt-in and configured by the user.
- Do not add dependencies lightly. They must be permissively licensed (MIT, ISC, BSD, Apache-2.0); no GPL, AGPL,
  SSPL or non-commercial licences, because of dual licensing. Mention each new dependency in the pull request.
- Third-party code or assets: only with a compatible licence, listed in [NOTICE](NOTICE).

## Licence of your contribution

By contributing you agree to the [CLA](CLA.md): your work is licensed to the project under the AGPL-3.0-only and
may also be offered under commercial licences. Files that came from the Apache-2.0 upstream keep their notices.
