#!/usr/bin/env bash
#
# deploy/server/deploy.sh — one script to deploy gora-server from git.
#
# Replaces the former per-release operator dirs (67 of them, 24 hand-edited
# deploy-now.sh scripts) and the `FROM <previous-tag> + COPY payload` image chain.
# Run it ON THE SERVER, from the server checkout (all development happens there):
#
#   ssh root@<your-server> $GORA_CHECKOUT/deploy/server/deploy.sh [<commit-ish>]
#
# It:
#
#   1. bundles the server in the dev container (deploy/dev/dev.sh: scripts/build-server.mjs + check),
#   2. puts a `git archive` of <commit> PLUS the fresh bundle in /srv/gora/build/<tag>,
#   3. builds ONE image from deploy/server/Dockerfile, tagged <version>-<shortsha>,
#   4. drains: puts the server in drain mode (tasks save a WIP commit and stop, new turns and auto-starts are held,
#      questions stay open; they continue by themselves once after the restart), waits for 0 active runs (gated,
#      no-interrupt), then refreshes the data backup. A server without drain mode (the release before this one)
#      is only waited for, as before,
#   5. recreates the container from the single flattened compose + host override,
#   6. health-checks, and rolls back to the previous tag if it comes up unhealthy,
#   7. prunes gora-server tags, keeping the live one plus the rollback.
#
# Usage:
#   deploy/server/deploy.sh [<commit-ish>]      # build + deploy (defaults to HEAD)
#   deploy/server/deploy.sh --rollback          # recreate from the recorded rollback tag
#   deploy/server/deploy.sh --build-only [<c>]  # build + ship the image, do not switch
#   deploy/server/deploy.sh --switch [<c>]      # switch to the image an earlier --build-only made (a restart only)
#
# Env knobs:
#   GORA_GRACE    drain grace seconds   (default 150: a running tool call gets 30 s, then the task commits and stops)
#   GORA_NO_DRAIN=1  skip the server's drain mode (wait for idle only, the old behaviour)
#   GORA_KEEP     newest tags to keep   (default 1, plus the rollback tag)
#   GORA_CUT_BACKGROUND=1  switch although helpers of idle chats still work in the background
#   GORA_WEDGED   comma-sep run ids to ignore in the gate (known-stuck runs; default none)
#   GORA_ROOT     data root on the host     (default /srv/gora: profile, files, secrets, runtime, build, backup)
#   GORA_CHECKOUT the server checkout       (default $GORA_ROOT/files/workspaces/gora)
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEV="$REPO_ROOT/deploy/dev/dev.sh"                # node, npm: only in the dev container
GIT=(git -c safe.directory="$REPO_ROOT")          # the checkout belongs to gora, this runs as root
GRACE="${GORA_GRACE:-150}"
KEEP="${GORA_KEEP:-1}"
WEDGED="${GORA_WEDGED:-}"
HEALTH_TRIES=90
DRAIN_URL="http://127.0.0.1:4820/trpc"
DRAIN_TOKEN=""
DRAIN_TOKEN_NAME=""
DRAIN_ON=0

GORA_ROOT="${GORA_ROOT:-/srv/gora}"
GORA_CHECKOUT="${GORA_CHECKOUT:-$GORA_ROOT/files/workspaces/gora}"
BUILD_ROOT="$GORA_ROOT/build"
COMPOSE_REL=deploy/server/compose.yml         # inside the per-tag build context
OVERRIDE="$GORA_ROOT/runtime/compose.override.yml"
ENVFILE="$GORA_ROOT/secrets/gora-server.env"
STATE="$GORA_ROOT/runtime/deploy-state"          # CURRENT_TAG / ROLLBACK_TAG

