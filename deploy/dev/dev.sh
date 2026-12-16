#!/usr/bin/env bash
#
# deploy/dev/dev.sh — run a command in the Gora development container on the server.
# All Gora development (npm ci, npm test, typecheck, builds) happens here, not on the Mac.
#
#   ssh root@<your-server> $GORA_CHECKOUT/deploy/dev/dev.sh npm test src/main/lib/finance
#
# The checkout is $GORA_CHECKOUT (default /srv/gora/checkout, owned by the gora user). The container gora-dev
# (image gora-dev:local from deploy/dev/Dockerfile) is built and started when missing. It runs
# as gora, keeps the npm cache in $GORA_DEV_HOME (default /srv/gora/dev/home) and is separate from gora-server.
set -euo pipefail
W="${GORA_CHECKOUT:-/srv/gora/checkout}"
HOME_DIR="${GORA_DEV_HOME:-/srv/gora/dev/home}"
docker image inspect gora-dev:local >/dev/null 2>&1 || docker build -q -t gora-dev:local "$W/deploy/dev" >/dev/null
# --init: a reaping PID 1, so the shells and test runners agents leave behind do not pile up as zombies. A container that was created without it is recreated.
if [ "$(docker inspect -f '{{.State.Running}} {{.HostConfig.Init}}' gora-dev 2>/dev/null)" != "true true" ]; then
  docker rm -f gora-dev >/dev/null 2>&1 || true
  install -d -o gora -g gora "$HOME_DIR"
  docker run -d --init --name gora-dev --restart unless-stopped --user "$(id -u gora):$(id -g gora)" \
    -e HOME=/home/dev -e CI=1 -v "$W:$W" -v "$HOME_DIR:/home/dev" -w "$W" gora-dev:local sleep infinity >/dev/null
fi
exec docker exec -i -w "$W" gora-dev "$@"
