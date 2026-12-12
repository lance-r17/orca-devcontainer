#!/usr/bin/env python3
"""Read-only runtime smoke probe for `proj web` Managed services."""

import errno
import json
import os
import re
import signal
import socket
import stat
import sys
import threading
import time

_PROCESS_START = time.monotonic()


SERVICE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
ALLOWED_HTTP_ENV_KEYS = frozenset(("QUOTA_HTTP_TOKEN", "QUOTA_ALLOWED_HOSTS"))
FORBIDDEN_KB_WRITE_TOOLS = frozenset((
    "kb_save_draft",
    "kb_promote",
    "kb_delete_draft",
    "kb_ingest_youtube",
))
MAX_HTTP_ENV_BYTES = 16 * 1024
MAX_META_BYTES = 64 * 1024
MAX_REGISTRY_BYTES = 1024 * 1024
MAX_ANCESTOR_SYMLINK_DEPTH = 8
MAX_HTTP_HEADER_BYTES = 32 * 1024
MAX_HEALTH_STATUS_BYTES = 256
MAX_MCP_BODY_BYTES = 256 * 1024
DOCTOR_BUDGET_SEC = 1.5
PER_PROBE_MAX_SEC = 0.45


class ProbeError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class DeadlineExceededError(ProbeError):
    def __init__(self):
        super().__init__("deadline_exceeded")


_DEADLINE_TLS = threading.local()


def _get_active_deadline(deadline=None):
    if deadline is not None:
        return deadline
    return getattr(_DEADLINE_TLS, "deadline", None)


def check_deadline(deadline=None):
    dl = _get_active_deadline(deadline)
    if dl is not None and time.monotonic() >= dl:
        raise DeadlineExceededError()


def remaining_budget(deadline):
    rem = deadline - time.monotonic()
    if rem <= 0:
        raise DeadlineExceededError()
    return rem


def run_with_deadline(deadline, fn, *args, **kwargs):
    rem = remaining_budget(deadline)
    done = threading.Event()
    box = {}

    def worker():
        _DEADLINE_TLS.deadline = deadline
        try:
            box["result"] = fn(*args, **kwargs)
        except BaseException as exc:
            box["error"] = exc
        finally:
            _DEADLINE_TLS.deadline = None
            done.set()

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    if not done.wait(timeout=rem):
        raise DeadlineExceededError()
    if "error" in box:
        raise box["error"]
    return box["result"]


def usage(exit_code=0):
    sys.stdout.write("usage: proj web doctor [--json]\n")
    sys.exit(exit_code)


def parse_args(argv):
    json_out = False
    for arg in argv:
        if arg == "--json":
            json_out = True
        elif arg in ("-h", "--help"):
            usage(0)
        else:
            sys.stderr.write(f"unknown flag for web doctor: {arg}\n")
            sys.exit(2)
    return json_out


def next_socket_timeout(deadline, probe_deadline):
    now = time.monotonic()
    if now >= deadline:
        raise DeadlineExceededError()
    rem = min(deadline, probe_deadline) - now
    if rem <= 0:
        raise ProbeError("http_timeout")
    return rem


def map_socket_exception(exc, deadline):
    if isinstance(exc, ProbeError):
        return exc
    if isinstance(exc, (socket.timeout, TimeoutError)):
        if time.monotonic() >= deadline:
            return DeadlineExceededError()
        return ProbeError("http_timeout")
    if isinstance(exc, ConnectionRefusedError):
        return ProbeError("connection_refused")
    if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
        return ProbeError("connection_reset")
    return ProbeError("transport_error")


