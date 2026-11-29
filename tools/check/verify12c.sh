#!/usr/bin/env bash
# Step 12C verification.
#
# Each case runs against its own scratch data directory and its own server, so
# a case cannot see a change another one made. The repository's data/ folder is
# never the working directory of a server started here.
#
# The cases are run one at a time on the same port, and each server is stopped
# before the next starts. A leftover server would silently take the next port
# and the case would then be testing a different one, so the bound port is
# checked against the requested one every time.
set -u

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SCRATCH="/tmp/sp12c/cases"
PORT=8123
FAILED=0

if [ -n "${JAVA_HOME:-}" ]; then
  JAVA_BIN="$JAVA_HOME/bin/java"
else
  JAVA_BIN="java"
fi

SERVER_PID=""
BOUND_PORT=""

# The PID holding the port, as Windows reports it. `$!` is the subshell in this
# shell, not java, so the port is the reliable way to name the process to stop.
port_owner() {
  netstat -ano 2>/dev/null | grep "127.0.0.1:$1 .*LISTENING" | awk '{print $5}' | head -1
}

stop_server() {
  local owner
  owner="$(port_owner "$PORT")"
  if [ -n "$owner" ]; then
    taskkill //F //PID "$owner" > /dev/null 2>&1 \
      || kill -9 "$owner" > /dev/null 2>&1
  fi
  if [ -n "$SERVER_PID" ]; then
    kill -9 "$SERVER_PID" > /dev/null 2>&1
    wait "$SERVER_PID" > /dev/null 2>&1
    SERVER_PID=""
  fi
  # Wait for the port to be released before the next case asks for it.
  local deadline=$((SECONDS + 10))
  while [ $SECONDS -lt $deadline ]; do
    if [ -z "$(port_owner "$PORT")" ]; then
      return 0
    fi
    sleep 0.2
  done
  echo "  port $PORT still held after the server was stopped"
  return 1
}

cleanup() { stop_server; }
trap cleanup EXIT

start_server() {
  local dir="$1"
  ( cd "$dir" && exec "$JAVA_BIN" -cp "$REPO/out" app.StockPulseApp "$PORT" > "$dir/server.log" 2>&1 ) &
  SERVER_PID=$!
  BOUND_PORT=""
  local deadline=$((SECONDS + 25))
  while [ $SECONDS -lt $deadline ]; do
    BOUND_PORT="$(grep -o 'StockPulse is running at http://[^ ]*' "$dir/server.log" 2>/dev/null \
      | head -1 | sed 's#.*:##')"
    if [ -n "$BOUND_PORT" ]; then
      return 0
    fi
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "  server exited during startup:"
      sed -n '1,25p' "$dir/server.log"
      return 1
    fi
    sleep 0.2
  done
  echo "  server did not report an address"
  sed -n '1,25p' "$dir/server.log"
  return 1
}

echo "Compiling..."
rm -rf "$REPO/out"
mkdir -p "$REPO/out"
( cd "$REPO" && find src -name '*.java' > /tmp/sp12c/sources.txt \
  && javac -encoding UTF-8 -d out @/tmp/sp12c/sources.txt ) || { echo "compile failed"; exit 1; }

rm -rf "$SCRATCH"
mkdir -p "$SCRATCH"

# Seeds one scratch store from the sample data by letting the server write it.
seed_store() {
  local dir="$1"
  mkdir -p "$dir"
  start_server "$dir" && stop_server
}

run_case() {
  local name="$1"
  local dir="$SCRATCH/$name"
  echo ""
  echo "=== $name ==="
  seed_store "$dir" || { echo "  could not seed"; FAILED=1; return; }
  start_server "$dir" || { echo "  could not start"; FAILED=1; stop_server; return; }
  if [ "$BOUND_PORT" != "$PORT" ]; then
    echo "  WARNING: bound $BOUND_PORT instead of $PORT"
  fi
  ( cd "$REPO" && node tools/check/settings12c.js "$REPO" "http://127.0.0.1:$BOUND_PORT" "$name" "$dir" )
  local rc=$?
  [ $rc -ne 0 ] && FAILED=1
  stop_server
}

# `blocked` breaks the store here, before the harness runs: its first save is the
# one that discovers the break. `demo-rollback` breaks it itself, later: it must
# first set a demo date *successfully*, and only then break the store so that a
# later date-changing save fails. Replacing settings.txt with a directory does
# the breaking - the one technique that reached a real DataFileException in 12B.
for name in normal rejected role-switch refresh-fail hold-refresh dashboard-fail items-fail demo-set-clear demo-reject demo-rollback demo-permissions blocked; do
  dir="$SCRATCH/$name"
  echo ""
  echo "=== $name ==="
  seed_store "$dir" || { echo "  could not seed"; FAILED=1; continue; }
  if [ "$name" = "blocked" ]; then
    start_server "$dir" || { echo "  could not start"; FAILED=1; stop_server; continue; }
    # Break the store under the running server.
    rm -f "$dir/data/settings.txt"
    mkdir "$dir/data/settings.txt"
  else
    start_server "$dir" || { echo "  could not start"; FAILED=1; stop_server; continue; }
  fi
  if [ "$BOUND_PORT" != "$PORT" ]; then
    echo "  WARNING: bound $BOUND_PORT instead of $PORT"
  fi
  ( cd "$REPO" && node tools/check/settings12c.js "$REPO" "http://127.0.0.1:$BOUND_PORT" "$name" "$dir" )
  rc=$?
  [ $rc -ne 0 ] && FAILED=1
  stop_server
done

echo ""
if [ $FAILED -eq 0 ]; then
  echo "ALL CASES PASSED"
else
  echo "SOME CASES FAILED"
fi
exit $FAILED
