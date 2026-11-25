#!/bin/bash
# Starts Redis for the all-in-one image (supervisor's [program:redis], as the redis user).
#
# A full disk can leave Redis's append-only file damaged in the middle, and Redis then refuses to
# start on every attempt, so the backend never comes up and nobody can sign in. Before starting,
# check the file:
#   - none yet (first start), or it passes: start Redis as it is.
#   - redis-check-aof flags it, but Redis loads it on its own (an unclean stop leaves the end cut
#     off, and Redis's aof-load-truncated drops the cut command): start Redis as it is.
#     redis-check-aof cannot tell that from real damage, so a throwaway Redis is asked to load it.
#   - damaged, and Redis cannot load it: copy the whole append-only folder to aof-damaged-<UTC
#     time> beside it, repair it with redis-check-aof --fix, check again, start Redis.
#   - the repair fails: keep the damaged folder in the dated one and start Redis empty. Everyone
#     is signed out (sessions live in Redis).
# Disk space is not checked first: if the backup cannot be made, say so and repair anyway. Old
# backup folders are never deleted. Logs go to stdout like the other programs.
# If the check tool itself cannot run (not "damaged"), nothing is touched and Redis starts as it is.
#
# redis-server is started with exec, so supervisor watches the real process and its signals
# reach it. Tested by scripts/redis-repair-check.sh.

DATA=/data/redis
AOF="$DATA/appendonlydir"
CHECK=/usr/bin/redis-check-aof

log() { echo "[redis-start] $*"; }

start_redis() { exec /usr/bin/redis-server --dir "$DATA" --appendonly yes; }

MANIFEST=$(ls "$AOF"/*.manifest 2>/dev/null | head -n 1)

# First start (no append-only folder or manifest): nothing to check.
[ -n "$MANIFEST" ] || start_redis

# The check exits 0 for a valid file and 1 for a damaged one. Anything else means it could not
# run, which says nothing about the file.
CHECK_OUT=$("$CHECK" "$MANIFEST" 2>&1)
CHECK_RC=$?
[ "$CHECK_RC" = 0 ] && start_redis
if [ "$CHECK_RC" != 1 ]; then
  log "WARN: could not check the Redis append-only file (redis-check-aof exited $CHECK_RC); starting Redis without repairing."
  start_redis
fi
WHY=$(echo "$CHECK_OUT" | tail -n 1)

# Does Redis load it on its own? A throwaway Redis (no TCP port, nothing saved) loads the live
# files the way the real one would, including dropping a cut-off end; one that cannot load them
# exits. Returns 0 if it loaded them, 1 if it exited, 2 if it was still loading after the limit.
SCRATCH_DIR=$(mktemp -d) || { log "WARN: could not make a scratch folder; starting Redis without repairing."; start_redis; }
LOAD_LIMIT=1800
scratch_stop() {
  kill "$1" 2>/dev/null
  wait "$1" 2>/dev/null
}
redis_loads_it() {
  /usr/bin/redis-server --dir "$DATA" --appendonly yes --save "" --port 0 \
    --unixsocket "$SCRATCH_DIR/r.sock" >"$SCRATCH_DIR/log" 2>&1 &
  local pid=$! waited=0
  trap 'scratch_stop "$pid"; rm -rf "$SCRATCH_DIR"; exit 1' TERM INT
  while kill -0 "$pid" 2>/dev/null; do
    if redis-cli -s "$SCRATCH_DIR/r.sock" ping 2>/dev/null | grep -q PONG; then
      redis-cli -s "$SCRATCH_DIR/r.sock" shutdown nosave >/dev/null 2>&1
      scratch_stop "$pid"
      trap - TERM INT
      return 0
    fi
    sleep 0.2
    waited=$((waited + 1))
    if [ "$waited" -ge $((LOAD_LIMIT * 5)) ]; then
      scratch_stop "$pid"
      trap - TERM INT
      return 2
    fi
  done
  trap - TERM INT
  return 1
}
redis_loads_it
LOADED=$?
if [ "$LOADED" = 0 ]; then
  rm -rf "$SCRATCH_DIR"
  start_redis
elif [ "$LOADED" = 2 ]; then
  rm -rf "$SCRATCH_DIR"
  log "WARN: Redis was still loading the append-only file after ${LOAD_LIMIT}s; starting it as it is, without repairing."
  start_redis
fi
WHY="$WHY; Redis: $(tail -n 1 "$SCRATCH_DIR/log")"
rm -rf "$SCRATCH_DIR"

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP="$DATA/aof-damaged-$STAMP"
n=1
while [ -e "$BACKUP" ]; do
  n=$((n + 1))
  BACKUP="$DATA/aof-damaged-$STAMP-$n"
done

BACKED_UP=0
if cp -a "$AOF" "$BACKUP"; then
  BACKED_UP=1
else
  rm -rf "$BACKUP"
  log "WARN: the backup copy of the damaged Redis file to $BACKUP failed (disk full?); repairing it anyway."
fi

if echo y | "$CHECK" --fix "$MANIFEST" >/dev/null 2>&1 && "$CHECK" "$MANIFEST" >/dev/null 2>&1; then
  WHERE="The damaged copy is in $BACKUP"
  [ "$BACKED_UP" = 1 ] || WHERE="No backup copy could be made."
  log "WARN: the Redis append-only file was damaged and has been repaired ($WHY). Data written after the damage is lost. $WHERE"
  start_redis
fi

# The repair failed: set the damaged folder aside and start Redis empty.
if [ "$BACKED_UP" = 1 ]; then
  rm -rf "$AOF" || log "WARN: could not remove the damaged folder $AOF; Redis may fail to start."
else
  mv "$AOF" "$BACKUP" || log "WARN: could not move the damaged folder $AOF aside; Redis may fail to start."
fi
log "WARN: the Redis append-only file was damaged ($WHY) and could not be repaired. Starting Redis empty, so everyone is signed out and signs in again. The old files are in $BACKUP"
start_redis