def open_regular_at(dir_fd, filename, max_bytes=None, required_modes=None):
    """Strictly open a dirfd-anchored regular file with O_NOFOLLOW and fstat before reading."""
    check_deadline()
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = None
    try:
        try:
            fd = os.open(filename, flags, dir_fd=dir_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return None, None, "ENOENT"
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                return None, None, "symlink"
            if exc.errno in (errno.ENXIO, errno.EISDIR):
                return None, None, "not_regular"
            return None, None, "unreadable"

        check_deadline()
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None, st, "not_regular"
        if st.st_uid != os.geteuid():
            return None, st, "owner_mismatch"
        if required_modes is not None and stat.S_IMODE(st.st_mode) not in required_modes:
            return None, st, "unsafe_permissions"
        if max_bytes is not None and st.st_size > max_bytes:
            return None, st, "too_large"

        chunks = []
        total = 0
        limit = max_bytes if max_bytes is not None else MAX_REGISTRY_BYTES
        while True:
            check_deadline()
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                return None, st, "too_large"
            chunks.append(chunk)
        return b"".join(chunks), st, None
    except OSError:
        return None, None, "unreadable"
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def open_dir_nofollow(path):
    """Open a directory with O_NOFOLLOW and verify ownership; returns (fd, None) or (None, code)."""
    check_deadline()
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = None
    returned = False
    try:
        fd = os.open(path, flags)
        check_deadline()
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            return None, "not_directory"
        if st.st_uid != os.geteuid():
            return None, "owner_mismatch"
        returned = True
        return fd, None
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return None, "ENOENT"
        if exc.errno in (errno.ELOOP, errno.EMLINK):
            return None, "symlink"
        if exc.errno == errno.ENOTDIR:
            return None, "not_directory"
        return None, "unreadable"
    finally:
        if fd is not None and not returned:
            try:
                os.close(fd)
            except OSError:
                pass


def is_contained_path(root_dir, target_path, allow_self=False):
    check_deadline()
    abs_root = os.path.abspath(root_dir)
    abs_target = os.path.abspath(target_path)
    check_deadline()
    canon_root = os.path.realpath(abs_root)
    canon_target = os.path.realpath(abs_target)
    try:
        rel = os.path.relpath(abs_target, abs_root)
        if rel == ".." or rel.startswith(".." + os.sep):
            return False
        if not allow_self and rel == ".":
            return False
        if os.path.commonpath([canon_root, canon_target]) != canon_root:
            return False
        if not allow_self and canon_target == canon_root:
            return False
    except ValueError:
        return False
    return True


def verify_dir_not_symlink(path):
    """Return ('missing'|'ok'|'error', categorical_code) without creating anything."""
    check_deadline()
    abs_p = os.path.abspath(path)
    try:
        st = os.lstat(abs_p)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return "missing", None
        return "error", "unreadable_state_dir"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return "error", "unsafe_state_dir"
    if st.st_uid != os.geteuid():
        return "error", "state_dir_owner_mismatch"
    return "ok", None


def preflight_pidfd():
    check_deadline()
    if not (hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")):
        return False, "pidfd_unsupported"
    self_pid = os.getpid()
    pfd = None
    try:
        pfd = os.pidfd_open(self_pid, 0)
        fd_pid = None
        with open(f"/proc/self/fdinfo/{pfd}", "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                check_deadline()
                if line.startswith("Pid:"):
                    val = line.split(":", 1)[1].strip()
                    if val.isdigit():
                        fd_pid = int(val)
                    break
        if fd_pid != self_pid:
            return False, "fdinfo_mismatch"
        check_deadline()
        with open("/proc/self/stat", "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read().strip()
        rparen = raw.rfind(")")
        if rparen == -1 or len(raw[rparen + 2 :].split()) <= 19:
            return False, "proc_stat_unreadable"
        signal.pidfd_send_signal(pfd, 0)
        return True, None
    except OSError:
        return False, "pidfd_denied"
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
                raise ProbeError("pidfd_invalid")
    raise ProbeError("pidfd_invalid")


def read_proc_stat(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read().strip()
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ESRCH):
            return None
        raise ProbeError("proc_stat_unreadable")
    rparen = raw.rfind(")")
    if rparen == -1:
        raise ProbeError("proc_stat_malformed")
    fields = raw[rparen + 2 :].split()
    if len(fields) <= 19:
        raise ProbeError("proc_stat_malformed")
    state = fields[0]
    if state in ("Z", "X", "x"):
        return None
    try:
        ppid = int(fields[1])
        pgid = int(fields[2])
    except ValueError as exc:
        raise ProbeError("proc_stat_malformed") from exc
    starttime = fields[19]
    return state, ppid, pgid, starttime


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


def supervisor_cmdline_matches(pid, name, port):
    argv = read_proc_cmdline(pid)
    if not argv or len(argv) < 2:
        return False
    if os.path.basename(argv[1]) != "web-supervisor.py":
        return False
    has_name = False
    has_port = False
    for idx in range(2, len(argv) - 1):
        if argv[idx] == "--name" and argv[idx + 1] == name:
            has_name = True
        elif argv[idx] == "--port" and argv[idx + 1] == str(port):
            has_port = True
    return has_name and has_port


def launcher_cmdline_matches(pid):
    argv = read_proc_cmdline(pid)
    if not argv or len(argv) < 2:
        return False
    return os.path.basename(argv[1]) == "web-launcher.py"


def verify_recorded_supervisor(
    sup_pid, meta_pgid, meta_start, name, port, supervised_flag, deadline=None
):
    """Verify the recorded supervisor (or legacy) process strictly via pidfd + /proc/stat + cmdline."""
    check_deadline(deadline)
    if not isinstance(sup_pid, int) or isinstance(sup_pid, bool) or sup_pid <= 1 or sup_pid == os.getpid():
        return False, None
    my_uid = os.geteuid()
    pfd = None
    try:
        try:
            if os.stat(f"/proc/{sup_pid}").st_uid != my_uid:
                return False, None
            pfd = os.pidfd_open(sup_pid, 0)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ESRCH):
                return False, None
            raise ProbeError("pidfd_denied") from exc

        if fdinfo_pid(pfd) != sup_pid:
            return False, None
        check_deadline(deadline)
        st = read_proc_stat(sup_pid)
        if st is None:
            return False, None
        _, live_ppid, live_pgid, live_start = st
        if not meta_start or live_start != meta_start:
            return False, None
        if meta_pgid is None or live_pgid != meta_pgid:
            return False, None
        check_deadline(deadline)
        if supervised_flag and not supervisor_cmdline_matches(sup_pid, name, port):
            return False, None
        check_deadline(deadline)
        if fdinfo_pid(pfd) != sup_pid:
            return False, None
        return True, live_ppid
    finally:
        if pfd is not None:
            try:
                os.close(pfd)
            except OSError:
                pass


def verify_recorded_child(sup_pid, child_pid, child_starttime, deadline=None):
    """Verify child_pid is alive, owned by current UID, direct child of sup_pid, with exact starttime."""
    check_deadline(deadline)
    if (
        not isinstance(child_pid, int)
        or isinstance(child_pid, bool)
        or child_pid <= 1
        or not isinstance(child_starttime, str)
        or not child_starttime
    ):
        return False
    my_uid = os.geteuid()
    try:
        if os.stat(f"/proc/{child_pid}").st_uid != my_uid:
            return False
        st = read_proc_stat(child_pid)
    except DeadlineExceededError:
        raise
    except (OSError, ProbeError):
        return False
    if st is None:
        return False
    _, live_ppid, _, live_start = st
    return live_ppid == sup_pid and live_start == child_starttime


def listening_inodes_for_port(port, deadline=None):
    """Return (my_uid_inodes, other_uid_present) from /proc/net/tcp and tcp6."""
    my_uid = os.geteuid()
    port_hex = f"{int(port):04X}"
    my_inodes = set()
    other_uid_present = False
    for proc_net in ("/proc/net/tcp", "/proc/net/tcp6"):
        check_deadline(deadline)
        try:
            with open(proc_net, "r", encoding="utf-8", errors="ignore") as fh:
                next(fh, None)
                for line in fh:
                    check_deadline(deadline)
                    cols = line.split()
                    if len(cols) < 10 or cols[3] != "0A":
                        continue
                    local = cols[1]
                    if ":" not in local:
                        continue
                    lport = local.rsplit(":", 1)[1].upper()
                    if lport != port_hex:
                        continue
                    try:
                        uid = int(cols[7])
                    except ValueError:
                        other_uid_present = True
                        continue
                    if uid != my_uid:
                        other_uid_present = True
                        continue
                    if cols[9].isdigit() and int(cols[9]) > 0:
                        my_inodes.add(cols[9])
        except OSError:
            continue
    return my_inodes, other_uid_present


def collect_child_tree_pids(child_pid, deadline=None):
    """Walk /proc/<pid>/stat PPids strictly scoped to child_pid's tree; tolerate unreadable unrelated PIDs."""
    my_uid = os.geteuid()
    children_by_ppid = {}
    check_deadline(deadline)
    try:
        entries = os.listdir("/proc")
    except OSError:
        return {child_pid}

    for entry in entries:
        check_deadline(deadline)
        if not entry.isdigit():
            continue
        p = int(entry)
        if p <= 1 or p == child_pid:
            continue
        try:
            if os.stat(f"/proc/{p}").st_uid != my_uid:
                continue
            st = read_proc_stat(p)
        except DeadlineExceededError:
            raise
        except (OSError, ProbeError):
            continue
        if st is None:
            continue
        ppid = st[1]
        children_by_ppid.setdefault(ppid, []).append(p)

    tree = {child_pid}
    frontier = [child_pid]
    for _ in range(32):
        check_deadline(deadline)
        next_frontier = []
        for parent in frontier:
            for kid in children_by_ppid.get(parent, ()):
                if kid not in tree:
                    tree.add(kid)
                    next_frontier.append(kid)
        if not next_frontier:
            break
        frontier = next_frontier
    return tree


def collect_pid_socket_inodes(pids, deadline=None):
    inodes = set()
    for p in pids:
        check_deadline(deadline)
        try:
            fds = os.listdir(f"/proc/{p}/fd")
        except OSError:
            continue
        for fd_name in fds:
            check_deadline(deadline)
            try:
                target = os.readlink(f"/proc/{p}/fd/{fd_name}")
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]"):
                inodes.add(target[8:-1])
    return inodes


def connect_and_send_http(port, req_bytes, deadline, probe_deadline):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.settimeout(next_socket_timeout(deadline, probe_deadline))
        sock.connect(("127.0.0.1", int(port)))
        view = memoryview(req_bytes)
        offset = 0
        while offset < len(view):
            sock.settimeout(next_socket_timeout(deadline, probe_deadline))
            sent = sock.send(view[offset:])
            if sent <= 0:
                raise ProbeError("connection_reset")
            offset += sent
        return sock
    except Exception as exc:
        try:
            sock.close()
        except OSError:
            pass
        raise map_socket_exception(exc, deadline) from exc


def build_raw_http_request(method, path, headers, body=None):
    lines = [f"{method} {path} HTTP/1.1"]
    for key, value in headers:
        lines.append(f"{key}: {value}")
    if body is not None:
        lines.append(f"Content-Length: {len(body)}")
    raw = ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1")
    if body is not None:
        raw += body
    return raw


def probe_http_status_only(port, method, path, headers, deadline):
    """Read ONLY the HTTP status line and close immediately without reading any response body."""
    if time.monotonic() >= deadline:
        raise DeadlineExceededError()
    probe_deadline = min(deadline, time.monotonic() + PER_PROBE_MAX_SEC)
    req_bytes = build_raw_http_request(method, path, headers)
    sock = connect_and_send_http(port, req_bytes, deadline, probe_deadline)
    try:
        buf = bytearray()
        while True:
            if len(buf) >= MAX_HEALTH_STATUS_BYTES:
                raise ProbeError("response_too_large")
            try:
                sock.settimeout(next_socket_timeout(deadline, probe_deadline))
                byte = sock.recv(1)
            except Exception as exc:
                raise map_socket_exception(exc, deadline) from exc
            if not byte:
                if not buf:
                    raise ProbeError("connection_reset")
                status_line = bytes(buf).rstrip(b"\r")
                break
            if byte == b"\n":
                status_line = bytes(buf).rstrip(b"\r")
                break
            buf.extend(byte)

        m = re.match(rb"^HTTP/1\.[01] (\d{3})(?:[ \t][^\r\n]*)?$", status_line)
        if not m:
            raise ProbeError("invalid_http_response")
        return int(m.group(1))
    finally:
        try:
            sock.close()
        except OSError:
            pass


def decode_chunked_body(initial_buf, sock, deadline, probe_deadline, max_body_bytes):
    buf = bytearray(initial_buf)
    out = bytearray()

    def ensure_bytes(min_len):
        while len(buf) < min_len:
            try:
                sock.settimeout(next_socket_timeout(deadline, probe_deadline))
                chunk = sock.recv(8192)
            except Exception as exc:
                raise map_socket_exception(exc, deadline) from exc
            if not chunk:
                raise ProbeError("invalid_http_response")
            buf.extend(chunk)
            if len(buf) > max_body_bytes + MAX_HTTP_HEADER_BYTES:
                raise ProbeError("response_too_large")

    def read_line():
        while True:
            idx = buf.find(b"\r\n")
            if idx != -1:
                line = bytes(buf[:idx])
                del buf[: idx + 2]
                return line
            idx_lf = buf.find(b"\n")
            if idx_lf != -1:
                line = bytes(buf[:idx_lf])
                del buf[: idx_lf + 1]
                return line
            if len(buf) > 4096:
                raise ProbeError("invalid_http_response")
            try:
                sock.settimeout(next_socket_timeout(deadline, probe_deadline))
                chunk = sock.recv(4096)
            except Exception as exc:
                raise map_socket_exception(exc, deadline) from exc
            if not chunk:
                raise ProbeError("invalid_http_response")
            buf.extend(chunk)

    while True:
        size_line = read_line().split(b";", 1)[0].strip()
        if not size_line:
            raise ProbeError("invalid_http_response")
        try:
            chunk_size = int(size_line, 16)
        except ValueError as exc:
            raise ProbeError("invalid_http_response") from exc
        if chunk_size < 0 or len(out) + chunk_size > max_body_bytes:
            raise ProbeError("response_too_large")
        if chunk_size == 0:
            break
        ensure_bytes(chunk_size + 2)
        out.extend(buf[:chunk_size])
        if buf[chunk_size : chunk_size + 2] == b"\r\n":
            del buf[: chunk_size + 2]
        elif buf[chunk_size : chunk_size + 1] == b"\n":
            del buf[: chunk_size + 1]
        else:
            raise ProbeError("invalid_http_response")
    return bytes(out)


def probe_http_full(port, method, path, headers, body, deadline):
    """Bounded HTTP/1.1 request/response exchange enforcing single wall-clock deadline and byte caps."""
    if time.monotonic() >= deadline:
        raise DeadlineExceededError()
    probe_deadline = min(deadline, time.monotonic() + PER_PROBE_MAX_SEC)
    req_bytes = build_raw_http_request(method, path, headers, body=body)
    sock = connect_and_send_http(port, req_bytes, deadline, probe_deadline)
    try:
        buf = bytearray()
        sep_idx = -1
        sep_len = 0
        while True:
            idx_crlf = buf.find(b"\r\n\r\n")
            idx_lf = buf.find(b"\n\n")
            if idx_crlf != -1 and (idx_lf == -1 or idx_crlf < idx_lf):
                sep_idx = idx_crlf
                sep_len = 4
                break
            if idx_lf != -1:
                sep_idx = idx_lf
                sep_len = 2
                break
            if len(buf) >= MAX_HTTP_HEADER_BYTES:
                raise ProbeError("response_too_large")
            try:
                sock.settimeout(next_socket_timeout(deadline, probe_deadline))
                chunk = sock.recv(4096)
            except Exception as exc:
                raise map_socket_exception(exc, deadline) from exc
            if not chunk:
                if not buf:
                    raise ProbeError("connection_reset")
                raise ProbeError("invalid_http_response")
            buf.extend(chunk)
            if len(buf) > MAX_HTTP_HEADER_BYTES + MAX_MCP_BODY_BYTES:
                raise ProbeError("response_too_large")

        header_raw = bytes(buf[:sep_idx])
        body_rest = bytearray(buf[sep_idx + sep_len :])
        header_lines = header_raw.replace(b"\r\n", b"\n").split(b"\n")
        if not header_lines:
            raise ProbeError("invalid_http_response")
        m_status = re.match(rb"^HTTP/1\.[01] (\d{3})(?:[ \t][^\r\n]*)?$", header_lines[0])
        if not m_status:
            raise ProbeError("invalid_http_response")
        status_code = int(m_status.group(1))

        resp_headers = {}
        for hline in header_lines[1:]:
            if b":" not in hline:
                continue
            k, v = hline.split(b":", 1)
            resp_headers[k.decode("latin-1").strip().lower()] = v.decode("latin-1").strip()

        transfer_enc = resp_headers.get("transfer-encoding", "").lower()
        if "chunked" in transfer_enc:
            raw_body = decode_chunked_body(
                body_rest, sock, deadline, probe_deadline, MAX_MCP_BODY_BYTES
            )
        elif "content-length" in resp_headers:
            cl_raw = resp_headers["content-length"].strip()
            if not cl_raw.isdigit():
                raise ProbeError("invalid_http_response")
            content_len = int(cl_raw)
            if content_len > MAX_MCP_BODY_BYTES:
                raise ProbeError("response_too_large")
            if len(body_rest) > content_len:
                body_rest = body_rest[:content_len]
            while len(body_rest) < content_len:
                try:
                    sock.settimeout(next_socket_timeout(deadline, probe_deadline))
                    chunk = sock.recv(min(8192, content_len - len(body_rest)))
                except Exception as exc:
                    raise map_socket_exception(exc, deadline) from exc
                if not chunk:
                    raise ProbeError("connection_reset")
                body_rest.extend(chunk)
            raw_body = bytes(body_rest)
        else:
            if len(body_rest) > MAX_MCP_BODY_BYTES:
                raise ProbeError("response_too_large")
            while True:
                try:
                    sock.settimeout(next_socket_timeout(deadline, probe_deadline))
                    chunk = sock.recv(8192)
                except Exception as exc:
                    raise map_socket_exception(exc, deadline) from exc
                if not chunk:
                    break
                if len(body_rest) + len(chunk) > MAX_MCP_BODY_BYTES:
                    raise ProbeError("response_too_large")
                body_rest.extend(chunk)
            raw_body = bytes(body_rest)

        return status_code, resp_headers, raw_body
    finally:
        try:
            sock.close()
        except OSError:
            pass


def make_service_item_skeleton(name, port):
    return {
        "name": name,
        "port": port,
        "status": "fail",
        "service_status": "unknown",
        "error_code": None,
        "supervised": False,
        "supervisor_state": None,
        "stopped_intentionally": False,
        "owns_listener": False,
        "port_conflict": False,
        "http_status": None,
        "supervisor_ppid": None,
        "detached_to_pid1": None,
        "subreaper_captured": False,
        "launcher_used": None,
        "warnings": [],
        "remediation": None,
        "detail": "",
    }


def check_stopped_marker(name, port, run_fd, item, deadline):
    if not SERVICE_NAME_RE.match(name):
        item["error_code"] = "invalid_service_name"
        item["detail"] = "invalid service name"
        return None, True
    if not isinstance(port, int) or port < 1 or port > 65535:
        item["error_code"] = "invalid_port"
        item["detail"] = "invalid port"
        return None, True

    if time.monotonic() >= deadline:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return None, True

    stopped_intentionally = False
    if run_fd is not None:
        try:
            stopped_bytes, _, stopped_err = run_with_deadline(
                deadline, open_regular_at, run_fd, f"{name}.stopped", max_bytes=MAX_META_BYTES
            )
        except DeadlineExceededError:
            item["error_code"] = "deadline_exceeded"
            item["detail"] = "deadline_exceeded"
            return None, True
        if stopped_err not in (None, "ENOENT"):
            item["error_code"] = "unsafe_stopped_marker"
            item["detail"] = f"unsafe .stopped marker ({stopped_err})"
            return None, True
        stopped_intentionally = stopped_bytes is not None
        item["stopped_intentionally"] = stopped_intentionally
    return stopped_intentionally, False


def make_deadline_exceeded_service_item(name, port):
    """Build a purely in-memory deadline_exceeded item with zero filesystem or /proc I/O."""
    item = make_service_item_skeleton(name, port)
    if not SERVICE_NAME_RE.match(name):
        item["error_code"] = "invalid_service_name"
        item["detail"] = "invalid service name"
        return item
    if not isinstance(port, int) or port < 1 or port > 65535:
        item["error_code"] = "invalid_port"
        item["detail"] = "invalid port"
        return item
    item["error_code"] = "deadline_exceeded"
    item["detail"] = "deadline_exceeded"
    return item


def inspect_managed_service(name, port, canon_state, run_fd, pidfd_ok, pidfd_err, deadline):
    item = make_service_item_skeleton(name, port)
    stopped_intentionally, early_return = check_stopped_marker(name, port, run_fd, item, deadline)
    if early_return:
        return item

    if time.monotonic() >= deadline:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return item

    if not pidfd_ok:
        if pidfd_err == "deadline_exceeded":
            item["error_code"] = "deadline_exceeded"
            item["detail"] = "deadline_exceeded"
            return item
        item["service_status"] = "unverifiable"
        item["error_code"] = pidfd_err or "pidfd_unavailable"
        item["detail"] = "process verification unavailable"
        return item

    meta = None
    if run_fd is not None:
        try:
            meta_bytes, _, meta_err = run_with_deadline(
                deadline, open_regular_at, run_fd, f"{name}.meta", max_bytes=MAX_META_BYTES
            )
        except DeadlineExceededError:
            item["error_code"] = "deadline_exceeded"
            item["detail"] = "deadline_exceeded"
            return item
        if meta_err not in (None, "ENOENT"):
            item["error_code"] = "unsafe_meta_file"
            item["detail"] = f"unsafe .meta file ({meta_err})"
            return item
        if meta_bytes is not None:
            try:
                parsed_meta = json.loads(meta_bytes.decode("utf-8"))
                if (
                    isinstance(parsed_meta, dict)
                    and parsed_meta.get("name") == name
                    and (
                        parsed_meta.get("state_dir") is None
                        or parsed_meta.get("state_dir") == canon_state
                    )
                ):
                    meta = parsed_meta
            except Exception:
                meta = None

    recorded_pid = None
    meta_pgid = None
    meta_start = ""
    instance_id = ""
    supervised_flag = False
    supervisor_alive = False
    supervisor_ppid = None

    if meta is not None:
        raw_lu = meta.get("launcher_used")
        if isinstance(raw_lu, bool):
            item["launcher_used"] = raw_lu
        raw_pid = meta.get("pid")
        recorded_pid = (
            raw_pid
            if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) and raw_pid > 1
            else None
        )
        raw_pgid = meta.get("pgid")
        meta_pgid = (
            raw_pgid
            if isinstance(raw_pgid, int) and not isinstance(raw_pgid, bool)
            else None
        )
        meta_start = str(meta.get("starttime") or "")
        instance_id = str(meta.get("instance_id") or "")
        supervised_flag = meta.get("supervised") is True
        if recorded_pid is not None:
            try:
                supervisor_alive, supervisor_ppid = run_with_deadline(
                    deadline,
                    verify_recorded_supervisor,
                    recorded_pid,
                    meta_pgid,
                    meta_start,
                    name,
                    port,
                    supervised_flag,
                )
            except DeadlineExceededError:
                item["error_code"] = "deadline_exceeded"
                item["detail"] = "deadline_exceeded"
                return item
            except ProbeError as exc:
                item["service_status"] = "unverifiable"
                item["error_code"] = exc.code
                item["detail"] = f"process verification failed ({exc.code})"
                return item

    if stopped_intentionally:
        if supervisor_alive:
            item["service_status"] = "running"
            item["error_code"] = "stopped_marker_process_alive"
            item["detail"] = "managed process still alive while .stopped marker is present"
            return item
        item["status"] = "stopped"
        item["service_status"] = "stopped"
        item["detail"] = "intentionally stopped (.stopped marker)"
        return item

    try:
        my_inodes, other_uid_present = run_with_deadline(
            deadline, listening_inodes_for_port, port
        )
    except DeadlineExceededError:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return item
    any_listener = bool(my_inodes) or other_uid_present

    if not supervisor_alive:
        if any_listener:
            item["service_status"] = "port-conflict"
            item["port_conflict"] = True
            item["error_code"] = "port_conflict"
            item["detail"] = f"port {port} held by unmanaged listener"
        else:
            item["service_status"] = "stopped"
            item["error_code"] = "not_running"
            item["detail"] = "service is not running (no .stopped marker)"
        return item

    if not supervised_flag:
        item["service_status"] = "legacy"
        item["error_code"] = "legacy_service"
        item["detail"] = "legacy unsupervised service (run proj web ensure to upgrade)"
        return item

    item["supervised"] = True
    item["supervisor_ppid"] = supervisor_ppid
    if supervisor_ppid is not None:
        item["detached_to_pid1"] = (supervisor_ppid == 1)
        if supervisor_ppid != 1:
            item["subreaper_captured"] = True
            item["warnings"].append("subreaper_captured")
            item["remediation"] = (
                f"supervisor ppid={supervisor_ppid} (subreaper-captured); start the PID-1 launcher outside Orca "
                f"(.devcontainer/start-proj-web-launcher.sh) and run 'proj web restart {name}'"
            )

    if time.monotonic() >= deadline:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return item

    if run_fd is None:
        item["error_code"] = "missing_supervisor_state"
        item["detail"] = "missing supervisor state directory"
        return item

    try:
        sup_bytes, _, sup_err = run_with_deadline(
            deadline,
            open_regular_at,
            run_fd,
            f"{name}.supervisor.json",
            max_bytes=MAX_META_BYTES,
        )
    except DeadlineExceededError:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return item
    if sup_err == "ENOENT":
        item["error_code"] = "missing_supervisor_state"
        item["detail"] = "missing supervisor state file"
        return item
    if sup_err is not None:
        item["error_code"] = "unsafe_supervisor_state"
        item["detail"] = f"unsafe supervisor state file ({sup_err})"
        return item
    try:
        sup = json.loads(sup_bytes.decode("utf-8"))
    except Exception:
        item["error_code"] = "corrupt_supervisor_state"
        item["detail"] = "corrupt supervisor state JSON"
        return item

    if (
        not isinstance(sup, dict)
        or sup.get("name") != name
        or not instance_id
        or str(sup.get("instance_id") or "") != instance_id
        or sup.get("supervisor_pid") != recorded_pid
    ):
        item["error_code"] = "supervisor_identity_mismatch"
        item["detail"] = "supervisor state identity mismatch"
        return item

    sup_state = sup.get("state")
    item["supervisor_state"] = sup_state if isinstance(sup_state, str) else None
    if sup_state == "backoff":
        item["service_status"] = "restarting"
        item["error_code"] = "supervisor_restarting"
        item["detail"] = "supervisor is in restart backoff"
        return item
    if sup_state == "stopping":
        item["service_status"] = "stopping"
        item["error_code"] = "supervisor_stopping"
        item["detail"] = "supervisor is stopping"
        return item
    if sup_state != "running":
        item["service_status"] = str(sup_state or "unknown")
        item["error_code"] = "supervisor_not_running"
        item["detail"] = f"unexpected supervisor state '{item['service_status']}'"
        return item

    child_pid = sup.get("child_pid")
    child_starttime = sup.get("child_starttime")
    if not isinstance(child_pid, int) or isinstance(child_pid, bool) or child_pid <= 1:
        item["error_code"] = "missing_child_pid"
        item["detail"] = "missing valid supervised child_pid"
        return item

    try:
        child_verified = run_with_deadline(
            deadline, verify_recorded_child, recorded_pid, child_pid, child_starttime
        )
    except DeadlineExceededError:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return item
    if not child_verified:
        item["error_code"] = "child_identity_mismatch"
        item["detail"] = "child_starttime or ancestry mismatch"
        return item

    try:
        owned_pids = run_with_deadline(deadline, collect_child_tree_pids, child_pid)
        owned_socket_inodes = run_with_deadline(
            deadline, collect_pid_socket_inodes, owned_pids
        )
    except DeadlineExceededError:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return item

    item["service_status"] = "running"

    if not any_listener:
        item["owns_listener"] = False
        item["error_code"] = "not_listening"
        item["detail"] = f"supervisor running but nothing is listening on port {port}"
        return item

    if other_uid_present or not my_inodes or not my_inodes.issubset(owned_socket_inodes):
        item["owns_listener"] = False
        item["port_conflict"] = True
        item["service_status"] = "port-conflict"
        item["error_code"] = "port_conflict"
        item["detail"] = f"port-conflict: port {port} owned by unrelated listener"
        return item

    item["owns_listener"] = True

    if time.monotonic() >= deadline:
        item["error_code"] = "deadline_exceeded"
        item["detail"] = "deadline_exceeded"
        return item

    try:
        http_status = probe_http_status_only(
            port,
            "GET",
            "/health",
            [("Host", f"127.0.0.1:{port}"), ("Connection", "close")],
            deadline,
        )
        item["http_status"] = http_status
    except ProbeError as exc:
        item["error_code"] = exc.code
        item["detail"] = (
            "deadline_exceeded"
            if exc.code == "deadline_exceeded"
            else f"GET /health failed ({exc.code})"
        )
        return item

    if http_status != 200:
        item["error_code"] = "http_status_error"
        item["detail"] = f"GET http://127.0.0.1:{port}/health returned HTTP {http_status}"
        return item

    item["status"] = "pass"
    if item["subreaper_captured"]:
        item["detail"] = (
            f"supervised, listener owned, /health HTTP 200 (warning: subreaper-captured ppid={item['supervisor_ppid']})"
        )
    else:
        item["detail"] = "supervised, listener owned, /health HTTP 200"
    return item


def verify_ancestor_dir_stat(st, my_uid):
    if not stat.S_ISDIR(st.st_mode):
        raise ProbeError("unsafe_quota_state_path")
    if st.st_uid not in (0, my_uid):
        raise ProbeError("unsafe_quota_state_path")
    if (st.st_mode & 0o022) != 0 and (st.st_mode & 0o1000) == 0:
        raise ProbeError("unsafe_quota_state_path")


def verify_leaf_dir_stat(st, my_uid):
    if not stat.S_ISDIR(st.st_mode):
        raise ProbeError("unsafe_quota_state_dir")
    if st.st_uid != my_uid:
        raise ProbeError("unsafe_quota_state_dir")
    if (st.st_mode & 0o022) != 0:
        raise ProbeError("unsafe_quota_state_dir")


def verify_ancestor_chain_ro(ancestor_dir, depth=0, deadline=None):
    check_deadline(deadline)
    if depth > MAX_ANCESTOR_SYMLINK_DEPTH:
        raise ProbeError("unsafe_quota_state_path")
    my_uid = os.geteuid()
    root_dir = "/"
    try:
        parent_st = os.lstat(root_dir)
    except OSError as exc:
        raise ProbeError("unsafe_quota_state_path") from exc
    if stat.S_ISLNK(parent_st.st_mode):
        raise ProbeError("unsafe_quota_state_path")
    verify_ancestor_dir_stat(parent_st, my_uid)

    rel = os.path.relpath(ancestor_dir, root_dir)
    parts = [] if rel == "." else [p for p in rel.split(os.sep) if p]
    cur = root_dir

    for seg in parts:
        check_deadline(deadline)
        cur = os.path.join(cur, seg)
        try:
            st = os.lstat(cur)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return None
            raise ProbeError("unsafe_quota_state_path") from exc

        if stat.S_ISLNK(st.st_mode):
            if not (st.st_uid == 0 and parent_st.st_uid == 0 and (parent_st.st_mode & 0o022) == 0):
                raise ProbeError("unsafe_quota_state_path")
            link_target = os.readlink(cur)
            resolved_link = os.path.abspath(os.path.join(os.path.dirname(cur), link_target))
            sub = verify_ancestor_chain_ro(resolved_link, depth=depth + 1, deadline=deadline)
            if sub is None:
                return None
            cur = sub
            parent_st = os.lstat(cur)
            verify_ancestor_dir_stat(parent_st, my_uid)
            continue

        verify_ancestor_dir_stat(st, my_uid)
        parent_st = st

    return cur


def parse_http_env_text(raw_text):
    """Strict pure-Python dotenv parser matching tools/quota/lib/http-env.mjs (zero value echoes)."""
    if raw_text.startswith("\ufeff"):
        raw_text = raw_text[1:]
    lines = re.split(r"\r?\n", raw_text)
    values = {}
    for idx, line in enumerate(lines, start=1):
        if re.search(r"[\x00-\x08\x0b-\x1f\x7f]", line):
            raise ValueError(f"invalid http.env line {idx}: control characters not allowed")
        trimmed = line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        assignment = re.sub(r"^export[ \t]+", "", trimmed)
        eq_idx = assignment.find("=")
        if eq_idx <= 0:
            raise ValueError(f"invalid http.env line {idx}: expected KEY=VALUE")
        key = assignment[:eq_idx].strip()
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key) or key not in ALLOWED_HTTP_ENV_KEYS:
            raise ValueError(f"invalid http.env line {idx}: unsupported key")
        raw_rest = assignment[eq_idx + 1 :]
        rhs = raw_rest.lstrip(" \t")
        if rhs.startswith("'"):
            close_idx = rhs.find("'", 1)
            if close_idx == -1:
                raise ValueError(f"invalid http.env line {idx}: unclosed single quote")
            val = rhs[1:close_idx]
            trailing = rhs[close_idx + 1 :]
            if not re.match(r"^(?:[ \t]+#.*|[ \t]*)$", trailing):
                raise ValueError(f"invalid http.env line {idx}: trailing content after quote")
            if re.search(r"[\x00-\x1f\x7f]", val):
                raise ValueError(f"invalid http.env line {idx}: control characters in value")
        elif rhs.startswith('"'):
            acc = []
            closed = False
            close_idx = -1
            j = 1
            while j < len(rhs):
                ch = rhs[j]
                if ch == '"':
                    closed = True
                    close_idx = j
                    break
                if ch == "\\":
                    if j + 1 >= len(rhs):
                        raise ValueError(f"invalid http.env line {idx}: unclosed double quote")
                    nxt = rhs[j + 1]
                    if nxt in ("\\", '"', "$"):
                        acc.append(nxt)
                        j += 2
                        continue
                    raise ValueError(f"invalid http.env line {idx}: unsupported escape sequence")
                acc.append(ch)
                j += 1
            if not closed:
                raise ValueError(f"invalid http.env line {idx}: unclosed double quote")
            trailing = rhs[close_idx + 1 :]
            if not re.match(r"^(?:[ \t]+#.*|[ \t]*)$", trailing):
                raise ValueError(f"invalid http.env line {idx}: trailing content after quote")
            val = "".join(acc)
            if re.search(r"[\x00-\x1f\x7f]", val):
                raise ValueError(f"invalid http.env line {idx}: control characters in value")
        else:
            val = re.sub(r"[ \t]+#.*$", "", raw_rest).strip()
            if re.search(r"[\x00-\x1f\x7f]", val):
                raise ValueError(f"invalid http.env line {idx}: control characters in value")
        values[key] = val
    return values


