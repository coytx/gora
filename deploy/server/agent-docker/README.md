# Agent Docker (rootless daemon on the host)

Lets agents running inside `gora-server` build and run containers (test a web app,
a database, a compose stack) without any access to the host's real Docker.

Everything is optional. The server image carries only the Docker **client**; the
feature is on only when `DOCKER_HOST` is set for the `gora-server` process (a unix
socket that exists, or a tcp URL). Desktop installs and servers without it behave as before.

## What is installed

- A **rootless** `dockerd` owned by the host user `gora` (the same uid the server and
  every agent run as), managed by that user's systemd manager (`enable-linger`).
- It listens on two sockets: `/run/user/<uid>/docker.sock` (private) and
  `/srv/gora/profile/docker/docker.sock`. The second path is inside the profile
  bind-mount, so it has the same path inside `gora-server`. The directory is `0700`, owner `gora`.
- Resource ceiling for the whole `gora` user slice (`user-<uid>.slice.d/50-gora-agent-limits.conf`):
  `MemoryMax=24G`, `MemorySwapMax=0`, `CPUQuota=800%`, `TasksMax=8192`.
- Log rotation for containers: json-file, 10 MB x 3.
- An hourly **reaper** (user timer) stopping containers older than 24 h unless labelled
  `gora.keep=true`, and pruning stopped containers (72 h), unused images (7 d, except those labelled `gora.keep=true`: an agent must not count on an old base image staying) and
  build cache (72 h). It never removes volumes. `GORA_AGENT_TTL_HOURS` changes the TTL,
  `DRY_RUN=1` prints instead of acting.
- The **janitor** (`src/main/lib/janitor`, inside gora-server): containers of ended or idle tasks are stopped
  (2 h idle by default), stopped ones removed after 24 h, old worktrees/task-artifacts/agent caches cleaned
  nightly by the self-cleaning agent (Automations). The root daemon is not reachable from the container, so a
  host timer, `gora-janitor-root.timer` (`janitor-root.sh`, `DRY_RUN=1` supported), prunes only its build cache
  and dangling images. Settings: Settings → Agents → Cleanup.

## Security model

Rootless Docker runs the daemon and every container inside a user namespace mapped to
the `gora` uid plus a subordinate range from `/etc/subuid`. A container "root" is
`gora` on the host; nothing is more privileged. An agent that can reach the socket can
therefore do no more than it already can as `gora`: read and write what `gora` owns.
Bind-mounted project folders keep uid 999 ownership. There is no `docker` group, no
`--privileged` on the host's real daemon, and the host's own `/var/run/docker.sock` is
never mounted into `gora-server`.

Network: published ports bind on the host. `gora-server` reaches them at the compose
network gateway (`172.21.0.1`), only ports `20000-20999`. A ufw rule allows exactly
that: from the compose subnet to the gateway on those ports (tcp). Nothing is opened to
the internet; agents must publish inside that range.

Residual risks: containers share the 24 G / 800% budget of the gora slice with
the server itself, and an agent can fill disk with images (the reaper prunes weekly).

## Install

On the host, as root, with `docker-ce`, `docker-ce-rootless-extras` and `uidmap` installed:

    bash deploy/server/agent-docker/install-host.sh

The script is idempotent. Subnet and gateway are detected from the `gora-server`
container; override with `GORA_AGENT_DOCKER_GATEWAY` / `GORA_AGENT_DOCKER_SUBNET`.
Then add the three variables (see `deploy/server/compose.override.example.yml`) to the
host's `compose.override.yml` and recreate the server:

    DOCKER_HOST=unix:///srv/gora/profile/docker/docker.sock
    GORA_AGENT_DOCKER_ADDR=172.21.0.1
    GORA_AGENT_DOCKER_PORTS=20000-20999

## Verify

    # daemon is rootless
    runuser -u gora -- env DOCKER_HOST=unix:///srv/gora/profile/docker/docker.sock docker info --format '{{.SecurityOptions}}'   # contains rootless
    # from inside the server
    docker exec gora-server docker version
    docker exec gora-server docker run --rm -d -p 20001:80 --name probe nginx:alpine
    docker exec gora-server curl -fsS http://172.21.0.1:20001 >/dev/null && echo reachable
    docker exec gora-server docker rm -f probe
    ufw status | grep 'gora agents'
    sudo -u gora XDG_RUNTIME_DIR=/run/user/999 systemctl --user list-timers gora-agent-reaper.timer

## Undo

    as=(runuser -u gora -- env XDG_RUNTIME_DIR=/run/user/999)
    "${as[@]}" systemctl --user disable --now gora-agent-reaper.timer docker.service
    "${as[@]}" dockerd-rootless-setuptool.sh uninstall
    ufw delete allow in from 172.21.0.0/16 to 172.21.0.1 port 20000:20999 proto tcp
    rm -f /etc/systemd/system/user-999.slice.d/50-gora-agent-limits.conf && systemctl daemon-reload
    rm -rf /srv/gora/profile/docker /srv/gora/.config/docker /srv/gora/.local/bin/gora-agent-reaper \
           /srv/gora/.config/systemd/user/gora-agent-reaper.*
    loginctl disable-linger gora      # only if nothing else of gora needs a user manager
    # Remove the three variables from compose.override.yml and recreate the server.

Images and containers live in `~gora/.local/share/docker`; remove that directory to free the space.
The `/etc/subuid` and `/etc/subgid` lines are harmless and can stay.
