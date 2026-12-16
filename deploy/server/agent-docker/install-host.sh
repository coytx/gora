#!/usr/bin/env bash
# Sets up the rootless Docker daemon that Gora agents use. Run as root ON THE HOST
# (not in a container), from anywhere:  sudo bash deploy/server/agent-docker/install-host.sh
# Idempotent: every step checks its state first. See README.md for the model and for undo.
#
# Overridable environment:
#   GORA_USER            host account the server and agents run as          (default gora)
#   GORA_HOME            its home directory                                  (default: from passwd)
#   GORA_PROFILE         profile dir, bind-mounted into gora-server          (default /srv/gora/profile)
#   GORA_SERVER_CONTAINER container used to detect the network               (default gora-server)
#   GORA_AGENT_DOCKER_GATEWAY  host-side gateway the agents reach            (default: detected, else 172.21.0.1)
#   GORA_AGENT_DOCKER_SUBNET   subnet allowed to reach the ports             (default: detected, else 172.21.0.0/16)
#   GORA_AGENT_DOCKER_PORTS    port range, a:b                               (default 20000-20999)
#   MEM_MAX / CPU_QUOTA / TASKS_MAX  limits for the gora user slice          (24G / 800% / 8192)
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GORA_USER="${GORA_USER:-gora}"
GORA_SERVER_CONTAINER="${GORA_SERVER_CONTAINER:-gora-server}"
GORA_PROFILE="${GORA_PROFILE:-/srv/gora/profile}"
MEM_MAX="${MEM_MAX:-24G}"
CPU_QUOTA="${CPU_QUOTA:-800%}"
TASKS_MAX="${TASKS_MAX:-8192}"
PORTS="${GORA_AGENT_DOCKER_PORTS:-20000-20999}"
if ! [[ "$PORTS" =~ ^([0-9]{4,5})-([0-9]{4,5})$ ]] || [ "${BASH_REMATCH[1]}" -lt 1024 ] || [ "${BASH_REMATCH[2]}" -gt 65535 ] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
  echo "GORA_AGENT_DOCKER_PORTS must be MIN-MAX with 1024 <= MIN <= MAX <= 65535, got: $PORTS" >&2
  exit 1
fi
UFW_PORTS="${PORTS/-/:}"

log() { printf '==> %s\n' "$*"; }

id "$GORA_USER" >/dev/null 2>&1 || { echo "user $GORA_USER does not exist" >&2; exit 1; }
uid="$(id -u "$GORA_USER")"
gid="$(id -g "$GORA_USER")"
GORA_HOME="${GORA_HOME:-$(getent passwd "$GORA_USER" | cut -d: -f6)}"
sock_dir="$GORA_PROFILE/docker"
sock="$sock_dir/docker.sock"

for bin in dockerd-rootless-setuptool.sh dockerd rootlesskit newuidmap; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "missing $bin: install docker-ce, docker-ce-rootless-extras and uidmap first" >&2
    exit 1
  }
done

# --- 1. subordinate uid/gid ranges ------------------------------------------
ensure_subid() {
  local file="$1"
  if grep -q "^${GORA_USER}:" "$file" 2>/dev/null; then
    log "$file already has an entry for $GORA_USER"
    return
  fi
  local start=231072 size=65536
  # Pick the next free 65536-block above every range in use (231072 when it is free).
  local top
  top="$(awk -F: -v s=$start 'BEGIN{m=0} {e=$2+$3; if (e>m) m=e} END{print (m>s?m:s)}' "$file" 2>/dev/null || echo $start)"
  [ -n "$top" ] || top=$start
  [ "$top" -ge "$start" ] || top=$start
  echo "${GORA_USER}:${top}:${size}" >>"$file"
  log "added ${GORA_USER}:${top}:${size} to $file"
}
touch /etc/subuid /etc/subgid
ensure_subid /etc/subuid
ensure_subid /etc/subgid

# --- 2. resource limits for everything the gora user runs --------------------
slice_dir="/etc/systemd/system/user-${uid}.slice.d"
slice_conf="$slice_dir/50-gora-agent-limits.conf"
mkdir -p "$slice_dir"
want="[Slice]
MemoryMax=${MEM_MAX}
MemorySwapMax=0
CPUQuota=${CPU_QUOTA}
TasksMax=${TASKS_MAX}"
if [ "$(cat "$slice_conf" 2>/dev/null || true)" != "$want" ]; then
  printf '%s\n' "$want" >"$slice_conf"
  systemctl daemon-reload
  log "wrote $slice_conf"
else
  log "$slice_conf up to date"
fi

# --- 3. user manager that survives logout ------------------------------------
loginctl enable-linger "$GORA_USER"
runtime_dir="/run/user/$uid"
for _ in $(seq 1 30); do [ -d "$runtime_dir" ] && break; sleep 1; done
[ -d "$runtime_dir" ] || { echo "$runtime_dir did not appear after enable-linger" >&2; exit 1; }

# --- 4. socket directory visible inside gora-server --------------------------
install -d -o "$GORA_USER" -g "$gid" -m 0700 "$sock_dir"

