#!/usr/bin/env bash
# Start tailscaled (userspace networking) in the background when the dev
# container starts. Idempotent: does nothing if tailscaled is already running.
#
# Why userspace networking: the container has /dev/net/tun but no CAP_NET_ADMIN,
# so kernel-mode Tailscale cannot create its interface. Userspace mode needs no
# privileges and still proxies tailnet traffic to container localhost services.
#
# State lives in the home volume (~/.local/share/tailscale), so the one-time
# `tailscale login` survives container rebuilds. The socket uses the default
# path (created here with sudo) so plain `tailscale status` works.
#
# First run: this script prints an authentication URL — open it in a browser
# and approve the machine once. See docs/remote-access.md.
set -euo pipefail

LOG_FILE="$HOME/.tailscaled.log"
STATE_DIR="$HOME/.local/share/tailscale"
RUN_DIR="/run/tailscale"

if pgrep -x tailscaled >/dev/null 2>&1; then
	echo "tailscaled is already running; skipping start."
	exit 0
fi

mkdir -p "$STATE_DIR"
sudo mkdir -p "$RUN_DIR"
sudo chown "$(id -u):$(id -g)" "$RUN_DIR"

nohup tailscaled --tun=userspace-networking --statedir="$STATE_DIR" >>"$LOG_FILE" 2>&1 &
echo "tailscaled started (pid $!), logs: $LOG_FILE"

# Bring the node up. Once logged in this is a no-op; on first run it prints
# the authentication URL. --timeout keeps postStartCommand from blocking
# forever while waiting for an interactive login that hasn't happened yet.
for _ in $(seq 1 10); do
	[ -S "$RUN_DIR/tailscaled.sock" ] && break
	sleep 1
done
out=$(tailscale up --hostname=orca-devcontainer --timeout=10s 2>&1) || true
if [ -n "$out" ]; then
	echo "$out"
	case "$out" in
	*login.tailscale.com*)
		echo ""
		echo "==> One-time step: open the URL above to sign this machine into your tailnet."
		echo "==> It persists in the home volume; you will not be asked again after rebuilds."
		;;
	esac
fi
