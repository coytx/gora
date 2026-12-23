#!/usr/bin/env bash
#
# deploy/backup/backup.sh — the one backup of the owner's data on the server.
#
# /srv/gora/backups/copy is a single plain copy, refreshed in place every 3 days by
# gora-backup.timer (and its database + profile part before each deploy, --no-files):
#   agents.db   online-safe snapshot of the live database, integrity-checked
#   profile/    the rest of the profile: vault, assets, voice clones, provider logins …
#   files/      /srv/gora/files (the «Gora» disk and the project folders)
#   updated     when each part was last refreshed
# Code, caches and agent worktrees are left out: code lives on GitHub and the rest
# regenerates. There is deliberately no history and no second copy.
#
# Restore: stop gora-server; copy agents.db to /srv/gora/profile/data/agents.db and
# delete its -wal/-shm; rsync profile/ and files/ back; start gora-server.
#
set -euo pipefail

PROFILE=/srv/gora/profile
FILES=/srv/gora/files
COPY=/srv/gora/backups/copy
WITH_FILES=1
[ "${1:-}" = "--no-files" ] && WITH_FILES=0

log(){ printf '[%s] %s\n' "$(date -Is)" "$*"; }
die(){ log "ERROR: $*"; exit 1; }
# rsync exit 24 = files vanished while copying (the server is live); that is fine.
copy_tree(){ rsync -a --delete --delete-excluded "$@" || [ $? = 24 ]; }
# As the server's user, so sqlite never leaves root-owned -wal/-shm files behind.
as_gora(){ runuser -u gora -- "$@"; }

install -d -o gora -g gora "$COPY" "$COPY/profile" "$COPY/files"

log "database -> $COPY/agents.db"
rm -f "$COPY/agents.db.new"
# VACUUM INTO, not .backup: .backup restarts from page 1 whenever the live server writes,
# so on a busy multi-GB database it may never finish and floods the disk. VACUUM INTO
# copies one consistent snapshot in a single pass.
as_gora sqlite3 "$PROFILE/data/agents.db" "VACUUM INTO '$COPY/agents.db.new'"
[ "$(as_gora sqlite3 "$COPY/agents.db.new" 'PRAGMA integrity_check;')" = ok ] || die "the database copy failed integrity_check"
mv -f "$COPY/agents.db.new" "$COPY/agents.db"

log "profile -> $COPY/profile"
copy_tree \
  --exclude=/data/agents.db --exclude=/data/agents.db-wal --exclude=/data/agents.db-shm \
  --exclude='/data/shared-files-index.db*' --exclude=/data/tmp/ --exclude=/logs/ --exclude='/tmp-*/' \
  --exclude=/home/.gora/worktrees/ --exclude=/home/.npm/ --exclude=/home/.cache/ \
  "$PROFILE/" "$COPY/profile/"

FILES_AT=$(sed -n 's/^files: //p' "$COPY/updated" 2>/dev/null || true)
if [ "$WITH_FILES" = 1 ]; then
  log "files -> $COPY/files"
  copy_tree \
    --exclude=node_modules/ --exclude=.gradle/ --exclude=.venv/ --exclude=__pycache__/ \
    --exclude=.next/ --exclude=.expo/ --exclude=.cxx/ --exclude=/.gora-trash/ \
    "$FILES/" "$COPY/files/"
  FILES_AT=$(date -Is)
fi

printf 'database and profile: %s\nfiles: %s\n' "$(date -Is)" "${FILES_AT:-never}" > "$COPY/updated"
# No size here: `du` over the whole copy (millions of files on slow disks) took ten minutes and more, and before a
# deploy the server waits in drain mode for this script to end.
log "backup complete"
