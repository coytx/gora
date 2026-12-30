# syntax=docker/dockerfile:1.7
#
# Gora headless server image (server-runtime slice S6, plan §3.4).
#
# Build from the repository root AFTER bundling the server on the host:
#   node scripts/build-server.mjs && node scripts/check-server-bundle.mjs
#   docker compose -f deploy/server/compose.yml build
#
# Stages:
#   deps    - installs the runtime dependencies from package.server.json and
#             rebuilds better-sqlite3 + node-pty against THIS image's Node ABI
#             (the desktop's node_modules are built for Electron's ABI).
#   claude  - downloads the Claude Code linux-x64 binary with the repo's own
#             script (sha256-verified), so the Mac never has to fetch it.
#   core    - builds gora-core, the Rust sidecar (native/), with the versions of native/Cargo.lock.
#   bundle  - the host's server bundle (server-dist/) with the modes the runtime needs.
#   dockercli - pinned static docker CLI + compose + buildx (sha256-verified). Client
#             only: the daemon is the host's rootless Docker (deploy/server/agent-docker),
#             used by agents only when DOCKER_HOST points at it.
#   runtime - slim image: bundle + migrations + node_modules + claude + gora-core,
#             running as the unprivileged `gora` user (uid 999 / gid 995 on the host).

ARG NODE_IMAGE=node:22-bookworm
ARG NODE_RUNTIME_IMAGE=node:22-bookworm-slim
# The Debian of the runtime image, so that gora-core's glibc fits it.
ARG RUST_IMAGE=rust:1.100.1-slim-bookworm@sha256:47145dcd375f5f2a29b245a79009b5a341c6001cf42e9bff5f5e5ab9f4abf16a

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /build
COPY deploy/server/package.server.json ./package.json
# --ignore-scripts: nothing runs install hooks; the two native modules are then
# compiled explicitly (python3/make/g++ ship with the full bookworm image).
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm rebuild better-sqlite3 node-pty \
 && npm cache clean --force \
 && chmod -R a+rX,go-w node_modules

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS claude
WORKDIR /build
# One pinned Claude Code version, shared with the Mac: the script's own
# CLAUDE_CODE_VERSION constant (currently 2.1.301) is the single source of truth,
# so a run behaves the same wherever it executes. Leave this empty to use that pin;
# override only for experiments with --build-arg CLAUDE_VERSION=x.y.z
ARG CLAUDE_VERSION=
COPY scripts/download-claude-binary.mjs ./scripts/download-claude-binary.mjs
RUN node scripts/download-claude-binary.mjs --platform linux-x64 ${CLAUDE_VERSION:+--version=$CLAUDE_VERSION} \
 && chmod -R a+rX,go-w resources/bin

# ---------------------------------------------------------------------------
# Only native/ goes into this stage: a change in TypeScript leaves it cached. Downloaded crates and compiled
# dependencies stay in the builder's cache, so a change in one crate neither downloads nor compiles them again.
FROM ${RUST_IMAGE} AS core
# gora-paint (boards drawn in gora-core): skia-bindings downloads its prebuilt Skia with curl and links the system fonts.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl pkg-config g++ libfontconfig1-dev libfreetype-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build/native
COPY native/ ./
# touch: cargo tells a changed source by its time, and `git archive` stamps files with the commit's time. Without it,
# building an older commit would keep the newer code that the target cache holds.
RUN --mount=type=cache,id=gora-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=gora-cargo-target,target=/build/target,sharing=locked \
    find . -type f -exec touch {} + \
 && CARGO_TARGET_DIR=/build/target cargo build --release --locked -p gora-core \
 && cp /build/target/release/gora-core /build/gora-core

