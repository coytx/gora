#!/bin/sh
# fetch-models.sh <folder> [file…]: TinyASR's models (Apache-2.0) at a pinned revision, checked against models.sha256.
# Without names: all languages (~1.3 GB). For the volume: docker exec -u 0 gora-tinyasr sh /app/fetch-models.sh /models
set -eu
to=$1; shift
here=$(cd "$(dirname "$0")" && pwd)
url=https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models
mkdir -p "$to"
[ $# -gt 0 ] || set -- $(awk '{print $2}' "$here/models.sha256")
for name in "$@"; do
  sum=$(awk -v n="$name" '$2 == n {print $1}' "$here/models.sha256")
  [ -n "$sum" ] || { echo "unknown model $name" >&2; exit 1; }
  if [ -f "$to/$name" ] && echo "$sum  $to/$name" | sha256sum -c --status; then continue; fi
  curl -fsSL --retry 3 -o "$to/$name.part" "$url/$name"
  echo "$sum  $to/$name.part" | sha256sum -c --status || { rm -f "$to/$name.part"; echo "$name: wrong checksum" >&2; exit 1; }
  mv "$to/$name.part" "$to/$name"
  echo "$name"
done
