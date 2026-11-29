#!/usr/bin/env bash
# proj — operations layer. Plain bash functions, no UI dependencies.
# Sourced by the `proj` TUI; can also be used directly from scripts:
#   source lib.sh && proj_init && proj_clone mattpocock/skills
#
# State:
#   $PROJ_ROOT                    cloned projects (default /workspaces/projects)
#   $PROJ_CACHE/sources/<name>    cached clones of skill source repos
#   $PROJ_STATE/sources.tsv       name <TAB> git-url
#   $PROJ_STATE/installed.tsv     skill <TAB> source <TAB> scope <TAB> dest-dir <TAB> source-sha-at-install
#     (sha = last commit touching the skill's own directory; empty for legacy rows)

# Exported so subshells spawned by `gum spin -- bash -c ...` inherit them.
export PROJ_ROOT="${PROJ_ROOT:-/workspaces/projects}"
export PROJ_CACHE="${PROJ_CACHE:-$HOME/.cache/proj}"
export PROJ_STATE="${PROJ_STATE:-$HOME/.config/proj}"
export PROJ_SOURCES_FILE="$PROJ_STATE/sources.tsv"
export PROJ_MANIFEST="$PROJ_STATE/installed.tsv"

proj_init() {
	mkdir -p "$PROJ_ROOT" "$PROJ_CACHE/sources" "$PROJ_STATE/presets"
	touch "$PROJ_SOURCES_FILE" "$PROJ_MANIFEST"
	grep -q '^mattpocock	' "$PROJ_SOURCES_FILE" 2>/dev/null || \
		printf 'mattpocock\thttps://github.com/mattpocock/skills.git\n' >> "$PROJ_SOURCES_FILE"
	# seed recommended presets for known sources (user-editable; never overwritten)
	[ -f "$PROJ_STATE/presets/mattpocock.txt" ] || cat > "$PROJ_STATE/presets/mattpocock.txt" <<'EOF'
# Recommended starter set for mattpocock/skills (README guidance).
# One skill name per line; edit freely. Install via:
#   proj → Skills → Browse & install → mattpocock → Install recommended set
setup-matt-pocock-skills
ask-matt
grill-me
grill-with-docs
improve-codebase-architecture
tdd
EOF
	[ -f "$PROJ_STATE/presets/pstack.txt" ] || cat > "$PROJ_STATE/presets/pstack.txt" <<'EOF'
# Recommended starter set for backnotprop/pstack (README "works alone" list,
# plus the teach dependency chain teach → how, why). Edit freely.
# NOTE: pstack's tdd collides with mattpocock's tdd — intentionally skipped.
figure-it-out
interrogate
how
why
unslop
bro
arena
sharpen
reflect
teach
EOF
}

# ---------------------------------------------------------------- projects ---

# proj_categories → category subfolder names (experiments first = safe default).
# A category is any directory directly under $PROJ_ROOT that is not itself a
# git repo; repos cloned at the top level count as category "root".
	proj_categories() {
	local d
	echo "experiments"
	for d in "$PROJ_ROOT"/*/; do
		[ -d "$d" ] || continue
		[ -L "${d%/}" ] && continue   # compat symlinks from proj_move
		[ -d "$d/.git" ] && continue
		[ "$(basename "$d")" = "experiments" ] && continue
		basename "$d"
	done | sort
}

# proj_category_rows → category <TAB> description (experiments first)
# Descriptions for the canonical categories; extra folders get "(custom)".
proj_category_rows() {
	local -A descs=(
		[experiments]="spikes, prototypes, throwaway code"
		[learning]="tutorials, courses, katas, reference clones"
		[oss]="open-source projects you contribute to"
		[personal]="your own serious side projects"
		[tools]="personal tooling, scripts, dotfiles"
		[work]="professional or client repositories"
	)
	local c
	proj_categories | while read -r c; do
		printf '%s\t%s\n' "$c" "${descs[$c]:-(custom category)}"
	done
}

_proj_emit_repo() { # <dir> <category> — epoch-prefixed row for sorting
	local d="$1" cat="$2" name branch dirty url sync last_ts last_rel a b
	name=$(basename "$d")
	if ! git -C "$d" rev-parse --verify HEAD >/dev/null 2>&1; then
		# empty or broken repo (no commits)
		printf '0\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
			"$name" "$cat" "(empty)" "-" "-" "-" "$(git -C "$d" remote get-url origin 2>/dev/null || echo '-')"
		return
	fi
	branch=$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')
	dirty=$(git -C "$d" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
	url=$(git -C "$d" remote get-url origin 2>/dev/null || echo '-')
	sync="-"
	if git -C "$d" rev-parse --abbrev-ref '@{upstream}' >/dev/null 2>&1; then
		read -r a b <<< "$(git -C "$d" rev-list --left-right --count 'HEAD...@{upstream}' 2>/dev/null)"
		sync="↑${a:-0}↓${b:-0}"
	fi
	last_ts=$(git -C "$d" log -1 --format='%ct' 2>/dev/null)
	last_rel=$(git -C "$d" log -1 --format='%cr' 2>/dev/null || echo '-')
	printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
		"${last_ts:-0}" "$name" "$cat" "$branch" "$dirty" "$sync" "$last_rel" "$url"
}

# proj_list → name <TAB> category <TAB> branch <TAB> dirty <TAB> sync <TAB> last-commit <TAB> remote
# sorted by most recent commit first; sync/last-commit use local refs only
# (run a Fetch all to refresh them)
proj_list() {
	local d sub
	{
		for d in "$PROJ_ROOT"/*/; do
			[ -L "${d%/}" ] && continue   # compat symlink from proj_move
			[ -d "$d" ] || continue
			if [ -d "$d/.git" ]; then
				_proj_emit_repo "${d%/}" "root"
			else
				for sub in "$d"*/; do
					[ -L "${sub%/}" ] && continue
					[ -d "$sub/.git" ] || continue
					_proj_emit_repo "${sub%/}" "$(basename "${d%/}")"
				done
			fi
		done
	} | sort -t$'\t' -k1,1 -rn | cut -f2-
}

