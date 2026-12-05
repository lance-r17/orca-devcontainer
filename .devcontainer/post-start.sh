#!/usr/bin/env bash
# Sequential postStartCommand runner for the devcontainer.
# Isolates non-fatal autostart port conflicts so skill refresh and `kb setup`
# still run sequentially without racing each other.
set -euo pipefail

DEVCONTAINER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$DEVCONTAINER_DIR/.." && pwd)"

exit_rc=0

run_step() {
	local label="$1" fatal_on_err="$2" rc=0
	shift 2
	"$@" || rc=$?
	if [ "$rc" -ne 0 ]; then
		if [ "$fatal_on_err" -eq 0 ]; then
			echo "post-start warning: $label exited $rc; continuing remaining startup steps" >&2
		else
			echo "post-start error: $label exited $rc; continuing remaining startup steps" >&2
			exit_rc=1
		fi
	fi
}

run_step "start-orca-server" 1 bash "$DEVCONTAINER_DIR/start-orca-server.sh"
run_step "start-agy-remote-control" 1 bash "$DEVCONTAINER_DIR/start-agy-remote-control.sh"
run_step "start-tailscaled" 1 bash "$DEVCONTAINER_DIR/start-tailscaled.sh"
run_step "start-tailscale-healthcheck" 1 bash "$DEVCONTAINER_DIR/start-tailscale-healthcheck.sh"
run_step "proj web autostart" 0 bash "$REPO_ROOT/tools/proj/proj" web autostart
run_step "proj self install-skill" 1 bash "$REPO_ROOT/tools/proj/proj" self install-skill
run_step "kb setup" 1 bash "$REPO_ROOT/tools/kb/kb" setup

exit "$exit_rc"
