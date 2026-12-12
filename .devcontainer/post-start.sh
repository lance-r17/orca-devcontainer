#!/usr/bin/env bash
# Sequential postStartCommand runner for the devcontainer.
# `start-proj-web-launcher.sh` runs before `proj web autostart` / `kb setup` / `quota setup`
# so all supervised `proj web` services reparent to PID 1 (`docker-init`) outside
# `orca-provider-exec` subreaper subtrees.
# `proj web autostart` exit codes:
#   0 = all registered services running or started
#   2 = port-conflict only (warn and continue; do not fail autostart itself)
#   * = hard registry, lock, verification, or launch error (continue remaining steps, exit non-zero)
# Final `proj web doctor` step:
#   Verifies launcher socket safety and active (non-`.stopped`) registered Managed services own
#   their listeners and return HTTP 200 on `/health` (plus allowed-host and `/mcp` write-fence probes),
#   turning any unresolved autostart port-conflict into a non-zero post-start exit after all setup steps run.
set -euo pipefail

DEVCONTAINER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$DEVCONTAINER_DIR/.." && pwd)"

exit_rc=0

run_step() {
	local label="$1" warn_rc="$2" rc=0
	shift 2
	"$@" || rc=$?
	if [ "$rc" -ne 0 ]; then
		if [ "$warn_rc" -gt 0 ] && [ "$rc" -eq "$warn_rc" ]; then
			echo "post-start warning: $label exited $rc (port conflict); continuing remaining startup steps" >&2
		else
			echo "post-start error: $label exited $rc; continuing remaining startup steps" >&2
			exit_rc=1
		fi
	fi
}

run_step "start-orca-server" 0 bash "$DEVCONTAINER_DIR/start-orca-server.sh"
run_step "start-agy-remote-control" 0 bash "$DEVCONTAINER_DIR/start-agy-remote-control.sh"
run_step "start-tailscaled" 0 bash "$DEVCONTAINER_DIR/start-tailscaled.sh"
run_step "start-tailscale-healthcheck" 0 bash "$DEVCONTAINER_DIR/start-tailscale-healthcheck.sh"
run_step "start-proj-web-launcher" 0 bash "$DEVCONTAINER_DIR/start-proj-web-launcher.sh"
run_step "proj web autostart" 2 bash "$REPO_ROOT/tools/proj/proj" web autostart
run_step "proj self install-skill" 0 bash "$REPO_ROOT/tools/proj/proj" self install-skill
run_step "kb setup" 0 bash "$REPO_ROOT/tools/kb/kb" setup
if [ -f "$REPO_ROOT/tools/quota/quota" ]; then
	run_step "quota setup" 0 bash "$REPO_ROOT/tools/quota/quota" setup
fi
run_step "proj web doctor" 0 bash "$REPO_ROOT/tools/proj/proj" web doctor

exit "$exit_rc"