# proj_fetch_all — fetch every project quietly; prints one line per repo.
# GIT_TERMINAL_PROMPT=0 so a private/unreachable remote fails fast instead
# of hanging on a credential prompt.
proj_fetch_all() {
	local d
	for d in "$PROJ_ROOT"/*/ "$PROJ_ROOT"/*/*/; do
		[ -L "${d%/}" ] && continue
		[ -d "$d/.git" ] || continue
		if GIT_TERMINAL_PROMPT=0 timeout 30 git -C "$d" fetch --all --quiet 2>/dev/null; then
			echo "fetched: $(basename "${d%/}")"
		else
			echo "fetch failed: $(basename "${d%/}")"
		fi
	done
}

# --------------------------------------------------------------- github ---

# gh_repo_from_path <path> → owner/repo parsed from the repo's origin
gh_repo_from_path() {
	local url
	url=$(git -C "$1" remote get-url origin 2>/dev/null) || return 1
	url="${url%.git}"
	echo "${url##*github.com?}"
}

# gh_repo_from_project <category/name> → owner/repo
gh_repo_from_project() {
	gh_repo_from_path "$PROJ_ROOT/$1"
}

# gh_my_repos → nameWithOwner <TAB> description <TAB> lang <TAB> stars <TAB> pushed-date
gh_my_repos() {
	gh repo list --limit 200 --json nameWithOwner,description,primaryLanguage,stargazerCount,pushedAt \
		--jq '.[] | [.nameWithOwner, (.description // "-"), (.primaryLanguage.name // "-"), (.stargazerCount|tostring), (.pushedAt[0:10])] | @tsv'
}

# gh_search_repos <query> → fullName <TAB> description <TAB> lang <TAB> stars
gh_search_repos() {
	gh search repos "$1" --limit 50 --json fullName,description,language,stargazersCount \
		--jq '.[] | [.fullName, (.description // "-"), (.language // "-"), (.stargazersCount|tostring)] | @tsv'
}

# gh_issues <owner/repo> → number <TAB> title <TAB> labels <TAB> created-date
gh_issues() {
	gh issue list --repo "$1" --state open --limit 100 --json number,title,labels,createdAt \
		--jq '.[] | [(.number|tostring), .title, ([.labels[].name] | join(",")), (.createdAt[0:10])] | @tsv'
}

gh_issue_create() { # <owner/repo> <title> <body>
	gh issue create --repo "$1" --title "$2" --body "${3:-}"
}

gh_issue_comment() { # <owner/repo> <number> <body>
	gh issue comment "$2" --repo "$1" --body "$3"
}

gh_issue_close() { # <owner/repo> <number>
	gh issue close "$2" --repo "$1"
}

