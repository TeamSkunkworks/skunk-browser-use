#!/usr/bin/env bash
set -euo pipefail

# Ensure working directory is repo root regardless of invocation path
cd "$(dirname "$0")"

get_ms() {
  node -e "console.log(Date.now())"
}

start_ms=$(get_ms)

# Run deterministic unit and integration tests
node test/run-tests.js > /dev/null

# Run E2E simulation harness and capture output
e2e_output=$(node test/test-agent-e2e.js)

# Dynamically count passed scenarios from execution output
scenarios_passed=$(grep -c '✓ Scenario [0-9]' <<< "$e2e_output" || echo "0")

# Count validated JavaScript files
js_files_count=$(find bridge extension test -name "*.js" | wc -l | tr -d ' ')

end_ms=$(get_ms)
elapsed_ms=$(( end_ms - start_ms ))

# Primary deterministic metric: all required simulation scenarios passed
echo "METRIC scenarios_passed=${scenarios_passed}"

# Secondary metrics
echo "METRIC js_files_count=${js_files_count}"
echo "METRIC test_latency_ms=${elapsed_ms}"

exit 0
