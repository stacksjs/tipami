#!/usr/bin/env bash
# Run the API and a web front end for a browser or device acceptance suite, and
# stop every process they started.
#
#   scripts/acceptance-stack.sh start --logs <dir> --web <port> [--ready <url>]...
#   scripts/acceptance-stack.sh start --logs <dir> --dashboard <port> [--ready <url>]...
#   scripts/acceptance-stack.sh stop --logs <dir>
#
# `start` launches `buddy dev api` and either `buddy serve` (--web) or the
# Stacks dashboard server (--dashboard, on PORT_DASHBOARD) in one new process
# group, writes its id to <dir>/stack.pgid, and returns once every --ready URL
# answers with a 2xx (or, with --ready-code <status> <url>, that status). The
# servers log to <dir>/api.log and <dir>/web.log or <dir>/dashboard.log; if
# they stop or never get ready, the tails of those logs are printed and it
# fails. Migrate and seed the database before calling it.
#
# `stop` signals the whole group. Killing the PIDs `&` returns is not enough:
# those are `buddy` wrappers, and the servers they spawn would outlive them.
# Call it from an EXIT trap so a failed suite stops its servers too.
#
# ACCEPTANCE_STACK_API and ACCEPTANCE_STACK_WEB replace the two commands, for
# the unit test of this script.
set -euo pipefail

usage() {
  sed -n '2,8p' "$0" >&2
  exit 2
}

action=${1:-}
[ -n "$action" ] || usage
shift

logs=''
mode=''
port=''
attempts=60
ready_urls=()
ready_codes=()

while [ $# -gt 0 ]; do
  case "$1" in
    --logs) logs=$2; shift 2 ;;
    --web) mode=web; port=$2; shift 2 ;;
    --dashboard) mode=dashboard; port=$2; shift 2 ;;
    --ready) ready_urls+=("$2"); ready_codes+=(''); shift 2 ;;
    --ready-code) ready_codes+=("$2"); ready_urls+=("$3"); shift 3 ;;
    --attempts) attempts=$2; shift 2 ;;
    *) usage ;;
  esac
done

[ -n "$logs" ] || usage
pgid_file="$logs/stack.pgid"

stop_stack() {
  [ -f "$pgid_file" ] || return 0
  local pgid
  pgid=$(cat "$pgid_file")
  rm -f "$pgid_file"
  kill -TERM -- "-$pgid" 2>/dev/null || return 0
  for _ in $(seq 1 50); do
    kill -0 -- "-$pgid" 2>/dev/null || return 0
    sleep 0.2
  done
  kill -KILL -- "-$pgid" 2>/dev/null || true
}

print_logs() {
  local file
  for file in "$logs"/api.log "$logs"/web.log "$logs"/dashboard.log; do
    [ -f "$file" ] && { echo "--- $file"; tail -n 40 "$file"; }
  done
  return 0
}

answers() {
  local url=$1 code=$2
  if [ -z "$code" ]; then
    curl -fsS --max-time 3 "$url" -o /dev/null 2>/dev/null
  else
    [ "$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null)" = "$code" ]
  fi
}

case "$action" in
  stop)
    stop_stack
    ;;
  start)
    [ -n "$mode" ] && [ -n "$port" ] || usage
    mkdir -p "$logs"
    if [ -f "$pgid_file" ]; then
      echo "acceptance-stack: $pgid_file exists; stop the running stack first" >&2
      exit 1
    fi

    api_command=${ACCEPTANCE_STACK_API:-'./buddy dev api --no-schedule'}
    if [ "$mode" = web ]; then
      web_command=${ACCEPTANCE_STACK_WEB:-"./buddy serve --port $port"}
      web_log="$logs/web.log"
    else
      web_command=${ACCEPTANCE_STACK_WEB:-'bun --preload ./scripts/dashboard-serve-options.ts node_modules/@stacksjs/actions/dist/serve/dashboard.js'}
      web_log="$logs/dashboard.log"
      export PORT_DASHBOARD=$port
      export API_URL=${API_URL:-"http://127.0.0.1:${PORT_API:?PORT_API is required for --dashboard}"}
    fi

    # Job control puts the background subshell in a process group of its own,
    # led by it, and both servers inherit that group. (setsid would do the
    # same, but macOS, where this also runs, has no setsid.)
    set -m
    (
      set +m
      bash -c "$api_command" > "$logs/api.log" 2>&1 &
      bash -c "$web_command" > "$web_log" 2>&1 &
      wait
    ) < /dev/null > /dev/null 2>&1 &
    pgid=$!
    set +m
    echo "$pgid" > "$pgid_file"

    for attempt in $(seq 1 "$attempts"); do
      if ! kill -0 -- "-$pgid" 2>/dev/null; then
        echo "acceptance-stack: the servers exited before they were ready" >&2
        print_logs >&2
        rm -f "$pgid_file"
        exit 1
      fi
      ready=true
      if [ "${#ready_urls[@]}" -gt 0 ]; then
        for i in "${!ready_urls[@]}"; do
          answers "${ready_urls[$i]}" "${ready_codes[$i]}" || { ready=false; break; }
        done
      fi
      if [ "$ready" = true ]; then
        echo "acceptance-stack: ready after $attempt attempts (process group $pgid)"
        exit 0
      fi
      sleep 2
    done

    echo "acceptance-stack: not ready after $attempts attempts" >&2
    print_logs >&2
    stop_stack
    exit 1
    ;;
  *)
    usage
    ;;
esac
