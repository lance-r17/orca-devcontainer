#!/usr/bin/env python3
"""Zero-dependency per-service supervisor for `proj web` Managed services."""

import argparse
import errno
import fcntl
import json
import os
import select
import signal
import stat
import subprocess
import sys
import tempfile
import time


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


def sanitize_child_env(sup_pid):
    cleaned = {
        k: v
        for k, v in os.environ.items()
        if k not in STRIPPED_SESSION_ENV_EXACT and not k.startswith(STRIPPED_SESSION_ENV_PREFIXES)
    }
    cleaned["PROJ_WEB_SUPERVISOR_PID"] = str(sup_pid)
    return cleaned


def parse_args():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--config-fd", type=int, required=True)
    parser.add_argument("--ready-fd", type=int, required=True)
    parser.add_argument("--go-fd", type=int, required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--port", type=int, required=True)
    return parser.parse_args()


def read_all_fd(fd, max_bytes=1024 * 1024):
    chunks = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError("Supervisor launch spec exceeds 1 MiB cap")
        chunks.append(chunk)
    return b"".join(chunks)


def read_proc_starttime(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read().strip()
        rparen = raw.rfind(")")
        if rparen == -1:
            return ""
        fields = raw[rparen + 2 :].split()
        if len(fields) > 19:
            return fields[19]
    except OSError:
        pass
    return ""


def read_proc_stat_info(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read().strip()
    except OSError:
        return None
    rparen = raw.rfind(")")
    if rparen == -1:
        return None
    fields = raw[rparen + 2 :].split()
    if len(fields) <= 19:
        return None
    state = fields[0]
    if state in ("Z", "X", "x"):
        return None
    try:
        pgid = int(fields[2])
    except ValueError:
        return None
    return (state, pgid, fields[19])


def verify_contained_paths(state_dir, logs_dir, run_dir, name):
    canon_state = os.path.realpath(os.path.abspath(state_dir))
    my_uid = os.getuid()
    for dpath in (logs_dir, run_dir):
        abs_d = os.path.abspath(dpath)
        st = os.lstat(abs_d)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise RuntimeError(f"Refusing unsafe runtime directory: {abs_d}")
        canon_d = os.path.realpath(abs_d)
        if os.path.commonpath([canon_state, canon_d]) != canon_state or canon_d == canon_state:
            raise RuntimeError(f"Runtime directory outside PROJ_STATE: {abs_d}")

    checks = [
        (os.path.abspath(logs_dir), f"{name}.log"),
        (os.path.abspath(run_dir), f"{name}.supervisor.json"),
        (os.path.abspath(run_dir), f"{name}.stopped"),
    ]
    for abs_d, fname in checks:
        canon_d = os.path.realpath(abs_d)
        abs_f = os.path.join(abs_d, fname)
        canon_f = os.path.realpath(abs_f)
        if os.path.commonpath([canon_d, canon_f]) != canon_d or canon_f == canon_d:
            raise RuntimeError(f"Path outside runtime directory: {abs_f}")
        if os.path.lexists(abs_f):
            fst = os.lstat(abs_f)
            if stat.S_ISLNK(fst.st_mode) or not stat.S_ISREG(fst.st_mode):
                raise RuntimeError(f"Refusing symlink or non-regular file: {abs_f}")
            if fst.st_uid != my_uid:
                raise RuntimeError(f"Refusing file not owned by uid {my_uid}: {abs_f}")
    return canon_state


def format_signal_name(sig_num):
    try:
        return signal.Signals(sig_num).name
    except ValueError:
        return f"SIG{sig_num}"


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


def log_event(name, message):
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    line = f"[{ts}] [proj-web:{name}] {message}\n".encode("utf-8", errors="replace")
    write_all_fd(2, line)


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


def atomic_write_supervisor_state(run_dir, name, payload):
    abs_run = os.path.abspath(run_dir)
    target = os.path.join(abs_run, f"{name}.supervisor.json")
    try:
        rst = os.lstat(abs_run)
        if stat.S_ISLNK(rst.st_mode) or not stat.S_ISDIR(rst.st_mode):
            return
    except OSError:
        return
    if os.path.lexists(target):
        try:
            tst = os.lstat(target)
            if stat.S_ISLNK(tst.st_mode) or not stat.S_ISREG(tst.st_mode) or tst.st_uid != os.getuid():
                return
        except OSError:
            return

    fd, tmp_path = tempfile.mkstemp(prefix=f".{name}.supervisor.tmp.", dir=abs_run)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, separators=(",", ":"))
            fh.write("\n")
        os.replace(tmp_path, target)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def has_stopped_marker(run_dir, name):
    stopped_path = os.path.join(os.path.abspath(run_dir), f"{name}.stopped")
    try:
        st = os.lstat(stopped_path)
        return stat.S_ISREG(st.st_mode) and not stat.S_ISLNK(st.st_mode)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return False
        return False


def fdinfo_pid(pfd):
    try:
        with open(f"/proc/self/fdinfo/{pfd}", "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if line.startswith("Pid:"):
                    val = line.split(":", 1)[1].strip()
                    if val == "-1":
                        return -1
                    return int(val) if val.isdigit() else None
    except OSError:
        return None
    return None


def env_matches(pid, name, instance_id, canon_state):
    try:
        with open(f"/proc/{pid}/environ", "rb") as fh:
            data = fh.read()
    except OSError:
        return False
    env = {}
    for entry in data.split(b"\0"):
        if b"=" in entry:
            k, v = entry.split(b"=", 1)
            env[k.decode("utf-8", errors="surrogateescape")] = v.decode(
                "utf-8", errors="surrogateescape"
            )
    return (
        bool(instance_id)
        and env.get("PROJ_WEB_MANAGED") == "1"
        and env.get("PROJ_WEB_NAME") == name
        and env.get("PROJ_WEB_SERVICE") == name
        and env.get("PROJ_WEB_INSTANCE_ID") == instance_id
        and env.get("PROJ_WEB_STATE_DIR") == canon_state
    )


def send_pidfd_signal(pfd, sig):
    try:
        signal.pidfd_send_signal(pfd, sig)
        return True
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return False
        raise


def collect_verified_descendant_pidfds(
    handles, name, instance_id, canon_state, exclude_pids, pinned_pgid=None
):
    if not (hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")):
        raise RuntimeError("os.pidfd_open or signal.pidfd_send_signal unavailable")
    my_uid = os.getuid()
    added = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        return added
    for entry in entries:
        if not entry.isdigit():
            continue
        p = int(entry)
        if p <= 1 or p in exclude_pids or p in handles:
            continue
        pfd = None
        try:
            if os.stat(f"/proc/{p}").st_uid != my_uid:
                continue
            pfd = os.pidfd_open(p, 0)
            if fdinfo_pid(pfd) != p:
                os.close(pfd)
                continue
            st = read_proc_stat_info(p)
            if st is None:
                os.close(pfd)
                continue
            _, live_pgid, _ = st
            pgid_match = pinned_pgid is not None and live_pgid == pinned_pgid
            if not (pgid_match or env_matches(p, name, instance_id, canon_state)):
                os.close(pfd)
                continue
            if fdinfo_pid(pfd) != p:
                os.close(pfd)
                continue
            handles[p] = pfd
            added.append(p)
        except OSError:
            if pfd is not None:
                try:
                    os.close(pfd)
                except OSError:
                    pass
    return added


def wait_pidfd_handles(handles, timeout_sec, keep_open_pids=()):
    keep_open = set(keep_open_pids)

    def drop_handle(pid):
        pfd = handles.pop(pid, None)
        if pfd is not None and pid not in keep_open:
            try:
                os.close(pfd)
            except OSError:
                pass

    deadline = time.monotonic() + timeout_sec
    while handles:
        for p, pfd in list(handles.items()):
            if fdinfo_pid(pfd) != p or read_proc_stat_info(p) is None:
                drop_handle(p)
        if not handles:
            break
        rem = deadline - time.monotonic()
        if rem <= 0:
            break
        poller = select.poll()
        fd_to_pid = {}
        for p, pfd in list(handles.items()):
            fd_to_pid[pfd] = p
            poller.register(pfd, select.POLLIN)
        for ev_fd, _ in poller.poll(min(100, max(1, int(rem * 1000)))):
            p = fd_to_pid.get(ev_fd)
            if p is not None and p in handles:
                drop_handle(p)
        for p, pfd in list(handles.items()):
            if fdinfo_pid(pfd) != p or read_proc_stat_info(p) is None:
                drop_handle(p)
                continue
            try:
                signal.pidfd_send_signal(pfd, 0)
            except OSError:
                drop_handle(p)


def cleanup_verified_descendants(name, instance_id, canon_state, exclude_pids, pinned_pgid=None):
    handles = {}
    try:
        collect_verified_descendant_pidfds(
            handles, name, instance_id, canon_state, exclude_pids, pinned_pgid=pinned_pgid
        )
        if not handles:
            return
        for p, pfd in list(handles.items()):
            if not send_pidfd_signal(pfd, signal.SIGTERM):
                os.close(handles.pop(p))
        wait_pidfd_handles(handles, 1.0)
        if handles:
            newly_found = collect_verified_descendant_pidfds(
                handles, name, instance_id, canon_state, exclude_pids, pinned_pgid=pinned_pgid
            )
            for p in newly_found:
                if not send_pidfd_signal(handles[p], signal.SIGTERM):
                    os.close(handles.pop(p))
            if newly_found:
                wait_pidfd_handles(handles, 0.25)
        for p, pfd in list(handles.items()):
            if not send_pidfd_signal(pfd, signal.SIGKILL):
                os.close(handles.pop(p))
        if handles:
            wait_pidfd_handles(handles, 0.5)
    finally:
        for pfd in handles.values():
            try:
                os.close(pfd)
            except OSError:
                pass


def daemonize_and_handshake(args, log_path):
    os.setsid()
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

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

    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_APPEND
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    log_fd = os.open(log_path, flags, 0o600)
    try:
        lst = os.fstat(log_fd)
        if not stat.S_ISREG(lst.st_mode):
            raise RuntimeError(f"Refusing non-regular log file: {log_path}")
        if lst.st_uid != os.getuid():
            raise RuntimeError(f"Refusing log file not owned by current user: {log_path}")
        os.fchmod(log_fd, 0o600)
        if hasattr(os, "O_NONBLOCK"):
            log_fl = fcntl.fcntl(log_fd, fcntl.F_GETFL)
            if log_fl & os.O_NONBLOCK:
                fcntl.fcntl(log_fd, fcntl.F_SETFL, log_fl & ~os.O_NONBLOCK)
        os.dup2(log_fd, 1)
        os.dup2(log_fd, 2)
        os.set_inheritable(1, True)
        os.set_inheritable(2, True)
    finally:
        if log_fd > 2:
            os.close(log_fd)

    close_other_fds({args.ready_fd, args.go_fd})

    sig_r, sig_w = os.pipe()
    for fd in (sig_r, sig_w):
        fl = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
        os.set_inheritable(fd, False)

    state = {"stop_signal": None}

    def on_stop_signal(signum, _frame):
        if state["stop_signal"] is None:
            state["stop_signal"] = signum
        try:
            os.write(sig_w, b"s")
        except OSError:
            pass

    def on_sigchld(_signum, _frame):
        try:
            os.write(sig_w, b"c")
        except OSError:
            pass

    signal.signal(signal.SIGTERM, on_stop_signal)
    signal.signal(signal.SIGINT, on_stop_signal)
    signal.signal(signal.SIGCHLD, on_sigchld)

    sup_pid = os.getpid()
    sup_pgid = os.getpgid(0)
    sup_starttime = read_proc_starttime(sup_pid)
    ready_payload = (
        json.dumps(
            {"pid": sup_pid, "pgid": sup_pgid, "starttime": sup_starttime},
            separators=(",", ":"),
        )
        + "\n"
    ).encode("utf-8")
    write_all_fd(args.ready_fd, ready_payload)
    os.close(args.ready_fd)

    go_ok = False
    try:
        readable, _, _ = select.select([args.go_fd], [], [], 10.0)
        if readable:
            token = os.read(args.go_fd, 1)
            go_ok = token == b"1"
    except OSError:
        go_ok = False
    finally:
        try:
            os.close(args.go_fd)
        except OSError:
            pass

    return go_ok, sup_pid, sup_pgid, sig_r, sig_w, state


def drain_pipe(fd):
    while True:
        try:
            chunk = os.read(fd, 1024)
            if not chunk:
                break
        except BlockingIOError:
            break
        except OSError:
            break


def run_supervisor(spec, sup_pid, sup_pgid, sig_r, sig_w, sig_state):
    name = spec["name"]
    port = int(spec["port"])
    cmd = spec["command"]
    cwd = spec["cwd"]
    logs_dir = spec["logs_dir"]
    run_dir = spec["run_dir"]
    instance_id = spec["instance_id"]
    canon_state = spec["canon_state"]

    backoff_initial_ms = max(50, int(spec.get("backoff_initial_ms", 1000)))
    backoff_max_ms = max(backoff_initial_ms, int(spec.get("backoff_max_ms", 30000)))
    stable_uptime_ms = max(100, int(spec.get("stable_uptime_ms", 60000)))
    stop_grace_ms = max(200, int(spec.get("stop_grace_ms", 4000)))

    attempt = 0
    restarts = 0
    consecutive_failures = 0
    last_start_at = None
    last_exit_at = None
    last_exit_code = None
    last_exit_signal = None

    def persist_state(
        sup_state_name,
        child_pid=None,
        child_starttime=None,
        next_restart_at=None,
        backoff_ms=0,
    ):
        atomic_write_supervisor_state(
            run_dir,
            name,
            {
                "version": 1,
                "name": name,
                "instance_id": instance_id,
                "supervisor_pid": sup_pid,
                "child_pid": child_pid,
                "child_starttime": child_starttime,
                "state": sup_state_name,
                "restarts": restarts,
                "consecutive_failures": consecutive_failures,
                "last_start_at": last_start_at,
                "last_exit_at": last_exit_at,
                "last_exit_code": last_exit_code,
                "last_exit_signal": last_exit_signal,
                "next_restart_at": next_restart_at,
                "backoff_ms": backoff_ms,
            },
        )

    log_event(name, f"supervisor started (pid={sup_pid}, pgid={sup_pgid}, port={port})")
    persist_state("starting", child_pid=None, child_starttime=None, next_restart_at=None, backoff_ms=0)

    while True:
        if sig_state["stop_signal"] is not None:
            sig_num = sig_state["stop_signal"]
            log_event(
                name,
                f"explicit stop requested (signal={format_signal_name(sig_num)}/{sig_num})",
            )
            log_event(name, f"supervisor stopped cleanly (pid={sup_pid})")
            return 0

        if has_stopped_marker(run_dir, name):
            log_event(name, "intentional stop marker present; supervisor exiting without restart")
            log_event(name, f"supervisor stopped cleanly (pid={sup_pid})")
            return 0

        attempt += 1
        child_start_mono = time.monotonic()
        last_start_at = int(time.time())
        child_env = sanitize_child_env(sup_pid)

        child = None
        child_pfd = None
        try:
            child = subprocess.Popen(
                ["bash", "-c", cmd],
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=1,
                stderr=2,
                env=child_env,
                process_group=0,
                restore_signals=True,
                close_fds=True,
            )
        except OSError as exc:
            last_exit_at = int(time.time())
            last_exit_code = 127
            last_exit_signal = None
            log_event(name, f"failed to spawn child ({exc.strerror or exc})")
            rc = 127
            uptime_ms = 0
        else:
            child_pgid = child.pid
            child_pfd = os.pidfd_open(child.pid, 0)
            if fdinfo_pid(child_pfd) != child.pid:
                raise RuntimeError(f"pidfd mismatch for spawned child {child.pid}")
            child_starttime = read_proc_starttime(child.pid)
            log_event(name, f"starting child (pid={child.pid}, pgid={child_pgid}, attempt={attempt})")
            persist_state(
                "running",
                child_pid=child.pid,
                child_starttime=child_starttime,
                next_restart_at=None,
                backoff_ms=0,
            )

            try:
                child_exited = False
                while True:
                    if sig_state["stop_signal"] is not None:
                        break
                    if read_proc_stat_info(child.pid) is None:
                        child_exited = True
                        break
                    try:
                        readable, _, _ = select.select([sig_r, child_pfd], [], [], 0.5)
                    except InterruptedError:
                        continue
                    if sig_r in readable:
                        drain_pipe(sig_r)
                    if sig_state["stop_signal"] is not None:
                        break
                    if child_pfd in readable or read_proc_stat_info(child.pid) is None:
                        child_exited = True
                        break

                if sig_state["stop_signal"] is not None:
                    stop_sig = sig_state["stop_signal"]
                    log_event(
                        name,
                        f"explicit stop requested (signal={format_signal_name(stop_sig)}/{stop_sig})",
                    )
                    persist_state(
                        "stopping",
                        child_pid=child.pid,
                        child_starttime=child_starttime,
                        next_restart_at=None,
                        backoff_ms=0,
                    )
                    # Pin direct child via child_pfd before wait() reaps it, so child_pgid cannot be reused
                    # while signaling the child and verified same-PGID / instance descendants via pidfd.
                    handles = {}
                    if read_proc_stat_info(child.pid) is not None:
                        handles[child.pid] = child_pfd
                    collect_verified_descendant_pidfds(
                        handles,
                        name,
                        instance_id,
                        canon_state,
                        {sup_pid, child.pid},
                        pinned_pgid=child_pgid,
                    )
                    try:
                        if handles:
                            for p, pfd in list(handles.items()):
                                if not send_pidfd_signal(pfd, signal.SIGTERM):
                                    handles.pop(p, None)
                                    if p != child.pid:
                                        os.close(pfd)
                            wait_pidfd_handles(
                                handles,
                                stop_grace_ms / 1000.0,
                                keep_open_pids={child.pid},
                            )
                        newly_found = collect_verified_descendant_pidfds(
                            handles,
                            name,
                            instance_id,
                            canon_state,
                            {sup_pid, child.pid},
                            pinned_pgid=child_pgid,
                        )
                        if newly_found:
                            for p in newly_found:
                                pfd = handles.get(p)
                                if pfd is not None and not send_pidfd_signal(pfd, signal.SIGTERM):
                                    handles.pop(p, None)
                                    os.close(pfd)
                            wait_pidfd_handles(handles, 0.25, keep_open_pids={child.pid})
                        if handles:
                            for p, pfd in list(handles.items()):
                                if not send_pidfd_signal(pfd, signal.SIGKILL):
                                    handles.pop(p, None)
                                    if p != child.pid:
                                        os.close(pfd)
                            wait_pidfd_handles(handles, 1.0, keep_open_pids={child.pid})
                    finally:
                        for p, pfd in list(handles.items()):
                            if p != child.pid:
                                try:
                                    os.close(pfd)
                                except OSError:
                                    pass
                        handles.clear()

                    rc = child.wait()
                    if rc < 0:
                        s_num = -rc
                        exit_desc = f"signal={format_signal_name(s_num)}/{s_num}"
                    else:
                        exit_desc = f"exit_code={rc}"
                    log_event(name, f"child stopped (pid={child.pid}, {exit_desc})")
                    log_event(name, f"supervisor stopped cleanly (pid={sup_pid})")
                    return 0

                # Unexpected exit: clean up verified descendants via pidfd while child is STILL
                # un-reaped (keeping child_pgid pinned and non-reusable), then reap with child.wait().
                assert child_exited
                cleanup_verified_descendants(
                    name,
                    instance_id,
                    canon_state,
                    {sup_pid, child.pid},
                    pinned_pgid=child_pgid,
                )
                rc = child.wait()
                uptime_ms = int((time.monotonic() - child_start_mono) * 1000)
                last_exit_at = int(time.time())
                if rc < 0:
                    sig_num = -rc
                    sig_name = format_signal_name(sig_num)
                    last_exit_code = None
                    last_exit_signal = sig_name
                    exit_detail = f"signal={sig_name}/{sig_num}"
                else:
                    last_exit_code = rc
                    last_exit_signal = None
                    exit_detail = f"exit_code={rc}"

                log_event(
                    name,
                    f"child exited unexpectedly (pid={child.pid}, {exit_detail}, uptime={uptime_ms / 1000.0:.2f}s)",
                )
            finally:
                if child_pfd is not None:
                    try:
                        os.close(child_pfd)
                    except OSError:
                        pass
                    child_pfd = None

        if sig_state["stop_signal"] is not None:
            sig_num = sig_state["stop_signal"]
            log_event(
                name,
                f"explicit stop requested (signal={format_signal_name(sig_num)}/{sig_num})",
            )
            log_event(name, f"supervisor stopped cleanly (pid={sup_pid})")
            return 0

        if has_stopped_marker(run_dir, name):
            log_event(name, "intentional stop marker present; supervisor exiting without restart")
            log_event(name, f"supervisor stopped cleanly (pid={sup_pid})")
            return 0

        if uptime_ms >= stable_uptime_ms:
            if consecutive_failures > 0:
                log_event(
                    name,
                    f"child ran stably for {uptime_ms / 1000.0:.2f}s (>= {stable_uptime_ms / 1000.0:.2f}s); resetting restart backoff",
                )
            consecutive_failures = 1
        else:
            consecutive_failures += 1

        raw_delay_ms = backoff_initial_ms * (2 ** (consecutive_failures - 1))
        capped = raw_delay_ms >= backoff_max_ms
        delay_ms = min(backoff_max_ms, raw_delay_ms)
        restarts += 1
        next_restart_at = int(time.time() + delay_ms / 1000.0)

        persist_state(
            "backoff",
            child_pid=None,
            child_starttime=None,
            next_restart_at=next_restart_at,
            backoff_ms=delay_ms,
        )
        capped_note = "backoff_capped, " if capped else ""
        log_event(
            name,
            f"scheduling restart #{restarts} in {delay_ms / 1000.0:.2f}s ({capped_note}consecutive_failures={consecutive_failures})",
        )

        deadline = time.monotonic() + (delay_ms / 1000.0)
        while True:
            if sig_state["stop_signal"] is not None:
                sig_num = sig_state["stop_signal"]
                log_event(
                    name,
                    f"explicit stop requested (signal={format_signal_name(sig_num)}/{sig_num})",
                )
                log_event(name, f"supervisor stopped cleanly (pid={sup_pid})")
                return 0
            if has_stopped_marker(run_dir, name):
                log_event(
                    name,
                    "intentional stop marker present; supervisor exiting without restart",
                )
                log_event(name, f"supervisor stopped cleanly (pid={sup_pid})")
                return 0
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            try:
                select.select([sig_r], [], [], min(0.25, rem))
            except InterruptedError:
                continue
            drain_pipe(sig_r)


def main():
    args = parse_args()
    try:
        raw_spec = read_all_fd(args.config_fd)
    finally:
        try:
            os.close(args.config_fd)
        except OSError:
            pass

    spec = json.loads(raw_spec.decode("utf-8"))
    if spec.get("name") != args.name or int(spec.get("port")) != args.port:
        raise RuntimeError("Supervisor launch spec name/port mismatch")

    canon_state = verify_contained_paths(
        spec["state_dir"],
        spec["logs_dir"],
        spec["run_dir"],
        args.name,
    )
    spec["canon_state"] = canon_state
    log_path = os.path.join(os.path.abspath(spec["logs_dir"]), f"{args.name}.log")

    go_ok, sup_pid, sup_pgid, sig_r, sig_w, sig_state = daemonize_and_handshake(args, log_path)
    if not go_ok:
        return 0

    try:
        return run_supervisor(spec, sup_pid, sup_pgid, sig_r, sig_w, sig_state)
    except Exception as exc:
        err_code = f" errno={exc.errno}" if isinstance(exc, OSError) and exc.errno else ""
        log_event(args.name, f"supervisor fatal error: {type(exc).__name__}{err_code}")
        return 1
    finally:
        for fd in (sig_r, sig_w):
            try:
                os.close(fd)
            except OSError:
                pass


if __name__ == "__main__":
    sys.exit(main())
