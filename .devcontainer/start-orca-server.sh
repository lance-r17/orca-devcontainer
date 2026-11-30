#!/usr/bin/env bash
# Start the Orca server (orca-ide serve) in the background when the dev
# container starts. Idempotent: does nothing if a server is already running.
#
# Override these via environment variables (e.g. "remoteEnv" in
# devcontainer.json or your shell profile):
#   ORCA_PAIRING_ADDRESS  address embedded in pairing links — set this to the
#                         address clients should dial, e.g. your Tailscale
#                         100.x.y.z IP. Defaults to the container's LAN IP.
#   ORCA_SERVE_PORT       fixed port for the server. Defaults to 6768.
set -euo pipefail

LOG_DIR="$HOME/.orca-server"
LOG_FILE="$LOG_DIR/orca-serve.log"
mkdir -p "$LOG_DIR"

# The launcher process shows up as `node .../orcad/out/cli/index.js serve`,
# not as `orca-ide serve`, so match on the orcad entrypoint.
if pgrep -f 'orcad.* serve' >/dev/null 2>&1; then
	echo "orca-ide serve is already running; skipping start."
	exit 0
fi

# Pick the address embedded in pairing links, in order:
#   1. $ORCA_PAIRING_ADDRESS (set this to what clients should dial, e.g. the
#      Docker host's Tailscale 100.x.y.z IP or LAN IP — the container's own
#      IP is NOT reachable from other machines)
#   2. this machine's Tailscale IPv4 address, if tailscale is installed
#   3. the container's first IP (only works for clients on the Docker host
#      itself, via the forwarded port — and even then 127.0.0.1 is better)
if [ -n "${ORCA_PAIRING_ADDRESS:-}" ]; then
	addr="$ORCA_PAIRING_ADDRESS"
elif command -v tailscale >/dev/null 2>&1 && tailscale ip -4 >/dev/null 2>&1; then
	addr="$(tailscale ip -4 | head -n1)"
else
	addr="$(hostname -I | awk '{print $1}')"
	echo "WARNING: advertising container IP $addr, which other machines cannot reach." >&2
	echo "         Set ORCA_PAIRING_ADDRESS to the Docker host's LAN/Tailscale IP," >&2
	echo "         e.g. via remoteEnv in devcontainer.json." >&2
fi
port="${ORCA_SERVE_PORT:-6768}"

# orcad enforces a single-instance lock on its data root (~/.config/orca,
# shared via the volume). During a devcontainer rebuild swap, the OLD
# container's orcad can still be alive holding that lock when this script
# runs in the NEW container — orcad then exits shortly after start
# (lock "held" or holder "unverifiable" from this pid namespace), and the
# server never comes up. A few seconds later the old container dies, the
# stale lock is reclaimable, and a retry succeeds. So: verify survival and
# retry instead of fire-and-forget.
attempt=0
max_attempts=10
while [ "$attempt" -lt "$max_attempts" ]; do
	nohup orca-ide serve --port "$port" --pairing-address "$addr" \
		>>"$LOG_FILE" 2>&1 &
	pid=$!
	alive=0
	for _ in $(seq 1 5); do
		sleep 1
		if kill -0 "$pid" 2>/dev/null; then alive=1; break; fi
	done
	if [ "$alive" -eq 1 ]; then
		echo "orca-ide serve started (pid $pid), port $port, pairing address $addr"
		echo "logs: $LOG_FILE"
		exit 0
	fi
	attempt=$((attempt + 1))
	if [ "$attempt" -lt "$max_attempts" ]; then
		echo "orca-ide serve exited early (attempt $attempt/$max_attempts) — waiting for the data-root instance lock to free up..." >&2
		sleep 5
	fi
done

echo "WARNING: orca-ide serve did not stay up after $max_attempts attempts; see $LOG_FILE" >&2
exit 0
