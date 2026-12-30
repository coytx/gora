#!/usr/bin/env bash
#
# deploy/backup/backup.sh — the one backup of the owner's data on the server.
#
# /srv/gora/backups/copy is a single plain copy, refreshed in place every 3 days by
# gora-backup.timer (and its database + profile part before each deploy, --no-files):
#   agents.db   online-safe snapshot of the live database, integrity-checked
#   events.db, transcripts.db   the same for the stores of gora-core, when they exist
#   db/         the published set of these databases; the three names above are links into it
#   profile/    the rest of the profile: vault, assets, voice clones, provider logins …
#   files/      /srv/gora/files (the «Gora» disk and the project folders)
#   updated     when each part was last refreshed
# Code, caches and agent worktrees are left out: code lives on GitHub and the rest
# regenerates. There is deliberately no history and no second copy, except where refreshing
# would lose data (*.db.kept-<time>): look at those by hand and remove them.
#
# Restore: stop gora-server; copy agents.db (and events.db, transcripts.db) to
# /srv/gora/profile/data/ and delete their -wal/-shm (README.md: nothing is removed that the
# copy does not hold); rsync profile/ and files/ back; start gora-server.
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
# The databases are one set, published together. Each run copies all of them into a new folder, checks them,
# and only then points copy/db at it, in one rename: a run that fails or is killed leaves the previous set whole.
# copy/<name>.db are links into the published set.
exec 9<"$COPY"
flock 9
link(){ ln -sfn "$1" "$2.link" && mv -T "$2.link" "$2"; }
set_name(){ echo "db.$(date +%Y%m%dT%H%M%S).$$${1:-}"; }
drop_other_sets(){
  local current dir
  current=$(readlink "$COPY/db" || true)
  [ -n "$current" ] || return 0
  for dir in "$COPY"/db.[0-9]*; do
    if [ -d "$dir" ] && [ "${dir##*/}" != "$current" ]; then rm -rf "$dir"; fi
  done
}
# Plain files of an earlier script (the first run, or one rolled back) become a set, by hard links.
plain=0
for name in agents events transcripts; do
  if [ -f "$COPY/$name.db" ] && [ ! -L "$COPY/$name.db" ]; then plain=1; fi