# ---------------------------------------------------------------------------
# Modes are set here, on a few files. In the runtime stage a `chmod -R` or `chown -R` over /opt/gora copies every file
# below it into a new layer (node_modules and claude too): over 20 minutes on a slow disk, at every deploy.
FROM ${NODE_IMAGE} AS bundle
WORKDIR /build/app
# Source maps (with full sourcesContent) stay a build artifact in server-dist/;
# they are never shipped in the image.
COPY server-dist/server.cjs server-dist/blender-mcp.cjs server-dist/preview-worker.cjs server-dist/BUILD.json ./
COPY server-dist/migrations ./migrations
# The browser app (src/web, built with GORA_WEB_BASE=/app/). Inert unless GORA_WEB_ENABLED=1
# (src/server/web/web-config.ts reads it from `web` beside server.cjs).
COPY server-dist/web ./web
# Expected-version writes take POSIX locks (fcntl) through this helper.
COPY server-dist/posix-commit.py ./posix-commit.py
# `git archive` writes group-writable files.
RUN chmod -R a+rX,go-w /build/app

# ---------------------------------------------------------------------------
# Docker client only (no daemon). Pinned releases, each checked against its sha256:
# compose and buildx against the checksums.txt published with the release; the docker
# static tarball publishes none, so its hash was computed from the official download.
# linux-x64 only (x86_64 / amd64 artifacts), like the claude binary stage.
FROM ${NODE_IMAGE} AS dockercli
ARG DOCKER_VERSION=29.9.1
ARG DOCKER_SHA256=c158ecc55adb3afb01bbd3539ed3b997d20c26dbdc418080506cc1bf5243ff57
ARG COMPOSE_VERSION=5.6.0
ARG COMPOSE_SHA256=40343e21ca777173e69cff5dbafeb37c6f81f3b0d57d9e597f036e95eb63e76a
ARG BUILDX_VERSION=0.38.0
ARG BUILDX_SHA256=4fe4cc38adf48169132749b6ca22a990928db0118e3407584ee553723115d287
WORKDIR /build
RUN curl --fail --silent --show-error --location \
      "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz" \
      --output docker.tgz \
 && echo "${DOCKER_SHA256}  docker.tgz" | sha256sum --check --strict \
 && tar -xzf docker.tgz docker/docker \
 && mkdir -p out/plugins \
 && mv docker/docker out/docker \
 && curl --fail --silent --show-error --location \
      "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-x86_64" \
      --output out/plugins/docker-compose \
 && echo "${COMPOSE_SHA256}  out/plugins/docker-compose" | sha256sum --check --strict \
 && curl --fail --silent --show-error --location \
      "https://github.com/docker/buildx/releases/download/v${BUILDX_VERSION}/buildx-v${BUILDX_VERSION}.linux-amd64" \
      --output out/plugins/docker-buildx \
 && echo "${BUILDX_SHA256}  out/plugins/docker-buildx" | sha256sum --check --strict \
 && chmod 0755 out/docker out/plugins/*

# ---------------------------------------------------------------------------
FROM ${NODE_RUNTIME_IMAGE} AS runtime

# Tools the agents and the diary pipeline shell out to. `gh` is not in Debian's
# repositories; it is installed below from the official release (pinned, checksummed).
# libsm6/libice6: shared libraries the headless Blender (installed on the profile
# volume under tools/blender, driven by the `blender` MCP) links against.
# libfontconfig1/libfreetype6/fonts-dejavu-core: gora-core links the first two and does not start without them.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git openssh-client procps python3 python3-venv python3-pip ffmpeg jq xz-utils \
      libsm6 libice6 postgresql-client \
      libfontconfig1 libfreetype6 fonts-dejavu-core \
      build-essential pkg-config libssl-dev \
 && rm -rf /var/lib/apt/lists/*

# pnpm and yarn for the owner's projects (agent shells, integration checks):
# Corepack shims in /usr/local/bin run the version a project pins in
# `packageManager`, fetched on first use into $HOME/.cache/node/corepack
# (the profile volume). No prompt: nothing here has a terminal to answer it.
RUN corepack enable

# Toolchains an agent installs for the owner's projects (rustup, go, pipx, uv) live on the profile volume under
# $HOME (compose sets HOME=/srv/gora/profile/home), so they survive image updates; their bin folders are on PATH.
# build-essential above is the C toolchain and linker that cargo, cgo and native Python/Node modules need.
ENV PATH=/srv/gora/profile/home/.cargo/bin:/srv/gora/profile/home/.local/bin:/srv/gora/profile/home/go/bin:$PATH
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# Official immutable release, pinned against its published SHA2-256SUMS.
# Debian bookworm's2023 downloader cannot serve the current media pipeline.
ARG YT_DLP_VERSION=2026.08.19
ARG YT_DLP_SHA256=1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6
RUN curl --fail --silent --show-error --location \
      "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp" \
      --output /usr/local/bin/yt-dlp \
 && echo "${YT_DLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum --check --strict \
 && chmod 0755 /usr/local/bin/yt-dlp \
 && yt-dlp --version

# GitHub CLI: «Войти через GitHub» (Settings → Providers) runs `gh auth login --web`, then `gh auth setup-git` makes
# plain git use that login; the login lives in $HOME/.config/gh on the profile volume. Official release, pinned
# against the SHA-256 of gh_<version>_checksums.txt.
ARG GH_VERSION=2.107.0
ARG GH_SHA256=3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270
RUN curl --fail --silent --show-error --location \
      "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
      --output /tmp/gh.tar.gz \
 && echo "${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum --check --strict \
 && tar --extract --gzip --file /tmp/gh.tar.gz --directory /tmp --strip-components=2 "gh_${GH_VERSION}_linux_amd64/bin/gh" \
 && install -m 0755 /tmp/gh /usr/local/bin/gh \
 && rm -f /tmp/gh /tmp/gh.tar.gz \
 && gh --version

# Docker client (root-owned). Inert unless DOCKER_HOST is set for the process; see
# deploy/server/agent-docker/README.md.
COPY --from=dockercli --chmod=0755 /build/out/docker /usr/local/bin/docker
COPY --from=dockercli --chmod=0755 /build/out/plugins/ /usr/local/lib/docker/cli-plugins/

# Match the host's `gora` account so files on the bind-mounted volumes keep
# the right ownership. Guards: the ids may already exist in a base image.
RUN (getent group 995 >/dev/null || groupadd -g 995 gora) \
 && (getent passwd 999 >/dev/null || useradd -u 999 -g 995 -m -d /home/gora -s /bin/bash gora)

WORKDIR /opt/gora
# The install is read-only for the service user (root's files, no group or other writes); all state lives in the volumes.
COPY --from=deps --chown=root:root /build/node_modules ./node_modules
COPY --from=claude --chown=root:root /build/resources/bin/linux-x64/claude ./bin/claude
COPY --from=claude --chown=root:root /build/resources/bin/VERSION ./bin/VERSION
# The server looks for it beside claude (src/main/lib/native/supervisor.ts).
COPY --from=core --chown=root:root --chmod=0755 /build/gora-core ./bin/gora-core
# What changes with every deploy comes last.
COPY --from=bundle --chown=root:root /build/app/ ./

# NODE_ENV is for the server process only: it drops the variable at startup
# (src/server/child-env.ts) so agent shells and project checks never inherit it.
ENV NODE_ENV=production \
    GORA_PROFILE=/srv/gora/profile \
    # HOME inside the profile volume so ~/.claude.json, Codex/Claude logins and
    # shell dotfiles survive container recreation.
    HOME=/srv/gora/profile/home \
    SHELL=/bin/bash

VOLUME ["/srv/gora/profile", "/srv/gora/files"]
# Inside the container the server binds the container interface; the host only
# publishes it on 127.0.0.1:4820 (compose.yml), so it stays loopback-only.
EXPOSE 4820

USER 999:995

HEALTHCHECK --interval=30s --timeout=5s --start-period=300s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4820/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# $HOME is created on first start (fresh volume), then the server takes over
# the process so SIGTERM reaches it directly.
ENTRYPOINT ["bash", "-c", "mkdir -p \"$HOME\" && exec node /opt/gora/server.cjs --profile \"$GORA_PROFILE\" --listen 0.0.0.0:4820 \"$@\"", "--"]
