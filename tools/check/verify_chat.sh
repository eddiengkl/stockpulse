#!/usr/bin/env bash
# Gemini chat panel verification.
#
# The panel is frontend code, but it talks to the real Java server, so the
# harness runs against a live JVM on a scratch data directory. Only the
# /api/ai/chat response is mocked inside the harness, so no Gemini request is
# made and no key is needed.
#
# The repository's data/ folder is never the working directory of the server
# started here, and the repository's own web/ files are read, never written.
set -u

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SCRATCH="/tmp/spchat"
PORT=8147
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
mkdir -p "$SCRATCH"
( cd "$REPO" && find src -name '*.java' > "$SCRATCH/sources.txt" \
  && javac -encoding UTF-8 -d out @"$SCRATCH/sources.txt" ) || { echo "compile failed"; exit 1; }

# The scratch store is seeded by letting the server write it, so the shape of
# data/ is whatever the application produces rather than something hand-made.
rm -rf "$SCRATCH/case"
mkdir -p "$SCRATCH/case"
echo "Seeding scratch store..."
start_server "$SCRATCH/case" && stop_server || { echo "could not seed"; exit 1; }

echo "Starting server on $PORT..."
start_server "$SCRATCH/case" || { echo "could not start"; exit 1; }
if [ "$BOUND_PORT" != "$PORT" ]; then
  echo "  WARNING: bound $BOUND_PORT instead of $PORT"
fi

( cd "$REPO" && node tools/check/chat24.js "$REPO" "http://127.0.0.1:$BOUND_PORT" )
rc=$?
stop_server
[ $rc -ne 0 ] && FAILED=1

echo ""
if [ $FAILED -eq 0 ]; then
  echo "CHAT PANEL CHECKS PASSED"
else
  echo "CHAT PANEL CHECKS FAILED"
fi
exit $FAILED
