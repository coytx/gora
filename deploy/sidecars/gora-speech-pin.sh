#!/bin/sh
# The speech models (recognition, speech, the expressive voice) must stay in RAM: swap may be on a slow disk,
# and a model that was swapped out while idle can take minutes to answer its first request. Forbids swap for their containers
# (cgroup v2); run every minute, because a recreated container gets a new cgroup.
for c in gora-tinyasr gora-gigaam gora-speech gora-omnivoice gora-phoneme; do
  pid=$(docker inspect "$c" --format '{{.State.Pid}}' 2>/dev/null) || continue
  [ "${pid:-0}" -gt 0 ] || continue
  f=/sys/fs/cgroup$(awk -F: '{print $3}' /proc/$pid/cgroup | head -1)/memory.swap.max
  [ -w "$f" ] && [ "$(cat "$f")" != 0 ] && echo 0 > "$f" && echo "no swap for $c"
done
exit 0
