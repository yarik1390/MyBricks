#!/usr/bin/env bash
# Print the API base the app should call: https://api.bricksvault.app once that
# Custom Domain serves this Worker (healthy /api/config), else the workers.dev
# URL given as $1. Never fails: a missing or broken custom domain just keeps
# the workers.dev address.
set -uo pipefail
fallback="${1:?workers.dev URL required}"
custom="https://api.bricksvault.app"
for attempt in 1 2 3; do
  if curl -sf --connect-timeout 5 --max-time 15 "${custom}/api/config" | jq -e '.status.d1 == true' >/dev/null 2>&1; then
    echo "$custom"; exit 0
  fi
  sleep 3
done
echo "$fallback"
