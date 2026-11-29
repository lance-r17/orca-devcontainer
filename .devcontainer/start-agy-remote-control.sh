#!/usr/bin/env bash
# Start the Antigravity remote-control daemon in the background when the dev
# container starts. Idempotent: does nothing if the daemon is already running.
#
# Why not `agy remote-control start`? That registers a systemd user service,
# and this container has no systemd (PID 1 is docker-init). The unit file it
# writes (~/.config/systemd/user/antigravity-cli-daemon.service) shows the
# real daemon command is `agy remote-control serve`, so we run that directly.
#
# Auth: file-based OAuth token at ~/.gemini/antigravity-cli/ (no keyring
# needed, persists in the home volume). Note `agy remote-control status` is
# systemd-bound and cannot see this process — judge by the log instead.
set -euo pipefail

LOG_FILE="$HOME/.agy-remote-control.log"

if pgrep -f '[a]gy remote-control serve' >/dev/null 2>&1; then
	echo "agy remote-control is already running; skipping start."
	exit 0
fi

nohup agy remote-control serve >>"$LOG_FILE" 2>&1 &
echo "agy remote-control serve started (pid $!), logs: $LOG_FILE"
