#!/usr/bin/env bash
# Start the tailnet health-check endpoint in the background when the dev
# container starts. Idempotent: does nothing if the port is already served.
#
# The endpoint lets you verify tailnet reachability from a remote device
# (e.g. iPhone on cellular) without any real service running:
#   http://orca-devcontainer.<tailnet>.ts.net:16768
set -euo pipefail

PORT=16768
LOG_FILE="$HOME/.tailscale-healthcheck.log"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if pgrep -f 'tailscale-healthcheck\.py' >/dev/null 2>&1; then
	echo "tailscale health check is already running; skipping start."
	exit 0
fi

nohup python3 "$SCRIPT_DIR/tailscale-healthcheck.py" >>"$LOG_FILE" 2>&1 &
echo "tailscale health check started (pid $!), port $PORT, logs: $LOG_FILE"
