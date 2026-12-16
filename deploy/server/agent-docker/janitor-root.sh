#!/usr/bin/env bash
# The root Docker's share of Gora's janitor (the rootless daemon is cleaned by gora-server itself, janitor/service.ts).
# Prunes only build cache and DANGLING images older than KEEP_HOURS (default 72). It never stops or removes a container,
# never touches a volume, and skips images labelled gora.keep=true. Containers of the root daemon are Gora's own services
# (gora-server, searxng, memory hub, web-ip, sidecars) and the owner's: not this script's business.
# DRY_RUN=1 only prints what docker thinks is reclaimable.
set -uo pipefail
KEEP_HOURS="${GORA_JANITOR_KEEP_HOURS:-72}"
DRY="${DRY_RUN:-0}"
command -v docker >/dev/null || { echo "janitor-root: no docker"; exit 0; }
if [ "$DRY" = 1 ]; then
  echo "would: docker builder prune -af --filter until=${KEEP_HOURS}h   (build cache, currently: $(docker system df --format '{{.Type}} {{.Reclaimable}}' | grep -i 'build cache'))"
  echo "would: docker image prune -f --filter until=${KEEP_HOURS}h --filter label!=gora.keep=true   (dangling: $(docker image ls -f dangling=true -q | wc -l) images)"
  exit 0
fi
docker builder prune -af --filter "until=${KEEP_HOURS}h" | tail -1
docker image prune -f --filter "until=${KEEP_HOURS}h" --filter "label!=gora.keep=true" | tail -1
