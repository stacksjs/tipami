#!/usr/bin/env bash
# Run installed iOS journeys one after another on this Mac.
#
#   scripts/ios-journeys.sh <Tipami.app> <logs> <journey>[:<locale>]...
#
# Each journey gets a new simulator, database and server, so none can see what
# an earlier one left behind. A journey that fails does not stop the next, and
# the script fails at the end if any did. Evidence goes to <logs>/<journey>.
#
# PORT, PORT_API, APP_URL and DB_DATABASE_PATH say where the servers listen and
# where the disposable database lives. The database is replaced per journey.
set -euo pipefail

[ $# -ge 3 ] || { sed -n '2,12p' "$0" >&2; exit 2; }
app=$1
logs_root=$2
shift 2

: "${APP_URL:?}" "${PORT:?}" "${PORT_API:?}" "${DB_DATABASE_PATH:?}"

runtime=$(xcrun simctl list --json runtimes | jq -er '
  [.runtimes[] | select(.isAvailable and (.identifier | contains(".iOS-")))]
  | max_by(.version | split(".") | map(tonumber)) | .identifier')

journey() (
  set -euo pipefail
  name=${1%%:*}
  locale=''
  [ "$name" = "$1" ] || locale=${1#*:}
  logs="$logs_root/$name${locale:+-$locale}"
  mkdir -p "$logs"
  if [ "$name" = referral ] || [ "$name" = order-support ]; then
    # Same isolated wallet-only environment as the Android wallet journey.
    export STRIPE_SECRET_KEY=sk_test_wallet_acceptance_fixture
    export STRIPE_PUBLISHABLE_KEY=pk_test_wallet_acceptance_fixture
  fi

  timing=''
  simulator=''
  finish() {
    scripts/acceptance-stack.sh stop --logs "$logs"
    [ -z "$timing" ] || kill "$timing" 2>/dev/null || true
    [ -z "$simulator" ] || xcrun simctl delete "$simulator" || true
  }
  trap finish EXIT

  rm -f "$DB_DATABASE_PATH" "$DB_DATABASE_PATH-wal" "$DB_DATABASE_PATH-shm"
  ./buddy migrate > "$logs/migrate.log" 2>&1
  ./buddy seed:demo > "$logs/seed.log" 2>&1
  simulator=$(xcrun simctl create "Tipami $name" com.apple.CoreSimulator.SimDeviceType.iPhone-16 "$runtime")
  scripts/acceptance-stack.sh start --logs "$logs" --web "$PORT" --attempts 45 --ready "$APP_URL/api/businesses?partners_only=1"
  bun tests/acceptance/ios-server-timing.ts > "$logs/ios-server-timing.jsonl" &
  timing=$!
  TIPAMI_IOS_TEST_JOURNEY=$name TIPAMI_IOS_TEST_LOCALE=$locale TIPAMI_IOS_TEST_DEVICE=$simulator \
    bun tests/acceptance/ios-discover.ts "$app" "$DB_DATABASE_PATH" "$logs"
)

failed=()
for entry in "$@"; do
  echo "::group::iOS $entry journey"
  # Not `journey || ...`: inside a condition, bash ignores set -e.
  set +e
  journey "$entry"
  status=$?
  set -e
  echo '::endgroup::'
  if [ "$status" -ne 0 ]; then
    failed+=("$entry")
    echo "::error::The iOS $entry journey failed."
  fi
done

[ "${#failed[@]}" -eq 0 ] || { echo "Failed: ${failed[*]}" >&2; exit 1; }