def parse_host_entry(raw_host):
    trimmed = raw_host.strip()
    if not trimmed or re.search(r"[\s/@?#\x00-\x1f\x7f]", trimmed):
        return None
    if trimmed.startswith("["):
        m = re.match(r"^\[([0-9A-Fa-f:]+)\](?::(\d{1,5}))?$", trimmed)
        if not m:
            return None
        hostname = m.group(1).lower()
        port_str = m.group(2)
        bracketed = True
    else:
        m = re.match(r"^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$", trimmed)
        if not m:
            return None
        hostname = m.group(1).lower()
        port_str = m.group(2)
        bracketed = False
    port = None
    if port_str is not None:
        port = int(port_str)
        if port < 1 or port > 65535:
            return None
    return hostname, port, bracketed


def _load_quota_http_env(resolved_dir):
    canon_anc = verify_ancestor_chain_ro(os.path.dirname(resolved_dir))
    if canon_anc is None:
        return "skip", {"status": "skip", "error_code": None, "detail": "http.env not present"}

    leaf_path = os.path.join(canon_anc, os.path.basename(resolved_dir))
    dir_fd, dir_err = open_dir_nofollow(leaf_path)
    if dir_err == "ENOENT":
        return "skip", {"status": "skip", "error_code": None, "detail": "http.env not present"}
    if dir_err is not None:
        return "fail", {
            "status": "fail",
            "error_code": "unsafe_quota_state_dir",
            "detail": f"refusing unsafe QUOTA_STATE directory ({dir_err})",
        }

    try:
        dir_st = os.fstat(dir_fd)
        try:
            verify_leaf_dir_stat(dir_st, os.geteuid())
        except ProbeError as exc:
            return "fail", {
                "status": "fail",
                "error_code": exc.code,
                "detail": "refusing QUOTA_STATE directory with unsafe owner or permissions",
            }

        raw_bytes, _, read_err = open_regular_at(
            dir_fd,
            "http.env",
            max_bytes=MAX_HTTP_ENV_BYTES,
            required_modes=(0o600, 0o400),
        )
        if read_err == "ENOENT":
            return "skip", {"status": "skip", "error_code": None, "detail": "http.env not present"}
        if read_err == "symlink":
            return "fail", {
                "status": "fail",
                "error_code": "http_env_symlink",
                "detail": "refusing symlinked http.env",
            }
        if read_err == "unsafe_permissions":
            return "fail", {
                "status": "fail",
                "error_code": "http_env_unsafe_permissions",
                "detail": "refusing http.env with unsafe permissions (require 0600 or 0400)",
            }
        if read_err == "too_large":
            return "fail", {
                "status": "fail",
                "error_code": "http_env_too_large",
                "detail": "refusing http.env exceeding 16 KiB",
            }
        if read_err is not None:
            return "fail", {
                "status": "fail",
                "error_code": f"http_env_{read_err}",
                "detail": f"refusing unsafe http.env ({read_err})",
            }
        return "ok", raw_bytes
    finally:
        try:
            os.close(dir_fd)
        except OSError:
            pass


