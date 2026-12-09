#!/usr/bin/env bash
# Starts the optional SearXNG service for Gora's WebSearch and tells Gora where it is.
# It never restarts or recreates gora-server: the new setting is read the next time the server starts (the next deploy).
#
#   deploy/searxng/install.sh
#
# Env: GORA_DATA_DIR (default /srv/gora), GORA_NETWORK (the docker network of the Gora server:
# gora_gora on the main host, gora_default for the installer's compose project), GORA_SEARXNG_ENV.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
data="${GORA_DATA_DIR:-/srv/gora}"
secret_env="${GORA_SEARXNG_ENV:-$data/secrets/searxng.env}"
server_env="$data/secrets/gora-server.env"
export GORA_NETWORK="${GORA_NETWORK:-gora_gora}" GORA_SEARXNG_ENV="$secret_env"

docker network inspect "$GORA_NETWORK" >/dev/null 2>&1 || { echo "No docker network $GORA_NETWORK: start the Gora server first, or set GORA_NETWORK." >&2; exit 1; }
mkdir -p "$(dirname "$secret_env")"
if [ ! -f "$secret_env" ]; then
  umask 077
  printf 'SEARXNG_SECRET=%s\n' "$(openssl rand -hex 32)" > "$secret_env"
  echo "Generated $secret_env (0600)."
fi
docker compose -f "$here/compose.yml" up -d
if [ -f "$server_env" ] && ! grep -q '^GORA_SEARXNG_URL=' "$server_env"; then
  printf 'GORA_SEARXNG_URL=http://searxng:8080\n' >> "$server_env"
  echo "Added GORA_SEARXNG_URL to $server_env: gora-server reads it at its next start (the next deploy); nothing was restarted."
fi
echo "SearXNG is up on the docker network $GORA_NETWORK as http://searxng:8080 (no published port)."
