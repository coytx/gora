#!/bin/sh
# The Gora server and everything its agents run share the host's disk, and it may be a slow one. A recursive search or a build started
# by an agent can take all of it: the server stops answering and the clients lose their connection. The disk scheduler (bfq)
# honours I/O classes: the server itself goes first, whatever the agents start reads and writes only when the disk is free.
# Run every half minute: new agent sessions are caught then, and their children inherit the class.
P=$(docker inspect gora-server --format '{{.State.Pid}}' 2>/dev/null) || exit 0
[ "${P:-0}" -gt 0 ] || exit 0
S=$(ps -o pid=,comm= --ppid "$P" | awk '$2=="gora-server"{print $1}' | head -1)
[ -n "$S" ] || exit 0
ionice -c2 -n0 -p "$S" 2>/dev/null
walk() { for c in $(ps -o pid= --ppid "$1"); do ionice -c3 -p "$c" 2>/dev/null; renice -n 5 -p "$c" >/dev/null 2>&1; walk "$c"; done; }
for c in $(ps -o pid=,comm= --ppid "$S" | awk '$2 !~ /^chrome/{print $1}'); do ionice -c3 -p "$c" 2>/dev/null; renice -n 5 -p "$c" >/dev/null 2>&1; walk "$c"; done
exit 0