# proj_clone <category> <owner/name | git-url> — category may be "root"
proj_clone() {
	local category="$1" repo="$2" name dest
	name=$(basename "$repo" .git)
	if [ "$category" = "root" ]; then
		dest="$PROJ_ROOT/$name"
	else
		dest="$PROJ_ROOT/$category/$name"
	fi
	if [ -e "$dest" ]; then
		echo "already exists: $dest" >&2
		return 1
	fi
	mkdir -p "$(dirname "$dest")"
	# route GitHub repos through gh so auth is handled; plain git clone for
	# other hosts (with terminal prompts off, so private repos fail fast
	# instead of hanging on a credential prompt)
	if command -v gh >/dev/null 2>&1 && [[ "$repo" != *//* || "$repo" == *github.com* ]]; then
		gh repo clone "$repo" "$dest"
	else
		GIT_TERMINAL_PROMPT=0 git clone --progress "$repo" "$dest"
	fi
}

# proj_move <category/name> <target-category|"root"> — move a project between
# categories. Rewrites manifest rows for project-scope skills so doctor and
# upgrade keep working. Refuses path escapes and existing targets.
proj_move() {
	local rel="$1" target="$2" src dest name tmp
	src=$(realpath -m "$PROJ_ROOT/$rel")
	case "$src" in
		"$PROJ_ROOT"/*) ;;
		*) echo "refusing to move outside $PROJ_ROOT: $rel" >&2; return 1 ;;
	esac
	[ -d "$src" ] || { echo "no such project: $rel" >&2; return 1; }
	if [ -L "$PROJ_ROOT/$rel" ]; then
		echo "$rel is a compat symlink; move its target instead: $(readlink "$PROJ_ROOT/$rel")" >&2
		return 1
	fi
	name=$(basename "$src")
	if [ "$target" = "root" ]; then
		dest="$PROJ_ROOT/$name"
	else
		dest="$PROJ_ROOT/$target/$name"
	fi
	if [ "$src" = "$dest" ]; then
		echo "already in $target" >&2
		return 1
	fi
	if [ -e "$dest" ]; then
		echo "target exists: $dest" >&2
		return 1
	fi
	mkdir -p "$(dirname "$dest")"
	mv "$src" "$dest"
	# compat symlink at the old path keeps open terminals, Orca sessions and
	# IDE windows working; listings skip it (see the -L guards) and doctor
	# reports it for later cleanup
	ln -s "$dest" "$src"
	# rewrite project-scope manifest rows pointing into the old path
	tmp="$PROJ_MANIFEST.tmp"
	awk -F'\t' -v old="$src/" -v new="$dest/" 'BEGIN{OFS="\t"}
		{ if (index($4, old) == 1) $4 = new substr($4, length(old)+1); print }' \
		"$PROJ_MANIFEST" > "$tmp" && mv "$tmp" "$PROJ_MANIFEST"
}

# proj_delete <name> — refuses anything outside $PROJ_ROOT.
# A symlink (compat link left by proj_move) is removed as a link: the real
# repo at its target is never touched.
proj_delete() {
	local dest
	if [ -L "$PROJ_ROOT/$1" ]; then
		rm -f "$PROJ_ROOT/$1"
		return 0
	fi
	dest=$(realpath -m "$PROJ_ROOT/$1")
	case "$dest" in
		"$PROJ_ROOT"/*) rm -rf "$dest" ;;
		*) echo "refusing to delete outside $PROJ_ROOT: $dest" >&2; return 1 ;;
	esac
}

# -------------------------------------------------------------- web services ---
# Issue #4, increment 1: passive discovery (no registry, no lifecycle yet).

# web_ts_name → this node's tailnet DNS name (no trailing dot), falling back
# to the 100.x address; empty when tailscaled is not running.
web_ts_name() {
	local name
	name=$(timeout 5 tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // empty' 2>/dev/null)
	name=${name%.}
	if [ -n "$name" ]; then
		echo "$name"
		return
	fi
	timeout 5 tailscale ip -4 2>/dev/null | head -1
}

# web_list → port <TAB> bind <TAB> process <TAB> pid <TAB> local_url <TAB> tailnet_url
# Discovers listening TCP sockets; hides tailscaled/agy internals.
web_list() {
	local tsname hide_pids
	tsname=$(web_ts_name)
	# hide sockets owned by the tailscaled/agy daemons (their comm name shows
	# up as thread names like "MainThread", so filter by pid, not name)
	hide_pids=$( { pgrep -x tailscaled; pgrep -x agy; pgrep -f '[a]gy remote-control serve'; pgrep -f '[v]scode-server/bin'; } 2>/dev/null)
	ss -tlnpH 2>/dev/null | while read -r _ _ _ local_addr _ procs; do
		local bind port proc pid tailnet
		bind=${local_addr%:*}
		bind=${bind%\%*}
		bind="${bind#[}"
		bind="${bind%]}"
		port=${local_addr##*:}
		port=${port%%\%*}
		[[ $port =~ ^[0-9]+$ ]] || continue
		proc=$(echo "$procs" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p')
		pid=$(echo "$procs" | sed -n 's/.*pid=\([0-9]*\).*/\1/p')
		if [ -n "$pid" ] && echo "$hide_pids" | grep -qx "$pid"; then
			continue
		fi
		[ -z "$proc" ] && proc="?"
		tailnet="-"
		[ -n "$tsname" ] && tailnet="http://$tsname:$port"
		printf '%s\t%s\t%s\t%s\thttp://localhost:%s\t%s\n' \
			"$port" "$bind" "$proc" "${pid:-0}" "$port" "$tailnet"
	done | sort -n
}

# web_url <port> [local|tailnet] → print one URL (default: tailnet)
web_url() {
	local port="$1" kind="${2:-tailnet}" tsname
	if [ "$kind" = "local" ]; then
		echo "http://localhost:$port"
		return 0
	fi
	tsname=$(web_ts_name)
	if [ -z "$tsname" ]; then
		echo "tailscaled is not running" >&2
		return 1
	fi
	echo "http://$tsname:$port"
}

# web_qr <port> [png-path] — ASCII QR of the tailnet URL to stdout, or PNG file
web_qr() {
	local url
	url=$(web_url "$1" tailnet) || return 1
	if [ -n "${2:-}" ]; then
		qrencode -o "$2" "$url" || return 1
		echo "wrote $2 ($url)"
	else
		qrencode -t ANSIUTF8 "$url"
	fi
}

# ---- web service registry (issue #5, increment 2: managed services) ----

PROJ_WEB_REGISTRY="$PROJ_CONFIG/web.tsv"   # name <TAB> port <TAB> command
PROJ_WEB_LOGS="$PROJ_CONFIG/web-logs"

# web_port_pid <port> → pid of the process listening on that port, or empty
web_port_pid() {
	ss -tlnpH 2>/dev/null | awk -v port="$1" '$4 ~ (":" port "$") {print $6}' \
		| sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1
}

# web_registered → name <TAB> port <TAB> status <TAB> pid <TAB> command
web_registered() {
	[ -f "$PROJ_WEB_REGISTRY" ] || return 0
	local name port cmd pid
	while IFS=$'\t' read -r name port cmd; do
		[ -n "$name" ] || continue
		pid=$(web_port_pid "$port")
		if [ -n "$pid" ]; then
			printf '%s\t%s\trunning\t%s\t%s\n' "$name" "$port" "$pid" "$cmd"
		else
			printf '%s\t%s\tstopped\t0\t%s\n' "$name" "$port" "0" "$cmd"
		fi
	done < "$PROJ_WEB_REGISTRY"
}

_web_registry_touch() { mkdir -p "$PROJ_CONFIG" && touch "$PROJ_WEB_REGISTRY"; }

# web_start <name> <port> <command...> — register and launch as a daemon.
web_start() {
	local name="$1" port="$2" i
	shift 2
	[ $# -gt 0 ] || { echo "usage: web_start <name> <port> <command...>" >&2; return 2; }
	_web_registry_touch
	if awk -F'\t' -v n="$name" '$1==n{f=1}END{exit !f}' "$PROJ_WEB_REGISTRY"; then
		echo "name already registered: $name" >&2
		return 1
	fi
	if [ -n "$(web_port_pid "$port")" ]; then
		echo "port $port is already in use" >&2
		return 1
	fi
	mkdir -p "$PROJ_WEB_LOGS"
	nohup bash -c "$*" >>"$PROJ_WEB_LOGS/$name.log" 2>&1 &
	for i in 1 2 3 4 5; do
		sleep 1
		[ -n "$(web_port_pid "$port")" ] && break
	done
	printf '%s\t%s\t%s\n' "$name" "$port" "$*" >> "$PROJ_WEB_REGISTRY"
	if [ -z "$(web_port_pid "$port")" ]; then
		echo "warning: $name started but nothing listens on $port yet; see $PROJ_WEB_LOGS/$name.log" >&2
	fi
}

# web_stop <name> — stop the listener, keep the registration
web_stop() {
	local row port pid
	row=$(_web_registry_row "$1") || { echo "not registered: $1" >&2; return 1; }
	port=$(echo "$row" | cut -f2)
	pid=$(web_port_pid "$port")
	[ -n "$pid" ] && kill "$pid" 2>/dev/null
}

# web_restart <name> — stop (if running) and re-run the registered command
web_restart() {
	local row cmd
	row=$(_web_registry_row "$1") || { echo "not registered: $1" >&2; return 1; }
	cmd=$(echo "$row" | cut -f3-)
	web_stop "$1" >/dev/null 2>&1
	sleep 1
	mkdir -p "$PROJ_WEB_LOGS"
	nohup bash -c "$cmd" >>"$PROJ_WEB_LOGS/$1.log" 2>&1 &
}

# web_rm <name> — stop if running and drop the registration
web_rm() {
	_web_registry_touch
	web_stop "$1" >/dev/null 2>&1
	awk -F'\t' -v n="$1" '$1!=n' "$PROJ_WEB_REGISTRY" > "$PROJ_WEB_REGISTRY.tmp"
	mv "$PROJ_WEB_REGISTRY.tmp" "$PROJ_WEB_REGISTRY"
}

# web_logs <name> — print the service log
web_logs() {
	local f="$PROJ_WEB_LOGS/$1.log"
	[ -f "$f" ] || { echo "no log for: $1" >&2; return 1; }
	cat "$f"
}

# web_autostart — replay the registry at container start (idempotent: skips
# ports that are already served)
web_autostart() {
	[ -f "$PROJ_WEB_REGISTRY" ] || return 0
	local name port cmd
	while IFS=$'\t' read -r name port cmd; do
		[ -n "$name" ] || continue
		if [ -z "$(web_port_pid "$port")" ]; then
			mkdir -p "$PROJ_WEB_LOGS"
			nohup bash -c "$cmd" >>"$PROJ_WEB_LOGS/$name.log" 2>&1 &
			echo "web autostart: $name (port $port)"
		fi
	done < "$PROJ_WEB_REGISTRY"
}

_web_registry_row() { # <name> → registry row, or fail
	_web_registry_touch
	local row
	row=$(awk -F'\t' -v n="$1" '$1==n' "$PROJ_WEB_REGISTRY")
	[ -n "$row" ] || return 1
	echo "$row"
}

# ----------------------------------------------------------------- skills ---

skill_source_add() { # <name> <git-url>
	case "$1" in
		*[!a-zA-Z0-9._-]*|'')
			echo "invalid source name '$1' (use letters, digits, dash, dot, underscore)" >&2
			return 1 ;;
	esac
	if awk -F'\t' -v n="$1" '$1==n{f=1} END{exit !f}' "$PROJ_SOURCES_FILE"; then
		echo "source already exists: $1" >&2
		return 1
	fi
	printf '%s\t%s\n' "$1" "$2" >> "$PROJ_SOURCES_FILE"
}

skill_sources() { # → name <TAB> url
	cat "$PROJ_SOURCES_FILE"
}

# skill_source_remove <name> — removes the registry row and cached clone
skill_source_remove() {
	grep -v -F "$1	" "$PROJ_SOURCES_FILE" > "$PROJ_SOURCES_FILE.tmp" || true
	mv "$PROJ_SOURCES_FILE.tmp" "$PROJ_SOURCES_FILE"
	rm -rf "$PROJ_CACHE/sources/$1"
}

# skill_sync <name> — clone or fast-forward the cached source repo
skill_sync() {
	[ "$1" = "self" ] && return 0   # the devcontainer repo is always present
	local name="$1" url dir
	url=$(awk -F'\t' -v n="$name" '$1==n{print $2}' "$PROJ_SOURCES_FILE")
	if [ -z "$url" ]; then
		echo "unknown source: $name" >&2
		return 1
	fi
	dir="$PROJ_CACHE/sources/$name"
	if [ -d "$dir/.git" ]; then
		git -C "$dir" pull --ff-only --quiet
	else
		git clone --depth 1 --quiet "$url" "$dir"
	fi
}

# skill_list_rows <source> → path <TAB> category <TAB> skill <TAB> status <TAB> description
# category = name of the directory holding the skill dir (e.g. engineering,
# productivity); "root" when the skill sits directly under the source root.
# status = ✓ when the skill is recorded in the install manifest, else blank.
skill_list_rows() {
	local dir="$PROJ_CACHE/sources/$1" f skilldir cat sname desc status
	[ -d "$dir" ] || return 0
	find "$dir" -name SKILL.md -not -path '*/.git/*' | sort | while read -r f; do
		skilldir=$(dirname "$f")
		if [ "$(dirname "$skilldir")" = "$dir" ]; then
			cat="root"
		else
			cat=$(basename "$(dirname "$skilldir")")
			# generic wrapper dirs carry no category information
			[ "$cat" = "skills" ] && cat="root"
		fi
		sname=$(awk -F': *' '/^name: */{print $2; exit}' "$f")
		# first line of the description only; multi-line values are truncated
		desc=$(awk '/^description: */{sub(/^description: *>?-? */,""); gsub(/^"|"$/,""); print; exit}' "$f")
		[ -n "$sname" ] || sname=$(basename "$skilldir")
		status=" "
		awk -F'\t' -v s="$sname" '$1==s{f=1} END{exit !f}' "$PROJ_MANIFEST" && status="✓"
		printf '%s\t%s\t%s\t%s\t%s\n' "$f" "$cat" "$sname" "$status" "$desc"
	done
}

# skill_list_available <source> → category <TAB> skill <TAB> description
skill_list_available() {
	skill_list_rows "$1" | cut -f2,3,5
}

# skill_show <source> <skill> → absolute path of the skill's SKILL.md
skill_show() {
	local d
	d=$(_skill_dir_in_source "$1" "$2")
	[ -n "$d" ] && echo "$d/SKILL.md"
}

# _source_repo_dir <src> → the git repo root for a source; "self" is the
# devcontainer repo itself (used for proj-cli, which lives in tools/proj/proj-cli)
_source_repo_dir() {
	if [ "$1" = "self" ]; then
		echo "${PROJ_DIR:-/workspaces/orca/tools/proj}/../.."
	else
		echo "$PROJ_CACHE/sources/$1"
	fi
}

_skill_dir_in_source() { # <source> <skill> → prints dir containing SKILL.md
	local root
	root=$(_source_repo_dir "$1")
	find "$root" -type d -name "$2" -not -path '*/.git/*' \
		-exec test -f '{}/SKILL.md' ';' -print -quit
}

_skill_scope_dir() { # <user|project> [project-name]
	if [ "$1" = "user" ]; then
		echo "$HOME/.agents/skills"
	else
		echo "$PROJ_ROOT/$2/.agents/skills"
	fi
}

# skill_install_dir <source> <skill-dir> <user|project> [project-name]
skill_install_dir() {
	local src="$1" sdir="$2" scope="${3:-user}" proj="${4:-}"
	local skill dest_root
	skill=$(basename "$sdir")
	if [ ! -f "$sdir/SKILL.md" ]; then
			echo "no SKILL.md in $sdir" >&2
			return 1
	fi
	# warn when this name is already installed from a different source
	# (manifest identity is name+scope: the same skill may exist per scope)
	local existing_src
	existing_src=$(awk -F'\t' -v s="$skill" -v sc="$scope" '$1==s && $3==sc{print $2}' "$PROJ_MANIFEST")
	if [ -n "$existing_src" ] && [ "$existing_src" != "$src" ]; then
		echo "warning: '$skill' is installed from '$existing_src'; overwriting with '$src' version" >&2
	fi
	dest_root=$(_skill_scope_dir "$scope" "$proj")
	if [ "$scope" = "project" ] && [ ! -d "$PROJ_ROOT/$proj" ]; then
		echo "no such project: $proj" >&2
		return 1
	fi
	mkdir -p "$dest_root"
	rm -rf "${dest_root:?}/$skill"
	cp -R "$sdir" "$dest_root/$skill"
	# record the last commit touching this skill's directory, so we can
	# detect later whether the source moved the skill forward
	local rel sha sroot
	sroot=$(_source_repo_dir "$src")
	rel=$(realpath --relative-to="$sroot" "$sdir")
	sha=$(git -C "$sroot" log -1 --format=%H -- "$rel" 2>/dev/null)
	# upsert manifest row (identity = name+scope)
	awk -F'\t' -v s="$skill" -v sc="$scope" '!($1==s && $3==sc)' "$PROJ_MANIFEST" > "$PROJ_MANIFEST.tmp"
	mv "$PROJ_MANIFEST.tmp" "$PROJ_MANIFEST"
	printf '%s\t%s\t%s\t%s\t%s\n' "$skill" "$src" "$scope" "$dest_root/$skill" "$sha" >> "$PROJ_MANIFEST"
}

# skill_install <source> <skill> <user|project> [project-name]
skill_install() {
	local sdir
	sdir=$(_skill_dir_in_source "$1" "$2")
	if [ -z "$sdir" ]; then
		echo "skill not found in $1: $2 (run a sync first)" >&2
		return 1
	fi
	skill_install_dir "$1" "$sdir" "${3:-user}" "${4:-}"
}

skill_remove() { # <skill> [scope] — removes matching installs and rows
	local rows found=0 s src scope dest sha
	rows=$(awk -F'\t' -v s="$1" -v sc="${2:-}" '$1==s && (sc=="" || $3==sc)' "$PROJ_MANIFEST")
	if [ -z "$rows" ]; then
		echo "not installed: $1${2:+ (scope $2)}" >&2
		return 1
	fi
	while IFS=$'\t' read -r s src scope dest sha; do
		[ -n "$s" ] || continue
		[ -n "$dest" ] && rm -rf "$dest"
		found=1
	done <<< "$rows"
	awk -F'\t' -v s="$1" -v sc="${2:-}" '!($1==s && (sc=="" || $3==sc))' "$PROJ_MANIFEST" > "$PROJ_MANIFEST.tmp"
	mv "$PROJ_MANIFEST.tmp" "$PROJ_MANIFEST"
}

skill_installed() { # → skill <TAB> source <TAB> scope <TAB> dest <TAB> sha
	cat "$PROJ_MANIFEST"
}

# --------------------------------------------------------- skills lifecycle ---

# skill_status <source> <recorded-sha> <skill> → current | outdated | gone-from-source | unknown
skill_status() {
	local src="$1" sha="$2" skill="$3" dir sdir rel head
	dir=$(_source_repo_dir "$src")
	[ -d "$dir/.git" ] || { echo unknown; return; }
	sdir=$(_skill_dir_in_source "$src" "$skill")
	[ -n "$sdir" ] || { echo gone-from-source; return; }
	[ -n "$sha" ] || { echo unknown; return; }
	rel=$(realpath --relative-to="$dir" "$sdir")
	head=$(git -C "$dir" log -1 --format=%H -- "$rel" 2>/dev/null)
	if [ "$sha" = "$head" ]; then echo current; else echo outdated; fi
}

# skill_installed_rows → skill <TAB> source <TAB> scope <TAB> status <TAB> short-sha
skill_installed_rows() {
	local s src scope dest sha status
	while IFS=$'\t' read -r s src scope dest sha; do
		[ -n "$s" ] || continue
		status=$(skill_status "$src" "$sha" "$s")
		printf '%s\t%s\t%s\t%s\t%s\n' "$s" "$src" "$scope" "$status" "${sha:0:7}"
	done < "$PROJ_MANIFEST"
}

# skill_upgrade — reinstall outdated (or sha-less legacy) skills from their
# sources; prints one line per action
skill_upgrade() {
	local s src scope dest sha status projrel newsha
	while IFS=$'\t' read -r s src scope dest sha; do
		[ -n "$s" ] || continue
		status=$(skill_status "$src" "$sha" "$s")
		case "$status" in
			current) ;;
			outdated | unknown)
				projrel=""
				if [ "$scope" = "project" ]; then
					projrel=${dest%/.agents/skills/$s}
					projrel=${projrel#"$PROJ_ROOT"/}
				fi
				if skill_install "$src" "$s" "$scope" "$projrel" 2>/dev/null; then
					newsha=$(awk -F'\t' -v n="$s" '$1==n{print $5}' "$PROJ_MANIFEST")
					if [ "$status" = outdated ]; then
						echo "upgraded: $s (${sha:0:7} → ${newsha:0:7})"
					else
						echo "refreshed: $s (no recorded sha)"
					fi
				else
					echo "FAILED: $s"
				fi ;;
			gone-from-source)
				echo "warning: $s no longer exists in $src — left as-is" ;;
		esac
	done < "$PROJ_MANIFEST"
}

