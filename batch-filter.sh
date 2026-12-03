#!/usr/bin/env bash
# Splits a large phone number list into chunks and filters each chunk.
# Useful for running multiple WA sessions in parallel (one per account).
#
# Usage:
#   ./batch-filter.sh <input.txt> [chunk_size] [--delay ms]
#
# Example:
#   ./batch-filter.sh numbers.txt 500 --delay 2000
#
# Requires: Node.js 18+, npm install done in ws-filter/

set -euo pipefail

INPUT="${1:-numbers.txt}"
CHUNK="${2:-500}"
DELAY="${3:---delay}"
DELAY_VAL="${4:-1500}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WS_FILTER="$SCRIPT_DIR/ws-filter.js"

if [[ ! -f "$INPUT" ]]; then
    echo "Input file not found: $INPUT"
    exit 1
fi

TOTAL=$(wc -l < "$INPUT")
CHUNKS=$(( (TOTAL + CHUNK - 1) / CHUNK ))
echo "Total numbers: $TOTAL → $CHUNKS chunks of $CHUNK"

WORK_DIR="$(mktemp -d)"
split -l "$CHUNK" "$INPUT" "$WORK_DIR/chunk_"

PIDS=()
SESSION_IDX=1

for chunk_file in "$WORK_DIR"/chunk_*; do
    chunk_name=$(basename "$chunk_file")
    OUT_DIR="./results/$chunk_name"
    SESSION_ID="ws-session-$SESSION_IDX"

    echo "Starting chunk $SESSION_IDX: $chunk_file → $OUT_DIR (session: $SESSION_ID)"
    node "$WS_FILTER" "$chunk_file" --delay "$DELAY_VAL" --out "$OUT_DIR" --session "$SESSION_ID" &
    PIDS+=($!)
    SESSION_IDX=$((SESSION_IDX + 1))

    # Wait between spawns so QR codes don't overlap in terminal
    sleep 5
done

echo "All $CHUNKS workers started. Waiting..."
for pid in "${PIDS[@]}"; do
    wait "$pid" || echo "Worker PID $pid exited with error"
done

echo ""
echo "=== Merging results ==="
mkdir -p ./results/merged
> ./results/merged/active.txt
> ./results/merged/inactive.txt
> ./results/merged/unknown.txt

for chunk_dir in ./results/chunk_*/; do
    [[ -f "$chunk_dir/active.txt"   ]] && cat "$chunk_dir/active.txt"   >> ./results/merged/active.txt
    [[ -f "$chunk_dir/inactive.txt" ]] && cat "$chunk_dir/inactive.txt" >> ./results/merged/inactive.txt
    [[ -f "$chunk_dir/unknown.txt"  ]] && cat "$chunk_dir/unknown.txt"  >> ./results/merged/unknown.txt
done

echo "Active:   $(wc -l < ./results/merged/active.txt)"
echo "Inactive: $(wc -l < ./results/merged/inactive.txt)"
echo "Unknown:  $(wc -l < ./results/merged/unknown.txt)"
echo "Merged results in ./results/merged/"

rm -rf "$WORK_DIR"
