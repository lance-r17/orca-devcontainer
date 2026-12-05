#!/usr/bin/env bash
# Hermetic test suite for tools/proj (manifest export/apply, bot-sync, skill doctor).
set -euo pipefail

PROJ_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
PROJ_BIN="$PROJ_DIR/proj"
unset PROJ_BOT_SYNC_BOTS PROJ_BOT_SYNC_EXCLUDE

TEST_TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/proj-test-XXXXXX")
cleanup() {
	rm -rf "$TEST_TMP_ROOT"
}
trap cleanup EXIT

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
	printf '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n' > "$sb/gitconfig"
	printf '%s\n' "$sb"
}

run_proj() {
	local sb="$1"
	shift
	env \
		HOME="$sb/home" \
		PROJ_ROOT="$sb/projects" \
		PROJ_STATE="$sb/state" \
		PROJ_CACHE="$sb/cache" \
		PROJ_SOURCES_FILE="$sb/state/sources.tsv" \
		PROJ_MANIFEST="$sb/state/installed.tsv" \
		PROJ_WEB_REGISTRY="$sb/state/web.tsv" \
		PROJ_WEB_LOGS="$sb/state/web-logs" \
		ORCA_BOTS_DIR="$sb/orca-bots" \
		KB_ROOT="$sb/kb" \
		GIT_TERMINAL_PROMPT=0 \
		GIT_CONFIG_NOSYSTEM=1 \
		GIT_CONFIG_GLOBAL="$sb/gitconfig" \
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
	GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$sb/gitconfig" git -C "$work" add -A
	GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$sb/gitconfig" git -C "$work" commit -m "init $name" >/dev/null 2>&1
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
	GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$sb/gitconfig" git -C "$work" add -A
	GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$sb/gitconfig" git -C "$work" commit -m "$msg" >/dev/null 2>&1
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
	local sb bare_app bare_root bare_skills m1 m2 out1 out2
	sb=$(make_sandbox)
	bare_app=$(make_bare_repo "$sb" "app-alpha" "README.md" "alpha")
	bare_root=$(make_bare_repo "$sb" "root-tool" "README.md" "root")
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
	# Use credentialed URL on origin to verify scrubbing without hitting network.
	git -C "$sb/projects/work/app-alpha" remote set-url origin "https://user:secretpass@github.com/example/app-alpha.git"
	git clone "$bare_root" "$sb/projects/root-tool" >/dev/null 2>&1
	git -C "$sb/projects/root-tool" remote set-url origin "https://x-access-token:tokroot@github.com/example/root-tool.git"
	git init -b main "$sb/projects/experiments/no-remote" >/dev/null 2>&1
	printf 'TOP_SECRET=should_never_export\n' > "$sb/projects/work/app-alpha/.env"

	mkdir -p "$sb/state"
	printf 'mattpocock\thttps://fake_token_123@github.com/mattpocock/skills.git\n' > "$sb/state/sources.tsv"
	printf 'demo-skills\t%s\n' "$bare_skills" >> "$sb/state/sources.tsv"
	run_proj "$sb" skill sync demo-skills >/dev/null
	run_proj "$sb" skill install demo-skills alpha-skill --scope user >/dev/null
	run_proj "$sb" skill install demo-skills beta-skill --scope project --project work/app-alpha >/dev/null
	run_proj "$sb" skill install demo-skills alpha-skill --scope project --project root-tool >/dev/null

	printf 'docs-site\t8080\tAPI_KEY=websecret1 --token=websecret2 https://u:p@example.com/hook PORT=8080 python3 -m http.server 8080\n' > "$sb/state/web.tsv"

	m1="$sb/manifest-1"
	m2="$sb/manifest-2"
	out1=$(run_proj "$sb" manifest export "$m1" --json)
	printf '%s' "$out1" | jq -e '.include_web == false and .counts.projects == 2 and .counts.skills_sources == 2 and .counts.skills_installed == 3' >/dev/null
	[ ! -e "$m1/web.tsv" ] || fail "web.tsv should not be created without --include-web"

	local warnings
	warnings=$(printf '%s' "$out1" | jq -r '.warnings | join("\n")')
	assert_contains "$warnings" "experiments/no-remote" "export warns on repo without origin"

	# Verify credential scrubbing and no .env leakage
	assert_file_not_contains "$m1/projects.tsv" "secretpass" "projects.tsv scrubs pass"
	assert_file_not_contains "$m1/projects.tsv" "tokroot" "projects.tsv scrubs token"
	assert_file_not_contains "$m1/projects.tsv" "should_never_export" "projects.tsv does not leak .env"
	assert_file_not_contains "$m1/skills-sources.tsv" "fake_token_123" "skills-sources.tsv scrubs token"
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

	# Verify determinism + --include-web scrubbing
	out2=$(run_proj "$sb" manifest export "$m2" --include-web --json)
	printf '%s' "$out2" | jq -e '.include_web == true and .counts.web == 1' >/dev/null
	cmp -s "$m1/projects.tsv" "$m2/projects.tsv" || fail "projects.tsv is not deterministic"
	cmp -s "$m1/skills-sources.tsv" "$m2/skills-sources.tsv" || fail "skills-sources.tsv is not deterministic"
	cmp -s "$m1/skills-installed.tsv" "$m2/skills-installed.tsv" || fail "skills-installed.tsv is not deterministic"
	assert_file_not_contains "$m2/web.tsv" "websecret1" "web.tsv scrubs env secret"
	assert_file_not_contains "$m2/web.tsv" "websecret2" "web.tsv scrubs flag token"
	assert_file_not_contains "$m2/web.tsv" "u:p@" "web.tsv scrubs URL creds"
	assert_contains "$(cat "$m2/web.tsv")" "API_KEY=<redacted>" "web.tsv redacts API_KEY"
	assert_contains "$(cat "$m2/web.tsv")" "PORT=8080 python3 -m http.server 8080" "web.tsv preserves safe args"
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

	# Fresh sandbox dry-run MUST make zero filesystem mutations
	dry_out=$(run_proj "$sb_dst" manifest apply "$mdir" --dry-run --include-web --json)
	printf '%s' "$dry_out" | jq -e '.dry_run == true and .noop == false and .applied_changes == 0 and .planned_changes == 8 and (.errors | length == 0)' >/dev/null
	[ ! -e "$sb_dst/state" ] || fail "dry-run must not create PROJ_STATE"
	[ ! -e "$sb_dst/projects" ] || fail "dry-run must not create PROJ_ROOT"
	[ ! -e "$sb_dst/cache" ] || fail "dry-run must not create PROJ_CACHE"
	[ ! -e "$sb_dst/home/.agents" ] || fail "dry-run must not create ~/.agents"

	# Real apply restores everything cleanly
	apply_out=$(run_proj "$sb_dst" manifest apply "$mdir" --include-web --json)
	printf '%s' "$apply_out" | jq -e '.dry_run == false and .noop == false and .applied_changes == 8 and (.errors | length == 0)' >/dev/null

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
	noop_out=$(run_proj "$sb_dst" manifest apply "$mdir" --include-web --json)
	printf '%s' "$noop_out" | jq -e '.noop == true and .planned_changes == 0 and .applied_changes == 0 and (.errors | length == 0)' >/dev/null
}

