#!/usr/bin/env python3
"""PID-1-rooted Unix-domain-socket launcher daemon for `proj web` Managed services.

Must NEVER set PR_SET_CHILD_SUBREAPER: double-forked `web-supervisor.py` instances
launched through this daemon reparent directly to PID 1 (`docker-init`), isolating
long-lived services from `orca-provider-exec` session teardown while ensuring
stopping or restarting the launcher never signals already-running services.
"""

import argparse
import array
import errno
import fcntl
import json
import os
import re
import secrets
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time


LAUNCHER_VERSION = 1
LAUNCHER_SUBDIR = ".launcher"
PHASE_TIMEOUT_SEC = 5.0
SERVICE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
INSTANCE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
MAX_ANCESTOR_SYMLINK_DEPTH = 8
MAX_SOCKET_PAYLOAD_BYTES = 64 * 1024
SOCKET_IO_TIMEOUT_SEC = PHASE_TIMEOUT_SEC
MAX_ACTIVE_WORKERS = 8

STRIPPED_SESSION_ENV_PREFIXES = (
    "ANTIGRAVITY_",
    "TMUX",
    "VSCODE_",
    "ORCA_AGENT_",
    "ORCA_TERMINAL_",
    "ORCA_CHAT_",
    "ORCA_STRUCTURED_",
    "ORCA_SESSION_",
    "ORCA_WORKTREE_",
    "ORCA_DISPATCH_",
)

STRIPPED_SESSION_ENV_EXACT = frozenset((
    "ORCA_PAIRING_CODE",
    "TERM_SESSION_ID",
    "STY",
    "WINDOW",
    "WT_SESSION",
    "ITERM_SESSION_ID",
    "SSH_TTY",
    "GPG_TTY",
    "_PROJ_WEB_LOCK_BASHPID",
    "_PROJ_WEB_LOCK_FD",
))

STRIPPED_SECRET_ENV_EXACT = frozenset((
    "QUOTA_HTTP_TOKEN",
    "QUOTA_ALLOWED_HOSTS",
    "KB_MCP_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "YOUTUBE_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "CLAUDE_OAUTH_ACCESS_TOKEN",
    "KIMI_CODE_API_KEY",
))

ALLOWED_LAUNCH_KEYS = frozenset((
    "action",
    "name",
    "port",
    "command",
    "cwd",
    "state_dir",
    "instance_id",
    "backoff_initial_ms",
    "backoff_max_ms",
    "stable_uptime_ms",
    "stop_grace_ms",
))

ALLOWED_LOG_EVENTS = frozenset((
    "started",
    "stopped",
    "refused_non_pid1",
    "peer_rejected",
    "invalid_request",
    "launched",
    "launch_failed",
    "launch_aborted",
))


class LauncherError(Exception):
    def __init__(self, code, message, exit_code=1):
        super().__init__(message)
        self.code = code
        self.exit_code = exit_code


def strip_launcher_env(env):
    """Strip session/IPC and secret variables before launcher exec or supervisor spawn."""
    cleaned = {}
    for k, v in env.items():
        if k in STRIPPED_SESSION_ENV_EXACT or k in STRIPPED_SECRET_ENV_EXACT:
            continue
        if k.startswith(STRIPPED_SESSION_ENV_PREFIXES):
            continue
        cleaned[k] = v
    return cleaned


def write_all_fd(fd, data):
    view = memoryview(data)
    offset = 0
    while offset < len(view):
        try:
            written = os.write(fd, view[offset:])
            if written <= 0:
                break
            offset += written
        except InterruptedError:
            continue
        except OSError:
            break


def log_launcher_event(event, **fields):
    """Emit strictly allowlisted, zero-secret UTC launcher lifecycle log lines."""
    safe_event = event if event in ALLOWED_LOG_EVENTS else "invalid_request"
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    parts = [f"[{ts}] [proj-web-launcher] {safe_event}"]
    for k in sorted(fields.keys()):
        v = fields[k]
        if v is None:
            continue
        if k in ("pid", "ppid", "port", "uid") and isinstance(v, int) and not isinstance(v, bool):
            parts.append(f"{k}={v}")
        elif k == "confirmed_dead" and isinstance(v, bool):
            parts.append(f"{k}={'true' if v else 'false'}")
        elif k == "name" and isinstance(v, str) and SERVICE_NAME_RE.match(v):
            parts.append(f"name={v}")
        elif k == "code" and isinstance(v, str) and re.match(r"^[a-z0-9_]+$", v):
            parts.append(f"code={v}")
    line = (" ".join(parts) + "\n").encode("utf-8", errors="replace")
    write_all_fd(2, line)


def verify_ancestor_dir_stat(st, my_uid):
    if not stat.S_ISDIR(st.st_mode):
        raise LauncherError("unsafe_state_path", "ancestor path is not a directory")
    if st.st_uid not in (0, my_uid):
        raise LauncherError("unsafe_state_path", "ancestor directory has untrusted owner")
    if (st.st_mode & 0o022) != 0 and (st.st_mode & 0o1000) == 0:
        raise LauncherError("unsafe_state_path", "ancestor directory is group/world writable without sticky bit")


def verify_ancestor_chain(target_dir, depth=0):
    """Verify existing ancestors of target_dir are safe non-attacker directories."""
    if depth > MAX_ANCESTOR_SYMLINK_DEPTH:
        raise LauncherError("unsafe_state_path", "exceeded max symlink depth inspecting state path")
    my_uid = os.geteuid()
    root_dir = "/"
    try:
        parent_st = os.lstat(root_dir)
    except OSError as exc:
        raise LauncherError("unsafe_state_path", f"cannot stat '/': {exc.strerror or exc}") from exc
    if stat.S_ISLNK(parent_st.st_mode):
        raise LauncherError("unsafe_state_path", "root directory cannot be a symlink")
    verify_ancestor_dir_stat(parent_st, my_uid)

    rel = os.path.relpath(os.path.abspath(target_dir), root_dir)
    parts = [] if rel == "." else [p for p in rel.split(os.sep) if p]
    cur = root_dir

    for seg in parts:
        cur = os.path.join(cur, seg)
        try:
            st = os.lstat(cur)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return None
            raise LauncherError("unsafe_state_path", f"cannot stat '{cur}': {exc.strerror or exc}") from exc

        if stat.S_ISLNK(st.st_mode):
            if not (st.st_uid == 0 and parent_st.st_uid == 0 and (parent_st.st_mode & 0o022) == 0):
                raise LauncherError("unsafe_state_path", f"refusing untrusted symlink ancestor: {cur}")
            link_target = os.readlink(cur)
            resolved_link = os.path.abspath(os.path.join(os.path.dirname(cur), link_target))
            sub = verify_ancestor_chain(resolved_link, depth=depth + 1)
            if sub is None:
                return None
            cur = sub
            parent_st = os.lstat(cur)
            verify_ancestor_dir_stat(parent_st, my_uid)
            continue

        verify_ancestor_dir_stat(st, my_uid)
        parent_st = st

    return cur


def verify_user_dir(path_str, label, require_owner_only=False):
    abs_p = os.path.abspath(path_str)
    try:
        st = os.lstat(abs_p)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return False
        raise LauncherError("unsafe_state_dir", f"cannot inspect {label}: {exc.strerror or exc}") from exc
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise LauncherError("unsafe_state_dir", f"refusing symlinked or non-directory {label}: {abs_p}")
    my_uid = os.geteuid()
    if st.st_uid != my_uid:
        raise LauncherError("unsafe_state_dir", f"refusing {label} not owned by uid {my_uid}: {abs_p}")
    mask = 0o077 if require_owner_only else 0o022
    if (st.st_mode & mask) != 0:
        raise LauncherError("unsafe_state_dir", f"refusing {label} with unsafe permissions: {abs_p}")
    return True


def verify_contained_subdir(state_dir, target_dir, label):
    abs_state = os.path.abspath(state_dir)
    abs_target = os.path.abspath(target_dir)
    rel = os.path.relpath(abs_target, abs_state)
    if rel == ".." or rel.startswith(".." + os.sep) or rel == ".":
        raise LauncherError("unsafe_state_dir", f"{label} escapes PROJ_STATE: {abs_target}")

    cur = abs_state
    my_uid = os.geteuid()
    for part in rel.split(os.sep):
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                continue
            raise LauncherError("unsafe_state_dir", f"cannot inspect {label} segment '{cur}'") from exc
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise LauncherError("unsafe_state_dir", f"refusing symlink or non-directory in {label}: {cur}")
        if st.st_uid != my_uid or (st.st_mode & 0o022) != 0:
            raise LauncherError("unsafe_state_dir", f"refusing unsafe owner/mode on {label}: {cur}")

    if os.path.exists(abs_state) and os.path.exists(abs_target):
        canon_state = os.path.realpath(abs_state)
        canon_target = os.path.realpath(abs_target)
        try:
            if os.path.commonpath([canon_state, canon_target]) != canon_state or canon_target == canon_state:
                raise LauncherError("unsafe_state_dir", f"{label} canonical path outside PROJ_STATE: {abs_target}")
        except ValueError as exc:
            raise LauncherError("unsafe_state_dir", f"{label} path containment error") from exc


def verify_contained_file(state_dir, target_file, label):
    abs_state = os.path.abspath(state_dir)
    abs_target = os.path.abspath(target_file)
    rel = os.path.relpath(abs_target, abs_state)
    if rel == ".." or rel.startswith(".." + os.sep) or rel == ".":
        raise LauncherError("unsafe_state_dir", f"{label} escapes PROJ_STATE: {abs_target}")

    my_uid = os.geteuid()
    parts = rel.split(os.sep)
    cur = abs_state
    for part in parts[:-1]:
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                continue
            raise LauncherError("unsafe_state_dir", f"cannot inspect {label} dir '{cur}'") from exc
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise LauncherError("unsafe_state_dir", f"refusing symlink or non-directory in {label}: {cur}")
        if st.st_uid != my_uid or (st.st_mode & 0o022) != 0:
            raise LauncherError("unsafe_state_dir", f"refusing unsafe owner/mode on {label}: {cur}")

    if os.path.lexists(abs_target):
        pst = os.lstat(abs_target)
        if stat.S_ISLNK(pst.st_mode) or not stat.S_ISREG(pst.st_mode):
            raise LauncherError("unsafe_state_dir", f"refusing symlink or non-regular {label}: {abs_target}")
        if pst.st_uid != my_uid or (pst.st_mode & 0o022) != 0:
            raise LauncherError("unsafe_state_dir", f"refusing unsafe owner/mode on {label}: {abs_target}")

    if os.path.exists(abs_state):
        canon_state = os.path.realpath(abs_state)
        parent_dir = os.path.dirname(abs_target)
        if os.path.exists(parent_dir):
            canon_parent = os.path.realpath(parent_dir)
            try:
                if os.path.commonpath([canon_state, canon_parent]) != canon_state:
                    raise LauncherError("unsafe_state_dir", f"{label} canonical path outside PROJ_STATE: {abs_target}")
            except ValueError as exc:
                raise LauncherError("unsafe_state_dir", f"{label} path containment error") from exc


