#!/usr/bin/env bash
# Runs the database tests. Needs Docker.
#
# Each file gets a throwaway Postgres of its own, so they run side by side, and
# each database is removed when its file is done.
#
#   test_db.sh                          every file in tests-db/
#   test_db.sh tests-db/filing.test.ts  only the files named
#
# TEST_DB_JOBS sets how many run at once (default 4). With TEST_DB_REPORTS set
# to a folder, each file also leaves a JUnit report there.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

run_file() {
  local port="$1" file="$2" name log status=0
  name="$(basename "$file" .test.ts)"
  log="$(mktemp)"
  local report=()
  [[ -z "${TEST_DB_REPORTS:-}" ]] ||
    report=(--junit-path="$TEST_DB_REPORTS/$name.xml")
  SEED_DB_PORT="$port" LOG_LEVELS="${LOG_LEVELS:-error}" deno test \
    --allow-read --allow-write --allow-env --allow-net --allow-run \
    "${report[@]}" "$file" >"$log" 2>&1 || status=$?
  SEED_DB_PORT="$port" docs/plans/watch-first/seed/load.sh down >/dev/null
  # One file's output at a time, whole.
  flock "$LOCK" cat "$log"
  rm -f "$log"
  return "$status"
}
export -f run_file
LOCK="$(mktemp)"
export LOCK
trap 'rm -f "$LOCK"' EXIT
[[ -z "${TEST_DB_REPORTS:-}" ]] || mkdir -p "$TEST_DB_REPORTS"

[[ $# -gt 0 ]] || set -- tests-db/*.test.ts
port=55440
for file in "$@"; do
  printf '%s\0%s\0' "$((port++))" "$file"
done | xargs -0 -n 2 -P "${TEST_DB_JOBS:-4}" bash -c 'run_file "$@"' _