# ----------------------------------------------------------------------------
test_manifest_apply_preservation_and_force() {
	local sb bare_repo bare_src bare_alt mdir out
	sb=$(make_sandbox)
	bare_repo=$(make_bare_repo "$sb" "app-dirty" "README.md" "clean")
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
	printf 'src-main\t%s\n' "$bare_src" > "$sb/state/sources.tsv"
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
	printf 'src-main\t%s\n' "$bare_alt" > "$mdir/skills-sources.tsv"
	printf 'app\t4000\tnode new.js\n' > "$mdir/web.tsv"

	out=$(run_proj "$sb" manifest apply "$mdir" --include-web --json)
	printf '%s' "$out" | jq -e '.sources[0].action == "skip" and .skills[0].action == "noop" and .web[0].action == "skip"' >/dev/null
	assert_contains "$(cat "$sb/home/.agents/skills/my-skill/SKILL.md")" "local-tweak" "local edit preserved without --force"
	assert_contains "$(cat "$sb/state/web.tsv")" "node old.js" "web config preserved without --force"

	# Now apply with --force
	out=$(run_proj "$sb" manifest apply "$mdir" --include-web --force --json)
	printf '%s' "$out" | jq -e '.sources[0].action == "update" and .skills[0].action == "reinstall" and .web[0].action == "update"' >/dev/null
	assert_contains "$(cat "$sb/home/.agents/skills/my-skill/SKILL.md")" "alt-version" "--force reinstalls skill from updated source"
	assert_contains "$(cat "$sb/state/web.tsv")" "node new.js" "--force updates web entry"
	assert_contains "$(cat "$sb/projects/work/app-dirty/README.md")" "dirty-edit" "dirty worktree preserved even with --force"
	[ -f "$sb/projects/work/app-dirty/LOCAL.txt" ] || fail "untracked file preserved even with --force"
	assert_eq "$(git -C "$sb/projects/work/app-dirty" remote get-url custom-upstream)" "$bare_repo" "custom remote preserved"
}