def resolve_paths():
    home_dir = os.environ.get("HOME") or os.path.expanduser("~")
    state_dir = os.environ.get("PROJ_STATE") or os.path.join(home_dir, ".config", "proj")
    run_dir = os.environ.get("PROJ_WEB_RUN") or os.path.join(state_dir, "web-run")
    logs_dir = os.environ.get("PROJ_WEB_LOGS") or os.path.join(state_dir, "web-logs")
    web_lock = os.environ.get("PROJ_WEB_LOCK") or os.path.join(state_dir, "web.lock")
    abs_state = os.path.abspath(state_dir)
    abs_run = os.path.abspath(run_dir)
    abs_logs = os.path.abspath(logs_dir)
    abs_web_lock = os.path.abspath(web_lock)
    if abs_state == "/":
        raise LauncherError("unsafe_state_path", "refusing '/' as PROJ_STATE")
    return abs_state, abs_run, abs_logs, abs_web_lock


def open_dir_nofollow(path_str, label):
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = None
    returned = False
    try:
        fd = os.open(path_str, flags)
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            raise LauncherError("unsafe_state_dir", f"refusing non-directory {label}: {path_str}")
        if st.st_uid != os.geteuid():
            raise LauncherError("unsafe_state_dir", f"refusing {label} not owned by current user: {path_str}")
        returned = True
        return fd, st
    except LauncherError:
        raise
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return None, None
        if exc.errno in (errno.ELOOP, errno.EMLINK):
            raise LauncherError("unsafe_state_dir", f"refusing symlinked {label}: {path_str}") from exc
        raise LauncherError("unsafe_state_dir", f"cannot open {label}: {exc.strerror or exc}") from exc
    finally:
        if fd is not None and not returned:
            try:
                os.close(fd)
            except OSError:
                pass


def open_launcher_dir_nofollow_at(run_fd, require_exact_700=True):
    """Open .launcher subdir strictly anchored to run_fd with O_NOFOLLOW; return fd or None on ENOENT."""
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = None
    returned = False
    try:
        fd = os.open(LAUNCHER_SUBDIR, flags, dir_fd=run_fd)
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            raise LauncherError("unsafe_launcher_dir", "refusing non-directory .launcher runtime dir")
        if st.st_uid != os.geteuid():
            raise LauncherError("unsafe_launcher_dir", "refusing .launcher dir owned by another user")
        if require_exact_700 and stat.S_IMODE(st.st_mode) != 0o700:
            raise LauncherError("unsafe_launcher_dir", "refusing .launcher dir without exact 0700 mode")
        returned = True
        return fd
    except LauncherError:
        raise
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return None
        if exc.errno in (errno.ELOOP, errno.EMLINK):
            raise LauncherError("unsafe_launcher_dir", "refusing symlinked .launcher runtime dir") from exc
        if exc.errno == errno.ENOTDIR:
            raise LauncherError("unsafe_launcher_dir", "refusing non-directory .launcher runtime dir") from exc
        raise LauncherError("unsafe_launcher_dir", f"cannot open .launcher dir: {exc.strerror or exc}") from exc
    finally:
        if fd is not None and not returned:
            close_fd_quiet(fd)


def validate_and_prepare_start_dirs(abs_state, abs_run, abs_logs, abs_web_lock):
    """Validate ancestor chain, ensure state/run/.launcher dirs safely, and enforce exact 0700."""
    verify_ancestor_chain(os.path.dirname(abs_state))
    if os.path.lexists(abs_state):
        verify_user_dir(abs_state, "PROJ_STATE", require_owner_only=False)
    else:
        os.makedirs(abs_state, mode=0o700, exist_ok=True)
        verify_user_dir(abs_state, "PROJ_STATE", require_owner_only=False)

    verify_contained_subdir(abs_state, abs_run, "PROJ_WEB_RUN")
    verify_contained_subdir(abs_state, abs_logs, "PROJ_WEB_LOGS")
    verify_contained_file(abs_state, abs_web_lock, "PROJ_WEB_LOCK")

    if not os.path.lexists(abs_run):
        os.makedirs(abs_run, mode=0o700, exist_ok=True)
    verify_user_dir(abs_run, "PROJ_WEB_RUN", require_owner_only=False)

    run_fd, _ = open_dir_nofollow(abs_run, "PROJ_WEB_RUN")
    if run_fd is None:
        raise LauncherError("unsafe_state_dir", f"missing PROJ_WEB_RUN: {abs_run}")
    launcher_dir_fd = None
    try:
        os.fchmod(run_fd, 0o700)
        fst = os.fstat(run_fd)
        if fst.st_uid != os.geteuid() or stat.S_IMODE(fst.st_mode) != 0o700:
            raise LauncherError("unsafe_state_dir", f"failed enforcing 0700 permissions on {abs_run}")

        created_launcher = False
        try:
            os.mkdir(LAUNCHER_SUBDIR, 0o700, dir_fd=run_fd)
            created_launcher = True
        except FileExistsError:
            created_launcher = False
        launcher_dir_fd = open_launcher_dir_nofollow_at(run_fd, require_exact_700=(not created_launcher))
        if launcher_dir_fd is None:
            raise LauncherError("unsafe_launcher_dir", "missing .launcher runtime dir after creation")
        if created_launcher:
            os.fchmod(launcher_dir_fd, 0o700)
            lst = os.fstat(launcher_dir_fd)
            if lst.st_uid != os.geteuid() or stat.S_IMODE(lst.st_mode) != 0o700:
                raise LauncherError("unsafe_launcher_dir", "failed enforcing exact 0700 mode on .launcher dir")

        canon_state = os.path.realpath(abs_state)
        return run_fd, launcher_dir_fd, canon_state
    except Exception:
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(run_fd)
        raise


def validate_readonly_dirs(abs_state, abs_run, abs_logs, abs_web_lock):
    """Strictly read-only path verification for status/stop; returns (run_fd_or_None, launcher_dir_fd_or_None, canon_state)."""
    anc = verify_ancestor_chain(os.path.dirname(abs_state))
    if anc is None:
        return None, None, os.path.abspath(abs_state)
    if not verify_user_dir(abs_state, "PROJ_STATE", require_owner_only=False):
        return None, None, os.path.abspath(abs_state)
    verify_contained_subdir(abs_state, abs_run, "PROJ_WEB_RUN")
    verify_contained_subdir(abs_state, abs_logs, "PROJ_WEB_LOGS")
    verify_contained_file(abs_state, abs_web_lock, "PROJ_WEB_LOCK")
    canon_state = os.path.realpath(abs_state)
    if not os.path.lexists(abs_run):
        return None, None, canon_state
    verify_user_dir(abs_run, "PROJ_WEB_RUN", require_owner_only=False)
    run_fd, _ = open_dir_nofollow(abs_run, "PROJ_WEB_RUN")
    if run_fd is None:
        return None, None, canon_state
    try:
        launcher_dir_fd = open_launcher_dir_nofollow_at(run_fd, require_exact_700=True)
        return run_fd, launcher_dir_fd, canon_state
    except Exception:
        close_fd_quiet(run_fd)
        raise


