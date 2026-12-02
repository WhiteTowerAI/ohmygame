#!/usr/bin/env bash
set -euo pipefail

# Bun's lifecycle scripts can fail while fetching GitHub release assets.
log=$(mktemp)
trap 'rm -f "$log"' EXIT
for attempt in 1 2 3 4; do
  if bun install --frozen-lockfile 2>&1 | tee "$log"; then
    exit 0
  else
    results=("${PIPESTATUS[@]}")
  fi
  if (( results[1] != 0 )); then exit "${results[1]}"; fi
  if (( attempt == 4 )) || grep -Fq 'lockfile had changes, but lockfile is frozen' "$log"; then
    exit "${results[0]}"
  fi
  sleep $((attempt * 5))
done