# _orca_repo_path → path of a cloned project whose origin is stablyai/orca
# (used by doctor to compare Orca-bundled skill stubs against upstream)
_orca_repo_path() {
	local d url
	for d in "$PROJ_ROOT"/*/*/ "$PROJ_ROOT"/*/; do
		[ -L "${d%/}" ] && continue
		[ -d "$d/.git" ] || continue
		url=$(git -C "${d%/}" remote get-url origin 2>/dev/null) || continue
		case "$url" in
			*stablyai/orca*) echo "${d%/}"; return 0 ;;
		esac
	done
	return 1
}

# _orca_cli_version → installed Orca CLI version (e.g. 1.4.280)
_orca_cli_version() {
	orca-ide --version 2>/dev/null
}

# _orca_skill_at_tag <repo> <version> <name> → the skill's SKILL.md content at
# the release tag matching the installed CLI. Fetches just that tag if missing.
_orca_skill_at_tag() {
	local repo="$1" ver="$2" name="$3"
	if ! git -C "$repo" rev-parse --verify -q "v$ver^{commit}" >/dev/null 2>&1; then
		GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$repo" fetch origin \
			"refs/tags/v$ver" >/dev/null 2>&1 || return 1
	fi
	git -C "$repo" show "v$ver:skills/$name/SKILL.md" 2>/dev/null
}

# skill_doctor → findings: kind <TAB> skill <TAB> detail
# Untracked findings carry an origin-aware detail:
#   proj-cli       — compared against the repo copy (current / STALE)
#   orca-bundled   — stub self-refreshes at runtime via `orca-ide skills get`;
#                    `orca-ide skills update` converges stubs after Orca upgrades
#   unknown        — no source of truth, cannot check
skill_doctor() {
	local s _src _scope dest _sha d base detail orca_list=""
	# manifest entries whose files vanished
	while IFS=$'\t' read -r s _src _scope dest _sha; do
		[ -n "$s" ] || continue
		[ -d "$dest" ] || printf 'missing-files\t%s\t%s\n' "$s" "$dest"
	done < "$PROJ_MANIFEST"
	# bundled-skill names from the Orca CLI, if present
	if command -v orca-ide >/dev/null 2>&1; then
		orca_list=$(orca-ide skills list --json 2>/dev/null)
	fi
	local repo_skill_dir="${PROJ_DIR:-/workspaces/orca/tools/proj}/proj-cli"
	local orca_repo="" orca_ver=""
	orca_repo=$(_orca_repo_path 2>/dev/null)
	command -v orca-ide >/dev/null 2>&1 && orca_ver=$(_orca_cli_version)
	# user-scope skill dirs not tracked in the manifest
	for d in "$HOME"/.agents/skills/*/; do
		[ -d "$d" ] || continue
		base=$(basename "$d")
		grep -q -F "$base	" "$PROJ_MANIFEST" && continue
		if [ "$base" = "proj-cli" ] && [ -d "$repo_skill_dir" ]; then
			if diff -rq "$repo_skill_dir" "${d%/}" >/dev/null 2>&1; then
				detail="origin=proj repo; current"
			else
				detail="origin=proj repo; STALE — refresh: proj self install-skill"
			fi
		elif [ -n "$orca_list" ] && printf '%s' "$orca_list" | grep -q "\"$base\""; then
			local upstream=""
			if [ -n "$orca_repo" ] && [ -n "$orca_ver" ]; then
				upstream=$(_orca_skill_at_tag "$orca_repo" "$orca_ver" "$base")
			fi
			if [ -n "$upstream" ]; then
				if [ "$upstream" = "$(cat "${d%/}/SKILL.md")" ]; then
					detail="origin=orca-bundled; matches CLI v$orca_ver"
				else
					detail="origin=orca-bundled; DIFFERS from CLI v$orca_ver — run: orca-ide skills update --skill $base (add --force if locally modified)"
				fi
			else
				detail="origin=orca-bundled; stub self-refreshes via runtime guide; converge: orca-ide skills update"
			fi
		else
			detail="origin unknown; cannot check for updates"
		fi
		printf 'untracked\t%s\t%s\n' "$base" "$detail"
	done
	# compat symlinks left by proj_move (old project paths)
	for d in "$PROJ_ROOT"/*/ "$PROJ_ROOT"/*/*/; do
		if [ -L "${d%/}" ]; then
			printf 'compat-link\t%s\t→ %s (delete via project delete when nothing references it)\n' \
				"${d#"$PROJ_ROOT"/}" "$(readlink "${d%/}")"
		fi
	done
	return 0
}

