#!/bin/sh
# Idempotently create .devcontainer/.env (mode 0600) from .env.example when absent.
# Fails closed on symlinks or non-regular files and never overwrites an existing .env.
set -eu

if [ "$#" -gt 1 ]; then
	printf 'usage: %s [devcontainer-dir]\n' "$0" >&2
	exit 2
fi

if [ "$#" -eq 1 ]; then
	target_dir="$1"
else
	target_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
fi

# Strip trailing slashes (except root "/") so -L checks the path itself.
while [ "$target_dir" != "/" ] && [ "${target_dir%/}" != "$target_dir" ]; do
	target_dir="${target_dir%/}"
done

if [ -L "$target_dir" ] || [ ! -d "$target_dir" ]; then
	printf 'error: refusing invalid or symlinked devcontainer directory: %s\n' "$target_dir" >&2
	exit 1
fi

env_file="$target_dir/.env"
example_file="$target_dir/.env.example"

if [ -L "$env_file" ]; then
	printf 'error: refusing symlinked env file: %s\n' "$env_file" >&2
	exit 1
fi
if [ -e "$env_file" ]; then
	if [ -f "$env_file" ]; then
		exit 0
	fi
	printf 'error: refusing non-regular env path: %s\n' "$env_file" >&2
	exit 1
fi

if [ -L "$example_file" ]; then
	printf 'error: refusing symlinked example env file: %s\n' "$example_file" >&2
	exit 1
fi
if [ -e "$example_file" ] && [ ! -f "$example_file" ]; then
	printf 'error: refusing non-regular example env path: %s\n' "$example_file" >&2
	exit 1
fi

umask 077
tmp_file=""
cleanup() {
	rm -f -- "${tmp_file:-}"
}
trap cleanup EXIT HUP INT TERM

tmp_file=$(mktemp "$target_dir/.env.bootstrap.XXXXXX")
chmod 600 -- "$tmp_file"
if [ -f "$example_file" ]; then
	cat -- "$example_file" > "$tmp_file"
fi

# Prefer atomic link(2) so we never follow symlinks or clobber an existing file.
if ln -- "$tmp_file" "$env_file" 2>/dev/null; then
	rm -f -- "$tmp_file"
	tmp_file=""
	exit 0
fi

if [ -L "$env_file" ]; then
	printf 'error: refusing symlinked env file: %s\n' "$env_file" >&2
	exit 1
fi
if [ -f "$env_file" ]; then
	exit 0
fi
if [ -e "$env_file" ]; then
	printf 'error: refusing non-regular env path: %s\n' "$env_file" >&2
	exit 1
fi

# Fallback for filesystems that disallow hard links (e.g., some shared VM mounts):
# POSIX noclobber (O_CREAT|O_EXCL) refuses both existing files and dangling symlinks.
(
	set -C
	umask 077
	cat -- "$tmp_file" > "$env_file"
)
if [ -L "$env_file" ] || [ ! -f "$env_file" ]; then
	printf 'error: unexpected non-regular env path created: %s\n' "$env_file" >&2
	exit 1
fi
chmod 600 -- "$env_file"