def check_quota_allowed_host(quota_item, quota_state_dir, deadline):
    if quota_item is None:
        return {"status": "skip", "error_code": None, "detail": "quota-mcp not registered"}
    if quota_item["stopped_intentionally"]:
        return {"status": "skip", "error_code": None, "detail": "quota-mcp intentionally stopped"}
    if quota_item.get("error_code") == "deadline_exceeded" or time.monotonic() >= deadline:
        return {
            "status": "fail",
            "error_code": "deadline_exceeded",
            "http_status": None,
            "detail": "deadline_exceeded",
        }

    resolved_dir = os.path.abspath(quota_state_dir)
    if resolved_dir == "/":
        return {
            "status": "fail",
            "error_code": "unsafe_quota_state_path",
            "detail": "refusing root directory as QUOTA_STATE",
        }

    try:
        load_kind, load_payload = run_with_deadline(deadline, _load_quota_http_env, resolved_dir)
    except DeadlineExceededError:
        return {
            "status": "fail",
            "error_code": "deadline_exceeded",
            "http_status": None,
            "detail": "deadline_exceeded",
        }
    except ProbeError as exc:
        return {"status": "fail", "error_code": exc.code, "detail": f"unsafe QUOTA_STATE path ({exc.code})"}
    if load_kind != "ok":
        return load_payload
    raw_bytes = load_payload

    if time.monotonic() >= deadline:
        return {
            "status": "fail",
            "error_code": "deadline_exceeded",
            "http_status": None,
            "detail": "deadline_exceeded",
        }

    try:
        values = parse_http_env_text(raw_bytes.decode("utf-8"))
    except UnicodeDecodeError:
        return {"status": "fail", "error_code": "http_env_invalid_utf8", "detail": "invalid UTF-8 in http.env"}
    except ValueError as exc:
        return {"status": "fail", "error_code": "http_env_parse_error", "detail": str(exc)}

    token = values.get("QUOTA_HTTP_TOKEN", "")
    raw_hosts = values.get("QUOTA_ALLOWED_HOSTS", "")
    if not token or not raw_hosts:
        return {
            "status": "skip",
            "error_code": None,
            "detail": "http.env does not configure both QUOTA_ALLOWED_HOSTS and QUOTA_HTTP_TOKEN",
        }

    segments = [seg.strip() for seg in raw_hosts.split(",") if seg.strip()]
    if not segments:
        return {"status": "skip", "error_code": None, "detail": "QUOTA_ALLOWED_HOSTS has no host entries"}

    parsed_entries = []
    for seg in segments:
        parsed = parse_host_entry(seg)
        if parsed is None:
            return {
                "status": "fail",
                "error_code": "http_env_invalid_allowed_hosts",
                "detail": "invalid QUOTA_ALLOWED_HOSTS entry in http.env",
            }
        parsed_entries.append(parsed)

    if quota_item["status"] != "pass":
        return {"status": "skip", "error_code": None, "detail": "quota-mcp is not running (see services check)"}

    if time.monotonic() >= deadline:
        return {
            "status": "fail",
            "error_code": "deadline_exceeded",
            "http_status": None,
            "detail": "deadline_exceeded",
        }

    hostname, entry_port, bracketed = parsed_entries[0]
    host_part = f"[{hostname}]" if bracketed or ":" in hostname else hostname
    probe_port = entry_port if entry_port is not None else quota_item["port"]
    host_header = f"{host_part}:{probe_port}"

    try:
        status_code = probe_http_status_only(
            quota_item["port"],
            "GET",
            "/health",
            [("Host", host_header), ("Connection", "close")],
            deadline,
        )
    except ProbeError as exc:
        return {
            "status": "fail",
            "error_code": exc.code,
            "http_status": None,
            "detail": "deadline_exceeded" if exc.code == "deadline_exceeded" else f"allowed-host /health probe failed ({exc.code})",
        }

    if status_code != 200:
        return {
            "status": "fail",
            "error_code": "http_status_error",
            "http_status": status_code,
            "detail": f"allowed-host /health probe returned HTTP {status_code} (expected 200)",
        }

    return {
        "status": "pass",
        "error_code": None,
        "http_status": 200,
        "detail": "allowed host header accepted on /health (HTTP 200)",
    }