log(){ printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die(){ log "ERROR: $*"; exit 1; }
# Every step runs on the host itself.
rsh(){ bash -c "$*"; }
[ "$REPO_ROOT" = "$GORA_CHECKOUT" ] && [ -d "$GORA_ROOT/profile" ] \
  || die "run this on the server from its checkout: ssh root@<your-server> $GORA_CHECKOUT/deploy/server/deploy.sh (set GORA_ROOT / GORA_CHECKOUT if the layout differs)"

# ---- the server's drain mode (projectOrchestrator.drainStart/Status/End over the loopback tRPC endpoint) ------------
# A short-lived agent token with the runtime:drain scope is minted for the deploy and revoked at the end.
# Best effort: a server that predates drain mode refuses the scope or the procedure, and the deploy waits for idle only.
# The token goes to curl on stdin (-H @-), never on its command line, so `ps` does not show it.
auth_header(){ printf 'authorization: Bearer %s\n' "$DRAIN_TOKEN"; }
trpc(){ # $1 = query|mutation, $2 = procedure, $3 = JSON input object (optional)
  local kind="$1" proc="$2" input="${3:-}"
  if [ "$kind" = query ]; then
    auth_header | curl -fsS -m 20 -H @- "$DRAIN_URL/$proc"
  else
    auth_header | curl -fsS -m 20 -H @- -H 'content-type: application/json' \
      -d "{\"json\":${input:-null}}" "$DRAIN_URL/$proc"
  fi
}
# Print "idle=<0|1> runs=<n> helpers=<n> saving=<n> parked=<n> questions=<n>" from a drain status response on stdin.
drain_summary(){
  python3 -c 'import sys,json
d=json.load(sys.stdin)["result"]["data"]["json"]
d=d.get("status",d)
print("idle=%d runs=%d helpers=%d saving=%d parked=%d questions=%d"%(d["idle"],len(d["activeRuns"]),len(d.get("childRuns",[])),sum(1 for t in d["tasks"] if t["state"]=="saving"),len(d["parked"]),d["openQuestions"]))'
}
drain_enter(){
  [ "${GORA_NO_DRAIN:-0}" = 1 ] && { log "drain mode skipped (GORA_NO_DRAIN=1)"; return 0; }
  DRAIN_TOKEN_NAME="deploy-drain-$(date +%s)"
  local out
  if ! out=$(rsh "docker exec gora-server node /opt/gora/server.cjs agent-token create --name $DRAIN_TOKEN_NAME --scopes runtime:drain --ttl-days 1 --json" 2>/dev/null); then
    log "this server has no drain mode yet (token scope refused): waiting for idle only"; DRAIN_TOKEN_NAME=""; return 0
  fi
  DRAIN_TOKEN=$(printf '%s' "$out" | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])') || { DRAIN_TOKEN=""; return 0; }
  local res
  if res=$(trpc mutation projectOrchestrator.drainStart "{\"reason\":\"deploy\",\"ttlSeconds\":$(( GRACE + 900 ))}" 2>/dev/null); then
    DRAIN_ON=1
    log "drain mode on: tasks save their work and stop; new turns held ($(printf '%s' "$res" | drain_summary 2>/dev/null || echo started))"
  else
    log "this server has no drain mode yet: waiting for idle only"
  fi
}
# Leave the drain on the server that is still the old one (the gate timed out, a step failed). Never fails.
drain_leave(){
  if [ "$DRAIN_ON" = 1 ]; then
    trpc mutation projectOrchestrator.drainEnd "{}" >/dev/null 2>&1 && log "drain mode off: held work continues" || log "could not end the drain (it ends by itself at its deadline)"
    DRAIN_ON=0
  fi
  if [ -n "$DRAIN_TOKEN_NAME" ]; then
    rsh "docker exec gora-server node /opt/gora/server.cjs agent-token revoke $DRAIN_TOKEN_NAME" >/dev/null 2>&1 || true
    DRAIN_TOKEN_NAME=""; DRAIN_TOKEN=""
  fi
}
# 0 when the runner reports no task in flight now AND on the previous poll (>= 4 s earlier); with an unreadable status
# (an old server) the runs table decides, as before.
idle_polls=0
drain_tasks_settled(){
  local ign n
  ign=$(python3 -c 'import sys,json; print(json.dumps({"json":{"ignoreRuns":[x for x in sys.argv[1].split(",") if x]}}))' "$WEDGED")
  if ! n=$(auth_header | curl -fsS -m 20 -G -H @- --data-urlencode "input=$ign" "$DRAIN_URL/projectOrchestrator.drainStatus" 2>/dev/null \
      | python3 -c 'import sys,json
d=json.load(sys.stdin)["result"]["data"]["json"]
print(len(d.get("tasks",[])), len(d.get("backgroundChats",[])))' 2>/dev/null); then
    return 0
  fi
  # Helpers of a chat whose turn is over have no run row: a switch in that pause kills them in the middle of their work
  if [ "${n#* }" != 0 ] && [ "${GORA_CUT_BACKGROUND:-0}" != 1 ]; then
    log "gate: ${n#* } chat(s) with helpers still working in the background (GORA_CUT_BACKGROUND=1 switches anyway; they go on by a new turn)"
    idle_polls=0; return 1
  fi
  n=${n% *}
  if [ "$n" = 0 ]; then idle_polls=$((idle_polls+1)); else idle_polls=0; fi
  [ "$idle_polls" -ge 2 ]
}
drain_progress(){
  [ "$DRAIN_ON" = 1 ] || return 0
  trpc query projectOrchestrator.drainStatus 2>/dev/null | drain_summary 2>/dev/null || true
}
# A failed or aborted deploy must not leave the old server holding its work.
trap 'drain_leave' EXIT

# Drain gate: hold until 0 non-wedged runs are active, then a short grace window.
# Mirrors the proven operator gate-check: read-only query of the runs table.
drain_gate(){
  local gate_js grace_start out
  gate_js=$(cat <<JS
const D=require("better-sqlite3");
const db=new D(process.env.GORA_PROFILE+"/data/agents.db",{readonly:true});
const WEDGED=new Set("${WEDGED}".split(",").filter(Boolean));
const CUT="${GORA_CUT_BACKGROUND:-0}"==="1";
const act=db.prepare("SELECT id,status,target,parent_run_id,sub_chat_id FROM runs WHERE status IN ('accepted','running','queued','starting','pending')").all();
const child=r=>r.target==="subagent"||Boolean(r.parent_run_id);
// A helper that works on after its chat's turn has a run of its own, and nothing stops it: with GORA_CUT_BACKGROUND=1 the
// restart cuts it, and its chat goes on by a new turn (parent-wake.ts).
const background=r=>child(r)&&!act.some(p=>!child(p)&&p.sub_chat_id===r.sub_chat_id);
const others=act.filter(r=>!WEDGED.has(r.id)&&!(CUT&&background(r)));
console.log("active="+act.length+" other="+others.length+(others.length?" others:"+others.map(r=>r.id.slice(0,8)+"/"+r.status+(child(r)?"/helper":"")).join(","):""));
process.exit(others.length===0?0:7);
JS
)
  log "draining (grace ${GRACE}s)…"
  drain_enter
  grace_start=$(date +%s)
  while :; do
    if out=$(rsh "docker exec -i gora-server node -" <<<"$gate_js" 2>&1); then
      # The runs table alone is not enough: a task told to save has no run row between its first turn (cancelled) and its
      # WIP-commit turn. With drain mode on, the runner must also report no task in flight, on two polls a few seconds apart.
      if [ "$DRAIN_ON" = 1 ] && ! drain_tasks_settled; then
        log "gate: $out (runs idle, tasks still saving) $(drain_progress)"
      else
        log "gate: $out -> idle"; return 0
      fi
    else
      log "gate: $out $(drain_progress)"
      idle_polls=0
    fi
    if [ $(( $(date +%s) - grace_start )) -ge "$GRACE" ]; then
      drain_leave
      die "runs still active after ${GRACE}s grace; aborting (nothing changed)"
    fi
    sleep 4
  done
}

# Refresh the one data backup (database + profile, deploy/backup/backup.sh) before switching.
backup_data(){
  log "refreshing the data backup (database + profile) in $GORA_ROOT/backups/copy"
  rsh "$GORA_ROOT/backup/backup.sh --no-files" || die "data backup failed; aborting before switch"
}

# Keep the backup script and its 3-day timer on the host in step with this commit.
install_backup(){
  rsh "install -D -m 0755 $CTX/deploy/backup/backup.sh $GORA_ROOT/backup/backup.sh \
    && install -m 0644 $CTX/deploy/backup/gora-backup.service $CTX/deploy/backup/gora-backup.timer /etc/systemd/system/ \
    && systemctl daemon-reload && systemctl enable --now gora-backup.timer >/dev/null" || die "could not install the backup timer"
}

# Recreate the container at a given image tag from the single compose + override.
# $1 = image tag, $2 = reason (deploy|rollback). On unhealthy: roll back to the
# previously-current tag (for a deploy) and fail.
switch_tag(){
  local tag="$1" reason="$2" ctx prev h i img
  ctx="$BUILD_ROOT/$tag"
  rsh "test -f $ctx/$COMPOSE_REL" \
    || die "no compose context for $tag at $ctx (build it first)"
  prev=$(rsh "grep '^CURRENT_TAG=' $STATE 2>/dev/null | cut -d= -f2" || true)

  rsh "cd $ctx && GORA_IMAGE_TAG='$tag' docker compose \
        -f $COMPOSE_REL -f $OVERRIDE --env-file $ENVFILE up -d server" \
    || die "compose up failed for $tag"

  h=unhealthy
  for i in $(seq 1 "$HEALTH_TRIES"); do
    h=$(rsh "docker inspect gora-server --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}'" 2>/dev/null || echo none)
    log "health=$h"; [ "$h" = healthy ] && break; sleep 5
  done
  img=$(rsh "docker inspect gora-server --format '{{.Config.Image}}'" 2>/dev/null || echo "?")

  if [ "$h" != healthy ]; then
    if [ "$reason" = deploy ] && [ -n "$prev" ] && [ "$prev" != "$tag" ]; then
      log "UNHEALTHY -> rolling back to $prev"
      rsh "cd $BUILD_ROOT/$prev && GORA_IMAGE_TAG='$prev' docker compose \
            -f $COMPOSE_REL -f $OVERRIDE --env-file $ENVFILE up -d server" || true
    fi
    die "gora-server unhealthy after switch to $tag (image now $img)"
  fi

  # Record state: new current; for a forward deploy the old current becomes rollback.
  if [ "$reason" = deploy ] && [ -n "$prev" ] && [ "$prev" != "$tag" ]; then
    rsh "printf 'CURRENT_TAG=%s\nROLLBACK_TAG=%s\n' '$tag' '$prev' > $STATE"
  else
    rsh "sed -i 's/^CURRENT_TAG=.*/CURRENT_TAG=$tag/' $STATE 2>/dev/null || printf 'CURRENT_TAG=%s\n' '$tag' > $STATE"
  fi
  DRAIN_ON=0   # the new process starts without drain mode; it queues the tasks the drain parked, once
  log "live: gora-server:$tag (healthy); rollback tag: ${prev:-<unchanged>}"
  prune_tags "$tag" "$prev"
}

# Keep the newest $KEEP gora-server tags (by image creation time) plus the
# rollback tag; delete the rest. Never touches an image a container is using.
prune_tags(){
  local current="$1" rollback="$2" keep_js
  log "pruning gora-server tags (keep newest $KEEP + rollback ${rollback:-none})"
  rsh KEEP="$KEEP" CURRENT="$current" ROLLBACK="$rollback" 'bash -s' <<'PRUNE'
set -u
inuse=$(docker ps -a --format '{{.Image}}' | sort -u)
keep=$(docker images gora-server --format '{{.CreatedAt}}\t{{.Tag}}' \
        | sort -r | awk -F'\t' '{print $2}' | grep -v '^<none>$' | head -n "${KEEP}")
protect=$(printf '%s\n%s\n%s\n%s\n' "$keep" "$CURRENT" "$ROLLBACK" "local" | sort -u | grep -v '^$')
for tag in $(docker images gora-server --format '{{.Tag}}' | grep -v '^<none>$' | sort -u); do
  if printf '%s\n' "$protect" | grep -qx "$tag"; then continue; fi
  if printf '%s\n' "$inuse" | grep -qx "gora-server:$tag"; then continue; fi
  echo "  rmi gora-server:$tag"
  docker rmi "gora-server:$tag" >/dev/null 2>&1 || echo "  (in use / skipped) gora-server:$tag"
done
PRUNE
}

# -------------------------------------------------------------------------
MODE=deploy
COMMIT=HEAD
while [ $# -gt 0 ]; do
  case "$1" in
    --rollback)   MODE=rollback ;;
    --build-only) MODE=build-only ;;
    --switch)     MODE=switch ;;
    -h|--help)    sed -n '2,/^set -euo pipefail/{/^set/d;p}' "$0"; exit 0 ;;
    -*)           die "unknown flag $1" ;;
    *)            COMMIT="$1" ;;
  esac
  shift
