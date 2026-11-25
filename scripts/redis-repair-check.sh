#!/bin/bash
# Proves the all-in-one image's Redis start script (docker/redis-start.sh) against the real
# image's Redis, in a throwaway container: a fresh data folder, a valid append-only file, a damaged
# but repairable one, one with only its end cut off (left to Redis), one whose backup fails, an
# unrepairable one, a check tool that cannot run, and supervisor running the [program:redis]
# stanza taken from ./Dockerfile.
#
# Usage: scripts/redis-repair-check.sh <image>      (or IMAGE=<image>)
#   On Colima the checkout and $HOME/.cache must sit under $HOME (bind mounts). Nothing else is
#   touched; the container is named redis-repair-check-<pid> and removed on exit.
set -u

if [ "${1:-}" = "--inside" ]; then
  # ---- runs as root inside the container ----
  START=/app/redis-start.sh
  FAILS=0
  pass() { echo "  ok: $1"; }
  fail() { echo "  FAIL: $1"; FAILS=$((FAILS + 1)); }
  check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

  reset_dir() {
    redis-cli -p 6379 shutdown nosave >/dev/null 2>&1 || true
    sleep 0.5
    rm -rf /data/redis
    mkdir -p /data/redis
    chown redis:redis /data/redis
    chmod 700 /data/redis
  }
  seed_keys() { # write 3000 keys through a throwaway Redis, as the redis user
    gosu redis redis-server --dir /data/redis --appendonly yes --daemonize yes --port 6379 >/dev/null
    sleep 1
    for i in $(seq 1 3000); do echo "SET key$i value$i"; done | redis-cli -p 6379 >/dev/null
    redis-cli -p 6379 shutdown nosave >/dev/null 2>&1 || true
    sleep 1
  }
  damage_incr() { # garbage in the middle of the incremental file, like a cut-off write followed by more writes
    local f sz
    f=$(ls /data/redis/appendonlydir/*.incr.aof | head -n1)
    sz=$(stat -c %s "$f")
    printf 'GARBAGE\r\n*3\r\n$3' | dd of="$f" bs=1 seek=$((sz / 2)) conv=notrunc 2>/dev/null
  }
  cut_tail() { # the end cut off partway through the last command, as an unclean stop leaves it
    local f sz
    f=$(ls /data/redis/appendonlydir/*.incr.aof | head -n1)
    sz=$(stat -c %s "$f")
    truncate -s $((sz - $1)) "$f"
  }
  damage_base() { # a base file that is not a valid RDB
    local f
    f=$(ls /data/redis/appendonlydir/*.base.rdb | head -n1)
    printf 'NOT-AN-RDB-FILE-AT-ALL-0123456789' > "$f"
  }
  start_script() { # the script as supervisor runs it: as redis, in the background
    : > /tmp/start.log
    gosu redis env ${EXTRA_ENV:-} "$START" > /tmp/start.log 2>&1 &
    for _ in $(seq 1 30); do
      redis-cli -p 6379 ping 2>/dev/null | grep -q PONG && return 0
      sleep 0.5
    done
    return 1
  }
  key_count() { redis-cli -p 6379 dbsize | tr -dc 0-9; }
  keys_survived() { # after a repair: the keys before the damage are back, the ones after are not
    local n
    n=$(key_count)
    check "$1 ($n of 3000)" "[ \"$n\" -gt 0 ] && [ \"$n\" -lt 3000 ]"
  }
  owned_by_redis() { check "files stay redis:redis" "[ -d /data/redis/appendonlydir ] && [ -z \"\$(find /data/redis ! -user redis -o ! -group redis)\" ]"; }
  scratch_redis_running() { # the start script's throwaway Redis (no ps in the image: read /proc)
    local f
    for f in /proc/[0-9]*/cmdline; do
      tr '\0' ' ' < "$f" 2>/dev/null | grep -q -- '--port [0] ' && return 0
    done
    return 1
  }
  backups() { ls -d /data/redis/aof-damaged-* 2>/dev/null; }

  echo "case 1: fresh folder"
  reset_dir
  check "script runs" "start_script"
  check "redis answers, empty" "[ \"\$(key_count)\" = 0 ]"
  check "no backup folder" "[ -z \"\$(backups)\" ]"
  check "nothing logged as damaged" "! grep -qi 'damaged' /tmp/start.log"

  echo "case 2: valid file"
  reset_dir; seed_keys
  check "script runs" "start_script"
  check "all 3000 keys back" "[ \"\$(key_count)\" = 3000 ]"
  check "no backup folder" "[ -z \"\$(backups)\" ]"
  check "nothing logged as damaged" "! grep -qi 'damaged' /tmp/start.log"

  echo "case 3: damaged in the middle, repairable"
  reset_dir; seed_keys; damage_incr
  INCR_DAMAGED=$(md5sum /data/redis/appendonlydir/*.incr.aof | cut -d' ' -f1)
  timeout 10 gosu redis redis-server --dir /data/redis --appendonly yes --port 6380 > /tmp/bare.log 2>&1
  check "redis alone refuses the file (the bug)" "grep -q 'Bad file format' /tmp/bare.log"
  check "script runs" "start_script"
  keys_survived "keys from before the damage are back"
  check "one backup folder" "[ \$(backups | wc -l) = 1 ]"
  check "backup holds the damaged file untouched" "[ \"\$(md5sum \$(backups)/*.incr.aof | cut -d' ' -f1)\" = \"$INCR_DAMAGED\" ]"
  check "backup name is dated" "backups | grep -Eq 'aof-damaged-[0-9]{8}T[0-9]{6}Z'"
  check "WARN line names the backup" "[ -n \"\$(backups)\" ] && grep -q 'WARN' /tmp/start.log && grep -q \"\$(backups)\" /tmp/start.log"
  owned_by_redis
  check "data folder stays 700" "[ \"\$(stat -c %a /data/redis)\" = 700 ]"

  for CUT in 7 3; do
    echo "case 3b: end cut off $CUT bytes into the last command (an unclean stop), Redis loads it itself"
    reset_dir; seed_keys; cut_tail $CUT
    check "redis-check-aof does flag the file (why this case exists)" "! redis-check-aof /data/redis/appendonlydir/*.manifest >/dev/null 2>&1"
    check "script runs" "start_script"
    check "no scratch Redis or scratch folder is left behind" "! scratch_redis_running && [ -z \"\$(ls -d /tmp/tmp.* 2>/dev/null)\" ]"
    check "all keys but the cut one are back" "[ \"\$(key_count)\" = 2999 ]"
    check "no backup folder" "[ -z \"\$(backups)\" ]"
    check "the script logs nothing of its own (Redis's own log lines aside)" "! grep -q '^\[redis-start\]' /tmp/start.log"
    owned_by_redis
  done

  echo "case 4: damaged base file, unrepairable"
  reset_dir; seed_keys; damage_base
  check "script runs" "start_script"
  check "redis comes up empty" "[ \"\$(key_count)\" = 0 ]"
  check "one backup folder holding the base file" "[ \$(backups | wc -l) = 1 ] && grep -l NOT-AN-RDB \$(backups)/*.base.rdb >/dev/null 2>&1"
  check "the damaged file is gone from the live place" "! grep -rl NOT-AN-RDB /data/redis/appendonlydir 2>/dev/null"
  check "WARN line says starting empty and where the files are" "[ -n \"\$(backups)\" ] && grep -q 'WARN' /tmp/start.log && grep -qi 'empty' /tmp/start.log && grep -q \"\$(backups)\" /tmp/start.log"
  owned_by_redis
  redis-cli -p 6379 shutdown >/dev/null 2>&1; sleep 1
  check "a second start finds a valid file" "start_script"
  check "and makes no new backup" "[ \$(backups | wc -l) = 1 ]"

  echo "case 5: backup fails (full disk), repair goes ahead anyway"
  reset_dir; seed_keys; damage_incr
  mkdir -p /tmp/failcp
  printf '#!/bin/sh\nexit 1\n' > /tmp/failcp/cp
  chmod +x /tmp/failcp/cp
  EXTRA_ENV="PATH=/tmp/failcp:$PATH"
  check "script runs" "start_script"
  EXTRA_ENV=""
  keys_survived "keys from before the damage are back"
  check "failed backup is logged" "grep -q 'WARN' /tmp/start.log && grep -qi 'backup copy.*failed' /tmp/start.log"

  echo "case 6: the check tool cannot run, so a valid file is left alone"
  reset_dir; seed_keys
  mv /usr/bin/redis-check-aof /usr/bin/redis-check-aof.away
  check "script runs" "start_script"
  mv /usr/bin/redis-check-aof.away /usr/bin/redis-check-aof
  check "all 3000 keys back" "[ \"\$(key_count)\" = 3000 ]"
  check "no backup folder" "[ -z \"\$(backups)\" ]"
  check "WARN line says it could not check" "grep -q 'WARN' /tmp/start.log && grep -qi 'could not check' /tmp/start.log"

  echo "case 7: supervisor runs the Dockerfile's redis program"
  reset_dir; seed_keys; damage_incr
  cat > /tmp/sup.conf << CONF
[unix_http_server]
file=/tmp/sup.sock
[supervisord]
logfile=/tmp/sup.log
pidfile=/tmp/sup.pid
user=root
[rpcinterface:supervisor]
supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface
[supervisorctl]
serverurl=unix:///tmp/sup.sock
CONF
  sed 's#/dev/stdout#/tmp/redis.out#; s#/dev/stderr#/tmp/redis.err#' /t/redis-program.conf >> /tmp/sup.conf
  rm -f /tmp/redis.out /tmp/redis.err
  /usr/bin/supervisord -c /tmp/sup.conf
  for _ in $(seq 1 30); do
    redis-cli -p 6379 ping 2>/dev/null | grep -q PONG && break
    sleep 0.5
  done
  sleep 2
  STATUS=$(supervisorctl -c /tmp/sup.conf status redis)
  echo "  $STATUS"
  check "supervisorctl status redis is RUNNING" "echo \"$STATUS\" | grep -q RUNNING"
  PID=$(supervisorctl -c /tmp/sup.conf pid redis)
  check "the supervised pid is redis-server itself (exec, not a wrapper)" "[ \"\$(cat /proc/$PID/comm)\" = redis-server ]"
  check "it runs as redis" "[ \"\$(stat -c %U /proc/$PID)\" = redis ]"
  check "it was repaired (keys back)" "[ \"\$(key_count)\" -gt 0 ]"
  supervisorctl -c /tmp/sup.conf stop redis
  sleep 1
  check "stop is a clean shutdown (SIGTERM handled by redis)" "grep -qi 'Received SIGTERM' /tmp/redis.out && grep -qi 'ready to exit' /tmp/redis.out"
  check "redis is gone" "! redis-cli -p 6379 ping >/dev/null 2>&1"
  supervisorctl -c /tmp/sup.conf shutdown >/dev/null 2>&1 || true

  echo
  if [ "$FAILS" = 0 ]; then echo "redis-repair-check: all cases passed"; exit 0; fi
  echo "redis-repair-check: $FAILS check(s) failed"
  exit 1
fi

# ---- host side ----
IMAGE="${1:-${IMAGE:-}}"
[ -n "$IMAGE" ] || { echo "usage: $0 <image>"; exit 2; }
cd "$(dirname "$0")/.." || exit 2
ROOT=$(pwd)
[ -f docker/redis-start.sh ] || { echo "FAIL: docker/redis-start.sh is missing"; exit 1; }

mkdir -p "$HOME/.cache"
WORK=$(mktemp -d "$HOME/.cache/redis-repair-check.XXXXXX")
ID="redis-repair-check-$$"
trap 'docker rm -f "$ID" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT INT TERM

# The redis program, exactly as the Dockerfile writes it.
awk '/^\[program:redis\]/{p=1; print; next} /^\[/{p=0} p' Dockerfile > "$WORK/redis-program.conf"
grep -q '^command=/app/redis-start.sh' "$WORK/redis-program.conf" \
  || { echo "FAIL: Dockerfile's [program:redis] does not run /app/redis-start.sh"; cat "$WORK/redis-program.conf"; exit 1; }
[ -x docker/redis-start.sh ] || { echo "FAIL: docker/redis-start.sh is not executable (the image keeps its mode)"; exit 1; }

docker run --rm --name "$ID" --entrypoint bash \
  -v "$ROOT/docker/redis-start.sh:/app/redis-start.sh:ro" \
  -v "$ROOT/scripts/redis-repair-check.sh:/t/check.sh:ro" \
  -v "$WORK/redis-program.conf:/t/redis-program.conf:ro" \
  "$IMAGE" -c 'bash /t/check.sh --inside'
