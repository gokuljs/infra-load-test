#!/usr/bin/env bash
set -Eeuo pipefail

mode=${1:-single}
if [[ $mode != single && $mode != parallel ]]; then
  echo 'Usage: ./run.sh [single|parallel]' >&2
  exit 2
fi

runner_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
load_script=${LOAD_SCRIPT:-"$runner_dir/load-test.js"}
if [[ ! -f $load_script && -f "$runner_dir/../load-test.js" ]]; then
  load_script="$runner_dir/../load-test.js"
fi
node_bin=${NODE_BIN:-node-24}
target_url=${LOAD_URL:-http://1million-fargate-test-1279809029.us-east-1.elb.amazonaws.com/api/ping}
duration=${LOAD_DURATION:-100}
concurrency=${LOAD_CONCURRENCY:-4000}
ramp_up=${LOAD_RAMP_UP:-0}
alb_trace=${LOAD_ALB_TRACE:-0}
worker_count=1
if [[ $mode == parallel ]]; then worker_count=4; fi

if [[ ! -f $load_script || ! -f "$runner_dir/summarize.js" ]]; then
  echo 'Missing load-test.js or summarize.js beside run.sh.' >&2
  exit 2
fi
if ! command -v "$node_bin" >/dev/null 2>&1; then
  echo "Node.js executable not found: $node_bin" >&2
  exit 2
fi
for value in "$duration" "$concurrency"; do
  if [[ ! $value =~ ^[1-9][0-9]*$ ]]; then
    echo 'LOAD_DURATION and LOAD_CONCURRENCY must be positive integers.' >&2
    exit 2
  fi
done
if [[ ! $ramp_up =~ ^(0|[1-9][0-9]*)$ ]] || (( ramp_up >= duration )); then
  echo 'LOAD_RAMP_UP must be a nonnegative integer less than LOAD_DURATION.' >&2
  exit 2
fi
if [[ $alb_trace != 0 && $alb_trace != 1 ]]; then
  echo 'LOAD_ALB_TRACE must be 0 or 1.' >&2
  exit 2
fi
if (( concurrency < worker_count )); then
  echo 'LOAD_CONCURRENCY must be at least the number of workers.' >&2
  exit 2
fi

open_files=$(ulimit -Sn)
if [[ $open_files != unlimited ]] && (( open_files < concurrency + 1024 )); then
  echo "Open-file limit $open_files is too low for $concurrency requests; need at least $((concurrency + 1024))." >&2
  exit 2
fi

run_base=${LOAD_LOG_DIR:-"${HOME}/load-tests"}
run_dir="$run_base/$(date -u +%Y%m%dT%H%M%SZ)-$mode"
mkdir -p "$run_dir"
ln -sfn "$run_dir" "$run_base/latest"

snapshot() {
  echo "UTC: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "Node.js: $("$node_bin" --version)"
  echo "Open-file soft/hard limits: $(ulimit -Sn) / $(ulimit -Hn)"
  echo "CPU count: $(getconf _NPROCESSORS_ONLN)"
  echo "System load: $(uptime)"
  if command -v free >/dev/null 2>&1; then free -h; fi
  if command -v ip >/dev/null 2>&1 && command -v ethtool >/dev/null 2>&1; then
    interface=$(ip -o -4 route show default | awk 'NR == 1 { for (i = 1; i <= NF; i++) if ($i == "dev") { print $(i + 1); exit } }')
    if [[ -n $interface ]]; then
      echo "ENA allowance counters on $interface:"
      ethtool -S "$interface" | grep -E '(pps|conntrack|bw_in|bw_out|linklocal)_allowance_exceeded' || true
    fi
  fi
}

snapshot > "$run_dir/client-before.txt"
echo "Run directory: $run_dir"
echo "Mode: $mode | URL: $target_url | duration: ${duration}s | total concurrency: $concurrency"
echo 'Client before:'
cat "$run_dir/client-before.txt"

monitor_pid=
stop_monitor() {
  if [[ -n $monitor_pid ]]; then
    kill "$monitor_pid" 2>/dev/null || true
    wait "$monitor_pid" 2>/dev/null || true
    monitor_pid=
  fi
}
trap stop_monitor EXIT
if command -v vmstat >/dev/null 2>&1; then
  vmstat 1 > "$run_dir/vmstat.log" &
  monitor_pid=$!
fi

worker_exit=0
if [[ $mode == single ]]; then
  load_args=("$target_url" --duration "$duration" --concurrency "$concurrency")
  if (( ramp_up > 0 )); then load_args+=(--ramp-up "$ramp_up"); fi
  if (( alb_trace == 1 )); then load_args+=(--alb-trace); fi
  set +e
  "$node_bin" "$load_script" "${load_args[@]}" 2>&1 | tee "$run_dir/worker-1.log"
  worker_exit=${PIPESTATUS[0]}
  set -e
else
  pids=()
  for (( worker = 1; worker <= worker_count; worker++ )); do
    worker_concurrency=$((concurrency / worker_count + (worker <= concurrency % worker_count ? 1 : 0)))
    load_args=("$target_url" --duration "$duration" --concurrency "$worker_concurrency")
    if (( ramp_up > 0 )); then load_args+=(--ramp-up "$ramp_up"); fi
    if (( alb_trace == 1 )); then load_args+=(--alb-trace); fi
    "$node_bin" "$load_script" "${load_args[@]}" \
      > "$run_dir/worker-$worker.log" 2>&1 &
    pids+=("$!")
  done
  echo "Started $worker_count workers; each has its own log in $run_dir."
  for pid in "${pids[@]}"; do
    if ! wait "$pid"; then worker_exit=1; fi
  done
fi

stop_monitor
trap - EXIT
snapshot > "$run_dir/client-after.txt"
echo 'Client after:'
cat "$run_dir/client-after.txt"

set +e
"$node_bin" "$runner_dir/summarize.js" "$run_dir"/worker-*.log | tee "$run_dir/summary.txt"
summary_exit=${PIPESTATUS[0]}
set -e
echo "Saved logs: $run_dir"
if (( worker_exit != 0 || summary_exit != 0 )); then exit 1; fi