# --- 5. daemon.json: private socket plus the one gora-server mounts ----------
cfg_dir="$GORA_HOME/.config/docker"
install -d -o "$GORA_USER" -g "$gid" -m 0755 "$GORA_HOME/.config" "$cfg_dir"
cfg="$cfg_dir/daemon.json"
want_cfg="{
  \"hosts\": [\"unix://${runtime_dir}/docker.sock\", \"unix://${sock}\"],
  \"log-driver\": \"json-file\",
  \"log-opts\": {\"max-size\": \"10m\", \"max-file\": \"3\"}
}"
restart_daemon=0
if [ "$(cat "$cfg" 2>/dev/null || true)" != "$want_cfg" ]; then
  if [ -f "$cfg" ]; then
    cp -p "$cfg" "$cfg.bak"
    echo "warning: $cfg differs and is replaced (old copy: $cfg.bak); the rootless dockerd restarts and stops running agent containers" >&2
  fi
  printf '%s\n' "$want_cfg" >"$cfg"
  chown "$GORA_USER:$gid" "$cfg"
  restart_daemon=1
  log "wrote $cfg"
fi

# --- 6. rootless daemon as gora ----------------------------------------------
as_gora() {
  runuser -u "$GORA_USER" -- env \
    HOME="$GORA_HOME" XDG_RUNTIME_DIR="$runtime_dir" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime_dir/bus" "$@"
}
if ! as_gora systemctl --user is-enabled docker.service >/dev/null 2>&1; then
  as_gora dockerd-rootless-setuptool.sh install
else
  log "rootless docker already installed"
fi
as_gora systemctl --user enable docker.service >/dev/null 2>&1 || true
if [ "$restart_daemon" = 1 ]; then
  as_gora systemctl --user restart docker.service
else
  as_gora systemctl --user start docker.service
fi
for _ in $(seq 1 30); do [ -S "$sock" ] && break; sleep 1; done
[ -S "$sock" ] || { echo "$sock did not appear" >&2; exit 1; }

# --- 7. firewall: containers' published ports, from the compose network only --
gateway="${GORA_AGENT_DOCKER_GATEWAY:-}"
subnet="${GORA_AGENT_DOCKER_SUBNET:-}"
if [ -z "$gateway" ] || [ -z "$subnet" ]; then
  if command -v docker >/dev/null 2>&1 && docker inspect "$GORA_SERVER_CONTAINER" >/dev/null 2>&1; then
    # The network gora-server shares with the host, preferring the compose default one.
    net="$(docker inspect "$GORA_SERVER_CONTAINER" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' | tr ' ' '\n' | grep -E '(^|_)gora$' | head -n1 || true)"
    [ -n "$net" ] || net="$(docker inspect "$GORA_SERVER_CONTAINER" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')"
    if [ -n "$net" ]; then
      [ -n "$gateway" ] || gateway="$(docker network inspect "$net" --format '{{range .IPAM.Config}}{{.Gateway}} {{end}}' | awk '{print $1}')"
      [ -n "$subnet" ] || subnet="$(docker network inspect "$net" --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' | awk '{print $1}')"
    fi
  fi
fi
if [ -z "$gateway" ] || [ -z "$subnet" ]; then
  echo "could not detect the compose network of $GORA_SERVER_CONTAINER (is it running?). Set GORA_AGENT_DOCKER_GATEWAY and GORA_AGENT_DOCKER_SUBNET, e.g. 172.21.0.1 and 172.21.0.0/16." >&2
  exit 1
fi
log "agents reach published ports at $gateway:$PORTS from $subnet"
if command -v ufw >/dev/null 2>&1; then
  if ufw status | grep -F "$gateway $UFW_PORTS/tcp" | grep -qF "$subnet"; then
    log "ufw rule already present"
  else
    ufw allow in from "$subnet" to "$gateway" port "$UFW_PORTS" proto tcp comment "gora agents: rootless docker test ports"
  fi
else
  echo "ufw not installed: allow tcp $UFW_PORTS on $gateway from $subnet in your firewall yourself" >&2
fi

# --- 8. reaper ----------------------------------------------------------------
install -d -o "$GORA_USER" -g "$gid" -m 0755 "$GORA_HOME/.local" "$GORA_HOME/.local/bin" \
  "$GORA_HOME/.config/systemd" "$GORA_HOME/.config/systemd/user"
install -o "$GORA_USER" -g "$gid" -m 0755 "$here/reaper.sh" "$GORA_HOME/.local/bin/gora-agent-reaper"
for unit in gora-agent-reaper.service gora-agent-reaper.timer; do
  src="$here/$unit"
  if [ "$unit" = gora-agent-reaper.service ]; then
    # The unit names the installed path; keep it right when GORA_HOME is not /srv/gora.
    sed "s#^ExecStart=.*#ExecStart=$GORA_HOME/.local/bin/gora-agent-reaper#" "$src" \
      | install -o "$GORA_USER" -g "$gid" -m 0644 /dev/stdin "$GORA_HOME/.config/systemd/user/$unit"
  else
    install -o "$GORA_USER" -g "$gid" -m 0644 "$src" "$GORA_HOME/.config/systemd/user/$unit"
  fi
done
as_gora systemctl --user daemon-reload
as_gora systemctl --user enable --now gora-agent-reaper.timer

# --- 9. janitor (root Docker share) --------------------------------------------
# The rest of the janitor runs inside gora-server (src/main/lib/janitor). The root daemon is not reachable from there, so a
# nightly host timer prunes its build cache and dangling images (never a container, never a volume).
install -m 0755 "$here/janitor-root.sh" /usr/local/sbin/gora-janitor-root
install -m 0644 "$here/gora-janitor-root.service" "$here/gora-janitor-root.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now gora-janitor-root.timer

log "done. Verify (see README.md):"
echo "  runuser -u $GORA_USER -- env DOCKER_HOST=unix://$sock docker info --format '{{.SecurityOptions}}'"
echo "Then give the gora-server process DOCKER_HOST=unix://$sock, GORA_AGENT_DOCKER_ADDR=$gateway, GORA_AGENT_DOCKER_PORTS=$PORTS"