done

if [ "$MODE" = rollback ]; then
  RB=$(rsh "grep '^ROLLBACK_TAG=' $STATE 2>/dev/null | cut -d= -f2" || true)
  [ -n "$RB" ] || die "no ROLLBACK_TAG recorded in $STATE"
  rsh "docker image inspect gora-server:$RB >/dev/null 2>&1" || die "rollback image gora-server:$RB is gone"
  drain_gate
  backup_data
  switch_tag "$RB" rollback
  exit 0
fi

cd "$REPO_ROOT"
SHA=$("${GIT[@]}" rev-parse --short "$COMMIT")
[ "$("${GIT[@]}" rev-parse HEAD)" = "$("${GIT[@]}" rev-parse "$COMMIT^{commit}")" ] \
  || die "the checkout at $REPO_ROOT is not at $COMMIT: the bundle is built from the working tree, check out $COMMIT first"
[ -z "$("${GIT[@]}" status --porcelain --untracked-files=no)" ] || die "the checkout at $REPO_ROOT has uncommitted changes"
VERSION=$("$DEV" node -p "require('./package.json').version")
TAG="${VERSION}-${SHA}"
CTX="$BUILD_ROOT/$TAG"
log "deploying commit $SHA as gora-server:$TAG"

if [ "$MODE" = switch ]; then
  rsh "docker image inspect gora-server:$TAG >/dev/null 2>&1" || die "gora-server:$TAG is not built yet (run --build-only first)"
  install_backup
  drain_gate
  if [ "${GORA_SKIP_BACKUP:-0}" = 1 ]; then log "data backup skipped (GORA_SKIP_BACKUP=1)"; else backup_data; fi
  switch_tag "$TAG" deploy
  log "done: gora-server:$TAG"
  exit 0
