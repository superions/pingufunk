#!/usr/bin/env bash
set -euo pipefail

# Bounded parallel integration suite runner with per-task buffered logs,
# accurate wall-clock timings and clean signal cleanup.
SUITE="${1:-all}"
MAX_PARALLEL="${PINGUFUNK_INTEGRATION_MAX_PARALLEL:-4}"
LOG_DIR="$(mktemp -d "${RUNNER_TEMP:-/tmp}/pingufunk-integration.XXXXXXXX")"
ACTIVE_PIDS=()

cleanup() {
  if [[ "${#ACTIVE_PIDS[@]}" -gt 0 ]]; then
    kill -TERM "${ACTIVE_PIDS[@]}" 2>/dev/null || true
    wait "${ACTIVE_PIDS[@]}" 2>/dev/null || true
  fi
  rm -rf -- "$LOG_DIR"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

case "$SUITE" in
  all|arr|media|database) ;;
  *) echo "Unsupported integration suite: $SUITE (use all|arr|media|database)" >&2; exit 1 ;;
esac

TASK_NAMES=()
TASK_CMDS=()
add_task() {
  TASK_NAMES+=("$1")
  TASK_CMDS+=("$2")
}

# Ordered longest/heaviest first so all worker slots stay balanced.
if [[ "$SUITE" == all || "$SUITE" == media ]]; then
  add_task "media-sqlite-pg" "bash scripts/media-container-smoke.sh"
fi
if [[ "$SUITE" == all || "$SUITE" == arr ]]; then
  add_task "arr-rendition-8-variants" "bash scripts/rendition-quality-arr-smoke.sh"
fi
if [[ "$SUITE" == all || "$SUITE" == database ]]; then
  add_task "db-pg-auto-migrate-smoke" "bash scripts/ci-pg-container-smoke.sh"
  add_task "db-pg-bootstrap" "bash scripts/postgresql-container-smoke.sh"
  add_task "db-pg-current" "PINGUFUNK_SMOKE_SOURCE_VARIANT=current bash scripts/postgresql-container-smoke.sh"
  add_task "db-sqlite-runtime" "bash scripts/sqlite-container-smoke.sh"
fi
if [[ "$SUITE" == all || "$SUITE" == arr ]]; then
  add_task "arr-tv-republished-direct" "node scripts/tv-delivery-arr-smoke.mjs direct republished"
  add_task "arr-tv-republished-forwarded" "node scripts/tv-delivery-arr-smoke.mjs forwarded republished"
  add_task "arr-tv-cold-direct" "node scripts/tv-delivery-arr-smoke.mjs direct"
  add_task "arr-tv-cold-forwarded" "node scripts/tv-delivery-arr-smoke.mjs forwarded"
fi

echo "Running ${#TASK_NAMES[@]} integration task(s) (suite=${SUITE}, max_parallel=${MAX_PARALLEL})..."

declare -A PID_TO_INDEX=()
TASK_LOGS=()
TASK_STATUS=()
t_all=$SECONDS

reap_one() {
  local finished_pid=""
  local rc=0
  if wait -n -p finished_pid "${ACTIVE_PIDS[@]}"; then
    rc=0
  else
    rc=$?
  fi
  local idx="${PID_TO_INDEX[$finished_pid]}"
  TASK_STATUS[$idx]="$rc"
  local next_active=()
  for pid in "${ACTIVE_PIDS[@]}"; do
    if [[ "$pid" != "$finished_pid" ]]; then next_active+=("$pid"); fi
  done
  ACTIVE_PIDS=("${next_active[@]}")
  local name="${TASK_NAMES[$idx]}"
  local state="PASSED"
  [[ "$rc" == 0 ]] || state="FAILED (exit $rc)"
  echo ""
  echo "=== [${state}] ${name} ==="
  cat "${TASK_LOGS[$idx]}"
}

for i in "${!TASK_NAMES[@]}"; do
  while [[ "${#ACTIVE_PIDS[@]}" -ge "$MAX_PARALLEL" ]]; do
    reap_one
  done
  name="${TASK_NAMES[$i]}"
  cmd="${TASK_CMDS[$i]}"
  log="${LOG_DIR}/${i}-${name}.log"
  TASK_LOGS[$i]="$log"
  (
    t0=$SECONDS
    set +e
    bash -c "$cmd"
    rc=$?
    echo "TIMING ${name}=$((SECONDS - t0))s"
    exit "$rc"
  ) >"$log" 2>&1 &
  pid=$!
  ACTIVE_PIDS+=("$pid")
  PID_TO_INDEX[$pid]="$i"
done

while [[ "${#ACTIVE_PIDS[@]}" -gt 0 ]]; do
  reap_one
done

overall=0
echo ""
echo "=== Integration Summary (suite=${SUITE}, wall=$((SECONDS - t_all))s) ==="
for i in "${!TASK_NAMES[@]}"; do
  rc="${TASK_STATUS[$i]:-1}"
  if [[ "$rc" == 0 ]]; then
    echo "  PASS  ${TASK_NAMES[$i]}"
  else
    echo "  FAIL  ${TASK_NAMES[$i]} (exit $rc)"
    overall=1
  fi
done
exit "$overall"