def extract_jsonrpc_from_response(headers, raw_bytes, expected_id=1):
    content_type = headers.get("content-type", "").lower()
    text = raw_bytes.decode("utf-8")
    if "text/event-stream" in content_type or re.match(r"^(?:event|data):", text.lstrip()):
        candidates = []
        data_lines = []
        for line in text.splitlines():
            if not line.strip():
                if data_lines:
                    candidates.append("\n".join(data_lines))
                    data_lines = []
                continue
            if line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
        if data_lines:
            candidates.append("\n".join(data_lines))
        for payload in candidates:
            if not payload or payload == "[DONE]":
                continue
            obj = json.loads(payload)
            if isinstance(obj, dict) and obj.get("id") == expected_id:
                return obj
        for payload in candidates:
            if not payload or payload == "[DONE]":
                continue
            obj = json.loads(payload)
            if isinstance(obj, dict):
                return obj
        raise ValueError("missing_jsonrpc_payload")
    return json.loads(text)


def check_kb_mcp_write_fence(kb_item, deadline):
    if kb_item is None:
        return {"status": "skip", "error_code": None, "detail": "kb-mcp not registered"}
    if kb_item["stopped_intentionally"]:
        return {"status": "skip", "error_code": None, "detail": "kb-mcp intentionally stopped"}
    if kb_item.get("error_code") == "deadline_exceeded" or time.monotonic() >= deadline:
        return {"status": "fail", "error_code": "deadline_exceeded", "detail": "deadline_exceeded"}
    if kb_item["status"] != "pass":
        return {"status": "skip", "error_code": None, "detail": "kb-mcp is not running (see services check)"}

    port = kb_item["port"]
    base_headers = [
        ("Host", f"127.0.0.1:{port}"),
        ("Content-Type", "application/json"),
        ("Accept", "application/json, text/event-stream"),
        ("Connection", "close"),
    ]
    list_req = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        separators=(",", ":"),
    ).encode("utf-8")

    try:
        status_code, resp_headers, raw_body = probe_http_full(
            port, "POST", "/mcp", base_headers, list_req, deadline
        )
    except ProbeError as exc:
        return {
            "status": "fail",
            "error_code": exc.code,
            "detail": "deadline_exceeded" if exc.code == "deadline_exceeded" else f"POST /mcp tools/list failed ({exc.code})",
        }

    needs_init = status_code == 400
    parsed = None
    if not needs_init and status_code == 200:
        try:
            parsed = extract_jsonrpc_from_response(resp_headers, raw_body, expected_id=1)
            if isinstance(parsed, dict) and "error" in parsed:
                msg = str(parsed["error"].get("message", "")).lower()
                if "session" in msg or "initializ" in msg:
                    needs_init = True
        except Exception:
            parsed = None

    if needs_init:
        if time.monotonic() >= deadline:
            return {"status": "fail", "error_code": "deadline_exceeded", "detail": "deadline_exceeded"}
        init_req = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 0,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "proj-web-doctor", "version": "1.0"},
                },
            },
            separators=(",", ":"),
        ).encode("utf-8")
        try:
            init_status, init_headers, _ = probe_http_full(
                port, "POST", "/mcp", base_headers, init_req, deadline
            )
            if init_status != 200:
                return {
                    "status": "fail",
                    "error_code": "http_status_error",
                    "http_status": init_status,
                    "detail": f"POST /mcp initialize returned HTTP {init_status}",
                }
            retry_headers = list(base_headers)
            session_id = init_headers.get("mcp-session-id")
            if session_id:
                retry_headers.append(("Mcp-Session-Id", session_id))
            status_code, resp_headers, raw_body = probe_http_full(
                port, "POST", "/mcp", retry_headers, list_req, deadline
            )
            parsed = None
        except ProbeError as exc:
            return {
                "status": "fail",
                "error_code": exc.code,
                "detail": "deadline_exceeded" if exc.code == "deadline_exceeded" else f"POST /mcp initialized tools/list failed ({exc.code})",
            }

    if status_code != 200:
        return {
            "status": "fail",
            "error_code": "http_status_error",
            "http_status": status_code,
            "detail": f"POST /mcp returned HTTP {status_code}",
        }

    try:
        if parsed is None:
            parsed = extract_jsonrpc_from_response(resp_headers, raw_body, expected_id=1)
    except Exception:
        return {
            "status": "fail",
            "error_code": "mcp_invalid_jsonrpc",
            "detail": "invalid /mcp JSON-RPC response",
        }

    if not isinstance(parsed, dict) or parsed.get("jsonrpc") != "2.0" or "error" in parsed:
        return {
            "status": "fail",
            "error_code": "mcp_invalid_jsonrpc",
            "detail": "POST /mcp returned JSON-RPC error or malformed envelope",
        }

    result = parsed.get("result")
    tools = result.get("tools") if isinstance(result, dict) else None
    if not isinstance(tools, list) or len(tools) == 0:
        return {
            "status": "fail",
            "error_code": "mcp_empty_tools",
            "detail": "POST /mcp tools/list returned empty or non-list tools",
        }

    tool_names = []
    for entry in tools:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str) or not entry["name"].strip():
            return {
                "status": "fail",
                "error_code": "mcp_invalid_tool_descriptor",
                "detail": "POST /mcp tools/list contained invalid tool descriptor",
            }
        tool_names.append(entry["name"])

    exposed_write = sorted(n for n in tool_names if n in FORBIDDEN_KB_WRITE_TOOLS)
    if exposed_write:
        return {
            "status": "fail",
            "error_code": "mcp_write_tools_exposed",
            "tool_count": len(tool_names),
            "exposed_write_tools": exposed_write,
            "detail": f"unauthenticated /mcp exposed write tools: {', '.join(exposed_write)}",
        }

    return {
        "status": "pass",
        "error_code": None,
        "tool_count": len(tool_names),
        "exposed_write_tools": [],
        "detail": f"unauthenticated /mcp tools/list read-only ({len(tool_names)} tools, 0 write tools)",
    }


