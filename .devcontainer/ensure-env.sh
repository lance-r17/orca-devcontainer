#!/bin/sh
# Idempotently create .devcontainer/.env (mode 0600) from .env.example when absent.
# Uses descriptor-based (dir_fd/O_NOFOLLOW) checks and atomic no-replace publication.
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

if ! command -v python3 >/dev/null 2>&1; then
	printf '%s\n' \
		"error: python3 is required to safely bootstrap .devcontainer/.env." \
		"Run manually instead:" \
		"  cp .devcontainer/.env.example .devcontainer/.env && chmod 600 .devcontainer/.env" \
		'On hosts without POSIX sh/python3, also remove "initializeCommand" from .devcontainer/devcontainer.json.' >&2
	exit 1
fi

exec python3 -c '
import ctypes
import ctypes.util
import errno
import os
import secrets
import signal
import stat
import sys

def _handle_sig(_signum, _frame):
    raise SystemExit(1)

signal.signal(signal.SIGINT, _handle_sig)
signal.signal(signal.SIGTERM, _handle_sig)

dev_dir = sys.argv[1]
while len(dev_dir) > 1 and dev_dir.endswith("/"):
    dev_dir = dev_dir[:-1]

def fail(msg):
    sys.stderr.write(msg.rstrip("\n") + "\n")
    raise SystemExit(1)

def fail_manual(reason):
    fail(
        f"error: {reason}\n"
        "Run manually instead:\n"
        "  cp .devcontainer/.env.example .devcontainer/.env && chmod 600 .devcontainer/.env\n"
        "On hosts without POSIX sh/python3, also remove \"initializeCommand\" from .devcontainer/devcontainer.json."
    )

dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
try:
    dir_fd = os.open(dev_dir, dir_flags)
except OSError as exc:
    fail(f"error: refusing invalid or symlinked devcontainer directory ({dev_dir}): {exc.strerror or exc}")

no_follow_rd = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

def inspect_env(dfd):
    fd = None
    try:
        fd = os.open(".env", no_follow_rd, dir_fd=dfd)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return "missing"
        if exc.errno == errno.ELOOP:
            fail(f"error: refusing symlinked env file: {dev_dir}/.env")
        if exc.errno == errno.EISDIR:
            fail(f"error: refusing directory at env path: {dev_dir}/.env")
        fail(f"error: cannot inspect env file ({dev_dir}/.env): {exc.strerror or exc}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            fail(f"error: refusing non-regular env path: {dev_dir}/.env")
        return "exists"
    finally:
        if fd is not None:
            os.close(fd)

def read_example(dfd):
    fd = None
    try:
        fd = os.open(".env.example", no_follow_rd, dir_fd=dfd)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return b""
        if exc.errno == errno.ELOOP:
            fail(f"error: refusing symlinked example env file: {dev_dir}/.env.example")
        if exc.errno == errno.EISDIR:
            fail(f"error: refusing directory at example env path: {dev_dir}/.env.example")
        fail(f"error: cannot open example env file ({dev_dir}/.env.example): {exc.strerror or exc}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            fail(f"error: refusing non-regular example env path: {dev_dir}/.env.example")
        chunks = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        if fd is not None:
            os.close(fd)

def try_rename_noreplace(dfd, src_name, dst_name):
    libc_name = ctypes.util.find_library("c")
    if not libc_name:
        return (False, errno.ENOSYS)
    libc = ctypes.CDLL(libc_name, use_errno=True)
    if sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        libc.renameat2.restype = ctypes.c_int
        ctypes.set_errno(0)
        rc = libc.renameat2(dfd, src_name.encode("utf-8"), dfd, dst_name.encode("utf-8"), 1)
        return (rc == 0, 0 if rc == 0 else ctypes.get_errno())
    if sys.platform == "darwin" and hasattr(libc, "renameatx_np"):
        libc.renameatx_np.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        libc.renameatx_np.restype = ctypes.c_int
        ctypes.set_errno(0)
        rc = libc.renameatx_np(dfd, src_name.encode("utf-8"), dfd, dst_name.encode("utf-8"), 4)
        return (rc == 0, 0 if rc == 0 else ctypes.get_errno())
    return (False, errno.ENOSYS)

tmp_name = None
published_via_rename = False
try:
    if inspect_env(dir_fd) == "exists":
        raise SystemExit(0)

    data = read_example(dir_fd)

    tmp_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    tmp_fd = None
    for _ in range(32):
        cand = f".env.bootstrap.{secrets.token_hex(8)}"
        try:
            tmp_fd = os.open(cand, tmp_flags, 0o600, dir_fd=dir_fd)
            tmp_name = cand
            break
        except FileExistsError:
            continue
        except OSError as exc:
            fail_manual(f"failed creating temporary env file in {dev_dir}: {exc.strerror or exc}")
    if tmp_fd is None or tmp_name is None:
        fail_manual(f"failed allocating unique temporary env file in {dev_dir}")

    try:
        os.fchmod(tmp_fd, 0o600)
        view = memoryview(data)
        offset = 0
        while offset < len(view):
            written = os.write(tmp_fd, view[offset:])
            if written <= 0:
                fail_manual("short write while populating temporary env file")
            offset += written
        os.fsync(tmp_fd)
    finally:
        os.close(tmp_fd)

    try:
        os.link(tmp_name, ".env", src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        raise SystemExit(0)
    except OSError as exc:
        if exc.errno == errno.EEXIST:
            if inspect_env(dir_fd) == "exists":
                raise SystemExit(0)
            fail(f"error: refusing existing non-regular env path: {dev_dir}/.env")
        if exc.errno in (
            errno.EPERM,
            errno.EOPNOTSUPP,
            errno.EXDEV,
            errno.ENOTSUP,
            errno.ENOSYS,
            errno.EACCES,
        ):
            ok, ren_err = try_rename_noreplace(dir_fd, tmp_name, ".env")
            if ok:
                published_via_rename = True
                raise SystemExit(0)
            if ren_err == errno.EEXIST:
                if inspect_env(dir_fd) == "exists":
                    raise SystemExit(0)
                fail(f"error: refusing existing non-regular env path: {dev_dir}/.env")
            fail_manual(
                f"atomic no-replace creation of {dev_dir}/.env is unsupported on this filesystem "
                f"(link errno={exc.errno}, renameat2 errno={ren_err})"
            )
        fail_manual(f"failed publishing {dev_dir}/.env atomically: {exc.strerror or exc}")
finally:
    if tmp_name is not None and not published_via_rename:
        try:
            os.unlink(tmp_name, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
    os.close(dir_fd)
' "$target_dir"