# ---------------------------------------------------------------- presets ---

# skill_preset <source> → skill names, one per line (empty if no preset)
skill_preset() {
	local f="$PROJ_STATE/presets/$1.txt"
	[ -f "$f" ] && grep -vE '^\s*(#|$)' "$f"
	return 0
}

# skill_preset_rows <source> → skill <TAB> status <TAB> installed-from <TAB> scope
skill_preset_rows() {
	local s from scope status
	skill_preset "$1" | while read -r s; do
		from=$(awk -F'\t' -v n="$s" '$1==n{print $2}' "$PROJ_MANIFEST")
		scope=$(awk -F'\t' -v n="$s" '$1==n{print $3}' "$PROJ_MANIFEST")
		if [ -n "$from" ]; then
			status="✓"
		else
			status="–"; from="-"; scope="-"
		fi
		printf '%s\t%s\t%s\t%s\n' "$s" "$status" "$from" "$scope"
	done
}

# ------------------------------------------------------------- json helpers ---

# tsv_to_json <col1> <col2> ... — reads TSV rows on stdin → JSON array of objects
tsv_to_json() {
	awk -F'\t' -v cols="$*" '
		BEGIN { n=split(cols,c," "); printf "["; first=1 }
		{
			if (!first) printf ","; first=0; printf "{"
			for (i=1;i<=n;i++) {
				v=$i; gsub(/\\/,"\\\\",v); gsub(/"/,"\\\"",v)
				printf "%s\"%s\":\"%s\"", (i>1?",":""), c[i], v
			}
			printf "}"
		}
		END { print "]" }'
}

