# Gora backup

One plain copy of the owner's data on the server, `/srv/gora/backups/copy`, refreshed
in place every 3 days (`gora-backup.timer`). `deploy/server/deploy.sh` installs the
script and the timer on every deploy and refreshes the database + profile part before
it switches the container. There is no history, no second copy and no copy on the Mac.

| In the copy | From |
|-------------|------|
| `agents.db` | the live database (online `sqlite3 .backup`, `integrity_check` = ok) |
| `events.db`, `transcripts.db` | the stores of gora-core, when they exist (snapshot after `agents.db`; only chats `agents.db` marks as moved) |
| `profile/`  | `/srv/gora/profile` minus the live DB, the shared-files index, logs, caches and agent worktrees |
| `files/`    | `/srv/gora/files` minus `node_modules` and other build caches |
| `updated`   | when each part was refreshed |

Code is not backed up: it is on GitHub.

The three databases are one set. A run copies all of them into a new folder under `db/`, checks
them, and only then switches to it with one rename; `agents.db`, `events.db` and `transcripts.db`
in the copy are links to the published set. A run that fails or is killed leaves the previous set
as it was. While a set is built, the copy's disk holds both.

The last copy of `events.db` or `transcripts.db` stays. It is taken over into the new
set when the live file is gone or its copy fails, and is kept as `*.db.kept-<time>` when the live
file is another one than before or holds an older state of a moved chat. The run fails (and says
why) while moved chats are missing from the live `transcripts.db`; the previous set then stays,
`agents.db` included. One copy does go: that of `events.db` made before `restoreEvents` took the
events back into `agents.db`, which would otherwise count them twice after a restore.

Run it by hand: `systemctl start gora-backup.service` (log: `journalctl -u gora-backup`).

## Restore

```bash
docker stop gora-server
cp /srv/gora/backups/copy/agents.db /srv/gora/profile/data/agents.db
rm -f /srv/gora/profile/data/agents.db-wal /srv/gora/profile/data/agents.db-shm
# The stores of gora-core go back with it: chats moved there are only there. A file the
# copy does not have stays where it is.
for name in events transcripts; do
  [ -f /srv/gora/backups/copy/$name.db ] || continue
  rm -f /srv/gora/profile/data/$name.db /srv/gora/profile/data/$name.db-wal /srv/gora/profile/data/$name.db-shm
  install -o gora -g gora -m 0644 /srv/gora/backups/copy/$name.db /srv/gora/profile/data/$name.db
done
rsync -a /srv/gora/backups/copy/profile/ /srv/gora/profile/
rsync -a /srv/gora/backups/copy/files/ /srv/gora/files/
chown gora:gora /srv/gora/profile/data/agents.db
docker start gora-server
```