def _load_initial_state(state_dir, registry_path, run_dir):
    state_status, state_err = verify_dir_not_symlink(state_dir)
    if state_status == "error":
        return "state_error", state_err, None, None
    if state_status == "missing":
        return "state_missing", None, None, None

    if not is_contained_path(state_dir, registry_path, allow_self=False):
        return "fail_detail", "PROJ_WEB_REGISTRY escapes PROJ_STATE", None, None

    if not is_contained_path(state_dir, run_dir, allow_self=False):
        return "fail_detail", "PROJ_WEB_RUN escapes PROJ_STATE", None, None

    state_fd, state_fd_err = open_dir_nofollow(os.path.abspath(state_dir))
    if state_fd_err is not None:
        return "fail_detail", f"unsafe PROJ_STATE ({state_fd_err})", None, None

    try:
        reg_rel = os.path.relpath(os.path.abspath(registry_path), os.path.abspath(state_dir))
        if reg_rel == os.path.basename(registry_path):
            reg_bytes, _, reg_err = open_regular_at(
                state_fd, reg_rel, max_bytes=MAX_REGISTRY_BYTES
            )
        else:
            reg_parent_fd, reg_parent_err = open_dir_nofollow(
                os.path.dirname(os.path.abspath(registry_path))
            )
            if reg_parent_err == "ENOENT":
                reg_bytes, reg_err = None, "ENOENT"
            elif reg_parent_err is not None:
                reg_bytes, reg_err = None, reg_parent_err
            else:
                try:
                    reg_bytes, _, reg_err = open_regular_at(
                        reg_parent_fd,
                        os.path.basename(registry_path),
                        max_bytes=MAX_REGISTRY_BYTES,
                    )
                finally:
                    os.close(reg_parent_fd)
    finally:
        os.close(state_fd)

    if reg_err == "ENOENT":
        return "reg_missing", None, None, None
    if reg_err is not None:
        return "fail_detail", f"unsafe web.tsv ({reg_err})", None, None

    try:
        reg_text = reg_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return "fail_detail", "invalid UTF-8 in web.tsv", None, None

    run_status, run_err = verify_dir_not_symlink(run_dir)
    if run_status == "error":
        return "fail_detail", f"unsafe PROJ_WEB_RUN ({run_err})", None, None

    run_fd = None
    if run_status == "ok":
        run_fd, run_fd_err = open_dir_nofollow(os.path.abspath(run_dir))
        if run_fd_err not in (None, "ENOENT"):
            return "fail_detail", f"unsafe PROJ_WEB_RUN ({run_fd_err})", None, None

    try:
        entries = []
        parse_errors = []
        for line in reg_text.splitlines():
            check_deadline()
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) < 3:
                parse_errors.append(
                    {
                        "name": parts[0] if parts else "unknown",
                        "port": None,
                        "status": "fail",
                        "service_status": "invalid",
                        "error_code": "malformed_registry_row",
                        "supervised": False,
                        "supervisor_state": None,
                        "stopped_intentionally": False,
                        "owns_listener": False,
                        "port_conflict": False,
                        "http_status": None,
                        "supervisor_ppid": None,
                        "detached_to_pid1": None,
                        "subreaper_captured": False,
                        "launcher_used": None,
                        "warnings": [],
                        "remediation": None,
                        "detail": "malformed web.tsv row",
                    }
                )
                continue
            svc_name = parts[0]
            port_raw = parts[1]
            if not port_raw.isdigit():
                parse_errors.append(
                    {
                        "name": svc_name,
                        "port": None,
                        "status": "fail",
                        "service_status": "invalid",
                        "error_code": "invalid_port",
                        "supervised": False,
                        "supervisor_state": None,
                        "stopped_intentionally": False,
                        "owns_listener": False,
                        "port_conflict": False,
                        "http_status": None,
                        "supervisor_ppid": None,
                        "detached_to_pid1": None,
                        "subreaper_captured": False,
                        "launcher_used": None,
                        "warnings": [],
                        "remediation": None,
                        "detail": f"invalid port '{port_raw}'",
                    }
                )
                continue
            entries.append((svc_name, int(port_raw)))

        canon_state = os.path.realpath(os.path.abspath(state_dir))
        check_deadline()
        return "ok", (entries, parse_errors), run_fd, canon_state
    except BaseException:
        if run_fd is not None:
            try:
                os.close(run_fd)
            except OSError:
                pass
        raise


def make_launcher_skeleton(status="skip", detail="launcher not running"):
    return {
        "status": status,
        "running": False,
        "pid": None,
        "launcher_ppid": None,
        "detached_to_pid1": None,
        "socket_safe": None,
        "error_code": None,
        "warning_code": None,
        "detail": detail,
        "remediation": None,
    }


def verify_recorded_launcher(rec_pid, meta_pgid, meta_start, deadline=None):
    check_deadline(deadline)
    if not isinstance(rec_pid, int) or isinstance(rec_pid, bool) or rec_pid <= 1 or rec_pid == os.getpid():
        return False, None
    my_uid = os.geteuid()
    pfd = None
    try:
        try:
            if os.stat(f"/proc/{rec_pid}").st_uid != my_uid:
                return False, None
            pfd = os.pidfd_open(rec_pid, 0)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ESRCH):
                return False, None
            raise ProbeError("pidfd_denied") from exc

        if fdinfo_pid(pfd) != rec_pid:
            return False, None
        check_deadline(deadline)
        st = read_proc_stat(rec_pid)
        if st is None:
            return False, None
        _, live_ppid, live_pgid, live_start = st
        if not meta_start or live_start != meta_start:
            return False, None
        if meta_pgid is None or live_pgid != meta_pgid:
            return False, None
        check_deadline(deadline)
        if not launcher_cmdline_matches(rec_pid):
            return False, None
        if fdinfo_pid(pfd) != rec_pid:
            return False, None
        return True, live_ppid
    finally:
        if pfd is not None:
            try:
                os.close(pfd)
            except OSError:
                pass


def ping_launcher_socket_fd(sfd, deadline):
    check_deadline(deadline)
    probe_deadline = min(deadline, time.monotonic() + PER_PROBE_MAX_SEC)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(next_socket_timeout(deadline, probe_deadline))
        sock.connect(f"/proc/self/fd/{sfd}")
        sock.settimeout(next_socket_timeout(deadline, probe_deadline))
        sock.sendall(b'{"action":"ping"}\n')
        buf = bytearray()
        while True:
            if len(buf) > 8192:
                raise ProbeError("launcher_ping_failed")
            sock.settimeout(next_socket_timeout(deadline, probe_deadline))
            chunk = sock.recv(1024)
            if not chunk:
                break
            buf.extend(chunk)
            if b"\n" in buf:
                break
        line = bytes(buf.split(b"\n", 1)[0])
        if not line:
            raise ProbeError("launcher_ping_failed")
        return json.loads(line.decode("utf-8"))
    except ProbeError:
        raise
    except Exception as exc:
        if time.monotonic() >= deadline:
            raise DeadlineExceededError() from exc
        raise ProbeError("launcher_ping_failed") from exc
    finally:
        try:
            sock.close()
        except OSError:
            pass