# kv_to_json — reads key<TAB>value lines → a single JSON object
kv_to_json() {
	awk -F'\t' '
		BEGIN { printf "{"; first=1 }
		{
			k=$1; v=$2
			gsub(/\\/,"\\\\",k); gsub(/"/,"\\\"",k)
			gsub(/\\/,"\\\\",v); gsub(/"/,"\\\"",v)
			printf "%s\"%s\":\"%s\"", (first?"":","), k, v; first=0
		}
		END { print "}" }'
}

# server_status_fields → running/endpoint/pairing_url as key<TAB>value lines
server_status_fields() {
	local running="false" endpoint="" url=""
	if server_running; then
		running="true"
		endpoint=$(grep -h 'Advertised endpoint' "$HOME/.orca-server/orca-serve.log" 2>/dev/null | tail -1 | awk '{print $NF}')
		url=$(server_pairing_url)
	fi
	printf 'running\t%s\nendpoint\t%s\npairing_url\t%s\n' "$running" "$endpoint" "$url"
}

# ----------------------------------------------------------------- server ---

# server_pairing_url → the latest pairing URL the running server printed
server_pairing_url() {
	grep -h 'Pairing URL' "$HOME/.orca-server/orca-serve.log" 2>/dev/null \
		| tail -1 | awk '{print $NF}'
}

