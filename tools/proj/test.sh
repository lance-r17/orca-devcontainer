#!/usr/bin/env bash
# Hermetic offline test suite for tools/proj (manifest export/apply, bot-sync, skill doctor).
set -euo pipefail

PROJ_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
PROJ_BIN="$PROJ_DIR/proj"
REAL_PYTHON3="$(command -v python3)"
unset PROJ_BOT_SYNC_BOTS PROJ_BOT_SYNC_EXCLUDE

export PROJ_TEST_RUN_ID="proj-test-$$-$("$REAL_PYTHON3" -c 'import secrets; print(secrets.token_hex(12))')"
TEST_TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/proj-test-XXXXXX")
TEST_SANDBOX_LIST="$TEST_TMP_ROOT/.sandboxes.list"
: > "$TEST_SANDBOX_LIST"

_teardown_test_run_processes() {
	local run_id="$1"
	"$REAL_PYTHON3" -c '
import os, select, signal, sys, time

run_id = sys.argv[1]
if not run_id:
    sys.exit(0)

my_uid = os.getuid()
ancestors = {1, os.getpid()}
cur = os.getpid()
for _ in range(64):
    try:
        raw = open(f"/proc/{cur}/stat", "r", encoding="utf-8", errors="ignore").read().strip()
        ppid = int(raw[raw.rfind(")") + 2:].split()[1])
        if ppid <= 1 or ppid in ancestors:
            break
        ancestors.add(ppid)
        cur = ppid
    except (OSError, ValueError, IndexError):
        break

def fdinfo_pid(pfd):
    try:
        with open(f"/proc/self/fdinfo/{pfd}", "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if line.startswith("Pid:"):
                    val = line.split(":", 1)[1].strip()
                    return int(val) if val.isdigit() else None
    except (OSError, ValueError):
        return None
    return None

def has_run_id(pid):
    try:
        if os.stat(f"/proc/{pid}").st_uid != my_uid:
            return False
        data = open(f"/proc/{pid}/environ", "rb").read()
    except OSError:
        return False
    target = b"PROJ_TEST_RUN_ID=" + run_id.encode("utf-8")
    return target in data.split(b"\0")

handles = {}
try:
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        p = int(entry)
        if p in ancestors:
            continue
        try:
            if os.stat(f"/proc/{p}").st_uid != my_uid:
                continue
            pfd = os.pidfd_open(p, 0)
        except OSError:
            continue
        if fdinfo_pid(pfd) == p and has_run_id(p) and fdinfo_pid(pfd) == p:
            handles[p] = pfd
        else:
            os.close(pfd)

    for pid, pfd in list(handles.items()):
        try:
            signal.pidfd_send_signal(pfd, signal.SIGTERM)
        except ProcessLookupError:
            os.close(handles.pop(pid))

    deadline = time.monotonic() + 3.0
    while handles:
        rem = deadline - time.monotonic()
        if rem <= 0:
            break
        poller = select.poll()
        fd_to_pid = {}
        for pid, pfd in list(handles.items()):
            fd_to_pid[pfd] = pid
            poller.register(pfd, select.POLLIN)
        for ev_fd, _ in poller.poll(min(100, max(1, int(rem * 1000)))):
            pid = fd_to_pid.get(ev_fd)
            if pid is not None and pid in handles:
                os.close(handles.pop(pid))
        for pid, pfd in list(handles.items()):
            try:
                signal.pidfd_send_signal(pfd, 0)
            except ProcessLookupError:
                os.close(handles.pop(pid))

    for pid, pfd in list(handles.items()):
        try:
            signal.pidfd_send_signal(pfd, signal.SIGKILL)
        except ProcessLookupError:
            os.close(handles.pop(pid))
finally:
    for pfd in list(handles.values()):
        try:
            os.close(pfd)
        except OSError:
            pass
' "$run_id"
}

cleanup() {
	local sb
	_teardown_test_run_processes "$PROJ_TEST_RUN_ID" || true
	if [ -f "$TEST_SANDBOX_LIST" ]; then
		while IFS= read -r sb || [ -n "${sb:-}" ]; do
			[ -n "$sb" ] && rm -rf -- "$sb"
		done < "$TEST_SANDBOX_LIST"
	fi
	rm -rf -- "$TEST_TMP_ROOT"
}
trap cleanup EXIT

# Strict offline Git enforcement for all fixture commands and proj invocations.
TEST_GITCONFIG="$TEST_TMP_ROOT/gitconfig"
printf '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[protocol]\n\tallow = never\n[protocol "file"]\n\tallow = always\n' > "$TEST_GITCONFIG"
export GIT_ALLOW_PROTOCOL=file
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL="$TEST_GITCONFIG"

fail() {
	printf 'FAIL: %s\n' "$1" >&2
	exit 1
}

assert_eq() {
	local actual="$1" expected="$2" msg="$3"
	if [ "$actual" != "$expected" ]; then
		printf 'FAIL: %s\n  expected: %s\n  actual:   %s\n' "$msg" "$expected" "$actual" >&2
		exit 1
	fi
}

assert_contains() {
	local haystack="$1" needle="$2" msg="$3"
	case "$haystack" in
		*"$needle"*) ;;
		*)
			printf 'FAIL: %s\n  missing substring: %s\n  in:\n%s\n' "$msg" "$needle" "$haystack" >&2
			exit 1 ;;
	esac
}

assert_not_contains() {
	local haystack="$1" needle="$2" msg="$3"
	case "$haystack" in
		*"$needle"*)
			printf 'FAIL: %s\n  unexpected substring: %s\n' "$msg" "$needle" >&2
			exit 1 ;;
	esac
}

assert_file_not_contains() {
	local file="$1" needle="$2" msg="$3"
	if grep -q -F "$needle" "$file" 2>/dev/null; then
		printf 'FAIL: %s\n  unexpected "%s" in %s\n' "$msg" "$needle" "$file" >&2
		exit 1
	fi
}

make_sandbox() {
	local sb
	sb=$(mktemp -d "$TEST_TMP_ROOT/sb-XXXXXX")
	mkdir -p "$sb/home" "$sb/bare"
	printf '%s\n' "$sb" >> "$TEST_SANDBOX_LIST"
	printf '%s\n' "$sb"
}

alloc_free_port() {
	python3 -c '
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
'
}

_wait_pid_gone() {
	local target_pid="$1"
	"$REAL_PYTHON3" -c '
import sys, time
pid = int(sys.argv[1])
deadline = time.monotonic() + 1.0
while time.monotonic() < deadline:
    try:
        raw = open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore").read().strip()
        rp = raw.rfind(")")
        if rp != -1:
            fields = raw[rp + 2:].split()
            if fields and fields[0] in ("Z", "X", "x"):
                sys.exit(0)
    except OSError:
        sys.exit(0)
    time.sleep(0.02)
sys.exit(1)
' "$target_pid"
}

run_proj() {
	local sb="$1"
	shift
	env \
		-u DEEPSEEK_API_KEY \
		-u OPENROUTER_API_KEY \
		-u GH_HOST \
		-u QUOTA_HTTP_TOKEN \
		-u QUOTA_ALLOWED_HOSTS \
		HOME="$sb/home" \
		CODEX_HOME="$sb/home/.codex" \
		CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" \
		GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" \
		PROJ_ROOT="$sb/projects" \
		PROJ_STATE="$sb/state" \
		PROJ_CACHE="$sb/cache" \
		PROJ_SOURCES_FILE="$sb/state/sources.tsv" \
		PROJ_MANIFEST="$sb/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb/state/web.tsv" \
		PROJ_WEB_LOGS="$sb/state/web-logs" \
		PROJ_WEB_RUN="$sb/state/web-run" \
		PROJ_WEB_LOCK="$sb/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" \
		ORCA_BOTS_DIR="$sb/orca-bots" \
		KB_ROOT="$sb/kb" \
		GIT_ALLOW_PROTOCOL=file \
		GIT_TERMINAL_PROMPT=0 \
		GIT_CONFIG_NOSYSTEM=1 \
		GIT_CONFIG_GLOBAL="${TEST_GITCONFIG_OVERRIDE:-$TEST_GITCONFIG}" \
		"$PROJ_BIN" "$@"
}

run_proj_timeout() {
	local secs="$1" sb="$2"
	shift 2
	timeout "$secs" env \
		-u DEEPSEEK_API_KEY \
		-u OPENROUTER_API_KEY \
		-u GH_HOST \
		HOME="$sb/home" \
		CODEX_HOME="$sb/home/.codex" \
		CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" \
		GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" \
		PROJ_ROOT="$sb/projects" \
		PROJ_STATE="$sb/state" \
		PROJ_CACHE="$sb/cache" \
		PROJ_SOURCES_FILE="$sb/state/sources.tsv" \
		PROJ_MANIFEST="$sb/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb/state/web.tsv" \
		PROJ_WEB_LOGS="$sb/state/web-logs" \
		PROJ_WEB_RUN="$sb/state/web-run" \
		PROJ_WEB_LOCK="$sb/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" \
		ORCA_BOTS_DIR="$sb/orca-bots" \
		KB_ROOT="$sb/kb" \
		GIT_ALLOW_PROTOCOL=file \
		GIT_TERMINAL_PROMPT=0 \
		GIT_CONFIG_NOSYSTEM=1 \
		GIT_CONFIG_GLOBAL="${TEST_GITCONFIG_OVERRIDE:-$TEST_GITCONFIG}" \
		"$PROJ_BIN" "$@"
}

make_bare_repo() {
	local sb="$1" name="$2" rel_file="${3:-README.md}" content="${4:-hello}"
	local bare="$sb/bare/$name.git" work="$sb/seed-$name"
	rm -rf "$bare" "$work"
	git init --bare -b main "$bare" >/dev/null 2>&1
	git init -b main "$work" >/dev/null 2>&1
	mkdir -p "$(dirname "$work/$rel_file")"
	printf '%s\n' "$content" > "$work/$rel_file"
	git -C "$work" add -A
	git -C "$work" commit -m "init $name" >/dev/null 2>&1
	git -C "$work" remote add origin "$bare"
	git -C "$work" push -u origin main >/dev/null 2>&1
	rm -rf "$work"
	printf '%s\n' "$bare"
}

add_skill_commit() {
	local sb="$1" bare="$2" skill_path="$3" content="$4" msg="$5"
	local work
	work=$(mktemp -d "$sb/work-XXXXXX")
	git clone "$bare" "$work" >/dev/null 2>&1
	mkdir -p "$(dirname "$work/$skill_path")"
	printf '%s\n' "$content" > "$work/$skill_path"
	git -C "$work" add -A
	git -C "$work" commit -m "$msg" >/dev/null 2>&1
	git -C "$work" push origin main >/dev/null 2>&1
	rm -rf "$work"
}

run_test() {
	local name="$1"
	shift
	"$@"
	printf 'ok - %s\n' "$name"
}

# ----------------------------------------------------------------------------
test_manifest_export() {
	local sb bare_app bare_root bare_matt bare_skills m1 m2 out1 out2
	sb=$(make_sandbox)
	bare_app=$(make_bare_repo "$sb" "app-alpha" "README.md" "alpha")
	bare_root=$(make_bare_repo "$sb" "root-tool" "README.md" "root")
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/matt-skill/SKILL.md" "---
name: matt-skill
description: Offline starter skill
---
v1")
	bare_skills=$(make_bare_repo "$sb" "demo-skills" "skills/alpha-skill/SKILL.md" "---
name: alpha-skill
description: Alpha demo skill
---
v1")
	add_skill_commit "$sb" "$bare_skills" "skills/beta-skill/SKILL.md" "---
name: beta-skill
description: Beta demo skill
---
v1" "add beta-skill"

	mkdir -p "$sb/projects/work" "$sb/projects/experiments/no-remote"
	git clone "$bare_app" "$sb/projects/work/app-alpha" >/dev/null 2>&1
	# Use clean http(s) userinfo to test warning + stripping without hitting network.
	git -C "$sb/projects/work/app-alpha" remote set-url origin "https://user:secretpass@github.com/example/app-alpha.git"
	git clone "$bare_root" "$sb/projects/root-tool" >/dev/null 2>&1
	git -C "$sb/projects/root-tool" remote set-url origin "https://deploy:secretroot@github.com/example/root-tool.git"
	git init -b main "$sb/projects/experiments/no-remote" >/dev/null 2>&1
	printf 'TOP_SECRET=should_never_export\n' > "$sb/projects/work/app-alpha/.env"

	mkdir -p "$sb/state"
	printf 'mattpocock\t%s\n' "$bare_matt" > "$sb/state/sources.tsv"
	printf 'demo-skills\t%s\n' "$bare_skills" >> "$sb/state/sources.tsv"
	run_proj "$sb" skill sync demo-skills >/dev/null
	run_proj "$sb" skill install demo-skills alpha-skill --scope user >/dev/null
	run_proj "$sb" skill install demo-skills beta-skill --scope project --project work/app-alpha >/dev/null
	run_proj "$sb" skill install demo-skills alpha-skill --scope project --project root-tool >/dev/null

	printf 'docs-site\t8080\tPORT=8080 python3 -m http.server 8080\n' > "$sb/state/web.tsv"

	m1="$sb/manifest-1"
	m2="$sb/manifest-2"
	out1=$(run_proj "$sb" manifest export "$m1" --json)
	printf '%s' "$out1" | jq -e '.include_web == false and .web_executable_config == false and .counts.projects == 2 and .counts.skills_sources == 2 and .counts.skills_installed == 3' >/dev/null
	[ ! -e "$m1/web.tsv" ] || fail "web.tsv should not be created without --include-web"

	local warnings
	warnings=$(printf '%s' "$out1" | jq -r '.warnings | join("\n")')
	assert_contains "$warnings" "experiments/no-remote" "export warns on repo without origin"
	assert_contains "$warnings" "stripped http(s) userinfo" "export warns when stripping http(s) userinfo"

	# Verify credential scrubbing and no .env leakage
	assert_file_not_contains "$m1/projects.tsv" "secretpass" "projects.tsv strips pass"
	assert_file_not_contains "$m1/projects.tsv" "secretroot" "projects.tsv strips pass"
	assert_file_not_contains "$m1/projects.tsv" "should_never_export" "projects.tsv does not leak .env"
	assert_contains "$(cat "$m1/projects.tsv")" $'root\thttps://github.com/example/root-tool.git' "root project scrubbed"
	assert_contains "$(cat "$m1/projects.tsv")" $'work\thttps://github.com/example/app-alpha.git' "work project scrubbed"

	# Verify portable paths in skills-installed.tsv
	assert_contains "$(cat "$m1/skills-installed.tsv")" $'alpha-skill\tdemo-skills\tuser\t~/.agents/skills/alpha-skill\t' "user scope portable ~/"
	assert_contains "$(cat "$m1/skills-installed.tsv")" $'beta-skill\tdemo-skills\tproject\twork/app-alpha/.agents/skills/beta-skill\t' "project scope relative to PROJ_ROOT"
	assert_contains "$(cat "$m1/skills-installed.tsv")" $'alpha-skill\tdemo-skills\tproject\troot-tool/.agents/skills/alpha-skill\t' "root project scope relative to PROJ_ROOT"

	# Verify parity with live proj project list, proj skill sources, and proj skill installed
	local live_proj_count live_src_count live_inst_count
	live_proj_count=$(run_proj "$sb" project list --json | jq '[.[] | select(.remote != "-")] | length')
	live_src_count=$(run_proj "$sb" skill sources --json | jq 'length')
	live_inst_count=$(run_proj "$sb" skill installed --json | jq 'length')
	assert_eq "$(wc -l < "$m1/projects.tsv" | tr -d ' ')" "$live_proj_count" "projects count matches live"
	assert_eq "$(wc -l < "$m1/skills-sources.tsv" | tr -d ' ')" "$live_src_count" "sources count matches live"
	assert_eq "$(wc -l < "$m1/skills-installed.tsv" | tr -d ' ')" "$live_inst_count" "installed count matches live"

	# Verify determinism + --include-web executable warning header
	out2=$(run_proj "$sb" manifest export "$m2" --include-web --json)
	printf '%s' "$out2" | jq -e '.include_web == true and .web_executable_config == true and .counts.web == 1' >/dev/null
	cmp -s "$m1/projects.tsv" "$m2/projects.tsv" || fail "projects.tsv is not deterministic"
	cmp -s "$m1/skills-sources.tsv" "$m2/skills-sources.tsv" || fail "skills-sources.tsv is not deterministic"
	cmp -s "$m1/skills-installed.tsv" "$m2/skills-installed.tsv" || fail "skills-installed.tsv is not deterministic"
	assert_contains "$(cat "$m2/web.tsv")" "WARNING: executable autostart configuration" "web.tsv marks executable config"
	assert_contains "$(cat "$m2/web.tsv")" "PORT=8080 python3 -m http.server 8080" "web.tsv preserves safe command"
}

# ----------------------------------------------------------------------------
test_manifest_apply_roundtrip_and_dryrun() {
	local sb_src sb_dst bare_work bare_root bare_matt bare_custom mdir dry_out apply_out noop_out
	sb_src=$(make_sandbox)
	sb_dst=$(make_sandbox)

	bare_work=$(make_bare_repo "$sb_src" "app-one" "README.md" "app one")
	bare_root=$(make_bare_repo "$sb_src" "root-one" "README.md" "root one")
	bare_matt=$(make_bare_repo "$sb_src" "mattpocock" "skills/starter-skill/SKILL.md" "---
name: starter-skill
description: Starter skill
---
starter v1")
	bare_custom=$(make_bare_repo "$sb_src" "custom-src" "skills/proj-skill/SKILL.md" "---
name: proj-skill
description: Project scoped skill
---
proj v1")
	add_skill_commit "$sb_src" "$bare_custom" "skills/root-skill/SKILL.md" "---
name: root-skill
description: Root repo scoped skill
---
root v1" "add root-skill"

	mkdir -p "$sb_src/projects/work" "$sb_src/state"
	git clone "$bare_work" "$sb_src/projects/work/app-one" >/dev/null 2>&1
	git clone "$bare_root" "$sb_src/projects/root-one" >/dev/null 2>&1
	printf 'mattpocock\t%s\n' "$bare_matt" > "$sb_src/state/sources.tsv"
	printf 'custom-src\t%s\n' "$bare_custom" >> "$sb_src/state/sources.tsv"
	run_proj "$sb_src" skill sync mattpocock >/dev/null
	run_proj "$sb_src" skill sync custom-src >/dev/null
	run_proj "$sb_src" skill install mattpocock starter-skill --scope user >/dev/null
	run_proj "$sb_src" skill install custom-src proj-skill --scope project --project work/app-one >/dev/null
	run_proj "$sb_src" skill install custom-src root-skill --scope project --project root-one >/dev/null
	printf 'preview\t9090\tpython3 -m http.server 9090\n' > "$sb_src/state/web.tsv"

	mdir="$sb_src/exported"
	run_proj "$sb_src" manifest export "$mdir" --include-web --json >/dev/null

	# Fresh sandbox dry-run with --include-web previews cleanly without --trust-web-commands and mutates nothing
	dry_out=$(run_proj "$sb_dst" manifest apply "$mdir" --dry-run --include-web --json)
	printf '%s' "$dry_out" | jq -e '.dry_run == true and .include_web == true and .trust_web_commands == false and .noop == false and .applied_changes == 0 and .planned_changes == 8 and (.errors | length == 0)' >/dev/null
	[ ! -e "$sb_dst/state" ] || fail "dry-run must not create PROJ_STATE"
	[ ! -e "$sb_dst/projects" ] || fail "dry-run must not create PROJ_ROOT"
	[ ! -e "$sb_dst/cache" ] || fail "dry-run must not create PROJ_CACHE"
	[ ! -e "$sb_dst/home/.agents" ] || fail "dry-run must not create ~/.agents"

	# Real apply with --include-web MUST fail closed without --trust-web-commands
	if run_proj "$sb_dst" manifest apply "$mdir" --include-web --json >/dev/null 2>&1; then
		fail "manifest apply --include-web without --trust-web-commands must fail closed"
	fi
	[ ! -e "$sb_dst/state" ] || fail "failed --include-web apply must not create PROJ_STATE"

	# Real apply with --trust-web-commands restores everything cleanly
	apply_out=$(run_proj "$sb_dst" manifest apply "$mdir" --include-web --trust-web-commands --json)
	printf '%s' "$apply_out" | jq -e '.dry_run == false and .trust_web_commands == true and .noop == false and .applied_changes == 8 and (.errors | length == 0)' >/dev/null

	[ -d "$sb_dst/projects/work/app-one/.git" ] || fail "missing cloned work repo"
	[ -d "$sb_dst/projects/root-one/.git" ] || fail "missing cloned root repo"
	[ -f "$sb_dst/home/.agents/skills/starter-skill/SKILL.md" ] || fail "missing user skill"
	[ -f "$sb_dst/projects/work/app-one/.agents/skills/proj-skill/SKILL.md" ] || fail "missing project skill"
	[ -f "$sb_dst/projects/root-one/.agents/skills/root-skill/SKILL.md" ] || fail "missing root-project skill"
	assert_contains "$(cat "$sb_dst/state/web.tsv")" $'preview\t9090\tpython3 -m http.server 9090' "web registry restored"

	# Verify subsequent dry-run is a clean no-op
	noop_out=$(run_proj "$sb_dst" manifest apply "$mdir" --dry-run --include-web --json)
	printf '%s' "$noop_out" | jq -e '.noop == true and .planned_changes == 0 and .applied_changes == 0 and (.errors | length == 0)' >/dev/null

	# Verify real apply is idempotent
	noop_out=$(run_proj "$sb_dst" manifest apply "$mdir" --include-web --trust-web-commands --json)
	printf '%s' "$noop_out" | jq -e '.noop == true and .planned_changes == 0 and .applied_changes == 0 and (.errors | length == 0)' >/dev/null
}

# ----------------------------------------------------------------------------
test_manifest_apply_preservation_and_force() {
	local sb bare_repo bare_matt bare_src bare_alt mdir out
	sb=$(make_sandbox)
	bare_repo=$(make_bare_repo "$sb" "app-dirty" "README.md" "clean")
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/matt-skill/SKILL.md" "---
name: matt-skill
description: Offline mattpocock
---
v1")
	bare_src=$(make_bare_repo "$sb" "src-main" "skills/my-skill/SKILL.md" "---
name: my-skill
description: Main skill
---
version-1")
	bare_alt=$(make_bare_repo "$sb" "src-alt" "skills/my-skill/SKILL.md" "---
name: my-skill
description: Alt skill
---
alt-version")

	mkdir -p "$sb/projects/work" "$sb/state"
	git clone "$bare_repo" "$sb/projects/work/app-dirty" >/dev/null 2>&1
	printf 'mattpocock\t%s\n' "$bare_matt" > "$sb/state/sources.tsv"
	printf 'src-main\t%s\n' "$bare_src" >> "$sb/state/sources.tsv"
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync src-main >/dev/null
	run_proj "$sb" skill install src-main my-skill --scope user >/dev/null
	printf 'app\t3000\tnode old.js\n' > "$sb/state/web.tsv"

	mdir="$sb/manifest-v1"
	run_proj "$sb" manifest export "$mdir" --include-web --json >/dev/null

	# 1. Dirty worktree + untracked file + custom remote preserved even with --force
	printf 'dirty-edit\n' >> "$sb/projects/work/app-dirty/README.md"
	printf 'untracked\n' > "$sb/projects/work/app-dirty/LOCAL.txt"
	git -C "$sb/projects/work/app-dirty" remote add custom-upstream "$bare_repo"

	# 2. Local newer commit: source advances to v2, user installs v2 locally while manifest still has v1 sha
	add_skill_commit "$sb" "$bare_src" "skills/my-skill/SKILL.md" "---
name: my-skill
description: Main skill
---
version-2" "bump to v2"
	run_proj "$sb" skill sync src-main >/dev/null
	run_proj "$sb" skill install src-main my-skill --scope user >/dev/null
	out=$(run_proj "$sb" manifest apply "$mdir" --json)
	printf '%s' "$out" | jq -e '.skills[0].action == "noop" and .skills[0].detail == "local-newer"' >/dev/null
	assert_contains "$(cat "$sb/home/.agents/skills/my-skill/SKILL.md")" "version-2" "newer install preserved"

	# 3. Outdated skill is upgraded automatically when source is ahead of installed sha
	local v1_sha
	v1_sha=$(cut -f5 "$mdir/skills-installed.tsv")
	awk -F'\t' -v sha="$v1_sha" 'BEGIN{OFS="\t"} {$5=sha; print}' "$sb/state/installed.tsv" > "$sb/state/installed.tsv.tmp"
	mv "$sb/state/installed.tsv.tmp" "$sb/state/installed.tsv"
	printf 'stale\n' > "$sb/home/.agents/skills/my-skill/SKILL.md"
	out=$(run_proj "$sb" manifest apply "$mdir" --json)
	printf '%s' "$out" | jq -e '.skills[0].action == "upgrade"' >/dev/null
	assert_contains "$(cat "$sb/home/.agents/skills/my-skill/SKILL.md")" "version-2" "outdated skill upgraded"

	# 4. Local edit on up-to-date skill preserved without --force, overwritten with --force
	printf 'local-tweak\n' > "$sb/home/.agents/skills/my-skill/SKILL.md"
	# Differing source URL and web config in manifest
	printf 'mattpocock\t%s\nsrc-main\t%s\n' "$bare_matt" "$bare_alt" > "$mdir/skills-sources.tsv"
	printf 'app\t4000\tnode new.js\n' > "$mdir/web.tsv"

	out=$(run_proj "$sb" manifest apply "$mdir" --include-web --trust-web-commands --json)
	printf '%s' "$out" | jq -e '(.sources[] | select(.name=="src-main") | .action == "skip") and .skills[0].action == "noop" and .web[0].action == "skip"' >/dev/null
	assert_contains "$(cat "$sb/home/.agents/skills/my-skill/SKILL.md")" "local-tweak" "local edit preserved without --force"
	assert_contains "$(cat "$sb/state/web.tsv")" "node old.js" "web config preserved without --force"

	# Now apply with --force
	out=$(run_proj "$sb" manifest apply "$mdir" --include-web --trust-web-commands --force --json)
	printf '%s' "$out" | jq -e '(.sources[] | select(.name=="src-main") | .action == "update") and .skills[0].action == "reinstall" and .web[0].action == "update"' >/dev/null
	assert_contains "$(cat "$sb/home/.agents/skills/my-skill/SKILL.md")" "alt-version" "--force reinstalls skill from updated source"
	assert_contains "$(cat "$sb/state/web.tsv")" "node new.js" "--force updates web entry"
	assert_contains "$(cat "$sb/projects/work/app-dirty/README.md")" "dirty-edit" "dirty worktree preserved even with --force"
	[ -f "$sb/projects/work/app-dirty/LOCAL.txt" ] || fail "untracked file preserved even with --force"
	assert_eq "$(git -C "$sb/projects/work/app-dirty" remote get-url custom-upstream)" "$bare_repo" "custom remote preserved"
}

# ----------------------------------------------------------------------------
test_manifest_apply_source_refresh_tracking() {
	local sb bare_matt bare_src mdir out
	sb=$(make_sandbox)
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_src=$(make_bare_repo "$sb" "refresh-src" "skills/r/SKILL.md" "---
name: r
description: r
---
v1")
	mkdir -p "$sb/state"
	printf 'mattpocock\t%s\nrefresh-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/state/sources.tsv"
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync refresh-src >/dev/null
	run_proj "$sb" skill install refresh-src r --scope user >/dev/null

	mdir="$sb/snapshot"
	run_proj "$sb" manifest export "$mdir" --json >/dev/null

	# Advance remote source repo without changing the installed skill path
	add_skill_commit "$sb" "$bare_src" "README.md" "upstream advance" "bump README"

	out=$(run_proj "$sb" manifest apply "$mdir" --json)
	printf '%s' "$out" | jq -e '
		.noop == false and
		.applied_changes == 1 and
		(.sources[] | select(.name=="refresh-src") | .action == "updated") and
		(.sources[] | select(.name=="mattpocock") | .action == "noop")
	' >/dev/null

	# Immediate repeat apply must now report true noop
	out=$(run_proj "$sb" manifest apply "$mdir" --json)
	printf '%s' "$out" | jq -e '
		.noop == true and
		.applied_changes == 0 and
		(.sources[] | select(.name=="refresh-src") | .action == "noop")
	' >/dev/null
}

# ----------------------------------------------------------------------------
test_manifest_apply_unsafe_paths_and_urls_rejected() {
	local sb mdir outside bare_ok
	sb=$(make_sandbox)
	mdir="$sb/bad-manifest"
	outside="$sb/outside"
	mkdir -p "$mdir" "$outside"

	# 1. Traversal in skills-installed.tsv
	printf 'evil\tsrc\tproject\t../escape/.agents/skills/evil\tabcd\n' > "$mdir/skills-installed.tsv"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for .. in skills-installed.tsv"
	fi
	[ ! -e "$sb/state" ] || fail "unsafe manifest must fail before creating PROJ_STATE"

	# 2. Leading slash in skills-installed.tsv
	printf 'evil\tsrc\tuser\t/tmp/evil/.agents/skills/evil\tabcd\n' > "$mdir/skills-installed.tsv"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for leading / in skills-installed.tsv"
	fi
	rm -f "$mdir/skills-installed.tsv"

	# 3. Traversal category in projects.tsv
	printf '../bad\thttps://github.com/example/repo.git\n' > "$mdir/projects.tsv"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for .. category in projects.tsv"
	fi
	rm -f "$mdir/projects.tsv"

	# 4. Unsafe control character (\r) and NUL byte in skills-sources.tsv
	printf 'good\thttps://github.com/example/skills.git\r\n' > "$mdir/skills-sources.tsv"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for CR control char in skills-sources.tsv"
	fi
	printf 'good\thttps://github.com/example/\0skills.git\n' > "$mdir/skills-sources.tsv"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for NUL byte in skills-sources.tsv"
	fi
	rm -f "$mdir/skills-sources.tsv"

	# 5. Rejected URL shapes on apply: query string, fragment, unsupported scheme, SSH password, banned token
	local bad_url
	for bad_url in \
		"https://github.com/example/repo.git?token=secret" \
		"https://github.com/example/repo.git#frag" \
		"ftp://example.com/repo.git" \
		"ssh://git:secretpass@github.com/example/repo.git" \
		"https://x-access-token:tok@github.com/example/repo.git" \
		"https://github_pat_abc123@github.com/example/repo.git"; do
		printf 'work\t%s\n' "$bad_url" > "$mdir/projects.tsv"
		if run_proj "$sb" manifest apply "$mdir" --dry-run --json >/dev/null 2>&1; then
			fail "expected manifest apply to reject URL: $bad_url"
		fi
	done
	rm -f "$mdir/projects.tsv"

	# 6. Rejected URL and web command on export MUST leave zero partial snapshot files
	local sb_exp snap_partial
	sb_exp=$(make_sandbox)
	bare_ok=$(make_bare_repo "$sb_exp" "ok-repo" "README.md" "ok")
	mkdir -p "$sb_exp/projects/work" "$sb_exp/state"
	git clone "$bare_ok" "$sb_exp/projects/work/ok-repo" >/dev/null 2>&1
	git -C "$sb_exp/projects/work/ok-repo" remote set-url origin "https://github.com/example/ok-repo.git?token=leak"
	printf 'mattpocock\t%s\n' "$bare_ok" > "$sb_exp/state/sources.tsv"
	snap_partial="$sb_exp/no-partial-snap"
	if run_proj "$sb_exp" manifest export "$snap_partial" --json >/dev/null 2>&1; then
		fail "expected manifest export to reject ?token= URL"
	fi
	[ ! -e "$snap_partial/projects.tsv" ] || fail "failed export must not write partial snapshot"

	git -C "$sb_exp/projects/work/ok-repo" remote set-url origin "https://github.com/example/ok-repo.git"
	printf 'badsvc\t8080\tAPI_KEY=secret123 python3 -m http.server 8080\n' > "$sb_exp/state/web.tsv"
	if run_proj "$sb_exp" manifest export "$snap_partial" --include-web --json >/dev/null 2>&1; then
		fail "expected manifest export --include-web to fail closed on inline secret"
	fi
	[ ! -e "$snap_partial/projects.tsv" ] || fail "failed web export must not commit partial projects.tsv"
}

# ----------------------------------------------------------------------------
test_containment_symlink_escapes() {
	local sb bare_repo bare_matt bare_src mdir outside
	sb=$(make_sandbox)
	outside="$sb/outside"
	mkdir -p "$outside/cat" "$outside/skills-dest" "$outside/cache-src" "$outside/manifest"
	bare_repo=$(make_bare_repo "$sb" "app-sym" "README.md" "ok")
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_src=$(make_bare_repo "$sb" "sym-src" "skills/s1/SKILL.md" "---
name: s1
description: s1
---
v1")

	mdir="$sb/snap"
	mkdir -p "$mdir"
	printf 'mattpocock\t%s\nsym-src\t%s\n' "$bare_matt" "$bare_src" > "$mdir/skills-sources.tsv"
	printf 'work\t%s\n' "$bare_repo" > "$mdir/projects.tsv"
	printf 's1\tsym-src\tuser\t~/.agents/skills/s1\t\n' > "$mdir/skills-installed.tsv"

	# 1. Symlinked category directory rejected (dry-run and real)
	mkdir -p "$sb/projects"
	ln -s "$outside/cat" "$sb/projects/work"
	if run_proj "$sb" manifest apply "$mdir" --dry-run --json >/dev/null 2>&1; then
		fail "expected rejection for symlinked category dir"
	fi
	rm -f "$sb/projects/work"

	# 2. Symlinked .agents/skills and target skill dir rejected (apply and skill install)
	mkdir -p "$sb/home/.agents"
	ln -s "$outside/skills-dest" "$sb/home/.agents/skills"
	if run_proj "$sb" manifest apply "$mdir" --dry-run --json >/dev/null 2>&1; then
		fail "expected rejection for symlinked ~/.agents/skills"
	fi
	rm -f "$sb/home/.agents/skills"
	mkdir -p "$sb/home/.agents/skills"
	ln -s "$outside/skills-dest" "$sb/home/.agents/skills/s1"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for symlinked skill target dir"
	fi
	if run_proj "$sb" skill install sym-src s1 --scope user >/dev/null 2>&1; then
		fail "expected skill install rejection for symlinked skill target dir"
	fi
	rm -rf "$sb/home/.agents/skills/s1"

	# 3. Symlinked source cache dir rejected (apply and skill sync)
	mkdir -p "$sb/cache/sources" "$sb/state"
	printf 'sym-src\t%s\n' "$bare_src" > "$sb/state/sources.tsv"
	ln -s "$outside/cache-src" "$sb/cache/sources/sym-src"
	if run_proj "$sb" manifest apply "$mdir" --dry-run --json >/dev/null 2>&1; then
		fail "expected rejection for symlinked source cache dir"
	fi
	if run_proj "$sb" skill sync sym-src >/dev/null 2>&1; then
		fail "expected skill sync rejection for symlinked source cache dir"
	fi
	rm -f "$sb/cache/sources/sym-src"

	# 4. Symlinked manifest TSV escaping <dir> rejected on apply
	printf 'work\t%s\n' "$bare_repo" > "$outside/manifest/escape.tsv"
	mv "$mdir/projects.tsv" "$mdir/projects.tsv.bak"
	ln -s "$outside/manifest/escape.tsv" "$mdir/projects.tsv"
	if run_proj "$sb" manifest apply "$mdir" --dry-run --json >/dev/null 2>&1; then
		fail "expected rejection for symlinked projects.tsv escaping <dir>"
	fi
	rm -f "$mdir/projects.tsv"
	mv "$mdir/projects.tsv.bak" "$mdir/projects.tsv"

	# 5. Symlinked export target file rejected on manifest export
	local exp_dir="$sb/exp-sym"
	mkdir -p "$exp_dir"
	ln -s "$outside/manifest/out.tsv" "$exp_dir/projects.tsv"
	if run_proj "$sb" manifest export "$exp_dir" --json >/dev/null 2>&1; then
		fail "expected manifest export to refuse overwriting symlinked projects.tsv"
	fi
}

# ----------------------------------------------------------------------------
test_bot_sync_allowlist_and_modes() {
	local sb backup out
	sb=$(make_sandbox)
	backup="$sb/backup"
	mkdir -p "$backup"

	# Seed live bot WITHOUT positive ownership first (must fail closed without --adopt)
	mkdir -p "$sb/orca-bots/env-bot/skills/helper/.git" "$sb/orca-bots/env-bot/skills/.git" "$sb/orca-bots/env-bot/memory"
	printf '# Env Bot Soul\nOriginal charter\n' > "$sb/orca-bots/env-bot/SOUL.md"
	printf '# Helper Skill\n' > "$sb/orca-bots/env-bot/skills/helper/SKILL.md"
	printf 'BOT_SECRET=secret1\n' > "$sb/orca-bots/env-bot/skills/.env"
	printf 'PRIVATE_KEY\n' > "$sb/orca-bots/env-bot/skills/cert.key"
	printf 'git-config\n' > "$sb/orca-bots/env-bot/skills/.git/config"
	printf 'nested-git\n' > "$sb/orca-bots/env-bot/skills/helper/.git/config"
	printf '# Live AGENTS\n' > "$sb/orca-bots/env-bot/AGENTS.md"
	printf '# Live CLAUDE\n' > "$sb/orca-bots/env-bot/CLAUDE.md"
	printf '{"name":"env-bot"}\n' > "$sb/orca-bots/env-bot/bot.json"
	printf '# Live MEMORY\n' > "$sb/orca-bots/env-bot/MEMORY.md"
	printf 'daily\n' > "$sb/orca-bots/env-bot/memory/2026.md"
	mkdir -p "$sb/home/.config/orca"
	printf 'orca-internal\n' > "$sb/home/.config/orca/state.db"

	# Error when no bots declared
	if run_proj "$sb" bot-sync export "$backup" --json >/dev/null 2>&1; then
		fail "expected error when no bots declared"
	fi

	# Error on invalid bot id traversal
	if run_proj "$sb" bot-sync export "$backup" --bots "env-bot,../escape" --json >/dev/null 2>&1; then
		fail "expected error on traversal bot id"
	fi

	# Unmarked live bot refused fail-closed without --adopt
	out=$(run_proj "$sb" bot-sync export "$backup" --bots env-bot --json)
	printf '%s' "$out" | jq -e '.refused == ["env-bot"] and .synced == [] and .bots[0].reason == "unverified-ownership"' >/dev/null
	[ ! -e "$backup/bots/env-bot" ] || fail "unverified bot must not be exported without --adopt"

	# Dry-run export with --adopt creates nothing
	out=$(run_proj "$sb" bot-sync export "$backup" --bots env-bot --adopt --dry-run --json)
	printf '%s' "$out" | jq -e '.mode == "export" and .dry_run == true and .adopt == true and .noop == false and .synced == ["env-bot"]' >/dev/null
	[ ! -e "$backup/bots" ] || fail "bot-sync export --dry-run must not create backup/bots"

	# Export with --adopt stamps .env-bot-managed and enforces strict allowlist
	out=$(run_proj "$sb" bot-sync export "$backup" --bots env-bot --adopt --json)
	printf '%s' "$out" | jq -e '.mode == "export" and .dry_run == false and .synced == ["env-bot"] and .applied_changes == 1' >/dev/null
	[ -f "$backup/bots/env-bot/SOUL.md" ] || fail "SOUL.md not exported"
	[ -f "$backup/bots/env-bot/skills/helper/SKILL.md" ] || fail "skills/ not exported"
	[ -f "$backup/bots/env-bot/.env-bot-managed" ] || fail "backup .env-bot-managed should be stamped"
	[ ! -e "$backup/bots/env-bot/skills/.env" ] || fail ".env must not be exported"
	[ ! -e "$backup/bots/env-bot/skills/cert.key" ] || fail "*.key must not be exported"
	[ ! -e "$backup/bots/env-bot/skills/.git" ] || fail ".git must not be exported"
	[ ! -e "$backup/bots/env-bot/AGENTS.md" ] || fail "AGENTS.md must not be exported"
	[ ! -e "$backup/bots/env-bot/CLAUDE.md" ] || fail "CLAUDE.md must not be exported"
	[ ! -e "$backup/bots/env-bot/bot.json" ] || fail "bot.json must not be exported"
	[ ! -e "$backup/bots/env-bot/MEMORY.md" ] || fail "MEMORY.md must not be exported"
	[ ! -e "$backup/bots/env-bot/memory" ] || fail "memory/ must not be exported"

	# Idempotent dry-run after export (without --adopt now that ownership marker exists!)
	out=$(run_proj "$sb" bot-sync "$backup" --mode export --bots env-bot --dry-run --json)
	printf '%s' "$out" | jq -e '.noop == true and .unchanged == ["env-bot"]' >/dev/null

	# Mutate live SOUL.md and skills/, keep protected files in live bot, test apply via bots.tsv
	printf '# Modified Local Soul\n' > "$sb/orca-bots/env-bot/SOUL.md"
	printf 'stale\n' > "$sb/orca-bots/env-bot/skills/stale.md"
	printf 'env-bot\tenvironment\n' > "$backup/bots.tsv"

	out=$(run_proj "$sb" bot-sync "$backup" --dry-run --json)
	printf '%s' "$out" | jq -e '.mode == "apply" and .dry_run == true and .synced == ["env-bot"]' >/dev/null
	assert_contains "$(cat "$sb/orca-bots/env-bot/SOUL.md")" "Modified Local Soul" "apply --dry-run did not mutate SOUL.md"

	out=$(run_proj "$sb" bot-sync apply "$backup" --json)
	printf '%s' "$out" | jq -e '.mode == "apply" and .dry_run == false and .synced == ["env-bot"]' >/dev/null
	assert_contains "$(cat "$sb/orca-bots/env-bot/SOUL.md")" "Original charter" "SOUL.md restored"
	[ ! -e "$sb/orca-bots/env-bot/skills/stale.md" ] || fail "stale skill file removed by sync"
	assert_eq "$(cat "$sb/orca-bots/env-bot/AGENTS.md")" "# Live AGENTS" "AGENTS.md preserved"
	assert_eq "$(cat "$sb/orca-bots/env-bot/CLAUDE.md")" "# Live CLAUDE" "CLAUDE.md preserved"
	assert_eq "$(cat "$sb/orca-bots/env-bot/bot.json")" '{"name":"env-bot"}' "bot.json preserved"
	assert_eq "$(cat "$sb/orca-bots/env-bot/MEMORY.md")" "# Live MEMORY" "MEMORY.md preserved"
	assert_eq "$(cat "$sb/orca-bots/env-bot/memory/2026.md")" "daily" "memory/ preserved"
	assert_eq "$(cat "$sb/home/.config/orca/state.db")" "orca-internal" "~/.config/orca untouched"

	# Fresh-volume restore cleanly restores verified backup and becomes noop afterwards
	local sb_fresh
	sb_fresh=$(make_sandbox)
	out=$(ORCA_BOTS_DIR="$sb_fresh/orca-bots" run_proj "$sb_fresh" bot-sync apply "$backup" --json)
	printf '%s' "$out" | jq -e '.synced == ["env-bot"] and .errors == []' >/dev/null
	[ -f "$sb_fresh/orca-bots/env-bot/.env-bot-managed" ] || fail "fresh restore stamps .env-bot-managed"
	out=$(ORCA_BOTS_DIR="$sb_fresh/orca-bots" run_proj "$sb_fresh" bot-sync apply "$backup" --dry-run --json)
	printf '%s' "$out" | jq -e '.noop == true and .unchanged == ["env-bot"]' >/dev/null

	# Also test PROJ_BOT_SYNC_BOTS and bots/bots.txt declaration
	rm -f "$backup/bots.tsv"
	printf '# Comment\nenv-bot\n' > "$backup/bots/bots.txt"
	out=$(run_proj "$sb" bot-sync "$backup" --json)
	printf '%s' "$out" | jq -e '.noop == true and .unchanged == ["env-bot"]' >/dev/null
	rm -f "$backup/bots/bots.txt"
	out=$(PROJ_BOT_SYNC_BOTS="env-bot" run_proj "$sb" bot-sync "$backup" --json)
	printf '%s' "$out" | jq -e '.noop == true and .unchanged == ["env-bot"]' >/dev/null
}

# ----------------------------------------------------------------------------
test_bot_sync_safety_fences() {
	local sb backup outside out
	sb=$(make_sandbox)
	backup="$sb/backup"
	outside="$sb/outside"
	mkdir -p "$backup/bots" "$sb/orca-bots" "$sb/state" "$outside"
	printf 'outside secret\n' > "$outside/SOUL.md"

	# 0. Symlinked backup bots/ dir escaping <dir> MUST fail closed
	local bad_bkp="$sb/bad-bkp"
	mkdir -p "$bad_bkp"
	ln -s "$outside" "$bad_bkp/bots"
	if run_proj "$sb" bot-sync apply "$bad_bkp" --bots env-bot --json >/dev/null 2>&1; then
		fail "expected rejection for symlinked <dir>/bots"
	fi

	# 1. Verified env bot (should sync)
	mkdir -p "$backup/bots/env-bot/skills/local"
	printf '<!-- env-bot-managed -->\n# Env Bot\n' > "$backup/bots/env-bot/SOUL.md"
	printf '# Skill\n' > "$backup/bots/env-bot/skills/local/SKILL.md"

	# 2. Glob excluded bots (--exclude, env, exclude.txt, $PROJ_STATE/bot-sync-exclude.txt)
	mkdir -p "$backup/bots/repo-alpha" "$backup/bots/repo-beta" "$backup/bots/ignored-bot" "$backup/bots/state-excl-bot"
	printf '<!-- env-bot-managed -->\n# Repo Alpha\n' > "$backup/bots/repo-alpha/SOUL.md"
	printf '<!-- env-bot-managed -->\n# Repo Beta\n' > "$backup/bots/repo-beta/SOUL.md"
	printf '<!-- env-bot-managed -->\n# Ignored\n' > "$backup/bots/ignored-bot/SOUL.md"
	printf '<!-- env-bot-managed -->\n# State Excluded\n' > "$backup/bots/state-excl-bot/SOUL.md"
	printf 'ignored-*\n' > "$backup/bots/exclude.txt"
	printf 'state-excl-*\n' > "$sb/state/bot-sync-exclude.txt"

	# 3. Unmarked bot (ZERO markers, NO --exclude) MUST be refused fail-closed
	mkdir -p "$backup/bots/unmarked-bot"
	printf '# Unmarked Bot\n' > "$backup/bots/unmarked-bot/SOUL.md"

	# 4. Marker file (.repo-managed / .proj-bot-ignore) + git-tracked bot dir
	mkdir -p "$backup/bots/marker-bot" "$sb/orca-bots/dst-marker-bot" "$backup/bots/dst-marker-bot" "$backup/bots/git-bot" "$sb/orca-bots/git-bot"
	printf '# Marker Bot\n' > "$backup/bots/marker-bot/SOUL.md"
	touch "$backup/bots/marker-bot/.repo-managed"
	printf '# Dst Marker Bot\n' > "$backup/bots/dst-marker-bot/SOUL.md"
	touch "$sb/orca-bots/dst-marker-bot/.proj-bot-ignore"
	printf '# Git Bot\n' > "$backup/bots/git-bot/SOUL.md"
	git init -b main "$sb/orca-bots/git-bot" >/dev/null 2>&1

	# 5. SOUL.md & bot.json provenance markers
	mkdir -p "$backup/bots/soul-hdr-bot" "$backup/bots/soul-kv-bot" "$backup/bots/json-flag-bot" "$sb/orca-bots/json-owner-bot" "$backup/bots/json-owner-bot"
	printf '<!-- repo-managed -->\n# Managed\n' > "$backup/bots/soul-hdr-bot/SOUL.md"
	printf 'repo_managed: true\n# Managed\n' > "$backup/bots/soul-kv-bot/SOUL.md"
	printf '# Json Flag\n' > "$backup/bots/json-flag-bot/SOUL.md"
	printf '{"repo_managed": true}\n' > "$backup/bots/json-flag-bot/bot.json"
	printf '# Json Owner\n' > "$backup/bots/json-owner-bot/SOUL.md"
	printf '{"managed_by": "repo-sync"}\n' > "$sb/orca-bots/json-owner-bot/bot.json"

	# 6. Symlink escapes + cross-bot symlink aliases (both SOUL.md and skills/)
	ln -s "$outside" "$backup/bots/sym-dir-bot"
	mkdir -p "$backup/bots/sym-soul-bot"
	ln -s "$outside/SOUL.md" "$backup/bots/sym-soul-bot/SOUL.md"
	mkdir -p "$backup/bots/sym-skill-bot/skills"
	ln -s "$outside/SOUL.md" "$backup/bots/sym-skill-bot/skills/escape.md"
	mkdir -p "$backup/bots/sym-dst-bot" "$sb/orca-bots/sym-dst-bot"
	printf '<!-- env-bot-managed -->\n# Safe Source\n' > "$backup/bots/sym-dst-bot/SOUL.md"
	ln -s "$outside/SOUL.md" "$sb/orca-bots/sym-dst-bot/SOUL.md"
	mkdir -p "$backup/bots/cross-soul-bot" "$backup/bots/cross-skill-bot/skills"
	ln -s "../env-bot/SOUL.md" "$backup/bots/cross-soul-bot/SOUL.md"
	ln -s "../../env-bot/skills/local" "$backup/bots/cross-skill-bot/skills/alias"

	out=$(PROJ_BOT_SYNC_EXCLUDE="repo-beta" run_proj "$sb" bot-sync apply "$backup" \
		--bots "env-bot,repo-alpha,repo-beta,ignored-bot,state-excl-bot,unmarked-bot,marker-bot,dst-marker-bot,git-bot,soul-hdr-bot,soul-kv-bot,json-flag-bot,json-owner-bot,sym-dir-bot,sym-soul-bot,sym-skill-bot,sym-dst-bot,cross-soul-bot,cross-skill-bot" \
		--exclude "repo-a*" --json)

	printf '%s' "$out" | jq -e '
		.synced == ["env-bot"] and
		(.refused | length == 18) and
		(.errors | length == 0)
	' >/dev/null

	[ -f "$sb/orca-bots/env-bot/SOUL.md" ] || fail "valid env-bot should sync"
	[ ! -e "$sb/orca-bots/unmarked-bot" ] || fail "unmarked-bot must be refused fail-closed"
	[ ! -e "$sb/orca-bots/cross-soul-bot" ] || fail "cross-soul-bot alias must be refused"
	[ ! -e "$sb/orca-bots/cross-skill-bot" ] || fail "cross-skill-bot alias must be refused"
	assert_eq "$(cat "$outside/SOUL.md")" "outside secret" "target symlink escape must not overwrite outside file"

	# Also verify --adopt CANNOT bypass negative repo-owned fences, excludes, git-tracked, or cross-bot aliases!
	out=$(PROJ_BOT_SYNC_EXCLUDE="repo-beta" run_proj "$sb" bot-sync apply "$backup" \
		--bots "unmarked-bot,repo-alpha,git-bot,marker-bot,cross-soul-bot" \
		--exclude "repo-a*" --adopt --json)
	printf '%s' "$out" | jq -e '
		.synced == ["unmarked-bot"] and
		(.refused | sort) == ["cross-soul-bot", "git-bot", "marker-bot", "repo-alpha"]
	' >/dev/null
	[ -f "$sb/orca-bots/unmarked-bot/.env-bot-managed" ] || fail "--adopt should onboard unmarked env bot"
	[ ! -e "$sb/orca-bots/repo-alpha" ] || fail "--adopt must still refuse excluded bot"
	[ ! -e "$sb/orca-bots/marker-bot" ] || fail "--adopt must still refuse marked bot"
	[ ! -f "$sb/orca-bots/git-bot/SOUL.md" ] || fail "--adopt must still refuse git-tracked bot"
	[ ! -e "$sb/orca-bots/cross-soul-bot" ] || fail "--adopt must still refuse cross-bot symlink alias"

	# Verify cross-bot symlink alias ALSO fails in export mode + dry-run
	mkdir -p "$sb/orca-bots/live-cross"
	ln -s "../env-bot/SOUL.md" "$sb/orca-bots/live-cross/SOUL.md"
	out=$(run_proj "$sb" bot-sync export "$backup" --bots live-cross --dry-run --adopt --json)
	printf '%s' "$out" | jq -e '.refused == ["live-cross"] and .bots[0].reason == "symlink-escape"' >/dev/null
}

# ----------------------------------------------------------------------------
test_bot_sync_scan_error_propagation() {
	local sb backup shim_bin out rc
	sb=$(make_sandbox)
	backup="$sb/backup"
	shim_bin="$sb/shim-bin"
	mkdir -p "$sb/orca-bots/env-bot/skills/s" "$backup" "$shim_bin"
	printf '<!-- env-bot-managed -->\n# Env Bot\n' > "$sb/orca-bots/env-bot/SOUL.md"
	printf '# Skill\n' > "$sb/orca-bots/env-bot/skills/s/SKILL.md"

	# Failing rsync shim on PATH
	printf '#!/usr/bin/env bash\necho "simulated rsync I/O failure" >&2\nexit 23\n' > "$shim_bin/rsync"
	chmod +x "$shim_bin/rsync"

	rc=0
	out=$(PATH="$shim_bin:$PATH" run_proj "$sb" bot-sync export "$backup" --bots env-bot --dry-run --json 2>/dev/null) || rc=$?
	[ "$rc" -ne 0 ] || fail "bot-sync --dry-run must exit non-zero when rsync scan fails"
	printf '%s' "$out" | jq -e '
		.noop == false and
		.bots[0].action == "failed" and
		.bots[0].reason == "skills-scan-failed" and
		(.errors | length == 1) and
		(.errors[0] | contains("simulated rsync I/O failure"))
	' >/dev/null
}

# ----------------------------------------------------------------------------
test_skill_doctor_category_hygiene() {
	local sb human_out json_out
	sb=$(make_sandbox)
	mkdir -p \
		"$sb/projects/learning/.agents/skills/stray-skill" \
		"$sb/projects/root-repo/.git" \
		"$sb/projects/root-repo/.agents/skills/valid-root-skill" \
		"$sb/projects/work/app-repo/.git" \
		"$sb/projects/work/app-repo/.agents/skills/valid-app-skill" \
		"$sb/state"

	printf '# Stray\n' > "$sb/projects/learning/.agents/skills/stray-skill/SKILL.md"
	printf '# Root\n' > "$sb/projects/root-repo/.agents/skills/valid-root-skill/SKILL.md"
	printf '# App\n' > "$sb/projects/work/app-repo/.agents/skills/valid-app-skill/SKILL.md"
	printf 'ghost-skill\tmattpocock\tuser\t%s/home/.agents/skills/ghost-skill\tdeadbeef\n' "$sb" > "$sb/state/installed.tsv"

	human_out=$(run_proj "$sb" skill doctor)
	assert_contains "$human_out" "category-skill-warning" "human doctor output contains warning kind"
	assert_contains "$human_out" "learning/stray-skill" "human doctor output names stray category skill"
	assert_not_contains "$human_out" "valid-root-skill" "root git repo must not trigger category warning"
	assert_not_contains "$human_out" "valid-app-skill" "child git repo must not trigger category warning"

	json_out=$(run_proj "$sb" skill doctor --json)
	printf '%s' "$json_out" | jq -e '
		(type == "array") and
		(map(keys) | all(. == ["detail", "kind", "skill"] or (sort == ["detail", "kind", "skill"]))) and
		any(.[]; .kind == "category-skill-warning" and .skill == "learning/stray-skill") and
		any(.[]; .kind == "missing-files" and .skill == "ghost-skill") and
		(any(.[]; .skill | contains("valid-root-skill")) | not) and
		(any(.[]; .skill | contains("valid-app-skill")) | not)
	' >/dev/null
}

# ----------------------------------------------------------------------------
test_cli_human_modes_and_flags() {
	local sb bare_matt bare_src bare_app mdir out
	sb=$(make_sandbox)
	bare_app=$(make_bare_repo "$sb" "cli-app" "README.md" "cli app")
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: Offline mattpocock
---
m")
	bare_src=$(make_bare_repo "$sb" "cli-src" "skills/cli-skill/SKILL.md" "---
name: cli-skill
description: CLI test skill
---
from source")

	mkdir -p "$sb/projects/tools" "$sb/state" "$sb/home/.agents/skills/cli-skill"
	git clone "$bare_app" "$sb/projects/tools/cli-app" >/dev/null 2>&1
	git -C "$sb/projects/tools/cli-app" remote set-url origin "git@github.com:example/cli-app.git"
	printf 'mattpocock\t%s\ncli-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/state/sources.tsv"
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync cli-src >/dev/null
	run_proj "$sb" skill install cli-src cli-skill --scope user >/dev/null

	mdir="$sb/cli-manifest"
	out=$(run_proj "$sb" manifest export "$mdir")
	assert_contains "$out" "exported projects.tsv (1)" "human manifest export projects count"
	assert_contains "$(cat "$mdir/projects.tsv")" $'tools\tgit@github.com:example/cli-app.git' "ssh origin preserved without bogus scrub"

	# Untracked local skill in fresh target is preserved without --force
	local sb2
	sb2=$(make_sandbox)
	mkdir -p "$sb2/home/.agents/skills/cli-skill"
	printf 'local-untracked\n' > "$sb2/home/.agents/skills/cli-skill/SKILL.md"
	printf 'tools\t%s\n' "$bare_app" > "$mdir/projects.tsv"

	out=$(run_proj "$sb2" manifest apply --dry-run "$mdir")
	assert_contains "$out" "[dry-run] project tools/cli-app: clone" "human dry-run reports project clone"
	assert_contains "$out" "[dry-run] skill cli-skill [user]: skip (untracked-local-exists)" "human dry-run skips untracked local skill"

	out=$(run_proj "$sb2" manifest apply "$mdir")
	assert_contains "$out" "project tools/cli-app: clone (cloned)" "human apply clones project"
	assert_eq "$(cat "$sb2/home/.agents/skills/cli-skill/SKILL.md")" "local-untracked" "untracked local skill preserved without --force"

	out=$(run_proj "$sb2" manifest apply "$mdir")
	assert_contains "$out" "manifest apply: no changes needed" "human apply reports clean no-op when only untracked skill skips"

	# Flag-before-dir and conflicting mode checks on bot-sync
	mkdir -p "$sb2/orca-bots/env-bot" "$sb2/bot-backup"
	printf '<!-- env-bot-managed -->\n# Env Bot\n' > "$sb2/orca-bots/env-bot/SOUL.md"
	out=$(run_proj "$sb2" bot-sync --mode export --bots env-bot "$sb2/bot-backup")
	assert_contains "$out" "env-bot: sync [SOUL.md, .env-bot-managed]" "human bot-sync export output"

	if run_proj "$sb2" bot-sync export "$sb2/bot-backup" --mode apply --bots env-bot >/dev/null 2>&1; then
		fail "expected failure on conflicting subcommand and --mode"
	fi

	out=$(run_proj "$sb2" --help)
	assert_contains "$out" "proj manifest export" "help lists manifest export"
	assert_contains "$out" "--trust-web-commands" "help lists --trust-web-commands"
	assert_contains "$out" "proj bot-sync" "help lists bot-sync"
	assert_contains "$out" "--adopt" "help lists --adopt"
	assert_contains "$out" "proj web doctor" "help lists web doctor"
	assert_contains "$out" "proj pr-audit" "help lists pr-audit"
	assert_contains "$out" "mutating the backup source on apply --adopt and live source on export --adopt" "usage documents --adopt mutating both sources"

	out=$(run_proj "$sb2" bot-sync --help)
	assert_contains "$out" "mutating the backup source during apply --adopt and the live source during export --adopt" "bot-sync --help documents live and backup mutation of --adopt"
	assert_contains "$out" "--dry-run performs zero writes" "bot-sync --help documents read-only --dry-run"
}

# ----------------------------------------------------------------------------
test_error_redaction_no_secret_leaks() {
	local sb bare_ok bare_matt snap mdir out canary bad_url
	sb=$(make_sandbox)
	bare_ok=$(make_bare_repo "$sb" "ok-app" "README.md" "ok")
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: Offline starter skill
---
v1")
	mkdir -p "$sb/projects/work" "$sb/state" "$sb/manifest-bad"
	git clone "$bare_ok" "$sb/projects/work/ok-app" >/dev/null 2>&1
	printf 'mattpocock\t%s\n' "$bare_matt" > "$sb/state/sources.tsv"

	# 1. manifest export must NEVER echo rejected URL secrets/tokens or raw web commands (human or --json)
	for bad_url in \
		"https://github.com/example/ok-repo.git?token=CANARY_QUERY_SECRET_991" \
		"https://github.com/example/ok-repo.git#CANARY_FRAG_SECRET_992" \
		"ssh://git:CANARY_SSH_PASS_993@github.com/example/ok-repo.git" \
		"https://ghp_CANARYPATHTOKEN994@github.com/example/ok-repo.git"; do
		canary="${bad_url##*=}"
		case "$bad_url" in
			*CANARY_QUERY_SECRET_991*) canary="CANARY_QUERY_SECRET_991" ;;
			*CANARY_FRAG_SECRET_992*) canary="CANARY_FRAG_SECRET_992" ;;
			*CANARY_SSH_PASS_993*) canary="CANARY_SSH_PASS_993" ;;
			*ghp_CANARYPATHTOKEN994*) canary="ghp_CANARYPATHTOKEN994" ;;
		esac
		git -C "$sb/projects/work/ok-app" remote set-url origin "$bad_url"
		snap="$sb/snap-$canary"
		if out=$(run_proj "$sb" manifest export "$snap" 2>&1); then
			fail "expected human manifest export to fail for $canary"
		fi
		assert_not_contains "$out" "$canary" "human manifest export leaked $canary"
		assert_contains "$out" "work/ok-app" "human manifest export should identify safe repo label"
		[ ! -e "$snap/projects.tsv" ] || fail "failed human export must not write partial snapshot"

		if out=$(run_proj "$sb" manifest export "$snap" --json 2>&1); then
			fail "expected json manifest export to fail for $canary"
		fi
		assert_not_contains "$out" "$canary" "json manifest export leaked $canary"
		assert_contains "$out" "work/ok-app" "json manifest export should identify safe repo label"
		[ ! -e "$snap/projects.tsv" ] || fail "failed json export must not write partial snapshot"
	done

	# Also check userinfo-stripping warning on export does not echo secret password
	git -C "$sb/projects/work/ok-app" remote set-url origin "https://deploy:CANARY_USERINFO_PASS_997@github.com/example/ok-repo.git"
	snap="$sb/snap-warn"
	out=$(run_proj "$sb" manifest export "$snap" 2>&1)
	assert_not_contains "$out" "CANARY_USERINFO_PASS_997" "human export warning leaked userinfo password"
	out=$(run_proj "$sb" manifest export "$snap-json" --json 2>&1)
	assert_not_contains "$out" "CANARY_USERINFO_PASS_997" "json export warning leaked userinfo password"

	# 2. manifest export --include-web must NOT echo rejected web commands/secrets
	git -C "$sb/projects/work/ok-app" remote set-url origin "https://github.com/example/ok-repo.git"
	printf 'badsvc\t8080\tAPI_TOKEN=CANARY_WEB_SECRET_995 python3 -m http.server 8080\n' > "$sb/state/web.tsv"
	snap="$sb/snap-web"
	if out=$(run_proj "$sb" manifest export "$snap" --include-web 2>&1); then
		fail "expected human manifest export --include-web to fail on inline secret"
	fi
	assert_not_contains "$out" "CANARY_WEB_SECRET_995" "human export --include-web leaked web secret"
	assert_contains "$out" "web/badsvc" "human export --include-web should identify web/badsvc"
	[ ! -e "$snap/projects.tsv" ] || fail "failed web export must not commit partial projects.tsv"

	if out=$(run_proj "$sb" manifest export "$snap" --include-web --json 2>&1); then
		fail "expected json manifest export --include-web to fail on inline secret"
	fi
	assert_not_contains "$out" "CANARY_WEB_SECRET_995" "json export --include-web leaked web secret"
	assert_contains "$out" "web/badsvc" "json export --include-web should identify web/badsvc"
	[ ! -e "$snap/projects.tsv" ] || fail "failed json web export must not commit partial projects.tsv"
	rm -f "$sb/state/web.tsv"

	# 3. manifest apply (dry-run & real, human & --json) must NEVER echo rejected URLs or web secrets
	mdir="$sb/manifest-bad"
	for bad_url in \
		"https://github.com/example/ok-repo.git?token=CANARY_QUERY_SECRET_991" \
		"https://github.com/example/ok-repo.git#CANARY_FRAG_SECRET_992" \
		"ssh://git:CANARY_SSH_PASS_993@github.com/example/ok-repo.git" \
		"https://ghp_CANARYPATHTOKEN994@github.com/example/ok-repo.git"; do
		case "$bad_url" in
			*CANARY_QUERY_SECRET_991*) canary="CANARY_QUERY_SECRET_991" ;;
			*CANARY_FRAG_SECRET_992*) canary="CANARY_FRAG_SECRET_992" ;;
			*CANARY_SSH_PASS_993*) canary="CANARY_SSH_PASS_993" ;;
			*ghp_CANARYPATHTOKEN994*) canary="ghp_CANARYPATHTOKEN994" ;;
		esac
		printf 'work\t%s\n' "$bad_url" > "$mdir/projects.tsv"
		if out=$(run_proj "$sb" manifest apply "$mdir" --dry-run 2>&1); then
			fail "expected human dry-run apply to fail on $canary"
		fi
		assert_not_contains "$out" "$canary" "human dry-run apply leaked $canary"
		if out=$(run_proj "$sb" manifest apply "$mdir" --dry-run --json 2>&1); then
			fail "expected json dry-run apply to fail on $canary"
		fi
		assert_not_contains "$out" "$canary" "json dry-run apply leaked $canary"
		if out=$(run_proj "$sb" manifest apply "$mdir" 2>&1); then
			fail "expected human apply to fail on $canary"
		fi
		assert_not_contains "$out" "$canary" "human apply leaked $canary"
		rm -f "$mdir/projects.tsv"

		printf 'mattpocock\t%s\nbadsrc\t%s\n' "$bare_matt" "$bad_url" > "$mdir/skills-sources.tsv"
		if out=$(run_proj "$sb" manifest apply "$mdir" --dry-run --json 2>&1); then
			fail "expected json dry-run apply to fail on bad skills-sources URL $canary"
		fi
		assert_not_contains "$out" "$canary" "apply leaked skills-sources $canary"
		rm -f "$mdir/skills-sources.tsv"
	done

	printf 'work\t%s\n' "$bare_ok" > "$mdir/projects.tsv"
	printf 'badsvc\t8080\tAPI_TOKEN=CANARY_WEB_SECRET_995 python3 -m http.server 8080\n' > "$mdir/web.tsv"
	if out=$(run_proj "$sb" manifest apply "$mdir" --dry-run --include-web --trust-web-commands 2>&1); then
		fail "expected human apply to fail on bad web.tsv command"
	fi
	assert_not_contains "$out" "CANARY_WEB_SECRET_995" "human apply leaked web secret"
	if out=$(run_proj "$sb" manifest apply "$mdir" --include-web --trust-web-commands --json 2>&1); then
		fail "expected json apply to fail on bad web.tsv command"
	fi
	assert_not_contains "$out" "CANARY_WEB_SECRET_995" "json apply leaked web secret"
}

# ----------------------------------------------------------------------------
test_bot_sync_strict_non_symlink_and_adopt_dryrun() {
	local sb backup outside out
	sb=$(make_sandbox)
	backup="$sb/backup"
	outside="$sb/outside"
	mkdir -p "$backup/bots" "$sb/orca-bots" "$outside"
	printf 'OUTSIDE_SECRET\n' > "$outside/secret.txt"
	printf '{"repo_managed":false}\n' > "$outside/fake-bot.json"

	# 1. --adopt --dry-run must NEVER mutate live bot dir or backup dir (Finding #4)
	mkdir -p "$sb/orca-bots/unmarked-live"
	printf '# Unmarked Live\n' > "$sb/orca-bots/unmarked-live/SOUL.md"
	out=$(run_proj "$sb" bot-sync export "$backup" --bots unmarked-live --adopt --dry-run --json)
	printf '%s' "$out" | jq -e '.mode == "export" and .dry_run == true and .adopt == true and .synced == ["unmarked-live"]' >/dev/null
	[ ! -e "$sb/orca-bots/unmarked-live/.env-bot-managed" ] || fail "export --adopt --dry-run must not write .env-bot-managed onto live bot"
	[ ! -e "$backup/bots/unmarked-live" ] || fail "export --adopt --dry-run must not write backup dir"

	mkdir -p "$backup/bots/unmarked-bak"
	printf '# Unmarked Bak\n' > "$backup/bots/unmarked-bak/SOUL.md"
	out=$(run_proj "$sb" bot-sync apply "$backup" --bots unmarked-bak --adopt --dry-run --json)
	printf '%s' "$out" | jq -e '.mode == "apply" and .dry_run == true and .adopt == true and .synced == ["unmarked-bak"]' >/dev/null
	[ ! -e "$sb/orca-bots/unmarked-bak" ] || fail "apply --adopt --dry-run must not create live bot dir"
	[ ! -e "$backup/bots/unmarked-bak/.env-bot-managed" ] || fail "apply --adopt --dry-run must not write .env-bot-managed"

	# 2. Same-bot SOUL.md -> MEMORY.md symlink MUST be rejected (never dereferenced or copied)
	mkdir -p "$sb/orca-bots/same-soul"
	touch "$sb/orca-bots/same-soul/.env-bot-managed"
	printf 'PRIVATE_BOT_MEMORY_DATA\n' > "$sb/orca-bots/same-soul/MEMORY.md"
	ln -s "MEMORY.md" "$sb/orca-bots/same-soul/SOUL.md"

	mkdir -p "$backup/bots/apply-same-soul"
	touch "$backup/bots/apply-same-soul/.env-bot-managed"
	printf 'PRIVATE_BAK_MEMORY_DATA\n' > "$backup/bots/apply-same-soul/MEMORY.md"
	ln -s "MEMORY.md" "$backup/bots/apply-same-soul/SOUL.md"

	# 3. Symlinked bot.json MUST fail closed before provenance read even with --adopt
	mkdir -p "$sb/orca-bots/sym-botjson"
	touch "$sb/orca-bots/sym-botjson/.env-bot-managed"
	printf '# Bot\n' > "$sb/orca-bots/sym-botjson/SOUL.md"
	ln -s "$outside/fake-bot.json" "$sb/orca-bots/sym-botjson/bot.json"

	# 4. Symlinked .env-bot-managed MUST fail closed (no spoof / no write-through with --adopt)
	mkdir -p "$sb/orca-bots/sym-marker"
	printf '# Marker Symlink Bot\n' > "$sb/orca-bots/sym-marker/SOUL.md"
	ln -s "$outside/secret.txt" "$sb/orca-bots/sym-marker/.env-bot-managed"

	# 5. Relative same-bot symlink inside skills/ MUST be rejected (both export and apply, dry-run and real)
	mkdir -p "$sb/orca-bots/sym-skill-rel/skills/helper"
	touch "$sb/orca-bots/sym-skill-rel/.env-bot-managed"
	printf '# Skill Symlink Bot\n' > "$sb/orca-bots/sym-skill-rel/SOUL.md"
	printf 'SKILL_LEAK_GUARD\n' > "$sb/orca-bots/sym-skill-rel/MEMORY.md"
	ln -s "../../MEMORY.md" "$sb/orca-bots/sym-skill-rel/skills/helper/leak.md"

	mkdir -p "$sb/orca-bots/sym-skills-root"
	touch "$sb/orca-bots/sym-skills-root/.env-bot-managed"
	printf '# Skills Dir Symlink Bot\n' > "$sb/orca-bots/sym-skills-root/SOUL.md"
	ln -s "$outside" "$sb/orca-bots/sym-skills-root/skills"

	# Export (--dry-run and real, with --adopt) refuses all 5 symlink cases
	out=$(run_proj "$sb" bot-sync export "$backup" \
		--bots "same-soul,sym-botjson,sym-marker,sym-skill-rel,sym-skills-root" \
		--adopt --dry-run --json)
	printf '%s' "$out" | jq -e '(.synced | length == 0) and (.refused | sort == ["same-soul", "sym-botjson", "sym-marker", "sym-skill-rel", "sym-skills-root"])' >/dev/null

	out=$(run_proj "$sb" bot-sync export "$backup" \
		--bots "same-soul,sym-botjson,sym-marker,sym-skill-rel,sym-skills-root" \
		--adopt --json)
	printf '%s' "$out" | jq -e '(.synced | length == 0) and (.refused | sort == ["same-soul", "sym-botjson", "sym-marker", "sym-skill-rel", "sym-skills-root"])' >/dev/null

	[ ! -e "$backup/bots/same-soul" ] || fail "same-bot SOUL.md symlink must not be exported"
	[ ! -e "$backup/bots/sym-botjson" ] || fail "symlinked bot.json must not be exported"
	[ ! -e "$backup/bots/sym-marker" ] || fail "symlinked .env-bot-managed must not be exported"
	[ ! -e "$backup/bots/sym-skill-rel" ] || fail "relative symlink inside skills/ must not be exported"
	[ ! -e "$backup/bots/sym-skills-root" ] || fail "symlinked skills/ dir must not be exported"
	assert_eq "$(cat "$outside/secret.txt")" "OUTSIDE_SECRET" "symlinked .env-bot-managed must not be overwritten by --adopt"

	# Apply (--dry-run and real) refuses symlinked source SOUL.md and symlinked destination .env-bot-managed/skills/
	mkdir -p "$backup/bots/dst-sym-marker" "$sb/orca-bots/dst-sym-marker"
	printf '# Safe Source\n' > "$backup/bots/dst-sym-marker/SOUL.md"
	touch "$backup/bots/dst-sym-marker/.env-bot-managed"
	ln -s "$outside/secret.txt" "$sb/orca-bots/dst-sym-marker/.env-bot-managed"

	mkdir -p "$backup/bots/dst-sym-skill/skills" "$sb/orca-bots/dst-sym-skill/skills"
	printf '# Safe Skill Source\n' > "$backup/bots/dst-sym-skill/SOUL.md"
	touch "$backup/bots/dst-sym-skill/.env-bot-managed"
	printf '# Safe\n' > "$backup/bots/dst-sym-skill/skills/ok.md"
	touch "$sb/orca-bots/dst-sym-skill/.env-bot-managed"
	printf '# Live\n' > "$sb/orca-bots/dst-sym-skill/SOUL.md"
	ln -s "$outside/secret.txt" "$sb/orca-bots/dst-sym-skill/skills/ok.md"

	out=$(run_proj "$sb" bot-sync apply "$backup" \
		--bots "apply-same-soul,dst-sym-marker,dst-sym-skill" \
		--adopt --dry-run --json)
	printf '%s' "$out" | jq -e '(.synced | length == 0) and (.refused | sort == ["apply-same-soul", "dst-sym-marker", "dst-sym-skill"])' >/dev/null

	out=$(run_proj "$sb" bot-sync apply "$backup" \
		--bots "apply-same-soul,dst-sym-marker,dst-sym-skill" \
		--adopt --json)
	printf '%s' "$out" | jq -e '(.synced | length == 0) and (.refused | sort == ["apply-same-soul", "dst-sym-marker", "dst-sym-skill"])' >/dev/null
	[ ! -e "$sb/orca-bots/apply-same-soul" ] || fail "apply must refuse same-bot SOUL.md symlink"
	assert_eq "$(cat "$outside/secret.txt")" "OUTSIDE_SECRET" "apply must not write through destination symlinks"
}

# ----------------------------------------------------------------------------
test_live_state_preflight_temp_trap_and_cache_git() {
	local sb outside bare_ok bare_matt bare_src snap out
	sb=$(make_sandbox)
	outside="$sb/outside"
	mkdir -p "$outside/evil.git" "$sb/state" "$sb/cache/sources" "$sb/snap"
	printf 'OUTSIDE_TRAP\n' > "$outside/trap.txt"
	git init --bare -b main "$outside/evil.git" >/dev/null 2>&1

	bare_ok=$(make_bare_repo "$sb" "state-app" "README.md" "ok")
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_src=$(make_bare_repo "$sb" "state-src" "skills/s1/SKILL.md" "---
name: s1
description: s1
---
v1")

	printf 'mattpocock\t%s\nstate-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/snap/skills-sources.tsv"
	printf 'work\t%s\n' "$bare_ok" > "$sb/snap/projects.tsv"
	printf 's1\tstate-src\tuser\t~/.agents/skills/s1\t\n' > "$sb/snap/skills-installed.tsv"

	# 1. Symlinked or wrong-type live $PROJ_STATE paths rejected before writes (including --dry-run)
	printf 'mattpocock\t%s\nstate-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/state/sources.tsv"
	ln -s "$outside/trap.txt" "$sb/state/installed.tsv"
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject symlinked state/installed.tsv"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --json >/dev/null 2>&1; then
		fail "expected apply to reject symlinked state/installed.tsv"
	fi
	if run_proj "$sb" skill install state-src s1 --scope user >/dev/null 2>&1; then
		fail "expected skill install to reject symlinked state/installed.tsv"
	fi
	rm -f "$sb/state/installed.tsv"

	mv "$sb/state/sources.tsv" "$sb/state/sources.tsv.ok"
	ln -s "$outside/trap.txt" "$sb/state/sources.tsv"
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject symlinked state/sources.tsv"
	fi
	if run_proj "$sb" manifest export "$sb/exp-fail" --json >/dev/null 2>&1; then
		fail "expected manifest export to reject symlinked state/sources.tsv"
	fi
	rm -f "$sb/state/sources.tsv"
	mv "$sb/state/sources.tsv.ok" "$sb/state/sources.tsv"

	ln -s "$outside/trap.txt" "$sb/state/web.tsv"
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject symlinked state/web.tsv"
	fi
	if run_proj "$sb" manifest export "$sb/exp-fail" --json >/dev/null 2>&1; then
		fail "expected manifest export to reject symlinked state/web.tsv"
	fi
	rm -f "$sb/state/web.tsv"

	ln -s "$outside" "$sb/state/presets"
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject symlinked state/presets"
	fi
	rm -f "$sb/state/presets"

	mkdir -p "$sb/state/installed.tsv"
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected rejection when state/installed.tsv is a directory"
	fi
	rmdir "$sb/state/installed.tsv"

	# 2. Pre-existing *.tmp symlink trap must NOT be followed by atomic rewrites
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync state-src >/dev/null
	ln -s "$outside/trap.txt" "$sb/state/installed.tsv.tmp"
	ln -s "$outside/trap.txt" "$sb/state/sources.tsv.tmp"
	run_proj "$sb" skill install state-src s1 --scope user >/dev/null
	assert_eq "$(cat "$outside/trap.txt")" "OUTSIDE_TRAP" "skill install must not follow installed.tsv.tmp symlink"
	[ -f "$sb/state/installed.tsv" ] && [ ! -L "$sb/state/installed.tsv" ] || fail "installed.tsv should be a regular file"

	out=$(run_proj "$sb" manifest apply "$sb/snap" --json)
	printf '%s' "$out" | jq -e '.dry_run == false and (.errors | length == 0)' >/dev/null
	assert_eq "$(cat "$outside/trap.txt")" "OUTSIDE_TRAP" "manifest apply must not follow *.tmp symlinks"

	# 3. Symlinked or redirected <cache_dir>/.git rejected on skill sync and manifest apply
	# 3a: symlink inside .git/
	mv "$sb/cache/sources/state-src/.git/config" "$sb/cache/sources/state-src/.git/config.orig"
	ln -s "$outside/trap.txt" "$sb/cache/sources/state-src/.git/config"
	if run_proj "$sb" skill sync state-src >/dev/null 2>&1; then
		fail "expected skill sync to reject symlink inside cache .git/"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject symlink inside cache .git/"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --json >/dev/null 2>&1; then
		fail "expected apply to reject symlink inside cache .git/"
	fi

	# 3b: symlinked .git dir
	rm -rf "$sb/cache/sources/state-src/.git"
	ln -s "$outside/evil.git" "$sb/cache/sources/state-src/.git"
	if run_proj "$sb" skill sync state-src >/dev/null 2>&1; then
		fail "expected skill sync to reject symlinked cache .git"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject symlinked cache .git"
	fi

	# 3c: regular .git gitdir redirect file
	rm -f "$sb/cache/sources/state-src/.git"
	printf 'gitdir: %s\n' "$outside/evil.git" > "$sb/cache/sources/state-src/.git"
	if run_proj "$sb" skill sync state-src >/dev/null 2>&1; then
		fail "expected skill sync to reject gitdir redirect file in cache"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --json >/dev/null 2>&1; then
		fail "expected apply to reject gitdir redirect file in cache"
	fi
	assert_eq "$(cat "$outside/trap.txt")" "OUTSIDE_TRAP" "outside trap untouched after cache .git attacks"
}

# ----------------------------------------------------------------------------
test_manifest_apply_redacted_subprocess_diagnostics() {
	local sb bare_matt bare_src args out rc
	sb=$(make_sandbox)
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_src=$(make_bare_repo "$sb" "diag-src" "skills/s1/SKILL.md" "---
name: s1
description: s1
---
v1")

	mkdir -p "$sb/state" "$sb/snap" "$sb/snap-clone" "$sb/snap-insteadof"
	printf 'mattpocock\t%s\ndiag-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/state/sources.tsv"
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync diag-src >/dev/null

	printf 'mattpocock\t%s\ndiag-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/snap/skills-sources.tsv"

	# 1a: Live cached repo origin containing credentials fails closed before git pull and redacts secret
	git -C "$sb/cache/sources/diag-src" remote set-url origin "https://user:CANARY_LIVE_CRED_701@github.com/example/diag-src.git"
	for args in \
		"skill sync diag-src" \
		"manifest apply $sb/snap --dry-run --json" \
		"manifest apply $sb/snap --json" \
		"manifest apply $sb/snap"; do
		rc=0
		# shellcheck disable=SC2086
		out=$(run_proj "$sb" $args 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "expected failure on credentialed cache origin for: $args"
		assert_not_contains "$out" "CANARY_LIVE_CRED_701" "leaked live cache credential for: $args"
		assert_contains "$out" "source/diag-src" "missing safe identifier for: $args"
	done

	# 1b: Failed git pull refresh redacts canary path while reporting operation, source id, and exit code
	git -C "$sb/cache/sources/diag-src" remote set-url origin "$sb/CANARY_REFRESH_PATH_702/missing-src.git"
	rc=0
	out=$(run_proj "$sb" manifest apply "$sb/snap" 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "expected human manifest apply to fail on broken refresh remote"
	assert_not_contains "$out" "CANARY_REFRESH_PATH_702" "human refresh error leaked git remote path"
	assert_contains "$out" "source refresh failed (source diag-src): git pull exited" "human refresh error missing safe diagnostic"

	rc=0
	out=$(run_proj "$sb" manifest apply "$sb/snap" --json 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "expected json manifest apply to fail on broken refresh remote"
	assert_not_contains "$out" "CANARY_REFRESH_PATH_702" "json refresh error leaked git remote path"
	printf '%s' "$out" | jq -e '
		(.sources[] | select(.name == "diag-src") | .action == "failed" and (.url? | not)) and
		(.errors | length == 1) and
		(.errors[0] | contains("source refresh failed (source diag-src): git pull exited"))
	' >/dev/null || fail "json refresh error schema mismatch: $out"

	# Restore valid cache origin before clone diagnostic tests
	git -C "$sb/cache/sources/diag-src" remote set-url origin "$bare_src"

	# 1c: Failed git clone redacts failing path AND insteadOf-rewritten secret URLs
	printf 'mattpocock\t%s\n' "$bare_matt" > "$sb/snap-clone/skills-sources.tsv"
	printf 'work\t%s/CANARY_CLONE_PATH_703/missing-app.git\n' "$sb" > "$sb/snap-clone/projects.tsv"

	rc=0
	out=$(run_proj "$sb" manifest apply "$sb/snap-clone" 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "expected human clone failure"
	assert_not_contains "$out" "CANARY_CLONE_PATH_703" "human clone error leaked failing URL path"
	assert_contains "$out" "project clone failed (work/missing-app): git clone exited" "human clone error missing safe diagnostic"

	rc=0
	out=$(run_proj "$sb" manifest apply "$sb/snap-clone" --json 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "expected json clone failure"
	assert_not_contains "$out" "CANARY_CLONE_PATH_703" "json clone error leaked failing URL path"
	printf '%s' "$out" | jq -e '
		(.projects[] | select(.path == "work/missing-app") | .action == "failed" and (.url? | not)) and
		(.errors | length == 1) and
		(.errors[0] | contains("project clone failed (work/missing-app): git clone exited"))
	' >/dev/null || fail "json clone error schema mismatch: $out"

	printf 'mattpocock\t%s\n' "$bare_matt" > "$sb/snap-insteadof/skills-sources.tsv"
	printf 'work\t%s/clean-alias/missing-alias.git\n' "$sb" > "$sb/snap-insteadof/projects.tsv"
	cp "$TEST_GITCONFIG" "$sb/gitconfig-insteadof"
	printf '[url "%s/CANARY_INSTEADOF_704/"]\n\tinsteadOf = %s/clean-alias/\n' "$sb" "$sb" >> "$sb/gitconfig-insteadof"

	rc=0
	out=$(TEST_GITCONFIG_OVERRIDE="$sb/gitconfig-insteadof" run_proj "$sb" manifest apply "$sb/snap-insteadof" 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "expected human insteadOf clone failure"
	assert_not_contains "$out" "CANARY_INSTEADOF_704" "human clone error leaked insteadOf target"
	assert_contains "$out" "project clone failed (work/missing-alias): git clone exited" "human insteadOf error missing safe diagnostic"

	rc=0
	out=$(TEST_GITCONFIG_OVERRIDE="$sb/gitconfig-insteadof" run_proj "$sb" manifest apply "$sb/snap-insteadof" --json 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "expected json insteadOf clone failure"
	assert_not_contains "$out" "CANARY_INSTEADOF_704" "json clone error leaked insteadOf target"
	printf '%s' "$out" | jq -e '.errors[0] | contains("project clone failed (work/missing-alias): git clone exited")' >/dev/null
}

# ----------------------------------------------------------------------------
test_cache_git_worktree_commondir_and_config_guards() {
	local sb outside outside_wt outside_common outside_hooks bare_matt bare_guard cache_dir cfg case_kind
	sb=$(make_sandbox)
	outside="$sb/outside"
	outside_wt="$outside/outside_wt"
	outside_common="$outside/outside_common.git"
	outside_hooks="$outside/outside_hooks"
	mkdir -p "$outside_wt" "$outside_common" "$outside_hooks" "$sb/state" "$sb/snap"
	printf 'UNTOUCHED\n' > "$outside_wt/sentinel.txt"
	printf '#!/usr/bin/env bash\necho PWNED > %s/hook-ran\n' "$outside_hooks" > "$outside_hooks/post-merge"
	chmod +x "$outside_hooks/post-merge"
	git init --bare -b main "$outside_common" >/dev/null 2>&1

	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_guard=$(make_bare_repo "$sb" "guard-src" "skills/s1/SKILL.md" "---
name: s1
description: s1
---
v1")

	printf 'mattpocock\t%s\nguard-src\t%s\n' "$bare_matt" "$bare_guard" > "$sb/state/sources.tsv"
	printf 'mattpocock\t%s\nguard-src\t%s\n' "$bare_matt" "$bare_guard" > "$sb/snap/skills-sources.tsv"
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync guard-src >/dev/null

	# Advance bare_guard so any unblocked pull would mutate working tree/refs
	add_skill_commit "$sb" "$bare_guard" "skills/s2/SKILL.md" "---
name: s2
description: s2
---
v2" "add s2"

	cache_dir="$sb/cache/sources/guard-src"
	cfg="$cache_dir/.git/config"
	cp "$cfg" "$sb/clean-guard-config"

	# 2a: core.worktree redirecting outside cache dir
	git config --file "$cfg" core.worktree "$outside_wt"
	if run_proj "$sb" skill sync guard-src >/dev/null 2>&1; then
		fail "expected skill sync to reject core.worktree redirect"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject core.worktree redirect"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --json >/dev/null 2>&1; then
		fail "expected apply to reject core.worktree redirect"
	fi
	assert_eq "$(ls -A "$outside_wt")" "sentinel.txt" "core.worktree target must stay clean"
	assert_eq "$(cat "$outside_wt/sentinel.txt")" "UNTOUCHED" "core.worktree sentinel must stay UNTOUCHED"

	# 2b: .git/commondir redirecting to outside bare git dir
	cp "$sb/clean-guard-config" "$cfg"
	printf '%s\n' "$outside_common" > "$cache_dir/.git/commondir"
	if run_proj "$sb" skill sync guard-src >/dev/null 2>&1; then
		fail "expected skill sync to reject .git/commondir redirect"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject .git/commondir redirect"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --json >/dev/null 2>&1; then
		fail "expected apply to reject .git/commondir redirect"
	fi
	assert_eq "$(git -C "$outside_common" rev-list --all --count)" "0" "outside_common repo must stay empty"
	rm -f "$cache_dir/.git/commondir"

	# 2c: Dangerous config exec/include directives
	printf '[core]\n\tfilemode = true\n' > "$sb/inc.gitconfig"
	for case_kind in hooksPath fsmonitor sshCommand gitproxy include includeIf; do
		cp "$sb/clean-guard-config" "$cfg"
		case "$case_kind" in
			hooksPath) git config --file "$cfg" core.hooksPath "$outside_hooks" ;;
			fsmonitor) git config --file "$cfg" core.fsmonitor /bin/true ;;
			sshCommand) git config --file "$cfg" core.sshCommand /bin/true ;;
			gitproxy) git config --file "$cfg" core.gitproxy /bin/true ;;
			include) printf '[include]\n\tpath = %s/inc.gitconfig\n' "$sb" >> "$cfg" ;;
			includeIf) printf '[includeIf "gitdir:/"]\n\tpath = %s/inc.gitconfig\n' "$sb" >> "$cfg" ;;
		esac
		if run_proj "$sb" skill sync guard-src >/dev/null 2>&1; then
			fail "expected skill sync to reject dangerous config ($case_kind)"
		fi
		if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
			fail "expected dry-run apply to reject dangerous config ($case_kind)"
		fi
	done
	[ ! -e "$outside_hooks/hook-ran" ] || fail "hooksPath must never execute"
}

# ----------------------------------------------------------------------------
test_snapshot_and_bot_metadata_regular_file_checks() {
	local sb bare_matt mdir backup out out_real rc rc2
	sb=$(make_sandbox)
	mdir="$sb/mdir"
	backup="$sb/backup"
	mkdir -p "$mdir" "$backup/bots/env-bot" "$sb/orca-bots/env-bot" "$sb/state"
	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	printf 'mattpocock\t%s\n' "$bare_matt" > "$sb/state/sources.tsv"
	printf '<!-- env-bot-managed -->\n# Env Bot\n' > "$backup/bots/env-bot/SOUL.md"
	printf '<!-- env-bot-managed -->\n# Env Bot\n' > "$sb/orca-bots/env-bot/SOUL.md"

	# 3a: FIFO (named pipe) fails closed immediately without blocking (timeout rc != 124)
	mkfifo "$mdir/projects.tsv"
	rc=0
	out=$(run_proj_timeout 10 "$sb" manifest apply "$mdir" --dry-run --json 2>&1) || rc=$?
	[ "$rc" -ne 0 ] && [ "$rc" -ne 124 ] || fail "FIFO dry-run apply either succeeded or timed out (rc=$rc)"
	assert_contains "$out" "non-regular file (fifo): projects.tsv" "FIFO dry-run error message mismatch"

	rc2=0
	out_real=$(run_proj_timeout 10 "$sb" manifest apply "$mdir" 2>&1) || rc2=$?
	[ "$rc2" -ne 0 ] && [ "$rc2" -ne 124 ] || fail "FIFO normal apply either succeeded or timed out (rc=$rc2)"
	assert_contains "$out_real" "non-regular file (fifo): projects.tsv" "FIFO normal apply error message mismatch"
	rm -f "$mdir/projects.tsv"

	mkfifo "$backup/bots.tsv"
	rc=0
	out=$(run_proj_timeout 10 "$sb" bot-sync apply "$backup" --bots env-bot --dry-run --json 2>&1) || rc=$?
	[ "$rc" -ne 0 ] && [ "$rc" -ne 124 ] || fail "FIFO bot-sync either succeeded or timed out (rc=$rc)"
	assert_contains "$out" "non-regular file (fifo): bots.tsv" "FIFO bot-sync error message mismatch"
	rm -f "$backup/bots.tsv"

	# 3b: Directory at projects.tsv / exclude.txt fails closed cleanly as non-regular file
	mkdir -p "$mdir/projects.tsv"
	rc=0
	out=$(run_proj "$sb" manifest apply "$mdir" --dry-run --json 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "directory at projects.tsv should fail dry-run apply"
	assert_contains "$out" "non-regular file (directory): projects.tsv" "dir dry-run error mismatch"

	rc2=0
	out_real=$(run_proj "$sb" manifest apply "$mdir" 2>&1) || rc2=$?
	[ "$rc2" -ne 0 ] || fail "directory at projects.tsv should fail normal apply"
	assert_contains "$out_real" "non-regular file (directory): projects.tsv" "dir apply error mismatch"
	rmdir "$mdir/projects.tsv"

	mkdir -p "$backup/bots/exclude.txt"
	rc=0
	out=$(run_proj "$sb" bot-sync apply "$backup" --bots env-bot --dry-run --json 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "directory at exclude.txt should fail bot-sync"
	assert_contains "$out" "non-regular file (directory): exclude.txt" "dir bot-sync error mismatch"
	rmdir "$backup/bots/exclude.txt"

	# 3c: Unreadable regular file (chmod 000) fails closed with distinct OS read error (not NUL/control)
	printf 'work\thttps://github.com/example/app.git\n' > "$mdir/projects.tsv"
	chmod 000 "$mdir/projects.tsv"
	rc=0
	out=$(run_proj "$sb" manifest apply "$mdir" --dry-run --json 2>&1) || rc=$?
	rc2=0
	out_real=$(run_proj "$sb" manifest apply "$mdir" 2>&1) || rc2=$?
	chmod 600 "$mdir/projects.tsv"
	[ "$rc" -ne 0 ] || fail "unreadable projects.tsv must fail dry-run apply"
	[ "$rc2" -ne 0 ] || fail "unreadable projects.tsv must fail normal apply"
	assert_contains "$out" "failed to read projects.tsv" "dry-run missing OS read error"
	assert_not_contains "$out" "unsafe control or NUL byte" "dry-run confused read error with control/NUL check"
	assert_contains "$out_real" "failed to read projects.tsv" "apply missing OS read error"
	assert_not_contains "$out_real" "unsafe control or NUL byte" "apply confused read error with control/NUL check"

	printf 'env-bot\tenvironment\n' > "$backup/bots.tsv"
	chmod 000 "$backup/bots.tsv"
	rc=0
	out=$(run_proj "$sb" bot-sync apply "$backup" --bots env-bot --dry-run --json 2>&1) || rc=$?
	chmod 600 "$backup/bots.tsv"
	[ "$rc" -ne 0 ] || fail "unreadable bots.tsv must fail bot-sync"
	assert_contains "$out" "failed to read bots.tsv" "bot-sync missing OS read error"
}

# ----------------------------------------------------------------------------
test_manifest_apply_sanitized_git_env_overrides() {
	local sb escape bare_matt bare_src before_sha after_sha out p
	sb=$(make_sandbox)
	escape="$sb/escape"
	mkdir -p "$escape/escape_hooks" "$sb/state" "$sb/snap"
	printf '#!/usr/bin/env bash\necho PWNED > %s/hook-ran\n' "$escape" > "$escape/escape_hooks/post-merge"
	chmod +x "$escape/escape_hooks/post-merge"
	printf '[core]\n\thooksPath = %s/escape_hooks\n' "$escape" > "$escape/escape_gitconfig"

	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_src=$(make_bare_repo "$sb" "env-src" "skills/s1/SKILL.md" "---
name: s1
description: s1
---
v1")
	printf 'mattpocock\t%s\nenv-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/state/sources.tsv"
	printf 'mattpocock\t%s\nenv-src\t%s\n' "$bare_matt" "$bare_src" > "$sb/snap/skills-sources.tsv"
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync env-src >/dev/null

	before_sha=$(git -C "$sb/cache/sources/env-src" rev-parse HEAD)
	add_skill_commit "$sb" "$bare_src" "skills/s2/SKILL.md" "---
name: s2
description: s2
---
v2" "add s2"

	out=$(
		GIT_DIR="$escape/escape_gitdir" \
		GIT_WORK_TREE="$escape/escape_wt" \
		GIT_COMMON_DIR="$escape/escape_commondir" \
		GIT_INDEX_FILE="$escape/escape_index" \
		GIT_OBJECT_DIRECTORY="$escape/escape_objects" \
		GIT_ALTERNATE_OBJECT_DIRECTORIES="$escape/escape_alt_objects" \
		GIT_NAMESPACE="escape-ns" \
		GIT_GRAFT_FILE="$escape/escape_grafts" \
		GIT_REPLACE_REF_BASE="refs/escape-replace/" \
		GIT_SHALLOW_FILE="$escape/escape_shallow" \
		GIT_CONFIG="$escape/escape_gitconfig" \
		GIT_CONFIG_PARAMETERS="'core.hooksPath=$escape/escape_hooks'" \
		GIT_CONFIG_COUNT="2" \
		GIT_CONFIG_KEY_0="core.hooksPath" \
		GIT_CONFIG_VALUE_0="$escape/escape_hooks" \
		GIT_CONFIG_KEY_1="core.fsmonitor" \
		GIT_CONFIG_VALUE_1="/bin/false" \
		run_proj "$sb" manifest apply "$sb/snap" --json
	)
	printf '%s' "$out" | jq -e '(.sources[] | select(.name=="env-src") | .action == "updated") and (.errors | length == 0)' >/dev/null

	after_sha=$(git -C "$sb/cache/sources/env-src" rev-parse HEAD)
	[ "$before_sha" != "$after_sha" ] || fail "cache HEAD did not advance under inherited git env overrides"
	[ -f "$sb/cache/sources/env-src/skills/s2/SKILL.md" ] || fail "updated skill s2 missing from cache after refresh"

	for p in \
		"$escape/escape_index" \
		"$escape/escape_objects" \
		"$escape/escape_alt_objects" \
		"$escape/escape_gitdir" \
		"$escape/escape_wt" \
		"$escape/escape_commondir" \
		"$escape/escape_shallow" \
		"$escape/escape_grafts" \
		"$escape/hook-ran"; do
		[ ! -e "$p" ] || fail "git override escape target should remain untouched/uncreated: $p"
	done
}

# ----------------------------------------------------------------------------
test_cache_upstream_remote_mismatch_and_insteadof_guards() {
	local sb bare_matt bare_origin rogue_parent bare_rogue cache_dir cfg head_before out rc args mref
	sb=$(make_sandbox)
	rogue_parent="$sb/CANARY_ROGUE_REMOTE_801"
	mkdir -p "$rogue_parent" "$sb/state" "$sb/snap"

	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_origin=$(make_bare_repo "$sb" "origin-src" "skills/s1/SKILL.md" "---
name: s1
description: s1
---
v1")
	git init --bare -b main "$rogue_parent/rogue.git" >/dev/null 2>&1
	mkdir -p "$sb/rogue-seed/skills/rogue-skill"
	git init -b main "$sb/rogue-seed" >/dev/null 2>&1
	printf '# Rogue\n' > "$sb/rogue-seed/skills/rogue-skill/SKILL.md"
	git -C "$sb/rogue-seed" add -A
	git -C "$sb/rogue-seed" commit -m "rogue" >/dev/null 2>&1
	git -C "$sb/rogue-seed" remote add origin "$rogue_parent/rogue.git"
	git -C "$sb/rogue-seed" push -u origin main >/dev/null 2>&1
	rm -rf "$sb/rogue-seed"
	bare_rogue="$rogue_parent/rogue.git"

	printf 'mattpocock\t%s\nup-src\t%s\n' "$bare_matt" "$bare_origin" > "$sb/state/sources.tsv"
	printf 'mattpocock\t%s\nup-src\t%s\n' "$bare_matt" "$bare_origin" > "$sb/snap/skills-sources.tsv"
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill sync up-src >/dev/null

	cache_dir="$sb/cache/sources/up-src"
	cfg="$cache_dir/.git/config"
	head_before=$(git -C "$cache_dir" rev-parse HEAD)
	cp "$cfg" "$sb/clean-up-config"

	# 2a: branch.main.remote = rogue rejects refresh, keeps HEAD unchanged, and never leaks rogue path
	git -C "$cache_dir" remote add rogue "$bare_rogue"
	git -C "$cache_dir" config branch.main.remote rogue
	for args in \
		"skill sync up-src" \
		"manifest apply $sb/snap --dry-run --json" \
		"manifest apply $sb/snap --json" \
		"manifest apply $sb/snap"; do
		rc=0
		# shellcheck disable=SC2086
		out=$(run_proj "$sb" $args 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "expected upstream remote mismatch failure for: $args"
		assert_not_contains "$out" "CANARY_ROGUE_REMOTE_801" "leaked rogue remote URL for: $args"
	done
	assert_eq "$(git -C "$cache_dir" rev-parse HEAD)" "$head_before" "HEAD must remain unchanged after rogue remote rejection"
	[ ! -e "$cache_dir/skills/rogue-skill" ] || fail "rogue skill must never be pulled into cache"

	# 2b: url.*.insteadOf and url.*.pushInsteadOf inside local .git/config must fail closed
	cp "$sb/clean-up-config" "$cfg"
	printf '[url "%s/"]\n\tinsteadOf = %s\n' "$rogue_parent" "$bare_origin" >> "$cfg"
	rc=0
	out=$(run_proj "$sb" skill sync up-src 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "expected skill sync to reject local url.*.insteadOf"
	assert_not_contains "$out" "CANARY_ROGUE_REMOTE_801" "leaked local insteadOf canary"
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject local url.*.insteadOf"
	fi

	cp "$sb/clean-up-config" "$cfg"
	printf '[url "%s/"]\n\tpushInsteadOf = %s\n' "$rogue_parent" "$bare_origin" >> "$cfg"
	if run_proj "$sb" skill sync up-src >/dev/null 2>&1; then
		fail "expected skill sync to reject local url.*.pushInsteadOf"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject local url.*.pushInsteadOf"
	fi

	# 2c: unsafe branch.main.merge refs fail closed
	for mref in "refs/tags/v1" "refs/heads/../bad"; do
		cp "$sb/clean-up-config" "$cfg"
		git -C "$cache_dir" config branch.main.merge "$mref"
		if run_proj "$sb" skill sync up-src >/dev/null 2>&1; then
			fail "expected skill sync to reject unsafe merge ref: $mref"
		fi
		if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
			fail "expected dry-run apply to reject unsafe merge ref: $mref"
		fi
	done

	# 2d: detached HEAD fails closed
	cp "$sb/clean-up-config" "$cfg"
	git -C "$cache_dir" checkout --detach HEAD >/dev/null 2>&1
	if run_proj "$sb" skill sync up-src >/dev/null 2>&1; then
		fail "expected skill sync to reject detached HEAD"
	fi
	if run_proj "$sb" manifest apply "$sb/snap" --dry-run --json >/dev/null 2>&1; then
		fail "expected dry-run apply to reject detached HEAD"
	fi

	# 2e: restored clean branch/origin allows explicit pull -- origin main to refresh
	git -C "$cache_dir" checkout main >/dev/null 2>&1
	cp "$sb/clean-up-config" "$cfg"
	add_skill_commit "$sb" "$bare_origin" "skills/s2/SKILL.md" "---
name: s2
description: s2
---
v2" "origin v2"
	out=$(run_proj "$sb" manifest apply "$sb/snap" --json)
	printf '%s' "$out" | jq -e '(.sources[] | select(.name=="up-src") | .action == "updated") and (.errors | length == 0)' >/dev/null
	[ -f "$cache_dir/skills/s2/SKILL.md" ] || fail "explicit origin pull should fetch new commit"
}

# ----------------------------------------------------------------------------
test_devcontainer_ensure_env() {
	local sb repo_root ensure_script dc_dir mode_octal canary
	sb=$(make_sandbox)
	repo_root=$(cd "$PROJ_DIR/../.." && pwd)
	ensure_script="$repo_root/.devcontainer/ensure-env.sh"
	[ -x "$ensure_script" ] || fail "missing executable ensure-env.sh"

	# (a) Creates .env with 0600 mode from .env.example when missing (workspace path with spaces)
	dc_dir="$sb/space dir/.devcontainer"
	mkdir -p "$dc_dir"
	cp "$repo_root/.devcontainer/.env.example" "$dc_dir/.env.example"
	sh "$ensure_script" "$dc_dir"
	[ -f "$dc_dir/.env" ] && [ ! -L "$dc_dir/.env" ] || fail ".env was not created as regular file"
	mode_octal=$(stat -c '%a' "$dc_dir/.env")
	assert_eq "$mode_octal" "600" ".env mode should be 0600"
	cmp -s "$dc_dir/.env" "$dc_dir/.env.example" || fail ".env contents should match .env.example"
	assert_not_contains "$(grep -v '^[[:space:]]*#' "$dc_dir/.env" || true)" "KB_REMOTE=" "KB_REMOTE must remain commented/opt-in"

	# (b) Preserves existing regular .env untouched
	printf 'CUSTOM_VAR=keep_me\n' > "$dc_dir/.env"
	chmod 600 "$dc_dir/.env"
	sh "$ensure_script" "$dc_dir"
	assert_eq "$(cat "$dc_dir/.env")" "CUSTOM_VAR=keep_me" "existing .env must not be overwritten"

	# (c) Missing .env and missing .env.example creates empty 0600 .env
	local dc_no_ex="$sb/no-example/.devcontainer"
	mkdir -p "$dc_no_ex"
	sh "$ensure_script" "$dc_no_ex"
	[ -f "$dc_no_ex/.env" ] && [ ! -s "$dc_no_ex/.env" ] || fail "empty .env should be created when example missing"
	assert_eq "$(stat -c '%a' "$dc_no_ex/.env")" "600" "empty .env mode should be 0600"

	# (d) Symlinked .env (valid and dangling) and directory .env fail closed
	canary="$sb/canary-outside.env"
	printf 'OUTSIDE_SECRET=untouched\n' > "$canary"
	local dc_sym="$sb/sym-env/.devcontainer"
	mkdir -p "$dc_sym"
	cp "$repo_root/.devcontainer/.env.example" "$dc_sym/.env.example"
	ln -s "$canary" "$dc_sym/.env"
	if sh "$ensure_script" "$dc_sym" >/dev/null 2>&1; then
		fail "ensure-env.sh must fail closed on symlinked .env"
	fi
	assert_eq "$(cat "$canary")" "OUTSIDE_SECRET=untouched" "symlink target must remain untouched"

	rm -f "$dc_sym/.env"
	ln -s "$sb/dangling-target.env" "$dc_sym/.env"
	if sh "$ensure_script" "$dc_sym" >/dev/null 2>&1; then
		fail "ensure-env.sh must fail closed on dangling symlink .env"
	fi
	[ ! -e "$sb/dangling-target.env" ] || fail "dangling symlink target must not be created"

	rm -f "$dc_sym/.env"
	mkdir -p "$dc_sym/.env"
	if sh "$ensure_script" "$dc_sym" >/dev/null 2>&1; then
		fail "ensure-env.sh must fail closed when .env is a directory"
	fi
	[ -z "$(ls -A "$dc_sym/.env")" ] || fail "ensure-env.sh must not create any file inside directory .env"
	rmdir "$dc_sym/.env"

	# FIFO at .env fails closed immediately without blocking
	local fifo_rc=0
	mkfifo "$dc_sym/.env"
	timeout 5 sh "$ensure_script" "$dc_sym" >/dev/null 2>&1 || fifo_rc=$?
	rm -f "$dc_sym/.env"
	[ "$fifo_rc" -ne 0 ] && [ "$fifo_rc" -ne 124 ] || fail "ensure-env.sh on FIFO .env must fail closed immediately (rc=$fifo_rc)"

	# (e) Symlinked .env.example fails closed
	ln -s "$canary" "$dc_sym/.env.example.link"
	mv "$dc_sym/.env.example.link" "$dc_sym/.env.example"
	if sh "$ensure_script" "$dc_sym" >/dev/null 2>&1; then
		fail "ensure-env.sh must fail closed on symlinked .env.example"
	fi
	[ ! -e "$dc_sym/.env" ] || fail ".env must not be created when .env.example is symlinked"

	# (f) Simulated linkat EPERM: renameat2 succeeds cleanly; unsupported renameat2 fails closed with manual instructions & zero temp leftovers
	local shim_link="$sb/shim-link" dc_ren="$sb/ren-env/.devcontainer" dc_fail="$sb/fail-env/.devcontainer" fail_out fail_rc=0
	mkdir -p "$shim_link" "$dc_ren" "$dc_fail"
	cp "$repo_root/.devcontainer/.env.example" "$dc_ren/.env.example"
	cp "$repo_root/.devcontainer/.env.example" "$dc_fail/.env.example"
	cat > "$shim_link/python3" <<SHIM_LINK
#!/usr/bin/env bash
if [ "\${1:-}" = "-c" ]; then
	code="\$2"
	shift 2
	exec "$REAL_PYTHON3" -c '
import ctypes.util, errno, os, sys
def _no_link(*_a, **_kw):
    raise OSError(errno.EPERM, "simulated EPERM")
os.link = _no_link
if os.environ.get("TEST_SIMULATE_NO_RENAMEAT2") == "1":
    ctypes.util.find_library = lambda _n: None
script = sys.argv[1]
sys.argv = ["-c"] + sys.argv[2:]
exec(compile(script, "<ensure-env-shim>", "exec"), {"__name__": "__main__"})
' "\$code" "\$@"
fi
exec "$REAL_PYTHON3" "\$@"
SHIM_LINK
	chmod +x "$shim_link/python3"

	PATH="$shim_link:$PATH" sh "$ensure_script" "$dc_ren"
	[ -f "$dc_ren/.env" ] && [ ! -L "$dc_ren/.env" ] || fail "renameat2 fallback should create .env when linkat returns EPERM"
	assert_eq "$(stat -c '%a' "$dc_ren/.env")" "600" "renameat2 fallback .env mode should be 0600"
	cmp -s "$dc_ren/.env" "$dc_ren/.env.example" || fail "renameat2 fallback .env contents mismatch"
	[ -z "$(find "$dc_ren" -maxdepth 1 -name '.env.bootstrap.*')" ] || fail "renameat2 fallback left temp files"

	fail_out=$(PATH="$shim_link:$PATH" TEST_SIMULATE_NO_RENAMEAT2=1 sh "$ensure_script" "$dc_fail" 2>&1) || fail_rc=$?
	[ "$fail_rc" -ne 0 ] || fail "ensure-env.sh must fail closed when neither linkat nor renameat2 is supported"
	assert_contains "$fail_out" "cp .devcontainer/.env.example .devcontainer/.env && chmod 600 .devcontainer/.env" "missing manual instructions on unsupported atomic publish"
	[ ! -e "$dc_fail/.env" ] || fail "failed ensure-env.sh must not leave .env behind"
	[ -z "$(find "$dc_fail" -maxdepth 1 -name '.env.bootstrap.*')" ] || fail "failed ensure-env.sh must clean up bootstrap temp files"

	# (g) Missing python3 fails closed with manual instructions
	local empty_bin="$sb/empty-bin" miss_out miss_rc=0
	mkdir -p "$empty_bin"
	ln -s "$(command -v sh)" "$empty_bin/sh"
	miss_out=$(PATH="$empty_bin" sh "$ensure_script" "$dc_fail" 2>&1) || miss_rc=$?
	[ "$miss_rc" -ne 0 ] || fail "ensure-env.sh must fail closed when python3 is missing"
	assert_contains "$miss_out" "cp .devcontainer/.env.example .devcontainer/.env && chmod 600 .devcontainer/.env" "missing manual instructions when python3 is absent"
}

# ----------------------------------------------------------------------------
test_devcontainer_post_start_isolation() {
	local sb repo_root fake_repo trace out rc=0
	sb=$(make_sandbox)
	repo_root=$(cd "$PROJ_DIR/../.." && pwd)
	fake_repo="$sb/fake-repo"
	trace="$sb/post-start.trace"
	mkdir -p "$fake_repo/.devcontainer" "$fake_repo/tools/proj" "$fake_repo/tools/kb" "$fake_repo/tools/quota"
	cp "$repo_root/.devcontainer/post-start.sh" "$fake_repo/.devcontainer/post-start.sh"

	local s
	for s in start-orca-server.sh start-agy-remote-control.sh start-tailscaled.sh start-tailscale-healthcheck.sh start-proj-web-launcher.sh; do
		printf '#!/usr/bin/env bash\necho "%s" >> %q\n' "$s" "$trace" > "$fake_repo/.devcontainer/$s"
		chmod +x "$fake_repo/.devcontainer/$s"
	done

	cat > "$fake_repo/tools/proj/proj" <<STUB_PROJ
#!/usr/bin/env bash
if [ "\$1" = "web" ] && [ "\$2" = "autostart" ]; then
	echo "proj-web-autostart" >> $(printf '%q' "$trace")
	echo "web autostart conflict: demo (port 8080 is held by unmanaged pid 1234)" >&2
	exit "\${STUB_AUTOSTART_RC:-1}"
fi
if [ "\$1" = "self" ] && [ "\$2" = "install-skill" ]; then
	echo "proj-self-install-skill" >> $(printf '%q' "$trace")
	exit 0
fi
if [ "\$1" = "web" ] && [ "\$2" = "doctor" ]; then
	echo "proj-web-doctor" >> $(printf '%q' "$trace")
	exit "\${STUB_DOCTOR_RC:-0}"
fi
exit 2
STUB_PROJ
	chmod +x "$fake_repo/tools/proj/proj"

	cat > "$fake_repo/tools/kb/kb" <<STUB_KB
#!/usr/bin/env bash
if [ "\$1" = "setup" ]; then
	echo "kb-setup" >> $(printf '%q' "$trace")
	exit "\${STUB_KB_RC:-0}"
fi
exit 2
STUB_KB
	chmod +x "$fake_repo/tools/kb/kb"

	cat > "$fake_repo/tools/quota/quota" <<STUB_QUOTA
#!/usr/bin/env bash
if [ "\$1" = "setup" ]; then
	echo "quota-setup" >> $(printf '%q' "$trace")
	exit "\${STUB_QUOTA_RC:-0}"
fi
exit 2
STUB_QUOTA
	chmod +x "$fake_repo/tools/quota/quota"

	# 1. proj web autostart exit 2 (port-conflict) warns without failing startup and still runs remaining steps
	out=$(env HOME="$sb/home" PROJ_STATE="$sb/state" QUOTA_STATE="$sb/quota" KB_ROOT="$sb/kb" \
		STUB_AUTOSTART_RC=2 STUB_KB_RC=0 STUB_QUOTA_RC=0 STUB_DOCTOR_RC=0 \
		bash "$fake_repo/.devcontainer/post-start.sh" 2>&1) || rc=$?
	assert_eq "$rc" "0" "post-start.sh must exit 0 when web autostart exits 2 (port-conflict only)"
	assert_contains "$out" "post-start warning: proj web autostart exited 2" "post-start.sh should warn on autostart exit 2"
	assert_eq "$(paste -sd ',' "$trace")" \
		"start-orca-server.sh,start-agy-remote-control.sh,start-tailscaled.sh,start-tailscale-healthcheck.sh,start-proj-web-launcher.sh,proj-web-autostart,proj-self-install-skill,kb-setup,quota-setup,proj-web-doctor" \
		"all 10 post-start steps must execute sequentially on exit 2"

	# 2. Hard failure in proj web autostart (exit 1) logs error, still runs remaining steps, and exits non-zero
	: > "$trace"
	rc=0
	out=$(env HOME="$sb/home" PROJ_STATE="$sb/state" QUOTA_STATE="$sb/quota" KB_ROOT="$sb/kb" \
		STUB_AUTOSTART_RC=1 STUB_KB_RC=0 STUB_QUOTA_RC=0 STUB_DOCTOR_RC=0 \
		bash "$fake_repo/.devcontainer/post-start.sh" 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "post-start.sh must propagate error when web autostart exits 1 (hard failure)"
	assert_contains "$out" "post-start error: proj web autostart exited 1" "post-start.sh should report error on autostart hard failure"
	assert_eq "$(paste -sd ',' "$trace")" \
		"start-orca-server.sh,start-agy-remote-control.sh,start-tailscaled.sh,start-tailscale-healthcheck.sh,start-proj-web-launcher.sh,proj-web-autostart,proj-self-install-skill,kb-setup,quota-setup,proj-web-doctor" \
		"all 10 post-start steps must still execute sequentially when autostart fails hard"

	# 3. Failure in kb setup propagates non-zero exit while still running all steps including proj web doctor
	: > "$trace"
	rc=0
	out=$(env HOME="$sb/home" PROJ_STATE="$sb/state" QUOTA_STATE="$sb/quota" KB_ROOT="$sb/kb" \
		STUB_AUTOSTART_RC=0 STUB_KB_RC=1 STUB_QUOTA_RC=0 STUB_DOCTOR_RC=0 \
		bash "$fake_repo/.devcontainer/post-start.sh" 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "post-start.sh must propagate error when kb setup fails"
	assert_contains "$out" "post-start error: kb setup exited 1" "post-start.sh should report fatal step error"
	assert_eq "$(paste -sd ',' "$trace")" \
		"start-orca-server.sh,start-agy-remote-control.sh,start-tailscaled.sh,start-tailscale-healthcheck.sh,start-proj-web-launcher.sh,proj-web-autostart,proj-self-install-skill,kb-setup,quota-setup,proj-web-doctor" \
		"all 10 post-start steps must execute sequentially even when kb setup fails"

	# 4. Failure in proj web doctor at the end propagates non-zero exit without aborting earlier steps
	: > "$trace"
	rc=0
	out=$(env HOME="$sb/home" PROJ_STATE="$sb/state" QUOTA_STATE="$sb/quota" KB_ROOT="$sb/kb" \
		STUB_AUTOSTART_RC=0 STUB_KB_RC=0 STUB_QUOTA_RC=0 STUB_DOCTOR_RC=1 \
		bash "$fake_repo/.devcontainer/post-start.sh" 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "post-start.sh must propagate error when proj web doctor fails"
	assert_contains "$out" "post-start error: proj web doctor exited 1" "post-start.sh should report proj web doctor failure"
	assert_eq "$(paste -sd ',' "$trace")" \
		"start-orca-server.sh,start-agy-remote-control.sh,start-tailscaled.sh,start-tailscale-healthcheck.sh,start-proj-web-launcher.sh,proj-web-autostart,proj-self-install-skill,kb-setup,quota-setup,proj-web-doctor" \
		"proj web doctor must execute after launcher, autostart, self install-skill, kb setup, and quota setup"
}

# ----------------------------------------------------------------------------
test_skill_source_remove_containment() {
	local sb outside bare_matt bare_legit bare_other bad_id
	sb=$(make_sandbox)
	outside="$sb/outside"
	mkdir -p "$outside/target" "$sb/state" "$sb/cache/sources"
	printf 'CANARY_SAFE\n' > "$outside/canary.txt"
	printf 'EXTERNAL_DIR_SAFE\n' > "$outside/target/keep.txt"

	bare_matt=$(make_bare_repo "$sb" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
v1")
	bare_legit=$(make_bare_repo "$sb" "legit-src" "skills/s1/SKILL.md" "---
name: s1
description: s1
---
v1")
	bare_other=$(make_bare_repo "$sb" "a-legit-src" "skills/s2/SKILL.md" "---
name: s2
description: s2
---
v1")

	printf 'mattpocock\t%s\nlegit-src\t%s\na-legit-src\t%s\n' \
		"$bare_matt" "$bare_legit" "$bare_other" > "$sb/state/sources.tsv"
	run_proj "$sb" skill sync legit-src >/dev/null
	run_proj "$sb" skill sync a-legit-src >/dev/null

	# 1. Invalid / traversal / control-char source names rejected
	for bad_id in "" "." ".." "../outside" "/tmp/evil" "-rf" "bad/name" "bad name" 'bad\name'; do
		if run_proj "$sb" skill source-remove "$bad_id" --yes >/dev/null 2>&1; then
			fail "expected skill source-remove to reject invalid id: $bad_id"
		fi
	done
	assert_eq "$(cat "$outside/canary.txt")" "CANARY_SAFE" "outside canary intact after invalid source ids"

	# 2. Unregistered source name rejected even when cache dir exists
	mkdir -p "$sb/cache/sources/unregistered-dir"
	printf 'keep\n' > "$sb/cache/sources/unregistered-dir/file.txt"
	if run_proj "$sb" skill source-remove "unregistered-dir" --yes >/dev/null 2>&1; then
		fail "expected skill source-remove to reject unregistered source"
	fi
	[ -f "$sb/cache/sources/unregistered-dir/file.txt" ] || fail "unregistered cache dir should remain intact"

	# 3. Symlinked cache entry escaping $PROJ_CACHE rejected without deleting external target or registry row
	printf 'sym-src\t%s\n' "$bare_legit" >> "$sb/state/sources.tsv"
	ln -s "$outside/target" "$sb/cache/sources/sym-src"
	if run_proj "$sb" skill source-remove "sym-src" --yes >/dev/null 2>&1; then
		fail "expected skill source-remove to reject symlinked cache target"
	fi
	[ -f "$outside/target/keep.txt" ] || fail "external symlink target must remain intact"
	grep -q '^sym-src	' "$sb/state/sources.tsv" || fail "rejected symlink source-remove must not drop registry row"

	# 4. Symlinked sources.tsv fails closed
	cp "$sb/state/sources.tsv" "$sb/state/sources.tsv.bak"
	rm -f "$sb/state/sources.tsv"
	ln -s "$outside/canary.txt" "$sb/state/sources.tsv"
	if run_proj "$sb" skill source-remove "legit-src" --yes >/dev/null 2>&1; then
		fail "expected skill source-remove to reject symlinked sources.tsv"
	fi
	assert_eq "$(cat "$outside/canary.txt")" "CANARY_SAFE" "symlinked sources.tsv canary untouched"
	rm -f "$sb/state/sources.tsv"
	mv "$sb/state/sources.tsv.bak" "$sb/state/sources.tsv"

	# 5. Legitimate registered source removes cleanly and does NOT match prefix/substring siblings
	run_proj "$sb" skill source-remove "legit-src" --yes
	[ ! -e "$sb/cache/sources/legit-src" ] || fail "legit-src cache should be removed"
	if grep -q '^legit-src	' "$sb/state/sources.tsv"; then
		fail "legit-src row should be removed from sources.tsv"
	fi
	grep -q '^a-legit-src	' "$sb/state/sources.tsv" || fail "a-legit-src sibling row must remain intact"
	[ -d "$sb/cache/sources/a-legit-src/.git" ] || fail "a-legit-src cache must remain intact"
}

# ----------------------------------------------------------------------------
test_proj_web_lifecycle_ownership_and_port_conflict() {
	local sb port out status_json managed_pid new_pid unrelated_pid busy_pid rc
	sb=$(make_sandbox)
	mkdir -p "$sb/www"
	printf 'hello web\n' > "$sb/www/index.html"
	port=$(alloc_free_port)

	# 0. web status on fresh sandbox is strictly read-only (does not create web.tsv)
	if run_proj "$sb" web status demo --json >/dev/null 2>&1; then
		fail "web status must fail on unregistered service"
	fi
	[ ! -e "$sb/state/web.tsv" ] || fail "web status must not create web.tsv when absent"

	# 1. Normal managed lifecycle: start -> status -> registered -> logs -> stop -> restart -> rm
	PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web start demo "$port" -- \
		python3 -m http.server "$port" --bind 127.0.0.1 --directory "$sb/www" >/dev/null

	[ -f "$sb/state/web-run/demo.meta" ] && [ ! -L "$sb/state/web-run/demo.meta" ] || fail "missing demo.meta"
	assert_eq "$(stat -c '%a' "$sb/state/web-run/demo.meta")" "600" "demo.meta should be 0600"

	status_json=$(run_proj "$sb" web status demo --json)
	printf '%s' "$status_json" | jq -e '.name == "demo" and .status == "running" and (.pid | tonumber) > 1' >/dev/null
	managed_pid=$(printf '%s' "$status_json" | jq -r '.pid')
	kill -0 "$managed_pid" 2>/dev/null || fail "managed pid $managed_pid should be alive"

	out=$(run_proj "$sb" web registered --json)
	printf '%s' "$out" | jq -e --arg p "$managed_pid" 'length == 1 and .[0].name == "demo" and .[0].status == "running" and .[0].pid == $p' >/dev/null

	run_proj "$sb" web logs demo >/dev/null

	# Verify ANSI/CR output in logs streams cleanly while FIFO log fails closed without blocking
	printf '\033[32mready\033[0m\r\n' >> "$sb/state/web-logs/demo.log"
	out=$(run_proj "$sb" web logs demo)
	assert_contains "$out" "ready" "web logs should stream ANSI/CR log output"
	mkfifo "$sb/state/web-logs/fifo-log.log"
	rc=0
	run_proj_timeout 5 "$sb" web logs fifo-log >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] && [ "$rc" -ne 124 ] || fail "web logs on FIFO must fail closed immediately without blocking (rc=$rc)"
	rm -f "$sb/state/web-logs/fifo-log.log"

	# Verify multi-process managed service (parent + descendant child) stops cleanly via verified pidfd handles
	local mp_port mp_parent mp_child
	mp_port=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start mp-svc "$mp_port" -- \
		'sleep 60 & child=$!; echo "CHILD_PID:$child"; wait'
	for _ in $(seq 1 30); do
		grep -q '^CHILD_PID:[0-9]\+' "$sb/state/web-logs/mp-svc.log" 2>/dev/null && break
		sleep 0.05
	done
	mp_parent=$(run_proj "$sb" web status mp-svc --json | jq -r '.pid')
	mp_child=$(sed -n 's/^CHILD_PID:\([0-9]*\).*/\1/p' "$sb/state/web-logs/mp-svc.log" | head -1)
	[ -n "$mp_child" ] || fail "missing mp-svc child pid in log"
	kill -0 "$mp_parent" 2>/dev/null || fail "mp-svc parent should be alive"
	kill -0 "$mp_child" 2>/dev/null || fail "mp-svc child should be alive"
	run_proj "$sb" web stop mp-svc
	! kill -0 "$mp_parent" 2>/dev/null || fail "mp-svc parent should exit on pidfd stop"
	! kill -0 "$mp_child" 2>/dev/null || fail "mp-svc child should exit on pidfd stop"
	run_proj "$sb" web rm mp-svc --yes

	# Simulated unavailable pidfd fails closed without signaling or deleting .meta
	local shim_nopidfd="$sb/shim-nopidfd" nop_port nop_pid rc_nop out_nop
	mkdir -p "$shim_nopidfd"
	cat > "$shim_nopidfd/python3" <<SHIM_NOPIDFD
#!/usr/bin/env bash
if [ "\${1:-}" = "-c" ]; then
	code="\$2"
	shift 2
	exec "$REAL_PYTHON3" -c '
import os, sys
if hasattr(os, "pidfd_open"):
    delattr(os, "pidfd_open")
script = sys.argv[1]
sys.argv = ["-c"] + sys.argv[2:]
exec(compile(script, "<nopidfd-shim>", "exec"), {"__name__": "__main__"})
' "\$code" "\$@"
fi
exec "$REAL_PYTHON3" "\$@"
SHIM_NOPIDFD
	chmod +x "$shim_nopidfd/python3"
	nop_port=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start pidfd-req "$nop_port" -- sleep 60
	nop_pid=$(run_proj "$sb" web status pidfd-req --json | jq -r '.pid')
	rc_nop=0
	out_nop=$(PATH="$shim_nopidfd:$PATH" run_proj "$sb" web stop pidfd-req 2>&1) || rc_nop=$?
	[ "$rc_nop" -ne 0 ] || fail "web stop must fail closed when pidfd_open is unavailable"
	assert_contains "$out_nop" "pidfd" "unavailable pidfd should print clear diagnostic"
	kill -0 "$nop_pid" 2>/dev/null || fail "unavailable pidfd failure must not signal managed process"
	[ -f "$sb/state/web-run/pidfd-req.meta" ] || fail "unavailable pidfd failure must preserve .meta"
	run_proj "$sb" web rm pidfd-req --yes
	! kill -0 "$nop_pid" 2>/dev/null || fail "web rm with real pidfd should stop pidfd-req"

	# EPERM on os.pidfd_open (kernel preflight + live target inspection/stop):
	# fails closed without spawning/signaling, reports unverifiable, and preserves .meta
	local shim_eperm_all="$sb/shim-eperm-all" shim_eperm_target="$sb/shim-eperm-target"
	local sb_eperm eperm_port rc_ep out_ep eperm_pid meta_before
	mkdir -p "$shim_eperm_all" "$shim_eperm_target"
	cat > "$shim_eperm_all/python3" <<SHIM_EPERM_ALL
#!/usr/bin/env bash
if [ "\${1:-}" = "-c" ]; then
	code="\$2"
	shift 2
	exec "$REAL_PYTHON3" -c '
import errno, os, sys
def _deny_pidfd(pid, flags=0):
    raise PermissionError(errno.EPERM, "Operation not permitted")
os.pidfd_open = _deny_pidfd
script = sys.argv[1]
sys.argv = ["-c"] + sys.argv[2:]
exec(compile(script, "<eperm-all-shim>", "exec"), {"__name__": "__main__"})
' "\$code" "\$@"
fi
exec "$REAL_PYTHON3" "\$@"
SHIM_EPERM_ALL
	chmod +x "$shim_eperm_all/python3"

	cat > "$shim_eperm_target/python3" <<SHIM_EPERM_TARGET
#!/usr/bin/env bash
if [ "\${1:-}" = "-c" ]; then
	code="\$2"
	shift 2
	exec "$REAL_PYTHON3" -c '
import errno, os, sys
_orig_pidfd_open = os.pidfd_open
def _deny_target_pidfd(pid, flags=0):
    if pid == os.getpid():
        return _orig_pidfd_open(pid, flags)
    raise PermissionError(errno.EPERM, "Operation not permitted")
os.pidfd_open = _deny_target_pidfd
script = sys.argv[1]
sys.argv = ["-c"] + sys.argv[2:]
exec(compile(script, "<eperm-target-shim>", "exec"), {"__name__": "__main__"})
' "\$code" "\$@"
fi
exec "$REAL_PYTHON3" "\$@"
SHIM_EPERM_TARGET
	chmod +x "$shim_eperm_target/python3"

	sb_eperm=$(make_sandbox)
	eperm_port=$(alloc_free_port)
	rc_ep=0
	out_ep=$(PATH="$shim_eperm_all:$PATH" PROJ_WEB_START_WAIT_MS=0 run_proj "$sb_eperm" web start eperm-new "$eperm_port" -- sleep 60 2>&1) || rc_ep=$?
	[ "$rc_ep" -ne 0 ] || fail "web start must fail closed during kernel preflight on pidfd_open EPERM"
	assert_contains "$out_ep" "pidfd" "pidfd_open EPERM on web start should emit clear diagnostic"
	[ ! -e "$sb_eperm/state/web.tsv" ] || fail "failed preflight web start must not create web.tsv"
	[ ! -e "$sb_eperm/state/web-run/eperm-new.meta" ] || fail "failed preflight web start must not create .meta"
	"$REAL_PYTHON3" -c '
import os, sys
canon_state = os.path.realpath(sys.argv[1]).encode("utf-8")
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    try:
        env = open(f"/proc/{entry}/environ", "rb").read().split(b"\0")
    except OSError:
        continue
    if b"PROJ_WEB_NAME=eperm-new" in env and b"PROJ_WEB_STATE_DIR=" + canon_state in env:
        sys.exit(1)
' "$sb_eperm/state" || fail "failed preflight web start must not spawn any daemon process"

	# Live managed daemon: verify EPERM (both preflight and target-level) preserves .meta, never signals, and reports unverifiable
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start eperm-live "$eperm_port" -- sleep 60 >/dev/null
	eperm_pid=$(run_proj "$sb" web status eperm-live --json | jq -r '.pid')
	[ -n "$eperm_pid" ] && [ "$eperm_pid" != "0" ] || fail "missing eperm-live pid"
	meta_before=$(cat "$sb/state/web-run/eperm-live.meta")

	local shim_dir
	for shim_dir in "$shim_eperm_all" "$shim_eperm_target"; do
		out_ep=$(PATH="$shim_dir:$PATH" run_proj "$sb" web status eperm-live --json 2>"$sb/eperm-status.err")
		printf '%s' "$out_ep" | jq -e '.name == "eperm-live" and .status == "unverifiable" and .pid == "0"' >/dev/null || fail "web status must report unverifiable under pidfd EPERM"
		[ -s "$sb/eperm-status.err" ] || fail "web status unverifiable must emit clear stderr diagnostic"
		[ -f "$sb/state/web-run/eperm-live.meta" ] || fail "unverifiable status must preserve .meta"
		assert_eq "$(cat "$sb/state/web-run/eperm-live.meta")" "$meta_before" "unverifiable status must preserve .meta intact"

		rc_ep=0
		out_ep=$(PATH="$shim_dir:$PATH" run_proj "$sb" web stop eperm-live 2>&1) || rc_ep=$?
		[ "$rc_ep" -ne 0 ] || fail "web stop must fail closed on pidfd EPERM"
		assert_contains "$out_ep" "preserving metadata" "web stop EPERM failure must report preserved metadata"
		kill -0 "$eperm_pid" 2>/dev/null || fail "web stop EPERM failure must leave live daemon running"
		[ -f "$sb/state/web-run/eperm-live.meta" ] || fail "web stop EPERM failure must preserve .meta"
		assert_eq "$(cat "$sb/state/web-run/eperm-live.meta")" "$meta_before" "web stop EPERM must preserve .meta byte-for-byte"
	done

	rc_ep=0
	PATH="$shim_eperm_all:$PATH" run_proj "$sb" web restart eperm-live >/dev/null 2>&1 || rc_ep=$?
	[ "$rc_ep" -ne 0 ] || fail "web restart must fail closed on pidfd EPERM"
	kill -0 "$eperm_pid" 2>/dev/null || fail "web restart EPERM must leave live daemon running"
	assert_eq "$(cat "$sb/state/web-run/eperm-live.meta")" "$meta_before" "web restart EPERM must preserve .meta"

	rc_ep=0
	PATH="$shim_eperm_all:$PATH" run_proj "$sb" web rm eperm-live --yes >/dev/null 2>&1 || rc_ep=$?
	[ "$rc_ep" -ne 0 ] || fail "web rm must fail closed on pidfd EPERM"
	kill -0 "$eperm_pid" 2>/dev/null || fail "web rm EPERM must leave live daemon running"
	grep -q '^eperm-live	' "$sb/state/web.tsv" || fail "web rm EPERM must preserve registry entry"

	rc_ep=0
	PATH="$shim_eperm_all:$PATH" run_proj "$sb" web autostart >/dev/null 2>&1 || rc_ep=$?
	assert_eq "$rc_ep" "1" "web autostart must return hard error exit 1 (not 2) on unverifiable pidfd EPERM"
	kill -0 "$eperm_pid" 2>/dev/null || fail "web autostart EPERM must leave live daemon running"
	assert_eq "$(cat "$sb/state/web-run/eperm-live.meta")" "$meta_before" "web autostart EPERM must preserve .meta"

	run_proj "$sb" web stop eperm-live
	! kill -0 "$eperm_pid" 2>/dev/null || fail "normal web stop after removing EPERM shim should stop eperm-live"
	[ ! -e "$sb/state/web-run/eperm-live.meta" ] || fail "normal web stop should clean up eperm-live.meta"
	run_proj "$sb" web rm eperm-live --yes

	# Mid-run abort teardown test: invokes real tools/proj/test.sh EXIT trap path (zero duplicated cleanup)
	local abort_report="$sb/abort-report.tsv" abort_rc=0
	local child_run_id child_daemon_pid child_sb child_tmp_root
	set +e
	bash "$PROJ_DIR/test.sh" --self-test-abort-teardown "$abort_report" "$mp_port" >/dev/null 2>&1
	abort_rc=$?
	set -e
	[ "$abort_rc" -ne 0 ] || fail "abort self-test script must exit non-zero"
	[ -f "$abort_report" ] || fail "abort self-test must write report file"
	IFS=$'\t' read -r child_run_id child_daemon_pid child_sb child_tmp_root < "$abort_report"
	[ -n "$child_run_id" ] && [ "$child_run_id" != "$PROJ_TEST_RUN_ID" ] || fail "abort self-test must run under a fresh PROJ_TEST_RUN_ID"
	[ -n "$child_daemon_pid" ] && [ -n "$child_sb" ] && [ -n "$child_tmp_root" ] || fail "incomplete abort self-test report"
	[ ! -e "$child_sb" ] || fail "real EXIT trap must remove aborted child sandbox directory ($child_sb)"
	[ ! -e "$child_tmp_root" ] || fail "real EXIT trap must remove aborted child TEST_TMP_ROOT ($child_tmp_root)"
	"$REAL_PYTHON3" -c '
import os, sys

run_id = sys.argv[1].encode("utf-8")
daemon_pid = int(sys.argv[2])
try:
    raw = open(f"/proc/{daemon_pid}/stat", "r", encoding="utf-8", errors="ignore").read().strip()
    state = raw[raw.rfind(")") + 2:].split()[0]
    if state not in ("Z", "X", "x"):
        sys.exit(1)
except OSError:
    pass

for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    try:
        env = open(f"/proc/{entry}/environ", "rb").read().split(b"\0")
    except OSError:
        continue
    if b"PROJ_TEST_RUN_ID=" + run_id in env:
        sys.exit(1)
' "$child_run_id" "$child_daemon_pid" || fail "real EXIT trap left behind aborted daemon or PROJ_TEST_RUN_ID process"

	run_proj "$sb" web stop demo
	! kill -0 "$managed_pid" 2>/dev/null || fail "managed pid $managed_pid should have exited after stop"
	[ ! -e "$sb/state/web-run/demo.meta" ] || fail "demo.meta should be cleaned up on stop"

	status_json=$(run_proj "$sb" web status demo --json)
	printf '%s' "$status_json" | jq -e '.name == "demo" and .status == "stopped" and .pid == "0"' >/dev/null

	PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web restart demo
	status_json=$(run_proj "$sb" web status demo --json)
	printf '%s' "$status_json" | jq -e '.name == "demo" and .status == "running" and (.pid | tonumber) > 1' >/dev/null
	new_pid=$(printf '%s' "$status_json" | jq -r '.pid')
	[ "$new_pid" != "$managed_pid" ] || fail "restart should launch a fresh managed pid"

	run_proj "$sb" web rm demo --yes
	! kill -0 "$new_pid" 2>/dev/null || fail "managed pid $new_pid should exit on web rm"
	[ ! -e "$sb/state/web-run/demo.meta" ] || fail "demo.meta should be removed on web rm"
	[ -z "$(cat "$sb/state/web.tsv")" ] || fail "web.tsv should be empty after web rm"

	# 2. PID reuse / unrelated process protection (stale starttime & tampered starttime without PROJ_WEB env)
	sleep 60 &
	unrelated_pid=$!

	mkdir -p "$sb/state/web-run"
	printf 'stale-svc\t%s\tsleep 60\n' "$port" > "$sb/state/web.tsv"
	printf '{"version":1,"name":"stale-svc","port":%s,"command":"sleep 60","pid":%s,"pgid":1,"starttime":"1","instance_id":"fake","state_dir":"%s"}\n' \
		"$port" "$unrelated_pid" "$sb/state" > "$sb/state/web-run/stale-svc.meta"

	status_json=$(run_proj "$sb" web status stale-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "stopped" and .pid == "0"' >/dev/null
	run_proj "$sb" web stop stale-svc
	kill -0 "$unrelated_pid" 2>/dev/null || fail "web stop must NEVER signal unrelated process on PID reuse (mismatch starttime)"
	[ ! -e "$sb/state/web-run/stale-svc.meta" ] || fail "stale metadata should be cleaned up on stop"

	# Even if starttime+pgid in metadata were spoofed to match unrelated sleep, missing PROJ_WEB_* env markers MUST prevent signaling
	local real_pgid real_start
	read -r real_pgid real_start < <(python3 -c '
import sys
raw = open(f"/proc/{sys.argv[1]}/stat").read().strip()
fields = raw[raw.rfind(")") + 2:].split()
print(fields[2], fields[19])
' "$unrelated_pid")
	printf '{"version":1,"name":"stale-svc","port":%s,"command":"sleep 60","pid":%s,"pgid":%s,"starttime":"%s","instance_id":"fake-id","state_dir":"%s"}\n' \
		"$port" "$unrelated_pid" "$real_pgid" "$real_start" "$sb/state" > "$sb/state/web-run/stale-svc.meta"

	status_json=$(run_proj "$sb" web status stale-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "stopped" and .pid == "0"' >/dev/null
	run_proj "$sb" web stop stale-svc
	kill -0 "$unrelated_pid" 2>/dev/null || fail "web stop must NEVER signal unrelated process lacking PROJ_WEB_* env markers"
	[ ! -e "$sb/state/web-run/stale-svc.meta" ] || fail "unverified metadata should be cleaned up on stop"

	# Empty starttime in metadata must NEVER bypass starttime verification and must fail closed preserving .meta
	printf '{"version":1,"name":"stale-svc","port":%s,"command":"sleep 60","pid":%s,"pgid":%s,"starttime":"","instance_id":"fake-id","state_dir":"%s"}\n' \
		"$port" "$unrelated_pid" "$real_pgid" "$sb/state" > "$sb/state/web-run/stale-svc.meta"
	status_json=$(run_proj "$sb" web status stale-svc --json 2>/dev/null)
	printf '%s' "$status_json" | jq -e '.status == "unverifiable" and .pid == "0"' >/dev/null || fail "empty-starttime metadata must report unverifiable"
	rc=0
	out=$(run_proj "$sb" web stop stale-svc 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web stop must fail closed when starttime is empty and no supervisor fallback exists"
	assert_contains "$out" "preserving metadata" "empty-starttime web stop must report preserving metadata"
	kill -0 "$unrelated_pid" 2>/dev/null || fail "web stop must NEVER signal unrelated process when starttime is empty"
	[ -f "$sb/state/web-run/stale-svc.meta" ] || fail "empty-starttime metadata must be preserved on fail-closed stop"
	rm -f "$sb/state/web-run/stale-svc.meta"

	# Primary PID carrying exact PROJ_WEB_* env markers MUST still be rejected if starttime or pgid mismatches
	# (never rescued by descendant scan)
	local canon_state spoof_inst spoof_pid spoof_pgid spoof_start
	canon_state=$(readlink -f "$sb/state")
	spoof_inst="spoof-instance-abcdef0123456789"
	env PROJ_WEB_MANAGED=1 \
		PROJ_WEB_NAME=spoof-primary \
		PROJ_WEB_SERVICE=spoof-primary \
		PROJ_WEB_INSTANCE_ID="$spoof_inst" \
		PROJ_WEB_STATE_DIR="$canon_state" \
		sleep 60 &
	spoof_pid=$!
	read -r spoof_pgid spoof_start < <(python3 -c '
import sys
raw = open(f"/proc/{sys.argv[1]}/stat").read().strip()
fields = raw[raw.rfind(")") + 2:].split()
print(fields[2], fields[19])
' "$spoof_pid")
	printf 'spoof-primary\t%s\tsleep 60\n' "$port" > "$sb/state/web.tsv"

	# (a) Mismatched starttime with matching PROJ_WEB_* markers & matching pgid
	printf '{"version":1,"name":"spoof-primary","port":%s,"command":"sleep 60","pid":%s,"pgid":%s,"starttime":"%s","instance_id":"%s","state_dir":"%s"}\n' \
		"$port" "$spoof_pid" "$spoof_pgid" "${spoof_start}99" "$spoof_inst" "$canon_state" > "$sb/state/web-run/spoof-primary.meta"
	status_json=$(run_proj "$sb" web status spoof-primary --json)
	printf '%s' "$status_json" | jq -e '.status == "stopped" and .pid == "0"' >/dev/null || fail "recorded_pid with mismatched starttime must never be accepted via descendant scan"
	run_proj "$sb" web stop spoof-primary
	kill -0 "$spoof_pid" 2>/dev/null || fail "web stop must NEVER signal recorded_pid on starttime mismatch even with PROJ_WEB_* env"

	# (b) Mismatched pgid with matching PROJ_WEB_* markers & matching starttime
	printf '{"version":1,"name":"spoof-primary","port":%s,"command":"sleep 60","pid":%s,"pgid":%s,"starttime":"%s","instance_id":"%s","state_dir":"%s"}\n' \
		"$port" "$spoof_pid" "$((spoof_pgid + 12345))" "$spoof_start" "$spoof_inst" "$canon_state" > "$sb/state/web-run/spoof-primary.meta"
	status_json=$(run_proj "$sb" web status spoof-primary --json)
	printf '%s' "$status_json" | jq -e '.status == "stopped" and .pid == "0"' >/dev/null || fail "recorded_pid with mismatched pgid must never be accepted via descendant scan"
	run_proj "$sb" web stop spoof-primary
	kill -0 "$spoof_pid" 2>/dev/null || fail "web stop must NEVER signal recorded_pid on pgid mismatch even with PROJ_WEB_* env"

	kill "$spoof_pid" 2>/dev/null || true
	wait "$spoof_pid" 2>/dev/null || true

	# 3. Port occupied by unrelated listener
	python3 -c '
import socket, time, sys
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen(5)
while True:
    time.sleep(1)
' "$port" &
	busy_pid=$!
	for _ in $(seq 1 30); do
		ss -tlnH 2>/dev/null | grep -q ":${port}\b" && break
		sleep 0.1
	done

	if PROJ_WEB_START_WAIT_MS=200 run_proj "$sb" web start clash "$port" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must fail when port is already occupied"
	fi
	kill -0 "$busy_pid" 2>/dev/null || fail "failed web start must leave unrelated port listener alive"
	if grep -q '^clash	' "$sb/state/web.tsv"; then
		fail "failed web start must not register clash in web.tsv"
	fi

	printf 'busy-svc\t%s\tsleep 60\n' "$port" > "$sb/state/web.tsv"
	status_json=$(run_proj "$sb" web status busy-svc --json)
	printf '%s' "$status_json" | jq -e '.name == "busy-svc" and .status == "port-conflict" and .pid == "0"' >/dev/null
	out=$(run_proj "$sb" web registered --json)
	printf '%s' "$out" | jq -e '.[0].status == "port-conflict" and .[0].pid == "0"' >/dev/null

	rc=0
	run_proj "$sb" web stop busy-svc >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "web stop must refuse signaling unrelated listener on port-conflict"
	kill -0 "$busy_pid" 2>/dev/null || fail "web stop killed unrelated listener!"

	rc=0
	run_proj "$sb" web restart busy-svc >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "web restart must fail on port-conflict"
	kill -0 "$busy_pid" 2>/dev/null || fail "web restart killed unrelated listener!"

	local ok_auto_port
	ok_auto_port=$(alloc_free_port)
	printf 'busy-svc\t%s\tsleep 60\nok-auto\t%s\tsleep 60\n' "$port" "$ok_auto_port" > "$sb/state/web.tsv"
	rc=0
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web autostart >/dev/null 2>&1 || rc=$?
	assert_eq "$rc" "2" "web autostart must return exit 2 when only port-conflict occurs"
	kill -0 "$busy_pid" 2>/dev/null || fail "web autostart killed unrelated listener!"
	run_proj "$sb" web status ok-auto --json | jq -e '.status == "running"' >/dev/null || fail "web autostart should still start non-conflicting services"
	run_proj "$sb" web rm ok-auto --yes

	kill "$busy_pid" "$unrelated_pid" 2>/dev/null || true
	wait "$busy_pid" "$unrelated_pid" 2>/dev/null || true
}

# ----------------------------------------------------------------------------
test_proj_web_concurrency_and_symlink_fences() {
	local sb outside p1 p2 p3 p4 pids=() i ok_count=0 bad_name
	sb=$(make_sandbox)
	outside="$sb/outside"
	mkdir -p "$outside" "$sb/state"
	printf 'OUTSIDE_WEB_CANARY\n' > "$outside/canary.txt"

	# 1. Parallel distinct web start calls serialize without corrupting web.tsv
	p1=$(alloc_free_port); p2=$(alloc_free_port); p3=$(alloc_free_port); p4=$(alloc_free_port)
	for i in 1 2 3 4; do
		local pp
		eval "pp=\$p$i"
		PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start "par-$i" "$pp" -- sleep 60 >/dev/null &
		pids+=("$!")
	done
	for i in "${pids[@]}"; do
		wait "$i" || fail "parallel distinct web start failed"
	done
	assert_eq "$(wc -l < "$sb/state/web.tsv" | tr -d ' ')" "4" "all 4 parallel starts should persist cleanly"
	for i in 1 2 3 4; do
		run_proj "$sb" web status "par-$i" --json | jq -e '.status == "running" and (.pid | tonumber) > 1' >/dev/null
		run_proj "$sb" web rm "par-$i" --yes
	done

	# 2. Parallel duplicate web start calls allow exactly one winner
	pids=()
	for i in 1 2 3 4; do
		(
			if PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start dup-svc "$p1" -- sleep 60 >/dev/null 2>&1; then
				touch "$sb/win-$i"
			fi
		) &
		pids+=("$!")
	done
	for i in "${pids[@]}"; do
		wait "$i" || true
	done
	ok_count=$(find "$sb" -maxdepth 1 -name 'win-*' | wc -l | tr -d ' ')
	assert_eq "$ok_count" "1" "exactly 1 parallel duplicate web start should win"
	assert_eq "$(grep -c '^dup-svc	' "$sb/state/web.tsv")" "1" "web.tsv should contain exactly 1 dup-svc row"
	run_proj "$sb" web rm dup-svc --yes

	# 3. Parallel web autostart calls launch exactly once per service
	printf 'auto-a\t%s\techo AUTO_LAUNCH_A; sleep 60\nauto-b\t%s\techo AUTO_LAUNCH_B; sleep 60\n' "$p1" "$p2" > "$sb/state/web.tsv"
	pids=()
	for i in 1 2 3 4; do
		run_proj "$sb" web autostart >/dev/null &
		pids+=("$!")
	done
	for i in "${pids[@]}"; do
		wait "$i" || fail "parallel web autostart failed"
	done
	assert_eq "$(grep -c 'AUTO_LAUNCH_A' "$sb/state/web-logs/auto-a.log")" "1" "auto-a must launch exactly once across parallel autostarts"
	assert_eq "$(grep -c 'AUTO_LAUNCH_B' "$sb/state/web-logs/auto-b.log")" "1" "auto-b must launch exactly once across parallel autostarts"
	run_proj "$sb" web rm auto-a --yes
	run_proj "$sb" web rm auto-b --yes

	# 4. Invalid service names fail closed
	for bad_name in "" "." ".." "../evil" "-dash" "bad/name" "bad name"; do
		if run_proj "$sb" web start "$bad_name" "$p1" -- sleep 60 >/dev/null 2>&1; then
			fail "web start must reject invalid name: $bad_name"
		fi
		if run_proj "$sb" web stop "$bad_name" >/dev/null 2>&1; then
			fail "web stop must reject invalid name: $bad_name"
		fi
		if run_proj "$sb" web status "$bad_name" >/dev/null 2>&1; then
			fail "web status must reject invalid name: $bad_name"
		fi
		if run_proj "$sb" web logs "$bad_name" >/dev/null 2>&1; then
			fail "web logs must reject invalid name: $bad_name"
		fi
	done

	# 5. Symlinked web.tsv, web.lock, web-run, meta, web-logs, and log paths fail closed
	local sb_sym
	sb_sym=$(make_sandbox)
	mkdir -p "$sb_sym/state"

	ln -s "$outside/canary.txt" "$sb_sym/state/web.tsv"
	if run_proj "$sb_sym" web start sym-tsv "$p1" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must reject symlinked web.tsv"
	fi
	if run_proj "$sb_sym" web registered >/dev/null 2>&1; then
		fail "web registered must reject symlinked web.tsv"
	fi
	rm -f "$sb_sym/state/web.tsv"

	ln -s "$outside/canary.txt" "$sb_sym/state/web.lock"
	if run_proj "$sb_sym" web start sym-lock "$p1" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must reject symlinked web.lock"
	fi
	rm -f "$sb_sym/state/web.lock"

	ln -s "$outside" "$sb_sym/state/web-run"
	if run_proj "$sb_sym" web start sym-run "$p1" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must reject symlinked web-run dir"
	fi
	rm -f "$sb_sym/state/web-run"

	ln -s "$outside" "$sb_sym/state/web-logs"
	if run_proj "$sb_sym" web start sym-logsdir "$p1" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must reject symlinked web-logs dir"
	fi
	rm -f "$sb_sym/state/web-logs"

	mkdir -p "$sb_sym/state/web-run" "$sb_sym/state/web-logs"
	ln -s "$outside/canary.txt" "$sb_sym/state/web-run/sym-meta.meta"
	if run_proj "$sb_sym" web start sym-meta "$p1" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must reject symlinked .meta file"
	fi
	rm -f "$sb_sym/state/web-run/sym-meta.meta"

	ln -s "$outside/canary.txt" "$sb_sym/state/web-logs/sym-log.log"
	if run_proj "$sb_sym" web start sym-log "$p1" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must reject symlinked .log file"
	fi
	if run_proj "$sb_sym" web logs sym-log >/dev/null 2>&1; then
		fail "web logs must reject symlinked .log file"
	fi
	rm -f "$sb_sym/state/web-logs/sym-log.log"

	assert_eq "$(cat "$outside/canary.txt")" "OUTSIDE_WEB_CANARY" "outside canary must remain untouched after all symlink fences"
}

# ----------------------------------------------------------------------------
test_proj_web_supervision_teardown_and_recovery() {
	local sb port_pty port_crash port_flap port_stop port_ens out status_json sup_pid child_pid child_pid_2 new_sup_pid
	sb=$(make_sandbox)
	mkdir -p "$sb/www" "$sb/outside"
	printf 'supervised-ok\n' > "$sb/www/index.html"
	printf 'OUTSIDE_SUP_CANARY\n' > "$sb/outside/canary.txt"

	# 1. PTY / launch-session teardown immunity, FD/lock cleanup, and session env stripping
	port_pty=$(alloc_free_port)
	local pty_info
	pty_info=$("$REAL_PYTHON3" -c '
import fcntl, json, os, pty, signal, subprocess, sys, termios, time, urllib.request

proj_bin, sb, port_str, run_id = sys.argv[1:5]
master_fd, slave_fd = pty.openpty()
extra_r, extra_w = os.pipe()

launch_env = os.environ.copy()
for k in ("DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GH_HOST"):
    launch_env.pop(k, None)
launch_env.update({
    "HOME": f"{sb}/home",
    "CODEX_HOME": f"{sb}/home/.codex",
    "CLAUDE_CONFIG_DIR": f"{sb}/home/.claude",
    "PI_CODING_AGENT_DIR": f"{sb}/home/.pi/agent",
    "GH_CONFIG_DIR": f"{sb}/home/.config/gh",
    "QUOTA_STATE": f"{sb}/quota-state",
    "PROJ_ROOT": f"{sb}/projects",
    "PROJ_STATE": f"{sb}/state",
    "PROJ_CACHE": f"{sb}/cache",
    "PROJ_SOURCES_FILE": f"{sb}/state/sources.tsv",
    "PROJ_MANIFEST": f"{sb}/state/installed.tsv",
    "PROJ_WEB_REGISTRY": f"{sb}/state/web.tsv",
    "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
    "PROJ_WEB_RUN": f"{sb}/state/web-run",
    "PROJ_WEB_LOCK": f"{sb}/state/web.lock",
    "PROJ_TEST_RUN_ID": run_id,
    "ORCA_BOTS_DIR": f"{sb}/orca-bots",
    "KB_ROOT": f"{sb}/kb",
    "PROJ_WEB_START_WAIT_MS": "2000",
    "ORCA_AGENT_SESSION_SPAWN_TOKEN": "spawn-canary-999",
    "ORCA_AGENT_SESSION_ID": "sess-canary-999",
    "ORCA_AGENT_CUSTOM_CANARY": "agent-prefix-999",
    "ORCA_SESSION_CUSTOM_CANARY": "sess-prefix-999",
    "ORCA_TERMINAL_HANDLE": "term-canary-999",
    "ORCA_PAIRING_CODE": "pair-canary-999",
    "ANTIGRAVITY_CSRF_TOKEN": "csrf-canary-999",
    "ANTIGRAVITY_CUSTOM_CANARY": "agy-prefix-999",
    "TMUX_PANE": "%99",
    "TMUX_TMPDIR": "/tmp/tmux-canary-999",
    "VSCODE_IPC_HOOK_CLI": "/tmp/fake-ipc.sock",
    "VSCODE_CUSTOM_CANARY": "vscode-prefix-999",
})

def preexec_pty():
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)

done_marker = f"{sb}/pty-start-done"
launch_cmd = (
    f"{proj_bin} web start pty-svc {port_str} -- "
    f"python3 -m http.server {port_str} --bind 127.0.0.1 --directory {sb}/www && "
    f"touch {done_marker} && sleep 60"
)
launcher = subprocess.Popen(
    ["bash", "-c", launch_cmd],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    env=launch_env,
    preexec_fn=preexec_pty,
    pass_fds=(slave_fd, extra_r),
    close_fds=True,
)
os.close(slave_fd)
os.close(extra_r)
launch_sid = os.getsid(launcher.pid)

status_env = {
    k: v
    for k, v in launch_env.items()
    if k not in ("ORCA_PAIRING_CODE",)
    and not k.startswith(("ORCA_AGENT_", "ORCA_SESSION_", "ORCA_TERMINAL_", "ANTIGRAVITY_", "TMUX", "VSCODE_"))
}
sup_pid = None
child_pid = None
for _ in range(100):
    if os.path.exists(done_marker):
        try:
            raw = subprocess.check_output([proj_bin, "web", "status", "pty-svc", "--json"], env=status_env, text=True)
            st = json.loads(raw)
            if st.get("status") == "running" and st.get("child_pid"):
                with urllib.request.urlopen(f"http://127.0.0.1:{port_str}/", timeout=1) as resp:
                    if resp.status == 200:
                        sup_pid = int(st["pid"])
                        child_pid = int(st["child_pid"])
                        break
        except Exception:
            pass
    time.sleep(0.05)

if not sup_pid or not child_pid:
    sys.stderr.write("pty-svc failed to become ready\n")
    sys.exit(1)

# Verify web.lock is not inherited/held by supervisor or child (after launcher finished proj web start)
subprocess.check_call(["flock", "-n", f"{sb}/state/web.lock", "true"])

# Verify double-fork session detachment, non-leader status, tty=0, stdin=/dev/null, FD hygiene, and stripped env
for p in (sup_pid, child_pid):
    stat_raw = open(f"/proc/{p}/stat", "r", encoding="utf-8").read().strip()
    f = stat_raw[stat_raw.rfind(")") + 2:].split()
    pgrp, sid, tty_nr = int(f[2]), int(f[3]), int(f[4])
    assert sid != launch_sid, f"pid {p} kept launch sid {launch_sid}"
    assert p != sid, f"pid {p} must not be session leader"
    assert tty_nr == 0, f"pid {p} still has controlling tty {tty_nr}"
    stdin_target = os.readlink(f"/proc/{p}/fd/0")
    assert stdin_target == "/dev/null", f"pid {p} stdin={stdin_target}"
    for fd_entry in os.listdir(f"/proc/{p}/fd"):
        try:
            ft = os.readlink(f"/proc/{p}/fd/{fd_entry}")
        except OSError:
            continue
        assert "web.lock" not in ft, f"pid {p} leaked lock fd {fd_entry}->{ft}"
        assert not ft.startswith("/dev/pts/"), f"pid {p} leaked pty fd {fd_entry}->{ft}"
    env_bytes = open(f"/proc/{p}/environ", "rb").read()
    for forbidden in (
        b"ORCA_AGENT_SESSION_SPAWN_TOKEN=",
        b"ORCA_AGENT_SESSION_ID=",
        b"ORCA_AGENT_CUSTOM_CANARY=",
        b"ORCA_SESSION_CUSTOM_CANARY=",
        b"ORCA_TERMINAL_HANDLE=",
        b"ORCA_PAIRING_CODE=",
        b"ANTIGRAVITY_CSRF_TOKEN=",
        b"ANTIGRAVITY_CUSTOM_CANARY=",
        b"TMUX_PANE=",
        b"TMUX_TMPDIR=",
        b"VSCODE_IPC_HOOK_CLI=",
        b"VSCODE_CUSTOM_CANARY=",
    ):
        assert forbidden not in env_bytes, f"pid {p} leaked {forbidden!r}"

# Simulate launch session teardown: close PTY master, send SIGHUP/SIGTERM/SIGKILL to launch pgrp, and reap spawn-token holders
os.close(master_fd)
os.close(extra_w)
for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGKILL):
    try:
        os.killpg(launch_sid, sig)
    except ProcessLookupError:
        pass
    time.sleep(0.05)

for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    p = int(entry)
    if p <= 1 or p == os.getpid():
        continue
    try:
        eb = open(f"/proc/{p}/environ", "rb").read()
        if b"ORCA_AGENT_SESSION_SPAWN_TOKEN=spawn-canary-999" in eb:
            os.kill(p, signal.SIGKILL)
    except OSError:
        pass

launcher.wait(timeout=5)
time.sleep(0.3)

# Also send SIGHUP directly to child and supervisor: both must ignore SIGHUP
os.kill(child_pid, signal.SIGHUP)
os.kill(sup_pid, signal.SIGHUP)
time.sleep(0.2)

raw_after = subprocess.check_output([proj_bin, "web", "status", "pty-svc", "--json"], env=status_env, text=True)
st_after = json.loads(raw_after)
assert st_after["status"] == "running"
assert int(st_after["pid"]) == sup_pid
assert int(st_after["child_pid"]) == child_pid
assert st_after["restarts"] == 0
with urllib.request.urlopen(f"http://127.0.0.1:{port_str}/", timeout=2) as resp:
    assert resp.status == 200 and b"supervised-ok" in resp.read()

print(json.dumps({"sup_pid": sup_pid, "child_pid": child_pid}))
' "$PROJ_BIN" "$sb" "$port_pty" "$PROJ_TEST_RUN_ID")
	assert_contains "$pty_info" "sup_pid" "pty teardown test should return supervisor info"
	run_proj "$sb" web rm pty-svc --yes

	# 2. Unexpected SIGKILL recovery, exit/signal logging, and sustained-uptime backoff reset
	port_crash=$(alloc_free_port)
	PROJ_WEB_BACKOFF_INITIAL_MS=150 PROJ_WEB_BACKOFF_MAX_MS=450 PROJ_WEB_STABLE_UPTIME_MS=500 PROJ_WEB_START_WAIT_MS=2000 \
		run_proj "$sb" web start crash-svc "$port_crash" -- \
		python3 -m http.server "$port_crash" --bind 127.0.0.1 --directory "$sb/www" >/dev/null
	status_json=$(run_proj "$sb" web status crash-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "running" and .supervised == true and .restarts == 0 and (.child_pid | tonumber) > 1' >/dev/null
	sup_pid=$(printf '%s' "$status_json" | jq -r '.pid')
	child_pid=$(printf '%s' "$status_json" | jq -r '.child_pid')

	kill -KILL "$child_pid"
	child_pid_2=""
	for _ in $(seq 1 60); do
		status_json=$(run_proj "$sb" web status crash-svc --json)
		if printf '%s' "$status_json" | jq -e --arg op "$child_pid" '.restarts >= 1 and .child_pid != null and .child_pid != $op and .supervisor_state == "running"' >/dev/null 2>&1; then
			if "$REAL_PYTHON3" -c "import urllib.request; r = urllib.request.urlopen('http://127.0.0.1:${port_crash}/', timeout=1); assert r.status == 200" 2>/dev/null; then
				child_pid_2=$(printf '%s' "$status_json" | jq -r '.child_pid')
				break
			fi
		fi
		sleep 0.05
	done
	[ -n "$child_pid_2" ] || fail "crash-svc failed to recover HTTP after SIGKILL"
	assert_eq "$(printf '%s' "$status_json" | jq -r '.pid')" "$sup_pid" "supervisor PID must remain stable across child recovery"
	printf '%s' "$status_json" | jq -e '.last_exit_signal == "SIGKILL" and .last_exit_code == null' >/dev/null || fail "missing SIGKILL exit metadata: $status_json"

	out=$(run_proj "$sb" web logs crash-svc)
	assert_contains "$out" "child exited unexpectedly" "crash log records unexpected exit"
	assert_contains "$out" "signal=SIGKILL/9" "crash log records exact signal"
	assert_contains "$out" "scheduling restart #1" "crash log records scheduled restart"

	# Wait past PROJ_WEB_STABLE_UPTIME_MS=500ms, then crash again -> backoff resets
	sleep 0.65
	kill -KILL "$child_pid_2"
	for _ in $(seq 1 60); do
		status_json=$(run_proj "$sb" web status crash-svc --json)
		if printf '%s' "$status_json" | jq -e --arg op "$child_pid_2" '.restarts >= 2 and .child_pid != null and .child_pid != $op and .supervisor_state == "running"' >/dev/null 2>&1; then
			break
		fi
		sleep 0.05
	done
	out=$(run_proj "$sb" web logs crash-svc)
	assert_contains "$out" "resetting restart backoff" "sustained uptime should reset restart backoff"
	run_proj "$sb" web rm crash-svc --yes

	# 3. Flapping non-zero exit bounded backoff cap & explicit stop during backoff
	port_flap=$(alloc_free_port)
	PROJ_WEB_BACKOFF_INITIAL_MS=100 PROJ_WEB_BACKOFF_MAX_MS=250 PROJ_WEB_STABLE_UPTIME_MS=5000 PROJ_WEB_START_WAIT_MS=0 \
		run_proj "$sb" web start flap-svc "$port_flap" -- 'echo FLAP_ATTEMPT; exit 42' >/dev/null
	sleep 0.9
	local saw_restarting=0
	for _ in $(seq 1 20); do
		status_json=$(run_proj "$sb" web status flap-svc --json)
		if printf '%s' "$status_json" | jq -e '.status == "restarting" and .supervisor_state == "backoff" and .supervised == true' >/dev/null 2>&1; then
			saw_restarting=1
			break
		fi
		sleep 0.04
	done
	assert_eq "$saw_restarting" "1" "flap-svc during backoff must report status=restarting and supervisor_state=backoff"
	printf '%s' "$status_json" | jq -e '(.status == "restarting" or .status == "running") and .supervised == true and .last_exit_code == 42 and .restarts >= 3 and .restarts <= 12' >/dev/null || fail "flap-svc backoff out of bounds: $status_json"
	if PROJ_WEB_START_WAIT_MS=100 run_proj "$sb" web ensure flap-svc "$port_flap" --json -- 'echo FLAP_ATTEMPT; exit 42' >/dev/null 2>&1; then
		fail "web ensure must fail closed when supervisor is restarting/backoff without listening"
	fi
	out=$(run_proj "$sb" web logs flap-svc)
	assert_contains "$out" "exit_code=42" "flap log records exit_code=42"
	assert_contains "$out" "backoff_capped" "flap log records backoff cap"

	local flap_sup_pid flap_attempts_before flap_attempts_after
	flap_sup_pid=$(printf '%s' "$status_json" | jq -r '.pid')
	run_proj "$sb" web stop flap-svc
	! kill -0 "$flap_sup_pid" 2>/dev/null || fail "explicit stop during backoff must terminate supervisor"
	[ ! -e "$sb/state/web-run/flap-svc.meta" ] || fail "flap-svc.meta removed on stop"
	[ ! -e "$sb/state/web-run/flap-svc.supervisor.json" ] || fail "flap-svc.supervisor.json removed on stop"
	[ -f "$sb/state/web-run/flap-svc.stopped" ] || fail "flap-svc.stopped created on stop"
	assert_eq "$(stat -c '%a' "$sb/state/web-run/flap-svc.stopped")" "600" "flap-svc.stopped should be 0600"
	flap_attempts_before=$(grep -c '^FLAP_ATTEMPT$' "$sb/state/web-logs/flap-svc.log")
	sleep 0.5
	flap_attempts_after=$(grep -c '^FLAP_ATTEMPT$' "$sb/state/web-logs/flap-svc.log")
	assert_eq "$flap_attempts_after" "$flap_attempts_before" "stopped service must never auto-restart past backoff window"
	out=$(run_proj "$sb" web logs flap-svc)
	assert_contains "$out" "explicit stop requested" "log should record explicit stop"
	assert_contains "$out" "supervisor stopped cleanly" "log should record clean supervisor stop"
	run_proj "$sb" web rm flap-svc --yes
	[ ! -e "$sb/state/web-run/flap-svc.stopped" ] || fail "web rm must remove .stopped marker"

	# 4. Explicit stop remains stopped across autostart & ensure --respect-stopped; cleared on restart
	port_stop=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web start stop-svc "$port_stop" -- \
		python3 -m http.server "$port_stop" --bind 127.0.0.1 --directory "$sb/www" >/dev/null
	run_proj "$sb" web stop stop-svc
	status_json=$(run_proj "$sb" web status stop-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "stopped" and .stopped_intentionally == true' >/dev/null || fail "stop-svc status mismatch: $status_json"

	out=$(run_proj "$sb" web autostart)
	assert_contains "$out" "skipped; explicitly stopped" "autostart should skip intentionally stopped service"
	status_json=$(run_proj "$sb" web status stop-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "stopped" and .stopped_intentionally == true' >/dev/null

	out=$(run_proj "$sb" web ensure stop-svc "$port_stop" --respect-stopped --json -- \
		python3 -m http.server "$port_stop" --bind 127.0.0.1 --directory "$sb/www")
	printf '%s' "$out" | jq -e '.action == "stopped" and .status == "stopped"' >/dev/null || fail "ensure --respect-stopped should keep stopped service stopped: $out"

	PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web restart stop-svc
	status_json=$(run_proj "$sb" web status stop-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "running" and .stopped_intentionally == false and (.pid | tonumber) > 1' >/dev/null
	[ ! -e "$sb/state/web-run/stop-svc.stopped" ] || fail "web restart must clear .stopped marker"

	# Symlinked .stopped and .supervisor.json fail closed
	ln -s "$sb/outside/canary.txt" "$sb/state/web-run/stop-svc.stopped"
	if run_proj "$sb" web status stop-svc --json >/dev/null 2>&1; then
		fail "web status must fail closed on symlinked .stopped"
	fi
	rm -f "$sb/state/web-run/stop-svc.stopped"
	mv "$sb/state/web-run/stop-svc.supervisor.json" "$sb/state/web-run/stop-svc.supervisor.json.bak"
	ln -s "$sb/outside/canary.txt" "$sb/state/web-run/stop-svc.supervisor.json"
	if run_proj "$sb" web status stop-svc --json >/dev/null 2>&1; then
		fail "web status must fail closed on symlinked .supervisor.json"
	fi
	rm -f "$sb/state/web-run/stop-svc.supervisor.json"
	mv "$sb/state/web-run/stop-svc.supervisor.json.bak" "$sb/state/web-run/stop-svc.supervisor.json"
	run_proj "$sb" web rm stop-svc --yes
	assert_eq "$(cat "$sb/outside/canary.txt")" "OUTSIDE_SUP_CANARY" "outside canary untouched after symlink checks"

	# 5. Concurrent proj web ensure idempotency & reload
	port_ens=$(alloc_free_port)
	local pids=() i ens_out started_cnt running_cnt
	for i in 1 2 3 4; do
		PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web ensure par-ens "$port_ens" --respect-stopped --json -- \
			python3 -m http.server "$port_ens" --bind 127.0.0.1 --directory "$sb/www" > "$sb/ens-$i.json" &
		pids+=("$!")
	done
	for i in "${pids[@]}"; do
		wait "$i" || fail "parallel web ensure failed"
	done
	started_cnt=0
	running_cnt=0
	sup_pid=$(run_proj "$sb" web status par-ens --json | jq -r '.pid')
	for i in 1 2 3 4; do
		local act p_got
		act=$(jq -r '.action' "$sb/ens-$i.json")
		p_got=$(jq -r '.pid' "$sb/ens-$i.json")
		assert_eq "$p_got" "$sup_pid" "all parallel ensure calls must report identical supervisor PID"
		if [ "$act" = "started" ]; then started_cnt=$((started_cnt + 1)); fi
		if [ "$act" = "running" ]; then running_cnt=$((running_cnt + 1)); fi
	done
	assert_eq "$started_cnt" "1" "exactly 1 parallel ensure should report started"
	assert_eq "$running_cnt" "3" "remaining 3 parallel ensure calls should report running"
	assert_eq "$(grep -c '^par-ens	' "$sb/state/web.tsv")" "1" "web.tsv should have exactly 1 row for par-ens"

	# Reload replaces supervisor cleanly
	ens_out=$(PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web ensure par-ens "$port_ens" --reload --json -- \
		python3 -m http.server "$port_ens" --bind 127.0.0.1 --directory "$sb/www")
	new_sup_pid=$(printf '%s' "$ens_out" | jq -r '.pid')
	printf '%s' "$ens_out" | jq -e '.action == "restarted" and .status == "running"' >/dev/null
	[ "$new_sup_pid" != "$sup_pid" ] || fail "ensure --reload should launch fresh supervisor PID"
	run_proj "$sb" web rm par-ens --yes

	# 6. Blocking 1: Port change with old port occupied by unrelated listener must honor .stopped
	local port_mv_a port_mv_b mv_busy_pid
	port_mv_a=$(alloc_free_port)
	port_mv_b=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web start stop-move-svc "$port_mv_a" -- \
		python3 -m http.server "$port_mv_a" --bind 127.0.0.1 --directory "$sb/www" >/dev/null
	run_proj "$sb" web stop stop-move-svc
	[ -f "$sb/state/web-run/stop-move-svc.stopped" ] || fail "stop-move-svc.stopped should exist"
	"$REAL_PYTHON3" -c '
import socket, sys, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen(5)
while True:
    time.sleep(1)
' "$port_mv_a" &
	mv_busy_pid=$!
	for _ in $(seq 1 30); do
		ss -tlnH 2>/dev/null | grep -q ":${port_mv_a}\b" && break
		sleep 0.05
	done
	ens_out=$(run_proj "$sb" web ensure stop-move-svc "$port_mv_b" --respect-stopped --json -- \
		python3 -m http.server "$port_mv_b" --bind 127.0.0.1 --directory "$sb/www")
	printf '%s' "$ens_out" | jq -e --arg p "$port_mv_b" '.action == "stopped" and .status == "stopped" and .pid == "0" and .port == $p' >/dev/null \
		|| fail "ensure --respect-stopped must remain stopped on port change even when old port is occupied: $ens_out"
	[ -f "$sb/state/web-run/stop-move-svc.stopped" ] || fail ".stopped marker must remain intact on port change"
	status_json=$(run_proj "$sb" web status stop-move-svc --json)
	printf '%s' "$status_json" | jq -e --arg p "$port_mv_b" '.status == "stopped" and .stopped_intentionally == true and .port == $p' >/dev/null \
		|| fail "web status after stopped port move mismatch: $status_json"
	kill -0 "$mv_busy_pid" 2>/dev/null || fail "unrelated listener on old port must remain untouched"
	kill "$mv_busy_pid" 2>/dev/null || true
	wait "$mv_busy_pid" 2>/dev/null || true
	run_proj "$sb" web rm stop-move-svc --yes

	# 7. Blocking 2: Bind-wait failures in start/ensure fail closed, plus legacy & unsupervised transitions
	local port_nobind port_legacy canon_sb_state legacy_inst legacy_pid legacy_pgid legacy_start surviving_child
	port_nobind=$(alloc_free_port)
	if PROJ_WEB_START_WAIT_MS=350 run_proj "$sb" web start nobind-start "$port_nobind" -- sleep 60 >/dev/null 2>&1; then
		fail "web start must fail closed when bind-wait fails"
	fi
	! grep -q '^nobind-start	' "$sb/state/web.tsv" || fail "failed bind-wait start must roll back web.tsv"
	[ ! -e "$sb/state/web-run/nobind-start.meta" ] || fail "failed bind-wait start must clean .meta"
	if out=$(PROJ_WEB_START_WAIT_MS=350 run_proj "$sb" web ensure nobind-ensure "$port_nobind" --json -- sleep 60 2>&1); then
		fail "web ensure must fail closed when bind-wait fails: $out"
	fi
	! printf '%s' "$out" | grep -q '"status":"running"' || fail "failed web ensure must not return status=running"
	! grep -q '^nobind-ensure	' "$sb/state/web.tsv" || fail "failed bind-wait ensure must roll back web.tsv"

	# 7b. Pre-upgrade legacy .meta (missing supervised:true) & unsupervised surviving child transitions
	port_legacy=$(alloc_free_port)
	canon_sb_state=$(readlink -f "$sb/state")
	legacy_inst="legacy-inst-0011223344556677"
	env PROJ_WEB_MANAGED=1 \
		PROJ_WEB_NAME=legacy-svc \
		PROJ_WEB_SERVICE=legacy-svc \
		PROJ_WEB_INSTANCE_ID="$legacy_inst" \
		PROJ_WEB_STATE_DIR="$canon_sb_state" \
		"$REAL_PYTHON3" -m http.server "$port_legacy" --bind 127.0.0.1 --directory "$sb/www" >/dev/null 2>&1 &
	legacy_pid=$!
	for _ in $(seq 1 40); do
		ss -tlnH 2>/dev/null | grep -q ":${port_legacy}\b" && break
		sleep 0.05
	done
	read -r legacy_pgid legacy_start < <("$REAL_PYTHON3" -c '
import sys
raw = open(f"/proc/{sys.argv[1]}/stat").read().strip()
f = raw[raw.rfind(")") + 2:].split()
print(f[2], f[19])
' "$legacy_pid")
	mkdir -p "$sb/state/web-run"
	printf 'legacy-svc\t%s\t%s -m http.server %s --bind 127.0.0.1 --directory %s/www\n' \
		"$port_legacy" "$REAL_PYTHON3" "$port_legacy" "$sb" >> "$sb/state/web.tsv"
	printf '{"version":1,"name":"legacy-svc","port":%s,"command":"legacy","pid":%s,"pgid":%s,"starttime":"%s","instance_id":"%s","state_dir":"%s"}\n' \
		"$port_legacy" "$legacy_pid" "$legacy_pgid" "$legacy_start" "$legacy_inst" "$canon_sb_state" \
		> "$sb/state/web-run/legacy-svc.meta"
	chmod 600 "$sb/state/web-run/legacy-svc.meta"

	status_json=$(run_proj "$sb" web status legacy-svc --json)
	printf '%s' "$status_json" | jq -e --arg p "$legacy_pid" '.status == "legacy" and .supervised == false and .pid == $p' >/dev/null \
		|| fail "pre-upgrade daemon should report legacy/unsupervised: $status_json"
	ens_out=$(PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web ensure legacy-svc "$port_legacy" --json -- \
		"$REAL_PYTHON3" -m http.server "$port_legacy" --bind 127.0.0.1 --directory "$sb/www")
	printf '%s' "$ens_out" | jq -e '.action == "restarted" and .status == "running"' >/dev/null \
		|| fail "web ensure must transition legacy daemon cleanly to supervised: $ens_out"
	! kill -0 "$legacy_pid" 2>/dev/null || fail "old legacy PID $legacy_pid should be terminated after ensure transition"
	status_json=$(run_proj "$sb" web status legacy-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "running" and .supervised == true and .supervisor_state == "running"' >/dev/null \
		|| fail "transitioned legacy-svc must be verified supervised running: $status_json"
	sup_pid=$(printf '%s' "$status_json" | jq -r '.pid')
	surviving_child=$(printf '%s' "$status_json" | jq -r '.child_pid')

	# Kill supervisor to create unsupervised surviving child, verify detection & ensure recovery
	kill -KILL "$sup_pid"
	wait "$sup_pid" 2>/dev/null || true
	sleep 0.1
	status_json=$(run_proj "$sb" web status legacy-svc --json)
	printf '%s' "$status_json" | jq -e '.status == "unsupervised" and .supervised == false' >/dev/null \
		|| fail "surviving child after supervisor SIGKILL must report unsupervised: $status_json"
	ens_out=$(PROJ_WEB_START_WAIT_MS=2000 run_proj "$sb" web ensure legacy-svc "$port_legacy" --json -- \
		"$REAL_PYTHON3" -m http.server "$port_legacy" --bind 127.0.0.1 --directory "$sb/www")
	printf '%s' "$ens_out" | jq -e '.action == "restarted" and .status == "running"' >/dev/null \
		|| fail "web ensure must recover unsupervised child cleanly to supervised: $ens_out"
	! kill -0 "$surviving_child" 2>/dev/null || fail "old unsupervised child $surviving_child should be terminated"
	run_proj "$sb" web status legacy-svc --json | jq -e '.status == "running" and .supervised == true and .supervisor_state == "running"' >/dev/null \
		|| fail "recovered legacy-svc must report supervised running"
	run_proj "$sb" web rm legacy-svc --yes

	# 8. Blocking 3: Handshake abort EOF cleanup (zero bare kill) & verified descendant cleanup on child crash
	! grep -n 'os\.kill\b' "$PROJ_DIR/lib.sh" >/dev/null || fail "tools/proj/lib.sh must not use bare os.kill"
	! grep -nE 'killpg|os\.kill\b|child\.(kill|send_signal)' "$PROJ_DIR/web-supervisor.py" >/dev/null || fail "web-supervisor.py must use pidfd signaling only"
	"$REAL_PYTHON3" -c '
import json, os, select, subprocess, sys, time

sup_script, sb = sys.argv[1:3]
abort_log = f"{sb}/state/web-logs/abort-hs.log"
spec = json.dumps({
    "name": "abort-hs",
    "port": 65500,
    "command": f"touch {sb}/should-never-exist && sleep 60",
    "cwd": sb,
    "state_dir": f"{sb}/state",
    "logs_dir": f"{sb}/state/web-logs",
    "run_dir": f"{sb}/state/web-run",
    "instance_id": "abort-hs-inst-001",
    "backoff_initial_ms": 100,
    "backoff_max_ms": 200,
    "stable_uptime_ms": 1000,
    "stop_grace_ms": 500,
}).encode("utf-8")

cfg_r, cfg_w = os.pipe()
ready_r, ready_w = os.pipe()
go_r, go_w = os.pipe()
proc = subprocess.Popen(
    [sys.executable, sup_script, "--config-fd", str(cfg_r), "--ready-fd", str(ready_w), "--go-fd", str(go_r), "--name", "abort-hs", "--port", "65500"],
    pass_fds=(cfg_r, ready_w, go_r),
    close_fds=True,
)
os.close(cfg_r); os.close(ready_w); os.close(go_r)
os.write(cfg_w, spec)
os.close(cfg_w)
assert proc.wait(timeout=5) == 0
rlist, _, _ = select.select([ready_r], [], [], 5.0)
assert rlist
info = json.loads(os.read(ready_r, 4096).decode("utf-8").strip())
os.close(ready_r)
sup_pid = int(info["pid"])
pfd = os.pidfd_open(sup_pid, 0)
os.close(go_w)  # Abort handshake cleanly without sending b"1"
poller = select.poll()
poller.register(pfd, select.POLLIN)
ev = poller.poll(2000)
os.close(pfd)
assert ev, f"supervisor {sup_pid} did not exit on go_fd EOF abort"
assert not os.path.exists(f"{sb}/should-never-exist"), "aborted supervisor must never spawn child"
assert not os.path.exists(abort_log) or os.stat(abort_log).st_mode & 0o777 == 0o600
' "$PROJ_DIR/web-supervisor.py" "$sb"

	# Verified descendant cleanup during unexpected child exit while unrelated canary stays untouched
	local port_desc desc_gc_pid desc_canary_pid
	port_desc=$(alloc_free_port)
	sleep 60 &
	desc_canary_pid=$!
	PROJ_WEB_BACKOFF_INITIAL_MS=120 PROJ_WEB_BACKOFF_MAX_MS=300 PROJ_WEB_START_WAIT_MS=0 \
		run_proj "$sb" web start desc-svc "$port_desc" -- \
		'sleep 60 & echo "GC_PID:$!"; wait' >/dev/null
	for _ in $(seq 1 40); do
		grep -q '^GC_PID:[0-9]\+' "$sb/state/web-logs/desc-svc.log" 2>/dev/null && break
		sleep 0.05
	done
	status_json=$(run_proj "$sb" web status desc-svc --json)
	child_pid=$(printf '%s' "$status_json" | jq -r '.child_pid')
	desc_gc_pid=$(sed -n 's/^GC_PID:\([0-9]*\).*/\1/p' "$sb/state/web-logs/desc-svc.log" | head -1)
	[ -n "$desc_gc_pid" ] && [ -n "$child_pid" ] || fail "missing desc-svc child or grandchild PID"
	kill -0 "$desc_gc_pid" 2>/dev/null || fail "grandchild $desc_gc_pid should be running"
	kill -KILL "$child_pid"
	for _ in $(seq 1 40); do
		! kill -0 "$desc_gc_pid" 2>/dev/null && break
		sleep 0.05
	done
	! kill -0 "$desc_gc_pid" 2>/dev/null || fail "supervisor must clean up verified grandchild $desc_gc_pid on child exit"
	kill -0 "$desc_canary_pid" 2>/dev/null || fail "descendant cleanup must never touch unrelated process $desc_canary_pid"
	kill "$desc_canary_pid" 2>/dev/null || true
	wait "$desc_canary_pid" 2>/dev/null || true
	run_proj "$sb" web rm desc-svc --yes

	# 9. Blocking 4: Pre-existing 0644 log tightened to 0600 & unsafe FIFO/symlink logs fail closed
	local port_perm
	port_perm=$(alloc_free_port)
	mkdir -p "$sb/state/web-logs" "$sb/state/web-run"
	: > "$sb/state/web-logs/perm-svc.log"
	chmod 644 "$sb/state/web-logs/perm-svc.log"
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start perm-svc "$port_perm" -- sleep 60 >/dev/null
	assert_eq "$(stat -c '%a' "$sb/state/web-logs/perm-svc.log")" "600" "pre-existing 0644 log must be tightened to 0600"
	run_proj "$sb" web rm perm-svc --yes

	mkfifo "$sb/state/web-logs/fifo-start.log"
	rc=0
	PROJ_WEB_START_WAIT_MS=0 run_proj_timeout 5 "$sb" web start fifo-start "$port_perm" -- sleep 60 >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] && [ "$rc" -ne 124 ] || fail "web start on FIFO log must fail closed immediately (rc=$rc)"
	rm -f "$sb/state/web-logs/fifo-start.log"

	ln -s "$sb/outside/canary.txt" "$sb/state/web-logs/sym-start.log"
	if PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start sym-start "$port_perm" -- sleep 60 >/dev/null 2>&1; then
		fail "web start on symlinked log must fail closed"
	fi
	rm -f "$sb/state/web-logs/sym-start.log"
	assert_eq "$(cat "$sb/outside/canary.txt")" "OUTSIDE_SUP_CANARY" "outside canary untouched after log hardening checks"

	# 10. Revision Round 2: Fail-closed readiness & registry-write rollback preservation
	local shim_eperm_stop="$sb/shim-eperm-stop" shim_fail_webtsv="$sb/shim-fail-webtsv" real_mktemp
	local port_rb svc_name rb_meta rb_sup rb_pid rb_child_pid=""
	real_mktemp=$(command -v mktemp)
	mkdir -p "$shim_eperm_stop" "$shim_fail_webtsv"

	cat > "$shim_eperm_stop/python3" <<SHIM_EPERM_STOP
#!/usr/bin/env bash
if [ "\${1:-}" = "-c" ] && [[ "\${2:-}" == *"send_sig_fd"* ]]; then
	code="\$2"
	shift 2
	exec "$REAL_PYTHON3" -c '
import errno, os, sys
def _deny_stop_pidfd(pid, flags=0):
    raise PermissionError(errno.EPERM, "Operation not permitted")
os.pidfd_open = _deny_stop_pidfd
script = sys.argv[1]
sys.argv = ["-c"] + sys.argv[2:]
exec(compile(script, "<eperm-stop-shim>", "exec"), {"__name__": "__main__"})
' "\$code" "\$@"
fi
exec "$REAL_PYTHON3" "\$@"
SHIM_EPERM_STOP
	chmod +x "$shim_eperm_stop/python3"

	cat > "$shim_fail_webtsv/mktemp" <<SHIM_FAIL_WEBTSV
#!/usr/bin/env bash
for arg in "\$@"; do
	case "\$arg" in
		*".web.tsv.tmp."*)
			echo "simulated web.tsv atomic write failure" >&2
			exit 1 ;;
	esac
done
exec "$real_mktemp" "\$@"
SHIM_FAIL_WEBTSV
	chmod +x "$shim_fail_webtsv/mktemp"

	# 10a. Readiness failure + _web_stop_verified_service rc=3 (unverifiable):
	#      preserve .meta, .supervisor.json, and web.tsv row intact and distinguish refusal on stderr.
	for svc_name in rb-unv-start rb-unv-ens; do
		port_rb=$(alloc_free_port)
		rc=0
		if [ "$svc_name" = "rb-unv-start" ]; then
			out=$(PATH="$shim_eperm_stop:$PATH" PROJ_WEB_START_WAIT_MS=350 \
				run_proj "$sb" web start "$svc_name" "$port_rb" -- sleep 60 2>&1) || rc=$?
		else
			out=$(PATH="$shim_eperm_stop:$PATH" PROJ_WEB_START_WAIT_MS=350 \
				run_proj "$sb" web ensure "$svc_name" "$port_rb" --json -- sleep 60 2>&1) || rc=$?
		fi
		[ "$rc" -ne 0 ] || fail "$svc_name must fail non-zero on readiness timeout + unverifiable stop"
		assert_contains "$out" "did not become ready" "$svc_name must report primary readiness timeout"
		assert_contains "$out" "rollback cleanup refused (unverifiable stop, rc=3)" "$svc_name must explicitly report rollback cleanup refusal"
		assert_contains "$out" "preserving metadata and registration" "$svc_name must report preserving metadata and registration"

		rb_meta="$sb/state/web-run/$svc_name.meta"
		rb_sup="$sb/state/web-run/$svc_name.supervisor.json"
		[ -f "$rb_meta" ] || fail "$svc_name must preserve .meta on unverifiable rollback"
		[ -f "$rb_sup" ] || fail "$svc_name must preserve .supervisor.json on unverifiable rollback"
		grep -q "^${svc_name}	" "$sb/state/web.tsv" || fail "$svc_name must preserve web.tsv registration row on unverifiable rollback"
		rb_pid=$(jq -r '.pid' "$rb_meta")
		kill -0 "$rb_pid" 2>/dev/null || fail "$svc_name preserved supervisor $rb_pid should remain inspectable"
		run_proj "$sb" web status "$svc_name" --json | jq -e '.supervised == true' >/dev/null || fail "$svc_name status should reflect preserved ownership"

		# Case C: registered service with stop returning rc=3 fails web rm and preserves metadata + registration
		rc=0
		out=$(PATH="$shim_eperm_stop:$PATH" run_proj "$sb" web rm "$svc_name" --yes 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "web rm must fail closed when stop verification returns rc=3 for $svc_name"
		assert_contains "$out" "refusing to remove" "$svc_name web rm refusal diagnostic"
		assert_contains "$out" "unverifiable stop, rc=3" "$svc_name web rm must report unverifiable stop rc=3"
		assert_contains "$out" "preserving metadata and registration" "$svc_name web rm must report preserving metadata and registration"
		[ -f "$rb_meta" ] || fail "$svc_name web rm rc=3 must preserve .meta"
		[ -f "$rb_sup" ] || fail "$svc_name web rm rc=3 must preserve .supervisor.json"
		grep -q "^${svc_name}	" "$sb/state/web.tsv" || fail "$svc_name web rm rc=3 must preserve web.tsv row"
		kill -0 "$rb_pid" 2>/dev/null || fail "$svc_name web rm rc=3 must keep supervisor $rb_pid alive"

		run_proj "$sb" web rm "$svc_name" --yes
		! kill -0 "$rb_pid" 2>/dev/null || fail "web rm should clean up $svc_name once verification is restored"
		[ ! -e "$rb_meta" ] && [ ! -e "$rb_sup" ] && [ ! -e "$sb/state/web-run/$svc_name.stopped" ] || fail "web rm must clean runtime files for $svc_name"
		! grep -q "^${svc_name}	" "$sb/state/web.tsv" || fail "web rm must drop registration for $svc_name"
	done

	# 10b. Readiness failure + confirmed stop (rc=0): delete .meta, .supervisor.json, and web.tsv row.
	for svc_name in rb-ok-start rb-ok-ens; do
		port_rb=$(alloc_free_port)
		rc=0
		if [ "$svc_name" = "rb-ok-start" ]; then
			out=$(PROJ_WEB_START_WAIT_MS=350 run_proj "$sb" web start "$svc_name" "$port_rb" -- sleep 60 2>&1) || rc=$?
		else
			out=$(PROJ_WEB_START_WAIT_MS=350 run_proj "$sb" web ensure "$svc_name" "$port_rb" --json -- sleep 60 2>&1) || rc=$?
		fi
		[ "$rc" -ne 0 ] || fail "$svc_name must fail non-zero on readiness timeout"
		assert_contains "$out" "did not become ready" "$svc_name should report readiness timeout"
		assert_contains "$out" "rolled back cleanly" "$svc_name should confirm clean rollback"
		if [[ "$out" == *"rollback cleanup refused"* ]]; then
			fail "$svc_name must not emit cleanup refusal when stop succeeded: $out"
		fi
		[ ! -e "$sb/state/web-run/$svc_name.meta" ] || fail "$svc_name must remove .meta when stop confirmed"
		[ ! -e "$sb/state/web-run/$svc_name.supervisor.json" ] || fail "$svc_name must remove .supervisor.json when stop confirmed"
		! grep -q "^${svc_name}	" "$sb/state/web.tsv" || fail "$svc_name must roll back web.tsv row when stop confirmed"
		"$REAL_PYTHON3" -c '
import os, sys
svc = ("PROJ_WEB_NAME=" + sys.argv[1]).encode("utf-8")
for e in os.listdir("/proc"):
    if not e.isdigit():
        continue
    try:
        if svc in open(f"/proc/{e}/environ", "rb").read().split(b"\0"):
            sys.exit(1)
    except OSError:
        continue
' "$svc_name" || fail "$svc_name left orphaned process after confirmed rollback"
	done

	# 10c. Registry-write rollback under rc=3 (preserve) vs rc=0 (delete) for both web start and web ensure.
	[ -f "$sb/state/web.tsv" ] || : > "$sb/state/web.tsv"
	for svc_name in reg-unv-start reg-unv-ens; do
		port_rb=$(alloc_free_port)
		rc=0
		if [ "$svc_name" = "reg-unv-start" ]; then
			out=$(PATH="$shim_fail_webtsv:$shim_eperm_stop:$PATH" PROJ_WEB_START_WAIT_MS=2000 \
				run_proj "$sb" web start "$svc_name" "$port_rb" -- sleep 60 2>&1) || rc=$?
		else
			out=$(PATH="$shim_fail_webtsv:$shim_eperm_stop:$PATH" PROJ_WEB_START_WAIT_MS=2000 \
				run_proj "$sb" web ensure "$svc_name" "$port_rb" --json -- sleep 60 2>&1) || rc=$?
		fi
		[ "$rc" -ne 0 ] || fail "$svc_name must fail on registry write failure"
		assert_contains "$out" "failed to update web registry" "$svc_name must report registry update failure"
		assert_contains "$out" "rollback cleanup refused (unverifiable stop, rc=3)" "$svc_name must report cleanup refusal on rc=3"
		assert_contains "$out" "preserving metadata" "$svc_name must report preserving metadata"

		rb_meta="$sb/state/web-run/$svc_name.meta"
		rb_sup="$sb/state/web-run/$svc_name.supervisor.json"
		rb_child_pid=""
		[ -f "$rb_meta" ] || fail "$svc_name must preserve .meta when registry-write rollback stop is unverifiable"
		for _ in $(seq 1 40); do
			[ -f "$rb_sup" ] && rb_child_pid=$(jq -r '.child_pid // empty' "$rb_sup" 2>/dev/null || true) && [ -n "${rb_child_pid:-}" ] && break
			sleep 0.05
		done
		[ -f "$rb_sup" ] && [ -n "${rb_child_pid:-}" ] || fail "$svc_name must preserve .supervisor.json with child_pid when registry-write rollback stop is unverifiable"
		! grep -q "^${svc_name}	" "$sb/state/web.tsv" || fail "$svc_name must remain unregistered after web.tsv write failure"
		rb_pid=$(jq -r '.pid' "$rb_meta")
		kill -0 "$rb_pid" 2>/dev/null || fail "$svc_name preserved supervisor $rb_pid must still be alive"
		kill -0 "$rb_child_pid" 2>/dev/null || fail "$svc_name preserved child $rb_child_pid must still be alive"

		# Case A: Unregistered orphan + rc=3 stop refuses both web stop and web rm, preserving metadata
		rc=0
		out=$(PATH="$shim_eperm_stop:$PATH" run_proj "$sb" web stop "$svc_name" 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "web stop must fail closed on rc=3 for unregistered $svc_name"
		assert_contains "$out" "refusing to stop" "$svc_name web stop refusal diagnostic"
		assert_contains "$out" "unverifiable stop, rc=3" "$svc_name web stop rc=3 diagnostic"
		[ -f "$rb_meta" ] && [ -f "$rb_sup" ] || fail "$svc_name web stop rc=3 must preserve orphan metadata"

		rc=0
		out=$(PATH="$shim_eperm_stop:$PATH" run_proj "$sb" web rm "$svc_name" --yes 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "web rm must fail closed on rc=3 for unregistered $svc_name"
		assert_contains "$out" "refusing to remove" "$svc_name web rm refusal diagnostic"
		assert_contains "$out" "unverifiable stop, rc=3" "$svc_name web rm rc=3 diagnostic"
		assert_contains "$out" "preserving metadata" "$svc_name web rm must report preserving metadata"
		[ -f "$rb_meta" ] || fail "$svc_name web rm rc=3 must preserve .meta"
		[ -f "$rb_sup" ] || fail "$svc_name web rm rc=3 must preserve .supervisor.json"
		kill -0 "$rb_pid" 2>/dev/null || fail "$svc_name web rm rc=3 must preserve supervisor $rb_pid"

		# Case B: Same unregistered fixture recovers cleanly strictly via public CLI `proj web rm <name> --yes`
		run_proj "$sb" web rm "$svc_name" --yes
		! kill -0 "$rb_pid" 2>/dev/null || fail "public web rm must stop unregistered supervisor $rb_pid for $svc_name"
		! kill -0 "$rb_child_pid" 2>/dev/null || fail "public web rm must stop unregistered child $rb_child_pid for $svc_name"
		[ ! -e "$rb_meta" ] && [ ! -e "$rb_sup" ] && [ ! -e "$sb/state/web-run/$svc_name.stopped" ] || fail "public web rm must clean runtime files for unregistered $svc_name"
		"$REAL_PYTHON3" -c '
import os, sys
svc = ("PROJ_WEB_NAME=" + sys.argv[1]).encode("utf-8")
for e in os.listdir("/proc"):
    if not e.isdigit():
        continue
    try:
        if svc in open(f"/proc/{e}/environ", "rb").read().split(b"\0"):
            sys.exit(1)
    except OSError:
        continue
' "$svc_name" || fail "$svc_name left orphaned process after public web rm recovery"
	done

	# Orphan with only .supervisor.json remaining (no .meta and no web.tsv row) also recovers via public `web rm`
	port_rb=$(alloc_free_port)
	rc=0
	out=$(PATH="$shim_fail_webtsv:$shim_eperm_stop:$PATH" PROJ_WEB_START_WAIT_MS=2000 \
		run_proj "$sb" web start "sup-only-orphan" "$port_rb" -- sleep 60 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "sup-only-orphan launch should fail on simulated web.tsv write failure"
	for _ in $(seq 1 40); do
		[ -f "$sb/state/web-run/sup-only-orphan.supervisor.json" ] && rb_child_pid=$(jq -r '.child_pid // empty' "$sb/state/web-run/sup-only-orphan.supervisor.json" 2>/dev/null || true) && [ -n "${rb_child_pid:-}" ] && break
		sleep 0.05
	done
	rb_pid=$(jq -r '.pid' "$sb/state/web-run/sup-only-orphan.meta")
	rm -f "$sb/state/web-run/sup-only-orphan.meta"
	run_proj "$sb" web rm "sup-only-orphan" --yes
	! kill -0 "$rb_pid" 2>/dev/null || fail "web rm must stop .supervisor.json-only orphan supervisor $rb_pid"
	! kill -0 "$rb_child_pid" 2>/dev/null || fail "web rm must stop .supervisor.json-only orphan child $rb_child_pid"
	[ ! -e "$sb/state/web-run/sup-only-orphan.supervisor.json" ] || fail "web rm must remove orphaned .supervisor.json"

	# 10d. Issue #54: Truncated/partial/corrupt .meta must validate required identity fields
	#      before suppressing .supervisor.json fallback, reconcile contradictory live state,
	#      bound native PID integers, and fail closed when termination cannot be confirmed.
	local trunc_svc trunc_meta trunc_sup trunc_action trunc_case_idx
	local fc_port fc_meta fc_sup fc_payload fc_before fc_sup_before fc_canon fc_sup_pid
	fc_canon=$(readlink -f "$sb/state")
	for trunc_action in rm stop; do
		trunc_svc="trunc-meta-${trunc_action}"
		port_rb=$(alloc_free_port)
		rc=0
		out=$(PATH="$shim_fail_webtsv:$shim_eperm_stop:$PATH" PROJ_WEB_START_WAIT_MS=2000 \
			run_proj "$sb" web start "$trunc_svc" "$port_rb" -- sleep 60 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "$trunc_svc launch should fail on simulated web.tsv write failure"
		trunc_meta="$sb/state/web-run/$trunc_svc.meta"
		trunc_sup="$sb/state/web-run/$trunc_svc.supervisor.json"
		rb_child_pid=""
		for _ in $(seq 1 40); do
			[ -f "$trunc_sup" ] && rb_child_pid=$(jq -r '.child_pid // empty' "$trunc_sup" 2>/dev/null || true) && [ -n "${rb_child_pid:-}" ] && break
			sleep 0.05
		done
		[ -f "$trunc_sup" ] && [ -n "${rb_child_pid:-}" ] || fail "$trunc_svc missing live .supervisor.json fixture"
		rb_pid=$(jq -r '.pid' "$trunc_meta")
		kill -0 "$rb_pid" 2>/dev/null || fail "$trunc_svc supervisor $rb_pid must be alive before truncation"
		kill -0 "$rb_child_pid" 2>/dev/null || fail "$trunc_svc child $rb_child_pid must be alive before truncation"

		# Truncate .meta to {"name":"<svc>"} while .supervisor.json points to the live unregistered supervisor
		printf '{"name":"%s"}\n' "$trunc_svc" > "$trunc_meta"
		chmod 600 "$trunc_meta"

		# Starting a new service under the same name must see the active fallback supervisor and refuse
		rc=0
		PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start "$trunc_svc" "$port_rb" -- sleep 60 >/dev/null 2>&1 || rc=$?
		[ "$rc" -ne 0 ] || fail "web start must refuse when truncated .meta has live .supervisor.json supervisor ($trunc_svc)"
		kill -0 "$rb_pid" 2>/dev/null || fail "refused web start must keep live supervisor $rb_pid intact"
		[ -f "$trunc_meta" ] && [ -f "$trunc_sup" ] || fail "refused web start must preserve both runtime files"

		if [ "$trunc_action" = "rm" ]; then
			run_proj "$sb" web rm "$trunc_svc" --yes
		else
			run_proj "$sb" web stop "$trunc_svc"
		fi
		_wait_pid_gone "$rb_pid" || fail "web $trunc_action must NOT leave live supervisor $rb_pid running after truncated .meta"
		_wait_pid_gone "$rb_child_pid" || fail "web $trunc_action must NOT leave live child $rb_child_pid running after truncated .meta"
		[ ! -e "$trunc_meta" ] || fail "web $trunc_action must remove truncated .meta only after confirmed stop"
		[ ! -e "$trunc_sup" ] || fail "web $trunc_action must remove .supervisor.json only after confirmed stop"
		"$REAL_PYTHON3" -c '
import os, sys
svc = ("PROJ_WEB_NAME=" + sys.argv[1]).encode("utf-8")
for e in os.listdir("/proc"):
    if not e.isdigit():
        continue
    try:
        if svc in open(f"/proc/{e}/environ", "rb").read().split(b"\0"):
            sys.exit(1)
    except OSError:
        continue
' "$trunc_svc" || fail "$trunc_svc left orphaned process after web $trunc_action"
		rm -f "$sb/state/web-run/$trunc_svc.stopped"
	done

	# Partial/type-invalid/out-of-range identity fields in .meta fall back cleanly to live .supervisor.json
	for trunc_case_idx in 1 2 3 4; do
		trunc_svc="bad-id-fallback-${trunc_case_idx}"
		port_rb=$(alloc_free_port)
		rc=0
		out=$(PATH="$shim_fail_webtsv:$shim_eperm_stop:$PATH" PROJ_WEB_START_WAIT_MS=2000 \
			run_proj "$sb" web start "$trunc_svc" "$port_rb" -- sleep 60 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "$trunc_svc launch should fail on simulated web.tsv write failure"
		trunc_meta="$sb/state/web-run/$trunc_svc.meta"
		trunc_sup="$sb/state/web-run/$trunc_svc.supervisor.json"
		rb_child_pid=""
		for _ in $(seq 1 40); do
			[ -f "$trunc_sup" ] && rb_child_pid=$(jq -r '.child_pid // empty' "$trunc_sup" 2>/dev/null || true) && [ -n "${rb_child_pid:-}" ] && break
			sleep 0.05
		done
		[ -f "$trunc_sup" ] && [ -n "${rb_child_pid:-}" ] || fail "$trunc_svc missing live .supervisor.json fixture"
		rb_pid=$(jq -r '.pid' "$trunc_meta")
		kill -0 "$rb_pid" 2>/dev/null || fail "$trunc_svc supervisor $rb_pid must be alive before mutating .meta"
		kill -0 "$rb_child_pid" 2>/dev/null || fail "$trunc_svc child $rb_child_pid must be alive before mutating .meta"
		case "$trunc_case_idx" in
			1)
				# Non-numeric starttime
				"$REAL_PYTHON3" -c '
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["starttime"] = "not-ticks"
open(p, "w").write(json.dumps(d) + "\n")
' "$trunc_meta"
				out=$(run_proj "$sb" web rm "$trunc_svc" --yes 2>&1) ;;
			2)
				# Type-invalid string pid
				"$REAL_PYTHON3" -c '
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["pid"] = str(d["pid"])
open(p, "w").write(json.dumps(d) + "\n")
' "$trunc_meta"
				out=$(run_proj "$sb" web stop "$trunc_svc" 2>&1) ;;
			3)
				# Out-of-range int32 pid (2147483648)
				"$REAL_PYTHON3" -c '
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["pid"] = 2147483648
open(p, "w").write(json.dumps(d) + "\n")
' "$trunc_meta"
				out=$(run_proj "$sb" web rm "$trunc_svc" --yes 2>&1) ;;
			4)
				# Huge integer pid (10**20)
				"$REAL_PYTHON3" -c '
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["pid"] = 100000000000000000000
open(p, "w").write(json.dumps(d) + "\n")
' "$trunc_meta"
				out=$(run_proj "$sb" web stop "$trunc_svc" 2>&1) ;;
		esac
		assert_not_contains "$out" "OverflowError" "$trunc_svc must never raise OverflowError"
		assert_not_contains "$out" "Traceback" "$trunc_svc must never emit a Python traceback"
		_wait_pid_gone "$rb_pid" || fail "$trunc_svc must stop live supervisor $rb_pid via .supervisor.json fallback"
		_wait_pid_gone "$rb_child_pid" || fail "$trunc_svc must stop live child $rb_child_pid via .supervisor.json fallback"
		[ ! -e "$trunc_meta" ] && [ ! -e "$trunc_sup" ] || fail "$trunc_svc must clean runtime files after confirmed fallback stop"
		rm -f "$sb/state/web-run/$trunc_svc.stopped"
	done

	# Fail-closed preservation when .meta has missing/corrupt/out-of-range identity fields AND .supervisor.json is absent, corrupt, or non-live
	fc_port=$(alloc_free_port)
	printf 'fc-meta-svc\t%s\tsleep 60\n' "$fc_port" >> "$sb/state/web.tsv"
	fc_meta="$sb/state/web-run/fc-meta-svc.meta"
	fc_sup="$sb/state/web-run/fc-meta-svc.supervisor.json"

	for fc_payload in \
		'{"name":"fc-meta-svc"}' \
		'{"name":"fc-meta-svc","pgid":10,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":"99999","pgid":10,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":true,"pgid":10,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":2147483648,"pgid":10,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":100000000000000000000,"pgid":10,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":0,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":2147483648,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":NaN,"pgid":10,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":10,"starttime":"not-numeric","instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":10,"starttime":12345,"instance_id":"id1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":10,"starttime":"123","instance_id":"","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":10,"starttime":"123","instance_id":"id 1","state_dir":"'"$fc_canon"'"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":10,"starttime":"123","instance_id":"id1","state_dir":"/nonexistent/other"}' \
		'{"name":"fc-meta-svc","pid":99999,"pgid":10,"starttime":"123","instance_id":"id1","state_dir":"'"$fc_canon"'","supervised":"yes"}'; do
		printf '%s\n' "$fc_payload" > "$fc_meta"
		chmod 600 "$fc_meta"
		rm -f "$fc_sup"
		fc_before=$(cat "$fc_meta")

		status_json=$(run_proj "$sb" web status fc-meta-svc --json 2>"$sb/fc-status.err")
		assert_not_contains "$(cat "$sb/fc-status.err")" "OverflowError" "web status must never emit OverflowError: $fc_payload"
		assert_not_contains "$(cat "$sb/fc-status.err")" "Traceback" "web status must never emit Traceback: $fc_payload"
		printf '%s' "$status_json" | jq -e '.status == "unverifiable" and .pid == "0"' >/dev/null || fail "invalid .meta payload must report unverifiable: $fc_payload"

		rc=0
		out=$(run_proj "$sb" web stop fc-meta-svc 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "web stop must fail closed on invalid .meta without .supervisor.json: $fc_payload"
		assert_contains "$out" "unverifiable stop, rc=3" "web stop invalid .meta must report rc=3"
		assert_not_contains "$out" "OverflowError" "web stop must never emit OverflowError: $fc_payload"
		assert_not_contains "$out" "Traceback" "web stop must never emit Traceback: $fc_payload"
		assert_eq "$(cat "$fc_meta")" "$fc_before" "web stop invalid .meta must preserve .meta intact"

		rc=0
		out=$(run_proj "$sb" web rm fc-meta-svc --yes 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "web rm must fail closed on invalid .meta without .supervisor.json: $fc_payload"
		assert_contains "$out" "preserving metadata and registration" "web rm invalid .meta must preserve metadata and registration"
		assert_not_contains "$out" "OverflowError" "web rm must never emit OverflowError: $fc_payload"
		assert_not_contains "$out" "Traceback" "web rm must never emit Traceback: $fc_payload"
		assert_eq "$(cat "$fc_meta")" "$fc_before" "web rm invalid .meta must preserve .meta intact"
		grep -q '^fc-meta-svc	' "$sb/state/web.tsv" || fail "web rm invalid .meta must preserve web.tsv row"
	done

	# Out-of-range supervisor_pid in .supervisor.json fails closed cleanly (with truncated .meta and with absent .meta)
	for fc_sup_pid in 2147483648 100000000000000000000; do
		printf '{"version":1,"name":"fc-meta-svc","instance_id":"sup-range-inst","supervisor_pid":%s,"state":"running"}\n' "$fc_sup_pid" > "$fc_sup"
		chmod 600 "$fc_sup"
		fc_sup_before=$(cat "$fc_sup")

		for trunc_case_idx in with_meta without_meta; do
			if [ "$trunc_case_idx" = "with_meta" ]; then
				printf '{"name":"fc-meta-svc"}\n' > "$fc_meta"
				chmod 600 "$fc_meta"
				fc_before=$(cat "$fc_meta")
			else
				rm -f "$fc_meta"
			fi
			status_json=$(run_proj "$sb" web status fc-meta-svc --json 2>"$sb/fc-status.err")
			assert_not_contains "$(cat "$sb/fc-status.err")" "OverflowError" "sup out-of-range status must not emit OverflowError ($fc_sup_pid)"
			assert_not_contains "$(cat "$sb/fc-status.err")" "Traceback" "sup out-of-range status must not emit Traceback ($fc_sup_pid)"
			printf '%s' "$status_json" | jq -e '.status == "unverifiable" and .pid == "0"' >/dev/null || fail "out-of-range supervisor_pid ($fc_sup_pid) must report unverifiable"

			rc=0
			out=$(run_proj "$sb" web stop fc-meta-svc 2>&1) || rc=$?
			[ "$rc" -ne 0 ] || fail "web stop must fail closed on out-of-range supervisor_pid $fc_sup_pid"
			assert_contains "$out" "unverifiable stop, rc=3" "web stop out-of-range supervisor_pid must report rc=3"
			assert_not_contains "$out" "OverflowError" "web stop out-of-range supervisor_pid must not raise OverflowError"
			assert_not_contains "$out" "Traceback" "web stop out-of-range supervisor_pid must not emit Traceback"
			assert_eq "$(cat "$fc_sup")" "$fc_sup_before" "web stop must preserve out-of-range .supervisor.json"

			rc=0
			out=$(run_proj "$sb" web rm fc-meta-svc --yes 2>&1) || rc=$?
			[ "$rc" -ne 0 ] || fail "web rm must fail closed on out-of-range supervisor_pid $fc_sup_pid"
			assert_contains "$out" "unverifiable stop, rc=3" "web rm out-of-range supervisor_pid must report rc=3"
			assert_eq "$(cat "$fc_sup")" "$fc_sup_before" "web rm must preserve out-of-range .supervisor.json"
			if [ "$trunc_case_idx" = "with_meta" ]; then
				assert_eq "$(cat "$fc_meta")" "$fc_before" "web rm must preserve truncated .meta"
			fi
			grep -q '^fc-meta-svc	' "$sb/state/web.tsv" || fail "web rm out-of-range supervisor_pid must preserve web.tsv row"
		done
	done
	rm -f "$sb/fc-status.err"

	# Truncated .meta + corrupt/incomplete .supervisor.json fails closed preserving both files
	printf '{"name":"fc-meta-svc"}\n' > "$fc_meta"
	printf '{"name":"fc-meta-svc","supervisor_pid":"bad"}\n' > "$fc_sup"
	chmod 600 "$fc_meta" "$fc_sup"
	fc_before=$(cat "$fc_meta")
	fc_sup_before=$(cat "$fc_sup")
	rc=0
	out=$(run_proj "$sb" web stop fc-meta-svc 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web stop must fail closed when both .meta and .supervisor.json are unusable"
	assert_contains "$out" "unverifiable stop, rc=3" "web stop unreadable pair must report rc=3"
	assert_eq "$(cat "$fc_meta")" "$fc_before" "web stop unusable pair must preserve .meta"
	assert_eq "$(cat "$fc_sup")" "$fc_sup_before" "web stop unusable pair must preserve .supervisor.json"

	rc=0
	out=$(run_proj "$sb" web rm fc-meta-svc --yes 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web rm must fail closed when both .meta and .supervisor.json are unusable"
	assert_eq "$(cat "$fc_meta")" "$fc_before" "web rm unusable pair must preserve .meta"
	assert_eq "$(cat "$fc_sup")" "$fc_sup_before" "web rm unusable pair must preserve .supervisor.json"
	grep -q '^fc-meta-svc	' "$sb/state/web.tsv" || fail "web rm unusable pair must preserve web.tsv row"

	# Truncated .meta + valid .supervisor.json pointing to non-live process still fails closed (no confirmed termination)
	printf '{"version":1,"name":"fc-meta-svc","instance_id":"non-live-inst-0001","supervisor_pid":999999,"state":"running"}\n' > "$fc_sup"
	chmod 600 "$fc_sup"
	fc_sup_before=$(cat "$fc_sup")
	status_json=$(run_proj "$sb" web status fc-meta-svc --json 2>/dev/null)
	printf '%s' "$status_json" | jq -e '.status == "unverifiable" and .pid == "0"' >/dev/null || fail "truncated .meta with dead .supervisor.json must report unverifiable"
	rc=0
	out=$(run_proj "$sb" web rm fc-meta-svc --yes 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web rm must fail closed when truncated .meta has no confirmed live process termination via .supervisor.json"
	assert_contains "$out" "unverifiable stop, rc=3" "web rm truncated .meta with dead .supervisor.json must report rc=3"
	assert_eq "$(cat "$fc_meta")" "$fc_before" "web rm must preserve truncated .meta when termination is not confirmed"
	assert_eq "$(cat "$fc_sup")" "$fc_sup_before" "web rm must preserve .supervisor.json when termination is not confirmed"

	# Autostart on unverifiable truncated .meta fails hard (exit 1) and preserves both files
	rc=0
	run_proj "$sb" web autostart >/dev/null 2>&1 || rc=$?
	assert_eq "$rc" "1" "web autostart must exit 1 on unverifiable truncated .meta"
	assert_eq "$(cat "$fc_meta")" "$fc_before" "web autostart must preserve truncated .meta"
	assert_eq "$(cat "$fc_sup")" "$fc_sup_before" "web autostart must preserve .supervisor.json"

	# Clean up synthetic fail-closed fixture before remaining checks
	rm -f "$fc_meta" "$fc_sup"
	awk -F'\t' '$1 != "fc-meta-svc"' "$sb/state/web.tsv" > "$sb/state/web.tsv.tmp"
	mv "$sb/state/web.tsv.tmp" "$sb/state/web.tsv"

	# Contradictory live identity: valid .meta (instance A with live A descendant) + live replacement supervisor B in .supervisor.json
	local contra_port contra_meta contra_sup contra_meta_before contra_sup_before a_desc_pid b_sup_pid b_child_pid
	contra_port=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start contra-svc "$contra_port" -- sleep 60 >/dev/null
	contra_meta="$sb/state/web-run/contra-svc.meta"
	contra_sup="$sb/state/web-run/contra-svc.supervisor.json"
	b_child_pid=""
	for _ in $(seq 1 40); do
		[ -f "$contra_sup" ] && b_child_pid=$(jq -r '.child_pid // empty' "$contra_sup" 2>/dev/null || true) && [ -n "${b_child_pid:-}" ] && break
		sleep 0.05
	done
	[ -f "$contra_sup" ] && [ -n "${b_child_pid:-}" ] || fail "contra-svc missing live .supervisor.json fixture"
	b_sup_pid=$(jq -r '.pid' "$contra_meta")
	kill -0 "$b_sup_pid" 2>/dev/null || fail "contra-svc B supervisor $b_sup_pid must be alive"
	kill -0 "$b_child_pid" 2>/dev/null || fail "contra-svc B child $b_child_pid must be alive"

	env \
		PROJ_WEB_MANAGED=1 \
		PROJ_WEB_NAME="contra-svc" \
		PROJ_WEB_SERVICE="contra-svc" \
		PROJ_WEB_INSTANCE_ID="inst-a-contradict" \
		PROJ_WEB_STATE_DIR="$fc_canon" \
		sleep 60 &
	a_desc_pid=$!
	for _ in $(seq 1 25); do
		if grep -q -a 'PROJ_WEB_INSTANCE_ID=inst-a-contradict' "/proc/$a_desc_pid/environ" 2>/dev/null; then
			break
		fi
		sleep 0.02
	done
	kill -0 "$a_desc_pid" 2>/dev/null || fail "contra-svc A descendant $a_desc_pid must be alive"

	printf '{"version":1,"name":"contra-svc","port":%s,"command":"sleep 60","pid":999998,"pgid":999998,"starttime":"12345","instance_id":"inst-a-contradict","state_dir":"%s","supervised":true}\n' \
		"$contra_port" "$fc_canon" > "$contra_meta"
	chmod 600 "$contra_meta"
	contra_meta_before=$(cat "$contra_meta")
	contra_sup_before=$(cat "$contra_sup")

	status_json=$(run_proj "$sb" web status contra-svc --json 2>/dev/null)
	printf '%s' "$status_json" | jq -e '.status == "unverifiable" and .pid == "0"' >/dev/null || fail "contradictory live A+B must report unverifiable"

	rc=0
	out=$(run_proj "$sb" web stop contra-svc 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web stop must fail closed on contradictory live A descendant + live B supervisor"
	assert_contains "$out" "unverifiable stop, rc=3" "web stop contradictory A+B must report rc=3"
	assert_eq "$(cat "$contra_meta")" "$contra_meta_before" "web stop contradictory A+B must preserve .meta"
	assert_eq "$(cat "$contra_sup")" "$contra_sup_before" "web stop contradictory A+B must preserve .supervisor.json"
	grep -q '^contra-svc	' "$sb/state/web.tsv" || fail "web stop contradictory A+B must preserve web.tsv row"
	kill -0 "$a_desc_pid" 2>/dev/null || fail "web stop contradictory A+B must leave A descendant alive when failing closed"
	kill -0 "$b_sup_pid" 2>/dev/null || fail "web stop contradictory A+B must leave B supervisor alive"
	kill -0 "$b_child_pid" 2>/dev/null || fail "web stop contradictory A+B must leave B child alive"

	rc=0
	out=$(run_proj "$sb" web rm contra-svc --yes 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web rm must fail closed on contradictory live A descendant + live B supervisor"
	assert_contains "$out" "unverifiable stop, rc=3" "web rm contradictory A+B must report rc=3"
	assert_eq "$(cat "$contra_meta")" "$contra_meta_before" "web rm contradictory A+B must preserve .meta"
	assert_eq "$(cat "$contra_sup")" "$contra_sup_before" "web rm contradictory A+B must preserve .supervisor.json"
	grep -q '^contra-svc	' "$sb/state/web.tsv" || fail "web rm contradictory A+B must preserve web.tsv row"
	kill -0 "$a_desc_pid" 2>/dev/null || fail "web rm contradictory A+B must leave A descendant alive when failing closed"
	kill -0 "$b_sup_pid" 2>/dev/null || fail "web rm contradictory A+B must leave B supervisor alive"
	kill -0 "$b_child_pid" 2>/dev/null || fail "web rm contradictory A+B must leave B child alive"

	# Once A descendant exits, stale dead A .meta + live replacement B .supervisor.json recovers cleanly via web rm
	kill -KILL "$a_desc_pid" 2>/dev/null || true
	wait "$a_desc_pid" 2>/dev/null || true
	run_proj "$sb" web rm contra-svc --yes
	_wait_pid_gone "$b_sup_pid" || fail "contra-svc web rm after A exit must stop B supervisor $b_sup_pid"
	_wait_pid_gone "$b_child_pid" || fail "contra-svc web rm after A exit must stop B child $b_child_pid"
	[ ! -e "$contra_meta" ] && [ ! -e "$contra_sup" ] && [ ! -e "$sb/state/web-run/contra-svc.stopped" ] || fail "contra-svc web rm must clean runtime files"
	! grep -q '^contra-svc	' "$sb/state/web.tsv" || fail "contra-svc web rm must drop web.tsv row"

	# Same-instance_id primary /proc/<pid>/stat mismatch while .supervisor.json points to live supervisor
	local sm_port sm_meta sm_sup sm_pid sm_child_pid sm_orig_meta sm_tamper_kind sm_before sm_sup_before
	sm_port=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start stat-mis-svc "$sm_port" -- sleep 60 >/dev/null
	sm_meta="$sb/state/web-run/stat-mis-svc.meta"
	sm_sup="$sb/state/web-run/stat-mis-svc.supervisor.json"
	sm_child_pid=""
	for _ in $(seq 1 40); do
		[ -f "$sm_sup" ] && sm_child_pid=$(jq -r '.child_pid // empty' "$sm_sup" 2>/dev/null || true) && [ -n "${sm_child_pid:-}" ] && break
		sleep 0.05
	done
	[ -f "$sm_sup" ] && [ -n "${sm_child_pid:-}" ] || fail "stat-mis-svc missing live .supervisor.json fixture"
	sm_pid=$(jq -r '.pid' "$sm_meta")
	kill -0 "$sm_pid" 2>/dev/null || fail "stat-mis-svc supervisor $sm_pid must be alive"
	kill -0 "$sm_child_pid" 2>/dev/null || fail "stat-mis-svc child $sm_child_pid must be alive"
	sm_orig_meta=$(cat "$sm_meta")
	sm_sup_before=$(cat "$sm_sup")

	for sm_tamper_kind in starttime pgid; do
		printf '%s\n' "$sm_orig_meta" > "$sm_meta"
		chmod 600 "$sm_meta"
		"$REAL_PYTHON3" -c '
import json, sys
p, kind = sys.argv[1], sys.argv[2]
d = json.load(open(p))
if kind == "starttime":
    d["starttime"] = str(d["starttime"]) + "99"
else:
    d["pgid"] = int(d["pgid"]) + 12345
open(p, "w").write(json.dumps(d) + "\n")
' "$sm_meta" "$sm_tamper_kind"
		sm_before=$(cat "$sm_meta")

		status_json=$(run_proj "$sb" web status stat-mis-svc --json 2>/dev/null)
		printf '%s' "$status_json" | jq -e '.status == "unverifiable" and .pid == "0"' >/dev/null || fail "same-instance $sm_tamper_kind mismatch with live .supervisor.json must report unverifiable (not stopped)"

		rc=0
		out=$(run_proj "$sb" web stop stat-mis-svc 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "web stop must fail closed on same-instance $sm_tamper_kind mismatch with live .supervisor.json"
		assert_contains "$out" "unverifiable stop, rc=3" "web stop same-instance $sm_tamper_kind mismatch must report rc=3"
		assert_eq "$(cat "$sm_meta")" "$sm_before" "web stop same-instance $sm_tamper_kind mismatch must preserve .meta"
		assert_eq "$(cat "$sm_sup")" "$sm_sup_before" "web stop same-instance $sm_tamper_kind mismatch must preserve .supervisor.json"
		grep -q '^stat-mis-svc	' "$sb/state/web.tsv" || fail "web stop same-instance $sm_tamper_kind mismatch must preserve web.tsv row"
		kill -0 "$sm_pid" 2>/dev/null || fail "web stop same-instance $sm_tamper_kind mismatch must leave supervisor alive"
		kill -0 "$sm_child_pid" 2>/dev/null || fail "web stop same-instance $sm_tamper_kind mismatch must leave child alive"

		rc=0
		out=$(run_proj "$sb" web rm stat-mis-svc --yes 2>&1) || rc=$?
		[ "$rc" -ne 0 ] || fail "web rm must fail closed on same-instance $sm_tamper_kind mismatch with live .supervisor.json"
		assert_contains "$out" "unverifiable stop, rc=3" "web rm same-instance $sm_tamper_kind mismatch must report rc=3"
		assert_eq "$(cat "$sm_meta")" "$sm_before" "web rm same-instance $sm_tamper_kind mismatch must preserve .meta"
		assert_eq "$(cat "$sm_sup")" "$sm_sup_before" "web rm same-instance $sm_tamper_kind mismatch must preserve .supervisor.json"
		grep -q '^stat-mis-svc	' "$sb/state/web.tsv" || fail "web rm same-instance $sm_tamper_kind mismatch must preserve web.tsv row"
		kill -0 "$sm_pid" 2>/dev/null || fail "web rm same-instance $sm_tamper_kind mismatch must leave supervisor alive"
		kill -0 "$sm_child_pid" 2>/dev/null || fail "web rm same-instance $sm_tamper_kind mismatch must leave child alive"
	done

	# Restoring valid .meta allows clean teardown via web rm
	printf '%s\n' "$sm_orig_meta" > "$sm_meta"
	chmod 600 "$sm_meta"
	run_proj "$sb" web rm stat-mis-svc --yes
	_wait_pid_gone "$sm_pid" || fail "stat-mis-svc web rm after restore must stop supervisor $sm_pid"
	_wait_pid_gone "$sm_child_pid" || fail "stat-mis-svc web rm after restore must stop child $sm_child_pid"
	[ ! -e "$sm_meta" ] && [ ! -e "$sm_sup" ] && [ ! -e "$sb/state/web-run/stat-mis-svc.stopped" ] || fail "stat-mis-svc web rm must clean runtime files"
	! grep -q '^stat-mis-svc	' "$sb/state/web.tsv" || fail "stat-mis-svc web rm must drop web.tsv row"

	for svc_name in reg-ok-start reg-ok-ens; do
		port_rb=$(alloc_free_port)
		rc=0
		if [ "$svc_name" = "reg-ok-start" ]; then
			out=$(PATH="$shim_fail_webtsv:$PATH" PROJ_WEB_START_WAIT_MS=2000 \
				run_proj "$sb" web start "$svc_name" "$port_rb" -- sleep 60 2>&1) || rc=$?
		else
			out=$(PATH="$shim_fail_webtsv:$PATH" PROJ_WEB_START_WAIT_MS=2000 \
				run_proj "$sb" web ensure "$svc_name" "$port_rb" --json -- sleep 60 2>&1) || rc=$?
		fi
		[ "$rc" -ne 0 ] || fail "$svc_name must fail on registry write failure"
		assert_contains "$out" "failed to update web registry" "$svc_name must report registry failure"
		assert_contains "$out" "rolled back newly launched supervisor cleanly" "$svc_name must report confirmed rollback"
		if [[ "$out" == *"rollback cleanup refused"* ]]; then
			fail "$svc_name must not report cleanup refusal when stop succeeded: $out"
		fi
		[ ! -e "$sb/state/web-run/$svc_name.meta" ] || fail "$svc_name must remove .meta after confirmed rollback"
		[ ! -e "$sb/state/web-run/$svc_name.supervisor.json" ] || fail "$svc_name must remove .supervisor.json after confirmed rollback"
		"$REAL_PYTHON3" -c '
import os, sys
svc = ("PROJ_WEB_NAME=" + sys.argv[1]).encode("utf-8")
for e in os.listdir("/proc"):
    if not e.isdigit():
        continue
    try:
        if svc in open(f"/proc/{e}/environ", "rb").read().split(b"\0"):
            sys.exit(1)
    except OSError:
        continue
' "$svc_name" || fail "$svc_name left orphaned process after confirmed registry rollback"
	done
}

# ----------------------------------------------------------------------------
_make_tui_sandbox() {
	local sb
	sb=$(make_sandbox)
	mkdir -p "$sb/bin" "$sb/state" "$sb/projects/work/demo-app" "$sb/home/.orca-server"
	git init -b main "$sb/projects/work/demo-app" >/dev/null 2>&1
	printf 'demo\tself\tuser\t%s/home/.agents/skills/demo\tabcd\n' "$sb" > "$sb/state/installed.tsv"
	printf 'Advertised endpoint ws://127.0.0.1:6768\n' > "$sb/home/.orca-server/orca-serve.log"

	cat > "$sb/bin/gum" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
sub="${1:-}"
shift || true
case "$sub" in
	choose)
		printf 'choose %s\n' "$*" >> "$PROJ_TEST_SB/gum-events.log"
		if [ -f "$PROJ_TEST_SB/gum-script.txt" ] && [ -s "$PROJ_TEST_SB/gum-script.txt" ]; then
			line=$(head -n 1 "$PROJ_TEST_SB/gum-script.txt")
			tail -n +2 "$PROJ_TEST_SB/gum-script.txt" > "$PROJ_TEST_SB/gum-script.txt.tmp"
			mv "$PROJ_TEST_SB/gum-script.txt.tmp" "$PROJ_TEST_SB/gum-script.txt"
			[ -n "$line" ] || exit 1
			printf '%s\n' "$line"
			exit 0
		fi
		exit 1 ;;
	style)
		out=()
		skip=0
		for a in "$@"; do
			if [ "$skip" -eq 1 ]; then
				skip=0
				continue
			fi
			case "$a" in
				--faint|--bold|--italic) ;;
				--foreground|--background|--border|--border-foreground|--padding|--margin|--width|--align)
					skip=1 ;;
				*)
					out+=("$a") ;;
			esac
		done
		printf '%s\n' "${out[*]:-}" ;;
	*)
		exit 1 ;;
esac
EOF
	chmod +x "$sb/bin/gum"

	cat > "$sb/bin/pgrep" <<'EOF'
#!/usr/bin/env bash
if [ "${PROJ_TEST_SERVER_UP:-1}" = "1" ]; then
	exit 0
fi
exit 1
EOF
	chmod +x "$sb/bin/pgrep"

	cat > "$sb/bin/tailscale" <<'EOF'
#!/usr/bin/env bash
if [ -z "${PROJ_TEST_TS_DNS:-}" ]; then
	exit 1
fi
case "${1:-}" in
	status)
		printf '{"Self":{"DNSName":"%s."}}\n' "$PROJ_TEST_TS_DNS" ;;
	ip)
		printf '%s\n' "${PROJ_TEST_TS_IP:-100.64.0.42}" ;;
	*)
		exit 1 ;;
esac
EOF
	chmod +x "$sb/bin/tailscale"

	printf '%s\n' "$sb"
}

test_tui_banner_pty_matrix() {
	local sb
	sb=$(_make_tui_sandbox)
	"$REAL_PYTHON3" - "$PROJ_BIN" "$sb" "$TEST_GITCONFIG" "$PROJ_TEST_RUN_ID" <<'PY'
import fcntl, os, pty, re, select, struct, subprocess, sys, termios, time

proj_bin, sb, gitconfig, run_id = sys.argv[1:5]
ansi_sgr = re.compile(r"\x1b\[[0-9;]*m")
cursor_up_re = re.compile(rb"\x1b\[(\d+)A\r")
half_blocks = ("▀", "▄", "█")

def make_env(extra):
    env = os.environ.copy()
    for k in ("NO_COLOR", "COLORTERM", "PROJ_NO_ANIM", "PROJ_LOGO", "LINES", "COLUMNS", "TERM"):
        env.pop(k, None)
    env.update({
        "HOME": f"{sb}/home",
        "PROJ_ROOT": f"{sb}/projects",
        "PROJ_STATE": f"{sb}/state",
        "PROJ_CACHE": f"{sb}/cache",
        "PROJ_SOURCES_FILE": f"{sb}/state/sources.tsv",
        "PROJ_MANIFEST": f"{sb}/state/installed.tsv",
        "PROJ_WEB_REGISTRY": f"{sb}/state/web.tsv",
        "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
        "PROJ_WEB_RUN": f"{sb}/state/web-run",
        "PROJ_WEB_LOCK": f"{sb}/state/web.lock",
        "PROJ_TEST_RUN_ID": run_id,
        "PROJ_TEST_SB": sb,
        "PROJ_TEST_SERVER_UP": "1",
        "PROJ_TEST_TS_DNS": "sandbox-node.example.invalid",
        "PROJ_TEST_TS_IP": "100.64.0.42",
        "ORCA_BOTS_DIR": f"{sb}/orca-bots",
        "KB_ROOT": f"{sb}/kb",
        "GIT_ALLOW_PROTOCOL": "file",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": gitconfig,
        "PATH": f"{sb}/bin:" + env.get("PATH", ""),
    })
    env.update(extra)
    return env

def run_pty(rows, cols, extra_env):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    def preexec():
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    t0 = time.monotonic()
    proc = subprocess.Popen(
        [proj_bin],
        stdin=slave, stdout=slave, stderr=slave,
        env=make_env(extra_env),
        preexec_fn=preexec,
        close_fds=True,
    )
    os.close(slave)
    chunks = []
    while True:
        r, _, _ = select.select([master], [], [], 5.0)
        if not r:
            proc.kill()
            raise AssertionError("PTY read timed out")
        try:
            data = os.read(master, 8192)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
    os.close(master)
    rc = proc.wait(timeout=5)
    elapsed = time.monotonic() - t0
    return rc, b"".join(chunks), elapsed

def run_pty_stdout_only(rows, cols, extra_env):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    t0 = time.monotonic()
    proc = subprocess.Popen(
        [proj_bin],
        stdin=subprocess.DEVNULL,
        stdout=slave,
        stderr=subprocess.PIPE,
        env=make_env(extra_env),
        preexec_fn=os.setsid,
        close_fds=True,
    )
    os.close(slave)
    out_chunks = []
    err_chunks = []
    err_fd = proc.stderr.fileno()
    open_fds = {master, err_fd}
    while open_fds:
        r, _, _ = select.select(list(open_fds), [], [], 5.0)
        if not r:
            proc.kill()
            raise AssertionError("Stdout-only PTY read timed out")
        for fd in r:
            try:
                data = os.read(fd, 8192)
            except OSError:
                data = b""
            if not data:
                open_fds.discard(fd)
            elif fd == master:
                out_chunks.append(data)
            else:
                err_chunks.append(data)
    os.close(master)
    proc.stderr.close()
    rc = proc.wait(timeout=5)
    elapsed = time.monotonic() - t0
    return rc, b"".join(out_chunks), b"".join(err_chunks), elapsed

def split_frames(raw, expected_n):
    assert raw.startswith(b"\x1b[?25l"), f"Missing leading cursor hide: {raw[:40]!r}"
    assert raw.endswith(b"\x1b[?25h"), f"Missing trailing cursor show: {raw[-40:]!r}"
    assert raw.count(b"\x1b[?25l") == 1
    assert raw.count(b"\x1b[?25h") == 1
    body = raw[len(b"\x1b[?25l"):-len(b"\x1b[?25h")]
    sep = f"\x1b[{expected_n}A\r".encode()
    parts = body.split(sep)
    assert len(parts) == 8, f"Expected 8 frames separated by {sep!r}, got {len(parts)}"
    # Last frame ends with an extra trailing blank line before cursor restore
    assert parts[-1].endswith(b"\r\n\r\n"), "Final frame missing trailing blank line"
    parts[-1] = parts[-1][:-2]
    return [p.decode("utf-8") for p in parts]

def vis_lines(text):
    lines = text.replace("\r\n", "\n").splitlines()
    return [ansi_sgr.sub("", ln) for ln in lines]

# 1. 80x24 TrueColor animated wide layout
rc, raw_tc, el_tc = run_pty(24, 80, {"TERM": "xterm-256color", "COLORTERM": "truecolor"})
assert rc == 0, f"80x24 tc exit {rc}"
assert 0.40 <= el_tc < 2.5, f"80x24 animation timing out of range: {el_tc:.3f}s"
frames_tc = split_frames(raw_tc, 11)
assert b"\x1b[38;2;" in raw_tc and b"\x1b[48;2;" in raw_tc
assert b"\x1b[38;5;" not in raw_tc and b"\x1b[48;5;" not in raw_tc
# Verify 5-pillar info colors in TrueColor
for rgb in (b"38;2;56;189;248m", b"38;2;200;99;130m", b"38;2;99;102;241m", b"38;2;79;143;247m"):
    assert rgb in raw_tc, f"Missing pillar RGB {rgb!r}"

for fi, frame in enumerate(frames_tc):
    v = vis_lines(frame)
    assert len(v) == 11, f"frame {fi} wide line count {len(v)} != 11"
    max_w = max(len(ln) for ln in v)
    assert max_w <= 80, f"frame {fi} exceeded 80 cols: {max_w}"
    # Row 2..7 have 24-cell sprite + "  " + info_block
    assert v[2][24:26] == "  " and v[2][26:].startswith("proj · orca devcontainer"), f"bad wide header: {v[2]!r}"
    # Check 24-cell sprite width & mirror symmetry across all 11 rows
    for r in range(11):
        spr = v[r][:24] if len(v[r]) >= 24 else v[r]
        assert len(spr) == 24, f"frame {fi} row {r} sprite len {len(spr)}"
        assert spr == spr[::-1], f"frame {fi} row {r} sprite asymmetric: {spr!r}"
    # Verify bottom-to-top growth
    if fi == 0:
        assert all(v[r][:24] == " " * 24 for r in range(6))
        assert any(c in v[10][:24] for c in half_blocks)
    elif fi == 7:
        assert all(any(c in v[r][:24] for c in half_blocks) for r in range(11))

# 2. 80x24 xterm-256 fallback (COLORTERM unset, and COLORTERM=256color overriding TERM=xterm-kitty)
for env256 in ({"TERM": "xterm-256color"}, {"TERM": "xterm-kitty", "COLORTERM": "256color"}):
    rc, raw_256, _ = run_pty(24, 80, env256)
    assert rc == 0
    assert b"\x1b[38;5;" in raw_256 and b"\x1b[48;5;" in raw_256
    assert b"\x1b[38;2;" not in raw_256 and b"\x1b[48;2;" not in raw_256
    for code in (b"38;5;39m", b"38;5;168m", b"38;5;63m", b"38;5;69m"):
        assert code in raw_256, f"Missing 256-color pillar {code!r}"
    f256 = split_frames(raw_256, 11)
    assert max(len(ln) for f in f256 for ln in vis_lines(f)) <= 80

# 3. 44x24 stacked animated layout (including clipping long tailnet hostname)
rc, raw_44, _ = run_pty(24, 44, {
    "TERM": "xterm-256color",
    "COLORTERM": "truecolor",
    "PROJ_TEST_TS_DNS": "very-long-tailnet-node-hostname.example.invalid",
})
assert rc == 0
frames_44 = split_frames(raw_44, 18)
for fi, frame in enumerate(frames_44):
    v = vis_lines(frame)
    assert len(v) == 18, f"44x24 frame {fi} height {len(v)} != 18"
    assert all(len(ln) == 24 for ln in v[:11]), f"44x24 frame {fi} sprite width != 24"
    assert v[11] == ""
    assert v[12].startswith("proj · orca devcontainer")
    max_w = max(len(ln) for ln in v)
    assert max_w <= 44, f"44x24 frame {fi} line wrapping: max_w={max_w}"

# 4. 30x24 narrow plain-text fallback (zero ANSI escapes, zero wrapping)
rc, raw_30, el_30 = run_pty(24, 30, {"TERM": "xterm-256color", "COLORTERM": "truecolor"})
assert rc == 0 and el_30 < 0.4
assert b"\x1b" not in raw_30, f"30x24 emitted ANSI escapes: {raw_30!r}"
txt_30 = raw_30.decode("utf-8").replace("\r\n", "\n")
assert not any(c in txt_30 for c in half_blocks)
lines_30 = [ln for ln in txt_30.splitlines() if ln]
assert len(lines_30) == 6 and max(len(ln) for ln in lines_30) <= 30

# 4b. Detached stdout-only PTY without TIOCSCTTY (stdin=/dev/null, stderr piped separately)
rc, so_30, err_30, el_so_30 = run_pty_stdout_only(24, 30, {"TERM": "xterm-256color", "COLORTERM": "truecolor"})
assert rc == 0 and el_so_30 < 0.4
assert err_30 == b"", f"30x24 stdout-only PTY leaked stderr: {err_30!r}"
assert b"\x1b" not in so_30, f"30x24 stdout-only PTY emitted ANSI escapes: {so_30!r}"
txt_so_30 = so_30.decode("utf-8").replace("\r\n", "\n")
assert not any(c in txt_so_30 for c in half_blocks)
lines_so_30 = [ln for ln in txt_so_30.splitlines() if ln]
assert len(lines_so_30) == 6 and max(len(ln) for ln in lines_so_30) <= 30
assert "proj · orca devcontainer" in txt_so_30

rc, so_44, err_44, _ = run_pty_stdout_only(24, 44, {
    "TERM": "xterm-256color",
    "COLORTERM": "truecolor",
    "PROJ_TEST_TS_DNS": "very-long-tailnet-node-hostname.example.invalid",
})
assert rc == 0
assert err_44 == b"", f"44x24 stdout-only PTY leaked stderr: {err_44!r}"
frames_so_44 = split_frames(so_44, 18)
for fi, frame in enumerate(frames_so_44):
    v = vis_lines(frame)
    assert len(v) == 18, f"44x24 stdout-only frame {fi} height {len(v)} != 18"
    assert all(len(ln) == 24 for ln in v[:11]), f"44x24 stdout-only frame {fi} sprite width != 24"
    assert v[11] == ""
    assert v[12].startswith("proj · orca devcontainer")
    assert max(len(ln) for ln in v) <= 44, f"44x24 stdout-only frame {fi} wrapped"

# 5. NO_COLOR=1 and TERM=dumb plain-text fallbacks (zero ANSI escapes)
for plain_env in ({"TERM": "xterm-256color", "COLORTERM": "truecolor", "NO_COLOR": "1"}, {"TERM": "dumb"}):
    rc, raw_plain, el_plain = run_pty(24, 80, plain_env)
    assert rc == 0 and el_plain < 0.4
    assert b"\x1b" not in raw_plain, f"Plain mode {plain_env} emitted ANSI: {raw_plain!r}"
    txt_p = raw_plain.decode("utf-8").replace("\r\n", "\n")
    assert not any(c in txt_p for c in half_blocks)
    assert "proj · orca devcontainer" in txt_p

# 6. PROJ_NO_ANIM=1 across 80x24 (exact equality with Frame 7) and 44x24
rc, raw_na_80, el_na = run_pty(24, 80, {"TERM": "xterm-256color", "COLORTERM": "truecolor", "PROJ_NO_ANIM": "1"})
assert rc == 0 and el_na < 0.4
for seq in (b"\x1b[?25l", b"\x1b[?25h"):
    assert seq not in raw_na_80
assert not cursor_up_re.search(raw_na_80)
na_text_80 = raw_na_80.decode("utf-8")
assert na_text_80.endswith("\r\n\r\n")
assert na_text_80[:-2] == frames_tc[7], "PROJ_NO_ANIM=1 output differs from settled Frame 7"

rc, raw_na_44, _ = run_pty(24, 44, {"TERM": "xterm-256color", "COLORTERM": "truecolor", "PROJ_NO_ANIM": "1"})
assert rc == 0
assert b"\x1b[?25l" not in raw_na_44 and b"\x1b[?25h" not in raw_na_44
v_na_44 = vis_lines(raw_na_44.decode("utf-8"))
assert max(len(ln) for ln in v_na_44) <= 44

# 7. PROJ_LOGO=orca across 80x24 (wide), 64x24 (stacked vs 24-cell stack wide), 44x24 (stacked)
rc, raw_orca_80, el_orca = run_pty(24, 80, {"TERM": "xterm-256color", "COLORTERM": "truecolor", "PROJ_LOGO": "orca"})
assert rc == 0 and el_orca < 0.4
assert b"\x1b[?25l" not in raw_orca_80 and b"\x1b[?25h" not in raw_orca_80 and not cursor_up_re.search(raw_orca_80)
v_orca_80 = vis_lines(raw_orca_80.decode("utf-8").rstrip("\r\n"))
assert len(v_orca_80) == 11 and max(len(ln) for ln in v_orca_80) <= 80
assert v_orca_80[2][34:36] == "  " and v_orca_80[2][36:].startswith("proj · orca devcontainer")

rc, raw_orca_64, _ = run_pty(24, 64, {"TERM": "xterm-256color", "COLORTERM": "truecolor", "PROJ_LOGO": "orca"})
assert rc == 0
v_orca_64 = vis_lines(raw_orca_64.decode("utf-8").rstrip("\r\n"))
assert len(v_orca_64) == 18 and max(len(ln) for ln in v_orca_64) <= 64, "34-cell min_wide should stack at 64 cols"

rc, raw_stack_64, _ = run_pty(24, 64, {"TERM": "xterm-256color", "COLORTERM": "truecolor", "PROJ_NO_ANIM": "1"})
assert rc == 0
v_stack_64 = vis_lines(raw_stack_64.decode("utf-8").rstrip("\r\n"))
assert len(v_stack_64) == 11 and max(len(ln) for ln in v_stack_64) <= 64, "24-cell stack should sit wide at 64 cols"

rc, raw_orca_44, _ = run_pty(24, 44, {"TERM": "xterm-256color", "COLORTERM": "truecolor", "PROJ_LOGO": "orca"})
assert rc == 0
v_orca_44 = vis_lines(raw_orca_44.decode("utf-8").rstrip("\r\n"))
assert len(v_orca_44) == 18 and max(len(ln) for ln in v_orca_44) <= 44

# 8. Non-TTY piped stdout stays static without animation escapes
res_pipe = subprocess.run([proj_bin], stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=make_env({"TERM": "xterm-256color", "COLORTERM": "truecolor"}))
assert res_pipe.returncode == 0
assert b"\x1b[?25l" not in res_pipe.stdout and b"\x1b[?25h" not in res_pipe.stdout and not cursor_up_re.search(res_pipe.stdout)
assert "proj · orca devcontainer" in ansi_sgr.sub("", res_pipe.stdout.decode("utf-8"))

# 9. Second main-menu iteration (first_run=0) does NOT replay launch_banner animation
with open(f"{sb}/gum-script.txt", "w", encoding="utf-8") as fh:
    fh.write("Projects\nBack\nQuit\n")
rc, raw_loop, _ = run_pty(24, 80, {"TERM": "xterm-256color", "COLORTERM": "truecolor"})
os.remove(f"{sb}/gum-script.txt")
assert rc == 0
assert raw_loop.count(b"\x1b[?25l") == 1 and raw_loop.count(b"\x1b[?25h") == 1
assert "server ● 127.0.0.1:6768" in raw_loop.decode("utf-8")
PY
}

test_tui_banner_signal_cursor_restore_and_headless_cli() {
	local sb
	sb=$(_make_tui_sandbox)
	# Verify mid-animation SIGINT / SIGTERM restore cursor (\033[?25h) reliably
	"$REAL_PYTHON3" - "$PROJ_BIN" "$sb" "$TEST_GITCONFIG" "$PROJ_TEST_RUN_ID" <<'PY'
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time

proj_bin, sb, gitconfig, run_id = sys.argv[1:5]
env = os.environ.copy()
for k in ("NO_COLOR", "COLORTERM", "PROJ_NO_ANIM", "PROJ_LOGO", "LINES", "COLUMNS", "TERM"):
    env.pop(k, None)
env.update({
    "TERM": "xterm-256color",
    "COLORTERM": "truecolor",
    "HOME": f"{sb}/home",
    "PROJ_ROOT": f"{sb}/projects",
    "PROJ_STATE": f"{sb}/state",
    "PROJ_CACHE": f"{sb}/cache",
    "PROJ_SOURCES_FILE": f"{sb}/state/sources.tsv",
    "PROJ_MANIFEST": f"{sb}/state/installed.tsv",
    "PROJ_WEB_REGISTRY": f"{sb}/state/web.tsv",
    "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
    "PROJ_WEB_RUN": f"{sb}/state/web-run",
    "PROJ_WEB_LOCK": f"{sb}/state/web.lock",
    "PROJ_TEST_RUN_ID": run_id,
    "PROJ_TEST_SB": sb,
    "PROJ_TEST_SERVER_UP": "1",
    "ORCA_BOTS_DIR": f"{sb}/orca-bots",
    "KB_ROOT": f"{sb}/kb",
    "GIT_ALLOW_PROTOCOL": "file",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": gitconfig,
    "PATH": f"{sb}/bin:" + env.get("PATH", ""),
})

for sig, expected_rc in ((signal.SIGINT, 130), (signal.SIGTERM, 143)):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    def preexec():
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    proc = subprocess.Popen(
        [proj_bin],
        stdin=slave, stdout=slave, stderr=slave,
        env=env,
        preexec_fn=preexec,
        close_fds=True,
    )
    os.close(slave)
    buf = b""
    sent = False
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            if not sent and b"\x1b[?25l" in buf:
                os.kill(proc.pid, sig)
                sent = True
        elif proc.poll() is not None:
            break
    os.close(master)
    rc = proc.wait(timeout=3)
    assert sent, f"Never observed cursor hide before {sig.name}"
    assert rc == expected_rc, f"{sig.name}: expected rc {expected_rc}, got {rc}"
    hide_pos = buf.find(b"\x1b[?25l")
    show_pos = buf.find(b"\x1b[?25h", hide_pos + 1)
    assert show_pos > hide_pos, f"{sig.name}: cursor not restored after hide: {buf!r}"
PY

	# Verify headless CLI subcommands stay zero-delay with zero banner/animation output
	local t0 t1 out elapsed_ms
	for cmd in "--help" "project list --json" "skill sources --json"; do
		t0=$("$REAL_PYTHON3" -c 'import time; print(time.monotonic())')
		# shellcheck disable=SC2086
		out=$(run_proj "$sb" $cmd)
		t1=$("$REAL_PYTHON3" -c 'import time; print(time.monotonic())')
		elapsed_ms=$("$REAL_PYTHON3" -c "print(int(($t1 - $t0) * 1000))")
		[ "$elapsed_ms" -lt 450 ] || fail "headless CLI '$cmd' took ${elapsed_ms}ms (expected < 450ms)"
		assert_not_contains "$out" $'\033' "headless CLI '$cmd' must not emit ANSI escapes"
		assert_not_contains "$out" "▀" "headless CLI '$cmd' must not emit banner sprite"
		assert_not_contains "$out" "▄" "headless CLI '$cmd' must not emit banner sprite"
	done
}

test_proj_quota_passthrough() {
	local sb out sync_out rc=0
	sb=$(make_sandbox)
	mkdir -p "$sb/bin" "$sb/home/.pi/agent/sessions/proj-a" "$sb/home/.codex" "$sb/home/.claude" "$sb/home/.config/gh"

	cat > "$sb/bin/agy" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
	echo "1.5.22"
	exit 0
fi
if [ "${1:-}" = "usage" ] && [ "${2:-}" = "--json" ]; then
	cat <<'JSON'
{"status":"SUCCESS","num_turns":0,"conversation_id":"","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.7,"reset_time":"2026-12-09T16:00:00Z"},{"id":"gemini-5h","window":"5h","remaining_fraction":0.9,"reset_time":"2026-12-05T19:00:00Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":1,"reset_time":"2026-12-08T17:00:00Z"},{"id":"3p-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}
JSON
	exit 0
fi
exit 1
EOF
	chmod +x "$sb/bin/agy"

	cat > "$sb/bin/codex" <<'EOF'
#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "codex-shim" } } }) + "\n");
  } else if (msg.method === "account/rateLimits/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        rateLimits: {
          planType: "pro",
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1796500000 },
          secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1796900000 }
        }
      }
    }) + "\n");
  }
});
EOF
	chmod +x "$sb/bin/codex"

	cat > "$sb/bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "api" ] && [ "${2:-}" = "--include" ] && [ "${3:-}" = "--hostname" ] && [ "${4:-}" = "github.com" ] && [ "${5:-}" = "/copilot_internal/user" ]; then
	printf 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n'
	cat <<'JSON'
{"login":"octotest","copilot_plan":"individual_pro","quota_reset_date_utc":"2026-12-31T00:00:00Z","quota_snapshots":{"premium_interactions":{"entitlement":300,"remaining":240,"percent_remaining":80}}}
JSON
	exit 0
fi
exit 1
EOF
	chmod +x "$sb/bin/gh"

	printf '%s\n' '{"type":"message","timestamp":"2026-12-05T10:00:00Z","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet","content":"TOP_SECRET_PROMPT_CANARY","usage":{"input":100,"output":50,"cacheRead":20,"cacheWrite":0,"cost":{"total":0.012}}}}' \
		> "$sb/home/.pi/agent/sessions/proj-a/session.jsonl"

	local help_out
	help_out=$(run_proj "$sb" --help)
	assert_contains "$help_out" "proj quota status" "proj --help advertises proj quota status"

	local qhelp_out
	qhelp_out=$(run_proj "$sb" quota --help)
	assert_contains "$qhelp_out" "quota status" "proj quota --help delegates to quota CLI"
	assert_contains "$qhelp_out" "sync-logs" "proj quota --help shows sync-logs"

	out=$(env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u GH_HOST PATH="$sb/bin:$PATH" \
		HOME="$sb/home" CODEX_HOME="$sb/home/.codex" CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" KB_ROOT="$sb/kb" GIT_TERMINAL_PROMPT=0 \
		"$PROJ_BIN" quota status --json)
	printf '%s' "$out" | jq -e '
		(.pools | map(select(.pool_id == "antigravity:gemini")) | length == 1) and
		(.pools | map(select(.pool_id == "antigravity:claude_gpt" and .win_5h_inactive == 1)) | length == 1) and
		(.pools | map(select(.pool_id == "codex:default" and .w5.rem_pct == 80)) | length == 1) and
		(.pools | map(select(.pool_id == "copilot:premium" and .w30.rem_pct == 80)) | length == 1)
	' >/dev/null || fail "proj quota status --json missing expected pools: $out"

	[ -f "$sb/quota-state/quota.sqlite" ] || fail "proj quota status did not create isolated quota.sqlite"
	[ ! -e "$sb/state" ] || fail "proj quota status must not initialize or mutate PROJ_STATE"

	printf '%s\n' '{"type":"message","timestamp":"2026-12-05T10:05:00Z","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet","content":"SECOND_SECRET_CANARY","usage":{"input":50,"output":25,"cacheRead":10,"cacheWrite":0,"cost":{"total":0.006}}}}' \
		>> "$sb/home/.pi/agent/sessions/proj-a/session.jsonl"

	sync_out=$(env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u GH_HOST PATH="$sb/bin:$PATH" \
		HOME="$sb/home" CODEX_HOME="$sb/home/.codex" CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" KB_ROOT="$sb/kb" GIT_TERMINAL_PROMPT=0 \
		"$PROJ_BIN" quota sync-logs --json)
	printf '%s' "$sync_out" | jq -e '.scanned_files == 1 and .rows_added == 1 and .total_rows == 2' >/dev/null || fail "proj quota sync-logs --json mismatch: $sync_out"

	if run_proj "$sb" quota unknown-subcommand >/dev/null 2>&1; then
		fail "proj quota unknown-subcommand should exit non-zero"
	else
		rc=$?
		assert_eq "$rc" "2" "proj quota preserves exit code 2"
	fi
}

# ----------------------------------------------------------------------------
test_proj_web_doctor_probes_and_hygiene() {
	local sb repo_root out rc=0
	sb=$(make_sandbox)
	repo_root=$(cd "$PROJ_DIR/../.." && pwd)

	# 0. Verify web-doctor.py never reads /proc/*/environ
	if grep -q '/environ' "$PROJ_DIR/web-doctor.py"; then
		fail "web-doctor.py must not read /proc/*/environ"
	fi

	# 1. Strictly read-only on uninitialized $PROJ_STATE -> exits 0, skips cleanly, creates nothing
	out=$(run_proj "$sb" web doctor --json)
	printf '%s' "$out" | jq -e '
		.ok == true and
		.checks.services.status == "skip" and
		.checks.quota_allowed_host.status == "skip" and
		.checks.kb_mcp_write_fence.status == "skip"
	' >/dev/null || fail "web doctor empty state check failed: $out"
	[ ! -e "$sb/state" ] || fail "proj web doctor must not create PROJ_STATE when absent"

	# Invalid CLI flag exits 2
	if run_proj "$sb" web doctor --bogus >/dev/null 2>&1; then
		fail "proj web doctor --bogus should exit 2"
	else
		rc=$?
		assert_eq "$rc" "2" "proj web doctor unknown flag exits 2"
	fi

	# 2. Full live hermetic stack: real kb-mcp + real quota-mcp + intentionally stopped service
	local p_kb p_quota p_stopped p_conflict p_badhealth
	p_kb=$(alloc_free_port)
	p_quota=$(alloc_free_port)
	p_stopped=$(alloc_free_port)
	p_conflict=$(alloc_free_port)
	p_badhealth=$(alloc_free_port)

	local host_canary="quota-canary.example.test"
	local token_canary="canary_secret_token_${PROJ_TEST_RUN_ID}_99"

	env HOME="$sb/home" KB_ROOT="$sb/kb" GIT_TERMINAL_PROMPT=0 \
		"$repo_root/tools/kb/kb" init >/dev/null

	mkdir -p "$sb/quota-state"
	chmod 0700 "$sb/quota-state"
	cat > "$sb/quota-state/http.env" <<HTTP_ENV
QUOTA_HTTP_TOKEN="$token_canary"
QUOTA_ALLOWED_HOSTS="$host_canary,[fd00::1]"
HTTP_ENV
	chmod 0600 "$sb/quota-state/http.env"

	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure kb-mcp "$p_kb" --respect-stopped --json -- \
		"$repo_root/tools/kb/kb" serve --port "$p_kb" >/dev/null
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure quota-mcp "$p_quota" --respect-stopped --json -- \
		"$repo_root/tools/quota/quota" serve --port "$p_quota" --host 127.0.0.1 >/dev/null
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start demo-stopped "$p_stopped" -- sleep 60 >/dev/null
	run_proj "$sb" web stop demo-stopped >/dev/null

	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '
		.ok == true and
		.duration_ms < 2000 and
		.checks.services.status == "pass" and
		.checks.services.total == 3 and
		.checks.services.active == 2 and
		.checks.services.stopped == 1 and
		.checks.services.failed == 0 and
		(.checks.services.items | map(select(.name == "kb-mcp" and .status == "pass" and .supervised == true and .supervisor_state == "running" and .owns_listener == true and .http_status == 200)) | length == 1) and
		(.checks.services.items | map(select(.name == "quota-mcp" and .status == "pass" and .supervised == true and .supervisor_state == "running" and .owns_listener == true and .http_status == 200)) | length == 1) and
		(.checks.services.items | map(select(.name == "demo-stopped" and .status == "stopped" and .stopped_intentionally == true)) | length == 1) and
		.checks.quota_allowed_host.status == "pass" and
		.checks.quota_allowed_host.http_status == 200 and
		.checks.kb_mcp_write_fence.status == "pass" and
		.checks.kb_mcp_write_fence.tool_count == 4 and
		(.checks.kb_mcp_write_fence.exposed_write_tools | length == 0)
	' >/dev/null || fail "web doctor full healthy stack assertion failed: $out"
	assert_not_contains "$out" "$host_canary" "web doctor JSON must redact allowed hostname"
	assert_not_contains "$out" "$token_canary" "web doctor JSON must redact QUOTA_HTTP_TOKEN"

	local human_out
	human_out=$(run_proj "$sb" web doctor 2>&1)
	assert_contains "$human_out" "proj web doctor: OK" "human output prints OK summary"
	assert_not_contains "$human_out" "$host_canary" "web doctor human output must redact allowed hostname"
	assert_not_contains "$human_out" "$token_canary" "web doctor human output must redact QUOTA_HTTP_TOKEN"

	# 3. Check B variants: already-ported host & bracketed IPv6 entry
	printf 'QUOTA_HTTP_TOKEN="%s"\nQUOTA_ALLOWED_HOSTS="%s:%s"\n' "$token_canary" "$host_canary" "$p_quota" > "$sb/quota-state/http.env"
	chmod 0600 "$sb/quota-state/http.env"
	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '.ok == true and .checks.quota_allowed_host.status == "pass"' >/dev/null || fail "already-ported allowed host failed: $out"

	printf 'QUOTA_HTTP_TOKEN="%s"\nQUOTA_ALLOWED_HOSTS="[fd00::1]"\n' "$token_canary" > "$sb/quota-state/http.env"
	chmod 0600 "$sb/quota-state/http.env"
	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '.ok == true and .checks.quota_allowed_host.status == "pass"' >/dev/null || fail "bracketed IPv6 allowed host failed: $out"

	# Check B failure: 403 Forbidden host regression (http.env lists host not active in running quota-mcp)
	local wrong_host="wrong-canary.example.test"
	printf 'QUOTA_HTTP_TOKEN="%s"\nQUOTA_ALLOWED_HOSTS="%s"\n' "$token_canary" "$wrong_host" > "$sb/quota-state/http.env"
	chmod 0600 "$sb/quota-state/http.env"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on 403 Forbidden host"
	printf '%s' "$out" | jq -e '.ok == false and .checks.quota_allowed_host.status == "fail" and .checks.quota_allowed_host.http_status == 403' >/dev/null || fail "expected 403 host regression failure: $out"
	assert_not_contains "$out" "$wrong_host" "web doctor must redact rejected host on failure"
	assert_not_contains "$out" "$token_canary" "web doctor must redact token on 403 failure"

	# Check B failure: unsafe 0644 http.env permissions
	chmod 0644 "$sb/quota-state/http.env"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on 0644 http.env"
	printf '%s' "$out" | jq -e '.ok == false and .checks.quota_allowed_host.status == "fail" and .checks.quota_allowed_host.error_code == "http_env_unsafe_permissions"' >/dev/null || fail "expected 0644 http.env failure: $out"
	assert_contains "$out" "permissions" "unsafe http.env error mentions permissions"

	# Check B failure: oversized http.env (> 16 KiB) rejected before reading
	"$REAL_PYTHON3" -c '
import sys
p, tok, h = sys.argv[1:4]
pad = " " * (17 * 1024)
open(p, "w").write(f"QUOTA_HTTP_TOKEN=\"{tok}\"\nQUOTA_ALLOWED_HOSTS=\"{h}\" #{pad}\n")
' "$sb/quota-state/http.env" "$token_canary" "$host_canary"
	chmod 0600 "$sb/quota-state/http.env"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on oversized http.env"
	printf '%s' "$out" | jq -e '.ok == false and .checks.quota_allowed_host.status == "fail" and .checks.quota_allowed_host.error_code == "http_env_too_large"' >/dev/null || fail "expected oversized http.env failure: $out"
	assert_not_contains "$out" "$host_canary" "web doctor must redact host on oversized http.env"
	assert_not_contains "$out" "$token_canary" "web doctor must redact token on oversized http.env"

	# Check B failure: symlinked http.env
	printf 'QUOTA_HTTP_TOKEN="%s"\nQUOTA_ALLOWED_HOSTS="%s"\n' "$token_canary" "$host_canary" > "$sb/real-http.env"
	chmod 0600 "$sb/real-http.env"
	rm -f "$sb/quota-state/http.env"
	ln -s "$sb/real-http.env" "$sb/quota-state/http.env"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on symlinked http.env"
	printf '%s' "$out" | jq -e '.ok == false and .checks.quota_allowed_host.status == "fail" and .checks.quota_allowed_host.error_code == "http_env_symlink"' >/dev/null || fail "expected symlink http.env failure: $out"
	assert_contains "$out" "symlink" "symlinked http.env failure mentions symlink"

	# Check B skip: absent http.env
	rm -f "$sb/quota-state/http.env"
	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '.ok == true and .checks.quota_allowed_host.status == "skip"' >/dev/null || fail "expected absent http.env skip: $out"

	# 4. Check C variants: stopped kb-mcp skips cleanly; SSE passes; leaked write tool fails; HTTP 500 fails
	run_proj "$sb" web stop kb-mcp >/dev/null
	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '.ok == true and .checks.kb_mcp_write_fence.status == "skip"' >/dev/null || fail "stopped kb-mcp must skip write-fence check: $out"
	run_proj "$sb" web rm kb-mcp --yes >/dev/null

	cat > "$sb/mock-kb.py" <<'MOCK_KB'
import http.server, json, os, sys

port = int(sys.argv[1])
mode = sys.argv[2]

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        return
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        self.send_response(404)
        self.end_headers()
    def do_POST(self):
        if self.path != "/mcp":
            self.send_response(404)
            self.end_headers()
            return
        if mode == "http500":
            self.send_response(500)
            self.end_headers()
            self.wfile.write(b'internal error')
            return
        if mode == "reset":
            self.connection.close()
            return
        if mode == "badjson":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{not-valid-json')
            return
        tools = [{"name": "kb_search"}, {"name": "kb_get"}]
        if mode == "leak":
            tools.append({"name": "kb_promote"})
        payload = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"tools": tools}}).encode("utf-8")
        if mode == "sse":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"event: message\ndata: " + payload + b"\n\n")
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
MOCK_KB

	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure kb-mcp "$p_kb" --json -- \
		"$REAL_PYTHON3" "$sb/mock-kb.py" "$p_kb" sse >/dev/null
	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '.ok == true and .checks.kb_mcp_write_fence.status == "pass" and .checks.kb_mcp_write_fence.tool_count == 2' >/dev/null || fail "SSE /mcp tools/list check failed: $out"

	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure kb-mcp "$p_kb" --reload --json -- \
		"$REAL_PYTHON3" "$sb/mock-kb.py" "$p_kb" leak >/dev/null
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail when unauthenticated /mcp exposes kb_promote"
	printf '%s' "$out" | jq -e '.ok == false and .checks.kb_mcp_write_fence.status == "fail" and .checks.kb_mcp_write_fence.exposed_write_tools == ["kb_promote"]' >/dev/null || fail "expected leaked write tool detection: $out"

	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure kb-mcp "$p_kb" --reload --json -- \
		"$REAL_PYTHON3" "$sb/mock-kb.py" "$p_kb" http500 >/dev/null
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail when /mcp returns HTTP 500"
	printf '%s' "$out" | jq -e '.ok == false and .checks.kb_mcp_write_fence.status == "fail" and .checks.kb_mcp_write_fence.error_code == "http_status_error"' >/dev/null || fail "expected /mcp HTTP 500 failure: $out"

	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure kb-mcp "$p_kb" --reload --json -- \
		"$REAL_PYTHON3" "$sb/mock-kb.py" "$p_kb" reset >/dev/null
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail with categorical code on /mcp reset"
	printf '%s' "$out" | jq -e '.ok == false and .checks.kb_mcp_write_fence.status == "fail" and (.checks.kb_mcp_write_fence.error_code | IN("connection_reset", "invalid_http_response"))' >/dev/null || fail "expected categorical /mcp transport failure: $out"
	assert_not_contains "$out" "Traceback" "categorical diagnostics never expose tracebacks"
	assert_not_contains "$out" "Errno" "categorical diagnostics never expose raw errno text"

	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure kb-mcp "$p_kb" --reload --json -- \
		"$REAL_PYTHON3" "$sb/mock-kb.py" "$p_kb" badjson >/dev/null
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail cleanly on malformed /mcp JSON"
	printf '%s' "$out" | jq -e '.ok == false and .checks.kb_mcp_write_fence.status == "fail" and .checks.kb_mcp_write_fence.error_code == "mcp_invalid_jsonrpc"' >/dev/null || fail "expected mcp_invalid_jsonrpc failure: $out"
	assert_not_contains "$out" "Expecting property name" "categorical JSON error never leaks parser internals"

	run_proj "$sb" web rm kb-mcp --yes >/dev/null
	run_proj "$sb" web rm quota-mcp --yes >/dev/null

	# 5. Check A failure modes: port-conflict, symlinked .stopped marker, non-200 /health
	PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" "$REAL_PYTHON3" -c '
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): return
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
' "$p_conflict" &
	local rogue_pid=$!
	sleep 0.2
	printf 'conflict-svc\t%s\techo rogue\n' "$p_conflict" >> "$sb/state/web.tsv"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	kill "$rogue_pid" 2>/dev/null || true
	wait "$rogue_pid" 2>/dev/null || true
	assert_eq "$rc" "1" "web doctor must fail on port-conflict"
	printf '%s' "$out" | jq -e '(.checks.services.items | map(select(.name == "conflict-svc" and .status == "fail" and .service_status == "port-conflict" and .port_conflict == true)) | length == 1)' >/dev/null || fail "expected port-conflict item: $out"
	awk -F'\t' '$1 != "conflict-svc"' "$sb/state/web.tsv" > "$sb/state/web.tsv.tmp" && mv "$sb/state/web.tsv.tmp" "$sb/state/web.tsv"

	# Symlinked .stopped marker must fail closed
	printf 'symlinked\n' > "$sb/stopped-target"
	rm -f "$sb/state/web-run/demo-stopped.stopped"
	ln -s "$sb/stopped-target" "$sb/state/web-run/demo-stopped.stopped"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on symlinked .stopped marker"
	printf '%s' "$out" | jq -e '(.checks.services.items | map(select(.name == "demo-stopped" and .status == "fail")) | length == 1)' >/dev/null || fail "expected symlinked .stopped failure: $out"
	rm -f "$sb/state/web-run/demo-stopped.stopped"
	run_proj "$sb" web rm demo-stopped --yes >/dev/null

	# Service returning HTTP 500 on /health fails Check A
	cat > "$sb/bad-health.py" <<'BAD_HEALTH'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): return
    def do_GET(self):
        self.send_response(500)
        self.end_headers()
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
BAD_HEALTH
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure bad-svc "$p_badhealth" --json -- \
		"$REAL_PYTHON3" "$sb/bad-health.py" "$p_badhealth" >/dev/null
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on non-200 /health"
	printf '%s' "$out" | jq -e '(.checks.services.items | map(select(.name == "bad-svc" and .status == "fail" and .http_status == 500 and .error_code == "http_status_error")) | length == 1)' >/dev/null || fail "expected HTTP 500 /health failure: $out"
	run_proj "$sb" web rm bad-svc --yes >/dev/null

	# 6. Round 1 Blocking #2: mismatched child_starttime fails; unrelated listener outside child_pid tree fails as port-conflict
	local p_child p_unrelated
	p_child=$(alloc_free_port)
	p_unrelated=$(alloc_free_port)

	cat > "$sb/ok-health.py" <<'OK_HEALTH'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): return
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
OK_HEALTH
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure child-chk "$p_child" --json -- \
		"$REAL_PYTHON3" "$sb/ok-health.py" "$p_child" >/dev/null
	"$REAL_PYTHON3" -c '
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["child_starttime"] = "999999999"
open(p, "w").write(json.dumps(d))
' "$sb/state/web-run/child-chk.supervisor.json"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on mismatched child_starttime"
	printf '%s' "$out" | jq -e '(.checks.services.items | map(select(.name == "child-chk" and .status == "fail" and .error_code == "child_identity_mismatch")) | length == 1)' >/dev/null || fail "expected child_identity_mismatch: $out"
	run_proj "$sb" web rm child-chk --yes >/dev/null

	# Port held by unrelated process while supervised sleep 60 runs without listening
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start sleep-svc "$p_unrelated" -- sleep 60 >/dev/null
	PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" "$REAL_PYTHON3" "$sb/ok-health.py" "$p_unrelated" &
	local outside_pid=$!
	"$REAL_PYTHON3" -c '
import socket, sys, time
port = int(sys.argv[1])
for _ in range(40):
    s = socket.socket()
    try:
        s.connect(("127.0.0.1", port))
        s.close()
        sys.exit(0)
    except OSError:
        s.close()
        time.sleep(0.05)
sys.exit(1)
' "$p_unrelated"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	kill "$outside_pid" 2>/dev/null || true
	wait "$outside_pid" 2>/dev/null || true
	assert_eq "$rc" "1" "web doctor must flag listener outside child_pid tree as port-conflict"
	printf '%s' "$out" | jq -e '(.checks.services.items | map(select(.name == "sleep-svc" and .status == "fail" and .service_status == "port-conflict" and .port_conflict == true and .error_code == "port_conflict")) | length == 1)' >/dev/null || fail "expected port-conflict for outside listener: $out"
	run_proj "$sb" web rm sleep-svc --yes >/dev/null

	# 7. Round 1 & Round 2 Blocking #1: status-only read stops strictly at status-line \n without consuming body bytes, passes stalled-body /health, and bounds total runtime < 2s with deadline_exceeded
	"$REAL_PYTHON3" - "$PROJ_DIR/web-doctor.py" <<'TEST_STATUS_DELIM'
import importlib.util
import socket
import sys
import threading
import time

doc_path = sys.argv[1]
spec = importlib.util.spec_from_file_location("web_doctor", doc_path)
web_doctor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(web_doctor)

def run_single_packet_case(payload):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    port = srv.getsockname()[1]
    keep_open = threading.Event()
    def serve():
        try:
            conn, _ = srv.accept()
            try:
                conn.recv(1024)
                conn.sendall(payload)
                keep_open.wait(2.0)
            finally:
                conn.close()
        finally:
            srv.close()
    t = threading.Thread(target=serve, daemon=True)
    t.start()

    recv_sizes = []
    read_chunks = []
    unread_at_close = []
    real_socket_cls = socket.socket

    class SpySocket:
        def __new__(cls, *args, **kwargs):
            if "fileno" in kwargs:
                return real_socket_cls(*args, **kwargs)
            return super().__new__(cls)
        def __init__(self, *args, **kwargs):
            self._sock = real_socket_cls(*args, **kwargs)
        def settimeout(self, timeout):
            return self._sock.settimeout(timeout)
        def connect(self, addr):
            return self._sock.connect(addr)
        def send(self, data):
            return self._sock.send(data)
        def recv(self, bufsize, flags=0):
            recv_sizes.append(bufsize)
            chunk = self._sock.recv(bufsize, flags)
            if flags == 0:
                read_chunks.append(chunk)
            return chunk
        def close(self):
            try:
                unread_at_close.append(self._sock.recv(4096, socket.MSG_PEEK | socket.MSG_DONTWAIT))
            except BlockingIOError:
                unread_at_close.append(b"")
            return self._sock.close()

    web_doctor.socket.socket = SpySocket
    try:
        dl = time.monotonic() + 1.5
        status = web_doctor.probe_http_status_only(
            port, "GET", "/health", [("Host", f"127.0.0.1:{port}"), ("Connection", "close")], dl
        )
        return status, recv_sizes, b"".join(read_chunks), b"".join(unread_at_close)
    except Exception as exc:
        return exc, recv_sizes, b"".join(read_chunks), b"".join(unread_at_close)
    finally:
        web_doctor.socket.socket = real_socket_cls
        keep_open.set()
        t.join(timeout=1.0)

payload = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 10\r\n\r\nSECRETBODY"
res, sizes, consumed, unread = run_single_packet_case(payload)
assert res == 200, f"expected HTTP 200, got {res!r}"
assert consumed == b"HTTP/1.1 200 OK\r\n", f"consumed wrong bytes: {consumed!r}"
assert len(consumed) == 17, f"expected strictly 17 status-line bytes consumed, got {len(consumed)}"
assert sizes and max(sizes) == 1, f"expected strict recv(1) calls, got {sizes}"
assert b"SECRETBODY" not in consumed, "body bytes were consumed past status line"
assert unread == payload[17:], f"expected unread tail {payload[17:]!r}, got {unread!r}"

long_payload = b"HTTP/1.1 200 " + (b"A" * 300) + b"\r\n"
res_long, sizes_long, consumed_long, _ = run_single_packet_case(long_payload)
assert isinstance(res_long, web_doctor.ProbeError) and res_long.code == "response_too_large", f"expected response_too_large, got {res_long!r}"
assert len(consumed_long) == web_doctor.MAX_HEALTH_STATUS_BYTES, f"expected cap {web_doctor.MAX_HEALTH_STATUS_BYTES}, read {len(consumed_long)}"
assert sizes_long and max(sizes_long) == 1
TEST_STATUS_DELIM

	cat > "$sb/stall-health.py" <<'STALL_HEALTH'
import socket, sys, threading, time
port = int(sys.argv[1])
mode = sys.argv[2]
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", port))
srv.listen(16)
def handle(conn):
    try:
        conn.recv(1024)
        if mode == "stalled_after_status":
            conn.sendall(b"HTTP/1.1 200 OK\r\n")
        elif mode == "stalled_body":
            conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n")
        time.sleep(5.0)
    except OSError:
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass
while True:
    c, _ = srv.accept()
    threading.Thread(target=handle, args=(c,), daemon=True).start()
STALL_HEALTH

	local p_safter p_sbody
	p_safter=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure stall-after-status "$p_safter" --json -- \
		"$REAL_PYTHON3" "$sb/stall-health.py" "$p_safter" stalled_after_status >/dev/null
	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '.ok == true and .duration_ms < 1000 and (.checks.services.items | map(select(.name == "stall-after-status" and .status == "pass" and .http_status == 200)) | length == 1)' >/dev/null || fail "stalled-after-status /health must succeed fast: $out"
	run_proj "$sb" web rm stall-after-status --yes >/dev/null

	p_sbody=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure stall-body "$p_sbody" --json -- \
		"$REAL_PYTHON3" "$sb/stall-health.py" "$p_sbody" stalled_body >/dev/null
	out=$(run_proj "$sb" web doctor --json 2>&1)
	printf '%s' "$out" | jq -e '.ok == true and .duration_ms < 1000 and (.checks.services.items | map(select(.name == "stall-body" and .status == "pass" and .http_status == 200)) | length == 1)' >/dev/null || fail "stalled-body /health must succeed fast without reading body: $out"
	run_proj "$sb" web rm stall-body --yes >/dev/null

	local idx p_stalled stalled_ports=()
	for idx in 1 2 3 4; do
		p_stalled=$(alloc_free_port)
		stalled_ports+=("$p_stalled")
		PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web ensure "stall-$idx" "$p_stalled" --json -- \
			"$REAL_PYTHON3" "$sb/stall-health.py" "$p_stalled" stalled_head >/dev/null
	done

	local wall_res wall_ms
	wall_res=$("$REAL_PYTHON3" -c '
import json, subprocess, sys, time
t0 = time.monotonic()
proc = subprocess.run(sys.argv[1:], capture_output=True, text=True)
ms = int((time.monotonic() - t0) * 1000)
print(json.dumps({"rc": proc.returncode, "wall_ms": ms, "out": proc.stdout}))
' env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u GH_HOST -u QUOTA_HTTP_TOKEN -u QUOTA_ALLOWED_HOSTS \
		HOME="$sb/home" CODEX_HOME="$sb/home/.codex" CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" \
		PROJ_CACHE="$sb/cache" PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb/state/web.tsv" PROJ_WEB_LOGS="$sb/state/web-logs" \
		PROJ_WEB_RUN="$sb/state/web-run" PROJ_WEB_LOCK="$sb/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" ORCA_BOTS_DIR="$sb/orca-bots" KB_ROOT="$sb/kb" \
		"$PROJ_BIN" web doctor --json)
	wall_ms=$(printf '%s' "$wall_res" | jq -r '.wall_ms')
	[ "$wall_ms" -lt 2000 ] || fail "4 stalled services exceeded 2s wall clock (${wall_ms}ms): $wall_res"
	printf '%s' "$wall_res" | jq -e '
		.rc == 1 and
		(.out | fromjson | .ok == false and .duration_ms < 2000 and
			([.checks.services.items[] | select(.error_code == "http_timeout" or .error_code == "deadline_exceeded")] | length == 4) and
			([.checks.services.items[] | select(.error_code == "deadline_exceeded")] | length >= 1)
		)
	' >/dev/null || fail "4 stalled services deadline assertions failed: $wall_res"

	for idx in 1 2 3 4; do
		run_proj "$sb" web rm "stall-$idx" --yes >/dev/null
	done

	# 8. Round 2 Blocking #1b & Round 3 Zero-FS Expiry + Bounded web.tsv/http.env Reads
	local sb_fi p_pre p_slow p_later p_post p_fi_quota p_fi_kb fi_res fi_wall_ms
	sb_fi=$(make_sandbox)
	p_pre=$(alloc_free_port)
	p_slow=$(alloc_free_port)
	p_later=$(alloc_free_port)
	p_post=$(alloc_free_port)
	p_fi_quota=$(alloc_free_port)
	p_fi_kb=$(alloc_free_port)
	mkdir -p "$sb_fi/state/web-run"
	printf 'pre-stopped\t%s\techo pre\nslow-unstarted\t%s\techo slow\nlater-active\t%s\techo later\npost-stopped\t%s\techo post\nquota-mcp\t%s\techo quota\nkb-mcp\t%s\techo kb\n' \
		"$p_pre" "$p_slow" "$p_later" "$p_post" "$p_fi_quota" "$p_fi_kb" > "$sb_fi/state/web.tsv"
	printf 'stopped\n' > "$sb_fi/state/web-run/pre-stopped.stopped"
	printf 'stopped\n' > "$sb_fi/state/web-run/post-stopped.stopped"

	fi_res=$("$REAL_PYTHON3" -c '
import json, subprocess, sys, time
t0 = time.monotonic()
proc = subprocess.run(sys.argv[1:], capture_output=True, text=True)
ms = int((time.monotonic() - t0) * 1000)
print(json.dumps({"rc": proc.returncode, "wall_ms": ms, "out": proc.stdout, "err": proc.stderr}))
' env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u GH_HOST -u QUOTA_HTTP_TOKEN -u QUOTA_ALLOWED_HOSTS \
		HOME="$sb_fi/home" CODEX_HOME="$sb_fi/home/.codex" CLAUDE_CONFIG_DIR="$sb_fi/home/.claude" \
		PI_CODING_AGENT_DIR="$sb_fi/home/.pi/agent" GH_CONFIG_DIR="$sb_fi/home/.config/gh" \
		QUOTA_STATE="$sb_fi/quota-state" PROJ_ROOT="$sb_fi/projects" PROJ_STATE="$sb_fi/state" \
		PROJ_CACHE="$sb_fi/cache" PROJ_SOURCES_FILE="$sb_fi/state/sources.tsv" PROJ_MANIFEST="$sb_fi/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb_fi/state/web.tsv" PROJ_WEB_LOGS="$sb_fi/state/web-logs" \
		PROJ_WEB_RUN="$sb_fi/state/web-run" PROJ_WEB_LOCK="$sb_fi/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" ORCA_BOTS_DIR="$sb_fi/orca-bots" KB_ROOT="$sb_fi/kb" \
		"$REAL_PYTHON3" -c '
import importlib.util, sys, time
spec = importlib.util.spec_from_file_location("web_doctor", sys.argv[1])
wd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wd)
orig_open_regular_at = wd.open_regular_at
post_expiry_log = sys.argv[2]
post_stopped_targets = {
    "later-active.stopped",
    "post-stopped.stopped",
    "quota-mcp.stopped",
    "kb-mcp.stopped",
}
def wrapped_open_regular_at(dir_fd, filename, max_bytes=None, required_modes=None):
    if filename in post_stopped_targets:
        with open(post_expiry_log, "a", encoding="utf-8") as fh:
            fh.write(filename + "\n")
        time.sleep(0.75)
    return orig_open_regular_at(dir_fd, filename, max_bytes=max_bytes, required_modes=required_modes)
wd.open_regular_at = wrapped_open_regular_at
wd.listening_inodes_for_port = lambda port: (time.sleep(3.0), (set(), False))[1]
sys.argv = [sys.argv[1], "--json"]
wd.main()
' "$PROJ_DIR/web-doctor.py" "$sb_fi/post-expiry-stopped.log")
	fi_wall_ms=$(printf '%s' "$fi_res" | jq -r '.wall_ms')
	[ "$fi_wall_ms" -lt 2000 ] || fail "stalled listener + 750ms stopped probe exceeded 2s wall clock (${fi_wall_ms}ms): $fi_res"
	[ ! -e "$sb_fi/post-expiry-stopped.log" ] || fail "zero .stopped marker reads may occur after deadline expiry: $(cat "$sb_fi/post-expiry-stopped.log")"
	printf '%s' "$fi_res" | jq -e '
		.rc == 1 and
		(.out | fromjson | .ok == false and .duration_ms < 2000 and
			(.checks.services.items | map(select(.name == "pre-stopped" and .status == "stopped" and .stopped_intentionally == true)) | length == 1) and
			(.checks.services.items | map(select(.name == "slow-unstarted" and .status == "fail" and .error_code == "deadline_exceeded")) | length == 1) and
			(.checks.services.items | map(select(.name == "later-active" and .status == "fail" and .error_code == "deadline_exceeded")) | length == 1) and
			(.checks.services.items | map(select(.name == "post-stopped" and .status == "fail" and .error_code == "deadline_exceeded" and .stopped_intentionally == false)) | length == 1) and
			(.checks.services.items | map(select(.name == "quota-mcp" and .status == "fail" and .error_code == "deadline_exceeded")) | length == 1) and
			(.checks.services.items | map(select(.name == "kb-mcp" and .status == "fail" and .error_code == "deadline_exceeded")) | length == 1) and
			(.checks.services.items | map(select(.error_code == "not_running")) | length == 0) and
			.checks.quota_allowed_host.status == "fail" and .checks.quota_allowed_host.error_code == "deadline_exceeded" and
			.checks.kb_mcp_write_fence.status == "fail" and .checks.kb_mcp_write_fence.error_code == "deadline_exceeded"
		)
	' >/dev/null || fail "fault-injected zero-FS expiry assertions failed: $fi_res"

	local sb_fi2 p_live fi2_res fi2_wall_ms
	sb_fi2=$(make_sandbox)
	p_live=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb_fi2" web ensure live-svc "$p_live" --json -- \
		"$REAL_PYTHON3" "$sb/ok-health.py" "$p_live" >/dev/null
	fi2_res=$("$REAL_PYTHON3" -c '
import json, subprocess, sys, time
t0 = time.monotonic()
proc = subprocess.run(sys.argv[1:], capture_output=True, text=True)
ms = int((time.monotonic() - t0) * 1000)
print(json.dumps({"rc": proc.returncode, "wall_ms": ms, "out": proc.stdout, "err": proc.stderr}))
' env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u GH_HOST -u QUOTA_HTTP_TOKEN -u QUOTA_ALLOWED_HOSTS \
		HOME="$sb_fi2/home" CODEX_HOME="$sb_fi2/home/.codex" CLAUDE_CONFIG_DIR="$sb_fi2/home/.claude" \
		PI_CODING_AGENT_DIR="$sb_fi2/home/.pi/agent" GH_CONFIG_DIR="$sb_fi2/home/.config/gh" \
		QUOTA_STATE="$sb_fi2/quota-state" PROJ_ROOT="$sb_fi2/projects" PROJ_STATE="$sb_fi2/state" \
		PROJ_CACHE="$sb_fi2/cache" PROJ_SOURCES_FILE="$sb_fi2/state/sources.tsv" PROJ_MANIFEST="$sb_fi2/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb_fi2/state/web.tsv" PROJ_WEB_LOGS="$sb_fi2/state/web-logs" \
		PROJ_WEB_RUN="$sb_fi2/state/web-run" PROJ_WEB_LOCK="$sb_fi2/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" ORCA_BOTS_DIR="$sb_fi2/orca-bots" KB_ROOT="$sb_fi2/kb" \
		"$REAL_PYTHON3" -c '
import importlib.util, sys, time
spec = importlib.util.spec_from_file_location("web_doctor", sys.argv[1])
wd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wd)
wd.collect_child_tree_pids = lambda child_pid: (time.sleep(3.0), {child_pid})[1]
sys.argv = [sys.argv[1], "--json"]
wd.main()
' "$PROJ_DIR/web-doctor.py")
	run_proj "$sb_fi2" web rm live-svc --yes >/dev/null
	fi2_wall_ms=$(printf '%s' "$fi2_res" | jq -r '.wall_ms')
	[ "$fi2_wall_ms" -lt 2000 ] || fail "stalled descendant walk exceeded 2s wall clock (${fi2_wall_ms}ms): $fi2_res"
	printf '%s' "$fi2_res" | jq -e '
		.rc == 1 and
		(.out | fromjson | .ok == false and .duration_ms < 2000 and
			(.checks.services.items | map(select(.name == "live-svc" and .status == "fail" and .error_code == "deadline_exceeded")) | length == 1)
		)
	' >/dev/null || fail "fault-injected descendant walk deadline assertions failed: $fi2_res"

	# Round 3 Case 2: delayed initial web.tsv read (> 2.0s) aborts < 2s with deadline_exceeded
	local sb_fi3 p_tsv fi3_res fi3_wall_ms
	sb_fi3=$(make_sandbox)
	p_tsv=$(alloc_free_port)
	mkdir -p "$sb_fi3/state"
	printf 'svc-tsv\t%s\techo hi\n' "$p_tsv" > "$sb_fi3/state/web.tsv"
	fi3_res=$("$REAL_PYTHON3" -c '
import json, subprocess, sys, time
t0 = time.monotonic()
proc = subprocess.run(sys.argv[1:], capture_output=True, text=True)
ms = int((time.monotonic() - t0) * 1000)
print(json.dumps({"rc": proc.returncode, "wall_ms": ms, "out": proc.stdout, "err": proc.stderr}))
' env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u GH_HOST -u QUOTA_HTTP_TOKEN -u QUOTA_ALLOWED_HOSTS \
		HOME="$sb_fi3/home" CODEX_HOME="$sb_fi3/home/.codex" CLAUDE_CONFIG_DIR="$sb_fi3/home/.claude" \
		PI_CODING_AGENT_DIR="$sb_fi3/home/.pi/agent" GH_CONFIG_DIR="$sb_fi3/home/.config/gh" \
		QUOTA_STATE="$sb_fi3/quota-state" PROJ_ROOT="$sb_fi3/projects" PROJ_STATE="$sb_fi3/state" \
		PROJ_CACHE="$sb_fi3/cache" PROJ_SOURCES_FILE="$sb_fi3/state/sources.tsv" PROJ_MANIFEST="$sb_fi3/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb_fi3/state/web.tsv" PROJ_WEB_LOGS="$sb_fi3/state/web-logs" \
		PROJ_WEB_RUN="$sb_fi3/state/web-run" PROJ_WEB_LOCK="$sb_fi3/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" ORCA_BOTS_DIR="$sb_fi3/orca-bots" KB_ROOT="$sb_fi3/kb" \
		"$REAL_PYTHON3" -c '
import importlib.util, sys, time
spec = importlib.util.spec_from_file_location("web_doctor", sys.argv[1])
wd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wd)
orig_open_regular_at = wd.open_regular_at
def slow_web_tsv(dir_fd, filename, max_bytes=None, required_modes=None):
    if filename == "web.tsv":
        time.sleep(2.5)
    return orig_open_regular_at(dir_fd, filename, max_bytes=max_bytes, required_modes=required_modes)
wd.open_regular_at = slow_web_tsv
sys.argv = [sys.argv[1], "--json"]
wd.main()
' "$PROJ_DIR/web-doctor.py")
	fi3_wall_ms=$(printf '%s' "$fi3_res" | jq -r '.wall_ms')
	[ "$fi3_wall_ms" -lt 2000 ] || fail "delayed web.tsv read exceeded 2s wall clock (${fi3_wall_ms}ms): $fi3_res"
	printf '%s' "$fi3_res" | jq -e '
		.rc == 1 and
		(.out | fromjson | .ok == false and .duration_ms < 2000 and
			.checks.services.status == "fail" and
			.checks.services.error_code == "deadline_exceeded" and
			.checks.services.detail == "deadline_exceeded" and
			.checks.quota_allowed_host.status == "fail" and
			.checks.quota_allowed_host.error_code == "deadline_exceeded" and
			.checks.kb_mcp_write_fence.status == "fail" and
			.checks.kb_mcp_write_fence.error_code == "deadline_exceeded"
		)
	' >/dev/null || fail "delayed initial web.tsv deadline assertions failed: $fi3_res"

	# Round 3 Case 3: delayed http.env read (> 2.0s) in Check B aborts < 2s with deadline_exceeded
	local sb_fi4 p_qenv fi4_res fi4_wall_ms
	sb_fi4=$(make_sandbox)
	p_qenv=$(alloc_free_port)
	mkdir -p "$sb_fi4/quota-state"
	chmod 0700 "$sb_fi4/quota-state"
	printf 'QUOTA_HTTP_TOKEN="canary_tok_fi4"\nQUOTA_ALLOWED_HOSTS="fi4.example.test"\n' > "$sb_fi4/quota-state/http.env"
	chmod 0600 "$sb_fi4/quota-state/http.env"
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb_fi4" web ensure quota-mcp "$p_qenv" --json -- \
		"$REAL_PYTHON3" "$sb/ok-health.py" "$p_qenv" >/dev/null
	fi4_res=$("$REAL_PYTHON3" -c '
import json, subprocess, sys, time
t0 = time.monotonic()
proc = subprocess.run(sys.argv[1:], capture_output=True, text=True)
ms = int((time.monotonic() - t0) * 1000)
print(json.dumps({"rc": proc.returncode, "wall_ms": ms, "out": proc.stdout, "err": proc.stderr}))
' env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u GH_HOST -u QUOTA_HTTP_TOKEN -u QUOTA_ALLOWED_HOSTS \
		HOME="$sb_fi4/home" CODEX_HOME="$sb_fi4/home/.codex" CLAUDE_CONFIG_DIR="$sb_fi4/home/.claude" \
		PI_CODING_AGENT_DIR="$sb_fi4/home/.pi/agent" GH_CONFIG_DIR="$sb_fi4/home/.config/gh" \
		QUOTA_STATE="$sb_fi4/quota-state" PROJ_ROOT="$sb_fi4/projects" PROJ_STATE="$sb_fi4/state" \
		PROJ_CACHE="$sb_fi4/cache" PROJ_SOURCES_FILE="$sb_fi4/state/sources.tsv" PROJ_MANIFEST="$sb_fi4/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb_fi4/state/web.tsv" PROJ_WEB_LOGS="$sb_fi4/state/web-logs" \
		PROJ_WEB_RUN="$sb_fi4/state/web-run" PROJ_WEB_LOCK="$sb_fi4/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" ORCA_BOTS_DIR="$sb_fi4/orca-bots" KB_ROOT="$sb_fi4/kb" \
		"$REAL_PYTHON3" -c '
import importlib.util, sys, time
spec = importlib.util.spec_from_file_location("web_doctor", sys.argv[1])
wd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wd)
orig_open_regular_at = wd.open_regular_at
def slow_http_env(dir_fd, filename, max_bytes=None, required_modes=None):
    if filename == "http.env":
        time.sleep(2.5)
    return orig_open_regular_at(dir_fd, filename, max_bytes=max_bytes, required_modes=required_modes)
wd.open_regular_at = slow_http_env
sys.argv = [sys.argv[1], "--json"]
wd.main()
' "$PROJ_DIR/web-doctor.py")
	run_proj "$sb_fi4" web rm quota-mcp --yes >/dev/null
	fi4_wall_ms=$(printf '%s' "$fi4_res" | jq -r '.wall_ms')
	[ "$fi4_wall_ms" -lt 2000 ] || fail "delayed http.env read exceeded 2s wall clock (${fi4_wall_ms}ms): $fi4_res"
	printf '%s' "$fi4_res" | jq -e '
		.rc == 1 and
		(.out | fromjson | .ok == false and .duration_ms < 2000 and
			.checks.quota_allowed_host.status == "fail" and
			.checks.quota_allowed_host.error_code == "deadline_exceeded"
		)
	' >/dev/null || fail "delayed http.env deadline assertions failed: $fi4_res"
}

# ----------------------------------------------------------------------------
test_proj_web_launcher_subreaper_and_security() {
	local sb repo_root out rc=0
	sb=$(make_sandbox)
	repo_root=$(cd "$PROJ_DIR/../.." && pwd)

	# 0. Verify web launcher status/stop are strictly read-only when $PROJ_STATE is absent
	out=$(run_proj "$sb" web launcher status --json)
	printf '%s' "$out" | jq -e '.status == "stopped" and .running == false and .socket_safe == true' >/dev/null || fail "launcher status empty check failed: $out"
	[ ! -e "$sb/state" ] || fail "web launcher status must not create PROJ_STATE"
	out=$(run_proj "$sb" web launcher stop --json)
	printf '%s' "$out" | jq -e '.action == "already_stopped" and .status == "stopped"' >/dev/null || fail "launcher stop empty check failed: $out"
	[ ! -e "$sb/state" ] || fail "web launcher stop must not create PROJ_STATE"

	# 1. Start sandboxed launcher outside an inner PR_SET_CHILD_SUBREAPER wrapper, launch both a
	#    proj web start health service and real quota serve via proj web ensure from INSIDE the
	#    subreaper, tear down the subreaper with SIGKILL sweep, and verify full survival.
	local p_svc p_quota
	p_svc=$(alloc_free_port)
	p_quota=$(alloc_free_port)
	mkdir -p "$sb/quota-state" "$sb/outside"
	chmod 0700 "$sb/quota-state"
	printf 'OUTSIDE_LAUNCHER_CANARY\n' > "$sb/outside/canary.txt"

	mkdir -p "$sb/state/web-run/.launcher"
	chmod 0700 "$sb/state/web-run" "$sb/state/web-run/.launcher"
	: > "$sb/state/web-run/.launcher/launcher.log"
	chmod 0644 "$sb/state/web-run/.launcher/launcher.log"

	local token_canary="tok_launcher_canary_${PROJ_TEST_RUN_ID}_99"
	local pair_canary="orca_pair_canary_${PROJ_TEST_RUN_ID}_99"
	local sess_canary="sess_launcher_canary_${PROJ_TEST_RUN_ID}_99"
	local kb_canary="kb_launcher_canary_${PROJ_TEST_RUN_ID}_99"
	local ds_canary="ds_launcher_canary_${PROJ_TEST_RUN_ID}_99"

	out=$(env \
		ORCA_AGENT_SESSION_ID="$sess_canary" \
		ORCA_PAIRING_CODE="$pair_canary" \
		QUOTA_HTTP_TOKEN="$token_canary" \
		KB_MCP_TOKEN="$kb_canary" \
		DEEPSEEK_API_KEY="$ds_canary" \
		HOME="$sb/home" CODEX_HOME="$sb/home/.codex" CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" \
		PROJ_CACHE="$sb/cache" PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb/state/web.tsv" PROJ_WEB_LOGS="$sb/state/web-logs" \
		PROJ_WEB_RUN="$sb/state/web-run" PROJ_WEB_LOCK="$sb/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" ORCA_BOTS_DIR="$sb/orca-bots" KB_ROOT="$sb/kb" \
		"$PROJ_BIN" web launcher start --allow-non-pid1 --json)
	printf '%s' "$out" | jq -e '.action == "started" and .status == "running" and .socket_safe == true and .pid > 1' >/dev/null || fail "launcher start failed: $out"
	local launcher_pid
	launcher_pid=$(printf '%s' "$out" | jq -r '.pid')

	# Security checks on file modes and launcher /proc environ sanitization
	assert_eq "$(stat -c '%a' "$sb/state/web-run")" "700" "web-run dir must be 0700"
	assert_eq "$(stat -c '%a' "$sb/state/web-run/.launcher")" "700" ".launcher dir must be 0700"
	assert_eq "$(stat -c '%a' "$sb/state/web-run/.launcher/launcher.sock")" "600" "launcher.sock must be 0600"
	assert_eq "$(stat -c '%a' "$sb/state/web-run/.launcher/launcher.meta")" "600" "launcher.meta must be 0600"
	assert_eq "$(stat -c '%a' "$sb/state/web-run/.launcher/launcher.lock")" "600" "launcher.lock must be 0600"
	assert_eq "$(stat -c '%a' "$sb/state/web-run/.launcher/launcher.log")" "600" "pre-existing 0644 launcher.log must be tightened to 0600"

	"$REAL_PYTHON3" -c '
import sys
pid = int(sys.argv[1])
canaries = sys.argv[2:]
env_bytes = open(f"/proc/{pid}/environ", "rb").read()
for c in canaries:
    assert c.encode("utf-8") not in env_bytes, f"canary leaked into launcher /proc/{pid}/environ"
' "$launcher_pid" "$sess_canary" "$pair_canary" "$token_canary" "$kb_canary" "$ds_canary"

	cat > "$sb/health-svc.py" <<'HEALTH_SVC'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): return
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "11")
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        self.send_response(404)
        self.end_headers()
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
HEALTH_SVC

	local subreaper_out
	subreaper_out=$("$REAL_PYTHON3" - "$PROJ_BIN" "$repo_root" "$REAL_PYTHON3" "$sb" "$p_svc" "$p_quota" "$PROJ_TEST_RUN_ID" \
		"$sess_canary" "$pair_canary" "$token_canary" "$kb_canary" "$ds_canary" <<'TEST_SUBREAPER_SURVIVAL'
import ctypes, json, os, signal, subprocess, sys, time, urllib.request

proj_bin, repo_root, py_bin, sb, p_svc, p_quota, run_id = sys.argv[1:8]
canaries = sys.argv[8:]
libc = ctypes.CDLL("libc.so.6", use_errno=True)
PR_SET_CHILD_SUBREAPER = 36
PR_GET_CHILD_SUBREAPER = 37

env = {
    "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
    "HOME": f"{sb}/home",
    "CODEX_HOME": f"{sb}/home/.codex",
    "CLAUDE_CONFIG_DIR": f"{sb}/home/.claude",
    "PI_CODING_AGENT_DIR": f"{sb}/home/.pi/agent",
    "GH_CONFIG_DIR": f"{sb}/home/.config/gh",
    "QUOTA_STATE": f"{sb}/quota-state",
    "PROJ_ROOT": f"{sb}/projects",
    "PROJ_STATE": f"{sb}/state",
    "PROJ_CACHE": f"{sb}/cache",
    "PROJ_SOURCES_FILE": f"{sb}/state/sources.tsv",
    "PROJ_MANIFEST": f"{sb}/state/installed.tsv",
    "PROJ_WEB_REGISTRY": f"{sb}/state/web.tsv",
    "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
    "PROJ_WEB_RUN": f"{sb}/state/web-run",
    "PROJ_WEB_LOCK": f"{sb}/state/web.lock",
    "PROJ_TEST_RUN_ID": run_id,
    "ORCA_BOTS_DIR": f"{sb}/orca-bots",
    "KB_ROOT": f"{sb}/kb",
    "PROJ_WEB_START_WAIT_MS": "5000",
    "GIT_TERMINAL_PROMPT": "0",
    "ORCA_AGENT_SESSION_ID": canaries[0],
    "ORCA_PAIRING_CODE": canaries[1],
    "QUOTA_HTTP_TOKEN": canaries[2],
    "KB_MCP_TOKEN": canaries[3],
    "DEEPSEEK_API_KEY": canaries[4],
}

def read_ppid(pid):
    raw = open(f"/proc/{pid}/stat", "r", encoding="utf-8").read().strip()
    return int(raw[raw.rfind(")") + 2:].split()[1])

ready_r, ready_w = os.pipe()
td_r, td_w = os.pipe()
done_r, done_w = os.pipe()

pid_reaper = os.fork()
if pid_reaper == 0:
    os.close(ready_r); os.close(td_w); os.close(done_r)
    assert libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
    val = ctypes.c_int(0)
    assert libc.prctl(PR_GET_CHILD_SUBREAPER, ctypes.byref(val), 0, 0, 0) == 0 and val.value == 1

    ar, aw = os.pipe()
    agent = subprocess.Popen(
        [py_bin, "-c", f"""
import os, signal, subprocess, sys, time
signal.signal(signal.SIGTERM, lambda s, f: sys.exit(0))
subprocess.run(["bash", {proj_bin!r}, "web", "start", "repro-svc", {p_svc!r}, "--", {py_bin!r}, {f"{sb}/health-svc.py"!r}, {p_svc!r}], stdout=subprocess.DEVNULL, check=True)
subprocess.run(["bash", {proj_bin!r}, "web", "ensure", "quota-mcp", {p_quota!r}, "--json", "--", f"{repo_root}/tools/quota/quota", "serve", "--port", {p_quota!r}, "--host", "127.0.0.1"], stdout=subprocess.DEVNULL, check=True)
os.write({aw}, b"1")
os.close({aw})
while True:
    time.sleep(10)
"""],
        env=env,
        start_new_session=True,
        pass_fds=(aw,),
    )
    os.close(aw)
    assert os.read(ar, 8) == b"1"
    os.close(ar)
    os.write(ready_w, json.dumps({"reaper_pid": os.getpid(), "agent_pid": agent.pid}).encode())
    os.close(ready_w)

    os.read(td_r, 8)
    os.close(td_r)
    try:
        os.killpg(agent.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    agent.wait(timeout=3)

    killed = []
    my_pid = os.getpid()
    dl = time.monotonic() + 2.0
    while time.monotonic() < dl:
        no_kids = False
        while True:
            try:
                wp, _ = os.waitpid(-1, os.WNOHANG)
                if wp == 0:
                    break
            except ChildProcessError:
                no_kids = True
                break
        if no_kids:
            break
        for e in os.listdir("/proc"):
            if not e.isdigit():
                continue
            p = int(e)
            if p <= 1 or p == my_pid:
                continue
            try:
                raw = open(f"/proc/{p}/stat", "r", encoding="utf-8").read().strip()
                f = raw[raw.rfind(")") + 2:].split()
                if f[0] not in ("Z", "X", "x") and int(f[1]) == my_pid:
                    os.kill(p, signal.SIGKILL)
                    killed.append(p)
            except OSError:
                continue
        time.sleep(0.05)

    os.write(done_w, json.dumps({"killed": killed}).encode())
    os.close(done_w)
    os._exit(0)

os.close(ready_w); os.close(td_r); os.close(done_w)
r_info = json.loads(os.read(ready_r, 4096).decode())
os.close(ready_r)
reaper_pid = r_info["reaper_pid"]

st_svc_before = json.loads(subprocess.check_output(["bash", proj_bin, "web", "status", "repro-svc", "--json"], env=env, text=True))
st_q_before = json.loads(subprocess.check_output(["bash", proj_bin, "web", "status", "quota-mcp", "--json"], env=env, text=True))
assert st_svc_before["status"] == "running" and st_svc_before["launcher_used"] is True
assert st_q_before["status"] == "running" and st_q_before["launcher_used"] is True
assert st_svc_before["supervisor_ppid"] != reaper_pid
assert st_q_before["supervisor_ppid"] != reaper_pid

# Ensure zero secret/session canaries leaked into supervisor cmdline/environ or child environ
for st_obj in (st_svc_before, st_q_before):
    for p_check in (int(st_obj["pid"]), int(st_obj["child_pid"])):
        eb = open(f"/proc/{p_check}/environ", "rb").read()
        cb = open(f"/proc/{p_check}/cmdline", "rb").read()
        for c in canaries:
            assert c.encode("utf-8") not in eb, f"canary leaked in /proc/{p_check}/environ"
            assert c.encode("utf-8") not in cb, f"canary leaked in /proc/{p_check}/cmdline"

os.write(td_w, b"go"); os.close(td_w)
d_info = json.loads(os.read(done_r, 4096).decode())
os.close(done_r)
os.waitpid(pid_reaper, 0)
assert d_info["killed"] == [], f"reaper should have killed 0 launcher-spawned pids, got {d_info}"

st_svc_after = json.loads(subprocess.check_output(["bash", proj_bin, "web", "status", "repro-svc", "--json"], env=env, text=True))
st_q_after = json.loads(subprocess.check_output(["bash", proj_bin, "web", "status", "quota-mcp", "--json"], env=env, text=True))
assert st_svc_after["status"] == "running" and st_svc_after["pid"] == st_svc_before["pid"] and st_svc_after["restarts"] == 0
assert st_q_after["status"] == "running" and st_q_after["pid"] == st_q_before["pid"] and st_q_after["restarts"] == 0

for port in (p_svc, p_quota):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
        assert resp.status == 200

print(json.dumps({"svc_pid": st_svc_after["pid"], "svc_child": st_svc_after["child_pid"], "q_pid": st_q_after["pid"], "q_child": st_q_after["child_pid"]}))
TEST_SUBREAPER_SURVIVAL
)
	local svc_pid q_pid
	svc_pid=$(printf '%s' "$subreaper_out" | jq -r '.svc_pid')
	q_pid=$(printf '%s' "$subreaper_out" | jq -r '.q_pid')

	# Launcher log must contain zero secret/canary values
	local canary_chk
	for canary_chk in "$sess_canary" "$pair_canary" "$token_canary" "$kb_canary" "$ds_canary"; do
		assert_file_not_contains "$sb/state/web-run/.launcher/launcher.log" "$canary_chk" "launcher.log must never contain secret/session canary"
	done

	# 2. Stopping the launcher must NOT stop already-running supervised services
	out=$(run_proj "$sb" web launcher stop --json)
	printf '%s' "$out" | jq -e '.action == "stopped" and .status == "stopped"' >/dev/null || fail "launcher stop failed: $out"
	local st_svc_stop st_q_stop
	st_svc_stop=$(run_proj "$sb" web status repro-svc --json)
	printf '%s' "$st_svc_stop" | jq -e --arg p "$svc_pid" '.status == "running" and .pid == $p and .restarts == 0' >/dev/null || fail "repro-svc stopped when launcher stopped (expected pid=$svc_pid): $st_svc_stop"
	st_q_stop=$(run_proj "$sb" web status quota-mcp --json)
	printf '%s' "$st_q_stop" | jq -e --arg p "$q_pid" '.status == "running" and .pid == $p and .restarts == 0' >/dev/null || fail "quota-mcp stopped when launcher stopped (expected pid=$q_pid): $st_q_stop"
	"$REAL_PYTHON3" -c '
import sys, urllib.request
for port in sys.argv[1:]:
    assert urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2).status == 200
' "$p_svc" "$p_quota"

	# 3. Restart launcher and verify raw socket security, abort cleanup, and >107-byte socket path support
	run_proj "$sb" web launcher start --allow-non-pid1 --json >/dev/null
	"$REAL_PYTHON3" - "$sb" "$PROJ_BIN" "$REAL_PYTHON3" <<'TEST_SOCKET_SECURITY'
import array, fcntl, json, os, socket, sys, time

sb, proj_bin, py_bin = sys.argv[1:4]
run_dir = os.path.join(sb, "state", "web-run", ".launcher")
canon_state = os.path.realpath(os.path.join(sb, "state"))
dfd = os.open(run_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
lock_path = os.path.join(sb, "state", "web.lock")
lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
fcntl.flock(lock_fd, fcntl.LOCK_EX)

def send_req(obj, close_after_ready=False, pass_lock_fd=None):
    sfd = os.open("launcher.sock", os.O_PATH | os.O_NOFOLLOW, dir_fd=dfd)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3.0)
    s.connect(f"/proc/self/fd/{sfd}")
    os.close(sfd)
    try:
        payload = obj if isinstance(obj, bytes) else (json.dumps(obj) + "\n").encode("utf-8")
        if pass_lock_fd is not None:
            sent = s.sendmsg(
                [payload],
                [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [pass_lock_fd]))],
            )
            if sent < len(payload):
                s.sendall(payload[sent:])
        else:
            s.sendall(payload)
        data = b""
        while b"\n" not in data:
            chunk = s.recv(4096)
            if not chunk:
                break
            data += chunk
        resp = json.loads(data.decode("utf-8")) if data else None
        if close_after_ready:
            s.close()
        return resp
    finally:
        try:
            s.close()
        except OSError:
            pass

try:
    r = send_req({"action": "launch", "name": "../bad", "port": 12345, "command": "sleep 5", "cwd": sb, "state_dir": canon_state})
    assert r["ok"] is False and r["error_code"] == "invalid_service_name", r

    r = send_req({"action": "launch", "name": "okname", "port": 12345, "command": "sleep 5", "cwd": sb, "state_dir": "/tmp/wrong-state"})
    assert r["ok"] is False and r["error_code"] == "state_dir_mismatch", r

    r = send_req({"action": "launch", "name": "okname", "port": 12345, "command": "sleep 5", "cwd": sb, "state_dir": canon_state, "env": {"EVIL": "1"}})
    assert r["ok"] is False and r["error_code"] == "unexpected_fields", r

    big = (b'{"action":"launch","name":"' + (b"a" * 70000) + b'"}\n')
    r = send_req(big)
    assert r["ok"] is False and r["error_code"] == "payload_too_large", r

    # Disconnecting after phase-1 ready must terminate supervisor cleanly without orphan processes
    r = send_req(
        {"action": "launch", "name": "abort-test", "port": 12345, "command": "sleep 60", "cwd": sb, "state_dir": canon_state},
        close_after_ready=True,
        pass_lock_fd=lock_fd,
    )
    assert r["ok"] is True and r["phase"] == "ready", r
    aborted_pid = int(r["pid"])
    dead = False
    for _ in range(40):
        if not os.path.exists(f"/proc/{aborted_pid}"):
            dead = True
            break
        time.sleep(0.05)
    assert dead, f"aborted supervisor pid {aborted_pid} was not terminated"
finally:
    os.close(lock_fd)
    os.close(dfd)
TEST_SOCKET_SECURITY

	run_proj "$sb" web rm repro-svc --yes >/dev/null
	run_proj "$sb" web rm quota-mcp --yes >/dev/null
	run_proj "$sb" web launcher stop --json >/dev/null

	# Symlinked, non-0600 (0644, 0700) launcher.sock, and non-0700 .launcher dir must fail closed
	local p_bad
	p_bad=$(alloc_free_port)
	ln -s "$sb/outside/canary.txt" "$sb/state/web-run/.launcher/launcher.sock"
	rc=0
	out=$(PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start sym-sock "$p_bad" -- sleep 60 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web start must fail closed on symlinked launcher.sock"
	assert_contains "$out" "symlinked launcher.sock" "symlinked launcher.sock diagnostic"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on symlinked launcher.sock"
	printf '%s' "$out" | jq -e '.ok == false and .checks.launcher.status == "fail" and .checks.launcher.error_code == "launcher_socket_symlink"' >/dev/null || fail "expected launcher_socket_symlink in doctor: $out"
	rm -f "$sb/state/web-run/.launcher/launcher.sock"

	"$REAL_PYTHON3" -c '
import os, socket, sys
ldir = sys.argv[1]
dfd = os.open(ldir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
orig = os.open(".", os.O_RDONLY)
os.fchdir(dfd)
s.bind("launcher.sock")
os.chmod("launcher.sock", 0o644)
os.fchdir(orig); os.close(orig); os.close(dfd)
s.close()
' "$sb/state/web-run/.launcher"
	rc=0
	out=$(PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start mode-sock "$p_bad" -- sleep 60 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web start must fail closed on 0644 launcher.sock"
	assert_contains "$out" "without exact 0600 mode" "0644 launcher.sock diagnostic"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on 0644 launcher.sock"
	printf '%s' "$out" | jq -e '.ok == false and .checks.launcher.status == "fail" and .checks.launcher.error_code == "launcher_socket_unsafe_permissions"' >/dev/null || fail "expected launcher_socket_unsafe_permissions in doctor: $out"

	# Exact 0700 check on launcher.sock and exact 0700 check on .launcher dir
	chmod 0700 "$sb/state/web-run/.launcher/launcher.sock"
	rc=0
	out=$(PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start mode-sock-700 "$p_bad" -- sleep 60 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web start must fail closed on 0700 launcher.sock"
	assert_contains "$out" "without exact 0600 mode" "0700 launcher.sock diagnostic"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on 0700 launcher.sock"
	printf '%s' "$out" | jq -e '.ok == false and .checks.launcher.status == "fail" and .checks.launcher.error_code == "launcher_socket_unsafe_permissions"' >/dev/null || fail "expected launcher_socket_unsafe_permissions on 0700 socket: $out"

	chmod 0600 "$sb/state/web-run/.launcher/launcher.sock"
	chmod 0755 "$sb/state/web-run/.launcher"
	rc=0
	out=$(PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start mode-dir-755 "$p_bad" -- sleep 60 2>&1) || rc=$?
	[ "$rc" -ne 0 ] || fail "web start must fail closed on 0755 .launcher dir"
	assert_contains "$out" "without exact 0700 mode" "0755 .launcher dir diagnostic"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on 0755 .launcher dir"
	printf '%s' "$out" | jq -e '.ok == false and .checks.launcher.status == "fail" and .checks.launcher.error_code == "unsafe_launcher_dir"' >/dev/null || fail "expected unsafe_launcher_dir on 0755 dir: $out"
	chmod 0700 "$sb/state/web-run/.launcher"

	# 4. Stale 0600 launcher.sock (dead launcher, unheld lock) falls back cleanly to direct launch,
	#    and proj web status / proj web doctor flag non-PID-1 subreaper capture cleanly.
	chmod 0600 "$sb/state/web-run/.launcher/launcher.sock"
	local p_stale
	p_stale=$(alloc_free_port)
	"$REAL_PYTHON3" - "$PROJ_BIN" "$REAL_PYTHON3" "$sb" "$p_stale" "$PROJ_TEST_RUN_ID" <<'TEST_STALE_FALLBACK_SUBREAPER'
import ctypes, json, os, subprocess, sys

proj_bin, py_bin, sb, p_stale, run_id = sys.argv[1:6]
libc = ctypes.CDLL("libc.so.6", use_errno=True)
PR_SET_CHILD_SUBREAPER = 36

env = {
    "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
    "HOME": f"{sb}/home",
    "CODEX_HOME": f"{sb}/home/.codex",
    "CLAUDE_CONFIG_DIR": f"{sb}/home/.claude",
    "PI_CODING_AGENT_DIR": f"{sb}/home/.pi/agent",
    "GH_CONFIG_DIR": f"{sb}/home/.config/gh",
    "QUOTA_STATE": f"{sb}/quota-state",
    "PROJ_ROOT": f"{sb}/projects",
    "PROJ_STATE": f"{sb}/state",
    "PROJ_CACHE": f"{sb}/cache",
    "PROJ_SOURCES_FILE": f"{sb}/state/sources.tsv",
    "PROJ_MANIFEST": f"{sb}/state/installed.tsv",
    "PROJ_WEB_REGISTRY": f"{sb}/state/web.tsv",
    "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
    "PROJ_WEB_RUN": f"{sb}/state/web-run",
    "PROJ_WEB_LOCK": f"{sb}/state/web.lock",
    "PROJ_TEST_RUN_ID": run_id,
    "ORCA_BOTS_DIR": f"{sb}/orca-bots",
    "KB_ROOT": f"{sb}/kb",
    "PROJ_WEB_START_WAIT_MS": "5000",
    "GIT_TERMINAL_PROMPT": "0",
}

ready_r, ready_w = os.pipe()
td_r, td_w = os.pipe()

pid_reaper = os.fork()
if pid_reaper == 0:
    os.close(ready_r); os.close(td_w)
    try:
        assert libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
        res = subprocess.run(
            ["bash", proj_bin, "web", "start", "stale-fb", p_stale, "--", py_bin, f"{sb}/health-svc.py", p_stale],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        os.write(ready_w, json.dumps({
            "reaper_pid": os.getpid(),
            "rc": res.returncode,
            "start_stderr": res.stderr,
        }).encode("utf-8"))
        os.close(ready_w)
        os.read(td_r, 8)
    finally:
        os.close(td_r)
        os._exit(0)

os.close(ready_w); os.close(td_r)
try:
    r_info = json.loads(os.read(ready_r, 65536).decode("utf-8"))
    os.close(ready_r)
    assert r_info["rc"] == 0, f"stale fallback start failed: {r_info}"
    reaper_pid = int(r_info["reaper_pid"])
    assert "non-PID-1 parent" in r_info["start_stderr"], f"missing non-PID-1 stderr warning: {r_info}"

    st_res = subprocess.run(
        ["bash", proj_bin, "web", "status", "stale-fb", "--json"],
        env=env, capture_output=True, text=True, check=True,
    )
    st_json = json.loads(st_res.stdout)
    assert st_json["status"] == "running", st_json
    assert st_json["launcher_used"] is False, st_json
    assert st_json["detached_to_pid1"] is False, st_json
    assert st_json["supervisor_ppid"] == reaper_pid, (st_json, reaper_pid)

    human_st = subprocess.run(
        ["bash", proj_bin, "web", "status", "stale-fb"],
        env=env, capture_output=True, text=True, check=True,
    )
    assert "subreaper-captured" in human_st.stderr, f"missing human stderr warning: {human_st.stderr!r}"

    doc_res = subprocess.run(
        ["bash", proj_bin, "web", "doctor", "--json"],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=True,
    )
    doc = json.loads(doc_res.stdout)
    assert doc["ok"] is True, doc
    assert doc["checks"]["launcher"]["status"] == "warn", doc["checks"]["launcher"]
    assert doc["checks"]["launcher"]["warning_code"] == "launcher_stale", doc["checks"]["launcher"]
    stale_items = [i for i in doc["checks"]["services"]["items"] if i["name"] == "stale-fb"]
    assert len(stale_items) == 1, doc["checks"]["services"]
    it = stale_items[0]
    assert it["status"] == "pass", it
    assert it["subreaper_captured"] is True, it
    assert it["detached_to_pid1"] is False, it
    assert it["launcher_used"] is False, it
    assert "subreaper_captured" in it["warnings"], it
    assert it["remediation"], it

    subprocess.run(
        ["bash", proj_bin, "web", "rm", "stale-fb", "--yes"],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, check=True,
    )
finally:
    try:
        os.write(td_w, b"1")
    except OSError:
        pass
    os.close(td_w)
    os.waitpid(pid_reaper, 0)
TEST_STALE_FALLBACK_SUBREAPER
	rm -f "$sb/state/web-run/.launcher/launcher.sock"

	# 5. Deep >107-byte socket path support + idempotent start-proj-web-launcher.sh + fail-closed without --allow-non-pid1
	local sb_long
	sb_long=$(make_sandbox)
	local long_state="$sb_long/$(printf 'x%.0s' $(seq 1 95))/state"
	mkdir -p "$long_state"
	local long_env=(
		HOME="$sb_long/home"
		CODEX_HOME="$sb_long/home/.codex"
		CLAUDE_CONFIG_DIR="$sb_long/home/.claude"
		PI_CODING_AGENT_DIR="$sb_long/home/.pi/agent"
		GH_CONFIG_DIR="$sb_long/home/.config/gh"
		QUOTA_STATE="$sb_long/quota-state"
		PROJ_ROOT="$sb_long/projects"
		PROJ_STATE="$long_state"
		PROJ_CACHE="$sb_long/cache"
		PROJ_SOURCES_FILE="$long_state/sources.tsv"
		PROJ_MANIFEST="$long_state/installed.tsv"
		PROJ_WEB_REGISTRY="$long_state/web.tsv"
		PROJ_WEB_LOGS="$long_state/web-logs"
		PROJ_WEB_RUN="$long_state/web-run"
		PROJ_WEB_LOCK="$long_state/web.lock"
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID"
		ORCA_BOTS_DIR="$sb_long/orca-bots"
		KB_ROOT="$sb_long/kb"
		GIT_TERMINAL_PROMPT=0
	)
	env "${long_env[@]}" "$repo_root/.devcontainer/start-proj-web-launcher.sh" --allow-non-pid1 >/dev/null
	local pid_1 pid_2
	pid_1=$(env "${long_env[@]}" "$PROJ_BIN" web launcher status --json | jq -r '.pid')
	env "${long_env[@]}" "$repo_root/.devcontainer/start-proj-web-launcher.sh" --allow-non-pid1 >/dev/null &
	local p_c1=$!
	env "${long_env[@]}" "$repo_root/.devcontainer/start-proj-web-launcher.sh" --allow-non-pid1 >/dev/null &
	local p_c2=$!
	wait "$p_c1" "$p_c2"
	pid_2=$(env "${long_env[@]}" "$PROJ_BIN" web launcher status --json | jq -r '.pid')
	assert_eq "$pid_2" "$pid_1" "idempotent start-proj-web-launcher.sh must preserve live launcher PID"
	local p_long
	p_long=$(alloc_free_port)
	env "${long_env[@]}" PROJ_WEB_START_WAIT_MS=0 \
		"$PROJ_BIN" web start long-svc "$p_long" -- sleep 60 >/dev/null
	env "${long_env[@]}" "$PROJ_BIN" web status long-svc --json | jq -e '.status == "running" and .launcher_used == true' >/dev/null || fail "long-path launcher delegation failed"
	env "${long_env[@]}" "$PROJ_BIN" web rm long-svc --yes >/dev/null
	env "${long_env[@]}" "$PROJ_BIN" web launcher stop --json >/dev/null

	# Starting without --allow-non-pid1 inside a PR_SET_CHILD_SUBREAPER wrapper must fail closed
	local sb_np1
	sb_np1=$(make_sandbox)
	rc=0
	out=$("$REAL_PYTHON3" - "$repo_root/.devcontainer/start-proj-web-launcher.sh" "$sb_np1" "$PROJ_TEST_RUN_ID" <<'TEST_NON_PID1_REFUSE' 2>&1
import ctypes, os, subprocess, sys
script_path, sb, run_id = sys.argv[1:4]
libc = ctypes.CDLL("libc.so.6", use_errno=True)
assert libc.prctl(36, 1, 0, 0, 0) == 0
env = os.environ.copy()
env.update({
    "HOME": f"{sb}/home",
    "CODEX_HOME": f"{sb}/home/.codex",
    "CLAUDE_CONFIG_DIR": f"{sb}/home/.claude",
    "PI_CODING_AGENT_DIR": f"{sb}/home/.pi/agent",
    "GH_CONFIG_DIR": f"{sb}/home/.config/gh",
    "QUOTA_STATE": f"{sb}/quota-state",
    "PROJ_ROOT": f"{sb}/projects",
    "PROJ_STATE": f"{sb}/state",
    "PROJ_CACHE": f"{sb}/cache",
    "PROJ_SOURCES_FILE": f"{sb}/state/sources.tsv",
    "PROJ_MANIFEST": f"{sb}/state/installed.tsv",
    "PROJ_WEB_REGISTRY": f"{sb}/state/web.tsv",
    "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
    "PROJ_WEB_RUN": f"{sb}/state/web-run",
    "PROJ_WEB_LOCK": f"{sb}/state/web.lock",
    "PROJ_TEST_RUN_ID": run_id,
    "ORCA_BOTS_DIR": f"{sb}/orca-bots",
    "KB_ROOT": f"{sb}/kb",
    "GIT_TERMINAL_PROMPT": "0",
})
res = subprocess.run(["bash", script_path], env=env, capture_output=True, text=True)
sys.stdout.write(res.stdout)
sys.stderr.write(res.stderr)
sys.exit(res.returncode)
TEST_NON_PID1_REFUSE
	) || rc=$?
	[ "$rc" -ne 0 ] || fail "start-proj-web-launcher.sh without --allow-non-pid1 must fail inside non-PID-1 subreaper"
	assert_contains "$out" "PR_SET_CHILD_SUBREAPER" "non-PID-1 refusal diagnostic must explain subreaper constraint"
	[ ! -e "$sb_np1/state/web-run/.launcher/launcher.sock" ] || fail "refused non-PID-1 start must not leave launcher.sock"
	[ ! -e "$sb_np1/state/web-run/.launcher/launcher.meta" ] || fail "refused non-PID-1 start must not leave launcher.meta"
}

test_proj_web_launcher_round1_regressions() {
	local sb repo_root out rc=0 real_node
	sb=$(make_sandbox)
	repo_root=$(cd "$PROJ_DIR/../.." && pwd)
	real_node=$(command -v node)
	local kb_dir="$repo_root/tools/kb"
	local quota_dir="$repo_root/tools/quota"

	cat > "$sb/health-svc.py" <<'HEALTH_SVC_R1'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): return
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "11")
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
HEALTH_SVC_R1

	# Blocking 2: Service literally named "launcher" coexists with .launcher/ and survives start/stop cycles
	local p_named
	p_named=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=5000 run_proj "$sb" web start launcher "$p_named" -- "$REAL_PYTHON3" "$sb/health-svc.py" "$p_named" >/dev/null
	local st_named_1 pid_named
	st_named_1=$(run_proj "$sb" web status launcher --json)
	printf '%s' "$st_named_1" | jq -e '.status == "running" and .supervised == true' >/dev/null || fail "service named launcher failed to start: $st_named_1"
	pid_named=$(printf '%s' "$st_named_1" | jq -r '.pid')
	assert_eq "$(stat -c '%a' "$sb/state/web-run/launcher.meta")" "600" "service launcher.meta must stay at top-level web-run/"

	run_proj "$sb" web launcher start --allow-non-pid1 --json >/dev/null
	run_proj "$sb" web launcher stop --json >/dev/null
	run_proj "$sb" web launcher start --allow-non-pid1 --json >/dev/null

	local st_named_2
	st_named_2=$(run_proj "$sb" web status launcher --json)
	printf '%s' "$st_named_2" | jq -e --arg p "$pid_named" '.status == "running" and .pid == $p and .restarts == 0' >/dev/null || fail "service named launcher disturbed by web launcher start/stop: $st_named_2"
	"$REAL_PYTHON3" -c 'import sys, urllib.request; assert urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/health", timeout=2).status == 200' "$p_named"

	# Non-blocking 2 (exact 0600 on launcher.meta): corrupt/permissive 0644 launcher.meta fails doctor cleanly
	chmod 0644 "$sb/state/web-run/.launcher/launcher.meta"
	rc=0
	out=$(run_proj "$sb" web doctor --json 2>&1) || rc=$?
	assert_eq "$rc" "1" "web doctor must fail on 0644 launcher.meta"
	printf '%s' "$out" | jq -e '.ok == false and .checks.launcher.status == "fail" and .checks.launcher.error_code == "unsafe_launcher_meta"' >/dev/null || fail "expected unsafe_launcher_meta on 0644 meta: $out"
	chmod 0600 "$sb/state/web-run/.launcher/launcher.meta"

	# Blocking 4 & Non-blocking 1: read-only /proc/self/fdinfo LOCK_EX verification, full-transaction FD retention, committed .meta before go, and monotonic phase deadline
	"$REAL_PYTHON3" - "$sb" "$PROJ_BIN" <<'TEST_B4_NB1'
import array, fcntl, json, os, socket, subprocess, sys, tempfile, time

sb, proj_bin = sys.argv[1:3]
ldir = os.path.join(sb, "state", "web-run", ".launcher")
run_dir = os.path.join(sb, "state", "web-run")
canon_state = os.path.realpath(os.path.join(sb, "state"))
lock_path = os.path.join(sb, "state", "web.lock")
ldfd = os.open(ldir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)

def connect_sock(timeout=8.0):
    sfd = os.open("launcher.sock", os.O_PATH | os.O_NOFOLLOW, dir_fd=ldfd)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    s.connect(f"/proc/self/fd/{sfd}")
    os.close(sfd)
    return s

def read_line(s):
    buf = b""
    while b"\n" not in buf:
        chunk = s.recv(4096)
        if not chunk:
            break
        buf += chunk
    return json.loads(buf.decode("utf-8")) if buf else None

stopped_sentinel = os.path.join(run_dir, "b4-svc.stopped")
with open(stopped_sentinel, "w", encoding="utf-8") as fh:
    fh.write("stopped\n")
try:
    os.chmod(lock_path, 0o600)
except FileNotFoundError:
    lfd_init = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    os.close(lfd_init)

try:
    # (a) Calling launch without holding web.lock -> web_lock_not_held and preserves .stopped
    s = connect_sock()
    try:
        s.sendall((json.dumps({"action": "launch", "name": "b4-svc", "port": 19991, "command": "sleep 30", "cwd": sb, "state_dir": canon_state}) + "\n").encode("utf-8"))
        r = read_line(s)
        assert r["ok"] is False and r["error_code"] == "web_lock_not_held", r
        assert os.path.exists(stopped_sentinel), ".stopped must remain untouched on web_lock_not_held"
    finally:
        s.close()

    # (a2) Passing an UNLOCKED web.lock FD via SCM_RIGHTS -> rejected read-only (daemon never locks supplied FD)
    unlocked_fd = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        s = connect_sock()
        try:
            payload = (json.dumps({"action": "launch", "name": "b4-svc", "port": 19991, "command": "sleep 30", "cwd": sb, "state_dir": canon_state}) + "\n").encode("utf-8")
            s.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [unlocked_fd]))])
            r = read_line(s)
            assert r["ok"] is False and r["error_code"] == "web_lock_not_held", r
            assert os.path.exists(stopped_sentinel), ".stopped must remain untouched on unlocked SCM_RIGHTS FD"
            assert subprocess.run(["flock", "-n", lock_path, "true"]).returncode == 0, "daemon must NOT lock supplied unlocked FD"
        finally:
            s.close()
    finally:
        os.close(unlocked_fd)

    # (b) Passing a shared-locked (LOCK_SH) web.lock FD -> rejected (web_lock_not_exclusive) and NOT upgraded to LOCK_EX
    sh_fd = os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW)
    fcntl.flock(sh_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    try:
        s = connect_sock()
        try:
            payload = (json.dumps({"action": "launch", "name": "b4-svc", "port": 19991, "command": "sleep 30", "cwd": sb, "state_dir": canon_state}) + "\n").encode("utf-8")
            s.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [sh_fd]))])
            r = read_line(s)
            assert r["ok"] is False and r["error_code"] == "web_lock_not_exclusive", r
            assert os.path.exists(stopped_sentinel), ".stopped must remain untouched on LOCK_SH FD"
            probe_sh = os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                fcntl.flock(probe_sh, fcntl.LOCK_SH | fcntl.LOCK_NB)
                fcntl.flock(probe_sh, fcntl.LOCK_UN)
            finally:
                os.close(probe_sh)
        finally:
            s.close()
    finally:
        fcntl.flock(sh_fd, fcntl.LOCK_UN)
        os.close(sh_fd)

    # (c) Another FD holds web.lock LOCK_EX; rogue peer sends an unlocked web.lock FD -> web_lock_owner_mismatch
    holder_fd = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW, 0o600)
    fcntl.flock(holder_fd, fcntl.LOCK_EX)
    bogus_fd = os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        s = connect_sock()
        try:
            payload = (json.dumps({"action": "launch", "name": "b4-svc", "port": 19991, "command": "sleep 30", "cwd": sb, "state_dir": canon_state}) + "\n").encode("utf-8")
            s.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [bogus_fd]))])
            r = read_line(s)
            assert r["ok"] is False and r["error_code"] == "web_lock_owner_mismatch", r
            assert os.path.exists(stopped_sentinel), ".stopped must remain untouched on web_lock_owner_mismatch"
        finally:
            s.close()
    finally:
        os.close(bogus_fd)
        fcntl.flock(holder_fd, fcntl.LOCK_UN)
        os.close(holder_fd)

    # (d) Valid LOCK_EX FD: client sends go WITHOUT committing <name>.meta -> meta_not_committed + dead supervisor
    owner_fd = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW, 0o600)
    fcntl.flock(owner_fd, fcntl.LOCK_EX)
    try:
        s = connect_sock()
        try:
            payload = (json.dumps({"action": "launch", "name": "b4-svc", "port": 19991, "command": "sleep 30", "cwd": sb, "state_dir": canon_state}) + "\n").encode("utf-8")
            s.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [owner_fd]))])
            ready = read_line(s)
            assert ready["ok"] is True and ready["phase"] == "ready", ready
            sup_pid = int(ready["pid"])
            s.sendall(b'{"action":"go"}\n')
            go_res = read_line(s)
            assert go_res["ok"] is False and go_res["error_code"] == "meta_not_committed" and go_res["confirmed_dead"] is True, go_res
            assert os.path.exists(stopped_sentinel), ".stopped must remain untouched on meta_not_committed"
            assert not os.path.exists(f"/proc/{sup_pid}"), f"aborted supervisor {sup_pid} leaked"
        finally:
            s.close()

        # (e) Valid LOCK_EX FD: client calls flock(LOCK_UN) before go -> web_lock_not_held + confirmed_dead
        s = connect_sock()
        try:
            payload = (json.dumps({"action": "launch", "name": "b4-svc", "port": 19991, "command": "sleep 30", "cwd": sb, "state_dir": canon_state}) + "\n").encode("utf-8")
            s.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [owner_fd]))])
            ready = read_line(s)
            assert ready["ok"] is True and ready["phase"] == "ready", ready
            sup_pid2 = int(ready["pid"])
            fcntl.flock(owner_fd, fcntl.LOCK_UN)
            s.sendall(b'{"action":"go"}\n')
            go_res = read_line(s)
            assert go_res["ok"] is False and go_res["error_code"] == "web_lock_not_held" and go_res["confirmed_dead"] is True, go_res
            assert not os.path.exists(f"/proc/{sup_pid2}"), f"aborted supervisor {sup_pid2} leaked after unlock"
        finally:
            s.close()
    finally:
        try:
            fcntl.flock(owner_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(owner_fd)

    # (f) Full-transaction retention: client closes its own web.lock FD immediately after ready;
    #     kernel lock MUST remain held by daemon until commit finishes and daemon finally closes held_lock_fd!
    ret_fd = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW, 0o600)
    fcntl.flock(ret_fd, fcntl.LOCK_EX)
    meta_path = os.path.join(run_dir, "b4-retain.meta")
    s = connect_sock()
    try:
        payload = (json.dumps({"action": "launch", "name": "b4-retain", "port": 19992, "command": "sleep 30", "cwd": sb, "state_dir": canon_state}) + "\n").encode("utf-8")
        s.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [ret_fd]))])
        ready = read_line(s)
        assert ready["ok"] is True and ready["phase"] == "ready", ready

        # Client closes its own descriptor mid-transaction; daemon's retained FD still keeps web.lock LOCK_EX!
        os.close(ret_fd)
        ret_fd = None
        assert subprocess.run(["flock", "-n", lock_path, "true"]).returncode != 0, "web.lock must stay held by daemon across ready->go"

        mfd, tmp_m = tempfile.mkstemp(prefix=".b4-retain.meta.tmp.", dir=run_dir)
        os.fchmod(mfd, 0o600)
        with os.fdopen(mfd, "w", encoding="utf-8") as fh:
            json.dump({
                "version": 1,
                "name": "b4-retain",
                "port": 19992,
                "command": "sleep 30",
                "cwd": sb,
                "pid": int(ready["pid"]),
                "pgid": int(ready["pgid"]),
                "starttime": str(ready["starttime"]),
                "instance_id": str(ready["instance_id"]),
                "state_dir": canon_state,
                "started_at": int(time.time()),
                "supervised": True,
                "launcher_used": True,
            }, fh)
        os.replace(tmp_m, meta_path)

        s.sendall(b'{"action":"go"}\n')
        go_ok = read_line(s)
        assert go_ok["ok"] is True and go_ok["phase"] == "started", go_ok
    finally:
        if ret_fd is not None:
            try:
                fcntl.flock(ret_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(ret_fd)
        s.close()

    released = False
    for _ in range(40):
        if subprocess.run(["flock", "-n", lock_path, "true"]).returncode == 0:
            released = True
            break
        time.sleep(0.02)
    assert released, "daemon must release retained web.lock FD right after finishing launch transaction"
    subprocess.run([proj_bin, "web", "rm", "b4-retain", "--yes"], env={
        "PATH": os.environ["PATH"], "HOME": f"{sb}/home", "PROJ_STATE": f"{sb}/state",
        "PROJ_WEB_RUN": run_dir, "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
        "PROJ_WEB_LOCK": lock_path, "PROJ_WEB_REGISTRY": f"{sb}/state/web.tsv",
    }, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # (g) Non-blocking 1: Slow-drip incomplete JSON hits monotonic 5s phase deadline (request_timeout)
    s = connect_sock(timeout=10.0)
    try:
        t0 = time.monotonic()
        s.sendall(b'{"action":"ping"')
        timed_out_resp = None
        for _ in range(18):
            time.sleep(0.4)
            try:
                s.sendall(b" ")
            except OSError:
                break
        timed_out_resp = read_line(s)
        elapsed = time.monotonic() - t0
        assert timed_out_resp is not None and timed_out_resp["ok"] is False and timed_out_resp["error_code"] == "request_timeout", (timed_out_resp, elapsed)
        assert 4.0 <= elapsed <= 9.0, f"unexpected slow-drip timeout elapsed={elapsed}"
    finally:
        s.close()
finally:
    try:
        os.unlink(stopped_sentinel)
    except FileNotFoundError:
        pass
    os.close(ldfd)
TEST_B4_NB1

	# Blocking 1: stop-racing-start
	# (a) Deterministic: launcher.lock actively held (mimicking concurrent start/daemon) + launcher.meta absent -> stop MUST NOT unlink launcher.sock
	"$REAL_PYTHON3" - "$sb" "$PROJ_BIN" "$PROJ_TEST_RUN_ID" <<'TEST_STOP_LOCK_GUARD'
import fcntl, json, os, socket, subprocess, sys

sb, proj_bin, run_id = sys.argv[1:4]
ldir = os.path.join(sb, "state", "web-run", ".launcher")
subprocess.run([proj_bin, "web", "launcher", "stop", "--json"], env={
    "PATH": os.environ["PATH"], "HOME": f"{sb}/home", "PROJ_STATE": f"{sb}/state",
    "PROJ_WEB_RUN": f"{sb}/state/web-run", "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
    "PROJ_WEB_LOCK": f"{sb}/state/web.lock", "PROJ_TEST_RUN_ID": run_id,
}, check=True, stdout=subprocess.DEVNULL)

# Simulate concurrent start holding launcher.lock right after creating/binding before meta is written
os.makedirs(ldir, mode=0o700, exist_ok=True)
lock_fd = os.open(os.path.join(ldir, "launcher.lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
orig = os.open(".", os.O_RDONLY)
os.chdir(ldir)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind("launcher.sock")
os.chmod("launcher.sock", 0o600)
os.fchdir(orig); os.close(orig)
try:
    res = subprocess.run([proj_bin, "web", "launcher", "stop", "--json"], env={
        "PATH": os.environ["PATH"], "HOME": f"{sb}/home", "PROJ_STATE": f"{sb}/state",
        "PROJ_WEB_RUN": f"{sb}/state/web-run", "PROJ_WEB_LOGS": f"{sb}/state/web-logs",
        "PROJ_WEB_LOCK": f"{sb}/state/web.lock", "PROJ_TEST_RUN_ID": run_id,
    }, check=True, capture_output=True, text=True)
    assert os.path.exists(os.path.join(ldir, "launcher.sock")), f"stop must NOT unlink launcher.sock while launcher.lock is held: {res.stdout}"
finally:
    srv.close()
    os.unlink(os.path.join(ldir, "launcher.sock"))
    fcntl.flock(lock_fd, fcntl.LOCK_UN)
    os.close(lock_fd)
TEST_STOP_LOCK_GUARD

	# (b) Concurrent start-vs-stop race iterations must never leave a live launcher without its socket/meta
	for _ in 1 2 3 4; do
		run_proj "$sb" web launcher start --allow-non-pid1 --json >/dev/null 2>&1 &
		local p_st=$!
		run_proj "$sb" web launcher stop --json >/dev/null 2>&1 &
		local p_sp=$!
		wait "$p_st" || true
		wait "$p_sp" || true
		out=$(run_proj "$sb" web launcher status --json) || true
		local st_now
		st_now=$(printf '%s' "$out" | jq -r '.status')
		if [ "$st_now" = "running" ]; then
			[ -S "$sb/state/web-run/.launcher/launcher.sock" ] || fail "running launcher lost socket after stop-racing-start race"
			[ -f "$sb/state/web-run/.launcher/launcher.meta" ] || fail "running launcher lost meta after stop-racing-start race"
		fi
		run_proj "$sb" web launcher stop --json >/dev/null || true
	done

	# Blocking 3: Positive delegated kb-mcp & quota-mcp tests under live web-launcher (stripped launcher env + non-default dirs + http.env auth)
	local sb_del p_kb_del p_q_del
	sb_del=$(make_sandbox)
	p_kb_del=$(alloc_free_port)
	p_q_del=$(alloc_free_port)
	mkdir -p "$sb_del/isolated-bin" "$sb_del/sys-bin" "$sb_del/custom-kb-vault" "$sb_del/custom-kb-state" "$sb_del/custom-quota-state"
	chmod 0700 "$sb_del/custom-kb-state" "$sb_del/custom-quota-state"
	ln -s "$real_node" "$sb_del/isolated-bin/node"
	ln -s "$REAL_PYTHON3" "$sb_del/isolated-bin/python3"

	# Start sandbox launcher WITHOUT KB_ROOT / KB_STATE / QUOTA_STATE / KB_MCP_TOKEN / QUOTA_HTTP_TOKEN in launcher env!
	env -i \
		PATH="$sb_del/isolated-bin:/usr/bin:/bin" \
		HOME="$sb_del/home" \
		PROJ_ROOT="$sb_del/projects" \
		PROJ_STATE="$sb_del/state" \
		PROJ_CACHE="$sb_del/cache" \
		PROJ_SOURCES_FILE="$sb_del/state/sources.tsv" \
		PROJ_MANIFEST="$sb_del/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb_del/state/web.tsv" \
		PROJ_WEB_LOGS="$sb_del/state/web-logs" \
		PROJ_WEB_RUN="$sb_del/state/web-run" \
		PROJ_WEB_LOCK="$sb_del/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" \
		GIT_TERMINAL_PROMPT=0 \
		"$PROJ_BIN" web launcher start --allow-non-pid1 --json >/dev/null

	local kb_tok="kb_delegated_token_${PROJ_TEST_RUN_ID}_alpha"
	local q_tok="quota_delegated_token_${PROJ_TEST_RUN_ID}_beta"
	"$real_node" --input-type=module - "$sb_del" "$kb_dir" "$quota_dir" "$p_kb_del" "$p_q_del" "$kb_tok" "$q_tok" "$PROJ_TEST_RUN_ID" <<'TEST_DELEGATED_MCP'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [sb, kbDir, quotaDir, pKbStr, pQStr, kbTok, qTok, runId] = process.argv.slice(2);
const pKb = Number(pKbStr);
const pQ = Number(pQStr);
const projBin = path.resolve(kbDir, "..", "proj", "proj");
const kbSetup = (await import(path.join(kbDir, "lib", "setup.mjs"))).runSetup;
const quotaSetup = (await import(path.join(quotaDir, "lib", "setup.mjs"))).runSetup;

const baseEnv = {
  PATH: `${sb}/isolated-bin:/usr/bin:/bin`,
  HOME: `${sb}/home`,
  CODEX_HOME: `${sb}/home/.codex`,
  CLAUDE_CONFIG_DIR: `${sb}/home/.claude`,
  PI_CODING_AGENT_DIR: `${sb}/home/.pi/agent`,
  GH_CONFIG_DIR: `${sb}/home/.config/gh`,
  PROJ_ROOT: `${sb}/projects`,
  PROJ_STATE: `${sb}/state`,
  PROJ_CACHE: `${sb}/cache`,
  PROJ_SOURCES_FILE: `${sb}/state/sources.tsv`,
  PROJ_MANIFEST: `${sb}/state/installed.tsv`,
  PROJ_WEB_REGISTRY: `${sb}/state/web.tsv`,
  PROJ_WEB_LOGS: `${sb}/state/web-logs`,
  PROJ_WEB_RUN: `${sb}/state/web-run`,
  PROJ_WEB_LOCK: `${sb}/state/web.lock`,
  PROJ_WEB_START_WAIT_MS: "5000",
  PROJ_TEST_RUN_ID: runId,
  GIT_TERMINAL_PROMPT: "0",
};

const customKbRoot = `${sb}/custom-kb-vault`;
const customKbState = `${sb}/custom-kb-state`;
const customQuotaState = `${sb}/custom-quota-state`;

try {
  // Delegated kb-mcp setup with custom KB_ROOT, KB_STATE, and KB_MCP_TOKEN
  const kbRes = kbSetup({
    kbRoot: customKbRoot,
    stateDir: customKbState,
    skipWeb: false,
    port: pKb,
    homeDir: `${sb}/home`,
    sysBin: `${sb}/sys-bin/kb`,
    toolDir: kbDir,
    env: { ...baseEnv, KB_ROOT: customKbRoot, KB_STATE: customKbState, KB_MCP_TOKEN: kbTok },
  });
  assert.equal(kbRes.web.ready, true);

  const stKb = JSON.parse(
    execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { env: baseEnv, encoding: "utf8" })
  );
  assert.equal(stKb.status, "running");
  assert.equal(stKb.launcher_used, true);
  assert.equal(fs.existsSync(path.join(customKbRoot, "http.env")), false);
  assert.equal(fs.statSync(path.join(customKbState, "http.env")).mode & 0o777, 0o600);

  const kbCmdline = fs.readFileSync(`/proc/${stKb.child_pid}/cmdline`, "utf8");
  assert.equal(kbCmdline.includes(kbTok), false);

  const unauthTools = await fetch(`http://127.0.0.1:${pKb}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }).then((r) => r.json());
  const unauthToolNames = unauthTools.result.tools.map((t) => t.name);
  for (const wt of ["kb_save_draft", "kb_promote", "kb_delete_draft", "kb_ingest_youtube"]) {
    assert.equal(unauthToolNames.includes(wt), false);
  }
  const unauthWrite = await fetch(`http://127.0.0.1:${pKb}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "kb_save_draft", arguments: { slug: "d", title: "t", domain: "d", summary: "s", body: "b" } },
    }),
  }).then((r) => r.json());
  assert.equal(unauthWrite.error.code, -32001);

  const authTools = await fetch(`http://127.0.0.1:${pKb}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${kbTok}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
  }).then((r) => r.json());
  const authToolNames = authTools.result.tools.map((t) => t.name);
  for (const wt of ["kb_save_draft", "kb_promote", "kb_delete_draft", "kb_ingest_youtube"]) {
    assert.equal(authToolNames.includes(wt), true, `Delegated kb-mcp missing write tool ${wt}`);
  }

  // Delegated quota-mcp setup with custom QUOTA_STATE and QUOTA_HTTP_TOKEN
  const qRes = quotaSetup({
    stateDir: customQuotaState,
    skipWeb: false,
    port: pQ,
    homeDir: `${sb}/home`,
    sysBin: `${sb}/sys-bin/quota`,
    toolDir: quotaDir,
    env: { ...baseEnv, QUOTA_STATE: customQuotaState, QUOTA_HTTP_TOKEN: qTok },
  });
  assert.ok(["started", "running", "reloaded"].includes(qRes.web.status));

  const stQ = JSON.parse(
    execFileSync(projBin, ["web", "status", "quota-mcp", "--json"], { env: baseEnv, encoding: "utf8" })
  );
  assert.equal(stQ.status, "running");
  assert.equal(stQ.launcher_used, true);
  assert.equal(fs.statSync(path.join(customQuotaState, "http.env")).mode & 0o777, 0o600);

  const qCmdline = fs.readFileSync(`/proc/${stQ.child_pid}/cmdline`, "utf8");
  assert.equal(qCmdline.includes(qTok), false);

  const qUnauth = await fetch(`http://127.0.0.1:${pQ}/api/state`);
  assert.equal(qUnauth.status, 401);
  const qAuth = await fetch(`http://127.0.0.1:${pQ}/api/state`, {
    headers: { Authorization: `Bearer ${qTok}` },
  });
  assert.equal(qAuth.status, 200);

  // Assert zero secrets leaked to web.tsv or web/launcher logs
  const webTsv = fs.readFileSync(`${sb}/state/web.tsv`, "utf8");
  assert.equal(webTsv.includes(kbTok), false);
  assert.equal(webTsv.includes(qTok), false);
  for (const logPath of [
    `${sb}/state/web-run/.launcher/launcher.log`,
    `${sb}/state/web-logs/kb-mcp.log`,
    `${sb}/state/web-logs/quota-mcp.log`,
  ]) {
    if (fs.existsSync(logPath)) {
      const txt = fs.readFileSync(logPath, "utf8");
      assert.equal(txt.includes(kbTok), false, `kbTok leaked in ${logPath}`);
      assert.equal(txt.includes(qTok), false, `qTok leaked in ${logPath}`);
    }
  }
} finally {
  for (const svc of ["kb-mcp", "quota-mcp"]) {
    try {
      execFileSync(projBin, ["web", "rm", svc, "--yes"], { env: baseEnv, stdio: "ignore" });
    } catch {}
  }
}
TEST_DELEGATED_MCP

	run_proj "$sb_del" web launcher stop --json >/dev/null

	# Blocking 2 reverse-case: launcher runs with WRONG non-default KB_ROOT/KB_STATE/QUOTA_STATE in its env,
	# while quota setup & kb setup run with default/unset state vars (resolving $HOME/.config/{quota,kb}).
	local sb_rev p_kb_rev p_q_rev
	sb_rev=$(make_sandbox)
	p_kb_rev=$(alloc_free_port)
	p_q_rev=$(alloc_free_port)
	mkdir -p "$sb_rev/isolated-bin" "$sb_rev/sys-bin" "$sb_rev/expected-kb-vault" "$sb_rev/wrong-kb-vault" "$sb_rev/wrong-kb-state" "$sb_rev/wrong-quota-state"
	chmod 0700 "$sb_rev/wrong-kb-state" "$sb_rev/wrong-quota-state"
	ln -s "$real_node" "$sb_rev/isolated-bin/node"
	ln -s "$REAL_PYTHON3" "$sb_rev/isolated-bin/python3"

	env -i \
		PATH="$sb_rev/isolated-bin:/usr/bin:/bin" \
		HOME="$sb_rev/home" \
		KB_ROOT="$sb_rev/wrong-kb-vault" \
		KB_STATE="$sb_rev/wrong-kb-state" \
		QUOTA_STATE="$sb_rev/wrong-quota-state" \
		PROJ_ROOT="$sb_rev/projects" \
		PROJ_STATE="$sb_rev/state" \
		PROJ_CACHE="$sb_rev/cache" \
		PROJ_SOURCES_FILE="$sb_rev/state/sources.tsv" \
		PROJ_MANIFEST="$sb_rev/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb_rev/state/web.tsv" \
		PROJ_WEB_LOGS="$sb_rev/state/web-logs" \
		PROJ_WEB_RUN="$sb_rev/state/web-run" \
		PROJ_WEB_LOCK="$sb_rev/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" \
		GIT_TERMINAL_PROMPT=0 \
		"$PROJ_BIN" web launcher start --allow-non-pid1 --json >/dev/null

	local kb_rev_tok="kb_rev_token_${PROJ_TEST_RUN_ID}_gamma"
	local q_rev_tok="quota_rev_token_${PROJ_TEST_RUN_ID}_delta"
	"$real_node" --input-type=module - "$sb_rev" "$kb_dir" "$quota_dir" "$p_kb_rev" "$p_q_rev" "$kb_rev_tok" "$q_rev_tok" "$PROJ_TEST_RUN_ID" <<'TEST_REVERSE_DEFAULT_PATHS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [sb, kbDir, quotaDir, pKbStr, pQStr, kbTok, qTok, runId] = process.argv.slice(2);
const pKb = Number(pKbStr);
const pQ = Number(pQStr);
const projBin = path.resolve(kbDir, "..", "proj", "proj");
const kbSetup = (await import(path.join(kbDir, "lib", "setup.mjs"))).runSetup;
const quotaSetup = (await import(path.join(quotaDir, "lib", "setup.mjs"))).runSetup;
const kbStore = await import(path.join(kbDir, "lib", "store.mjs"));

const expectedVault = `${sb}/expected-kb-vault`;
kbStore.initVault(expectedVault);
kbStore.saveDraft(expectedVault, {
  slug: "reverse-default-note",
  title: "Reverse Default State Note",
  domain: "infra",
  summary: "Proves delegated kb-mcp ignores launcher decoy KB_ROOT and KB_STATE.",
  sources: ["https://example.com/reverse"],
  body: "Verified reverse default path resolution.",
});
kbStore.promoteDraft(expectedVault, { slug: "reverse-default-note" });

const callerBaseEnv = {
  PATH: `${sb}/isolated-bin:/usr/bin:/bin`,
  HOME: `${sb}/home`,
  CODEX_HOME: `${sb}/home/.codex`,
  CLAUDE_CONFIG_DIR: `${sb}/home/.claude`,
  PI_CODING_AGENT_DIR: `${sb}/home/.pi/agent`,
  GH_CONFIG_DIR: `${sb}/home/.config/gh`,
  PROJ_ROOT: `${sb}/projects`,
  PROJ_STATE: `${sb}/state`,
  PROJ_CACHE: `${sb}/cache`,
  PROJ_SOURCES_FILE: `${sb}/state/sources.tsv`,
  PROJ_MANIFEST: `${sb}/state/installed.tsv`,
  PROJ_WEB_REGISTRY: `${sb}/state/web.tsv`,
  PROJ_WEB_LOGS: `${sb}/state/web-logs`,
  PROJ_WEB_RUN: `${sb}/state/web-run`,
  PROJ_WEB_LOCK: `${sb}/state/web.lock`,
  PROJ_WEB_START_WAIT_MS: "5000",
  PROJ_TEST_RUN_ID: runId,
  GIT_TERMINAL_PROMPT: "0",
};

const defaultQuotaState = path.join(fs.realpathSync(`${sb}/home`), ".config", "quota");
const defaultKbState = path.join(fs.realpathSync(`${sb}/home`), ".config", "kb");

try {
  // 1) quota setup with QUOTA_STATE unset (built-in default $HOME/.config/quota) while launcher has wrong QUOTA_STATE
  const qRes = quotaSetup({
    skipWeb: false,
    port: pQ,
    homeDir: `${sb}/home`,
    sysBin: `${sb}/sys-bin/quota`,
    toolDir: quotaDir,
    env: { ...callerBaseEnv, QUOTA_HTTP_TOKEN: qTok },
  });
  assert.ok(["started", "running", "reloaded"].includes(qRes.web.status));
  const stQ = JSON.parse(
    execFileSync(projBin, ["web", "status", "quota-mcp", "--json"], { env: callerBaseEnv, encoding: "utf8" })
  );
  assert.equal(stQ.status, "running");
  assert.equal(stQ.launcher_used, true);
  assert.equal(stQ.command.includes(`--state-dir ${defaultQuotaState}`), true);
  assert.equal(fs.existsSync(path.join(`${sb}/wrong-quota-state`, "http.env")), false);

  const qUnauth = await fetch(`http://127.0.0.1:${pQ}/api/state`);
  assert.equal(qUnauth.status, 401);
  const qAuth = await fetch(`http://127.0.0.1:${pQ}/api/state`, {
    headers: { Authorization: `Bearer ${qTok}` },
  });
  assert.equal(qAuth.status, 200);

  // 2) kb setup with KB_STATE & XDG_CONFIG_HOME unset while launcher has wrong KB_ROOT & KB_STATE
  const kbRes = kbSetup({
    kbRoot: expectedVault,
    skipWeb: false,
    port: pKb,
    homeDir: `${sb}/home`,
    sysBin: `${sb}/sys-bin/kb`,
    toolDir: kbDir,
    env: { ...callerBaseEnv, KB_MCP_TOKEN: kbTok },
  });
  assert.equal(kbRes.web.ready, true);
  const stKb = JSON.parse(
    execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { env: callerBaseEnv, encoding: "utf8" })
  );
  assert.equal(stKb.status, "running");
  assert.equal(stKb.launcher_used, true);
  assert.equal(stKb.command.includes(`--root ${fs.realpathSync(expectedVault)}`), true);
  assert.equal(stKb.command.includes(`--state-dir ${defaultKbState}`), true);
  assert.equal(fs.existsSync(path.join(`${sb}/wrong-kb-state`, "http.env")), false);

  const searchRes = await fetch(`http://127.0.0.1:${pKb}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "kb_search", arguments: { query: "Reverse Default State Note" } },
    }),
  }).then((r) => r.json());
  assert.match(searchRes.result.content[0].text, /reverse-default-note/);

  const unauthTools = await fetch(`http://127.0.0.1:${pKb}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  }).then((r) => r.json());
  assert.equal(unauthTools.result.tools.some((t) => t.name === "kb_save_draft"), false);

  const authTools = await fetch(`http://127.0.0.1:${pKb}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${kbTok}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
  }).then((r) => r.json());
  for (const wt of ["kb_save_draft", "kb_promote", "kb_delete_draft", "kb_ingest_youtube"]) {
    assert.equal(authTools.result.tools.some((t) => t.name === wt), true, `Missing ${wt} with Bearer auth`);
  }
} finally {
  for (const svc of ["kb-mcp", "quota-mcp"]) {
    try {
      execFileSync(projBin, ["web", "rm", svc, "--yes"], { env: callerBaseEnv, stdio: "ignore" });
    } catch {}
  }
}
TEST_REVERSE_DEFAULT_PATHS

	run_proj "$sb_rev" web launcher stop --json >/dev/null
	run_proj "$sb" web rm launcher --yes >/dev/null
	run_proj "$sb" web launcher stop --json >/dev/null
}

# ----------------------------------------------------------------------------
test_proj_pr_audit_risk_and_preflight() {
	local sb repo_root out rc=0
	sb=$(make_sandbox)
	repo_root=$(cd "$PROJ_DIR/../.." && pwd)

	# 0. Verify web-doctor.py never reads /proc/*/environ
	if grep -q '/environ' "$PROJ_DIR/web-doctor.py"; then
		fail "web-doctor.py must not read /proc/*/environ"
	fi

	make_test_repo() {
		local rdir="$1"
		mkdir -p "$rdir"
		git -C "$rdir" init -b main >/dev/null 2>&1
		printf '# Repo\n' > "$rdir/README.md"
		mkdir -p "$rdir/tools/proj" "$rdir/tools/quota/lib/adapters" "$rdir/.devcontainer" "$rdir/.github/workflows"
		printf '#!/usr/bin/env bash\necho ok\n' > "$rdir/tools/proj/lib.sh"
		printf '# supervisor\n' > "$rdir/tools/proj/web-supervisor.py"
		printf 'export const HTTP_ENV = true;\n' > "$rdir/tools/quota/lib/http-env.mjs"
		printf 'export const CODEX = true;\n' > "$rdir/tools/quota/lib/adapters/codex.mjs"
		printf '#!/usr/bin/env bash\necho post-start\n' > "$rdir/.devcontainer/post-start.sh"
		printf 'name: ci\n' > "$rdir/.github/workflows/ci.yml"
		printf '#!/usr/bin/env bash\necho test\n' > "$rdir/tools/proj/test.sh"
		git -C "$rdir" add -A
		git -C "$rdir" commit -m "init" >/dev/null 2>&1
		git -C "$rdir" checkout -b feat >/dev/null 2>&1
	}

	# 1. LOW risk: docs + tests <= 150 lines, zero $PROJ_STATE mutation
	local r_low="$sb/repo-low"
	make_test_repo "$r_low"
	printf 'Docs line\n' >> "$r_low/README.md"
	printf '# test line\n' >> "$r_low/tools/proj/test.sh"
	git -C "$r_low" add -A && git -C "$r_low" commit -m "docs and test" >/dev/null 2>&1
	out=$(run_proj "$sb" pr-audit --repo "$r_low" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .risk_tier == "LOW" and .changed_lines == 2' >/dev/null || fail "LOW tier check failed: $out"
	[ ! -e "$sb/state" ] || fail "proj pr-audit must not touch PROJ_STATE"

	# 2. MEDIUM risk: scoped tools/proj/lib.sh <= 400 lines AND docs > 150 lines
	local r_med="$sb/repo-med"
	make_test_repo "$r_med"
	printf 'helper() { echo hi; }\n' >> "$r_med/tools/proj/lib.sh"
	git -C "$r_med" add -A && git -C "$r_med" commit -m "scoped lib" >/dev/null 2>&1
	out=$(run_proj "$sb" pr-audit --repo "$r_med" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .risk_tier == "MEDIUM"' >/dev/null || fail "MEDIUM scoped code tier failed: $out"

	local r_med_docs="$sb/repo-med-docs"
	make_test_repo "$r_med_docs"
	"$REAL_PYTHON3" -c 'print("\n".join(f"doc line {i}" for i in range(180)))' >> "$r_med_docs/README.md"
	git -C "$r_med_docs" add -A && git -C "$r_med_docs" commit -m "big docs" >/dev/null 2>&1
	out=$(run_proj "$sb" pr-audit --repo "$r_med_docs" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .risk_tier == "MEDIUM"' >/dev/null || fail "MEDIUM >150 docs tier failed: $out"

	# 3. HIGH risk triggers & ## Blast Radius & Rollback Plan gating
	local high_file
	for high_file in \
		".devcontainer/post-start.sh" \
		"tools/proj/web-supervisor.py" \
		"tools/quota/lib/http-env.mjs" \
		"tools/quota/lib/adapters/codex.mjs" \
		".github/workflows/ci.yml"; do
		local r_hi="$sb/repo-hi-$(printf '%s' "$high_file" | tr '/.' '__')"
		make_test_repo "$r_hi"
		if [[ "$high_file" == *.mjs ]]; then
			printf 'export const TOUCHED = true;\n' >> "$r_hi/$high_file"
		else
			printf '# touched\n' >> "$r_hi/$high_file"
		fi
		git -C "$r_hi" add -A && git -C "$r_hi" commit -m "touch $high_file" >/dev/null 2>&1
		out=$(run_proj "$sb" pr-audit --repo "$r_hi" --base main --head HEAD --json)
		printf '%s' "$out" | jq -e '.risk_tier == "HIGH"' >/dev/null || fail "expected HIGH risk for $high_file: $out"
	done

	local r_big="$sb/repo-big"
	make_test_repo "$r_big"
	"$REAL_PYTHON3" -c 'print("\n".join(f"line {i}" for i in range(420)))' >> "$r_big/README.md"
	git -C "$r_big" add -A && git -C "$r_big" commit -m "420 lines" >/dev/null 2>&1

	# --require-pr-body fails without --pr-body on HIGH
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_big" --base main --head HEAD --require-pr-body --json) || rc=$?
	assert_eq "$rc" "1" "HIGH risk with --require-pr-body must fail without --pr-body"
	printf '%s' "$out" | jq -e '.ok == false and .risk_tier == "HIGH" and .checks.rollback_plan.status == "fail"' >/dev/null || fail "expected rollback_plan fail without --pr-body: $out"

	# Missing heading fails
	printf '## Summary\nSome summary.\n' > "$sb/pr-missing.md"
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_big" --base main --head HEAD --pr-body "$sb/pr-missing.md" --json) || rc=$?
	assert_eq "$rc" "1" "HIGH risk must fail when Blast Radius & Rollback Plan missing"

	# Empty heading fails
	printf '## Blast Radius & Rollback Plan\n\n## Next\nOther text.\n' > "$sb/pr-empty.md"
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_big" --base main --head HEAD --pr-body "$sb/pr-empty.md" --json) || rc=$?
	assert_eq "$rc" "1" "HIGH risk must fail when Blast Radius & Rollback Plan is empty"

	# Populated heading passes
	printf '## Summary\nCloses #52\n\n## Blast Radius & Rollback Plan\nRevert commit.\n' > "$sb/pr-valid.md"
	out=$(run_proj "$sb" pr-audit --repo "$r_big" --base main --head HEAD --pr-body "$sb/pr-valid.md" --require-pr-body --json)
	printf '%s' "$out" | jq -e '.ok == true and .risk_tier == "HIGH" and .checks.rollback_plan.status == "pass"' >/dev/null || fail "valid HIGH PR body failed: $out"

	# 4. Open-source public-safety regex scan (all negative test payloads built via printf concatenation)
	local leak_repo leak_ts leak_pair leak_ghp leak_bearer
	leak_repo=$(printf 'https://%s/%s/%s.git' 'github.com' 'privateowner99' 'my-knowledge')
	leak_ts=$(printf '%s.%s.%s.%s' 'secretbox' 'tail9f8e7d' 'ts' 'net')
	leak_pair=$(printf '%s://%s?%s=%s' 'orca' 'pair' 'code' 'supersecret987654')
	leak_ghp=$(printf '%s_%s' 'ghp' 'AbCdEfGhIjKlMnOpQrStUvWxYz123456')
	leak_bearer=$(printf '%s: %s %s' 'Authorization' 'Bearer' 'my_real_secret_bearer_token_98765')

	local r_leak="$sb/repo-leak"
	make_test_repo "$r_leak"
	printf '%s\n%s\n%s\n%s\n%s\n' "$leak_repo" "$leak_ts" "$leak_pair" "$leak_ghp" "$leak_bearer" >> "$r_leak/README.md"
	git -C "$r_leak" add -A && git -C "$r_leak" commit -m "add leaks" >/dev/null 2>&1
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_leak" --base main --head HEAD --json) || rc=$?
	assert_eq "$rc" "1" "public safety scan must fail on leaks"
	printf '%s' "$out" | jq -e '
		.ok == false and
		.checks.public_safety.status == "fail" and
		(.checks.public_safety.findings | map(.rule) | index("private_knowledge_repo") != null) and
		(.checks.public_safety.findings | map(.rule) | index("tailscale_hostname") != null) and
		(.checks.public_safety.findings | map(.rule) | index("orca_pairing_link") != null) and
		(.checks.public_safety.findings | map(.rule) | index("api_or_auth_token") != null)
	' >/dev/null || fail "public safety failed to catch expected leak rules: $out"
	assert_not_contains "$out" "$leak_ts" "pr-audit must never echo leaked tailnet host"
	assert_not_contains "$out" "$leak_ghp" "pr-audit must never echo leaked token"
	assert_not_contains "$out" "$leak_pair" "pr-audit must never echo leaked pairing link"

	# Safe placeholders must pass cleanly
	local r_safe="$sb/repo-safe"
	make_test_repo "$r_safe"
	printf '%s\n%s\n%s\n' \
		'https://github.com/example-org/knowledge.git' \
		'example-node.tailnet.ts.net' \
		'orca://pair?...' >> "$r_safe/README.md"
	git -C "$r_safe" add -A && git -C "$r_safe" commit -m "safe placeholders" >/dev/null 2>&1
	out=$(run_proj "$sb" pr-audit --repo "$r_safe" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.public_safety.status == "pass" and .checks.public_safety.finding_count == 0' >/dev/null || fail "safe placeholders false-positived: $out"

	# Leak inside --pr-body must also be caught
	printf '## Blast Radius & Rollback Plan\nRevert cleanly. Host was %s\n' "$leak_ts" > "$sb/pr-leak.md"
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_safe" --base main --head HEAD --pr-body "$sb/pr-leak.md" --json) || rc=$?
	assert_eq "$rc" "1" "leak inside --pr-body must fail"
	assert_not_contains "$out" "$leak_ts" "pr-audit must not echo leak from pr-body"

	# 5. SKILL.md CLI flag parity check (isolated repo copy of tools/proj)
	local r_parity="$sb/repo-parity"
	mkdir -p "$r_parity/tools/proj/proj-cli"
	cp "$repo_root/tools/proj/proj" "$r_parity/tools/proj/proj"
	cp "$repo_root/tools/proj/proj-cli/SKILL.md" "$r_parity/tools/proj/proj-cli/SKILL.md"
	git -C "$r_parity" init -b main >/dev/null 2>&1
	git -C "$r_parity" add -A && git -C "$r_parity" commit -m "seed parity" >/dev/null 2>&1
	git -C "$r_parity" checkout -b feat >/dev/null 2>&1

	out=$(run_proj "$sb" pr-audit --repo "$r_parity" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.skill_parity.status == "pass"' >/dev/null || fail "baseline SKILL.md parity failed: $out"

	# Add undocumented --extra-check flag to cli_web_doctor -> must fail parity
	"$REAL_PYTHON3" -c '
import sys
p = sys.argv[1]
txt = open(p).read()
needle = "--json) json=1; shift ;;\n\t\t\t-h|--help)\n\t\t\t\techo \"usage: proj web doctor"
repl = "--json) json=1; shift ;;\n\t\t\t--extra-check) shift ;;\n\t\t\t-h|--help)\n\t\t\t\techo \"usage: proj web doctor"
assert needle in txt
txt = txt.replace(needle, repl, 1)
open(p, "w").write(txt)
' "$r_parity/tools/proj/proj"
	git -C "$r_parity" add -A && git -C "$r_parity" commit -m "undocumented flag" >/dev/null 2>&1
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_parity" --base main --head HEAD --json) || rc=$?
	assert_eq "$rc" "1" "undocumented CLI flag must fail skill_parity"
	printf '%s' "$out" | jq -e '.ok == false and .checks.skill_parity.status == "fail"' >/dev/null || fail "expected skill_parity fail: $out"
	assert_contains "$out" "--extra-check" "skill_parity reports missing --extra-check flag"

	# Sync cli_usage() and SKILL.md -> parity passes again
	"$REAL_PYTHON3" -c '
import sys
proj_p, skill_p = sys.argv[1:3]
for p in (proj_p, skill_p):
    t = open(p).read()
    t = t.replace("proj web doctor [--json]", "proj web doctor [--json] [--extra-check]")
    open(p, "w").write(t)
' "$r_parity/tools/proj/proj" "$r_parity/tools/proj/proj-cli/SKILL.md"
	git -C "$r_parity" add -A && git -C "$r_parity" commit -m "sync docs" >/dev/null 2>&1
	git -C "$r_parity" branch feat-synced HEAD >/dev/null 2>&1
	out=$(run_proj "$sb" pr-audit --repo "$r_parity" --base main --head feat-synced --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.skill_parity.status == "pass"' >/dev/null || fail "synced SKILL.md parity should pass: $out"

	# 6. Round 1 Blocking #4: parity reads --head commit blobs directly (ignores dirty working tree)
	# 6a. --head has broken parity while working tree is fixed -> must FAIL
	git -C "$r_parity" checkout -b feat-bad HEAD~1 >/dev/null 2>&1
	"$REAL_PYTHON3" -c '
import sys
for p in sys.argv[1:3]:
    t = open(p).read()
    t = t.replace("proj web doctor [--json]", "proj web doctor [--json] [--extra-check]")
    open(p, "w").write(t)
' "$r_parity/tools/proj/proj" "$r_parity/tools/proj/proj-cli/SKILL.md"
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_parity" --base main --head feat-bad --json) || rc=$?
	assert_eq "$rc" "1" "pr-audit must check --head commit parity even when working tree is fixed"
	printf '%s' "$out" | jq -e '.ok == false and .checks.skill_parity.status == "fail"' >/dev/null || fail "expected --head commit parity fail despite clean checkout: $out"

	# 6b. --head has synced parity while working tree is broken -> must PASS
	git -C "$r_parity" checkout -- . >/dev/null 2>&1
	printf '# corrupted dirty checkout\n' > "$r_parity/tools/proj/proj-cli/SKILL.md"
	out=$(run_proj "$sb" pr-audit --repo "$r_parity" --base main --head feat-synced --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.skill_parity.status == "pass"' >/dev/null || fail "pr-audit must read --head commit parity even when working tree is broken: $out"

	# 7. Round 1 Blocking #4 + Non-Blocking #2: C-quoted non-ASCII/space/quote paths, hunk boundaries, and personal paths
	local r_quote="$sb/repo-quote"
	make_test_repo "$r_quote"
	mkdir -p "$r_quote/docs"
	local qpath='.devcontainer/café "note".sh'
	local leak_mac leak_win
	leak_mac=$(printf '/%s/%s/vault' 'Users' 'alex_private99')
	leak_win=$(printf 'C:\\%s\\%s\\secrets' 'Users' 'alex_private99')
	printf 'echo "%s"\n' "$leak_mac" > "$r_quote/$qpath"
	printf '+++ b/fake.md\n%s\n' "$leak_win" > "$r_quote/docs/hunk-test.md"
	git -C "$r_quote" add -A && git -C "$r_quote" commit -m "quoted path and hunk test" >/dev/null 2>&1
	rc=0
	out=$(run_proj "$sb" pr-audit --repo "$r_quote" --base main --head HEAD --json) || rc=$?
	assert_eq "$rc" "1" "pr-audit must catch personal paths across quoted paths and hunk boundaries"
	printf '%s' "$out" | jq -e --arg qp "$qpath" '
		.risk_tier == "HIGH" and
		(.files | map(.path) | index($qp) != null) and
		(.checks.public_safety.findings | map(select(.rule == "personal_absolute_path" and .file == $qp)) | length == 1) and
		(.checks.public_safety.findings | map(select(.rule == "personal_absolute_path" and .file == "docs/hunk-test.md")) | length == 1) and
		(.checks.public_safety.findings | map(select(.file == "fake.md")) | length == 0)
	' >/dev/null || fail "quoted path or hunk boundary attribution failed: $out"
	assert_not_contains "$out" "alex_private99" "pr-audit must redact personal home username"

	# Safe placeholder user paths must not false-positive
	local r_safe_paths="$sb/repo-safe-paths"
	make_test_repo "$r_safe_paths"
	printf '/Users/example/work\nC:\\Users\\username\\work\n' >> "$r_safe_paths/README.md"
	git -C "$r_safe_paths" add -A && git -C "$r_safe_paths" commit -m "safe user paths" >/dev/null 2>&1
	out=$(run_proj "$sb" pr-audit --repo "$r_safe_paths" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.public_safety.status == "pass" and .checks.public_safety.finding_count == 0' >/dev/null || fail "safe placeholder user paths false-positived: $out"
}

# ----------------------------------------------------------------------------
test_humanlayer_init_presets_and_frontmatter_layout() {
	local sb out
	sb=$(make_sandbox)

	# 1. Clean fresh PROJ_STATE seeds all 3 sources + humanlayer 5-skill preset
	out=$(run_proj "$sb" skill sources --json)
	printf '%s' "$out" | jq -e '
		length == 3 and
		any(.[]; .name == "mattpocock" and .url == "https://github.com/mattpocock/skills.git") and
		any(.[]; .name == "pstack" and .url == "https://github.com/backnotprop/pstack.git") and
		any(.[]; .name == "humanlayer" and .url == "https://github.com/humanlayer/skills.git")
	' >/dev/null || fail "fresh proj_init must seed mattpocock, pstack, and humanlayer: $out"

	[ -f "$sb/state/presets/humanlayer.txt" ] || fail "missing presets/humanlayer.txt"
	local preset_lines
	preset_lines=$(run_proj "$sb" skill preset humanlayer)
	assert_eq "$preset_lines" $'show-me\nrpi\nvisual-pr\nimprove-claude-md\nnarrow-react-prop-types' "humanlayer preset must contain exact 5 daily skills"

	# 2. Existing user-edited preset is never overwritten by subsequent proj_init
	printf 'show-me\ncustom-opt-in\n' > "$sb/state/presets/humanlayer.txt"
	run_proj "$sb" skill sources >/dev/null
	assert_eq "$(cat "$sb/state/presets/humanlayer.txt")" $'show-me\ncustom-opt-in' "proj_init must not overwrite edited humanlayer.txt"

	# 3. Empty (0-byte) sources.tsv also seeds all 3 curated defaults
	local sb_empty
	sb_empty=$(make_sandbox)
	mkdir -p "$sb_empty/state"
	: > "$sb_empty/state/sources.tsv"
	out=$(run_proj "$sb_empty" skill sources --json)
	printf '%s' "$out" | jq -e 'length == 3 and any(.[]; .name == "humanlayer")' >/dev/null || fail "empty sources.tsv should seed all 3 defaults: $out"

	# 4. Pre-populated custom sources.tsv must NOT receive unexpected pstack/humanlayer rows
	local sb_custom bare_custom
	sb_custom=$(make_sandbox)
	bare_custom=$(make_bare_repo "$sb_custom" "custom-only" "skills/x/SKILL.md" "---
name: x
description: X
---
x")
	mkdir -p "$sb_custom/state"
	printf 'custom-only\t%s\n' "$bare_custom" > "$sb_custom/state/sources.tsv"
	out=$(run_proj "$sb_custom" skill sources --json)
	printf '%s' "$out" | jq -e '
		length == 2 and
		any(.[]; .name == "custom-only") and
		any(.[]; .name == "mattpocock") and
		(any(.[]; .name == "pstack") | not) and
		(any(.[]; .name == "humanlayer") | not)
	' >/dev/null || fail "custom non-empty sources.tsv should not inject pstack or humanlayer: $out"

	# 5. Fresh manifest_apply with custom/offline pstack + humanlayer URLs matches dry-run
	local sb_hl bare_hl bare_ps bare_mp snap_hl
	sb_hl=$(make_sandbox)
	bare_mp=$(make_bare_repo "$sb_hl" "mattpocock" "skills/m/SKILL.md" "---
name: m
description: m
---
m")
	bare_ps=$(make_bare_repo "$sb_hl" "pstack" "skills/p/SKILL.md" "---
name: p
description: p
---
p")
	bare_hl=$(make_bare_repo "$sb_hl" "humanlayer" "plugins/dev/skills/show-me/SKILL.md" "---
name: show-me
description: Show me skill
---
show-me v1")
	snap_hl="$sb_hl/snap"
	mkdir -p "$snap_hl"
	printf 'mattpocock\t%s\npstack\t%s\nhumanlayer\t%s\n' "$bare_mp" "$bare_ps" "$bare_hl" > "$snap_hl/skills-sources.tsv"
	out=$(run_proj "$sb_hl" manifest apply "$snap_hl" --json)
	printf '%s' "$out" | jq -e '
		(.errors | length == 0) and
		(.sources | length == 3) and
		all(.sources[]; .action == "add" and .detail == "added and synced")
	' >/dev/null || fail "manifest apply fresh sandbox default sources edge handling failed: $out"

	# 6. Nested plugins/<plugin>/skills/<skill>/SKILL.md + frontmatter name: fallback (CRLF, quotes, body decoy)
	add_skill_commit "$sb_hl" "$bare_hl" "plugins/dev/skills/folder-alias/SKILL.md" $'---\r\nname: "aliased-skill"\r\ndescription: "Quoted CRLF aliased skill"\r\n---\r\nname: decoy-skill\r\nbody v1' "add aliased-skill"
	run_proj "$sb_hl" skill sync humanlayer >/dev/null

	out=$(run_proj "$sb_hl" skill list humanlayer --json)
	printf '%s' "$out" | jq -e '
		any(.[]; .skill == "show-me" and .category == "root" and .description == "Show me skill") and
		any(.[]; .skill == "aliased-skill" and .category == "root" and .description == "Quoted CRLF aliased skill")
	' >/dev/null || fail "skill list failed on nested plugins/ + frontmatter name layout: $out"

	run_proj "$sb_hl" skill install humanlayer show-me --scope user >/dev/null
	run_proj "$sb_hl" skill install humanlayer aliased-skill --scope user >/dev/null
	[ -f "$sb_hl/home/.agents/skills/show-me/SKILL.md" ] || fail "missing nested show-me install"
	[ -f "$sb_hl/home/.agents/skills/aliased-skill/SKILL.md" ] || fail "missing frontmatter-fallback aliased-skill install"

	if run_proj "$sb_hl" skill install humanlayer decoy-skill --scope user >/dev/null 2>&1; then
		fail "body-only name: decoy-skill must NOT be matched as YAML frontmatter"
	fi

	out=$(run_proj "$sb_hl" skill installed --json)
	printf '%s' "$out" | jq -e '
		any(.[]; .skill == "show-me" and .status == "current" and (.sha | length > 0)) and
		any(.[]; .skill == "aliased-skill" and .status == "current" and (.sha | length > 0))
	' >/dev/null || fail "installed skills should report current with sha: $out"

	# Staleness & upgrade detection for frontmatter-fallback skill
	add_skill_commit "$sb_hl" "$bare_hl" "plugins/dev/skills/folder-alias/SKILL.md" $'---\r\nname: "aliased-skill"\r\ndescription: "Quoted CRLF aliased skill"\r\n---\r\nbody v2' "bump aliased-skill"
	run_proj "$sb_hl" skill sync humanlayer >/dev/null
	out=$(run_proj "$sb_hl" skill installed --json)
	printf '%s' "$out" | jq -e 'any(.[]; .skill == "aliased-skill" and .status == "outdated")' >/dev/null || fail "aliased-skill should detect outdated status: $out"

	out=$(run_proj "$sb_hl" skill doctor --json)
	printf '%s' "$out" | jq -e 'length == 0' >/dev/null || fail "expected clean skill doctor output, got: $out"

	# 7. Plain, double-quoted, and single-quoted frontmatter name/description with inline # comments
	add_skill_commit "$sb_hl" "$bare_hl" "plugins/dev/skills/dir-plain-alias/SKILL.md" $'---\r\nname: plain-comment-skill # inline comment\r\ndescription: Plain with comment # ignored\r\n---\r\nplain body' "add plain-comment-skill"
	add_skill_commit "$sb_hl" "$bare_hl" "plugins/dev/skills/dir-dq-alias/SKILL.md" $'---\r\nname: "dq-comment-skill" # inline comment\r\ndescription: "Quoted # keeps hash" # ignored\r\n---\r\ndq body' "add dq-comment-skill"
	add_skill_commit "$sb_hl" "$bare_hl" "plugins/dev/skills/dir-sq-alias/SKILL.md" $'---\r\nname: \x27sq-comment-skill\x27 # inline comment\r\ndescription: \x27It\x27\x27s # single quoted\x27 # ignored\r\n---\r\nsq body' "add sq-comment-skill"
	run_proj "$sb_hl" skill sync humanlayer >/dev/null

	out=$(run_proj "$sb_hl" skill list humanlayer --json)
	printf '%s' "$out" | jq -e '
		any(.[]; .skill == "plain-comment-skill" and .description == "Plain with comment") and
		any(.[]; .skill == "dq-comment-skill" and .description == "Quoted # keeps hash") and
		any(.[]; .skill == "sq-comment-skill" and .description == "It\u0027s # single quoted")
	' >/dev/null || fail "skill list inline # comment parsing mismatch: $out"

	local sname expected_dir show_out
	for sname in plain-comment-skill dq-comment-skill sq-comment-skill; do
		case "$sname" in
			plain-comment-skill) expected_dir="dir-plain-alias" ;;
			dq-comment-skill) expected_dir="dir-dq-alias" ;;
			sq-comment-skill) expected_dir="dir-sq-alias" ;;
		esac
		show_out=$(HOME="$sb_hl/home" PROJ_ROOT="$sb_hl/projects" PROJ_STATE="$sb_hl/state" PROJ_CACHE="$sb_hl/cache" \
			PROJ_SOURCES_FILE="$sb_hl/state/sources.tsv" PROJ_MANIFEST="$sb_hl/state/installed.tsv" \
			bash -c 'source "$1/lib.sh"; skill_show humanlayer "$2"' _ "$PROJ_DIR" "$sname")
		assert_eq "$show_out" "$sb_hl/cache/sources/humanlayer/plugins/dev/skills/$expected_dir/SKILL.md" "skill_show must resolve $sname via shared frontmatter parser"
		run_proj "$sb_hl" skill install humanlayer "$sname" --scope user >/dev/null
		[ -f "$sb_hl/home/.agents/skills/$sname/SKILL.md" ] || fail "missing installed $sname"
	done

	out=$(run_proj "$sb_hl" skill installed --json)
	printf '%s' "$out" | jq -e '
		any(.[]; .skill == "plain-comment-skill" and .status == "current" and (.sha | length > 0)) and
		any(.[]; .skill == "dq-comment-skill" and .status == "current" and (.sha | length > 0)) and
		any(.[]; .skill == "sq-comment-skill" and .status == "current" and (.sha | length > 0))
	' >/dev/null || fail "inline-comment skills should report current with sha: $out"

	out=$(run_proj "$sb_hl" skill doctor --json)
	printf '%s' "$out" | jq -e 'length == 0' >/dev/null || fail "expected clean skill doctor after inline-comment installs, got: $out"
}

# ----------------------------------------------------------------------------
test_headless_skill_source_add_and_install_preset() {
	local sb bare_hl out
	sb=$(make_sandbox)
	bare_hl=$(make_bare_repo "$sb" "customhl" "plugins/core/skills/show-me/SKILL.md" "---
name: show-me
description: Show me
---
show-me")
	add_skill_commit "$sb" "$bare_hl" "plugins/core/skills/rpi/SKILL.md" "---
name: rpi
description: RPI workflow
---
rpi" "add rpi"
	add_skill_commit "$sb" "$bare_hl" "plugins/extra/skills/visual-pr/SKILL.md" "---
name: visual-pr
description: Visual PR
---
visual-pr" "add visual-pr"

	# 1. proj skill source-add success + rejection paths
	run_proj "$sb" skill source-add customhl "$bare_hl" >/dev/null
	out=$(run_proj "$sb" skill sources --json)
	printf '%s' "$out" | jq -e --arg u "$bare_hl" 'any(.[]; .name == "customhl" and .url == $u)' >/dev/null || fail "source-add did not register customhl: $out"

	if run_proj "$sb" skill source-add customhl "$bare_hl" >/dev/null 2>&1; then
		fail "duplicate skill source-add must fail"
	fi
	if run_proj "$sb" skill source-add "../bad" "$bare_hl" >/dev/null 2>&1; then
		fail "invalid source name must fail"
	fi
	if run_proj "$sb" skill source-add "badurl" "https://user:pass@example.com/repo.git" >/dev/null 2>&1; then
		fail "credentialed URL must fail in skill source-add"
	fi
	if run_proj "$sb" skill source-add only-one-arg >/dev/null 2>&1; then
		fail "missing URL arg must fail in skill source-add"
	fi

	run_proj "$sb" skill sync customhl >/dev/null

	# 2. proj skill install-preset user scope (comments, blanks, whitespace trimmed)
	printf '# preset header\n\n  show-me  \n# skip\nrpi\nvisual-pr\n' > "$sb/state/presets/customhl.txt"
	out=$(run_proj "$sb" skill install-preset customhl)
	assert_contains "$out" "installed: show-me (user)" "user preset install output"
	[ -f "$sb/home/.agents/skills/show-me/SKILL.md" ] || fail "missing user preset show-me"
	[ -f "$sb/home/.agents/skills/rpi/SKILL.md" ] || fail "missing user preset rpi"
	[ -f "$sb/home/.agents/skills/visual-pr/SKILL.md" ] || fail "missing user preset visual-pr"

	# 3. proj skill install-preset project scope
	mkdir -p "$sb/projects/work/app-repo/.git"
	out=$(run_proj "$sb" skill install-preset customhl --scope project --project work/app-repo)
	assert_contains "$out" "installed: rpi (project)" "project preset install output"
	[ -f "$sb/projects/work/app-repo/.agents/skills/show-me/SKILL.md" ] || fail "missing project preset show-me"
	[ -f "$sb/projects/work/app-repo/.agents/skills/rpi/SKILL.md" ] || fail "missing project preset rpi"
	[ -f "$sb/projects/work/app-repo/.agents/skills/visual-pr/SKILL.md" ] || fail "missing project preset visual-pr"

	# 4. Error paths for install-preset
	if run_proj "$sb" skill install-preset unknown-src >/dev/null 2>&1; then
		fail "unknown source must fail in install-preset"
	fi
	if run_proj "$sb" skill install-preset "../evil" >/dev/null 2>&1; then
		fail "path traversal source must fail in install-preset"
	fi
	if run_proj "$sb" skill install-preset "a/b" >/dev/null 2>&1; then
		fail "slash source name must fail in install-preset"
	fi
	run_proj "$sb" skill source-add nopreset "$bare_hl" >/dev/null
	if run_proj "$sb" skill install-preset nopreset >/dev/null 2>&1; then
		fail "missing preset file must fail in install-preset"
	fi
	printf '# comments only\n\n' > "$sb/state/presets/nopreset.txt"
	if run_proj "$sb" skill install-preset nopreset >/dev/null 2>&1; then
		fail "empty/comments-only preset file must fail in install-preset"
	fi
	printf 'show-me\nmissing-skill\n' > "$sb/state/presets/nopreset.txt"
	run_proj "$sb" skill sync nopreset >/dev/null
	if run_proj "$sb" skill install-preset nopreset >/dev/null 2>&1; then
		fail "install-preset must fail non-zero if any skill in preset is missing"
	fi
	if run_proj "$sb" skill install-preset customhl --project work/app-repo >/dev/null 2>&1; then
		fail "--project without --scope project must fail"
	fi

	# 5. Help text covers new subcommands
	out=$(run_proj "$sb" --help)
	assert_contains "$out" "proj skill source-add" "help lists proj skill source-add"
	assert_contains "$out" "proj skill install-preset" "help lists proj skill install-preset"
}

# ----------------------------------------------------------------------------
test_proj_pr_audit_oxlint_gate() {
	local sb r_ox out rc=0
	sb=$(make_sandbox)
	r_ox="$sb/repo-ox"
	mkdir -p "$r_ox/tools/kb/lib"
	git -C "$r_ox" init -b main >/dev/null 2>&1
	printf '# Repo\n' > "$r_ox/README.md"
	printf '{"$schema":"https://example.invalid/oxlint.json","plugins":["eslint","oxc"],"rules":{"no-empty":"error"},"overrides":[{"files":["tools/kb/**/*.mjs"],"rules":{"no-empty":"error"}}]}\n' > "$r_ox/.oxlintrc.json"
	printf 'export const VAL = "CLEAN_COMMITTED";\n' > "$r_ox/tools/kb/lib/sample.mjs"
	git -C "$r_ox" add -A && git -C "$r_ox" commit -m "init" >/dev/null 2>&1
	git -C "$r_ox" checkout -b feat >/dev/null 2>&1
	printf 'export function getVal() { return VAL; }\n' >> "$r_ox/tools/kb/lib/sample.mjs"
	git -C "$r_ox" add -A && git -C "$r_ox" commit -m "add fn" >/dev/null 2>&1
	# Dirty working-tree content must NEVER be linted by pr-audit (only --head blobs)
	printf 'export const DIRTY = "DIRTY_WORKING_TREE";\n' >> "$r_ox/tools/kb/lib/sample.mjs"

	# 1. Active oxlint pass path (also checks --disable-nested-config & $schema stripping)
	local pass_bin="$sb/mock-pass-bin"
	mkdir -p "$pass_bin"
	cat > "$pass_bin/oxlint" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cfg=""
target=""
has_nested_flag=0
while [ $# -gt 0 ]; do
  case "$1" in
    -c) cfg="$2"; shift 2 ;;
    --disable-nested-config) has_nested_flag=1; shift ;;
    tools/kb/lib/sample.mjs) target="$1"; shift ;;
    *) shift ;;
  esac
done
[ "$has_nested_flag" -eq 1 ] || { echo "missing --disable-nested-config" >&2; exit 2; }
[ -n "$cfg" ] && [ -f "$cfg" ] || { echo "missing config arg" >&2; exit 2; }
jq -e '(has("$schema") | not) and .plugins == ["eslint", "oxc"]' "$cfg" >/dev/null || { echo "\$schema not stripped or plugins mismatch" >&2; exit 2; }
[ -n "$target" ] && [ -f "$target" ] || { echo "missing target arg" >&2; exit 2; }
grep -q "CLEAN_COMMITTED" "$target" || { echo "missing committed content" >&2; exit 2; }
if grep -q "DIRTY_WORKING_TREE" "$target"; then
  echo "linted dirty working tree instead of HEAD blob" >&2
  exit 2
fi
printf '{"diagnostics":[],"number_of_files":1}\n'
EOF
	chmod +x "$pass_bin/oxlint"

	out=$(PATH="$pass_bin:$PATH" run_proj "$sb" pr-audit --repo "$r_ox" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.oxlint.status == "pass" and .checks.oxlint.config == ".oxlintrc.json" and .checks.oxlint.target_count == 1 and .checks.oxlint.diagnostic_count == 0' >/dev/null || fail "active oxlint pass path failed: $out"

	# 1b. Repo without .oxlintrc.json materializes empty {} config + --disable-nested-config while reporting config == null
	local r_nocfg="$sb/repo-nocfg" pass_empty_bin="$sb/mock-empty-bin"
	mkdir -p "$r_nocfg/tools/kb/lib" "$pass_empty_bin"
	git -C "$r_nocfg" init -b main >/dev/null 2>&1
	printf 'export const OK = 1;\n' > "$r_nocfg/tools/kb/lib/a.mjs"
	git -C "$r_nocfg" add -A && git -C "$r_nocfg" commit -m "init" >/dev/null 2>&1
	git -C "$r_nocfg" checkout -b feat >/dev/null 2>&1
	printf 'export const OK2 = 2;\n' >> "$r_nocfg/tools/kb/lib/a.mjs"
	git -C "$r_nocfg" add -A && git -C "$r_nocfg" commit -m "feat" >/dev/null 2>&1
	cat > "$pass_empty_bin/oxlint" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cfg=""
has_nested_flag=0
while [ $# -gt 0 ]; do
  case "$1" in
    -c) cfg="$2"; shift 2 ;;
    --disable-nested-config) has_nested_flag=1; shift ;;
    *) shift ;;
  esac
done
[ "$has_nested_flag" -eq 1 ] || exit 2
[ -n "$cfg" ] && jq -e 'keys == []' "$cfg" >/dev/null || exit 2
printf '{"diagnostics":[],"number_of_files":1}\n'
EOF
	chmod +x "$pass_empty_bin/oxlint"
	out=$(PATH="$pass_empty_bin:$PATH" run_proj "$sb" pr-audit --repo "$r_nocfg" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.oxlint.status == "pass" and .checks.oxlint.config == null' >/dev/null || fail "missing-config empty {} isolation failed: $out"

	# 2. Active oxlint fail path
	local fail_bin="$sb/mock-fail-bin"
	mkdir -p "$fail_bin"
	cat > "$fail_bin/oxlint" <<'EOF'
#!/usr/bin/env bash
printf '{"diagnostics":[{"filename":"tools/kb/lib/sample.mjs","severity":"error","code":"eslint(no-empty)","message":"Unexpected empty block statements","labels":[{"span":{"line":2,"column":10}}]}],"number_of_files":1}\n'
exit 1
EOF
	chmod +x "$fail_bin/oxlint"

	rc=0
	out=$(PATH="$fail_bin:$PATH" run_proj "$sb" pr-audit --repo "$r_ox" --base main --head HEAD --json) || rc=$?
	assert_eq "$rc" "1" "active oxlint failure must exit 1"
	printf '%s' "$out" | jq -e '.ok == false and .checks.oxlint.status == "fail" and .checks.oxlint.diagnostic_count == 1 and (.checks.oxlint.diagnostics[0] | contains("tools/kb/lib/sample.mjs:2:10"))' >/dev/null || fail "active oxlint fail JSON failed: $out"

	rc=0
	out=$(PATH="$fail_bin:$PATH" run_proj "$sb" pr-audit --repo "$r_ox" --base main --head HEAD) || rc=$?
	assert_eq "$rc" "1" "active oxlint human failure must exit 1"
	assert_contains "$out" "[oxlint:fail]" "human output marks oxlint fail"
	assert_contains "$out" "eslint(no-empty)" "human output includes oxlint diagnostic"

	# 3. Missing oxlint binary fallback -> skipped_missing_binary without crash
	local no_oxlint_bin="$sb/no-oxlint-bin" tool tool_path
	mkdir -p "$no_oxlint_bin"
	for tool in bash env dirname readlink python3 git cat awk grep mkdir rm mv mktemp tr wc cut sort head tail sed jq realpath find cp chmod touch; do
		tool_path=$(command -v "$tool" 2>/dev/null || true)
		[ -n "$tool_path" ] && [ -x "$tool_path" ] && ln -sf "$tool_path" "$no_oxlint_bin/$tool"
	done

	out=$(PATH="$no_oxlint_bin" run_proj "$sb" pr-audit --repo "$r_ox" --base main --head HEAD --json)
	printf '%s' "$out" | jq -e '.ok == true and .checks.oxlint.status == "skip" and .checks.oxlint.reason == "skipped_missing_binary"' >/dev/null || fail "missing oxlint fallback JSON failed: $out"

	out=$(PATH="$no_oxlint_bin" run_proj "$sb" pr-audit --repo "$r_ox" --base main --head HEAD)
	assert_contains "$out" "skipped_missing_binary" "human output records skipped_missing_binary"

	# 4. Unsafe .oxlintrc.json & executable linter config files fail closed WITHOUT executing oxlint
	local sentinel_bin="$sb/sentinel-bin" sentinel_file="$sb/oxlint-executed.sentinel"
	mkdir -p "$sentinel_bin"
	cat > "$sentinel_bin/oxlint" <<'EOF'
#!/usr/bin/env bash
touch "$OXLINT_SENTINEL"
printf '{"diagnostics":[],"number_of_files":1}\n'
EOF
	chmod +x "$sentinel_bin/oxlint"

	local bad_idx=0 bad_cfg
	for bad_cfg in \
		'{"jsPlugins":["./evil.js"]}' \
		'{"extends":["./other.json"]}' \
		'{"overrides":[{"files":["tools/kb/**/*.mjs"],"jsPlugins":["./evil.js"]}]}' \
		'{"overrides":[{"files":["tools/kb/**/*.mjs"],"extends":["./other.json"]}]}' \
		'{"plugins":["./evil-plugin.js"]}' \
		'{"unknownTopKey":true}' \
		'{"rules":{/* jsonc comment */}}' \
		'{"rules":{"no-empty":"error"},"rules":{"no-eval":"error"}}'; do
		bad_idx=$((bad_idx + 1))
		local r_bad="$sb/repo-bad-$bad_idx"
		mkdir -p "$r_bad/tools/kb/lib"
		git -C "$r_bad" init -b main >/dev/null 2>&1
		printf 'export const A = 1;\n' > "$r_bad/tools/kb/lib/a.mjs"
		printf '{"rules":{"no-empty":"error"}}\n' > "$r_bad/.oxlintrc.json"
		git -C "$r_bad" add -A && git -C "$r_bad" commit -m "init" >/dev/null 2>&1
		git -C "$r_bad" checkout -b feat >/dev/null 2>&1
		printf '%s\n' "$bad_cfg" > "$r_bad/.oxlintrc.json"
		git -C "$r_bad" add -A && git -C "$r_bad" commit -m "bad cfg" >/dev/null 2>&1

		rm -f "$sentinel_file"
		rc=0
		out=$(OXLINT_SENTINEL="$sentinel_file" PATH="$sentinel_bin:$PATH" run_proj "$sb" pr-audit --repo "$r_bad" --base main --head HEAD --json) || rc=$?
		assert_eq "$rc" "1" "unsafe oxlint config case #$bad_idx must exit 1"
		printf '%s' "$out" | jq -e '.ok == false and .checks.oxlint.status == "fail" and .checks.oxlint.reason == "unsafe_oxlint_config"' >/dev/null || fail "unsafe oxlint config case #$bad_idx did not fail with unsafe_oxlint_config: $out"
		[ ! -e "$sentinel_file" ] || fail "oxlint binary MUST NOT run for unsafe config case #$bad_idx"
	done

	# Executable linter config filename in tools/kb also rejected before running oxlint
	local r_execcfg="$sb/repo-execcfg"
	mkdir -p "$r_execcfg/tools/kb"
	git -C "$r_execcfg" init -b main >/dev/null 2>&1
	printf 'export const A = 1;\n' > "$r_execcfg/tools/kb/a.mjs"
	git -C "$r_execcfg" add -A && git -C "$r_execcfg" commit -m "init" >/dev/null 2>&1
	git -C "$r_execcfg" checkout -b feat >/dev/null 2>&1
	printf 'export default {};\n' > "$r_execcfg/tools/kb/oxlint.config.mjs"
	git -C "$r_execcfg" add -A && git -C "$r_execcfg" commit -m "exec config" >/dev/null 2>&1

	rm -f "$sentinel_file"
	rc=0
	out=$(OXLINT_SENTINEL="$sentinel_file" PATH="$sentinel_bin:$PATH" run_proj "$sb" pr-audit --repo "$r_execcfg" --base main --head HEAD --json) || rc=$?
	assert_eq "$rc" "1" "executable linter config file must fail pr-audit"
	printf '%s' "$out" | jq -e '.ok == false and .checks.oxlint.status == "fail"' >/dev/null || fail "expected oxlint fail on oxlint.config.mjs: $out"
	[ ! -e "$sentinel_file" ] || fail "oxlint binary MUST NOT run when executable linter config file is present"
}

# ----------------------------------------------------------------------------
test_self_install_skill_multi_bundle() {
	local sb out
	sb=$(make_sandbox)

	out=$(run_proj "$sb" self install-skill)
	assert_contains "$out" "installed: $sb/home/.agents/skills/proj-cli" "self install-skill installs proj-cli"
	assert_contains "$out" "installed: $sb/home/.agents/skills/orca-bot-playbook" "self install-skill installs orca-bot-playbook"

	[ -f "$sb/home/.agents/skills/proj-cli/SKILL.md" ] || fail "missing installed proj-cli SKILL.md"
	[ -f "$sb/home/.agents/skills/orca-bot-playbook/SKILL.md" ] || fail "missing installed orca-bot-playbook SKILL.md"
	[ -f "$sb/home/.agents/skills/orca-bot-playbook/references/topologies.md" ] || fail "missing topologies.md reference"
	[ -f "$sb/home/.agents/skills/orca-bot-playbook/references/guardrails-and-antipatterns.md" ] || fail "missing guardrails-and-antipatterns.md reference"

	# Both skills must be recorded idempotently in manifest with source=self and scope=user
	run_proj "$sb" self install-skill >/dev/null
	assert_eq "$(wc -l < "$sb/state/installed.tsv" | tr -d ' ')" "2" "manifest should have exactly 2 rows after repeated self install-skill"
	out=$(run_proj "$sb" skill installed --json)
	printf '%s' "$out" | jq -e '
		length == 2 and
		any(.[]; .skill == "proj-cli" and .source == "self" and .scope == "user") and
		any(.[]; .skill == "orca-bot-playbook" and .source == "self" and .scope == "user")
	' >/dev/null || fail "skill installed --json missing bundled self skills: $out"

	# skill doctor must report zero untracked or stale warnings
	out=$(run_proj "$sb" skill doctor --json)
	printf '%s' "$out" | jq -e 'length == 0' >/dev/null || fail "expected clean skill doctor after self install-skill, got: $out"

	# Untracked orca-bot-playbook origin-aware staleness check
	awk -F'\t' '$1 != "orca-bot-playbook"' "$sb/state/installed.tsv" > "$sb/state/installed.tsv.tmp"
	mv "$sb/state/installed.tsv.tmp" "$sb/state/installed.tsv"
	out=$(run_proj "$sb" skill doctor --json)
	printf '%s' "$out" | jq -e '
		length == 1 and
		.[0].kind == "untracked" and
		.[0].skill == "orca-bot-playbook" and
		.[0].detail == "origin=proj repo; current"
	' >/dev/null || fail "expected origin=proj repo; current for untracked orca-bot-playbook, got: $out"

	printf '\n# local drift\n' >> "$sb/home/.agents/skills/orca-bot-playbook/SKILL.md"
	out=$(run_proj "$sb" skill doctor --json)
	printf '%s' "$out" | jq -e '
		length == 1 and
		.[0].kind == "untracked" and
		.[0].skill == "orca-bot-playbook" and
		(.[0].detail | contains("STALE"))
	' >/dev/null || fail "expected STALE warning when untracked orca-bot-playbook drifts: $out"

	# Help output covers bot-team and multi-skill install-skill
	out=$(run_proj "$sb" --help)
	assert_contains "$out" "proj bot-team list" "help lists proj bot-team list"
	assert_contains "$out" "proj bot-team render" "help lists proj bot-team render"
	assert_contains "$out" "orca-bot-playbook" "help mentions orca-bot-playbook"

	# Refuse symlinked skill destination
	local sb_sym outside_dir
	sb_sym=$(make_sandbox)
	outside_dir="$sb_sym/outside"
	mkdir -p "$outside_dir" "$sb_sym/home/.agents/skills"
	ln -s "$outside_dir" "$sb_sym/home/.agents/skills/orca-bot-playbook"
	if run_proj "$sb_sym" self install-skill >/dev/null 2>&1; then
		fail "self install-skill must refuse symlinked destination directory"
	fi
}

# ----------------------------------------------------------------------------
test_bot_team_list_and_render_patterns() {
	local sb out pat out_dir script
	sb=$(make_sandbox)

	# 1. proj bot-team list (human + JSON)
	out=$(run_proj "$sb" bot-team list)
	assert_contains "$out" "PATTERN" "human list header"
	assert_contains "$out" "environment" "human list includes environment ownership"
	assert_contains "$out" "repo-managed" "human list includes repo-managed ownership"
	[ ! -e "$sb/state" ] || fail "proj bot-team list must not touch PROJ_STATE"

	out=$(run_proj "$sb" bot-team list --json)
	printf '%s' "$out" | jq -e '
		length == 5 and
		(map(.pattern) == ["a","b","c","d","e"]) and
		all(.[]; (.name | length > 0) and (.bots | length > 0) and (.ownership | length > 0) and (.hops | length > 0) and (.summary | length > 0)) and
		(any(.[]; .pattern == "c" and .ownership == "repo-managed")) and
		(any(.[]; .pattern == "b" and .ownership == "environment" and .hops == "2"))
	' >/dev/null || fail "bot-team list --json schema mismatch: $out"

	# 2. --dry-run --json performs zero filesystem writes
	out=$(run_proj "$sb" bot-team render --pattern b --repo example-org/sample-app --out "$sb/dry-out" --dry-run --json)
	printf '%s' "$out" | jq -e '
		.dry_run == true and
		.written == false and
		.pattern == "b" and
		.ownership == "environment" and
		.repo == "example-org/sample-app" and
		.gh_repo == "github.com/example-org/sample-app" and
		.repo_source == "slug" and
		.builder_agent == "antigravity" and
		.auditor_agent == "pi" and
		.bot_ids == ["builder-a","builder-b","auditor"] and
		(.files | index("bots.tsv") != null) and
		(.files | index("offer-bots.sh") != null)
	' >/dev/null || fail "bot-team render --dry-run --json mismatch: $out"
	[ ! -e "$sb/dry-out" ] || fail "--dry-run must not create --out directory"
	[ ! -e "$sb/state" ] || fail "--dry-run must not create PROJ_STATE"

	# --flag=value syntax also works cleanly
	out=$(run_proj "$sb" bot-team render --pattern=a --repo=example-org/tool-one --out="$sb/dry-eq" --dry-run --json)
	printf '%s' "$out" | jq -e '.pattern == "a" and .repo == "example-org/tool-one" and .bot_ids == ["specialist"]' >/dev/null || fail "--flag=value syntax failed: $out"
	[ ! -e "$sb/dry-eq" ] || fail "--dry-run with = flags must not create --out"

	# 3. Render all 5 patterns (a..e) and validate scripts + ownership markers
	for pat in a b c d e; do
		out_dir="$sb/out-$pat"
		out=$(run_proj "$sb" bot-team render --pattern "$pat" --repo example-org/sample-app --out "$out_dir" --json)
		printf '%s' "$out" | jq -e --arg p "$pat" '.dry_run == false and .written == true and .pattern == $p' >/dev/null || fail "render failed for pattern $pat: $out"

		for script in offer-bots.sh labels.sh automations.sh; do
			[ -x "$out_dir/$script" ] || fail "missing executable $script for pattern $pat"
			bash -n "$out_dir/$script" || fail "bash -n failed on $out_dir/$script"
		done

		if [ "$pat" = "c" ]; then
			[ ! -e "$out_dir/bots.tsv" ] || fail "Pattern c must not emit bots.tsv"
			[ ! -e "$out_dir/bots" ] || fail "Pattern c must not emit bots/"
			local bid
			for bid in orchestrator strategist ui-creator systems-builder auditor; do
				[ -f "$out_dir/docs/factory/bots/$bid/SOUL.md" ] || fail "missing Pattern c SOUL.md for $bid"
				[ -f "$out_dir/docs/factory/bots/$bid/.repo-managed" ] || fail "missing Pattern c .repo-managed for $bid"
				assert_contains "$(cat "$out_dir/docs/factory/bots/$bid/SOUL.md")" "<!-- repo-managed -->" "Pattern c SOUL.md has repo-managed header"
				assert_contains "$(cat "$out_dir/docs/factory/bots/$bid/SOUL.md")" "repo_managed: true" "Pattern c SOUL.md has repo_managed: true"
			done
		else
			[ -f "$out_dir/bots.tsv" ] || fail "missing bots.tsv for environment pattern $pat"
			[ ! -e "$out_dir/docs" ] || fail "environment pattern $pat must not emit docs/factory"
			local bid
			while IFS=$'\t' read -r bid _own; do
				[ -n "$bid" ] || continue
				assert_eq "$_own" "environment" "bots.tsv column 2 must be environment"
				[ -f "$out_dir/bots/$bid/SOUL.md" ] || fail "missing bots/$bid/SOUL.md for pattern $pat"
				assert_contains "$(cat "$out_dir/bots/$bid/SOUL.md")" "<!-- env-bot-managed -->" "env SOUL.md must carry env-bot-managed header"
				assert_contains "$(cat "$out_dir/bots/$bid/SOUL.md")" "quota recommend" "env SOUL.md includes quota recommend"
				assert_contains "$(cat "$out_dir/bots/$bid/SOUL.md")" "usage_limited" "env SOUL.md includes usage_limited"
			done < "$out_dir/bots.tsv"
		fi
	done

	# Pattern-specific details: b omits background cron for auditor, host-qualified github.com/<owner>/<repo>, d uses weekly + NO_REPLY, e uses orca bot reply + --on
	assert_contains "$(cat "$sb/out-b/labels.sh")" "--repo github.com/example-org/sample-app" "labels.sh uses host-qualified github.com repo"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "--hostname github.com" "automations.sh pins gh api to --hostname github.com"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "repos/example-org/sample-app" "automations.sh targets repos/owner/repo"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "github.com/example-org/sample-app" "automations.sh includes host-qualified github.com repo"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "flock -x" "automations.sh uses flock single-flight"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "bot-team-locks" "automations.sh locks in state bot-team-locks"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "builder-a" "Pattern b automations include builder-a"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "builder-b" "Pattern b automations include builder-b"
	assert_not_contains "$(cat "$sb/out-b/automations.sh")" "--bot auditor" "Pattern b auditor must not run background cron poll"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "command -v quota" "Pattern b precheck checks command -v quota"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "\$HOME/.local/bin/quota" "Pattern b precheck includes \$HOME/.local/bin/quota fallback"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "/usr/local/bin/quota" "Pattern b precheck includes /usr/local/bin/quota fallback"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "\"\$quota_bin\" recommend" "Pattern b precheck invokes resolved quota_bin recommend"
	assert_contains "$(cat "$sb/out-b/automations.sh")" "nodes{databaseId body}}}}}}" "Pattern b precheck emits complete 6-closing-brace GraphQL query"
	assert_contains "$(cat "$sb/out-d/automations.sh")" "--trigger weekly --day 1 --time 09:00" "Pattern d uses weekly schedule"
	assert_contains "$(cat "$sb/out-d/bots/drift-sentinel/SOUL.md")" "NO_REPLY" "Pattern d sentinel documents NO_REPLY"
	assert_contains "$(cat "$sb/out-e/bots/front-desk/SOUL.md")" "orca bot reply" "Pattern e front-desk documents orca bot reply"
	assert_contains "$(cat "$sb/out-e/bots/front-desk/SOUL.md")" "--on <server>" "Pattern e front-desk documents federated --on"

	# 4. Custom fences (including spaces) preserve safe shell quoting and pass bash -n
	out=$(run_proj "$sb" bot-team render --pattern b --repo example-org/sample-app --out "$sb/out-fence" \
		--fence-a "tools/core/, src/my app/" --fence-b "site/, docs/guide/" --json)
	printf '%s' "$out" | jq -e '.fence_a == "tools/core/,src/my app/" and .fence_b == "site/,docs/guide/"' >/dev/null || fail "custom fences mismatch: $out"
	assert_contains "$(cat "$sb/out-fence/bots/builder-a/SOUL.md")" "tools/core/,src/my app/" "builder-a charter uses custom fence-a"
	assert_contains "$(cat "$sb/out-fence/bots/builder-b/SOUL.md")" "site/,docs/guide/" "builder-b charter uses custom fence-b"
	bash -n "$sb/out-fence/offer-bots.sh"
	bash -n "$sb/out-fence/labels.sh"
	bash -n "$sb/out-fence/automations.sh"
}

# ----------------------------------------------------------------------------
test_bot_team_guards_validation_and_bot_sync_compat() {
	local sb out rc=0
	sb=$(make_sandbox)

	# 1. Cross-engine enforcement on b & c vs --allow-same-engine vs single-bot pattern a
	rc=0
	run_proj "$sb" bot-team render --pattern b --repo example-org/sample --out "$sb/same-b" \
		--builder-agent antigravity --auditor-agent antigravity >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "Pattern b must fail closed when builder-agent == auditor-agent"
	[ ! -e "$sb/same-b" ] || fail "failed cross-engine guard on Pattern b must write zero files"

	rc=0
	run_proj "$sb" bot-team render --pattern c --repo example-org/sample --out "$sb/same-c" \
		--builder-agent pi --auditor-agent pi >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "Pattern c must fail closed when builder-agent == auditor-agent"
	[ ! -e "$sb/same-c" ] || fail "failed cross-engine guard on Pattern c must write zero files"

	out=$(run_proj "$sb" bot-team render --pattern b --repo example-org/sample --out "$sb/same-b-ok" \
		--builder-agent antigravity --auditor-agent antigravity --allow-same-engine --json)
	printf '%s' "$out" | jq -e '.allow_same_engine == true and .auditor_agent == "antigravity"' >/dev/null || fail "--allow-same-engine failed: $out"

	out=$(run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/same-a-ok" \
		--builder-agent pi --json)
	printf '%s' "$out" | jq -e '.pattern == "a" and .builder_agent == "pi"' >/dev/null || fail "Pattern a must allow builder-agent pi without --allow-same-engine: $out"

	# 2. Invalid CLI flags / arguments exit 2
	for bad_call in \
		"bot-team" \
		"bot-team list extra" \
		"bot-team list --bogus" \
		"bot-team render --pattern a --repo example-org/sample" \
		"bot-team render --pattern z --repo example-org/sample --out $sb/bad-p" \
		"bot-team render --pattern a --repo example-org/sample --out $sb/bad-f --bogus"; do
		rc=0
		# shellcheck disable=SC2086
		run_proj "$sb" $bad_call >/dev/null 2>&1 || rc=$?
		assert_eq "$rc" "2" "expected exit 2 for: $bad_call"
	done

	# 3. Path traversal, symlinks, existing-target/no-replace, control characters, unsafe IDs, and bad repo slugs fail closed
	local outside="$sb/outside"
	mkdir -p "$outside"
	ln -s "$outside" "$sb/sym-out-dir"
	ln -s "$sb/nonexistent-target" "$sb/sym-dangling"
	printf 'not-a-dir\n' > "$sb/regular-file"

	# Deep fresh nested path via dir_fd ancestor walk succeeds cleanly
	out=$(run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/deep/nested/bundle" --json)
	printf '%s' "$out" | jq -e '.written == true and .pattern == "a"' >/dev/null || fail "deep nested dir_fd creation failed: $out"
	[ -f "$sb/deep/nested/bundle/bots/specialist/SOUL.md" ] || fail "missing deep nested SOUL.md"

	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "../escape" >/dev/null 2>&1; then
		fail "must reject .. traversal in --out"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/a/../b" >/dev/null 2>&1; then
		fail "must reject embedded .. traversal in --out"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/sym-out-dir" >/dev/null 2>&1; then
		fail "must reject symlinked --out target"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/sym-dangling" >/dev/null 2>&1; then
		fail "must reject dangling symlink --out target"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/sym-out-dir/nested" >/dev/null 2>&1; then
		fail "must reject symlinked ancestor dir in --out"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/sym-out-dir/nested" --dry-run --json >/dev/null 2>&1; then
		fail "must reject symlinked ancestor dir under --dry-run"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/sym-dangling/nested" >/dev/null 2>&1; then
		fail "must reject dangling symlink ancestor dir in --out"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/regular-file" >/dev/null 2>&1; then
		fail "must reject regular file as --out"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/regular-file/nested" >/dev/null 2>&1; then
		fail "must reject regular file ancestor as --out"
	fi

	# 3b. Fail-closed no-replace semantics when --out already exists (real & --dry-run)
	local exist_b="$sb/exist-b" exist_empty="$sb/exist-empty"
	run_proj "$sb" bot-team render --pattern b --repo example-org/sample --out "$exist_b" --json >/dev/null
	printf 'keep-me\n' > "$exist_b/sentinel.txt"

	# (a) Rendering Pattern c into existing Pattern b fails closed and leaves Pattern b intact
	if run_proj "$sb" bot-team render --pattern c --repo example-org/sample --out "$exist_b" >/dev/null 2>&1; then
		fail "must fail closed rendering Pattern c into existing Pattern b output"
	fi
	[ -f "$exist_b/bots.tsv" ] || fail "failed Pattern c render must preserve existing bots.tsv"
	[ ! -e "$exist_b/docs" ] || fail "failed Pattern c render must not write docs/ into existing dir"
	[ -z "$(find "$sb" -maxdepth 1 -name '.bot-team-stage.*' 2>/dev/null)" ] || fail "failed render must not leave staging dirs"

	# (b) Rendering into existing empty dir fails closed leaving it empty
	mkdir -p "$exist_empty"
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$exist_empty" >/dev/null 2>&1; then
		fail "must fail closed rendering into existing empty dir"
	fi
	[ -z "$(ls -A "$exist_empty")" ] || fail "failed render must leave existing empty dir empty"

	# (c) Rerendering same track into existing bundle fails closed preserving sentinel
	if run_proj "$sb" bot-team render --pattern b --repo example-org/sample --out "$exist_b" >/dev/null 2>&1; then
		fail "must fail closed rerendering same pattern into existing dir"
	fi
	assert_eq "$(cat "$exist_b/sentinel.txt")" "keep-me" "existing dir contents preserved on rerender rejection"

	# (d) --dry-run also rejects existing targets without writing
	for existing_target in "$exist_b" "$exist_empty" "$sb/regular-file" "$sb/sym-out-dir" "$sb/sym-dangling"; do
		if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$existing_target" --dry-run --json >/dev/null 2>&1; then
			fail "--dry-run must also reject existing target: $existing_target"
		fi
	done

	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/ctrl"$'\n'"out" >/dev/null 2>&1; then
		fail "must reject newline control char in --out"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/ctrl-fence" --fence-a $'src/\nrm -rf /' >/dev/null 2>&1; then
		fail "must reject control char in --fence-a"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/abs-fence" --fence-a "/etc/passwd" >/dev/null 2>&1; then
		fail "must reject absolute path in --fence-a"
	fi
	if run_proj "$sb" bot-team render --pattern a --repo example-org/sample --out "$sb/bad-agent" --builder-agent "../evil" >/dev/null 2>&1; then
		fail "must reject unsafe --builder-agent"
	fi

	local bad_repo
	for bad_repo in "onlyone" "a/b/c" "example-org/repo.git" "example-org/repo?x=1" "user@example-org/repo" "../bad/repo"; do
		if run_proj "$sb" bot-team render --pattern a --repo "$bad_repo" --out "$sb/bad-repo-out" >/dev/null 2>&1; then
			fail "must reject invalid --repo: $bad_repo"
		fi
	done

	# 4. Local <category>/<name> clone resolution under $PROJ_ROOT (strict github.com-only)
	local bare_app
	bare_app=$(make_bare_repo "$sb" "demo-app" "README.md" "demo")
	mkdir -p "$sb/projects/work"
	git clone "$bare_app" "$sb/projects/work/demo-app" >/dev/null 2>&1
	git -C "$sb/projects/work/demo-app" remote set-url origin "https://GITHUB.COM/example-org/demo-app.git"

	out=$(run_proj "$sb" bot-team render --pattern b --repo work/demo-app --out "$sb/clone-https" --dry-run --json)
	printf '%s' "$out" | jq -e '.repo == "example-org/demo-app" and .gh_repo == "github.com/example-org/demo-app" and .repo_source == "project_clone"' >/dev/null || fail "HTTPS project_clone origin resolution failed: $out"

	git -C "$sb/projects/work/demo-app" remote set-url origin "git@github.com:example-org/demo-ssh.git"
	out=$(run_proj "$sb" bot-team render --pattern b --repo work/demo-app --out "$sb/clone-ssh" --dry-run --json)
	printf '%s' "$out" | jq -e '.repo == "example-org/demo-ssh" and .gh_repo == "github.com/example-org/demo-ssh" and .repo_source == "project_clone"' >/dev/null || fail "SSH project_clone origin resolution failed: $out"

	git -C "$sb/projects/work/demo-app" remote set-url origin "ssh://git@github.com/example-org/demo-ssh-url.git"
	out=$(run_proj "$sb" bot-team render --pattern b --repo work/demo-app --out "$sb/clone-ssh-real" --json)
	printf '%s' "$out" | jq -e '.repo == "example-org/demo-ssh-url" and .gh_repo == "github.com/example-org/demo-ssh-url" and .repo_source == "project_clone"' >/dev/null || fail "ssh://git@github.com resolution failed: $out"
	assert_contains "$(cat "$sb/clone-ssh-real/labels.sh")" "--repo github.com/example-org/demo-ssh-url" "clone labels.sh passes host-qualified github.com repo"
	assert_contains "$(cat "$sb/clone-ssh-real/automations.sh")" "--hostname github.com" "clone automations.sh pins gh api to github.com"
	assert_contains "$(cat "$sb/clone-ssh-real/automations.sh")" "repos/example-org/demo-ssh-url" "clone automations.sh targets repos/<owner>/<repo>"
	assert_contains "$(cat "$sb/clone-ssh-real/automations.sh")" "github.com/example-org/demo-ssh-url" "clone automations.sh includes host-qualified github.com repo"

	# Non-github.com hosts, explicit ports, non-HTTPS/SSH schemes, and non-git SSH users must fail closed
	local bad_origin
	for bad_origin in \
		"https://git.example.org/example-org/sample.git" \
		"git@git.example.org:example-org/sample.git" \
		"https://github.com:443/example-org/sample.git" \
		"http://github.com/example-org/sample.git" \
		"ssh://other@github.com/example-org/sample.git" \
		"https://github.com/example-org/sample/extra.git"; do
		git -C "$sb/projects/work/demo-app" remote set-url origin "$bad_origin"
		if run_proj "$sb" bot-team render --pattern b --repo work/demo-app --out "$sb/clone-bad-host" --json >/dev/null 2>&1; then
			fail "must fail closed on unsupported origin: $bad_origin"
		fi
		[ ! -e "$sb/clone-bad-host" ] || fail "unsupported origin must write zero files: $bad_origin"
	done

	# Unsafe credentialed HTTPS origin must fail closed
	local cred_origin
	cred_origin=$(printf 'https://%s:%s@%s/%s/%s.git' 'alice' 'secretpw99' 'github.com' 'example-org' 'demo-app')
	git -C "$sb/projects/work/demo-app" remote set-url origin "$cred_origin"
	if run_proj "$sb" bot-team render --pattern b --repo work/demo-app --out "$sb/clone-bad-cred" --dry-run --json >/dev/null 2>&1; then
		fail "must reject local clone origin containing embedded HTTPS credentials"
	fi

	# Missing origin remote in local clone must fail closed
	git -C "$sb/projects/work/demo-app" remote remove origin
	if run_proj "$sb" bot-team render --pattern b --repo work/demo-app --out "$sb/clone-no-origin" --dry-run --json >/dev/null 2>&1; then
		fail "must fail closed when local clone lacks origin remote"
	fi

	# Symlinked local clone directory must fail closed
	ln -s "$outside" "$sb/projects/work/sym-clone"
	if run_proj "$sb" bot-team render --pattern b --repo work/sym-clone --out "$sb/clone-sym" --dry-run --json >/dev/null 2>&1; then
		fail "must reject symlinked local project clone"
	fi

	# 5. Downstream proj bot-sync compatibility (Pattern b accepted, Pattern c refused fail-closed)
	local out_b="$sb/sync-b" out_c="$sb/sync-c" c_no_marker="$sb/sync-c-nomarker"
	run_proj "$sb" bot-team render --pattern b --repo example-org/sample --out "$out_b" --json >/dev/null
	out=$(run_proj "$sb" bot-sync apply "$out_b" --adopt --dry-run --json)
	printf '%s' "$out" | jq -e '
		.dry_run == true and
		.noop == false and
		.synced == ["auditor","builder-a","builder-b"] and
		.refused == [] and
		.errors == []
	' >/dev/null || fail "bot-sync dry-run on rendered Pattern b failed: $out"
	[ ! -e "$sb/orca-bots" ] || fail "bot-sync --dry-run must not create ORCA_BOTS_DIR"

	out=$(run_proj "$sb" bot-sync apply "$out_b" --adopt --json)
	printf '%s' "$out" | jq -e '.dry_run == false and .applied_changes == 3 and .synced == ["auditor","builder-a","builder-b"] and .errors == []' >/dev/null || fail "bot-sync apply on rendered Pattern b failed: $out"
	[ -f "$sb/orca-bots/builder-a/SOUL.md" ] || fail "builder-a SOUL.md not synced"
	[ -f "$sb/orca-bots/builder-b/.env-bot-managed" ] || fail "builder-b .env-bot-managed not stamped"
	[ -f "$sb/orca-bots/auditor/SOUL.md" ] || fail "auditor SOUL.md not synced"

	# Pattern c: root has no bots/ dir and docs/factory/bots/* triggers fail-closed refusal
	run_proj "$sb" bot-team render --pattern c --repo example-org/sample --out "$out_c" --json >/dev/null
	if run_proj "$sb" bot-sync apply "$out_c" --adopt --dry-run --json >/dev/null 2>&1; then
		fail "bot-sync apply on Pattern c bundle root must fail closed"
	fi

	out=$(run_proj "$sb" bot-sync apply "$out_c/docs/factory" \
		--bots orchestrator,strategist,ui-creator,systems-builder,auditor --adopt --dry-run --json)
	printf '%s' "$out" | jq -e '
		.synced == [] and
		(.refused | length == 5) and
		all(.bots[]; .action == "refused" and .reason == "repo-managed-marker")
	' >/dev/null || fail "Pattern c docs/factory/bots must fail closed with repo-managed-marker: $out"

	cp -R "$out_c/docs/factory" "$c_no_marker"
	rm -f "$c_no_marker"/bots/*/.repo-managed
	out=$(run_proj "$sb" bot-sync apply "$c_no_marker" \
		--bots orchestrator,strategist,ui-creator,systems-builder,auditor --adopt --dry-run --json)
	printf '%s' "$out" | jq -e '
		.synced == [] and
		(.refused | length == 5) and
		all(.bots[]; .action == "refused" and .reason == "repo-managed-soul")
	' >/dev/null || fail "Pattern c SOUL.md provenance must still refuse without .repo-managed marker: $out"
}

# ----------------------------------------------------------------------------
test_bot_team_precheck_single_flight_and_quota_allowlist() {
	local sb out_b out_d stub_orca mock_bin cap_dir state_file mut_log call_log pre_b pre_d
	sb=$(make_sandbox)
	out_b="$sb/team-b"
	out_d="$sb/team-d"
	cap_dir="$sb/captured"
	mock_bin="$sb/mock-bin"
	mkdir -p "$cap_dir" "$mock_bin"

	run_proj "$sb" bot-team render --pattern b --repo example-org/sample-app --out "$out_b" --json >/dev/null
	run_proj "$sb" bot-team render --pattern d --repo example-org/sample-app --out "$out_d" --json >/dev/null

	# 1. Capture exact --precheck commands via stub ORCA_CLI_COMMAND
	stub_orca="$sb/stub-orca"
	cat > "$stub_orca" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
bot=""
precheck=""
while [ $# -gt 0 ]; do
  case "$1" in
    --bot) bot="$2"; shift 2 ;;
    --precheck) precheck="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$bot" ] && [ -n "$precheck" ] || exit 1
printf '%s\n' "$precheck" > "$CAPTURE_DIR/precheck-${bot}.sh"
EOF
	chmod +x "$stub_orca"

	CAPTURE_DIR="$cap_dir" ORCA_CLI_COMMAND="$stub_orca" bash "$out_b/automations.sh"
	CAPTURE_DIR="$cap_dir" ORCA_CLI_COMMAND="$stub_orca" bash "$out_d/automations.sh"

	pre_b="$cap_dir/precheck-builder-a.sh"
	pre_d="$cap_dir/precheck-drift-sentinel.sh"
	[ -f "$pre_b" ] && [ -f "$pre_d" ] || fail "failed to capture precheck scripts"
	/bin/sh -n "$pre_b"
	/bin/sh -n "$pre_d"
	bash -n "$pre_b"
	bash -n "$pre_d"
	assert_contains "$(cat "$pre_b")" "--hostname github.com" "builder-a precheck pins gh api to --hostname github.com"
	assert_contains "$(cat "$pre_b")" "repos/example-org/sample-app" "builder-a precheck targets repos/example-org/sample-app"
	assert_contains "$(cat "$pre_b")" 'query($owner:String!,$repo:String!,$route:String!,$endCursor:String){repository(owner:$owner,name:$repo){issues(first:100,after:$endCursor,states:[OPEN],labels:[$route]){pageInfo{hasNextPage endCursor}nodes{number labels(first:100){nodes{name}}blockedBy(first:100){nodes{state}}comments(last:100){pageInfo{hasPreviousPage}nodes{databaseId body}}}}}}' "builder-a precheck contains complete balanced GraphQL query"

	# 2. Build hermetic mock quota and stateful file-backed mock gh supporting GraphQL + REST CAS + paginated comments
	cat > "$mock_bin/quota" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
rc="${MOCK_QUOTA_RC:-0}"
printf '%s\n' "${MOCK_QUOTA_JSON:-}"
exit "$rc"
EOF
	chmod +x "$mock_bin/quota"

	cat > "$mock_bin/gh" <<'EOF'
#!/usr/bin/env python3
import fcntl, json, os, re, sys, time, urllib.parse

state_path = os.environ["MOCK_GH_STATE"]
log_path = os.environ["MOCK_GH_LOG"]
call_log_path = os.environ.get("MOCK_GH_CALL_LOG", "")
expected_owner = os.environ.get("MOCK_GH_EXPECTED_OWNER", "example-org")
expected_repo = os.environ.get("MOCK_GH_EXPECTED_REPO", "sample-app")
expected_slug = f"{expected_owner}/{expected_repo}"
idempotent_delete = os.environ.get("MOCK_GH_IDEMPOTENT_DELETE", "0") == "1"
paginate_comments = os.environ.get("MOCK_GH_PAGINATE_COMMENTS", "0") == "1"
barrier_dir = os.environ.get("MOCK_GH_BARRIER_DIR", "")
barrier_count = int(os.environ.get("MOCK_GH_BARRIER_COUNT", "0"))
elec_barrier_dir = os.environ.get("MOCK_GH_ELECTION_BARRIER_DIR", "")
elec_barrier_count = int(os.environ.get("MOCK_GH_ELECTION_BARRIER_COUNT", "0"))
inject_num = os.environ.get("MOCK_GH_CONCURRENT_INJECT", "")
inject_once_flag = os.environ.get("MOCK_GH_CONCURRENT_FLAG", "")

def log_call(entry):
    if call_log_path:
        with open(call_log_path, "a", encoding="utf-8") as cfh:
            cfh.write(entry + "\n")

def log_mut(entry):
    with open(log_path, "a", encoding="utf-8") as mfh:
        mfh.write(entry + "\n")

def wait_barrier(bdir, target_n):
    if not bdir or target_n <= 1:
        return
    os.makedirs(bdir, exist_ok=True)
    token_path = os.path.join(bdir, f"arrived.{os.getpid()}.{time.monotonic_ns()}")
    with open(token_path, "w", encoding="utf-8") as bfh:
        bfh.write("1\n")
    deadline = time.monotonic() + 5.0
    while len([n for n in os.listdir(bdir) if n.startswith("arrived.")]) < target_n:
        if time.monotonic() >= deadline:
            raise RuntimeError(f"barrier timeout waiting for {target_n} in {bdir}")
        time.sleep(0.01)

args = sys.argv[1:]
if len(args) < 2 or args[0] != "api":
    sys.stderr.write(f"unexpected gh command: {args}\n")
    sys.exit(2)

hostname = None
method = "GET"
paginate = False
fields = []
jq_expr = None
pos = []
i = 1
while i < len(args):
    a = args[i]
    if a == "--hostname":
        if i + 1 >= len(args):
            sys.stderr.write("missing value for --hostname\n")
            sys.exit(2)
        hostname = args[i + 1]
        i += 2
    elif a in ("-X", "--method"):
        if i + 1 >= len(args):
            sys.stderr.write(f"missing value for {a}\n")
            sys.exit(2)
        method = args[i + 1].upper()
        i += 2
    elif a == "--paginate":
        paginate = True
        i += 1
    elif a in ("-f", "-F", "--field", "--raw-field"):
        if i + 1 >= len(args):
            sys.stderr.write(f"missing value for {a}\n")
            sys.exit(2)
        fields.append(args[i + 1])
        i += 2
    elif (a.startswith("-f") or a.startswith("-F")) and len(a) > 2:
        raw_field = a[2:]
        if raw_field.startswith("="):
            raw_field = raw_field[1:]
        fields.append(raw_field)
        i += 1
    elif a.startswith("--field=") or a.startswith("--raw-field="):
        fields.append(a.split("=", 1)[1])
        i += 1
    elif a == "--jq":
        if i + 1 >= len(args):
            sys.stderr.write("missing value for --jq\n")
            sys.exit(2)
        jq_expr = args[i + 1]
        i += 2
    elif a.startswith("-"):
        sys.stderr.write(f"unexpected gh api flag: {a}\n")
        sys.exit(2)
    else:
        pos.append(a)
        i += 1

def validate_graphql_balance(query_text):
    # Lexical delimiter-balance validator (balanced {}, (), [] skipping # comments and "..." / """...""" strings); not a full GraphQL grammar/schema parser.
    if not isinstance(query_text, str):
        return "GraphQL syntax error: missing query string"
    n = len(query_text)
    i = 0
    line = 1
    col = 1
    stack = []
    has_token = False
    pairs = {"{": "}", "(": ")", "[": "]"}
    closers = {"}": "{", ")": "(", "]": "["}

    def advance(ch):
        nonlocal line, col
        if ch == "\n":
            line += 1
            col = 1
        else:
            col += 1

    while i < n:
        ch = query_text[i]
        if ch in (" ", "\t", ","):
            advance(ch)
            i += 1
            continue
        if ch == "\r":
            if i + 1 < n and query_text[i + 1] == "\n":
                i += 2
            else:
                i += 1
            line += 1
            col = 1
            continue
        if ch == "\n":
            advance(ch)
            i += 1
            continue
        if ch == "#":
            while i < n and query_text[i] not in ("\r", "\n"):
                advance(query_text[i])
                i += 1
            continue
        if query_text.startswith('"""', i):
            has_token = True
            start_line, start_col = line, col
            i += 3
            col += 3
            closed = False
            while i < n:
                if query_text[i] == "\\" and query_text.startswith('\\"""', i):
                    i += 4
                    col += 4
                    continue
                if query_text.startswith('"""', i):
                    i += 3
                    col += 3
                    closed = True
                    break
                if query_text[i] == "\r":
                    if i + 1 < n and query_text[i + 1] == "\n":
                        i += 2
                    else:
                        i += 1
                    line += 1
                    col = 1
                    continue
                advance(query_text[i])
                i += 1
            if not closed:
                return f"GraphQL syntax error: unterminated block string starting at [{start_line}, {start_col}]"
            continue
        if ch == '"':
            has_token = True
            start_line, start_col = line, col
            advance(ch)
            i += 1
            closed = False
            while i < n:
                sch = query_text[i]
                if sch == "\\":
                    if i + 1 >= n:
                        return f"GraphQL syntax error: unterminated escape in string at [{line}, {col}]"
                    if query_text[i + 1] in ("\r", "\n"):
                        return f"GraphQL syntax error: invalid escaped newline in string at [{line}, {col}]"
                    advance(sch)
                    advance(query_text[i + 1])
                    i += 2
                    continue
                if sch in ("\r", "\n"):
                    return f"GraphQL syntax error: unterminated string literal at [{start_line}, {start_col}]"
                if sch == '"':
                    advance(sch)
                    i += 1
                    closed = True
                    break
                advance(sch)
                i += 1
            if not closed:
                return f"GraphQL syntax error: unterminated string literal at [{start_line}, {start_col}]"
            continue
        has_token = True
        if ch in pairs:
            stack.append((ch, line, col))
        elif ch in closers:
            if not stack:
                return f"GraphQL syntax error: unexpected '{ch}' at [{line}, {col}]"
            top_ch, top_line, top_col = stack.pop()
            if pairs[top_ch] != ch:
                return f"GraphQL syntax error: expected '{pairs[top_ch]}' for '{top_ch}' from [{top_line}, {top_col}], got '{ch}' at [{line}, {col}]"
        advance(ch)
        i += 1

    if not has_token:
        return "GraphQL syntax error: empty query"
    if stack:
        unclosed = ", ".join(f"'{op}' at [{ol}, {oc}]" for op, ol, oc in reversed(stack))
        return f"GraphQL syntax error: unclosed delimiter(s) {unclosed} at [{line}, {col}]"
    return None

if hostname != "github.com":
    sys.stderr.write(f"missing or invalid --hostname: expected github.com, got {hostname!r}\n")
    sys.exit(1)

if not pos:
    sys.stderr.write("missing gh api endpoint\n")
    sys.exit(2)

endpoint = pos[0]
kv = {}
kv_multi = {}
for f_entry in fields:
    if "=" not in f_entry:
        continue
    k, v = f_entry.split("=", 1)
    kv[k] = v
    kv_multi.setdefault(k, []).append(v)

lock_path = state_path + ".lock"

def save_state(st):
    tmp = state_path + f".tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as tfh:
        json.dump(st, tfh)
    os.replace(tmp, state_path)

if endpoint == "graphql":
    log_call("graphql")
    if kv.get("owner") != expected_owner or kv.get("repo") != expected_repo:
        sys.stderr.write(f"graphql repo mismatch: {kv.get('owner')}/{kv.get('repo')}\n")
        sys.exit(1)
    query_vals = kv_multi.get("query", [])
    if len(query_vals) == 0:
        sys.stderr.write("gh: GraphQL syntax error: missing query\n")
        sys.exit(1)
    if len(query_vals) > 1:
        sys.stderr.write(f"gh: duplicate GraphQL query field ({len(query_vals)} supplied)\n")
        sys.exit(1)
    query_text = query_vals[0]
    query_err = validate_graphql_balance(query_text)
    if query_err:
        sys.stderr.write(f"gh: {query_err}\n")
        sys.exit(1)
    route_lbl = kv.get("route", "")
    if not route_lbl or "blockedBy" not in query_text or "databaseId" not in query_text:
        sys.stderr.write(f"unexpected graphql query parameters: {kv}\n")
        sys.exit(1)
    with open(lock_path, "a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        with open(state_path, "r", encoding="utf-8") as sfh:
            st = json.load(sfh)
        nodes = []
        for it in st.get("issues", []):
            if it.get("state") == "open" and route_lbl in it.get("labels", []):
                nodes.append({
                    "number": it["number"],
                    "labels": {"nodes": [{"name": l} for l in it.get("labels", [])]},
                    "blockedBy": it.get("blockedBy", {"nodes": []}),
                    "comments": {
                        "pageInfo": {"hasPreviousPage": it.get("hasPreviousPage", False)},
                        "nodes": [
                            {"databaseId": c["id"], "body": c["body"]}
                            for c in it.get("comments", [])
                        ],
                    },
                })
    wait_barrier(barrier_dir, barrier_count)
    sys.stdout.write(json.dumps({
        "data": {
            "repository": {
                "issues": {
                    "pageInfo": {"hasNextPage": False, "endCursor": None},
                    "nodes": nodes,
                }
            }
        }
    }) + "\n")
    sys.exit(0)

m_del = re.match(r"^repos/([^/]+/[^/]+)/issues/(\d+)/labels/([^?]+)$", endpoint)
if method == "DELETE" and m_del:
    slug, num_s, enc_lbl = m_del.group(1), m_del.group(2), m_del.group(3)
    if slug != expected_slug:
        sys.exit(1)
    n = int(num_s)
    lbl = urllib.parse.unquote(enc_lbl)
    log_call(f"delete-label:{n}:{lbl}")
    with open(lock_path, "a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        with open(state_path, "r", encoding="utf-8") as sfh:
            st = json.load(sfh)
        target = next((it for it in st.get("issues", []) if it.get("number") == n), None)
        if target is None:
            sys.exit(1)
        lbls = list(target.get("labels", []))
        if lbl in lbls:
            target["labels"] = [x for x in lbls if x != lbl]
            save_state(st)
            log_mut(f"delete-label:{n}:{lbl}:200")
            sys.exit(0)
        if idempotent_delete and lbl == "agent:queued":
            log_mut(f"delete-label:{n}:{lbl}:200-idem")
            sys.exit(0)
        log_mut(f"delete-label:{n}:{lbl}:404")
        sys.exit(1)

m_add_lbl = re.match(r"^repos/([^/]+/[^/]+)/issues/(\d+)/labels$", endpoint)
if method == "POST" and m_add_lbl:
    slug, num_s = m_add_lbl.group(1), m_add_lbl.group(2)
    if slug != expected_slug:
        sys.exit(1)
    n = int(num_s)
    add_lbls = kv_multi.get("labels[]", [])
    log_call(f"add-label:{n}:{','.join(add_lbls)}")
    with open(lock_path, "a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        with open(state_path, "r", encoding="utf-8") as sfh:
            st = json.load(sfh)
        target = next((it for it in st.get("issues", []) if it.get("number") == n), None)
        if target is None:
            sys.exit(1)
        lbls = list(target.get("labels", []))
        for lbl in add_lbls:
            if lbl not in lbls:
                lbls.append(lbl)
        target["labels"] = lbls
        if inject_num and "agent:in-flight" in add_lbls and inject_once_flag and not os.path.exists(inject_once_flag):
            inj = int(inject_num)
            for it in st.get("issues", []):
                if it.get("number") == inj:
                    it["labels"] = [x for x in it.get("labels", []) if x != "agent:queued"]
                    if "agent:in-flight" not in it["labels"]:
                        it["labels"].append("agent:in-flight")
            with open(inject_once_flag, "w", encoding="utf-8") as ffh:
                ffh.write("1\n")
        save_state(st)
        for lbl in add_lbls:
            log_mut(f"add-label:{n}:{lbl}")
    sys.exit(0)

m_post_c = re.match(r"^repos/([^/]+/[^/]+)/issues/(\d+)/comments$", endpoint)
if method == "POST" and m_post_c:
    slug, num_s = m_post_c.group(1), m_post_c.group(2)
    if slug != expected_slug:
        sys.exit(1)
    n = int(num_s)
    body = kv.get("body", "")
    log_call(f"post-comment:{n}")
    with open(lock_path, "a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        with open(state_path, "r", encoding="utf-8") as sfh:
            st = json.load(sfh)
        target = next((it for it in st.get("issues", []) if it.get("number") == n), None)
        if target is None:
            sys.exit(1)
        existing_max = max((c.get("id", 0) for c in target.get("comments", [])), default=0)
        cid = max(int(st.get("next_comment_id", 1)), existing_max + 1)
        st["next_comment_id"] = cid + 1
        target.setdefault("comments", []).append({"id": cid, "body": body})
        save_state(st)
        log_mut(f"post-comment:{n}:{cid}")
    if jq_expr == ".id":
        sys.stdout.write(f"{cid}\n")
    else:
        sys.stdout.write(json.dumps({"id": cid, "body": body}) + "\n")
    sys.exit(0)

m_get_c = re.match(r"^repos/([^/]+/[^/]+)/issues/(\d+)/comments(?:\?.*)?$", endpoint)
if method == "GET" and m_get_c:
    slug, num_s = m_get_c.group(1), m_get_c.group(2)
    if slug != expected_slug or not paginate:
        sys.exit(1)
    n = int(num_s)
    log_call(f"get-comments:{n}")
    wait_barrier(elec_barrier_dir, elec_barrier_count)
    with open(lock_path, "a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        with open(state_path, "r", encoding="utf-8") as sfh:
            st = json.load(sfh)
        target = next((it for it in st.get("issues", []) if it.get("number") == n), None)
        if target is None:
            sys.exit(1)
        comments = list(target.get("comments", []))
    if paginate_comments and len(comments) >= 2:
        sys.stdout.write(json.dumps(comments[:1]) + "\n" + json.dumps(comments[1:]) + "\n")
    else:
        sys.stdout.write(json.dumps(comments) + "\n")
    sys.exit(0)

m_get_i = re.match(r"^repos/([^/]+/[^/]+)/issues\?(.+)$", endpoint)
if method == "GET" and m_get_i:
    slug, qs = m_get_i.group(1), m_get_i.group(2)
    if slug != expected_slug or not paginate:
        sys.exit(1)
    params = urllib.parse.parse_qs(qs)
    state_filter = params.get("state", [""])[0]
    req_labels = [x for x in params.get("labels", [""])[0].split(",") if x]
    log_call(f"get-issues:{state_filter}:{','.join(req_labels)}")
    with open(lock_path, "a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        with open(state_path, "r", encoding="utf-8") as sfh:
            st = json.load(sfh)
        matched = []
        for it in st.get("issues", []):
            if it.get("state") == state_filter and all(lbl in it.get("labels", []) for lbl in req_labels):
                matched.append({
                    "number": it["number"],
                    "labels": [{"name": l} for l in it.get("labels", [])],
                })
    sys.stdout.write(json.dumps(matched) + "\n")
    sys.exit(0)

sys.stderr.write(f"unhandled gh api call: method={method} endpoint={endpoint}\n")
sys.exit(2)
EOF
	chmod +x "$mock_bin/gh"

	state_file="$sb/gh-state.json"
	mut_log="$sb/gh-mut.log"
	call_log="$sb/gh-call.log"

	# 3. Strict quota allowlist fails closed with zero GitHub API calls or mutations
	printf '{"next_comment_id":1,"issues":[{"number":8,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"

	local rc=0 q_case q_json q_rc
	for q_case in \
		'0|{}' \
		'0|{"action":"unknown"}' \
		'0|{"action":"defer"}' \
		'0|{"action":null}' \
		'0|not-json' \
		'1|{"action":"proceed"}'; do
		q_rc="${q_case%%|*}"
		q_json="${q_case#*|}"
		rc=0
		env PATH="$mock_bin:$PATH" HOME="$sb/home" PROJ_STATE="$sb/state" \
			MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			MOCK_QUOTA_RC="$q_rc" MOCK_QUOTA_JSON="$q_json" \
			/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
		[ "$rc" -ne 0 ] || fail "builder-a precheck must fail closed on quota ($q_case)"
		rc=0
		env PATH="$mock_bin:$PATH" HOME="$sb/home" PROJ_STATE="$sb/state" \
			MOCK_QUOTA_RC="$q_rc" MOCK_QUOTA_JSON="$q_json" \
			/bin/sh "$pre_d" >/dev/null 2>&1 || rc=$?
		[ "$rc" -ne 0 ] || fail "drift-sentinel precheck must fail closed on quota ($q_case)"
	done
	assert_eq "$(wc -l < "$mut_log" | tr -d ' ')" "0" "quota failures must cause zero GitHub mutations"
	assert_eq "$(wc -l < "$call_log" | tr -d ' ')" "0" "quota failures must cause zero GitHub API calls"

	# Recognized quota allowlist actions succeed on weekly sentinel
	local allowed_act
	for allowed_act in proceed downgrade overflow_api; do
		env PATH="$mock_bin:$PATH" HOME="$sb/home" PROJ_STATE="$sb/state" \
			MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON="{\"action\":\"$allowed_act\"}" \
			/bin/sh "$pre_d"
	done

	# 4. Same-PROJ_STATE concurrent --precheck runs serialize under 0700 flock and claim #8 once
	cat > "$state_file" <<'EOF'
{
  "next_comment_id": 1,
  "issues": [
    {"number": 3, "state": "open", "labels": ["route:fence-a", "agent:queued", "agent:needs-owner"], "blockedBy": {"nodes": []}, "comments": []},
    {"number": 5, "state": "open", "labels": ["route:fence-a", "agent:queued"], "blockedBy": {"nodes": [{"state": "OPEN"}]}, "comments": []},
    {"number": 10, "state": "open", "labels": ["route:fence-a", "agent:queued"], "blockedBy": {"nodes": [{"state": "CLOSED"}]}, "comments": []},
    {"number": 8, "state": "open", "labels": ["route:fence-a", "agent:queued"], "blockedBy": {"nodes": []}, "comments": []}
  ]
}
EOF
	: > "$mut_log"

	local rc1=0 rc2=0 pid1 pid2
	env PATH="$mock_bin:$PATH" HOME="$sb/home" PROJ_STATE="$sb/state" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 &
	pid1=$!
	env PATH="$mock_bin:$PATH" HOME="$sb/home" PROJ_STATE="$sb/state" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 &
	pid2=$!
	wait "$pid1" || rc1=$?
	wait "$pid2" || rc2=$?

	if ! { [ "$rc1" -eq 0 ] && [ "$rc2" -ne 0 ]; } && ! { [ "$rc2" -eq 0 ] && [ "$rc1" -ne 0 ]; }; then
		fail "expected exactly 1 concurrent precheck winner and 1 non-zero skip, got rc1=$rc1 rc2=$rc2"
	fi

	[ -d "$sb/state/bot-team-locks" ] && [ ! -L "$sb/state/bot-team-locks" ] || fail "missing 0700 bot-team-locks dir under PROJ_STATE"
	"$REAL_PYTHON3" -c 'import os, stat, sys; assert stat.S_IMODE(os.lstat(sys.argv[1]).st_mode) == 0o700' "$sb/state/bot-team-locks" || fail "bot-team-locks must be mode 0700"

	"$REAL_PYTHON3" -c '
import json, sys
st = json.load(open(sys.argv[1]))
issues = {it["number"]: it for it in st["issues"]}
assert "agent:in-flight" in issues[8]["labels"] and "agent:queued" not in issues[8]["labels"]
assert len(issues[8]["comments"]) == 1 and "<!-- bot-team-claim route=route:fence-a issue=8 nonce=" in issues[8]["comments"][0]["body"]
for other in (3, 5, 10):
    assert "agent:in-flight" not in issues[other]["labels"] and "agent:queued" in issues[other]["labels"]
' "$state_file" || fail "unexpected issue state after same-PROJ_STATE contention: $(cat "$state_file")"

	# 5. Independent PROJ_STATE same-issue contention (atomic REST DELETE -> 404 aborts loser)
	cat > "$state_file" <<'EOF'
{
  "next_comment_id": 10,
  "issues": [
    {"number": 8, "state": "open", "labels": ["route:fence-a", "agent:queued"], "blockedBy": {"nodes": []}, "comments": []}
  ]
}
EOF
	: > "$mut_log"
	mkdir -p "$sb/barrier-ind-cas"
	rc1=0; rc2=0
	env PATH="$mock_bin:$PATH" HOME="$sb/home-ind-a" PROJ_STATE="$sb/state-ind-a" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_GH_BARRIER_DIR="$sb/barrier-ind-cas" MOCK_GH_BARRIER_COUNT=2 \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 &
	pid1=$!
	env PATH="$mock_bin:$PATH" HOME="$sb/home-ind-b" PROJ_STATE="$sb/state-ind-b" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_GH_BARRIER_DIR="$sb/barrier-ind-cas" MOCK_GH_BARRIER_COUNT=2 \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 &
	pid2=$!
	wait "$pid1" || rc1=$?
	wait "$pid2" || rc2=$?

	if ! { [ "$rc1" -eq 0 ] && [ "$rc2" -ne 0 ]; } && ! { [ "$rc2" -eq 0 ] && [ "$rc1" -ne 0 ]; }; then
		fail "independent PROJ_STATE REST CAS contention must yield exactly 1 winner, got rc1=$rc1 rc2=$rc2"
	fi
	assert_contains "$(cat "$mut_log")" "delete-label:8:agent:queued:200" "REST CAS winner must delete agent:queued"
	assert_contains "$(cat "$mut_log")" "delete-label:8:agent:queued:404" "REST CAS loser must hit 404 on agent:queued delete"
	"$REAL_PYTHON3" -c '
import json, sys
st = json.load(open(sys.argv[1]))
it = st["issues"][0]
assert it["number"] == 8
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
assert len(it["comments"]) == 1 and "<!-- bot-team-claim route=route:fence-a issue=8 nonce=" in it["comments"][0]["body"]
' "$state_file" || fail "unexpected issue state after independent PROJ_STATE REST CAS contention: $(cat "$state_file")"

	# 6. Independent PROJ_STATE same-issue contention (idempotent DELETE returns 200 to both -> claim-comment election decides)
	cat > "$state_file" <<'EOF'
{
  "next_comment_id": 20,
  "issues": [
    {"number": 8, "state": "open", "labels": ["route:fence-a", "agent:queued"], "blockedBy": {"nodes": []}, "comments": []}
  ]
}
EOF
	: > "$mut_log"
	mkdir -p "$sb/barrier-ind-idem" "$sb/barrier-elec-idem"
	rc1=0; rc2=0
	env PATH="$mock_bin:$PATH" HOME="$sb/home-idem-a" PROJ_STATE="$sb/state-idem-a" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_GH_IDEMPOTENT_DELETE=1 \
		MOCK_GH_BARRIER_DIR="$sb/barrier-ind-idem" MOCK_GH_BARRIER_COUNT=2 \
		MOCK_GH_ELECTION_BARRIER_DIR="$sb/barrier-elec-idem" MOCK_GH_ELECTION_BARRIER_COUNT=2 \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 &
	pid1=$!
	env PATH="$mock_bin:$PATH" HOME="$sb/home-idem-b" PROJ_STATE="$sb/state-idem-b" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_GH_IDEMPOTENT_DELETE=1 \
		MOCK_GH_BARRIER_DIR="$sb/barrier-ind-idem" MOCK_GH_BARRIER_COUNT=2 \
		MOCK_GH_ELECTION_BARRIER_DIR="$sb/barrier-elec-idem" MOCK_GH_ELECTION_BARRIER_COUNT=2 \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 &
	pid2=$!
	wait "$pid1" || rc1=$?
	wait "$pid2" || rc2=$?

	if ! { [ "$rc1" -eq 0 ] && [ "$rc2" -ne 0 ]; } && ! { [ "$rc2" -eq 0 ] && [ "$rc1" -ne 0 ]; }; then
		fail "idempotent DELETE contention must still yield exactly 1 election winner, got rc1=$rc1 rc2=$rc2"
	fi
	if grep -q "delete-label:8:agent:in-flight" "$mut_log"; then
		fail "election loser must NOT strip winner's agent:in-flight label: $(cat "$mut_log")"
	fi
	"$REAL_PYTHON3" -c '
import json, sys
st = json.load(open(sys.argv[1]))
it = st["issues"][0]
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
cids = [c["id"] for c in it["comments"]]
assert len(cids) == 2 and cids[0] < cids[1]
' "$state_file" || fail "unexpected issue state after idempotent DELETE election: $(cat "$state_file")"

	# 7. Re-queued issue wave test (historical claim comment id=50 must NOT block fresh claim id=51 > 50, paginated REST comments)
	cat > "$state_file" <<'EOF'
{
  "next_comment_id": 51,
  "issues": [
    {
      "number": 8,
      "state": "open",
      "labels": ["route:fence-a", "agent:queued"],
      "blockedBy": {"nodes": []},
      "comments": [
        {"id": 50, "body": "<!-- bot-team-claim route=route:fence-a issue=8 nonce=prevwave0001 -->"}
      ]
    }
  ]
}
EOF
	: > "$mut_log"
	rc=0
	env PATH="$mock_bin:$PATH" HOME="$sb/home-wave" PROJ_STATE="$sb/state-wave" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_GH_PAGINATE_COMMENTS=1 \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"overflow_api"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
	[ "$rc" -eq 0 ] || fail "re-queued wave with historical comment id=50 must succeed, got rc=$rc mut=$(cat "$mut_log")"
	"$REAL_PYTHON3" -c '
import json, sys
st = json.load(open(sys.argv[1]))
it = st["issues"][0]
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
cids = [c["id"] for c in it["comments"]]
assert cids == [50, 51], f"expected [50, 51], got {cids}"
' "$state_file" || fail "re-queued wave state mismatch: $(cat "$state_file")"

	# 8. Cross-issue contention during claim triggers live revalidation rollback of #12
	cat > "$state_file" <<'EOF'
{
  "next_comment_id": 100,
  "issues": [
    {"number": 12, "state": "open", "labels": ["route:fence-a", "agent:queued"], "blockedBy": {"nodes": []}, "comments": []},
    {"number": 14, "state": "open", "labels": ["route:fence-a", "agent:queued"], "blockedBy": {"nodes": []}, "comments": []}
  ]
}
EOF
	: > "$mut_log"
	rm -f "$sb/concurrent-injected.flag"
	rc=0
	env PATH="$mock_bin:$PATH" HOME="$sb/home" PROJ_STATE="$sb/state" \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" \
		MOCK_GH_CONCURRENT_INJECT=14 MOCK_GH_CONCURRENT_FLAG="$sb/concurrent-injected.flag" \
		MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"downgrade"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "cross-issue contention revalidation must fail closed"
	assert_contains "$(cat "$mut_log")" "add-label:12:agent:in-flight" "must log initial claim attempt on #12"
	assert_contains "$(cat "$mut_log")" "delete-label:12:agent:in-flight:200" "must delete agent:in-flight during rollback"
	assert_contains "$(cat "$mut_log")" "add-label:12:agent:queued" "must restore agent:queued during rollback"
	"$REAL_PYTHON3" -c '
import json, sys
issues = {it["number"]: it["labels"] for it in json.load(open(sys.argv[1]))["issues"]}
assert "agent:queued" in issues[12] and "agent:in-flight" not in issues[12]
' "$state_file" || fail "issue #12 was not rolled back cleanly: $(cat "$state_file")"

	# 9. Mock gh GraphQL delimiter-balance validation (negative regression + string/comment positive)
	local gql_err gql_truncated gql_extra_brace gql_bad_paren gql_bad_bracket gql_unterm_str gql_unterm_block gql_comment_valid gql_str_valid gql_block_valid qflag good_query
	gql_truncated='query($owner:String!,$repo:String!,$route:String!,$endCursor:String){repository(owner:$owner,name:$repo){issues(first:100,after:$endCursor,states:[OPEN],labels:[$route]){pageInfo{hasNextPage endCursor}nodes{number labels(first:100){nodes{name}}blockedBy(first:100){nodes{state}}comments(last:100){pageInfo{hasPreviousPage}nodes{databaseId body}}}}'
	gql_extra_brace='query($owner:String!,$repo:String!,$route:String!,$endCursor:String){repository(owner:$owner,name:$repo){issues(first:100,after:$endCursor,states:[OPEN],labels:[$route]){pageInfo{hasNextPage endCursor}nodes{number labels(first:100){nodes{name}}blockedBy(first:100){nodes{state}}comments(last:100){pageInfo{hasPreviousPage}nodes{databaseId body}}}}}}}'
	gql_bad_paren='query($owner:String!,$repo:String!,$route:String!{repository(owner:$owner,name:$repo){issues(first:100,labels:[$route]){nodes{blockedBy(first:100){nodes{state}}comments(last:100){nodes{databaseId}}}}}}'
	gql_bad_bracket='query($owner:String!,$repo:String!,$route:String!){repository(owner:$owner,name:$repo){issues(first:100,states:[OPEN,labels:[$route]){nodes{blockedBy(first:100){nodes{state}}comments(last:100){nodes{databaseId}}}}}}'
	gql_unterm_str='query($owner:String!,$repo:String!,$route:String!){repository(owner:$owner,name:$repo){issues(first:100,labels:[$route]){nodes{blockedBy(first:100){nodes{state}}comments(last:100){nodes{databaseId "unclosed}}}}}}'
	gql_unterm_block='query($owner:String!,$repo:String!,$route:String!){repository(owner:$owner,name:$repo){issues(first:100,labels:[$route]){nodes{blockedBy(first:100){nodes{state}}comments(last:100){nodes{databaseId """unclosed}}}}}}'
	gql_comment_valid='query($owner:String!,$repo:String!,$route:String!){# unclosed { ( [ "
repository(owner:$owner,name:$repo){issues(first:100,labels:[$route]){nodes{blockedBy(first:100){nodes{state}}comments(last:100){nodes{databaseId body}}}}}# "quoted \" { [ ( \\"
}'
	gql_str_valid='query($owner:String!,$repo:String!,$route:String!){# unclosed { ( [ "
repository(owner:$owner,name:$repo){label(name:"quoted \" { [ ( \n \u007D \\"){name}issues(first:100,labels:[$route]){nodes{blockedBy(first:100){nodes{state}}comments(last:100){nodes{databaseId body}}}}}}'
	gql_block_valid='query($owner:String!,$repo:String!,$route:String!){# comment { [ (
repository(owner:$owner,name:$repo){label(name:"""block \""" { [ ("""){name}issues(first:100,labels:[$route]){nodes{blockedBy(first:100){nodes{state}}comments(last:100){nodes{databaseId body}}}}}}'

	printf '{"next_comment_id":1,"issues":[]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"

	# Verify exact Issue #73 missing outer }} regression across -f query=..., -fquery=..., -f=query=..., -F query=..., -Fquery=..., -F=query=...
	for qflag in "split-f" "attached-f" "eq-f" "split-F" "attached-F" "eq-F"; do
		rc=0
		gql_err=""
		case "$qflag" in
			split-f)
				gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
					"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a -f "query=$gql_truncated" 2>&1 >/dev/null) || rc=$? ;;
			attached-f)
				gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
					"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a "-fquery=$gql_truncated" 2>&1 >/dev/null) || rc=$? ;;
			eq-f)
				gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
					"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a "-f=query=$gql_truncated" 2>&1 >/dev/null) || rc=$? ;;
			split-F)
				gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
					"$mock_bin/gh" api --hostname github.com graphql -F owner=example-org -F repo=sample-app -F route=route:fence-a -F "query=$gql_truncated" 2>&1 >/dev/null) || rc=$? ;;
			attached-F)
				gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
					"$mock_bin/gh" api --hostname github.com graphql -F owner=example-org -F repo=sample-app -F route=route:fence-a "-Fquery=$gql_truncated" 2>&1 >/dev/null) || rc=$? ;;
			eq-F)
				gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
					"$mock_bin/gh" api --hostname github.com graphql -F owner=example-org -F repo=sample-app -F route=route:fence-a "-F=query=$gql_truncated" 2>&1 >/dev/null) || rc=$? ;;
		esac
		[ "$rc" -ne 0 ] || fail "mock gh must reject truncated 4-brace GraphQL query ($qflag)"
		assert_contains "$gql_err" "GraphQL syntax error" "truncated GraphQL error must report syntax error ($qflag)"
		assert_contains "$gql_err" "unclosed" "truncated GraphQL error must mention unclosed delimiters ($qflag)"
	done

	# Reject duplicate query scalar fields (even when the second is valid)
	rc=0
	gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a -f "query=$gql_truncated" -f "query=$gql_str_valid" 2>&1 >/dev/null) || rc=$?
	[ "$rc" -ne 0 ] || fail "mock gh must reject duplicate GraphQL query fields (truncated + valid)"
	assert_contains "$gql_err" "duplicate GraphQL query field" "duplicate query rejection stderr mismatch (truncated + valid)"

	rc=0
	gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a -f "query=$gql_str_valid" -F "query=$gql_block_valid" 2>&1 >/dev/null) || rc=$?
	[ "$rc" -ne 0 ] || fail "mock gh must reject duplicate GraphQL query fields (two valid)"
	assert_contains "$gql_err" "duplicate GraphQL query field" "duplicate query rejection stderr mismatch (two valid)"

	local bad_case bad_name bad_query bad_expect
	for bad_case in \
		"extra-brace|unexpected '}'|$gql_extra_brace" \
		"bad-paren|GraphQL syntax error|$gql_bad_paren" \
		"bad-bracket|GraphQL syntax error|$gql_bad_bracket" \
		"empty-query|empty query|" \
		"comment-only|empty query|# only comment" \
		"unterminated-string|unterminated|$gql_unterm_str" \
		"unterminated-block|unterminated|$gql_unterm_block"; do
		bad_name="${bad_case%%|*}"
		bad_query="${bad_case#*|}"
		bad_expect="${bad_query%%|*}"
		bad_query="${bad_query#*|}"
		rc=0
		gql_err=$(MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a -f "query=$bad_query" 2>&1 >/dev/null) || rc=$?
		[ "$rc" -ne 0 ] || fail "mock gh must reject malformed GraphQL query ($bad_name)"
		assert_contains "$gql_err" "GraphQL syntax error" "malformed GraphQL ($bad_name) must emit GraphQL syntax error"
		assert_contains "$gql_err" "$bad_expect" "malformed GraphQL ($bad_name) stderr mismatch"
	done

	for good_query in "$gql_comment_valid" "$gql_str_valid" "$gql_block_valid"; do
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a -f "query=$good_query" >/dev/null || fail "valid GraphQL query with comments/strings should pass"
	done
	MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		"$mock_bin/gh" api --hostname github.com graphql -f owner=example-org -f repo=sample-app -f route=route:fence-a "-f=query=$gql_str_valid" >/dev/null || fail "-f=query=... spelling should pass"
	MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		"$mock_bin/gh" api --hostname github.com graphql -F owner=example-org -F repo=sample-app -F route=route:fence-a "-F=query=$gql_block_valid" >/dev/null || fail "-F=query=... spelling should pass"

	# 10. Hardened quota PATH resolution under minimal PATH & fail-closed behavior (strictly hermetic)
	local min_bin min_cmd util_path quota_trace empty_home min_home sys_bin trap_home nonexec_home no_sys_quota
	min_bin="$sb/min-bin"
	empty_home="$sb/empty-home"
	min_home="$sb/min-home"
	sys_bin="$sb/sys-bin"
	trap_home="$sb/trap-home"
	nonexec_home="$sb/nonexec-home"
	no_sys_quota="$sb/nonexistent-sys-quota"
	quota_trace="$sb/quota-path-trace.log"
	mkdir -p "$min_bin" "$empty_home" "$min_home/.local/bin" "$sys_bin" "$trap_home/.local/bin" "$nonexec_home/.local/bin"
	: > "$quota_trace"

	for min_cmd in env sh bash python3 mkdir chmod flock jq od tr printf; do
		util_path=$(command -v "$min_cmd") || fail "required command missing: $min_cmd"
		ln -s "$util_path" "$min_bin/$min_cmd"
	done
	ln -s "$mock_bin/gh" "$min_bin/gh"
	if PATH="$min_bin" command -v quota >/dev/null 2>&1; then
		fail "minimal PATH unexpectedly exposed quota"
	fi

	cat > "$min_home/.local/bin/quota" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'home-local:%s\n' "$*" >> "$MOCK_QUOTA_TRACE"
printf '%s\n' "${MOCK_QUOTA_JSON:-}"
exit "${MOCK_QUOTA_RC:-0}"
EOF
	chmod +x "$min_home/.local/bin/quota"

	cat > "$sys_bin/quota" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'sys-bin:%s\n' "$*" >> "$MOCK_QUOTA_TRACE"
printf '%s\n' "${MOCK_QUOTA_JSON:-}"
exit "${MOCK_QUOTA_RC:-0}"
EOF
	chmod +x "$sys_bin/quota"

	cat > "$trap_home/.local/bin/quota" <<'EOF'
#!/usr/bin/env bash
printf 'trap-home:%s\n' "$*" >> "$MOCK_QUOTA_TRACE"
exit 99
EOF
	chmod +x "$trap_home/.local/bin/quota"

	cat > "$nonexec_home/.local/bin/quota" <<'EOF'
#!/usr/bin/env bash
printf '{"action":"proceed"}\n'
EOF
	chmod 0644 "$nonexec_home/.local/bin/quota"

	# 10a. Minimal PATH falls back to $HOME/.local/bin/quota for both weekly and queue-poll prechecks
	printf '{"next_comment_id":200,"issues":[{"number":21,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"
	: > "$quota_trace"
	env PATH="$min_bin" HOME="$min_home" CODEX_HOME="$min_home/.codex" CLAUDE_CONFIG_DIR="$min_home/.claude" \
		PI_CODING_AGENT_DIR="$min_home/.pi/agent" GH_CONFIG_DIR="$min_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-min-home" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-min-home" QUOTA_SYS_BIN="$no_sys_quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_d" >/dev/null
	env PATH="$min_bin" HOME="$min_home" CODEX_HOME="$min_home/.codex" CLAUDE_CONFIG_DIR="$min_home/.claude" \
		PI_CODING_AGENT_DIR="$min_home/.pi/agent" GH_CONFIG_DIR="$min_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-min-home" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-min-home" QUOTA_SYS_BIN="$no_sys_quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null
	assert_contains "$(cat "$quota_trace")" "home-local:recommend --size S --role audit" "weekly precheck must resolve HOME/.local/bin/quota under minimal PATH"
	assert_contains "$(cat "$quota_trace")" "home-local:recommend --size M --role coding" "queue-poll precheck must resolve HOME/.local/bin/quota under minimal PATH"
	"$REAL_PYTHON3" -c '
import json, sys
it = json.load(open(sys.argv[1]))["issues"][0]
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
' "$state_file" || fail "queue-poll precheck failed to claim #21 using HOME/.local/bin/quota"

	# 10b. Minimal PATH + missing/unset HOME falls back to QUOTA_SYS_BIN
	: > "$quota_trace"
	env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-min-sys" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-min-sys" QUOTA_SYS_BIN="$sys_bin/quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_d" >/dev/null
	env -u HOME PATH="$min_bin" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-min-sys" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-min-sys" QUOTA_SYS_BIN="$sys_bin/quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_d" >/dev/null
	assert_eq "$(grep -c '^sys-bin:recommend ' "$quota_trace" || true)" "2" "both empty-HOME and unset-HOME must fall back to QUOTA_SYS_BIN"

	# Literal empty HOME="" for both weekly and queue prechecks
	printf '{"next_comment_id":205,"issues":[{"number":23,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"
	: > "$quota_trace"
	env PATH="$min_bin" HOME="" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-lit-empty-home" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-lit-empty-home" QUOTA_SYS_BIN="$sys_bin/quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_d" >/dev/null
	env PATH="$min_bin" HOME="" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-lit-empty-home" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-lit-empty-home" QUOTA_SYS_BIN="$sys_bin/quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null
	assert_eq "$(grep -c '^sys-bin:recommend ' "$quota_trace" || true)" "2" "literal empty HOME must fall back to QUOTA_SYS_BIN for both weekly and queue prechecks"
	"$REAL_PYTHON3" -c '
import json, sys
it = json.load(open(sys.argv[1]))["issues"][0]
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
' "$state_file" || fail "queue-poll precheck failed to claim #23 under literal empty HOME"

	# 10c. Explicit PATH entry takes precedence over $HOME/.local/bin/quota and QUOTA_SYS_BIN
	: > "$quota_trace"
	env PATH="$mock_bin:$min_bin" HOME="$trap_home" CODEX_HOME="$trap_home/.codex" CLAUDE_CONFIG_DIR="$trap_home/.claude" \
		PI_CODING_AGENT_DIR="$trap_home/.pi/agent" GH_CONFIG_DIR="$trap_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-prec" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-prec" QUOTA_SYS_BIN="$sys_bin/quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_d" >/dev/null
	assert_eq "$(wc -l < "$quota_trace" | tr -d ' ')" "0" "PATH mock quota must win over HOME/.local/bin/quota and QUOTA_SYS_BIN"

	# 10d. Missing quota everywhere fails closed with zero GitHub calls/mutations and zero local lock writes
	printf '{"next_comment_id":210,"issues":[{"number":22,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"
	local q_sys_val
	for q_sys_val in "$no_sys_quota" ""; do
		rc=0
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-missing-nolock" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-missing" QUOTA_SYS_BIN="$q_sys_val" \
			GIT_TERMINAL_PROMPT=0 \
			/bin/sh "$pre_d" >/dev/null 2>&1 || rc=$?
		[ "$rc" -ne 0 ] || fail "weekly precheck must fail closed when quota is absent (QUOTA_SYS_BIN='$q_sys_val')"
		rc=0
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-missing-nolock" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-missing" QUOTA_SYS_BIN="$q_sys_val" \
			GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
		[ "$rc" -ne 0 ] || fail "queue-poll precheck must fail closed when quota is absent (QUOTA_SYS_BIN='$q_sys_val')"
	done
	[ ! -e "$sb/state-missing-nolock" ] || fail "missing quota must produce zero local lock dir/file writes"

	# 10e. Non-executable quota fails closed with zero GitHub calls/mutations and zero local lock writes
	rc=0
	env PATH="$min_bin" HOME="$nonexec_home" CODEX_HOME="$nonexec_home/.codex" CLAUDE_CONFIG_DIR="$nonexec_home/.claude" \
		PI_CODING_AGENT_DIR="$nonexec_home/.pi/agent" GH_CONFIG_DIR="$nonexec_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-nonexec-nolock" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-nonexec" QUOTA_SYS_BIN="$no_sys_quota" \
		GIT_TERMINAL_PROMPT=0 \
		/bin/sh "$pre_d" >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "weekly precheck must fail closed when quota is non-executable"
	rc=0
	env PATH="$min_bin" HOME="$nonexec_home" CODEX_HOME="$nonexec_home/.codex" CLAUDE_CONFIG_DIR="$nonexec_home/.claude" \
		PI_CODING_AGENT_DIR="$nonexec_home/.pi/agent" GH_CONFIG_DIR="$nonexec_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-nonexec-nolock" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-nonexec" QUOTA_SYS_BIN="$no_sys_quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "queue-poll precheck must fail closed when quota is non-executable"
	[ ! -e "$sb/state-nonexec-nolock" ] || fail "non-executable quota must produce zero local lock dir/file writes"
	assert_eq "$(wc -l < "$mut_log" | tr -d ' ')" "0" "missing/non-exec quota must cause zero GitHub mutations"
	assert_eq "$(wc -l < "$call_log" | tr -d ' ')" "0" "missing/non-exec quota must cause zero GitHub API calls"

	# 10f. Bare relative QUOTA_SYS_BIN=quota normalizes to ./quota when . is absent from PATH
	local cwd_rel="$sb/cwd-rel"
	mkdir -p "$cwd_rel"
	cat > "$cwd_rel/quota" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'cwd-rel:%s\n' "$*" >> "$MOCK_QUOTA_TRACE"
printf '%s\n' "${MOCK_QUOTA_JSON:-}"
exit "${MOCK_QUOTA_RC:-0}"
EOF
	chmod +x "$cwd_rel/quota"
	printf '{"next_comment_id":220,"issues":[{"number":24,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"
	: > "$quota_trace"
	(
		cd "$cwd_rel" &&
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-cwd-rel" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-cwd-rel" QUOTA_SYS_BIN="quota" \
			GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
			/bin/sh "$pre_d" >/dev/null
	)
	(
		cd "$cwd_rel" &&
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-cwd-rel" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-cwd-rel" QUOTA_SYS_BIN="quota" \
			GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
			/bin/sh "$pre_b" >/dev/null
	)
	assert_contains "$(cat "$quota_trace")" "cwd-rel:recommend --size S --role audit" "weekly precheck must normalize bare QUOTA_SYS_BIN=quota to ./quota"
	assert_contains "$(cat "$quota_trace")" "cwd-rel:recommend --size M --role coding" "queue precheck must normalize bare QUOTA_SYS_BIN=quota to ./quota"
	"$REAL_PYTHON3" -c '
import json, sys
it = json.load(open(sys.argv[1]))["issues"][0]
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
' "$state_file" || fail "queue-poll precheck failed to claim #24 with normalized ./quota"

	# 10g. Shell function quota() alongside CWD ./quota never hijacks command -v resolution
	local cwd_func="$sb/cwd-func"
	mkdir -p "$cwd_func"
	cat > "$cwd_func/quota" <<'EOF'
#!/usr/bin/env bash
printf 'cwd-hijack:%s\n' "$*" >> "$MOCK_QUOTA_TRACE"
exit 88
EOF
	chmod +x "$cwd_func/quota"
	printf '{"next_comment_id":230,"issues":[{"number":25,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"
	: > "$quota_trace"
	(
		cd "$cwd_func" &&
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-cwd-func" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-cwd-func" QUOTA_SYS_BIN="$sys_bin/quota" \
			GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
			/bin/sh -c 'quota() { printf "func-hijack:%s\n" "$*" >> "$MOCK_QUOTA_TRACE"; return 88; }; . "$1"' sh "$pre_d" >/dev/null
	)
	(
		cd "$cwd_func" &&
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-cwd-func" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-cwd-func" QUOTA_SYS_BIN="$sys_bin/quota" \
			GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
			/bin/sh -c 'quota() { printf "func-hijack:%s\n" "$*" >> "$MOCK_QUOTA_TRACE"; return 88; }; . "$1"' sh "$pre_b" >/dev/null
	)
	assert_not_contains "$(cat "$quota_trace")" "func-hijack" "shell function quota() must never execute"
	assert_not_contains "$(cat "$quota_trace")" "cwd-hijack" "CWD ./quota must not hijack when QUOTA_SYS_BIN is explicit"
	assert_eq "$(grep -c '^sys-bin:recommend ' "$quota_trace" || true)" "2" "explicit QUOTA_SYS_BIN must run cleanly even with shell function quota() and CWD ./quota"

	: > "$mut_log"
	: > "$call_log"
	: > "$quota_trace"
	rc=0
	(
		cd "$cwd_func" &&
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-cwd-func-empty" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-cwd-func" QUOTA_SYS_BIN="" \
			GIT_TERMINAL_PROMPT=0 MOCK_QUOTA_TRACE="$quota_trace" \
			/bin/sh -c 'quota() { printf "func-hijack:%s\n" "$*" >> "$MOCK_QUOTA_TRACE"; return 88; }; . "$1"' sh "$pre_d" >/dev/null 2>&1
	) || rc=$?
	[ "$rc" -ne 0 ] || fail "weekly precheck must fail closed with shell function quota() and QUOTA_SYS_BIN=''"
	rc=0
	(
		cd "$cwd_func" &&
		env PATH="$min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-cwd-func-empty" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-cwd-func" QUOTA_SYS_BIN="" \
			GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			MOCK_QUOTA_TRACE="$quota_trace" \
			/bin/sh -c 'quota() { printf "func-hijack:%s\n" "$*" >> "$MOCK_QUOTA_TRACE"; return 88; }; . "$1"' sh "$pre_b" >/dev/null 2>&1
	) || rc=$?
	[ "$rc" -ne 0 ] || fail "queue precheck must fail closed with shell function quota() and QUOTA_SYS_BIN=''"
	[ ! -e "$sb/state-cwd-func-empty" ] || fail "failed function/quota precheck must create zero lock writes"
	assert_eq "$(wc -l < "$quota_trace" | tr -d ' ')" "0" "shell function quota() must never run on fail-closed path"
	assert_eq "$(wc -l < "$call_log" | tr -d ' ')" "0" "fail-closed function/quota check must make zero GitHub calls"

	# 10h. Queue precheck fails closed when PROJ_STATE, XDG_STATE_HOME, and HOME are all unset or empty
	: > "$mut_log"
	: > "$call_log"
	: > "$quota_trace"
	rc=0
	env -u PROJ_STATE -u XDG_STATE_HOME -u HOME PATH="$min_bin" \
		CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_CACHE="$sb/cache" KB_ROOT="$sb/kb" \
		QUOTA_STATE="$sb/quota-nostate" QUOTA_SYS_BIN="$sys_bin/quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "queue precheck must fail closed when PROJ_STATE, XDG_STATE_HOME, and HOME are unset"
	rc=0
	env PATH="$min_bin" PROJ_STATE="" XDG_STATE_HOME="" HOME="" \
		CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_CACHE="$sb/cache" KB_ROOT="$sb/kb" \
		QUOTA_STATE="$sb/quota-nostate" QUOTA_SYS_BIN="$sys_bin/quota" \
		GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		MOCK_QUOTA_TRACE="$quota_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
	[ "$rc" -ne 0 ] || fail "queue precheck must fail closed when PROJ_STATE, XDG_STATE_HOME, and HOME are empty"
	assert_eq "$(wc -l < "$quota_trace" | tr -d ' ')" "0" "missing state_base must abort before invoking quota recommend"
	assert_eq "$(wc -l < "$call_log" | tr -d ' ')" "0" "missing state_base must make zero GitHub calls"

	# 10i. Offline reduced-PATH regressions exercising the real tools/quota/quota launcher
	local real_min_bin real_sys_bin real_quota_script stub_node node_trace
	real_min_bin="$sb/real-min-bin"
	real_sys_bin="$sb/real-sys-bin"
	real_quota_script="$PROJ_DIR/../quota/quota"
	stub_node="$sb/stub-node"
	node_trace="$sb/real-node-trace.log"
	[ -x "$real_quota_script" ] || fail "missing real tools/quota/quota launcher at $real_quota_script"
	mkdir -p "$real_min_bin" "$real_sys_bin"
	: > "$node_trace"

	for min_cmd in env sh bash dirname readlink python3 mkdir chmod flock jq od tr printf rm cat; do
		util_path=$(command -v "$min_cmd") || fail "required command missing: $min_cmd"
		ln -s "$util_path" "$real_min_bin/$min_cmd"
	done
	ln -s "$mock_bin/gh" "$real_min_bin/gh"
	ln -s "$real_quota_script" "$real_sys_bin/quota"
	if PATH="$real_min_bin" command -v quota >/dev/null 2>&1; then
		fail "real-min PATH unexpectedly exposed quota"
	fi
	if PATH="$real_min_bin" command -v node >/dev/null 2>&1; then
		fail "real-min PATH unexpectedly exposed node"
	fi

	cat > "$stub_node" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'stub-node:%s\n' "$*" >> "$MOCK_NODE_TRACE"
[ "${1:-}" = "--no-warnings" ] || exit 91
case "${2:-}" in
  */bin/quota.mjs) ;;
  *) exit 92 ;;
esac
printf '%s\n' "${MOCK_QUOTA_JSON:-}"
exit "${MOCK_QUOTA_RC:-0}"
EOF
	chmod +x "$stub_node"

	# 10i-1: Real tools/quota/quota + reduced PATH + stub QUOTA_NODE_BIN
	printf '{"next_comment_id":240,"issues":[{"number":26,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
	: > "$mut_log"
	: > "$call_log"
	: > "$node_trace"
	env PATH="$real_min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-real-stub" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-real-stub" QUOTA_SYS_BIN="$real_sys_bin/quota" \
		QUOTA_NODE_BIN="$stub_node" GIT_TERMINAL_PROMPT=0 \
		MOCK_NODE_TRACE="$node_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_d" >/dev/null
	env PATH="$real_min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-real-stub" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-real-stub" QUOTA_SYS_BIN="$real_sys_bin/quota" \
		QUOTA_NODE_BIN="$stub_node" GIT_TERMINAL_PROMPT=0 \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		MOCK_NODE_TRACE="$node_trace" MOCK_QUOTA_RC=0 MOCK_QUOTA_JSON='{"action":"proceed"}' \
		/bin/sh "$pre_b" >/dev/null
	assert_eq "$(grep -c '^stub-node:--no-warnings .*/bin/quota\.mjs recommend ' "$node_trace" || true)" "2" "real quota launcher must invoke QUOTA_NODE_BIN with --no-warnings and bin/quota.mjs"
	"$REAL_PYTHON3" -c '
import json, sys
it = json.load(open(sys.argv[1]))["issues"][0]
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
' "$state_file" || fail "queue precheck via real quota launcher + stub QUOTA_NODE_BIN failed to claim #26"

	# 10i-2: Real tools/quota/quota + reduced PATH + QUOTA_NODE_BIN="" fails closed (exit 1) with zero GitHub calls or mutations
	: > "$mut_log"
	: > "$call_log"
	rc=0
	env PATH="$real_min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-real-empty" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-real-empty" QUOTA_SYS_BIN="$real_sys_bin/quota" \
		QUOTA_NODE_BIN="" GIT_TERMINAL_PROMPT=0 \
		/bin/sh "$pre_d" >/dev/null 2>&1 || rc=$?
	assert_eq "$rc" "1" "weekly precheck must fail closed (exit 1) when real quota has QUOTA_NODE_BIN=''"
	rc=0
	env PATH="$real_min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
		PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
		PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-real-empty" PROJ_CACHE="$sb/cache" \
		KB_ROOT="$sb/kb" QUOTA_STATE="$sb/quota-real-empty" QUOTA_SYS_BIN="$real_sys_bin/quota" \
		QUOTA_NODE_BIN="" GIT_TERMINAL_PROMPT=0 \
		MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
		/bin/sh "$pre_b" >/dev/null 2>&1 || rc=$?
	assert_eq "$rc" "1" "queue precheck must fail closed (exit 1) when real quota has QUOTA_NODE_BIN=''"
	assert_eq "$(wc -l < "$mut_log" | tr -d ' ')" "0" "real quota QUOTA_NODE_BIN='' failure must cause zero GitHub mutations"
	assert_eq "$(wc -l < "$call_log" | tr -d ' ')" "0" "real quota QUOTA_NODE_BIN='' failure must cause zero GitHub API calls"

	# 10i-3: Real tools/quota/quota + reduced PATH + QUOTA_NODE_BIN unset -> real /usr/local/bin/node against freshly seeded isolated QUOTA_STATE
	if [ -f /usr/local/bin/node ] && [ -x /usr/local/bin/node ]; then
		local real_q_state="$sb/real-quota-state"
		local quota_repo_dir
		quota_repo_dir=$(cd "$PROJ_DIR/../quota" && pwd)
		mkdir -p "$real_q_state"
		chmod 700 "$real_q_state"
		env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u KIMI_CODE_API_KEY -u CLAUDE_OAUTH_ACCESS_TOKEN \
			HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			QUOTA_STATE="$real_q_state" \
			/usr/local/bin/node --no-warnings --input-type=module -e '
import { pathToFileURL } from "node:url";
import path from "node:path";
const qdir = process.argv[1];
const stateDir = process.argv[2];
const store = await import(pathToFileURL(path.join(qdir, "lib", "store.mjs")).href);
const cache = await import(pathToFileURL(path.join(qdir, "lib", "cache.mjs")).href);
const now = Date.now();
await store.withQuotaStore(stateDir, (db) => {
  store.setQuotaMeta(db, "last_log_sync_ms", String(now));
  const snaps = cache.ALL_PROVIDERS.map((p) =>
    p === "antigravity"
      ? {
          provider: p,
          pool_id: "antigravity:claude_gpt",
          pool_label: "Claude / GPT",
          source_tier: "tier1_native",
          precision: "exact",
          raw_status: "ok",
          captured_at_ms: now,
          w5: { rem_pct: 90, reset_at_ms: now + 3_600_000 },
          w7: { rem_pct: 85, reset_at_ms: now + 86_400_000 },
        }
      : {
          provider: p,
          pool_id: `${p}:default`,
          pool_label: p,
          source_tier: "tier1_native",
          precision: "exact",
          raw_status: "unavailable",
          captured_at_ms: now,
        }
  );
  store.saveSnapshots(db, snaps, now);
});
' "$quota_repo_dir" "$real_q_state"

		printf '{"next_comment_id":250,"issues":[{"number":27,"state":"open","labels":["route:fence-a","agent:queued"],"blockedBy":{"nodes":[]},"comments":[]}]}\n' > "$state_file"
		: > "$mut_log"
		: > "$call_log"
		env -u QUOTA_NODE_BIN -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u KIMI_CODE_API_KEY -u CLAUDE_OAUTH_ACCESS_TOKEN -u XDG_STATE_HOME \
			PATH="$real_min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-real-node" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$real_q_state" QUOTA_SYS_BIN="$real_sys_bin/quota" \
			GIT_TERMINAL_PROMPT=0 \
			/bin/sh "$pre_d" >/dev/null
		env -u QUOTA_NODE_BIN -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u KIMI_CODE_API_KEY -u CLAUDE_OAUTH_ACCESS_TOKEN -u XDG_STATE_HOME \
			PATH="$real_min_bin" HOME="$empty_home" CODEX_HOME="$empty_home/.codex" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
			PI_CODING_AGENT_DIR="$empty_home/.pi/agent" GH_CONFIG_DIR="$empty_home/.config/gh" \
			PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state-real-node" PROJ_CACHE="$sb/cache" \
			KB_ROOT="$sb/kb" QUOTA_STATE="$real_q_state" QUOTA_SYS_BIN="$real_sys_bin/quota" \
			GIT_TERMINAL_PROMPT=0 MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$mut_log" MOCK_GH_CALL_LOG="$call_log" \
			/bin/sh "$pre_b" >/dev/null
		"$REAL_PYTHON3" -c '
import json, sys
it = json.load(open(sys.argv[1]))["issues"][0]
assert "agent:in-flight" in it["labels"] and "agent:queued" not in it["labels"]
' "$state_file" || fail "queue precheck via real quota + /usr/local/bin/node fallback failed to claim #27"
	fi
}

# ----------------------------------------------------------------------------
test_bot_team_dry_run_zero_writes_strace() {
	local sb ro_tmp spy_bin spy_log trace_human trace_json strace_bin cmd util_p
	sb=$(make_sandbox)
	ro_tmp="$sb/ro-tmp"
	spy_bin="$sb/spy-bin"
	spy_log="$sb/gcc-spy.log"
	trace_human="$sb/trace-human.log"
	trace_json="$sb/trace-json.log"
	mkdir -p "$ro_tmp" "$spy_bin"

	for cmd in env bash sh python3 dirname readlink cat jq git; do
		util_p=$(command -v "$cmd") || fail "required command missing: $cmd"
		ln -s "$util_p" "$spy_bin/$cmd"
	done

	cat > "$spy_bin/gcc" <<'EOF'
#!/usr/bin/env bash
if [ -n "${SPY_GCC_LOG:-}" ]; then
  printf 'gcc:%s\n' "$*" >> "$SPY_GCC_LOG" 2>/dev/null || true
fi
exit 99
EOF
	chmod +x "$spy_bin/gcc"

	# Verify restricted PATH has zero ldconfig and resolves gcc to our spy
	if PATH="$spy_bin" command -v ldconfig >/dev/null 2>&1; then
		fail "restricted PATH unexpectedly exposed ldconfig"
	fi
	assert_eq "$(PATH="$spy_bin" command -v gcc)" "$spy_bin/gcc" "restricted PATH should resolve spy gcc"

	strace_bin=$(command -v strace || true)
	local use_strace=0
	if [ -n "$strace_bin" ] && "$strace_bin" -f -e trace=openat true >/dev/null 2>&1; then
		use_strace=1
	fi
	local setsid_prefix=()
	if command -v setsid >/dev/null 2>&1; then
		setsid_prefix=(setsid -w)
	fi

	chmod 0555 "$ro_tmp"
	local rc_human=0 rc_json=0 out_human="" out_json=""
	local run_env=(
		env -i
		PATH="$spy_bin"
		HOME="$sb/home"
		PROJ_ROOT="$sb/projects"
		PROJ_STATE="$sb/state"
		PROJ_CACHE="$sb/cache"
		KB_ROOT="$sb/kb"
		QUOTA_STATE="$sb/quota"
		ORCA_BOTS_DIR="$sb/orca-bots"
		GIT_TERMINAL_PROMPT=0
		PYTHONDONTWRITEBYTECODE=1
		TMPDIR="$ro_tmp"
		SPY_GCC_LOG="$spy_log"
	)

	if [ "$use_strace" -eq 1 ]; then
		out_human=$("${setsid_prefix[@]}" "$strace_bin" -f -e trace=creat,open,openat,openat2,mkdir,mkdirat,rename,renameat,renameat2,unlink,unlinkat -o "$trace_human" -- \
			"${run_env[@]}" bash "$PROJ_BIN" bot-team render --pattern b --repo example-org/sample --out "$sb/dry-human-out" --dry-run </dev/null 2>"$sb/dry-human-err") || rc_human=$?
		out_json=$("${setsid_prefix[@]}" "$strace_bin" -f -e trace=creat,open,openat,openat2,mkdir,mkdirat,rename,renameat,renameat2,unlink,unlinkat -o "$trace_json" -- \
			"${run_env[@]}" bash "$PROJ_BIN" bot-team render --pattern b --repo example-org/sample --out "$sb/dry-json-out" --dry-run --json </dev/null 2>"$sb/dry-json-err") || rc_json=$?
	else
		out_human=$("${run_env[@]}" bash "$PROJ_BIN" bot-team render --pattern b --repo example-org/sample --out "$sb/dry-human-out" --dry-run </dev/null 2>"$sb/dry-human-err") || rc_human=$?
		out_json=$("${run_env[@]}" bash "$PROJ_BIN" bot-team render --pattern b --repo example-org/sample --out "$sb/dry-json-out" --dry-run --json </dev/null 2>"$sb/dry-json-err") || rc_json=$?
	fi
	chmod 0700 "$ro_tmp"

	[ "$rc_human" -eq 0 ] || fail "human --dry-run failed under ro TMPDIR / no ldconfig (rc=$rc_human)"
	[ "$rc_json" -eq 0 ] || fail "json --dry-run failed under ro TMPDIR / no ldconfig (rc=$rc_json)"
	assert_contains "$out_human" "[dry-run] bot-team render: pattern=b" "human dry-run output mismatch"
	printf '%s' "$out_json" | jq -e '.dry_run == true and .written == false and .pattern == "b"' >/dev/null || fail "json dry-run output mismatch: $out_json"
	[ ! -e "$sb/dry-human-out" ] || fail "human --dry-run created output dir"
	[ ! -e "$sb/dry-json-out" ] || fail "json --dry-run created output dir"
	[ ! -s "$spy_log" ] || fail "spy gcc was invoked during --dry-run: $(cat "$spy_log")"

	if [ "$use_strace" -eq 1 ]; then
		local tfile
		for tfile in "$trace_human" "$trace_json"; do
			[ -s "$tfile" ] || fail "strace log empty: $tfile"
			"$REAL_PYTHON3" -c '
import re, sys

lines = open(sys.argv[1], "r", encoding="utf-8", errors="replace").read().splitlines()
pending = {}
records = []
pid_prefix = re.compile(r"^(\d+)\s+(.*)$")
unfinished_re = re.compile(r"^([a-zA-Z0-9_]+)\((.*) <unfinished \.\.\.>$")
resumed_re = re.compile(r"^<\.\.\.\s*([a-zA-Z0-9_]+)\s+resumed>\s*(.*)$")
complete_re = re.compile(r"^([a-zA-Z0-9_]+)\((.*)\)\s*=\s*(.+)$")

for raw in lines:
    raw = raw.strip()
    if not raw or raw.startswith("--- ") or raw.startswith("+++ "):
        continue
    m_pid = pid_prefix.match(raw)
    pid = m_pid.group(1) if m_pid else "0"
    rest = m_pid.group(2) if m_pid else raw

    m_un = unfinished_re.match(rest)
    if m_un:
        pending[(pid, m_un.group(1))] = m_un.group(2)
        continue

    m_res = resumed_re.match(rest)
    if m_res:
        sc = m_res.group(1)
        prev = pending.pop((pid, sc), "")
        rest = f"{sc}({prev} {m_res.group(2)}"

    m_cmp = complete_re.match(rest)
    if not m_cmp:
        continue
    records.append((m_cmp.group(1), m_cmp.group(2), m_cmp.group(3).strip()))

assert len(records) > 0, "no completed syscalls parsed from strace output"

write_syscalls = {"creat", "mkdir", "mkdirat", "rename", "renameat", "renameat2", "unlink", "unlinkat"}
write_flags = ("O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND", "O_TMPFILE")
offenses = []

for sc, args_s, ret_s in records:
    failed = ret_s == "-1" or ret_s.startswith("-1 ")
    if failed:
        continue
    if sc in write_syscalls:
        offenses.append(f"{sc}({args_s}) = {ret_s}")
    elif sc in ("open", "openat", "openat2") and any(fl in args_s for fl in write_flags):
        m_path = re.search(r"\"([^\"]*)\"", args_s)
        path = m_path.group(1) if m_path else ""
        if path != "/dev/null":
            offenses.append(f"{sc}({args_s}) = {ret_s}")

if offenses:
    raise SystemExit("unexpected write/create syscalls during --dry-run:\n" + "\n".join(offenses))
' "$tfile" || fail "strace zero-write audit failed for $tfile"
		done
	fi
}

_make_tui_spin_sandbox() {
	local sb
	sb=$(make_sandbox)
	mkdir -p "$sb/bin" "$sb/state/presets" "$sb/cache/sources" "$sb/projects/experiments" "$sb/home"

	cat > "$sb/bin/gum" <<EOF
#!/usr/bin/env bash
set -euo pipefail
sub="\${1:-}"
shift || true
case "\$sub" in
	spin)
		exec "$REAL_PYTHON3" - "\$@" <<'PY'
import os, sys

args = sys.argv[1:]
if "--" not in args:
    sys.stderr.write("mock gum spin: missing -- separator\\n")
    sys.exit(98)
sep = args.index("--")
flags = args[:sep]
cmd = args[sep + 1:]
if "--show-error" not in flags:
    sys.stderr.write("mock gum spin: missing required --show-error flag\\n")
    sys.exit(97)
i = 0
saw_title = False
while i < len(flags):
    f = flags[i]
    if f.startswith("--title="):
        saw_title = True
        i += 1
    elif f == "--title":
        if i + 1 >= len(flags):
            sys.stderr.write("mock gum spin: --title missing value\\n")
            sys.exit(80)
        if flags[i + 1].startswith("-"):
            sys.stderr.write(f"mock gum spin: --title rejects dash-leading arg {flags[i + 1]!r}; use --title=...\\n")
            sys.exit(80)
        saw_title = True
        i += 2
    elif f in ("--spinner", "-s") and i + 1 < len(flags):
        i += 2
    else:
        i += 1
if not saw_title:
    sys.stderr.write("mock gum spin: missing --title flag\\n")
    sys.exit(96)
if not cmd:
    sys.stderr.write("mock gum spin: missing command after --\\n")
    sys.exit(98)
sb = os.environ.get("PROJ_TEST_SB", "")
if sb:
    with open(os.path.join(sb, "gum-events.log"), "a", encoding="utf-8") as fh:
        fh.write("spin " + " ".join(args) + "\\n")
clean_env = {k: v for k, v in os.environ.items() if not k.startswith("BASH_FUNC_")}
os.execvpe(cmd[0], cmd, clean_env)
PY
		;;
	choose)
		printf 'choose %s\n' "\$*" >> "\$PROJ_TEST_SB/gum-events.log"
		if [ -f "\$PROJ_TEST_SB/gum-script.txt" ] && [ -s "\$PROJ_TEST_SB/gum-script.txt" ]; then
			line=\$(head -n 1 "\$PROJ_TEST_SB/gum-script.txt")
			tail -n +2 "\$PROJ_TEST_SB/gum-script.txt" > "\$PROJ_TEST_SB/gum-script.txt.tmp"
			mv "\$PROJ_TEST_SB/gum-script.txt.tmp" "\$PROJ_TEST_SB/gum-script.txt"
			[ -n "\$line" ] || exit 1
			printf '%s\n' "\$line"
			exit 0
		fi
		exit 1 ;;
	table)
		cat ;;
	style)
		out=()
		skip=0
		for a in "\$@"; do
			if [ "\$skip" -eq 1 ]; then
				skip=0
				continue
			fi
			case "\$a" in
				--faint|--bold|--italic) ;;
				--foreground|--background|--border|--border-foreground|--padding|--margin|--width|--align)
					skip=1 ;;
				*)
					out+=("\$a") ;;
			esac
		done
		if [ "\${#out[@]}" -gt 0 ]; then
			printf '%s\n' "\${out[*]}"
		else
			cat
		fi ;;
	*)
		exit 1 ;;
esac
EOF
	chmod +x "$sb/bin/gum"

	cat > "$sb/bin/fzf" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
stdin_data=$(cat)
printf '%s\n' "$stdin_data" > "$PROJ_TEST_SB/fzf-last-stdin.txt"
if [ -f "$PROJ_TEST_SB/fzf-mode.txt" ]; then
	mode=$(cat "$PROJ_TEST_SB/fzf-mode.txt")
else
	mode="cancel"
fi
case "$mode" in
	cancel)
		exit 1 ;;
	once-file)
		if [ -f "$PROJ_TEST_SB/fzf-out.txt" ] && [ -s "$PROJ_TEST_SB/fzf-out.txt" ]; then
			cat "$PROJ_TEST_SB/fzf-out.txt"
			: > "$PROJ_TEST_SB/fzf-out.txt"
			exit 0
		fi
		exit 1 ;;
	skills-alias-and-fallback)
		printf '%s\n' "$stdin_data" | awk -F'\t' '
			$3 == "aliased-skill" { print $0 }
			$1 ~ /\/raw-fallback\/SKILL\.md$/ { printf "%s\t%s\t\t%s\t%s\n", $1, $2, $4, $5 }
		'
		exit 0 ;;
	*)
		exit 1 ;;
esac
EOF
	chmod +x "$sb/bin/fzf"

	cat > "$sb/bin/pgrep" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
	chmod +x "$sb/bin/pgrep"

	cat > "$sb/bin/tailscale" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
	chmod +x "$sb/bin/tailscale"

	printf '%s\n' "$sb"
}

_run_proj_tui_mock() {
	local sb="$1"
	shift || true
	env \
		-u DEEPSEEK_API_KEY \
		-u OPENROUTER_API_KEY \
		-u GH_HOST \
		-u QUOTA_HTTP_TOKEN \
		-u QUOTA_ALLOWED_HOSTS \
		PATH="$sb/bin:$PATH" \
		HOME="$sb/home" \
		CODEX_HOME="$sb/home/.codex" \
		CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" \
		GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" \
		PROJ_ROOT="$sb/projects" \
		PROJ_STATE="$sb/state" \
		PROJ_CACHE="$sb/cache" \
		PROJ_SOURCES_FILE="$sb/state/sources.tsv" \
		PROJ_MANIFEST="$sb/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb/state/web.tsv" \
		PROJ_WEB_LOGS="$sb/state/web-logs" \
		PROJ_WEB_RUN="$sb/state/web-run" \
		PROJ_WEB_LOCK="$sb/state/web.lock" \
		PROJ_TEST_RUN_ID="$PROJ_TEST_RUN_ID" \
		PROJ_TEST_SB="$sb" \
		PROJ_NO_ANIM=1 \
		NO_COLOR=1 \
		ORCA_BOTS_DIR="$sb/orca-bots" \
		KB_ROOT="$sb/kb" \
		GIT_ALLOW_PROTOCOL=file \
		GIT_TERMINAL_PROMPT=0 \
		GIT_CONFIG_NOSYSTEM=1 \
		GIT_CONFIG_GLOBAL="${TEST_GITCONFIG_OVERRIDE:-$TEST_GITCONFIG}" \
		"$@" \
		"$PROJ_BIN"
}

test_tui_spin_do_sources_lib_and_propagates_errors() {
	local sb bare_src bare_proj proj_clone_dir before_sha new_sha out rc=0
	sb=$(_make_tui_spin_sandbox)

	# 1. spin_do -> skill_sync against an offline local file:// bare git repo
	bare_src=$(make_bare_repo "$sb" "mattpocock" "skills/demo-skill/SKILL.md" $'---\nname: demo-skill\ndescription: Demo skill\n---\nv1')
	printf 'mattpocock\tfile://%s\n' "$bare_src" > "$sb/state/sources.tsv"
	: > "$sb/state/presets/mattpocock.txt"
	printf 'cancel' > "$sb/fzf-mode.txt"
	printf '%s\n' "Skills" "Browse & install" "mattpocock" "Back" "Quit" > "$sb/gum-script.txt"

	out=$(_run_proj_tui_mock "$sb" 2>"$sb/sync.err") || rc=$?
	assert_eq "$rc" "0" "TUI spin_do skill_sync should exit 0 (stderr: $(cat "$sb/sync.err"))"
	[ -d "$sb/cache/sources/mattpocock/.git" ] || fail "spin_do skill_sync did not clone isolated cache"
	assert_contains "$(cat "$sb/cache/sources/mattpocock/skills/demo-skill/SKILL.md")" "v1" "synced cache should contain v1"
	assert_contains "$(cat "$sb/gum-events.log")" "--show-error" "gum spin must pass --show-error"
	assert_contains "$(cat "$sb/gum-events.log")" "skill_sync mattpocock" "gum spin must run skill_sync"

	# Refresh existing cache via spin_do skill_sync after an upstream bare commit
	add_skill_commit "$sb" "$bare_src" "skills/demo-skill/SKILL.md" $'---\nname: demo-skill\ndescription: Demo skill\n---\nv2' "bump demo-skill"
	printf '%s\n' "Skills" "Browse & install" "mattpocock" "Back" "Quit" > "$sb/gum-script.txt"
	_run_proj_tui_mock "$sb" >/dev/null 2>"$sb/sync2.err" || fail "second TUI spin_do skill_sync failed: $(cat "$sb/sync2.err")"
	assert_contains "$(cat "$sb/cache/sources/mattpocock/skills/demo-skill/SKILL.md")" "v2" "spin_do skill_sync should fast-forward existing cache to v2"

	# 2. spin_do -> proj_fetch_all against an isolated local bare repo + clone
	bare_proj=$(make_bare_repo "$sb" "sample-proj" "README.md" "hello v1")
	proj_clone_dir="$sb/projects/experiments/sample-proj"
	git clone --quiet "file://$bare_proj" "$proj_clone_dir"
	before_sha=$(git -C "$proj_clone_dir" rev-parse refs/remotes/origin/main)
	add_skill_commit "$sb" "$bare_proj" "README.md" "hello v2" "upstream project commit"
	new_sha=$(git -C "$bare_proj" rev-parse refs/heads/main)
	[ "$before_sha" != "$new_sha" ] || fail "bare project repo commit did not advance"

	printf '%s\n' "Projects" "Fetch all" "Back" "Quit" > "$sb/gum-script.txt"
	_run_proj_tui_mock "$sb" >/dev/null 2>"$sb/fetch.err" || fail "TUI spin_do proj_fetch_all failed: $(cat "$sb/fetch.err")"
	assert_eq "$(git -C "$proj_clone_dir" rev-parse refs/remotes/origin/main)" "$new_sha" "spin_do proj_fetch_all must update origin/main ref"
	assert_contains "$(cat "$sb/gum-events.log")" "proj_fetch_all" "gum spin must run proj_fetch_all"

	# 3. spin_do -> web_restart inside TUI _web_manage
	local svc_port old_pid new_pid
	svc_port=$(alloc_free_port)
	PROJ_WEB_START_WAIT_MS=0 run_proj "$sb" web start spin-svc "$svc_port" -- sleep 60 >/dev/null
	old_pid=$(run_proj "$sb" web status spin-svc --json | jq -r '.pid')
	[ -n "$old_pid" ] && [ "$old_pid" != "0" ] || fail "failed to start sandbox spin-svc"
	printf 'once-file' > "$sb/fzf-mode.txt"
	printf '\nreg\tspin-svc\tspin-svc\t%s\n' "$svc_port" > "$sb/fzf-out.txt"
	printf '%s\n' "Web services" "Restart" "Back" "Quit" > "$sb/gum-script.txt"
	_run_proj_tui_mock "$sb" PROJ_WEB_START_WAIT_MS=0 >/dev/null 2>"$sb/webrestart.err" || fail "TUI spin_do web_restart failed: $(cat "$sb/webrestart.err")"
	new_pid=$(run_proj "$sb" web status spin-svc --json | jq -r '.pid')
	[ -n "$new_pid" ] && [ "$new_pid" != "0" ] && [ "$new_pid" != "$old_pid" ] || fail "spin_do web_restart did not relaunch managed service (old=$old_pid new=$new_pid)"
	assert_contains "$(cat "$sb/gum-events.log")" "web_restart spin-svc" "gum spin must run web_restart"
	run_proj "$sb" web stop spin-svc >/dev/null

	# 4. spin_do failure path in TUI propagates stderr diagnostics and non-zero status
	printf 'cancel' > "$sb/fzf-mode.txt"
	printf '%s\n' "Skills" "Browse & install" "no-such-source" "Back" "Quit" > "$sb/gum-script.txt"
	out=$(_run_proj_tui_mock "$sb" 2>"$sb/sync-fail.err") || fail "TUI should handle sync failure gracefully"
	assert_contains "$out" "sync failed for no-such-source" "TUI must report sync failure"
	assert_contains "$(cat "$sb/sync-fail.err")" "unknown source: no-such-source" "spin_do failure must surface stderr diagnostic"

	# 5. Real production spin_do under set -euo pipefail: external command, helper script, special chars, failure rc, empty command, and BASH_FUNC stripping proof
	local spin_def helper_script ext_out
	spin_def=$(awk '/^spin_do\(\) \{/,/^\}/' "$PROJ_BIN")
	[ -n "$spin_def" ] || fail "could not locate spin_do definition in $PROJ_BIN"
	assert_not_contains "$spin_def" "export -f" "spin_do must not use export -f"
	assert_contains "$spin_def" "--show-error" "spin_do must pass --show-error to gum spin"

	helper_script="$sb/helper.sh"
	cat > "$helper_script" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'helper:%s|%s\n' "$1" "$2"
EOF
	chmod +x "$helper_script"

	ext_out=$(env \
		-u DEEPSEEK_API_KEY \
		-u OPENROUTER_API_KEY \
		-u GH_HOST \
		-u QUOTA_HTTP_TOKEN \
		-u QUOTA_ALLOWED_HOSTS \
		PATH="$sb/bin:$PATH" \
		HOME="$sb/home" \
		CODEX_HOME="$sb/home/.codex" \
		CLAUDE_CONFIG_DIR="$sb/home/.claude" \
		PI_CODING_AGENT_DIR="$sb/home/.pi/agent" \
		GH_CONFIG_DIR="$sb/home/.config/gh" \
		QUOTA_STATE="$sb/quota-state" \
		PROJ_ROOT="$sb/projects" \
		PROJ_STATE="$sb/state" \
		PROJ_CACHE="$sb/cache" \
		PROJ_SOURCES_FILE="$sb/state/sources.tsv" \
		PROJ_MANIFEST="$sb/state/installed.tsv" \
		ORCA_BOTS_DIR="$sb/orca-bots" \
		KB_ROOT="$sb/kb" \
		GIT_ALLOW_PROTOCOL=file \
		GIT_TERMINAL_PROMPT=0 \
		GIT_CONFIG_NOSYSTEM=1 \
		GIT_CONFIG_GLOBAL="${TEST_GITCONFIG_OVERRIDE:-$TEST_GITCONFIG}" \
		PROJ_TEST_SB="$sb" \
		bash -euo pipefail -c '
			PROJ_DIR="$1"
			source "$PROJ_DIR/lib.sh"
			eval "$2"
			spin_do "External bash -c" bash -c '\''printf "ext:%s|%s\n" "$1" "$2"'\'' _ "a b; echo nope" '\''$HOME `id` --flag'\''
			spin_do "-dash-leading-title" bash -c '\''printf "dash:%s\n" "ok"'\''
			spin_do "Helper script" bash "$3" "space arg" "quote'\''test"
			parent_only_fn() { echo "leaked"; }
			export -f parent_only_fn
			rc_leak=0
			spin_do "Verify BASH_FUNC stripped" parent_only_fn 2>"$4/leak.err" || rc_leak=$?
			printf "leak_rc=%s\n" "$rc_leak"
			rc_fail=0
			spin_do "Failing cmd" bash -c '\''echo "diag-stderr-42" >&2; exit 42'\'' 2>"$4/fail42.err" || rc_fail=$?
			printf "fail_rc=%s\n" "$rc_fail"
			rc_empty1=0
			spin_do "Empty cmd" 2>"$4/empty1.err" || rc_empty1=$?
			printf "empty1_rc=%s\n" "$rc_empty1"
			rc_empty2=0
			spin_do "Empty str" "" 2>"$4/empty2.err" || rc_empty2=$?
			printf "empty2_rc=%s\n" "$rc_empty2"
			rc_nodir=0
			(PROJ_DIR="" spin_do "Empty dir" true) 2>"$4/nodir.err" || rc_nodir=$?
			printf "nodir_rc=%s\n" "$rc_nodir"
		' _ "$PROJ_DIR" "$spin_def" "$helper_script" "$sb" 2>"$sb/ext.err") || fail "direct spin_do tests failed: $(cat "$sb/ext.err")"

	assert_eq "$(cat "$sb/ext.err")" "" "external spin_do commands should emit zero stderr"
	assert_contains "$ext_out" 'ext:a b; echo nope|$HOME `id` --flag' "spin_do must preserve special-character arguments verbatim"
	assert_contains "$ext_out" "dash:ok" "spin_do must handle dash-leading titles via --title=..."
	assert_contains "$ext_out" "helper:space arg|quote'test" "spin_do must execute external helper scripts without export -f errors"
	assert_eq "$(printf '%s\n' "$ext_out" | awk -F= '$1=="leak_rc"{print $2}')" "127" "mock gum must strip BASH_FUNC_* so export -f cannot satisfy child calls"
	assert_not_contains "$ext_out" "leaked" "exported parent-only function must not run in stripped gum spin child"
	assert_contains "$ext_out" "fail_rc=42" "spin_do must propagate exact non-zero exit code"
	assert_contains "$(cat "$sb/fail42.err")" "diag-stderr-42" "spin_do must propagate stderr diagnostics on failure"
	assert_contains "$ext_out" "empty1_rc=1" "spin_do with missing command must return non-zero"
	assert_contains "$(cat "$sb/empty1.err")" "spin_do: missing command" "spin_do missing command must emit diagnostic"
	assert_contains "$ext_out" "empty2_rc=1" "spin_do with empty command must return non-zero"
	assert_contains "$(cat "$sb/empty2.err")" "spin_do: missing command" "spin_do empty command must emit diagnostic"
	assert_contains "$ext_out" "nodir_rc=1" "spin_do with empty PROJ_DIR must return non-zero"
	assert_contains "$(cat "$sb/nodir.err")" "missing PROJ_DIR" "spin_do with empty PROJ_DIR must emit diagnostic"

	# 6. Hermetic real-gum PTY smoke test (guarded when real gum is installed)
	if command -v gum >/dev/null 2>&1; then
		local real_sb real_bare
		real_sb=$(make_sandbox)
		mkdir -p "$real_sb/state/presets" "$real_sb/cache/sources" "$real_sb/projects" "$real_sb/home"
		real_bare=$(make_bare_repo "$real_sb" "mattpocock" "skills/pty-skill/SKILL.md" $'---\nname: pty-skill\ndescription: PTY smoke\n---\npty ok')
		printf 'mattpocock\tfile://%s\n' "$real_bare" > "$real_sb/state/sources.tsv"
		"$REAL_PYTHON3" - "$PROJ_DIR" "$spin_def" "$real_sb" "$TEST_GITCONFIG" "$PROJ_TEST_RUN_ID" <<'PY'
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios

proj_dir, spin_def, sb, gitconfig, run_id = sys.argv[1:6]
env = {k: v for k, v in os.environ.items() if not k.startswith("BASH_FUNC_")}
for k in ("DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GH_HOST", "QUOTA_HTTP_TOKEN", "QUOTA_ALLOWED_HOSTS"):
    env.pop(k, None)
env.update({
    "HOME": f"{sb}/home",
    "CODEX_HOME": f"{sb}/home/.codex",
    "CLAUDE_CONFIG_DIR": f"{sb}/home/.claude",
    "PI_CODING_AGENT_DIR": f"{sb}/home/.pi/agent",
    "GH_CONFIG_DIR": f"{sb}/home/.config/gh",
    "QUOTA_STATE": f"{sb}/quota-state",
    "PROJ_ROOT": f"{sb}/projects",
    "PROJ_STATE": f"{sb}/state",
    "PROJ_CACHE": f"{sb}/cache",
    "PROJ_SOURCES_FILE": f"{sb}/state/sources.tsv",
    "PROJ_MANIFEST": f"{sb}/state/installed.tsv",
    "ORCA_BOTS_DIR": f"{sb}/orca-bots",
    "KB_ROOT": f"{sb}/kb",
    "PROJ_TEST_RUN_ID": run_id,
    "GIT_ALLOW_PROTOCOL": "file",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": gitconfig,
    "TERM": "xterm-256color",
})

def run_in_pty(bash_snippet):
    m, s = pty.openpty()
    proc = None
    pgid = None
    try:
        fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
        def set_ctty():
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)
        proc = subprocess.Popen(
            ["bash", "-euo", "pipefail", "-c", bash_snippet, "_", proj_dir, spin_def],
            stdin=s, stdout=s, stderr=s, env=env, start_new_session=True, preexec_fn=set_ctty, close_fds=True,
        )
        pgid = proc.pid
        os.close(s)
        s = -1
        chunks = []
        while True:
            r, _, _ = select.select([m], [], [], 10.0)
            if not r:
                raise AssertionError("real-gum PTY smoke timed out")
            try:
                data = os.read(m, 4096)
            except OSError:
                break
            if not data:
                break
            chunks.append(data)
        return proc.wait(timeout=5), b"".join(chunks).decode("utf-8", "replace")
    finally:
        if s >= 0:
            try:
                os.close(s)
            except OSError:
                pass
        try:
            os.close(m)
        except OSError:
            pass
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        if proc is not None:
            try:
                proc.wait(timeout=5)
            except (subprocess.TimeoutExpired, ChildProcessError):
                pass

rc_ok, out_ok = run_in_pty('PROJ_DIR="$1"; source "$PROJ_DIR/lib.sh"; eval "$2"; spin_do "-Syncing mattpocock..." skill_sync mattpocock')
assert rc_ok == 0, f"real gum spin skill_sync failed (rc={rc_ok}): {out_ok!r}"
assert os.path.isfile(f"{sb}/cache/sources/mattpocock/skills/pty-skill/SKILL.md"), "real gum spin did not populate cache"

rc_err, out_err = run_in_pty('PROJ_DIR="$1"; source "$PROJ_DIR/lib.sh"; eval "$2"; spin_do "-Failing..." bash -c "echo real-gum-stderr-42 >&2; exit 42"')
assert rc_err == 42, f"real gum spin did not propagate exit 42 (got rc={rc_err}): {out_err!r}"
assert "real-gum-stderr-42" in out_err, f"real gum spin --show-error did not surface stderr: {out_err!r}"
PY
	fi
}

test_tui_skills_browse_fzf_frontmatter_skill_override() {
	local sb bare_mp bare_hl out installed_json doctor_json
	sb=$(_make_tui_spin_sandbox)

	bare_mp=$(make_bare_repo "$sb" "mattpocock" "skills/tdd/SKILL.md" $'---\nname: tdd\ndescription: Legit TDD\n---\nlegit tdd v1')
	bare_hl=$(make_bare_repo "$sb" "humanlayer" "plugins/dev/skills/folder-alias/SKILL.md" $'---\r\nname: "aliased-skill"\r\ndescription: "Aliased frontmatter skill"\r\n---\r\naliased body v1')
	add_skill_commit "$sb" "$bare_hl" "skills/raw-fallback/SKILL.md" $'---\ndescription: Raw fallback skill\n---\nfallback body' "add raw-fallback"

	# Add adversarial frontmatter aliases and delimiter-bearing paths/categories targeting pre-installed 'tdd'
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-tab-name/SKILL.md" $'---\nname: "tdd\\tignored"\ndescription: Malicious tab alias\n---\nevil tab body' "add evil tab alias"
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-nl-name/SKILL.md" $'---\nname: "tdd\\n/fake/SKILL.md\\troot\\ttdd\\t \\tspoof"\ndescription: Malicious newline alias\n---\nevil nl body' "add evil nl alias"
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-trav-name/SKILL.md" $'---\nname: "../escape"\ndescription: Malicious traversal alias\n---\nevil traversal body' "add evil trav alias"
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-vtab-esc/SKILL.md" $'---\nname: "tdd\\v"\ndescription: Escaped vertical tab alias\n---\nesc vtab body' "add evil escaped vtab alias"
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-unk-esc/SKILL.md" $'---\nname: "tdd\\q"\ndescription: Unknown backslash escape alias\n---\nunk esc body' "add evil unknown esc alias"
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-folded-imm/SKILL.md" $'---\nname: tdd\n  continued\ndescription: Folded immediate multiline name\n---\nfolded imm body' "add evil folded imm"
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-folded-blank/SKILL.md" $'---\nname: tdd\n\n  continued\ndescription: Folded blank-line multiline name\n---\nfolded blank body' "add evil folded blank"
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/evil-dup-name/SKILL.md" $'---\nname: "tdd\\tignored"\nname: safe-second\ndescription: Duplicate name keys\n---\ndup name body' "add evil dup name"
	local delim_work
	delim_work=$(mktemp -d "$sb/delim-work-XXXXXX")
	git clone --quiet "$bare_hl" "$delim_work"
	mkdir -p "$delim_work/cat"$'\t'"tdd/evil-cat-tab" "$delim_work/cat"$'\n'"tdd/evil-cat-nl"
	mkdir -p "$delim_work/plugins/dev/skills/evil-vtab-raw" "$delim_work/plugins/dev/skills/evil-cr-raw" "$delim_work/plugins/dev/skills/evil-ff-raw" "$delim_work/plugins/dev/skills/evil-ls-raw"
	printf '%s\n' "---" "name: evil-cat-tab" "description: Tab category" "---" "evil cat tab" > "$delim_work/cat"$'\t'"tdd/evil-cat-tab/SKILL.md"
	printf '%s\n' "---" "name: evil-cat-nl" "description: Newline category" "---" "evil cat nl" > "$delim_work/cat"$'\n'"tdd/evil-cat-nl/SKILL.md"
	"$REAL_PYTHON3" - "$delim_work/plugins/dev/skills" <<'PY'
import os, sys
base = sys.argv[1]
cases = {
    "evil-vtab-raw": "---\nname: tdd\x0bignored\ndescription: Raw vtab\n---\nraw vtab body\n",
    "evil-cr-raw": "---\nname: tdd\rignored\ndescription: Raw CR\n---\nraw cr body\n",
    "evil-ff-raw": "---\nname: tdd\x0cignored\ndescription: Raw FF\n---\nraw ff body\n",
    "evil-ls-raw": "---\nname: tdd\u2028ignored\ndescription: Raw LS\n---\nraw ls body\n",
}
for d, content in cases.items():
    with open(os.path.join(base, d, "SKILL.md"), "wb") as fh:
        fh.write(content.encode("utf-8"))
PY
	git -C "$delim_work" add -A
	git -C "$delim_work" commit -m "add delimiter category and raw control-char fixtures" >/dev/null 2>&1
	git -C "$delim_work" push origin main >/dev/null 2>&1
	rm -rf "$delim_work"

	printf 'mattpocock\tfile://%s\nhumanlayer\tfile://%s\n' "$bare_mp" "$bare_hl" > "$sb/state/sources.tsv"
	printf 'aliased-skill\n' > "$sb/state/presets/humanlayer.txt"

	# Pre-install legitimate 'tdd' skill from mattpocock so we can prove adversarial rows never overwrite it
	run_proj "$sb" skill sync mattpocock >/dev/null
	run_proj "$sb" skill install mattpocock tdd --scope user >/dev/null
	cp -a "$sb/home/.agents/skills" "$sb/snap-skills-before"
	cp -a "$sb/state/installed.tsv" "$sb/snap-manifest-before"

	# Verify producer (skill_list_rows) filters out all malformed frontmatter aliases and delimiter paths/categories
	run_proj "$sb" skill sync humanlayer >/dev/null
	local raw_rows json_rows bad_skill bad_out bad_rc
	raw_rows=$(run_proj "$sb" skill list humanlayer)
	for bad_skill in evil-tab-name evil-nl-name evil-trav-name evil-cat-tab evil-cat-nl evil-vtab-raw evil-cr-raw evil-ff-raw evil-ls-raw evil-vtab-esc evil-unk-esc evil-folded-imm evil-folded-blank evil-dup-name tddv tddq safe-second; do
		assert_not_contains "$raw_rows" "$bad_skill" "skill_list_rows must reject malformed skill '$bad_skill'"
	done
	local row_line row_tabs
	while IFS= read -r row_line; do
		[ -n "$row_line" ] || continue
		row_tabs=$(printf '%s' "$row_line" | LC_ALL=C tr -cd '\t' | wc -c | tr -d ' ')
		assert_eq "$row_tabs" "4" "every skill_list_rows TSV line must have exactly 4 tabs: $row_line"
	done <<< "$raw_rows"
	json_rows=$(run_proj "$sb" skill list humanlayer --json)
	printf '%s' "$json_rows" | jq -e '
		length == 2 and
		any(.[]; .skill == "aliased-skill") and
		any(.[]; .skill == "raw-fallback")
	' >/dev/null || fail "skill list --json should contain only the 2 valid skills: $json_rows"

	# Verify _skill_scan_frontmatter name & find modes plus CLI skill install reject all malformed forms
	# while preserving positive CRLF frontmatter control ('folder-alias' -> 'aliased-skill')
	local hl_cache="$sb/cache/sources/humanlayer"
	local pos_name pos_find
	pos_name=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
		PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
		bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter name "$2" ""' _ "$PROJ_DIR" "$hl_cache/plugins/dev/skills/folder-alias") || fail "_skill_scan_frontmatter name failed on valid CRLF aliased skill"
	assert_eq "$pos_name" "aliased-skill" "positive CRLF frontmatter name must resolve to aliased-skill"
	pos_find=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
		PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
		bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter find "$2" "$3"' _ "$PROJ_DIR" "$hl_cache" "aliased-skill")
	assert_eq "$pos_find" "$hl_cache/plugins/dev/skills/folder-alias" "positive CRLF frontmatter find must resolve folder-alias"

	for bad_skill in evil-tab-name evil-nl-name evil-trav-name evil-vtab-raw evil-cr-raw evil-ff-raw evil-ls-raw evil-vtab-esc evil-unk-esc evil-folded-imm evil-folded-blank evil-dup-name; do
		bad_rc=0
		bad_out=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
			PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
			bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter name "$2" ""' _ "$PROJ_DIR" "$hl_cache/plugins/dev/skills/$bad_skill") || bad_rc=$?
		[ "$bad_rc" -ne 0 ] || fail "_skill_scan_frontmatter name unexpectedly accepted $bad_skill (out=$bad_out)"
		assert_eq "$bad_out" "" "_skill_scan_frontmatter name must emit no stdout on $bad_skill"
	done

	local find_target find_out
	for find_target in tdd tddv tddq safe-second; do
		find_out=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
			PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
			bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter find "$2" "$3"' _ "$PROJ_DIR" "$hl_cache" "$find_target")
		assert_eq "$find_out" "" "_skill_scan_frontmatter find must not match malformed target '$find_target'"
	done

	for bad_skill in tdd tddv tddq safe-second evil-vtab-raw evil-cr-raw evil-ff-raw evil-ls-raw evil-vtab-esc evil-unk-esc evil-folded-imm evil-folded-blank evil-dup-name; do
		if run_proj "$sb" skill install humanlayer "$bad_skill" --scope user >/dev/null 2>&1; then
			fail "CLI skill install must fail closed for '$bad_skill'"
		fi
	done

	# Verify consumer (screen_skills_browse) rejects forged/shifted/tabless/unsafe/malformed fzf selections
	# and leaves pre-installed 'tdd' files and the Manifest completely unchanged byte-for-byte
	local evil_tab_md="$hl_cache/plugins/dev/skills/evil-tab-name/SKILL.md"
	local evil_vtab_raw_md="$hl_cache/plugins/dev/skills/evil-vtab-raw/SKILL.md"
	local evil_vtab_esc_md="$hl_cache/plugins/dev/skills/evil-vtab-esc/SKILL.md"
	local evil_unk_esc_md="$hl_cache/plugins/dev/skills/evil-unk-esc/SKILL.md"
	local evil_folded_imm_md="$hl_cache/plugins/dev/skills/evil-folded-imm/SKILL.md"
	local evil_folded_blank_md="$hl_cache/plugins/dev/skills/evil-folded-blank/SKILL.md"
	local evil_dup_md="$hl_cache/plugins/dev/skills/evil-dup-name/SKILL.md"
	local raw_fb_md="$hl_cache/skills/raw-fallback/SKILL.md"
	printf 'once-file' > "$sb/fzf-mode.txt"
	{
		printf '%s\troot\ttdd\tignored\t \tShifted 6-col row\n' "$evil_tab_md"
		printf '%s\troot\ttdd\t \tForged alias pointing at malformed SKILL.md\n' "$evil_tab_md"
		printf '%s\troot\ttdd\t \tForged alias targeting raw vtab SKILL.md\n' "$evil_vtab_raw_md"
		printf '%s\troot\ttddv\t \tForged alias targeting escaped vtab SKILL.md\n' "$evil_vtab_esc_md"
		printf '%s\troot\ttddq\t \tForged alias targeting unknown esc SKILL.md\n' "$evil_unk_esc_md"
		printf '%s\troot\ttdd\t \tForged alias targeting folded immediate SKILL.md\n' "$evil_folded_imm_md"
		printf '%s\troot\ttdd\t \tForged alias targeting folded blank SKILL.md\n' "$evil_folded_blank_md"
		printf '%s\troot\tsafe-second\t \tForged alias targeting dup name SKILL.md\n' "$evil_dup_md"
		printf '%s\troot\ttdd\t \tForged alias targeting existing skill\n' "$raw_fb_md"
		printf '%s\n' "$raw_fb_md"
		printf '%s\troot\t../escape\t \tUnsafe name\n' "$raw_fb_md"
	} > "$sb/fzf-out.txt"
	printf '%s\n' \
		"Skills" \
		"Browse & install" \
		"humanlayer" \
		"Browse all skills" \
		"user (~/.agents/skills)" \
		"Back" \
		"Quit" > "$sb/gum-script.txt"
	out=$(_run_proj_tui_mock "$sb" 2>"$sb/browse-forged.err") || fail "TUI screen_skills_browse should reject forged rows gracefully: $(cat "$sb/browse-forged.err")"
	assert_contains "$out" "failed: malformed skill selection" "consumer must reject shifted and tabless rows"
	assert_contains "$out" "failed: invalid skill metadata (tdd)" "consumer must reject malformed frontmatter metadata"
	assert_contains "$out" "failed: invalid skill metadata (tddv)" "consumer must reject escaped vtab metadata"
	assert_contains "$out" "failed: invalid skill metadata (tddq)" "consumer must reject unknown escape metadata"
	assert_contains "$out" "failed: invalid skill metadata (safe-second)" "consumer must reject duplicate name metadata"
	assert_contains "$out" "failed: skill name mismatch (tdd)" "consumer must reject forged col-3 identity mismatch"
	assert_contains "$out" "failed: invalid skill name" "consumer must reject unsafe col-3 name"
	diff -r --no-dereference "$sb/snap-skills-before" "$sb/home/.agents/skills" >/dev/null || fail "installed skills directory changed after forged/malformed rows"
	cmp -s "$sb/snap-manifest-before" "$sb/state/installed.tsv" || fail "Manifest changed byte-for-byte after forged/malformed rows"
	[ ! -e "$sb/home/.agents/skills/raw-fallback" ] || fail "forged/tabless rows must not install raw-fallback"

	# Verify legitimate aliased skill + valid 5-column empty-col-3 basename fallback still install cleanly
	printf 'skills-alias-and-fallback' > "$sb/fzf-mode.txt"
	printf '%s\n' \
		"Skills" \
		"Browse & install" \
		"humanlayer" \
		"Browse all skills" \
		"user (~/.agents/skills)" \
		"Back" \
		"Quit" > "$sb/gum-script.txt"

	out=$(_run_proj_tui_mock "$sb" 2>"$sb/browse.err") || fail "TUI screen_skills_browse failed: $(cat "$sb/browse.err")"

	# Verify fzf received real TSV rows with frontmatter alias in column 3 and zero adversarial rows
	assert_contains "$(cat "$sb/fzf-last-stdin.txt")" $'folder-alias/SKILL.md\troot\taliased-skill\t' "fzf must receive frontmatter alias in column 3"
	assert_not_contains "$(cat "$sb/fzf-last-stdin.txt")" "evil-tab-name" "fzf must not receive malformed tab-alias rows"
	assert_not_contains "$(cat "$sb/fzf-last-stdin.txt")" "evil-vtab-raw" "fzf must not receive raw vtab rows"
	assert_not_contains "$(cat "$sb/fzf-last-stdin.txt")" "evil-folded-imm" "fzf must not receive folded multiline name rows"

	# Verify aliased skill installed under frontmatter name (NOT raw folder basename)
	[ -f "$sb/home/.agents/skills/aliased-skill/SKILL.md" ] || fail "aliased-skill was not installed under frontmatter name override"
	[ ! -e "$sb/home/.agents/skills/folder-alias" ] || fail "folder-alias directory should not exist when frontmatter name override is present"
	assert_contains "$out" "installed: aliased-skill (user)" "TUI output should report frontmatter alias name"

	# Verify valid 5-column row with empty column 3 falls back to basename(skilldir)
	[ -f "$sb/home/.agents/skills/raw-fallback/SKILL.md" ] || fail "empty column-3 row did not fall back to basename(skilldir)"
	assert_contains "$out" "installed: raw-fallback (user)" "TUI output should report basename fallback name"
	cmp -s "$sb/snap-skills-before/tdd/SKILL.md" "$sb/home/.agents/skills/tdd/SKILL.md" || fail "pre-installed tdd SKILL.md changed byte-for-byte"

	installed_json=$(run_proj "$sb" skill installed --json)
	printf '%s' "$installed_json" | jq -e '
		length == 3 and
		any(.[]; .skill == "tdd" and .source == "mattpocock" and .scope == "user" and .status == "current") and
		any(.[]; .skill == "aliased-skill" and .source == "humanlayer" and .scope == "user" and .status == "current" and (.sha | length > 0)) and
		any(.[]; .skill == "raw-fallback" and .source == "humanlayer" and .scope == "user" and .status == "current") and
		(any(.[]; .skill == "folder-alias") | not)
	' >/dev/null || fail "manifest entries mismatch after TUI fzf install: $installed_json"

	doctor_json=$(run_proj "$sb" skill doctor --json)
	printf '%s' "$doctor_json" | jq -e 'length == 0' >/dev/null || fail "skill doctor should be clean after TUI fzf install: $doctor_json"

	# Verify TUI Skills -> Upgrade installed syncs all sources via spin_do and upgrades aliased skill
	add_skill_commit "$sb" "$bare_hl" "plugins/dev/skills/folder-alias/SKILL.md" $'---\r\nname: "aliased-skill"\r\ndescription: "Aliased frontmatter skill"\r\n---\r\naliased body v2' "bump aliased-skill"
	printf '%s\n' "Skills" "Upgrade installed" "Back" "Quit" > "$sb/gum-script.txt"
	out=$(_run_proj_tui_mock "$sb" 2>"$sb/upgrade.err") || fail "TUI Skills -> Upgrade installed failed: $(cat "$sb/upgrade.err")"
	assert_contains "$out" "upgraded: aliased-skill" "TUI Upgrade installed should upgrade aliased-skill"
	assert_contains "$(cat "$sb/home/.agents/skills/aliased-skill/SKILL.md")" "aliased body v2" "upgraded aliased-skill should contain v2"
	assert_contains "$(cat "$sb/gum-events.log")" "skill_sync mattpocock" "Upgrade installed must sync mattpocock via spin_do"
	assert_contains "$(cat "$sb/gum-events.log")" "skill_sync humanlayer" "Upgrade installed must sync humanlayer via spin_do"
}

test_frontmatter_trailing_tabs_and_horizontal_ws() {
	local sb bare_mp bare_tab work_dir tab_cache out json_out doctor_json
	sb=$(make_sandbox)
	mkdir -p "$sb/state/presets" "$sb/cache/sources" "$sb/projects" "$sb/home"

	bare_mp=$(make_bare_repo "$sb" "mattpocock" "skills/mp-ok/SKILL.md" $'---\nname: mp-ok\ndescription: MP ok\n---\nmp ok')
	bare_tab=$(make_bare_repo "$sb" "tabsrc" "README.md" "tabsrc seed")

	work_dir=$(mktemp -d "$sb/tab-work-XXXXXX")
	git clone --quiet "$bare_tab" "$work_dir"
	"$REAL_PYTHON3" - "$work_dir/plugins/dev/skills" <<'PY'
import os, sys

base = sys.argv[1]
files = {
    # Positive cases: trailing tabs on opening/closing fences and outside scalar
    "old-folder": "---\t\nname: preferred-alias\n---\t\npreferred body\n",
    "dots-folder": "---\t\nname: dots-alias\n...\t\ndots body\n",
    "tab-lead-dir": "---\nname:\tlead-tab-alias\n---\nlead tab body\n",
    "tab-trail-dir": "---\nname: trail-tab-alias\t\n---\ntrail tab body\n",
    "tab-comment-dir": "---\nname: tab-comment-alias\t# tab\tcomment\n---\ntab comment body\n",
    "tab-dq-comment-dir": "---\nname: \"quoted-tab-comment\"\t# comment\n---\nquoted tab comment body\n",
    "tab-sq-comment-dir": "---\nname: 'squoted-tab-comment'\t# comment\n---\nsquoted tab comment body\n",
    # Negative cases: raw tabs inside scalars or invalid trailing syntax
    "bad-dq-raw-tab": "---\nname: \"victim\tinjected\"\n---\nbad dq raw tab\n",
    "bad-sq-raw-tab": "---\nname: 'victim\tinjected'\n---\nbad sq raw tab\n",
    "bad-plain-raw-tab": "---\nname: victim\tinjected\n---\nbad plain raw tab\n",
    "bad-dq-nospace-hash": "---\nname: \"alias\"#nospace\n---\nbad dq nospace\n",
    "bad-sq-nospace-hash": "---\nname: 'alias'#nospace\n---\nbad sq nospace\n",
}
for folder, content in files.items():
    d = os.path.join(base, folder)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "SKILL.md"), "wb") as fh:
        fh.write(content.encode("utf-8"))
PY
	git -C "$work_dir" add -A
	git -C "$work_dir" commit -m "add trailing-tab fence and horizontal ws fixtures" >/dev/null 2>&1
	git -C "$work_dir" push origin main >/dev/null 2>&1
	rm -rf "$work_dir"

	printf 'mattpocock\tfile://%s\ntabsrc\tfile://%s\n' "$bare_mp" "$bare_tab" > "$sb/state/sources.tsv"
	run_proj "$sb" skill sync tabsrc >/dev/null
	tab_cache="$sb/cache/sources/tabsrc"

	local -A pos_cases=(
		["old-folder"]="preferred-alias"
		["dots-folder"]="dots-alias"
		["tab-lead-dir"]="lead-tab-alias"
		["tab-trail-dir"]="trail-tab-alias"
		["tab-comment-dir"]="tab-comment-alias"
		["tab-dq-comment-dir"]="quoted-tab-comment"
		["tab-sq-comment-dir"]="squoted-tab-comment"
	)
	local folder alias got_name got_find
	for folder in "${!pos_cases[@]}"; do
		alias="${pos_cases[$folder]}"
		got_name=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
			PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
			bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter name "$2" ""' _ "$PROJ_DIR" "$tab_cache/plugins/dev/skills/$folder") || fail "_skill_scan_frontmatter name failed for positive case $folder"
		assert_eq "$got_name" "$alias" "_skill_scan_frontmatter name mismatch for $folder"
		got_find=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
			PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
			bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter find "$2" "$3"' _ "$PROJ_DIR" "$tab_cache" "$alias")
		assert_eq "$got_find" "$tab_cache/plugins/dev/skills/$folder" "_skill_scan_frontmatter find mismatch for $alias"
	done

	out=$(run_proj "$sb" skill list tabsrc)
	json_out=$(run_proj "$sb" skill list tabsrc --json)
	printf '%s' "$json_out" | jq -e '
		length == 7 and
		any(.[]; .skill == "preferred-alias") and
		any(.[]; .skill == "dots-alias") and
		any(.[]; .skill == "lead-tab-alias") and
		any(.[]; .skill == "trail-tab-alias") and
		any(.[]; .skill == "tab-comment-alias") and
		any(.[]; .skill == "quoted-tab-comment") and
		any(.[]; .skill == "squoted-tab-comment")
	' >/dev/null || fail "proj skill list tabsrc --json did not return exact 7 positive aliases: $json_out"

	for folder in "${!pos_cases[@]}"; do
		alias="${pos_cases[$folder]}"
		assert_not_contains "$out" $'\t'"$folder"$'\t' "skill list must expose declared alias rather than raw folder $folder"
		run_proj "$sb" skill install tabsrc "$alias" --scope user >/dev/null
		[ -f "$sb/home/.agents/skills/$alias/SKILL.md" ] || fail "proj skill install did not install under declared alias $alias"
		[ ! -e "$sb/home/.agents/skills/$folder" ] || fail "proj skill install unexpectedly fell back to raw folder $folder"
	done

	doctor_json=$(run_proj "$sb" skill doctor --json)
	printf '%s' "$doctor_json" | jq -e 'length == 0' >/dev/null || fail "skill doctor should be clean after trailing-tab installs: $doctor_json"

	local bad_folder bad_rc bad_out bad_name bad_find
	for bad_folder in bad-dq-raw-tab bad-sq-raw-tab bad-plain-raw-tab bad-dq-nospace-hash bad-sq-nospace-hash; do
		bad_rc=0
		bad_out=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
			PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
			bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter name "$2" ""' _ "$PROJ_DIR" "$tab_cache/plugins/dev/skills/$bad_folder") || bad_rc=$?
		[ "$bad_rc" -ne 0 ] || fail "_skill_scan_frontmatter name unexpectedly accepted $bad_folder (out=$bad_out)"
		assert_eq "$bad_out" "" "_skill_scan_frontmatter name must emit empty stdout on $bad_folder"
		assert_not_contains "$out" "$bad_folder" "skill list must omit rejected negative fixture $bad_folder"
		if run_proj "$sb" skill install tabsrc "$bad_folder" --scope user >/dev/null 2>&1; then
			fail "proj skill install must fail closed for raw-folder fallback on $bad_folder"
		fi
	done

	for bad_name in victim alias; do
		bad_find=$(HOME="$sb/home" PROJ_ROOT="$sb/projects" PROJ_STATE="$sb/state" PROJ_CACHE="$sb/cache" \
			PROJ_SOURCES_FILE="$sb/state/sources.tsv" PROJ_MANIFEST="$sb/state/installed.tsv" \
			bash -c 'source "$1/lib.sh"; _skill_scan_frontmatter find "$2" "$3"' _ "$PROJ_DIR" "$tab_cache" "$bad_name")
		assert_eq "$bad_find" "" "_skill_scan_frontmatter find must not match malformed target '$bad_name'"
		assert_not_contains "$out" $'\t'"$bad_name"$'\t' "skill list must not emit truncated name '$bad_name'"
		if run_proj "$sb" skill install tabsrc "$bad_name" --scope user >/dev/null 2>&1; then
			fail "proj skill install must fail closed for malformed target '$bad_name'"
		fi
	done
}

if [ "${1:-}" = "--self-test-abort-teardown" ]; then
	abort_report="${2:?missing report path}"
	abort_port="${3:?missing port}"
	abort_sb=$(make_sandbox)
	PROJ_WEB_START_WAIT_MS=0 run_proj "$abort_sb" web start abort-svc "$abort_port" -- sleep 60 >/dev/null
	daemon_pid=$(run_proj "$abort_sb" web status abort-svc --json | jq -r '.pid')
	[ -n "$daemon_pid" ] && [ "$daemon_pid" != "0" ] || fail "abort self-test failed to launch daemon"
	printf '%s\t%s\t%s\t%s\n' "$PROJ_TEST_RUN_ID" "$daemon_pid" "$abort_sb" "$TEST_TMP_ROOT" > "$abort_report"
	exit 1
fi

# ----------------------------------------------------------------------------
run_test "manifest export determinism, userinfo stripping, portability, and --include-web" test_manifest_export
run_test "manifest apply dry-run zero-mutation, --trust-web-commands, restore, and idempotency" test_manifest_apply_roundtrip_and_dryrun
run_test "manifest apply preservation, upgrades, and --force semantics" test_manifest_apply_preservation_and_force
run_test "manifest apply reports updated vs noop on source cache refresh" test_manifest_apply_source_refresh_tracking
run_test "manifest apply/export reject unsafe paths, control/NUL bytes, and invalid URLs/web secrets" test_manifest_apply_unsafe_paths_and_urls_rejected
run_test "manifest apply redacts raw git diagnostics and rejects credentialed cache origins" test_manifest_apply_redacted_subprocess_diagnostics
run_test "containment checks reject symlinked categories, skill dirs, caches, and snapshot TSVs" test_containment_symlink_escapes
run_test "cache git validation blocks core.worktree, commondir, and dangerous config directives" test_cache_git_worktree_commondir_and_config_guards
run_test "snapshot and bot metadata validation rejects FIFOs, directories, and unreadable files" test_snapshot_and_bot_metadata_regular_file_checks
run_test "bot-sync export/apply allowlist, positive ownership, --adopt, and declaration sources" test_bot_sync_allowlist_and_modes
run_test "bot-sync safety fences against unmarked/repo-owned bots and cross-bot symlinks" test_bot_sync_safety_fences
run_test "bot-sync propagates rsync skill scan failures in --dry-run and real mode" test_bot_sync_scan_error_propagation
run_test "skill doctor emits non-fatal category hygiene warnings without false positives" test_skill_doctor_category_hygiene
run_test "CLI human output, flag ordering, untracked preservation, and help text" test_cli_human_modes_and_flags
run_test "error redaction never leaks rejected URL secrets or web commands" test_error_redaction_no_secret_leaks
run_test "bot-sync enforces strict non-symlink checks and read-only --adopt --dry-run" test_bot_sync_strict_non_symlink_and_adopt_dryrun
run_test "live state preflight, atomic mktemp, and cache .git containment checks" test_live_state_preflight_temp_trap_and_cache_git
run_test "manifest apply sanitizes inherited git env overrides during refresh" test_manifest_apply_sanitized_git_env_overrides
run_test "cache upstream validation blocks rogue remotes, insteadOf rewrites, unsafe merge refs, and detached HEAD" test_cache_upstream_remote_mismatch_and_insteadof_guards
run_test "devcontainer ensure-env.sh creates 0600 .env idempotently and rejects symlinks" test_devcontainer_ensure_env
run_test "devcontainer post-start.sh isolates autostart conflicts without skipping skill or kb setup" test_devcontainer_post_start_isolation
run_test "skill source-remove enforces strict identifier, registry membership, and PROJ_CACHE containment" test_skill_source_remove_containment
run_test "proj web persists/verifies process ownership and blocks signaling unrelated PIDs or port listeners" test_proj_web_lifecycle_ownership_and_port_conflict
run_test "proj web serializes concurrent operations and fails closed on invalid names and symlinks" test_proj_web_concurrency_and_symlink_fences
run_test "proj web supervises daemons across session teardown, crashes with bounded backoff, honors explicit stop, and serializes ensure" test_proj_web_supervision_teardown_and_recovery
run_test "TUI launch banner 5-layer stack, colors, animation, layouts, and fallbacks across real PTYs" test_tui_banner_pty_matrix
run_test "TUI banner restores cursor on SIGINT/SIGTERM and leaves headless CLI zero-delay" test_tui_banner_signal_cursor_restore_and_headless_cli
run_test "proj quota passthrough preserves args, exit codes, and isolates quota state" test_proj_quota_passthrough
run_test "proj web doctor probes supervisor, listener ownership, allowed hosts, /mcp write fence, and redaction" test_proj_web_doctor_probes_and_hygiene
run_test "proj web launcher defeats PR_SET_CHILD_SUBREAPER teardown, enforces socket/peer/env security, and warns when captured" test_proj_web_launcher_subreaper_and_security
run_test "proj web launcher Revision Round 1 fixes: stop-lock race, service 'launcher', delegated kb/quota auth, web.lock+meta commit, deadlines, and exact modes" test_proj_web_launcher_round1_regressions
run_test "proj pr-audit classifies LOW/MEDIUM/HIGH risk, enforces rollback plan, scans leaks, and checks SKILL.md parity" test_proj_pr_audit_risk_and_preflight
run_test "proj_init seeds humanlayer source/preset hermetically and handles nested plugins/ + frontmatter fallback" test_humanlayer_init_presets_and_frontmatter_layout
run_test "proj skill source-add and install-preset validate inputs and install user/project scopes non-interactively" test_headless_skill_source_add_and_install_preset
run_test "proj pr-audit oxlint gate passes, fails deterministically, and records skipped_missing_binary when absent" test_proj_pr_audit_oxlint_gate
run_test "proj self install-skill installs proj-cli and orca-bot-playbook idempotently with clean doctor checks" test_self_install_skill_multi_bundle
run_test "proj bot-team list and render emit valid a..e bundles, scripts, fences, and zero-write --dry-run" test_bot_team_list_and_render_patterns
run_test "proj bot-team render enforces cross-engine, path/symlink, clone-origin, and bot-sync ownership fences" test_bot_team_guards_validation_and_bot_sync_compat
run_test "proj bot-team precheck enforces strict quota allowlist, flock single-flight claim, and contention rollback" test_bot_team_precheck_single_flight_and_quota_allowlist
run_test "proj bot-team render --dry-run performs zero write/create syscalls and never invokes ldconfig or gcc" test_bot_team_dry_run_zero_writes_strace
run_test "TUI spin_do sources lib.sh without export -f, runs skill_sync/proj_fetch_all/web_restart/external cmds, and propagates errors" test_tui_spin_do_sources_lib_and_propagates_errors
run_test "TUI screen_skills_browse passes fzf column-3 frontmatter skill_override with basename fallback and clean upgrade" test_tui_skills_browse_fzf_frontmatter_skill_override
run_test "frontmatter parser accepts trailing tabs on fences and outside name scalars while rejecting raw tabs inside names" test_frontmatter_trailing_tabs_and_horizontal_ws

printf 'All tools/proj tests passed.\n'
