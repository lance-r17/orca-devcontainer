#!/usr/bin/env bash
# Start the PID-1-rooted `proj web` launcher daemon (`tools/proj/web-launcher.py`)
# idempotently before `proj web autostart`, `kb setup`, and `quota setup` so all
# double-forked Managed service supervisors reparent to PID 1 (`docker-init`)
# instead of being captured by an `orca-provider-exec` subreaper.
set -euo pipefail

allow_non_pid1=0
while [ $# -gt 0 ]; do
	case "$1" in
		--allow-non-pid1)
			allow_non_pid1=1
			shift ;;
		-h|--help)
			echo "usage: start-proj-web-launcher.sh [--allow-non-pid1]"
			exit 0 ;;
		*)
			echo "unknown option for start-proj-web-launcher.sh: $1" >&2
			exit 2 ;;
	esac
done

DEVCONTAINER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$DEVCONTAINER_DIR/.." && pwd)"
PROJ_BIN="$REPO_ROOT/tools/proj/proj"

start_args=(web launcher start --json)
if [ "$allow_non_pid1" -eq 1 ]; then
	start_args=(web launcher start --allow-non-pid1 --json)
fi

start_out=""
start_rc=0
start_out=$(bash "$PROJ_BIN" "${start_args[@]}") || start_rc=$?
if [ "$start_rc" -ne 0 ]; then
	err_code=$(printf '%s' "$start_out" | python3 -c 'import json,sys
try:
    d=json.loads(sys.stdin.read())
    print(d.get("error_code") or "")
except Exception:
    pass
' 2>/dev/null || true)
	err_detail=$(printf '%s' "$start_out" | python3 -c 'import json,sys
try:
    d=json.loads(sys.stdin.read())
    print(d.get("detail") or "")
except Exception:
    pass
' 2>/dev/null || true)
	if [ "$err_code" = "not_pid1" ]; then
		echo "ERROR: proj web launcher cannot attach to PID 1 from inside a PR_SET_CHILD_SUBREAPER session (${err_detail:-non-PID-1}). Run start-proj-web-launcher.sh from container postStartCommand or a non-Orca shell." >&2
	else
		echo "ERROR: proj web launcher failed to start (${err_detail:-exit $start_rc})." >&2
	fi
	exit 1
fi

status_out=""
status_rc=0
status_out=$(bash "$PROJ_BIN" web launcher status --json) || status_rc=$?
if [ "$status_rc" -ne 0 ]; then
	echo "ERROR: proj web launcher status verification failed (exit $status_rc)." >&2
	exit 1
fi

verify_info=$(printf '%s' "$status_out" | python3 -c 'import json,sys
allow_non_pid1 = sys.argv[1] == "1"
d = json.loads(sys.stdin.read())
running = d.get("running")
socket_safe = d.get("socket_safe")
err_code = d.get("error_code")
pid = d.get("pid")
ppid = d.get("ppid")
detached = d.get("detached_to_pid1")
if running is not True or socket_safe is not True:
    sys.stderr.write(f"ERROR: proj web launcher verification failed (running={running}, socket_safe={socket_safe}, code={err_code})\n")
    sys.exit(1)
if not allow_non_pid1 and detached is not True:
    sys.stderr.write(f"ERROR: proj web launcher is not detached to PID 1 (ppid={ppid})\n")
    sys.exit(1)
print(f"pid={pid}, ppid={ppid}, detached_to_pid1={detached}")
' "$allow_non_pid1")

action=$(printf '%s' "$start_out" | python3 -c 'import json,sys
try:
    print(json.loads(sys.stdin.read()).get("action") or "started")
except Exception:
    print("started")
' 2>/dev/null || echo "started")

if [ "$action" = "already_running" ]; then
	echo "proj web launcher is already running ($verify_info)."
else
	echo "proj web launcher started ($verify_info, 0600 socket)."
fi