def preflight_pidfd():
    if not (hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")):
        raise LauncherError("unverifiable", "os.pidfd_open or signal.pidfd_send_signal unavailable")
    self_pid = os.getpid()
    pfd = None
    try:
        pfd = os.pidfd_open(self_pid, 0)
        if fdinfo_pid(pfd) != self_pid:
            raise LauncherError("unverifiable", "pidfd fdinfo mismatch")
        if read_proc_stat(self_pid) is None:
            raise LauncherError("unverifiable", "cannot read /proc/self/stat")
        with open("/proc/self/environ", "rb") as fh:
            fh.read(1)
        signal.pidfd_send_signal(pfd, 0)
    except LauncherError:
        raise
    except OSError as exc:
        raise LauncherError("unverifiable", f"kernel pidfd preflight failed ({exc.strerror or exc})") from exc
    finally:
        if pfd is not None:
            try:
                os.close(pfd)
            except OSError:
                pass


def fdinfo_pid(pfd):
    with open(f"/proc/self/fdinfo/{pfd}", "r", encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            if line.startswith("Pid:"):
                val = line.split(":", 1)[1].strip()
                if val == "-1":
                    return -1
                if val.isdigit():
                    return int(val)
                raise LauncherError("unverifiable", "invalid fdinfo Pid value")
    raise LauncherError("unverifiable", "missing fdinfo Pid field")


def read_proc_stat(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read().strip()
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ESRCH):
            return None
        raise LauncherError("unverifiable", f"cannot read /proc/{pid}/stat") from exc
    rparen = raw.rfind(")")
    if rparen == -1:
        raise LauncherError("unverifiable", f"malformed /proc/{pid}/stat")
    fields = raw[rparen + 2 :].split()
    if len(fields) <= 19:
        raise LauncherError("unverifiable", f"truncated /proc/{pid}/stat")
    state = fields[0]
    if state in ("Z", "X", "x"):
        return None
    try:
        ppid = int(fields[1])
        pgid = int(fields[2])
    except ValueError as exc:
        raise LauncherError("unverifiable", f"invalid /proc/{pid}/stat fields") from exc
    return state, ppid, pgid, fields[19]


def read_proc_cmdline(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as fh:
            data = fh.read(64 * 1024)
    except OSError:
        return None
    if not data:
        return []
    parts = data.split(b"\0")
    if parts and parts[-1] == b"":
        parts = parts[:-1]
    return [p.decode("utf-8", errors="replace") for p in parts]


def launcher_cmdline_matches(pid):
    argv = read_proc_cmdline(pid)
    if not argv or len(argv) < 2:
        return False
    return os.path.basename(argv[1]) == "web-launcher.py"


def open_regular_at(dir_fd, filename, max_bytes=64 * 1024, required_mode=None):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = None
    try:
        fd = os.open(filename, flags, dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return None, None
        if exc.errno in (errno.ELOOP, errno.EMLINK):
            raise LauncherError("unsafe_meta", f"refusing symlinked {filename}") from exc
        raise LauncherError("unsafe_meta", f"cannot open {filename}: {exc.strerror or exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise LauncherError("unsafe_meta", f"refusing non-regular {filename}")
        if st.st_uid != os.geteuid():
            raise LauncherError("unsafe_meta", f"refusing {filename} owned by another user")
        if required_mode is not None and stat.S_IMODE(st.st_mode) != required_mode:
            raise LauncherError("unsafe_meta", f"refusing {filename} without exact mode {oct(required_mode)}")
        if st.st_size > max_bytes:
            raise LauncherError("unsafe_meta", f"{filename} exceeds {max_bytes} bytes")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise LauncherError("unsafe_meta", f"{filename} exceeds {max_bytes} bytes")
            chunks.append(chunk)
        return b"".join(chunks), st
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def atomic_write_meta_at(abs_run, run_fd, filename, payload):
    my_uid = os.geteuid()
    try:
        est = os.lstat(filename, dir_fd=run_fd)
        if stat.S_ISLNK(est.st_mode) or not stat.S_ISREG(est.st_mode) or est.st_uid != my_uid:
            raise LauncherError("unsafe_meta", f"refusing unsafe existing {filename}")
    except OSError as exc:
        if exc.errno != errno.ENOENT:
            raise LauncherError("unsafe_meta", f"cannot stat {filename}") from exc

    fd, tmp_path = tempfile.mkstemp(prefix=f".{filename}.tmp.", dir=abs_run)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, separators=(",", ":"))
            fh.write("\n")
        os.replace(tmp_path, filename, dst_dir_fd=run_fd)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def inspect_socket_fd_at(run_fd, sock_name="launcher.sock"):
    """Open socket inode safely via O_PATH | O_NOFOLLOW; returns (sfd_or_None, error_code_or_None)."""
    my_uid = os.geteuid()
    opath_flag = getattr(os, "O_PATH", 0)
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    if opath_flag:
        try:
            sfd = os.open(sock_name, opath_flag | nofollow, dir_fd=run_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return None, None
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                return None, "launcher_socket_symlink"
            return None, "launcher_socket_unreadable"
        try:
            st = os.fstat(sfd)
        except OSError:
            os.close(sfd)
            return None, "launcher_socket_unreadable"
        if stat.S_ISLNK(st.st_mode):
            os.close(sfd)
            return None, "launcher_socket_symlink"
        if not stat.S_ISSOCK(st.st_mode):
            os.close(sfd)
            return None, "launcher_socket_not_socket"
        if st.st_uid != my_uid:
            os.close(sfd)
            return None, "launcher_socket_owner_mismatch"
        if stat.S_IMODE(st.st_mode) != 0o600:
            os.close(sfd)
            return None, "launcher_socket_unsafe_permissions"
        return sfd, None

    try:
        st = os.lstat(sock_name, dir_fd=run_fd)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return None, None
        return None, "launcher_socket_unreadable"
    if stat.S_ISLNK(st.st_mode):
        return None, "launcher_socket_symlink"
    if not stat.S_ISSOCK(st.st_mode):
        return None, "launcher_socket_not_socket"
    if st.st_uid != my_uid:
        return None, "launcher_socket_owner_mismatch"
    if stat.S_IMODE(st.st_mode) != 0o600:
        return None, "launcher_socket_unsafe_permissions"
    return -1, None


def connect_socket_via_run_fd(run_fd, sock_name="launcher.sock", timeout=SOCKET_IO_TIMEOUT_SEC):
    sfd, err = inspect_socket_fd_at(run_fd, sock_name)
    if err is not None:
        raise LauncherError(err, f"refusing unsafe launcher socket ({err})")
    if sfd is None:
        raise FileNotFoundError(errno.ENOENT, "missing launcher socket")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        if sfd >= 0:
            sock.connect(f"/proc/self/fd/{sfd}")
        else:
            raise LauncherError("unverifiable", "O_PATH unavailable for safe Unix socket connect")
        return sock
    except Exception:
        sock.close()
        raise
    finally:
        if sfd is not None and sfd >= 0:
            try:
                os.close(sfd)
            except OSError:
                pass


class LineReader:
    def __init__(self, conn, max_bytes=MAX_SOCKET_PAYLOAD_BYTES):
        self.conn = conn
        self.max_bytes = max_bytes
        self.buf = bytearray()

    def recv_json(self, timeout=PHASE_TIMEOUT_SEC, capture_fds=False):
        deadline = time.monotonic() + timeout
        collected_fds = []
        cmsg_space = socket.CMSG_SPACE(array.array("i", [0]).itemsize * 4)
        cmsg_flags = getattr(socket, "MSG_CMSG_CLOEXEC", 0)
        try:
            while True:
                nl = self.buf.find(b"\n")
                if nl != -1:
                    raw_line = bytes(self.buf[:nl])
                    del self.buf[: nl + 1]
                    if not raw_line.strip():
                        return None, collected_fds
                    try:
                        parsed = json.loads(raw_line.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise LauncherError("invalid_request", "malformed JSON request") from exc
                    return parsed, collected_fds

                if len(self.buf) >= self.max_bytes:
                    raise LauncherError("payload_too_large", "socket request exceeds 64 KiB cap")

                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise LauncherError("request_timeout", "socket phase deadline exceeded")

                self.conn.settimeout(rem)
                to_read = min(8192, self.max_bytes - len(self.buf) + 1)
                try:
                    if capture_fds:
                        chunk, ancdata, msg_flags, _ = self.conn.recvmsg(to_read, cmsg_space, cmsg_flags)
                        for cmsg_level, cmsg_type, cmsg_data in ancdata:
                            if cmsg_level == socket.SOL_SOCKET and cmsg_type == socket.SCM_RIGHTS:
                                ints = array.array("i")
                                usable = len(cmsg_data) - (len(cmsg_data) % ints.itemsize)
                                ints.frombytes(cmsg_data[:usable])
                                collected_fds.extend(ints)
                        if (msg_flags & getattr(socket, "MSG_CTRUNC", 0)) != 0 or len(collected_fds) > 1:
                            raise LauncherError("invalid_request", "unexpected ancillary file descriptors")
                    else:
                        chunk = self.conn.recv(to_read)
                except (socket.timeout, TimeoutError) as exc:
                    raise LauncherError("request_timeout", "socket phase deadline exceeded") from exc

                if not chunk:
                    if not self.buf:
                        return None, collected_fds
                    raw_line = bytes(self.buf)
                    self.buf.clear()
                    try:
                        parsed = json.loads(raw_line.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise LauncherError("invalid_request", "malformed JSON request") from exc
                    return parsed, collected_fds

                self.buf.extend(chunk)
                if len(self.buf) > self.max_bytes:
                    raise LauncherError("payload_too_large", "socket request exceeds 64 KiB cap")
        except Exception:
            for fd in collected_fds:
                close_fd_quiet(fd)
            raise


def send_json_line(conn, payload):
    data = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
    conn.sendall(data)


def ping_via_run_fd(launcher_dir_fd, timeout=2.0):
    sock = connect_socket_via_run_fd(launcher_dir_fd, "launcher.sock", timeout=timeout)
    try:
        send_json_line(sock, {"action": "ping"})
        reader = LineReader(sock)
        resp, fds = reader.recv_json(timeout=timeout, capture_fds=False)
        for fd in fds:
            close_fd_quiet(fd)
        if not isinstance(resp, dict) or resp.get("ok") is not True:
            raise LauncherError("launcher_ping_failed", "launcher ping returned invalid response")
        return resp
    finally:
        sock.close()


def verify_launcher_pidfd(pid, meta_pgid, meta_start, expected_state_dir):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1 or pid == os.getpid():
        return None
    my_uid = os.geteuid()
    pfd = None
    try:
        try:
            if os.stat(f"/proc/{pid}").st_uid != my_uid:
                return None
            pfd = os.pidfd_open(pid, 0)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ESRCH):
                return None
            raise LauncherError("unverifiable", f"pidfd_open({pid}) failed") from exc

        if fdinfo_pid(pfd) != pid:
            os.close(pfd)
            return None
        st = read_proc_stat(pid)
        if st is None:
            os.close(pfd)
            return None
        _, live_ppid, live_pgid, live_start = st
        if not meta_start or live_start != meta_start:
            os.close(pfd)
            return None
        if meta_pgid is None or live_pgid != meta_pgid:
            os.close(pfd)
            return None
        if not launcher_cmdline_matches(pid):
            os.close(pfd)
            return None
        try:
            with open(f"/proc/{pid}/environ", "rb") as fh:
                eb = fh.read()
        except OSError:
            os.close(pfd)
            return None
        env = {}
        for entry in eb.split(b"\0"):
            if b"=" in entry:
                ek, ev = entry.split(b"=", 1)
                env[ek.decode("utf-8", errors="surrogateescape")] = ev.decode("utf-8", errors="surrogateescape")
        if env.get("PROJ_STATE") != expected_state_dir:
            os.close(pfd)
            return None
        if fdinfo_pid(pfd) != pid:
            os.close(pfd)
            return None
        return pfd, live_ppid
    except Exception:
        if pfd is not None:
            try:
                os.close(pfd)
            except OSError:
                pass
        raise


def close_other_fds(keep_fds):
    keep = set(keep_fds)
    fds = []
    try:
        for entry in os.listdir("/proc/self/fd"):
            if entry.isdigit():
                fd = int(entry)
                if fd > 2 and fd not in keep:
                    fds.append(fd)
    except OSError:
        fds = [fd for fd in range(3, 1024) if fd not in keep]
    for fd in fds:
        try:
            os.close(fd)
        except OSError:
            pass


def read_proc_starttime_only(pid):
    st = read_proc_stat(pid)
    return st[3] if st is not None else ""


def close_fd_quiet(fd):
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass


def verify_supervisor_pidfd(sup_pid, expected_pgid, expected_start, name, instance_id, canon_state):
    my_uid = os.geteuid()
    if os.stat(f"/proc/{sup_pid}").st_uid != my_uid:
        raise RuntimeError("supervisor uid mismatch")
    pfd = os.pidfd_open(sup_pid, 0)
    try:
        if fdinfo_pid(pfd) != sup_pid:
            raise RuntimeError("supervisor pidfd mismatch")
        st = read_proc_stat(sup_pid)
        if st is None:
            raise RuntimeError("supervisor exited during handshake")
        _, live_ppid, live_pgid, live_start = st
        if live_pgid != expected_pgid or (expected_start and live_start != expected_start):
            raise RuntimeError("supervisor stat mismatch during handshake")
        with open(f"/proc/{sup_pid}/environ", "rb") as fh:
            eb = fh.read()
        env = {}
        for entry in eb.split(b"\0"):
            if b"=" in entry:
                ek, ev = entry.split(b"=", 1)
                env[ek.decode("utf-8", errors="surrogateescape")] = ev.decode("utf-8", errors="surrogateescape")
        if (
            env.get("PROJ_WEB_MANAGED") != "1"
            or env.get("PROJ_WEB_NAME") != name
            or env.get("PROJ_WEB_SERVICE") != name
            or env.get("PROJ_WEB_INSTANCE_ID") != instance_id
            or env.get("PROJ_WEB_STATE_DIR") != canon_state
            or fdinfo_pid(pfd) != sup_pid
        ):
            raise RuntimeError("supervisor environ verification failed")
        return pfd, live_ppid
    except Exception:
        close_fd_quiet(pfd)
        raise


def terminate_supervisor_pidfd(sup_pfd):
    if sup_pfd is None:
        return True
    try:
        poller = select.poll()
        poller.register(sup_pfd, select.POLLIN)
        if poller.poll(1000):
            return True
        signal.pidfd_send_signal(sup_pfd, signal.SIGTERM)
        if poller.poll(500):
            return True
        signal.pidfd_send_signal(sup_pfd, signal.SIGKILL)
        if poller.poll(500):
            return True
        return False
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return True
        return False


def clamp_int_val(raw_val, default_val, min_val, max_val, field_name):
    if raw_val is None:
        return default_val
    if not isinstance(raw_val, int) or isinstance(raw_val, bool):
        raise LauncherError("invalid_request", f"field '{field_name}' must be an integer")
    return max(min_val, min(max_val, raw_val))


def open_web_lock_nofollow(canon_state, abs_web_lock):
    """Open PROJ_WEB_LOCK strictly anchored to PROJ_STATE with O_NOFOLLOW; return (fd_or_None, stat_or_None)."""
    verify_contained_file(canon_state, abs_web_lock, "PROJ_WEB_LOCK")
    rel = os.path.relpath(os.path.abspath(abs_web_lock), os.path.abspath(canon_state))
    parts = [p for p in rel.split(os.sep) if p and p != "."]
    if not parts or parts[0] == "..":
        raise LauncherError("unsafe_web_lock", "PROJ_WEB_LOCK escapes PROJ_STATE")

    cur_fd, _ = open_dir_nofollow(canon_state, "PROJ_STATE")
    if cur_fd is None:
        return None, None
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    my_uid = os.geteuid()
    try:
        for seg in parts[:-1]:
            try:
                nxt_fd = os.open(seg, dir_flags, dir_fd=cur_fd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    return None, None
                if exc.errno in (errno.ELOOP, errno.EMLINK, errno.ENOTDIR):
                    raise LauncherError("unsafe_web_lock", "refusing unsafe directory in PROJ_WEB_LOCK path") from exc
                raise LauncherError("unsafe_web_lock", "cannot open PROJ_WEB_LOCK parent directory") from exc
            close_fd_quiet(cur_fd)
            cur_fd = nxt_fd
            dst = os.fstat(cur_fd)
            if not stat.S_ISDIR(dst.st_mode) or dst.st_uid != my_uid or (dst.st_mode & 0o022) != 0:
                raise LauncherError("unsafe_web_lock", "refusing unsafe owner/mode on PROJ_WEB_LOCK directory")

        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            lock_fd = os.open(parts[-1], flags, dir_fd=cur_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return None, None
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                raise LauncherError("unsafe_web_lock", "refusing symlinked web.lock") from exc
            if exc.errno in (errno.ENXIO, errno.EISDIR):
                raise LauncherError("unsafe_web_lock", "refusing non-regular web.lock") from exc
            raise LauncherError("unsafe_web_lock", f"cannot open web.lock: {exc.strerror or exc}") from exc

        try:
            lst = os.fstat(lock_fd)
            if not stat.S_ISREG(lst.st_mode) or lst.st_uid != my_uid or (lst.st_mode & 0o022) != 0:
                raise LauncherError("unsafe_web_lock", "refusing unsafe owner/mode on web.lock")
            return lock_fd, lst
        except Exception:
            close_fd_quiet(lock_fd)
            raise
    finally:
        close_fd_quiet(cur_fd)


def inspect_fdinfo_flock(fd, expected_dev, expected_ino):
    """Read /proc/self/fdinfo/<fd> strictly read-only for an active FLOCK ADVISORY lock on (expected_dev, expected_ino)."""
    exp_maj = os.major(expected_dev)
    exp_min = os.minor(expected_dev)
    saw_read = False
    try:
        with open(f"/proc/self/fdinfo/{fd}", "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if not line.startswith("lock:"):
                    continue
                parts = line.split(":", 1)[1].strip().split()
                if len(parts) < 6 or parts[1] != "FLOCK" or parts[2] != "ADVISORY":
                    continue
                dev_ino = parts[5].split(":")
                if len(dev_ino) != 3:
                    continue
                try:
                    maj = int(dev_ino[0], 16)
                    min_ = int(dev_ino[1], 16)
                    ino = int(dev_ino[2], 10)
                except ValueError:
                    continue
                if maj != exp_maj or min_ != exp_min or ino != expected_ino:
                    continue
                if parts[3] == "WRITE":
                    return "WRITE"
                if parts[3] == "READ":
                    saw_read = True
    except OSError:
        return None
    return "READ" if saw_read else None


def verify_held_web_lock_fd(supplied_fd, canon_state, abs_web_lock):
    """Prove read-only that supplied_fd is an already-held LOCK_EX OFD for PROJ_WEB_LOCK without calling flock() on it."""
    probe_fd, cst = open_web_lock_nofollow(canon_state, abs_web_lock)
    if probe_fd is None or cst is None:
        raise LauncherError("web_lock_not_held", "web.lock does not exist")
    exclusive_held_somewhere = False
    try:
        try:
            fcntl.flock(probe_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            try:
                fcntl.flock(probe_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            exclusive_held_somewhere = False
        except BlockingIOError:
            exclusive_held_somewhere = True
    finally:
        close_fd_quiet(probe_fd)

    if supplied_fd is None:
        if exclusive_held_somewhere:
            raise LauncherError("web_lock_owner_mismatch", "missing SCM_RIGHTS web.lock descriptor")
        raise LauncherError("web_lock_not_held", "web.lock is not currently held")

    try:
        pst = os.fstat(supplied_fd)
    except OSError as exc:
        raise LauncherError("web_lock_owner_mismatch", "invalid peer web.lock descriptor") from exc
    if not stat.S_ISREG(pst.st_mode) or (pst.st_dev, pst.st_ino) != (cst.st_dev, cst.st_ino):
        raise LauncherError("web_lock_owner_mismatch", "peer descriptor does not match web.lock inode")

    flock_mode = inspect_fdinfo_flock(supplied_fd, cst.st_dev, cst.st_ino)
    if flock_mode == "READ":
        raise LauncherError("web_lock_not_exclusive", "peer web.lock descriptor holds shared LOCK_SH")
    if flock_mode != "WRITE":
        if exclusive_held_somewhere:
            raise LauncherError("web_lock_owner_mismatch", "peer descriptor does not own exclusive web.lock flock")
        raise LauncherError("web_lock_not_held", "peer web.lock descriptor is unlocked")
    if not exclusive_held_somewhere:
        raise LauncherError("web_lock_not_held", "web.lock exclusive lock check failed")


def validate_committed_meta(run_fd, name, port, sup_pid, sup_pgid, sup_starttime, instance_id, canon_state):
    try:
        meta_bytes, _ = open_regular_at(run_fd, f"{name}.meta", max_bytes=64 * 1024, required_mode=0o600)
    except LauncherError:
        return False
    if meta_bytes is None:
        return False
    try:
        meta = json.loads(meta_bytes.decode("utf-8"))
    except Exception:
        return False
    if not isinstance(meta, dict):
        return False
    pid_val = meta.get("pid")
    pgid_val = meta.get("pgid")
    port_val = meta.get("port")
    return (
        meta.get("name") == name
        and isinstance(port_val, int)
        and not isinstance(port_val, bool)
        and port_val == port
        and isinstance(pid_val, int)
        and not isinstance(pid_val, bool)
        and pid_val == sup_pid
        and isinstance(pgid_val, int)
        and not isinstance(pgid_val, bool)
        and pgid_val == sup_pgid
        and str(meta.get("starttime") or "") == sup_starttime
        and str(meta.get("instance_id") or "") == instance_id
        and meta.get("supervised") is True
        and meta.get("state_dir") == canon_state
    )


def handle_launch_request(conn, reader, req, peer_fds, canon_state, abs_logs, abs_run, abs_web_lock, launcher_clean_env):
    if not isinstance(req, dict):
        send_json_line(conn, {"ok": False, "error_code": "invalid_request"})
        return
    extra = set(req.keys()) - ALLOWED_LAUNCH_KEYS
    if extra:
        log_launcher_event("invalid_request", code="unexpected_fields")
        send_json_line(conn, {"ok": False, "error_code": "unexpected_fields"})
        return

    name = req.get("name")
    if not isinstance(name, str) or not SERVICE_NAME_RE.match(name) or CONTROL_CHAR_RE.search(name):
        log_launcher_event("invalid_request", code="invalid_service_name")
        send_json_line(conn, {"ok": False, "error_code": "invalid_service_name"})
        return

    port = req.get("port")
    if not isinstance(port, int) or isinstance(port, bool) or port < 1 or port > 65535:
        log_launcher_event("invalid_request", name=name, code="invalid_port")
        send_json_line(conn, {"ok": False, "error_code": "invalid_port"})
        return

    req_state_dir = req.get("state_dir")
    if (
        not isinstance(req_state_dir, str)
        or not req_state_dir
        or CONTROL_CHAR_RE.search(req_state_dir)
        or os.path.realpath(os.path.abspath(req_state_dir)) != canon_state
    ):
        log_launcher_event("invalid_request", name=name, code="state_dir_mismatch")
        send_json_line(conn, {"ok": False, "error_code": "state_dir_mismatch"})
        return

    command = req.get("command")
    if (
        not isinstance(command, str)
        or not command.strip()
        or len(command) > 16384
        or CONTROL_CHAR_RE.search(command)
    ):
        log_launcher_event("invalid_request", name=name, code="invalid_command")
        send_json_line(conn, {"ok": False, "error_code": "invalid_command"})
        return

    cwd = req.get("cwd")
    if not isinstance(cwd, str) or not cwd or CONTROL_CHAR_RE.search(cwd) or not os.path.isabs(cwd) or not os.path.isdir(cwd):
        log_launcher_event("invalid_request", name=name, code="invalid_cwd")
        send_json_line(conn, {"ok": False, "error_code": "invalid_cwd"})
        return

    raw_inst = req.get("instance_id")
    if raw_inst is None:
        instance_id = secrets.token_hex(16)
    elif isinstance(raw_inst, str) and INSTANCE_ID_RE.match(raw_inst):
        instance_id = raw_inst
    else:
        log_launcher_event("invalid_request", name=name, code="invalid_instance_id")
        send_json_line(conn, {"ok": False, "error_code": "invalid_instance_id"})
        return

    try:
        backoff_initial_ms = clamp_int_val(req.get("backoff_initial_ms"), 1000, 50, 60000, "backoff_initial_ms")
        backoff_max_ms = clamp_int_val(req.get("backoff_max_ms"), 30000, backoff_initial_ms, 300000, "backoff_max_ms")
        stable_uptime_ms = clamp_int_val(req.get("stable_uptime_ms"), 60000, 100, 600000, "stable_uptime_ms")
        stop_grace_ms = clamp_int_val(req.get("stop_grace_ms"), 4000, 200, 30000, "stop_grace_ms")
    except LauncherError as exc:
        log_launcher_event("invalid_request", name=name, code=exc.code)
        send_json_line(conn, {"ok": False, "error_code": exc.code})
        return

    if len(peer_fds) > 1:
        while peer_fds:
            close_fd_quiet(peer_fds.pop())
        log_launcher_event("launch_failed", name=name, code="web_lock_owner_mismatch")
        send_json_line(conn, {"ok": False, "error_code": "web_lock_owner_mismatch"})
        return

    held_lock_fd = peer_fds.pop(0) if peer_fds else None
    logs_fd = None
    run_fd = None
    log_fd = None
    cfg_r = cfg_w = ready_r = ready_w = go_r = go_w = None
    sup_pfd = None
    try:
        try:
            verify_held_web_lock_fd(held_lock_fd, canon_state, abs_web_lock)
        except LauncherError as exc:
            log_launcher_event("launch_failed", name=name, code=exc.code)
            send_json_line(conn, {"ok": False, "error_code": exc.code})
            return

        supervisor_script = os.path.join(os.path.dirname(os.path.realpath(__file__)), "web-supervisor.py")
        if not os.path.isfile(supervisor_script) or os.path.islink(supervisor_script):
            log_launcher_event("launch_failed", name=name, code="missing_supervisor")
            send_json_line(conn, {"ok": False, "error_code": "missing_supervisor"})
            return

        my_uid = os.geteuid()
        try:
            verify_contained_subdir(canon_state, abs_logs, "PROJ_WEB_LOGS")
            verify_contained_subdir(canon_state, abs_run, "PROJ_WEB_RUN")
            if not os.path.lexists(abs_logs):
                os.makedirs(abs_logs, mode=0o700, exist_ok=True)
            logs_fd, _ = open_dir_nofollow(abs_logs, "PROJ_WEB_LOGS")
            run_fd, _ = open_dir_nofollow(abs_run, "PROJ_WEB_RUN")
            if logs_fd is None or run_fd is None:
                log_launcher_event("launch_failed", name=name, code="unsafe_runtime_dir")
                send_json_line(conn, {"ok": False, "error_code": "unsafe_runtime_dir"})
                return
        except LauncherError as exc:
            log_launcher_event("launch_failed", name=name, code=exc.code)
            send_json_line(conn, {"ok": False, "error_code": exc.code})
            return
        for fname in (f"{name}.meta", f"{name}.supervisor.json", f"{name}.stopped"):
            try:
                fst = os.lstat(fname, dir_fd=run_fd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    continue
                raise LauncherError("unsafe_runtime_file", f"cannot stat {fname}") from exc
            if stat.S_ISLNK(fst.st_mode) or not stat.S_ISREG(fst.st_mode) or fst.st_uid != my_uid:
                raise LauncherError("unsafe_runtime_file", f"unsafe runtime file {fname}")

        log_flags = (
            os.O_WRONLY
            | os.O_CREAT
            | os.O_APPEND
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_NONBLOCK", 0)
        )
        try:
            log_fd = os.open(f"{name}.log", log_flags, 0o600, dir_fd=logs_fd)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                raise LauncherError("unsafe_log_file", "refusing symlinked log file") from exc
            raise LauncherError("log_open_failed", "failed opening service log file") from exc
        lst = os.fstat(log_fd)
        if not stat.S_ISREG(lst.st_mode) or lst.st_uid != my_uid:
            raise LauncherError("unsafe_log_file", "unsafe log file type or owner")
        os.fchmod(log_fd, 0o600)
        if hasattr(os, "O_NONBLOCK"):
            log_fl = fcntl.fcntl(log_fd, fcntl.F_GETFL)
            if log_fl & os.O_NONBLOCK:
                fcntl.fcntl(log_fd, fcntl.F_SETFL, log_fl & ~os.O_NONBLOCK)

        sup_env = dict(launcher_clean_env)
        sup_env.update({
            "PROJ_WEB_MANAGED": "1",
            "PROJ_WEB_NAME": name,
            "PROJ_WEB_SERVICE": name,
            "PROJ_WEB_PORT": str(port),
            "PROJ_WEB_INSTANCE_ID": instance_id,
            "PROJ_WEB_STATE_DIR": canon_state,
        })

        launch_spec = json.dumps({
            "name": name,
            "port": port,
            "command": command,
            "cwd": cwd,
            "state_dir": canon_state,
            "logs_dir": abs_logs,
            "run_dir": abs_run,
            "instance_id": instance_id,
            "backoff_initial_ms": backoff_initial_ms,
            "backoff_max_ms": backoff_max_ms,
            "stable_uptime_ms": stable_uptime_ms,
            "stop_grace_ms": stop_grace_ms,
        }, separators=(",", ":")).encode("utf-8")

        cfg_r, cfg_w = os.pipe()
        ready_r, ready_w = os.pipe()
        go_r, go_w = os.pipe()

        proc = subprocess.Popen(
            [
                sys.executable,
                supervisor_script,
                "--config-fd", str(cfg_r),
                "--ready-fd", str(ready_w),
                "--go-fd", str(go_r),
                "--name", name,
                "--port", str(port),
            ],
            stdin=subprocess.DEVNULL,
            stdout=log_fd,
            stderr=log_fd,
            env=sup_env,
            pass_fds=(cfg_r, ready_w, go_r),
            close_fds=True,
        )
        close_fd_quiet(cfg_r); cfg_r = None
        close_fd_quiet(ready_w); ready_w = None
        close_fd_quiet(go_r); go_r = None
        close_fd_quiet(log_fd); log_fd = None

        view = memoryview(launch_spec)
        offset = 0
        while offset < len(view):
            written = os.write(cfg_w, view[offset:])
            if written <= 0:
                raise LauncherError("spawn_failed", "short write on supervisor config pipe")
            offset += written
        close_fd_quiet(cfg_w); cfg_w = None

        rc = proc.wait(timeout=10)
        if rc != 0:
            raise LauncherError("spawn_failed", f"supervisor bootstrap exited {rc}")

        ready_chunks = []
        deadline = time.monotonic() + 10.0
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise LauncherError("spawn_timeout", "timed out waiting for supervisor readiness")
            rlist, _, _ = select.select([ready_r], [], [], rem)
            if not rlist:
                raise LauncherError("spawn_timeout", "timed out waiting for supervisor readiness")
            chunk = os.read(ready_r, 4096)
            if not chunk:
                break
            ready_chunks.append(chunk)
            if b"\n" in chunk:
                break
        close_fd_quiet(ready_r); ready_r = None

        ready_raw = b"".join(ready_chunks).decode("utf-8", errors="replace").strip()
        if not ready_raw:
            raise LauncherError("spawn_failed", "supervisor exited before readiness")
        ready_info = json.loads(ready_raw)
        sup_pid = int(ready_info["pid"])
        sup_pgid = int(ready_info["pgid"])
        sup_starttime = str(ready_info.get("starttime") or "")

        sup_pfd, sup_ppid = verify_supervisor_pidfd(
            sup_pid, sup_pgid, sup_starttime, name, instance_id, canon_state
        )

        send_json_line(
            conn,
            {
                "ok": True,
                "phase": "ready",
                "pid": sup_pid,
                "pgid": sup_pgid,
                "starttime": sup_starttime,
                "ppid": sup_ppid,
                "instance_id": instance_id,
            },
        )

        go_msg = None
        go_err_code = "launch_aborted"
        try:
            go_msg, extra_fds = reader.recv_json(timeout=PHASE_TIMEOUT_SEC, capture_fds=False)
            for efd in extra_fds:
                close_fd_quiet(efd)
        except LauncherError as exc:
            go_msg = None
            go_err_code = exc.code
        except Exception:
            go_msg = None

        if isinstance(go_msg, dict) and go_msg.get("action") == "go":
            lock_ok = False
            try:
                verify_held_web_lock_fd(held_lock_fd, canon_state, abs_web_lock)
                lock_ok = True
            except LauncherError as exc:
                go_err_code = exc.code

            if not lock_ok:
                close_fd_quiet(go_w); go_w = None
                confirmed_dead = terminate_supervisor_pidfd(sup_pfd)
                log_launcher_event("launch_aborted", name=name, code=go_err_code, confirmed_dead=confirmed_dead)
                try:
                    send_json_line(
                        conn,
                        {
                            "ok": False,
                            "phase": "aborted",
                            "error_code": go_err_code,
                            "confirmed_dead": confirmed_dead,
                        },
                    )
                except OSError:
                    pass
                return

            if not validate_committed_meta(run_fd, name, port, sup_pid, sup_pgid, sup_starttime, instance_id, canon_state):
                close_fd_quiet(go_w); go_w = None
                confirmed_dead = terminate_supervisor_pidfd(sup_pfd)
                log_launcher_event("launch_aborted", name=name, code="meta_not_committed", confirmed_dead=confirmed_dead)
                try:
                    send_json_line(
                        conn,
                        {
                            "ok": False,
                            "phase": "aborted",
                            "error_code": "meta_not_committed",
                            "confirmed_dead": confirmed_dead,
                        },
                    )
                except OSError:
                    pass
                return

            for fname in (f"{name}.supervisor.json", f"{name}.stopped"):
                try:
                    ust = os.lstat(fname, dir_fd=run_fd)
                    if not stat.S_ISLNK(ust.st_mode) and stat.S_ISREG(ust.st_mode) and ust.st_uid == my_uid:
                        os.unlink(fname, dir_fd=run_fd)
                except FileNotFoundError:
                    pass
                except OSError:
                    pass

            write_all_fd(go_w, b"1")
            close_fd_quiet(go_w); go_w = None
            send_json_line(conn, {"ok": True, "phase": "started", "pid": sup_pid, "ppid": sup_ppid})
            log_launcher_event("launched", name=name, port=port, pid=sup_pid, ppid=sup_ppid)
        else:
            close_fd_quiet(go_w); go_w = None
            confirmed_dead = terminate_supervisor_pidfd(sup_pfd)
            log_launcher_event("launch_aborted", name=name, code=go_err_code, confirmed_dead=confirmed_dead)
            try:
                send_json_line(
                    conn,
                    {
                        "ok": False,
                        "phase": "aborted",
                        "error_code": go_err_code,
                        "confirmed_dead": confirmed_dead,
                    },
                )
            except OSError:
                pass
    except LauncherError as exc:
        close_fd_quiet(go_w); go_w = None
        if sup_pfd is not None:
            terminate_supervisor_pidfd(sup_pfd)
        log_launcher_event("launch_failed", name=name, code=exc.code)
        try:
            send_json_line(conn, {"ok": False, "error_code": exc.code})
        except OSError:
            pass
    except Exception:
        close_fd_quiet(go_w); go_w = None
        if sup_pfd is not None:
            terminate_supervisor_pidfd(sup_pfd)
        log_launcher_event("launch_failed", name=name, code="internal_error")
        try:
            send_json_line(conn, {"ok": False, "error_code": "internal_error"})
        except OSError:
            pass
    finally:
        close_fd_quiet(sup_pfd)
        close_fd_quiet(logs_fd)
        close_fd_quiet(run_fd)
        for fd in (log_fd, cfg_r, cfg_w, ready_r, ready_w, go_r, go_w):
            close_fd_quiet(fd)
        close_fd_quiet(held_lock_fd)


def run_daemon_main(lock_fd, run_fd, launcher_dir_fd, ready_fd, mid_pid, allow_non_pid1):
    # Note: environment was already stripped before execve into --_daemon.
    abs_state, abs_run, abs_logs, abs_web_lock = resolve_paths()
    abs_launcher = os.path.join(abs_run, LAUNCHER_SUBDIR)
    canon_state = os.path.realpath(abs_state)
    launcher_clean_env = strip_launcher_env(os.environ)

    # Wait briefly for intermediate parent to exit so reparenting has completed.
    if mid_pid > 1:
        deadline = time.monotonic() + 1.0
        while os.getppid() == mid_pid and time.monotonic() < deadline:
            time.sleep(0.005)

    daemon_ppid = os.getppid()
    if daemon_ppid != 1 and not allow_non_pid1:
        log_launcher_event("refused_non_pid1", ppid=daemon_ppid, code="not_pid1")
        write_all_fd(
            ready_fd,
            (json.dumps({"ok": False, "error_code": "not_pid1", "ppid": daemon_ppid}) + "\n").encode("utf-8"),
        )
        close_fd_quiet(ready_fd)
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(lock_fd)
        close_fd_quiet(run_fd)
        return 1

    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

    stop_event = threading.Event()
    srv = None
    bound_sock_ino = None
    wrote_meta = False
    sock_abs = os.path.join(abs_launcher, "launcher.sock")

    def on_stop(_signum, _frame):
        stop_event.set()

    signal.signal(signal.SIGTERM, on_stop)
    signal.signal(signal.SIGINT, on_stop)

    try:
        os.fchdir(launcher_dir_fd)
        try:
            st = os.lstat("launcher.sock")
        except OSError as exc:
            if exc.errno != errno.ENOENT:
                raise LauncherError("socket_bind_failed", "cannot inspect existing launcher socket") from exc
            st = None
        if st is not None:
            if (
                stat.S_ISLNK(st.st_mode)
                or not stat.S_ISSOCK(st.st_mode)
                or st.st_uid != os.geteuid()
                or stat.S_IMODE(st.st_mode) != 0o600
            ):
                raise LauncherError("unsafe_socket", "refusing unsafe existing launcher.sock")
            os.unlink("launcher.sock")

        old_umask = os.umask(0o177)
        try:
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind("launcher.sock")
            os.chmod("launcher.sock", 0o600)
            bound_sock_ino = os.lstat("launcher.sock").st_ino
        finally:
            os.umask(old_umask)
        srv.listen(32)
        srv.settimeout(0.25)
        os.chdir("/")

        my_pid = os.getpid()
        my_pgid = os.getpgid(0)
        my_start = read_proc_starttime_only(my_pid)
        meta_payload = {
            "version": LAUNCHER_VERSION,
            "pid": my_pid,
            "pgid": my_pgid,
            "starttime": my_start,
            "uid": os.geteuid(),
            "state_dir": canon_state,
            "socket": sock_abs,
            "started_at": int(time.time()),
            "ppid": daemon_ppid,
        }
        atomic_write_meta_at(abs_launcher, launcher_dir_fd, "launcher.meta", meta_payload)
        wrote_meta = True
        log_launcher_event("started", pid=my_pid, ppid=daemon_ppid)

        write_all_fd(
            ready_fd,
            (
                json.dumps(
                    {
                        "ok": True,
                        "pid": my_pid,
                        "ppid": daemon_ppid,
                        "detached_to_pid1": daemon_ppid == 1,
                    },
                    separators=(",", ":"),
                )
                + "\n"
            ).encode("utf-8"),
        )
        close_fd_quiet(ready_fd)
        ready_fd = None

        sem = threading.Semaphore(MAX_ACTIVE_WORKERS)
        workers = set()
        workers_lock = threading.Lock()

        def handle_conn(c):
            peer_fds = []
            try:
                c.settimeout(PHASE_TIMEOUT_SEC)
                ucred = c.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
                _, peer_uid, _ = struct.unpack("3i", ucred)
                if peer_uid != os.geteuid():
                    log_launcher_event("peer_rejected", uid=peer_uid, code="peer_uid_mismatch")
                    return
                reader = LineReader(c)
                req, peer_fds = reader.recv_json(timeout=PHASE_TIMEOUT_SEC, capture_fds=True)
                if not isinstance(req, dict):
                    log_launcher_event("invalid_request", code="malformed_request")
                    send_json_line(c, {"ok": False, "error_code": "invalid_request"})
                    return
                action = req.get("action")
                if action == "ping":
                    while peer_fds:
                        close_fd_quiet(peer_fds.pop())
                    send_json_line(
                        c,
                        {
                            "ok": True,
                            "pid": my_pid,
                            "ppid": os.getppid(),
                            "detached_to_pid1": os.getppid() == 1,
                            "state_dir": canon_state,
                            "version": LAUNCHER_VERSION,
                        },
                    )
                elif action == "launch":
                    handle_launch_request(
                        c,
                        reader,
                        req,
                        peer_fds,
                        canon_state,
                        abs_logs,
                        abs_run,
                        abs_web_lock,
                        launcher_clean_env,
                    )
                else:
                    log_launcher_event("invalid_request", code="unknown_action")
                    send_json_line(c, {"ok": False, "error_code": "unknown_action"})
            except LauncherError as exc:
                log_launcher_event("invalid_request", code=exc.code)
                try:
                    send_json_line(c, {"ok": False, "error_code": exc.code})
                except OSError:
                    pass
            except Exception:
                log_launcher_event("invalid_request", code="request_error")
                try:
                    send_json_line(c, {"ok": False, "error_code": "request_error"})
                except OSError:
                    pass
            finally:
                for pfd in peer_fds:
                    close_fd_quiet(pfd)
                try:
                    c.close()
                except OSError:
                    pass
                sem.release()
                with workers_lock:
                    workers.discard(threading.current_thread())

        while not stop_event.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError as exc:
                if exc.errno == errno.EINTR:
                    continue
                if stop_event.is_set():
                    break
                continue
            if not sem.acquire(blocking=False):
                try:
                    send_json_line(conn, {"ok": False, "error_code": "busy"})
                except OSError:
                    pass
                conn.close()
                continue
            t = threading.Thread(target=handle_conn, args=(conn,), daemon=True)
            with workers_lock:
                workers.add(t)
            t.start()

        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            with workers_lock:
                snapshot = list(workers)
            if not snapshot:
                break
            for t in snapshot:
                rem = max(0.01, deadline - time.monotonic())
                t.join(timeout=rem)

        log_launcher_event("stopped", pid=my_pid)
        return 0
    except LauncherError as exc:
        if ready_fd is not None:
            write_all_fd(
                ready_fd,
                (json.dumps({"ok": False, "error_code": exc.code}) + "\n").encode("utf-8"),
            )
        return 1
    except Exception:
        if ready_fd is not None:
            write_all_fd(
                ready_fd,
                (json.dumps({"ok": False, "error_code": "daemon_startup_error"}) + "\n").encode("utf-8"),
            )
        return 1
    finally:
        close_fd_quiet(ready_fd)
        if srv is not None:
            try:
                srv.close()
            except OSError:
                pass
        if bound_sock_ino is not None:
            try:
                sst = os.lstat("launcher.sock", dir_fd=launcher_dir_fd)
                if stat.S_ISSOCK(sst.st_mode) and sst.st_uid == os.geteuid() and sst.st_ino == bound_sock_ino:
                    os.unlink("launcher.sock", dir_fd=launcher_dir_fd)
            except OSError:
                pass
        if wrote_meta:
            try:
                mst = os.lstat("launcher.meta", dir_fd=launcher_dir_fd)
                if stat.S_ISREG(mst.st_mode) and mst.st_uid == os.geteuid():
                    os.unlink("launcher.meta", dir_fd=launcher_dir_fd)
            except OSError:
                pass
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(run_fd)
        close_fd_quiet(lock_fd)


def inspect_launcher_status():
    abs_state, abs_run, abs_logs, abs_web_lock = resolve_paths()
    sock_abs = os.path.join(abs_run, LAUNCHER_SUBDIR, "launcher.sock")
    try:
        preflight_pidfd()
    except LauncherError as exc:
        return {
            "status": "unverifiable",
            "running": False,
            "pid": 0,
            "ppid": None,
            "detached_to_pid1": None,
            "socket": sock_abs,
            "socket_safe": False,
            "state_dir": abs_state,
            "error_code": exc.code,
            "detail": str(exc),
        }, 1

    run_fd = None
    launcher_dir_fd = None
    try:
        run_fd, launcher_dir_fd, canon_state = validate_readonly_dirs(abs_state, abs_run, abs_logs, abs_web_lock)
    except LauncherError as exc:
        return {
            "status": "unsafe",
            "running": False,
            "pid": 0,
            "ppid": None,
            "detached_to_pid1": None,
            "socket": sock_abs,
            "socket_safe": False,
            "state_dir": abs_state,
            "error_code": exc.code,
            "detail": str(exc),
        }, 1

    if run_fd is None or launcher_dir_fd is None:
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(run_fd)
        return {
            "status": "stopped",
            "running": False,
            "pid": 0,
            "ppid": None,
            "detached_to_pid1": None,
            "socket": sock_abs,
            "socket_safe": True,
            "state_dir": canon_state,
            "error_code": None,
            "detail": "launcher is not running",
        }, 0

    try:
        sfd, sock_err = inspect_socket_fd_at(launcher_dir_fd, "launcher.sock")
        if sfd is not None and sfd >= 0:
            os.close(sfd)
        if sock_err is not None:
            return {
                "status": "unsafe",
                "running": False,
                "pid": 0,
                "ppid": None,
                "detached_to_pid1": None,
                "socket": sock_abs,
                "socket_safe": False,
                "state_dir": canon_state,
                "error_code": sock_err,
                "detail": f"unsafe launcher socket ({sock_err})",
            }, 1
        has_sock = sfd is not None

        try:
            meta_bytes, _ = open_regular_at(launcher_dir_fd, "launcher.meta", required_mode=0o600)
        except LauncherError as exc:
            return {
                "status": "unsafe",
                "running": False,
                "pid": 0,
                "ppid": None,
                "detached_to_pid1": None,
                "socket": sock_abs,
                "socket_safe": True,
                "state_dir": canon_state,
                "error_code": exc.code,
                "detail": str(exc),
            }, 1

        if meta_bytes is None and not has_sock:
            return {
                "status": "stopped",
                "running": False,
                "pid": 0,
                "ppid": None,
                "detached_to_pid1": None,
                "socket": sock_abs,
                "socket_safe": True,
                "state_dir": canon_state,
                "error_code": None,
                "detail": "launcher is not running",
            }, 0

        meta = None
        if meta_bytes is not None:
            try:
                parsed = json.loads(meta_bytes.decode("utf-8"))
                if isinstance(parsed, dict) and parsed.get("state_dir") == canon_state:
                    meta = parsed
            except Exception:
                meta = None

        if meta is None:
            return {
                "status": "stale" if has_sock else "unsafe",
                "running": False,
                "pid": 0,
                "ppid": None,
                "detached_to_pid1": None,
                "socket": sock_abs,
                "socket_safe": True,
                "state_dir": canon_state,
                "error_code": "launcher_stale" if has_sock else "corrupt_launcher_meta",
                "detail": "launcher metadata missing or unreadable",
            }, (0 if has_sock else 1)

        rec_pid = meta.get("pid")
        meta_pgid = meta.get("pgid")
        meta_start = str(meta.get("starttime") or "")
        verified = verify_launcher_pidfd(rec_pid, meta_pgid, meta_start, canon_state)
        if verified is None:
            return {
                "status": "stale",
                "running": False,
                "pid": 0,
                "ppid": None,
                "detached_to_pid1": None,
                "socket": sock_abs,
                "socket_safe": True,
                "state_dir": canon_state,
                "error_code": "launcher_stale",
                "detail": "launcher process is not running (stale metadata/socket)",
            }, 0

        pfd, live_ppid = verified
        os.close(pfd)

        if not has_sock:
            return {
                "status": "unsafe",
                "running": False,
                "pid": rec_pid,
                "ppid": live_ppid,
                "detached_to_pid1": live_ppid == 1,
                "socket": sock_abs,
                "socket_safe": False,
                "state_dir": canon_state,
                "error_code": "launcher_socket_missing",
                "detail": "launcher process alive but launcher.sock is missing",
            }, 1

        try:
            ping = ping_via_run_fd(launcher_dir_fd)
        except LauncherError as exc:
            return {
                "status": "unsafe",
                "running": False,
                "pid": rec_pid,
                "ppid": live_ppid,
                "detached_to_pid1": live_ppid == 1,
                "socket": sock_abs,
                "socket_safe": False,
                "state_dir": canon_state,
                "error_code": exc.code,
                "detail": str(exc),
            }, 1
        except OSError:
            return {
                "status": "unsafe",
                "running": False,
                "pid": rec_pid,
                "ppid": live_ppid,
                "detached_to_pid1": live_ppid == 1,
                "socket": sock_abs,
                "socket_safe": True,
                "state_dir": canon_state,
                "error_code": "launcher_ping_failed",
                "detail": "launcher socket ping failed",
            }, 1

        if ping.get("pid") != rec_pid or ping.get("state_dir") != canon_state:
            return {
                "status": "unsafe",
                "running": False,
                "pid": rec_pid,
                "ppid": live_ppid,
                "detached_to_pid1": live_ppid == 1,
                "socket": sock_abs,
                "socket_safe": False,
                "state_dir": canon_state,
                "error_code": "launcher_identity_mismatch",
                "detail": "launcher socket identity mismatch",
            }, 1

        return {
            "status": "running",
            "running": True,
            "pid": rec_pid,
            "ppid": live_ppid,
            "detached_to_pid1": live_ppid == 1,
            "socket": sock_abs,
            "socket_safe": True,
            "state_dir": canon_state,
            "error_code": None,
            "detail": (
                "launcher running detached under PID 1"
                if live_ppid == 1
                else f"launcher running under non-PID-1 parent (ppid={live_ppid})"
            ),
        }, 0
    except LauncherError as exc:
        return {
            "status": "unverifiable" if exc.code == "unverifiable" else "unsafe",
            "running": False,
            "pid": 0,
            "ppid": None,
            "detached_to_pid1": None,
            "socket": sock_abs,
            "socket_safe": False,
            "state_dir": abs_state,
            "error_code": exc.code,
            "detail": str(exc),
        }, 1
    finally:
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(run_fd)


def cmd_start(allow_non_pid1):
    preflight_pidfd()
    abs_state, abs_run, abs_logs, abs_web_lock = resolve_paths()
    run_fd, launcher_dir_fd, canon_state = validate_and_prepare_start_dirs(
        abs_state, abs_run, abs_logs, abs_web_lock
    )
    sock_abs = os.path.join(abs_run, LAUNCHER_SUBDIR, "launcher.sock")

    def open_and_check_lock():
        lflags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            lfd = os.open("launcher.lock", lflags, 0o600, dir_fd=launcher_dir_fd)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                raise LauncherError("unsafe_lock", "refusing symlinked launcher.lock") from exc
            raise LauncherError("lock_open_failed", f"cannot open launcher.lock: {exc.strerror or exc}") from exc
        try:
            lst_inner = os.fstat(lfd)
            if not stat.S_ISREG(lst_inner.st_mode) or lst_inner.st_uid != os.geteuid():
                raise LauncherError("unsafe_lock", "refusing non-regular or foreign launcher.lock")
            os.fchmod(lfd, 0o600)
            return lfd, os.fstat(lfd)
        except Exception:
            close_fd_quiet(lfd)
            raise

    lock_fd = None
    try:
        sfd, sock_err = inspect_socket_fd_at(launcher_dir_fd, "launcher.sock")
        if sfd is not None and sfd >= 0:
            os.close(sfd)
        if sock_err is not None and sock_err != "launcher_socket_unsafe_permissions":
            raise LauncherError(sock_err, f"refusing unsafe existing launcher.sock ({sock_err})")

        lock_fd, lst = open_and_check_lock()
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            lock_acquired = True
        except BlockingIOError:
            lock_acquired = False

        if not lock_acquired:
            deadline = time.monotonic() + 3.0
            last_info = None
            while time.monotonic() < deadline:
                info, _ = inspect_launcher_status()
                last_info = info
                if info["status"] == "running":
                    if not allow_non_pid1 and not info["detached_to_pid1"]:
                        raise LauncherError(
                            "not_pid1",
                            f"existing launcher pid={info['pid']} is trapped under ppid={info['ppid']} (expected PID 1)",
                        )
                    return {
                        "action": "already_running",
                        "status": "running",
                        "pid": info["pid"],
                        "ppid": info["ppid"],
                        "detached_to_pid1": info["detached_to_pid1"],
                        "socket": info["socket"],
                        "socket_safe": info["socket_safe"],
                    }, 0
                if info["status"] == "unsafe":
                    raise LauncherError(info.get("error_code") or "unsafe_socket", info["detail"])
                try:
                    cur_st = os.lstat("launcher.lock", dir_fd=launcher_dir_fd)
                    if (cur_st.st_dev, cur_st.st_ino) != (lst.st_dev, lst.st_ino):
                        close_fd_quiet(lock_fd); lock_fd = None
                        lock_fd, lst = open_and_check_lock()
                except OSError:
                    close_fd_quiet(lock_fd); lock_fd = None
                    lock_fd, lst = open_and_check_lock()
                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    cur_st = os.lstat("launcher.lock", dir_fd=launcher_dir_fd)
                    if (cur_st.st_dev, cur_st.st_ino) == (lst.st_dev, lst.st_ino):
                        lock_acquired = True
                        break
                    close_fd_quiet(lock_fd); lock_fd = None
                    lock_fd, lst = open_and_check_lock()
                except BlockingIOError:
                    pass
                time.sleep(0.02)
            if not lock_acquired:
                raise LauncherError(
                    "launcher_contended",
                    f"launcher lock is held but daemon did not become ready ({(last_info or {}).get('status', 'unknown')})",
                )

        # Re-check socket after lock acquisition (another stop/start may have touched it while waiting).
        sfd, sock_err = inspect_socket_fd_at(launcher_dir_fd, "launcher.sock")
        if sfd is not None and sfd >= 0:
            os.close(sfd)
        if sock_err is not None:
            raise LauncherError(sock_err, f"refusing unsafe existing launcher.sock ({sock_err})")

        # Prepare clean log FD before double-fork so /proc/<pid>/environ is spotless after execve.
        log_flags = (
            os.O_WRONLY
            | os.O_CREAT
            | os.O_APPEND
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_NONBLOCK", 0)
        )
        try:
            log_fd = os.open("launcher.log", log_flags, 0o600, dir_fd=launcher_dir_fd)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                raise LauncherError("unsafe_log", "refusing symlinked launcher.log") from exc
            raise LauncherError("log_open_failed", f"cannot open launcher.log: {exc.strerror or exc}") from exc
        log_st = os.fstat(log_fd)
        if not stat.S_ISREG(log_st.st_mode) or log_st.st_uid != os.geteuid():
            close_fd_quiet(log_fd)
            raise LauncherError("unsafe_log", "refusing non-regular or foreign launcher.log")
        os.fchmod(log_fd, 0o600)
        if hasattr(os, "O_NONBLOCK"):
            log_fl = fcntl.fcntl(log_fd, fcntl.F_GETFL)
            if log_fl & os.O_NONBLOCK:
                fcntl.fcntl(log_fd, fcntl.F_SETFL, log_fl & ~os.O_NONBLOCK)

        clean_env = strip_launcher_env(os.environ)
        clean_env["PROJ_STATE"] = canon_state
        clean_env["PROJ_WEB_RUN"] = abs_run
        clean_env["PROJ_WEB_LOGS"] = abs_logs
        clean_env["PROJ_WEB_LOCK"] = abs_web_lock
        script_path = os.path.realpath(__file__)

        ready_r, ready_w = os.pipe()
        pid1 = os.fork()
        if pid1 == 0:
            close_fd_quiet(ready_r)
            try:
                os.setsid()
                signal.signal(signal.SIGHUP, signal.SIG_IGN)
                signal.signal(signal.SIGPIPE, signal.SIG_IGN)
                mid_pid = os.getpid()
                pid2 = os.fork()
                if pid2 > 0:
                    os._exit(0)
                os.setpgid(0, 0)

                devnull_fd = os.open("/dev/null", os.O_RDONLY)
                try:
                    os.dup2(devnull_fd, 0)
                    os.set_inheritable(0, True)
                finally:
                    if devnull_fd > 2:
                        os.close(devnull_fd)
                os.dup2(log_fd, 1)
                os.dup2(log_fd, 2)
                os.set_inheritable(1, True)
                os.set_inheritable(2, True)
                if log_fd > 2:
                    os.close(log_fd)

                os.set_inheritable(lock_fd, True)
                os.set_inheritable(run_fd, True)
                os.set_inheritable(launcher_dir_fd, True)
                os.set_inheritable(ready_w, True)
                close_other_fds({lock_fd, run_fd, launcher_dir_fd, ready_w})

                argv = [
                    sys.executable,
                    script_path,
                    "--_daemon",
                    "--lock-fd", str(lock_fd),
                    "--run-fd", str(run_fd),
                    "--launcher-dir-fd", str(launcher_dir_fd),
                    "--ready-fd", str(ready_w),
                    "--mid-pid", str(mid_pid),
                ]
                if allow_non_pid1:
                    argv.append("--allow-non-pid1")
                os.execve(sys.executable, argv, clean_env)
            except Exception:
                write_all_fd(ready_w, b'{"ok":false,"error_code":"fork_exec_error"}\n')
                os._exit(1)

        close_fd_quiet(ready_w)
        close_fd_quiet(log_fd)
        close_fd_quiet(lock_fd); lock_fd = None

        _, wait_status = os.waitpid(pid1, 0)
        if not (os.WIFEXITED(wait_status) and os.WEXITSTATUS(wait_status) == 0):
            close_fd_quiet(ready_r)
            raise LauncherError("bootstrap_failed", "launcher intermediate bootstrap failed")

        chunks = []
        deadline = time.monotonic() + 5.0
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                close_fd_quiet(ready_r)
                raise LauncherError("startup_timeout", "timed out waiting for launcher readiness")
            rlist, _, _ = select.select([ready_r], [], [], rem)
            if not rlist:
                close_fd_quiet(ready_r)
                raise LauncherError("startup_timeout", "timed out waiting for launcher readiness")
            chunk = os.read(ready_r, 4096)
            if not chunk:
                break
            chunks.append(chunk)
            if b"\n" in chunk:
                break
        close_fd_quiet(ready_r)

        raw_ready = b"".join(chunks).decode("utf-8", errors="replace").strip()
        if not raw_ready:
            raise LauncherError("startup_failed", "launcher exited before reporting readiness")
        ready_info = json.loads(raw_ready)
        if not ready_info.get("ok"):
            err_code = ready_info.get("error_code") or "startup_failed"
            if err_code == "not_pid1":
                ppid_val = ready_info.get("ppid")
                raise LauncherError(
                    "not_pid1",
                    f"refusing to run web-launcher outside PID 1 (ppid={ppid_val}; likely inside an Orca PR_SET_CHILD_SUBREAPER session). Start it from a host/container-init shell or pass --allow-non-pid1 only in isolated tests.",
                )
            raise LauncherError(err_code, f"launcher startup failed ({err_code})")

        # Verify socket ping and final status.
        ping = ping_via_run_fd(launcher_dir_fd, timeout=2.0)
        close_fd_quiet(launcher_dir_fd); launcher_dir_fd = None
        close_fd_quiet(run_fd); run_fd = None
        return {
            "action": "started",
            "status": "running",
            "pid": int(ping["pid"]),
            "ppid": int(ping["ppid"]),
            "detached_to_pid1": bool(ping["detached_to_pid1"]),
            "socket": sock_abs,
            "socket_safe": True,
        }, 0
    finally:
        close_fd_quiet(lock_fd)
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(run_fd)


def cmd_stop():
    preflight_pidfd()
    abs_state, abs_run, abs_logs, abs_web_lock = resolve_paths()
    run_fd, launcher_dir_fd, canon_state = validate_readonly_dirs(abs_state, abs_run, abs_logs, abs_web_lock)
    sock_abs = os.path.join(abs_run, LAUNCHER_SUBDIR, "launcher.sock")

    if run_fd is None or launcher_dir_fd is None:
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(run_fd)
        return {
            "action": "already_stopped",
            "status": "stopped",
            "pid": 0,
            "socket": sock_abs,
        }, 0

    try:
        meta_bytes, _ = open_regular_at(launcher_dir_fd, "launcher.meta", required_mode=0o600)
        was_running = False
        stopped_pid = 0
        if meta_bytes is not None:
            try:
                meta = json.loads(meta_bytes.decode("utf-8"))
            except Exception:
                meta = None
            if not isinstance(meta, dict):
                raise LauncherError("unsafe_meta", "unreadable launcher.meta; refusing blind stop")
            if meta.get("state_dir") != canon_state:
                raise LauncherError("unsafe_meta", "launcher.meta state_dir mismatch; refusing blind stop")
            rec_pid = meta.get("pid")
            meta_pgid = meta.get("pgid")
            meta_start = str(meta.get("starttime") or "")
            verified = verify_launcher_pidfd(rec_pid, meta_pgid, meta_start, canon_state)
            if verified is not None:
                pfd, _ = verified
                was_running = True
                stopped_pid = rec_pid
                try:
                    poller = select.poll()
                    poller.register(pfd, select.POLLIN)
                    try:
                        signal.pidfd_send_signal(pfd, signal.SIGTERM)
                    except OSError as exc:
                        if exc.errno != errno.ESRCH:
                            raise LauncherError("stop_failed", "failed sending SIGTERM to launcher") from exc
                    if not poller.poll(4000):
                        try:
                            signal.pidfd_send_signal(pfd, signal.SIGKILL)
                        except OSError as exc:
                            if exc.errno != errno.ESRCH:
                                raise LauncherError("stop_failed", "failed sending SIGKILL to launcher") from exc
                        if not poller.poll(1000):
                            raise LauncherError("stop_failed", "launcher did not exit after SIGKILL")
                finally:
                    os.close(pfd)

        has_artifacts = False
        for fname in ("launcher.sock", "launcher.meta", "launcher.lock"):
            try:
                os.lstat(fname, dir_fd=launcher_dir_fd)
                has_artifacts = True
                break
            except OSError:
                pass

        if has_artifacts or was_running:
            # Blocking 1: acquire and HOLD exclusive flock across entire cleanup (create O_NOFOLLOW if missing).
            lock_flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
            lock_fd = None
            try:
                try:
                    lock_fd = os.open("launcher.lock", lock_flags, 0o600, dir_fd=launcher_dir_fd)
                except OSError as exc:
                    if exc.errno in (errno.ELOOP, errno.EMLINK):
                        raise LauncherError("unsafe_lock", "refusing symlinked launcher.lock") from exc
                    raise LauncherError("lock_open_failed", f"cannot open launcher.lock: {exc.strerror or exc}") from exc

                lst = os.fstat(lock_fd)
                if not stat.S_ISREG(lst.st_mode) or lst.st_uid != os.geteuid():
                    raise LauncherError("unsafe_lock", "refusing non-regular or foreign launcher.lock")
                os.fchmod(lock_fd, 0o600)

                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    held_lock = True
                except BlockingIOError:
                    held_lock = False

                if held_lock:
                    try:
                        cur_lst = os.lstat("launcher.lock", dir_fd=launcher_dir_fd)
                    except OSError:
                        cur_lst = None
                    if cur_lst is not None and (cur_lst.st_dev, cur_lst.st_ino) == (lst.st_dev, lst.st_ino):
                        live_concurrent = False
                        try:
                            cur_meta_bytes, _ = open_regular_at(launcher_dir_fd, "launcher.meta", required_mode=0o600)
                        except LauncherError:
                            cur_meta_bytes = None
                        if cur_meta_bytes is not None:
                            try:
                                cur_meta = json.loads(cur_meta_bytes.decode("utf-8"))
                            except Exception:
                                cur_meta = None
                            if isinstance(cur_meta, dict) and cur_meta.get("state_dir") == canon_state:
                                cur_v = verify_launcher_pidfd(
                                    cur_meta.get("pid"),
                                    cur_meta.get("pgid"),
                                    str(cur_meta.get("starttime") or ""),
                                    canon_state,
                                )
                                if cur_v is not None:
                                    os.close(cur_v[0])
                                    live_concurrent = True
                        if not live_concurrent:
                            try:
                                sst = os.lstat("launcher.sock", dir_fd=launcher_dir_fd)
                                if not stat.S_ISLNK(sst.st_mode) and stat.S_ISSOCK(sst.st_mode) and sst.st_uid == os.geteuid():
                                    os.unlink("launcher.sock", dir_fd=launcher_dir_fd)
                            except OSError:
                                pass
                            try:
                                mst = os.lstat("launcher.meta", dir_fd=launcher_dir_fd)
                                if not stat.S_ISLNK(mst.st_mode) and stat.S_ISREG(mst.st_mode) and mst.st_uid == os.geteuid():
                                    os.unlink("launcher.meta", dir_fd=launcher_dir_fd)
                            except OSError:
                                pass
            finally:
                close_fd_quiet(lock_fd)

        return {
            "action": "stopped" if was_running else "already_stopped",
            "status": "stopped",
            "pid": stopped_pid,
            "socket": sock_abs,
        }, 0
    finally:
        close_fd_quiet(launcher_dir_fd)
        close_fd_quiet(run_fd)


def parse_args(argv):
    if argv and argv[0] == "--_daemon":
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument("--_daemon", action="store_true")
        parser.add_argument("--lock-fd", type=int, required=True)
        parser.add_argument("--run-fd", type=int, required=True)
        parser.add_argument("--launcher-dir-fd", type=int, required=True)
        parser.add_argument("--ready-fd", type=int, required=True)
        parser.add_argument("--mid-pid", type=int, required=True)
        parser.add_argument("--allow-non-pid1", action="store_true")
        return parser.parse_args(argv)

    verb = None
    allow_non_pid1 = False
    json_out = False
    for arg in argv:
        if arg in ("-h", "--help"):
            sys.stdout.write("usage: proj web launcher <status|start|stop> [--allow-non-pid1] [--json]\n")
            sys.exit(0)
        elif arg == "--allow-non-pid1":
            allow_non_pid1 = True
        elif arg == "--json":
            json_out = True
        elif arg.startswith("-"):
            sys.stderr.write(f"unknown flag for web launcher: {arg}\n")
            sys.exit(2)
        elif verb is None:
            verb = arg
        else:
            sys.stderr.write(f"unexpected argument for web launcher: {arg}\n")
            sys.exit(2)

    if verb not in ("status", "start", "stop"):
        sys.stderr.write("usage: proj web launcher <status|start|stop> [--allow-non-pid1] [--json]\n")
        sys.exit(2)

    return argparse.Namespace(
        _daemon=False,
        verb=verb,
        allow_non_pid1=allow_non_pid1,
        json_out=json_out,
    )


def main():
    args = parse_args(sys.argv[1:])
    if args._daemon:
        return run_daemon_main(
            args.lock_fd,
            args.run_fd,
            args.launcher_dir_fd,
            args.ready_fd,
            args.mid_pid,
            args.allow_non_pid1,
        )

    try:
        if args.verb == "status":
            payload, rc = inspect_launcher_status()
        elif args.verb == "start":
            payload, rc = cmd_start(args.allow_non_pid1)
        else:
            payload, rc = cmd_stop()
    except LauncherError as exc:
        if args.json_out:
            sys.stdout.write(
                json.dumps(
                    {
                        "status": "error",
                        "running": False,
                        "error_code": exc.code,
                        "detail": str(exc),
                    },
                    separators=(",", ":"),
                )
                + "\n"
            )
        else:
            sys.stderr.write(f"error: {exc}\n")
        return exc.exit_code

    if args.json_out:
        sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    else:
        if args.verb == "status":
            sys.stdout.write(
                f"launcher\t{payload['status']}\t{payload['pid']}\tppid={payload['ppid'] if payload['ppid'] is not None else '-'}\tdetached_to_pid1={payload['detached_to_pid1']}\n"
            )
        elif args.verb == "start":
            sys.stdout.write(
                f"{payload['action']} launcher (pid={payload['pid']}, ppid={payload['ppid']}, detached_to_pid1={payload['detached_to_pid1']})\n"
            )
        else:
            sys.stdout.write(f"{payload['action']} launcher\n")
    return rc


if __name__ == "__main__":
    sys.exit(main())