done
if [ "$plain" = 1 ]; then
  first=$(set_name -0)
  mkdir "$COPY/$first"
  for name in agents events transcripts; do
    if [ -f "$COPY/$name.db" ]; then ln -L "$COPY/$name.db" "$COPY/$first/$name.db"; fi
  done
  # an older script that keeps a copy moves its link aside: give that the file it means, before db is switched
  for name in "$COPY"/*.db.kept-*; do
    if [ -L "$name" ] && [ -f "$name" ]; then ln -L "$name" "$name.link" && mv -T "$name.link" "$name"; fi
  done
  link "$first" "$COPY/db"
  for name in agents events transcripts; do
    if [ -f "$COPY/db/$name.db" ]; then link "db/$name.db" "$COPY/$name.db"; fi
  done
fi
drop_other_sets
NEW="$COPY/db.new"
rm -rf "$NEW" "$COPY"/*.db.new
trap 'rm -rf "$NEW"' EXIT
as_gora mkdir "$NEW"
# VACUUM INTO, not .backup: .backup restarts from page 1 whenever the live server writes,
# so on a busy multi-GB database it may never finish and floods the disk. VACUUM INTO
# copies one consistent snapshot in a single pass.
as_gora sqlite3 "$PROFILE/data/agents.db" "VACUUM INTO '$NEW/agents.db'"
[ "$(as_gora sqlite3 "$NEW/agents.db" 'PRAGMA integrity_check;')" = ok ] || die "the database copy failed integrity_check"

# Run events and moved chat transcripts live beside agents.db. After it, never before: a chat moved
# meanwhile is then whole in agents.db, and a write still on its way is in agents.db too.
# A store that is not copied is taken over from the previous set; a set that lacks a moved chat is not
# published. A copy that would be replaced by other data is kept beside it, as <name>.db.kept-<time>.
FAILED=0
BLOCKED=0
KEEP=()
failed(){ log "ERROR: $*"; FAILED=1; }
keep(){ KEEP+=("$1"); log "WARNING: $2; the older copy is kept"; }
# The store knows which file it is, whatever its path says.
file_id(){ as_gora sqlite3 "$1" "SELECT value FROM meta WHERE key = 'file'" 2>/dev/null || true; }
MARKS=0
MOVED=0
if [ "$(as_gora sqlite3 "$NEW/agents.db" "SELECT count(*) FROM sqlite_master WHERE name = 'transcript_moved'")" = 1 ]; then
  MARKS=1
  MOVED=$(as_gora sqlite3 "$NEW/agents.db" 'SELECT count(*) FROM transcript_moved')
fi
# restoreEvents puts the events into agents.db and removes events.db: restored beside them, an older copy of it
# would count them twice.
TAKEN_BACK=$(as_gora sqlite3 "$NEW/agents.db" "SELECT value FROM hub_runtime WHERE key = 'native.eventsRestored'" 2>/dev/null || true)
for name in events transcripts; do
  src="$PROFILE/data/$name.db"
  dst="$NEW/$name.db"
  last="$COPY/$name.db"
  # moved chats are only in transcripts.db: without a good copy of it the new agents.db is of no use
  needed=0
  if [ "$name" = transcripts ] && [ "$MOVED" != 0 ]; then needed=1; fi
  good=0
  stale=0
  if [ "$name" = events ] && [ -n "$TAKEN_BACK" ] && [ -f "$last" ] && [ "$(stat -L -c %.3Y "$last" | tr -d .)" -lt "$TAKEN_BACK" ]; then
    stale=1
  fi
  if [ ! -f "$src" ]; then
    if [ "$stale" = 1 ]; then
      log "the events were taken back into agents.db; the older copy of events.db goes"
    elif [ -f "$last" ]; then
      log "WARNING: $src is not there; the last copy stays"
    fi
    if [ "$needed" = 1 ]; then
      failed "chats are moved to transcripts.db and $src is missing"
    fi
  else
    log "$name -> $last"
    if ! as_gora sqlite3 "$src" "VACUUM INTO '$dst'" || [ "$(as_gora sqlite3 "$dst" 'PRAGMA integrity_check;')" != ok ]; then
      failed "the $name copy failed; the last one stays"
    else
      good=1
    fi
  fi
  if [ "$good" = 1 ] && [ "$name" = transcripts ] && [ "$MARKS" = 1 ]; then
    # A copy of a chat that is not marked as moved (a move that did not finish) stays out of the backup:
    # agents.db holds that chat whole.
    if ! as_gora sqlite3 "$dst" "PRAGMA secure_delete = ON;
      ATTACH '$NEW/agents.db' AS agents;
      BEGIN;
      DELETE FROM body WHERE id IN (SELECT id FROM msg WHERE chat NOT IN (SELECT sub_chat_id FROM agents.transcript_moved));
      DELETE FROM msg WHERE chat NOT IN (SELECT sub_chat_id FROM agents.transcript_moved);
      DELETE FROM chats WHERE id NOT IN (SELECT sub_chat_id FROM agents.transcript_moved);
      COMMIT;" >/dev/null; then
      failed "unmoved chats could not be left out of the $name copy"
      good=0
    else
      lost=$(as_gora sqlite3 "$dst" "ATTACH '$NEW/agents.db' AS agents; SELECT count(*) FROM agents.transcript_moved WHERE sub_chat_id NOT IN (SELECT id FROM main.chats)")
      if [ "$lost" != 0 ]; then
        failed "$lost moved chat(s) are not in $src"
        good=0
      # The older copy holds a newer state of a moved chat.
      elif [ -f "$last" ] && [ "$(as_gora sqlite3 "$dst" "ATTACH '$NEW/agents.db' AS agents; ATTACH '$last' AS old;
            SELECT count(*) FROM agents.transcript_moved m JOIN old.chats o ON o.id = m.sub_chat_id
              JOIN main.chats n ON n.id = m.sub_chat_id WHERE n.revision < o.revision")" != 0 ]; then
        keep "$name" "$src lacks what the last copy holds"
      fi
    fi
  fi
  if [ "$good" = 1 ]; then
    if [ -f "$last" ] && [ "$(file_id "$last")" != "$(file_id "$dst")" ]; then
      keep "$name" "$src is another file than the one copied before"
    fi
  else
    if [ "$needed" = 1 ]; then BLOCKED=1; fi
    rm -f "$dst"
    if [ "$stale" = 0 ] && [ -f "$last" ]; then ln -L "$last" "$dst"; fi
  fi
done

if [ "$BLOCKED" = 1 ] && [ -f "$COPY/agents.db" ]; then
  log "WARNING: the databases of this run are not published; the previous set stays"
  rm -rf "$NEW"
else
  kept=$(date +%Y%m%dT%H%M%S)-$$
  for name in ${KEEP[@]+"${KEEP[@]}"}; do
    [ -e "$COPY/$name.db.kept-$kept" ] || ln -L "$COPY/$name.db" "$COPY/$name.db.kept-$kept"
  done
  sync "$NEW"/*.db "$NEW"
  published=$(set_name)
  mv -T "$NEW" "$COPY/$published"
  # a link for a database the previous set did not have: it reads as missing until the set is published
  for name in agents events transcripts; do
    if [ -f "$COPY/$published/$name.db" ] && [ ! -L "$COPY/$name.db" ]; then link "db/$name.db" "$COPY/$name.db"; fi
  done
  link "$published" "$COPY/db"
  sync "$COPY"
  drop_other_sets
fi
# The rest may take hours; a backup before a deploy must not wait for it.
trap - EXIT
flock -u 9

log "profile -> $COPY/profile"
copy_tree \
  --exclude=/data/agents.db --exclude=/data/agents.db-wal --exclude=/data/agents.db-shm \
  --exclude='/data/events.db*' --exclude='/data/transcripts.db*' \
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
[ "$FAILED" = 0 ] || die "the backup is not complete, see above"
log "backup complete"