fi

log "bundling server in the dev container (scripts/build-server.mjs)"
"$DEV" node scripts/build-server.mjs
"$DEV" node scripts/check-server-bundle.mjs
log "building the web app (served at /app when GORA_WEB_ENABLED=1)"
"$DEV" env GORA_WEB_BASE=/app/ npm run --silent build:web
"$DEV" sh -c 'rm -rf server-dist/web && cp -r out/web server-dist/web'

log "shipping git archive of $SHA + server-dist to $CTX"
rsh "rm -rf $CTX && mkdir -p $CTX"
"${GIT[@]}" archive --format=tar "$COMMIT" | rsh "tar -x -C $CTX"
tar -cf - -C "$REPO_ROOT" --exclude='server-dist/*.map' server-dist | rsh "tar -x -C $CTX"

log "building image gora-server:$TAG on host (single COPY layer, no FROM-chain)"
rsh "cd $CTX && docker build -f deploy/server/Dockerfile -t gora-server:$TAG ." || die "image build failed"

if [ "$MODE" = build-only ]; then
  log "built gora-server:$TAG (not switched; --build-only)"
  exit 0
fi

install_backup
drain_gate
if [ "${GORA_SKIP_BACKUP:-0}" = 1 ]; then log "data backup skipped (GORA_SKIP_BACKUP=1)"; else backup_data; fi
switch_tag "$TAG" deploy
log "done: gora-server:$TAG"