# server_advertised_addr → host part of the last advertised endpoint
server_advertised_addr() {
	grep -h 'Advertised endpoint' "$HOME/.orca-server/orca-serve.log" 2>/dev/null \
		| tail -1 | sed -E 's#.*ws://([^:]+).*#\1#'
}

# server_pair_url — ask the RUNNING server for a fresh pairing link (no
# restart needed); prints the orca:// URL only. Address preference:
# $ORCA_PAIRING_ADDRESS, else the currently advertised endpoint's host.
server_pair_url() {
	local addr="${1:-${ORCA_PAIRING_ADDRESS:-$(server_advertised_addr)}}"
	if [ -z "$addr" ]; then
		echo "no pairing address known (set ORCA_PAIRING_ADDRESS)" >&2
		return 1
	fi
	if ! pgrep -f '[o]rcad.* serve' >/dev/null 2>&1; then
		echo "server is not running" >&2
		return 1
	fi
	orca-ide pair --address "$addr" 2>&1 | grep -o 'orca://[^[:space:]]*' | head -1
}

# server_running → 0 if orca-ide serve is up
server_running() {
	pgrep -f '[o]rcad.* serve' >/dev/null 2>&1
}

# osc52_copy <text> — copy to the client terminal's clipboard via OSC 52.
# Works over SSH/devcontainers; no X11 needed. Through tmux it needs
# `set -g set-clipboard on` (default is fine in tmux >= 3.3).
osc52_copy() {
	[ -n "$1" ] || return 1
	printf '\e]52;c;%s\a' "$(printf '%s' "$1" | base64 -w0)" > /dev/tty
}

server_status() {
	if pgrep -f '[o]rcad.* serve' >/dev/null 2>&1; then
		echo "orca-ide serve: running"
		grep -h 'Advertised endpoint' "$HOME/.orca-server/orca-serve.log" 2>/dev/null | tail -1
		grep -h 'Pairing URL' "$HOME/.orca-server/orca-serve.log" 2>/dev/null | tail -1
	else
		echo "orca-ide serve: not running"
	fi
}