# ----------------------------------------------------------------------------
test_manifest_apply_unsafe_paths_rejected() {
	local sb mdir
	sb=$(make_sandbox)
	mdir="$sb/bad-manifest"
	mkdir -p "$mdir"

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

	# 4. Unsafe control character (\r) in skills-sources.tsv
	printf 'good\thttps://github.com/example/skills.git\r\n' > "$mdir/skills-sources.tsv"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for CR control char in skills-sources.tsv"
	fi

	# 5. NUL byte in skills-sources.tsv
	printf 'good\thttps://github.com/example/\0skills.git\n' > "$mdir/skills-sources.tsv"
	if run_proj "$sb" manifest apply "$mdir" --json >/dev/null 2>&1; then
		fail "expected rejection for NUL byte in skills-sources.tsv"
	fi
}

# ----------------------------------------------------------------------------
test_bot_sync_allowlist_and_modes() {
	local sb backup out
	sb=$(make_sandbox)
	backup="$sb/backup"
	mkdir -p "$backup"

	# Seed live bot with allowlisted and forbidden files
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

	# Dry-run export creates nothing
	out=$(run_proj "$sb" bot-sync export "$backup" --bots env-bot --dry-run --json)
	printf '%s' "$out" | jq -e '.mode == "export" and .dry_run == true and .noop == false and .synced == ["env-bot"]' >/dev/null
	[ ! -e "$backup/bots" ] || fail "bot-sync export --dry-run must not create backup/bots"

	# Export via subcommand
	out=$(run_proj "$sb" bot-sync export "$backup" --bots env-bot --json)
	printf '%s' "$out" | jq -e '.mode == "export" and .dry_run == false and .synced == ["env-bot"] and .applied_changes == 1' >/dev/null
	[ -f "$backup/bots/env-bot/SOUL.md" ] || fail "SOUL.md not exported"
	[ -f "$backup/bots/env-bot/skills/helper/SKILL.md" ] || fail "skills/ not exported"
	[ ! -e "$backup/bots/env-bot/skills/.env" ] || fail ".env must not be exported"
	[ ! -e "$backup/bots/env-bot/skills/cert.key" ] || fail "*.key must not be exported"
	[ ! -e "$backup/bots/env-bot/skills/.git" ] || fail ".git must not be exported"
	[ ! -e "$backup/bots/env-bot/AGENTS.md" ] || fail "AGENTS.md must not be exported"
	[ ! -e "$backup/bots/env-bot/CLAUDE.md" ] || fail "CLAUDE.md must not be exported"
	[ ! -e "$backup/bots/env-bot/bot.json" ] || fail "bot.json must not be exported"
	[ ! -e "$backup/bots/env-bot/MEMORY.md" ] || fail "MEMORY.md must not be exported"
	[ ! -e "$backup/bots/env-bot/memory" ] || fail "memory/ must not be exported"

	# Idempotent dry-run after export
	out=$(run_proj "$sb" bot-sync "$backup" --mode export --bots env-bot --dry-run --json)
	printf '%s' "$out" | jq -e '.noop == true and .unchanged == ["env-bot"]' >/dev/null

	# Mutate live SOUL.md and skills/, add protected files in live bot, test apply via bots.tsv
	printf '# Modified Local Soul\n' > "$sb/orca-bots/env-bot/SOUL.md"
	printf 'stale\n' > "$sb/orca-bots/env-bot/skills/stale.md"
	printf 'env-bot\tEnvironment manager\n' > "$backup/bots.tsv"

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
	mkdir -p "$backup/bots" "$sb/orca-bots" "$outside"
	printf 'outside secret\n' > "$outside/SOUL.md"

	# 1. Valid bot (should sync)
	mkdir -p "$backup/bots/env-bot"
	printf '# Env Bot\n' > "$backup/bots/env-bot/SOUL.md"

	# 2. Glob excluded bots (--exclude, env, exclude.txt)
	mkdir -p "$backup/bots/repo-alpha" "$backup/bots/repo-beta" "$backup/bots/ignored-bot"
	printf '# Repo Alpha\n' > "$backup/bots/repo-alpha/SOUL.md"
	printf '# Repo Beta\n' > "$backup/bots/repo-beta/SOUL.md"
	printf '# Ignored\n' > "$backup/bots/ignored-bot/SOUL.md"
	printf 'ignored-*\n' > "$backup/bots/exclude.txt"

	# 3. Marker file (.repo-managed / .proj-bot-ignore)
	mkdir -p "$backup/bots/marker-bot" "$sb/orca-bots/dst-marker-bot"
	printf '# Marker Bot\n' > "$backup/bots/marker-bot/SOUL.md"
	touch "$backup/bots/marker-bot/.repo-managed"
	mkdir -p "$backup/bots/dst-marker-bot"
	printf '# Dst Marker Bot\n' > "$backup/bots/dst-marker-bot/SOUL.md"
	touch "$sb/orca-bots/dst-marker-bot/.proj-bot-ignore"

	# 4. SOUL.md provenance markers
	mkdir -p "$backup/bots/soul-hdr-bot" "$backup/bots/soul-kv-bot"
	printf '<!-- repo-managed -->\n# Managed\n' > "$backup/bots/soul-hdr-bot/SOUL.md"
	printf 'repo_managed: true\n# Managed\n' > "$backup/bots/soul-kv-bot/SOUL.md"

	# 5. bot.json metadata markers
	mkdir -p "$backup/bots/json-flag-bot" "$sb/orca-bots/json-owner-bot" "$backup/bots/json-owner-bot"
	printf '# Json Flag\n' > "$backup/bots/json-flag-bot/SOUL.md"
	printf '{"repo_managed": true}\n' > "$backup/bots/json-flag-bot/bot.json"
	printf '# Json Owner\n' > "$backup/bots/json-owner-bot/SOUL.md"
	printf '{"managed_by": "repo-sync"}\n' > "$sb/orca-bots/json-owner-bot/bot.json"

	# 6. Symlink escapes (dir, SOUL.md, nested skills/, broken symlink)
	ln -s "$outside" "$backup/bots/sym-dir-bot"
	mkdir -p "$backup/bots/sym-soul-bot"
	ln -s "$outside/SOUL.md" "$backup/bots/sym-soul-bot/SOUL.md"
	mkdir -p "$backup/bots/sym-skill-bot/skills"
	ln -s "$outside/SOUL.md" "$backup/bots/sym-skill-bot/skills/escape.md"
	mkdir -p "$backup/bots/sym-dst-bot" "$sb/orca-bots/sym-dst-bot"
	printf '# Safe Source\n' > "$backup/bots/sym-dst-bot/SOUL.md"
	ln -s "$outside/SOUL.md" "$sb/orca-bots/sym-dst-bot/SOUL.md"

	out=$(PROJ_BOT_SYNC_EXCLUDE="repo-beta" run_proj "$sb" bot-sync apply "$backup" \
		--bots "env-bot,repo-alpha,repo-beta,ignored-bot,marker-bot,dst-marker-bot,soul-hdr-bot,soul-kv-bot,json-flag-bot,json-owner-bot,sym-dir-bot,sym-soul-bot,sym-skill-bot,sym-dst-bot" \
		--exclude "repo-a*" --json)

	printf '%s' "$out" | jq -e '
		.synced == ["env-bot"] and
		(.refused | length == 13) and
		(.errors | length == 0)
	' >/dev/null

	[ -f "$sb/orca-bots/env-bot/SOUL.md" ] || fail "valid env-bot should sync"
	[ ! -e "$sb/orca-bots/repo-alpha" ] || fail "repo-alpha should be refused"
	[ ! -e "$sb/orca-bots/repo-beta" ] || fail "repo-beta should be refused"
	[ ! -e "$sb/orca-bots/ignored-bot" ] || fail "ignored-bot should be refused"
	[ ! -e "$sb/orca-bots/marker-bot" ] || fail "marker-bot should be refused"
	[ ! -e "$sb/orca-bots/dst-marker-bot/SOUL.md" ] || fail "dst-marker-bot should not be overwritten"
	[ ! -e "$sb/orca-bots/soul-hdr-bot" ] || fail "soul-hdr-bot should be refused"
	[ ! -e "$sb/orca-bots/soul-kv-bot" ] || fail "soul-kv-bot should be refused"
	[ ! -e "$sb/orca-bots/json-flag-bot" ] || fail "json-flag-bot should be refused"
	[ ! -e "$sb/orca-bots/json-owner-bot/SOUL.md" ] || fail "json-owner-bot should not be overwritten"
	[ ! -e "$sb/orca-bots/sym-dir-bot" ] || fail "sym-dir-bot should be refused"
	[ ! -e "$sb/orca-bots/sym-soul-bot" ] || fail "sym-soul-bot should be refused"
	[ ! -e "$sb/orca-bots/sym-skill-bot" ] || fail "sym-skill-bot should be refused"
	assert_eq "$(cat "$outside/SOUL.md")" "outside secret" "target symlink escape must not overwrite outside file"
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
	local sb bare_src bare_app mdir out
	sb=$(make_sandbox)
	bare_app=$(make_bare_repo "$sb" "cli-app" "README.md" "cli app")
	bare_src=$(make_bare_repo "$sb" "cli-src" "skills/cli-skill/SKILL.md" "---
name: cli-skill
description: CLI test skill
---
from source")

	mkdir -p "$sb/projects/tools" "$sb/state" "$sb/home/.agents/skills/cli-skill"
	git clone "$bare_app" "$sb/projects/tools/cli-app" >/dev/null 2>&1
	git -C "$sb/projects/tools/cli-app" remote set-url origin "git@github.com:example/cli-app.git"
	printf 'cli-src\t%s\n' "$bare_src" > "$sb/state/sources.tsv"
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
	printf '# Env Bot\n' > "$sb2/orca-bots/env-bot/SOUL.md"
	out=$(run_proj "$sb2" bot-sync --mode export --bots env-bot "$sb2/bot-backup")
	assert_contains "$out" "env-bot: sync [SOUL.md]" "human bot-sync export output"

	if run_proj "$sb2" bot-sync export "$sb2/bot-backup" --mode apply --bots env-bot >/dev/null 2>&1; then
		fail "expected failure on conflicting subcommand and --mode"
	fi

	out=$(run_proj "$sb2" --help)
	assert_contains "$out" "proj manifest export" "help lists manifest export"
	assert_contains "$out" "proj bot-sync" "help lists bot-sync"
}

# ----------------------------------------------------------------------------
run_test "manifest export determinism, scrubbing, portability, and --include-web" test_manifest_export
run_test "manifest apply dry-run zero-mutation, restore, and idempotency" test_manifest_apply_roundtrip_and_dryrun
run_test "manifest apply preservation, upgrades, and --force semantics" test_manifest_apply_preservation_and_force
run_test "manifest apply rejects unsafe paths and control/NUL bytes" test_manifest_apply_unsafe_paths_rejected
run_test "bot-sync export/apply allowlist, modes, and declaration sources" test_bot_sync_allowlist_and_modes
run_test "bot-sync safety fences against repo-owned bots and symlink escapes" test_bot_sync_safety_fences
run_test "skill doctor emits non-fatal category hygiene warnings without false positives" test_skill_doctor_category_hygiene
run_test "CLI human output, flag ordering, untracked preservation, and help text" test_cli_human_modes_and_flags

printf 'All tools/proj tests passed.\n'