def _inspect_launcher_sync(run_dir, run_fd, canon_state, has_active_services, pidfd_ok, pidfd_err, deadline):
    check_deadline(deadline)
    if run_fd is None:
        run_status, run_err = verify_dir_not_symlink(run_dir)
        if run_status == "error":
            res = make_launcher_skeleton("fail", f"unsafe PROJ_WEB_RUN ({run_err})")
            res["socket_safe"] = False
            res["error_code"] = "unsafe_launcher_run_dir"
            return res
        if has_active_services:
            res = make_launcher_skeleton("warn", "PID-1 launcher is not running while active Managed services exist")
            res["socket_safe"] = True
            res["warning_code"] = "launcher_not_running"
            res["remediation"] = "Start PID-1 launcher outside Orca (.devcontainer/start-proj-web-launcher.sh) and restart subreaper-captured services"
            return res
        res = make_launcher_skeleton("skip", "launcher not running (no active services)")
        res["socket_safe"] = True
        return res

    my_uid = os.geteuid()
    opath_flag = getattr(os, "O_PATH", 0)
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | nofollow
    launcher_dir_fd = None
    sfd = None
    try:
        try:
            run_st = os.fstat(run_fd)
        except OSError as exc:
            res = make_launcher_skeleton("fail", "unreadable PROJ_WEB_RUN")
            res["socket_safe"] = False
            res["error_code"] = "unsafe_launcher_run_dir"
            return res
        if not stat.S_ISDIR(run_st.st_mode) or run_st.st_uid != my_uid or (run_st.st_mode & 0o022) != 0:
            res = make_launcher_skeleton("fail", "unsafe owner or permissions on PROJ_WEB_RUN")
            res["socket_safe"] = False
            res["error_code"] = "unsafe_launcher_run_dir"
            return res

        try:
            launcher_dir_fd = os.open(".launcher", dir_flags, dir_fd=run_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                if has_active_services:
                    res = make_launcher_skeleton("warn", "PID-1 launcher is not running while active Managed services exist")
                    res["socket_safe"] = True
                    res["warning_code"] = "launcher_not_running"
                    res["remediation"] = "Start PID-1 launcher outside Orca (.devcontainer/start-proj-web-launcher.sh) and restart subreaper-captured services"
                    return res
                res = make_launcher_skeleton("skip", "launcher not running (no active services)")
                res["socket_safe"] = True
                return res
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                res = make_launcher_skeleton("fail", "refusing symlinked .launcher directory")
                res["socket_safe"] = False
                res["error_code"] = "unsafe_launcher_dir"
                return res
            res = make_launcher_skeleton("fail", "unsafe .launcher runtime directory")
            res["socket_safe"] = False
            res["error_code"] = "unsafe_launcher_dir"
            return res

        ldir_st = os.fstat(launcher_dir_fd)
        if not stat.S_ISDIR(ldir_st.st_mode) or ldir_st.st_uid != my_uid or stat.S_IMODE(ldir_st.st_mode) != 0o700:
            res = make_launcher_skeleton("fail", "refusing .launcher directory without exact 0700 mode and owner UID")
            res["socket_safe"] = False
            res["error_code"] = "unsafe_launcher_dir"
            return res

        sst = None
        if opath_flag:
            try:
                sfd = os.open("launcher.sock", opath_flag | nofollow, dir_fd=launcher_dir_fd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    sfd = None
                elif exc.errno in (errno.ELOOP, errno.EMLINK):
                    res = make_launcher_skeleton("fail", "refusing symlinked launcher.sock")
                    res["socket_safe"] = False
                    res["error_code"] = "launcher_socket_symlink"
                    return res
                else:
                    res = make_launcher_skeleton("fail", "unreadable launcher.sock")
                    res["socket_safe"] = False
                    res["error_code"] = "launcher_socket_unreadable"
                    return res
            if sfd is not None:
                sst = os.fstat(sfd)
        else:
            try:
                sst = os.lstat("launcher.sock", dir_fd=launcher_dir_fd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    sst = None
                else:
                    res = make_launcher_skeleton("fail", "unreadable launcher.sock")
                    res["socket_safe"] = False
                    res["error_code"] = "launcher_socket_unreadable"
                    return res

        if sst is not None:
            if stat.S_ISLNK(sst.st_mode):
                res = make_launcher_skeleton("fail", "refusing symlinked launcher.sock")
                res["socket_safe"] = False
                res["error_code"] = "launcher_socket_symlink"
                return res
            if not stat.S_ISSOCK(sst.st_mode):
                res = make_launcher_skeleton("fail", "refusing non-socket launcher.sock")
                res["socket_safe"] = False
                res["error_code"] = "launcher_socket_not_socket"
                return res
            if sst.st_uid != my_uid:
                res = make_launcher_skeleton("fail", "refusing launcher.sock not owned by current user")
                res["socket_safe"] = False
                res["error_code"] = "launcher_socket_owner_mismatch"
                return res
            if stat.S_IMODE(sst.st_mode) != 0o600:
                res = make_launcher_skeleton("fail", "refusing launcher.sock without exact 0600 mode")
                res["socket_safe"] = False
                res["error_code"] = "launcher_socket_unsafe_permissions"
                return res

        has_sock = sst is not None
        meta_bytes, _, meta_err = open_regular_at(
            launcher_dir_fd, "launcher.meta", max_bytes=MAX_META_BYTES, required_modes=(0o600,)
        )
        if meta_err not in (None, "ENOENT"):
            res = make_launcher_skeleton("fail", f"unsafe launcher.meta ({meta_err})")
            res["socket_safe"] = True if has_sock else None
            res["error_code"] = "unsafe_launcher_meta"
            return res

        if meta_bytes is None and not has_sock:
            if has_active_services:
                res = make_launcher_skeleton("warn", "PID-1 launcher is not running while active Managed services exist")
                res["socket_safe"] = True
                res["warning_code"] = "launcher_not_running"
                res["remediation"] = "Start PID-1 launcher outside Orca (.devcontainer/start-proj-web-launcher.sh) and restart subreaper-captured services"
                return res
            res = make_launcher_skeleton("skip", "launcher not running (no active services)")
            res["socket_safe"] = True
            return res

        meta = None
        if meta_bytes is not None:
            try:
                parsed = json.loads(meta_bytes.decode("utf-8"))
                if isinstance(parsed, dict) and parsed.get("state_dir") == canon_state:
                    meta = parsed
            except Exception:
                meta = None

        if meta is None:
            if has_sock:
                res = make_launcher_skeleton("warn", "stale launcher.sock without readable launcher.meta")
                res["socket_safe"] = True
                res["warning_code"] = "launcher_stale"
                res["remediation"] = "Start PID-1 launcher outside Orca (.devcontainer/start-proj-web-launcher.sh)"
                return res
            res = make_launcher_skeleton("fail", "corrupt launcher.meta")
            res["error_code"] = "unsafe_launcher_meta"
            return res

        if not pidfd_ok:
            res = make_launcher_skeleton("fail", "launcher verification unavailable")
            res["socket_safe"] = True if has_sock else None
            res["error_code"] = pidfd_err or "pidfd_unavailable"
            return res

        rec_pid = meta.get("pid")
        meta_pgid = meta.get("pgid")
        meta_start = str(meta.get("starttime") or "")
        alive, live_ppid = verify_recorded_launcher(rec_pid, meta_pgid, meta_start, deadline=deadline)
        if not alive:
            res = make_launcher_skeleton("warn", "launcher is not running (stale launcher metadata/socket)")
            res["socket_safe"] = True
            res["warning_code"] = "launcher_stale"
            res["remediation"] = "Start PID-1 launcher outside Orca (.devcontainer/start-proj-web-launcher.sh)"
            return res

        if not has_sock:
            res = make_launcher_skeleton("fail", "launcher process alive but launcher.sock is missing")
            res["pid"] = rec_pid
            res["launcher_ppid"] = live_ppid
            res["detached_to_pid1"] = (live_ppid == 1)
            res["socket_safe"] = False
            res["error_code"] = "launcher_socket_missing"
            return res

        if sfd is None:
            res = make_launcher_skeleton("fail", "launcher socket ping failed")
            res["pid"] = rec_pid
            res["launcher_ppid"] = live_ppid
            res["detached_to_pid1"] = (live_ppid == 1)
            res["socket_safe"] = False
            res["error_code"] = "launcher_ping_failed"
            return res

        ping_resp = ping_launcher_socket_fd(sfd, deadline)
        if (
            not isinstance(ping_resp, dict)
            or ping_resp.get("ok") is not True
            or ping_resp.get("pid") != rec_pid
            or ping_resp.get("state_dir") != canon_state
        ):
            res = make_launcher_skeleton("fail", "launcher socket identity mismatch")
            res["pid"] = rec_pid
            res["launcher_ppid"] = live_ppid
            res["detached_to_pid1"] = (live_ppid == 1)
            res["socket_safe"] = False
            res["error_code"] = "launcher_identity_mismatch"
            return res

        if live_ppid == 1:
            res = make_launcher_skeleton("pass", "PID-1 launcher active and verified (0600 socket)")
            res["running"] = True
            res["pid"] = rec_pid
            res["launcher_ppid"] = 1
            res["detached_to_pid1"] = True
            res["socket_safe"] = True
            return res

        res = make_launcher_skeleton("warn", f"launcher running under non-PID-1 parent (ppid={live_ppid})")
        res["running"] = True
        res["pid"] = rec_pid
        res["launcher_ppid"] = live_ppid
        res["detached_to_pid1"] = False
        res["socket_safe"] = True
        res["warning_code"] = "launcher_not_pid1"
        res["remediation"] = "Restart web-launcher from outside Orca (.devcontainer/start-proj-web-launcher.sh) so launcher PPID is 1"
        return res
    finally:
        if sfd is not None:
            try:
                os.close(sfd)
            except OSError:
                pass
        if launcher_dir_fd is not None:
            try:
                os.close(launcher_dir_fd)
            except OSError:
                pass


def check_web_launcher(run_dir, run_fd, canon_state, has_active_services, pidfd_ok, pidfd_err, deadline):
    try:
        return run_with_deadline(
            deadline,
            _inspect_launcher_sync,
            run_dir,
            run_fd,
            canon_state,
            has_active_services,
            pidfd_ok,
            pidfd_err,
            deadline,
        )
    except DeadlineExceededError:
        res = make_launcher_skeleton("fail", "deadline_exceeded")
        res["error_code"] = "deadline_exceeded"
        return res
    except ProbeError as exc:
        res = make_launcher_skeleton("fail", f"launcher check failed ({exc.code})")
        res["socket_safe"] = False
        res["error_code"] = exc.code
        return res


def run_doctor(started=None):
    started = time.monotonic() if started is None else started
    deadline = started + DOCTOR_BUDGET_SEC

    report = {
        "ok": True,
        "duration_ms": 0,
        "checks": {
            "launcher": make_launcher_skeleton("skip", "launcher not running"),
            "services": {
                "status": "skip",
                "error_code": None,
                "total": 0,
                "active": 0,
                "stopped": 0,
                "failed": 0,
                "items": [],
                "detail": "no registered Managed services",
            },
            "quota_allowed_host": {"status": "skip", "error_code": None, "detail": "quota-mcp not registered"},
            "kb_mcp_write_fence": {"status": "skip", "error_code": None, "detail": "kb-mcp not registered"},
        },
    }

    try:
        if time.monotonic() >= deadline:
            raise DeadlineExceededError()
        home_dir = os.environ.get("HOME")
        if not home_dir:
            home_dir = run_with_deadline(deadline, os.path.expanduser, "~")
        state_dir = os.environ.get("PROJ_STATE") or os.path.join(home_dir, ".config", "proj")
        registry_path = os.environ.get("PROJ_WEB_REGISTRY") or os.path.join(state_dir, "web.tsv")
        run_dir = os.environ.get("PROJ_WEB_RUN") or os.path.join(state_dir, "web-run")
        quota_state_dir = os.environ.get("QUOTA_STATE") or os.path.join(home_dir, ".config", "quota")

        load_status, load_payload, run_fd, canon_state = run_with_deadline(
            deadline, _load_initial_state, state_dir, registry_path, run_dir
        )
    except DeadlineExceededError:
        report["ok"] = False
        report["checks"]["launcher"] = make_launcher_skeleton("fail", "deadline_exceeded")
        report["checks"]["launcher"]["error_code"] = "deadline_exceeded"
        report["checks"]["services"] = {
            "status": "fail",
            "error_code": "deadline_exceeded",
            "total": 0,
            "active": 0,
            "stopped": 0,
            "failed": 1,
            "items": [],
            "detail": "deadline_exceeded",
        }
        report["checks"]["quota_allowed_host"] = {
            "status": "fail",
            "error_code": "deadline_exceeded",
            "http_status": None,
            "detail": "deadline_exceeded",
        }
        report["checks"]["kb_mcp_write_fence"] = {
            "status": "fail",
            "error_code": "deadline_exceeded",
            "detail": "deadline_exceeded",
        }
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    if load_status == "state_error":
        report["ok"] = False
        report["checks"]["services"] = {
            "status": "fail",
            "error_code": load_payload,
            "total": 0,
            "active": 0,
            "stopped": 0,
            "failed": 1,
            "items": [],
            "detail": f"unsafe PROJ_STATE ({load_payload})",
        }
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report
    if load_status == "state_missing":
        report["checks"]["services"]["detail"] = "PROJ_STATE not present"
        report["checks"]["launcher"]["detail"] = "PROJ_STATE not present"
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report
    if load_status == "reg_missing":
        # Even without web.tsv, inspect existing run_dir read-only if present (catches unsafe launcher.sock).
        try:
            if run_with_deadline(deadline, os.path.lexists, run_dir):
                ro_run_fd, ro_err = run_with_deadline(deadline, open_dir_nofollow, os.path.abspath(run_dir))
                try:
                    if ro_err is not None and ro_err != "ENOENT":
                        report["checks"]["launcher"] = make_launcher_skeleton("fail", f"unsafe PROJ_WEB_RUN ({ro_err})")
                        report["checks"]["launcher"]["socket_safe"] = False
                        report["checks"]["launcher"]["error_code"] = "unsafe_launcher_run_dir"
                    elif ro_run_fd is not None:
                        p_ok, p_err = run_with_deadline(deadline, preflight_pidfd)
                        ro_canon = run_with_deadline(deadline, os.path.realpath, os.path.abspath(state_dir))
                        report["checks"]["launcher"] = check_web_launcher(
                            run_dir, ro_run_fd, ro_canon, False, p_ok, p_err, deadline
                        )
                finally:
                    if ro_run_fd is not None:
                        try:
                            os.close(ro_run_fd)
                        except OSError:
                            pass
        except DeadlineExceededError:
            report["checks"]["launcher"] = make_launcher_skeleton("fail", "deadline_exceeded")
            report["checks"]["launcher"]["error_code"] = "deadline_exceeded"
        report["ok"] = all(c["status"] != "fail" for c in report["checks"].values())
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report
    if load_status == "fail_detail":
        report["ok"] = False
        report["checks"]["services"]["status"] = "fail"
        report["checks"]["services"]["failed"] = 1
        report["checks"]["services"]["detail"] = load_payload
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    entries, parse_errors = load_payload
    try:
        if time.monotonic() >= deadline:
            pidfd_ok, pidfd_err = False, "deadline_exceeded"
        else:
            try:
                pidfd_ok, pidfd_err = run_with_deadline(deadline, preflight_pidfd)
            except DeadlineExceededError:
                pidfd_ok, pidfd_err = False, "deadline_exceeded"

        items = list(parse_errors)
        by_name = {}
        for svc_name, port in entries:
            if time.monotonic() >= deadline:
                item = make_deadline_exceeded_service_item(svc_name, port)
            else:
                item = inspect_managed_service(
                    svc_name, port, canon_state, run_fd, pidfd_ok, pidfd_err, deadline
                )
            items.append(item)
            by_name[svc_name] = item

        has_active = any(i["status"] == "pass" or i.get("supervised") for i in items)
        report["checks"]["launcher"] = check_web_launcher(
            run_dir, run_fd, canon_state, has_active, pidfd_ok, pidfd_err, deadline
        )
    finally:
        if run_fd is not None:
            try:
                os.close(run_fd)
            except OSError:
                pass

    total = len(items)
    stopped_count = sum(1 for i in items if i["status"] == "stopped")
    failed_count = sum(1 for i in items if i["status"] == "fail")
    active_count = sum(1 for i in items if i["status"] == "pass")

    if failed_count > 0:
        svc_status = "fail"
        svc_detail = f"{failed_count} of {total} managed service(s) failed"
    elif total == 0:
        svc_status = "skip"
        svc_detail = "no registered Managed services"
    elif active_count == 0 and stopped_count > 0:
        svc_status = "stopped"
        svc_detail = f"all {stopped_count} registered service(s) intentionally stopped"
    else:
        svc_status = "pass"
        svc_detail = f"{active_count} active healthy, {stopped_count} intentionally stopped"

    report["checks"]["services"] = {
        "status": svc_status,
        "error_code": (
            "deadline_exceeded"
            if any(i.get("error_code") == "deadline_exceeded" for i in items)
            else None
        ),
        "total": total,
        "active": active_count,
        "stopped": stopped_count,
        "failed": failed_count,
        "items": items,
        "detail": svc_detail,
    }

    report["checks"]["quota_allowed_host"] = check_quota_allowed_host(
        by_name.get("quota-mcp"), quota_state_dir, deadline
    )
    report["checks"]["kb_mcp_write_fence"] = check_kb_mcp_write_fence(
        by_name.get("kb-mcp"), deadline
    )

    report["ok"] = all(c["status"] != "fail" for c in report["checks"].values())
    report["duration_ms"] = int((time.monotonic() - started) * 1000)
    return report


def format_human(report):
    checks = report["checks"]
    launcher = checks.get("launcher")
    svc = checks["services"]
    q_host = checks["quota_allowed_host"]
    kb_fence = checks["kb_mcp_write_fence"]
    lines = [
        f"proj web doctor: {'OK' if report['ok'] else 'FAILED'} ({report['duration_ms']}ms)",
    ]
    if launcher is not None:
        lines.append(f"  [launcher:{launcher['status']}] {launcher['detail']}")
        if launcher.get("remediation"):
            lines.append(f"    remediation: {launcher['remediation']}")
    lines.append(f"  [services:{svc['status']}] {svc['detail']}")
    for item in svc["items"]:
        port_lbl = f":{item['port']}" if item["port"] is not None else ""
        lines.append(
            f"    - {item['name']}{port_lbl}: {item['status']} ({item['service_status']}) — {item['detail']}"
        )
        if item.get("remediation"):
            lines.append(f"      remediation: {item['remediation']}")
    lines.append(f"  [quota-allowed-host:{q_host['status']}] {q_host['detail']}")
    lines.append(f"  [kb-mcp-write-fence:{kb_fence['status']}] {kb_fence['detail']}")
    return "\n".join(lines)


def main():
    json_out = parse_args(sys.argv[1:])
    report = run_doctor(started=_PROCESS_START)
    if json_out:
        sys.stdout.write(json.dumps(report, separators=(",", ":")) + "\n")
    else:
        sys.stdout.write(format_human(report) + "\n")
    sys.exit(0 if report["ok"] else 1)


if __name__ == "__main__":
    main()
