#!/usr/bin/env python3
"""Read-only runtime smoke probe for `proj web` Managed services."""

import errno
import http.client
import json
import os
import re
import signal
import stat
import sys
import time


SERVICE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
ALLOWED_HTTP_ENV_KEYS = frozenset(("QUOTA_HTTP_TOKEN", "QUOTA_ALLOWED_HOSTS"))
FORBIDDEN_KB_WRITE_TOOLS = frozenset((
    "kb_save_draft",
    "kb_promote",
    "kb_delete_draft",
    "kb_ingest_youtube",
))
MAX_HTTP_ENV_BYTES = 16 * 1024
MAX_ANCESTOR_SYMLINK_DEPTH = 8
MAX_RESPONSE_BYTES = 1024 * 1024
TOTAL_HTTP_BUDGET_SEC = 1.5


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


def remaining_timeout(deadline, minimum=0.1, maximum=0.4):
    rem = deadline - time.monotonic()
    if rem <= 0:
        return minimum
    return max(minimum, min(maximum, rem))


def open_regular_ro(path, max_bytes=None):
    """Safely open a regular file owned by current UID with O_NOFOLLOW."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = None
    try:
        fd = os.open(path, flags)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None, st, "non-regular file"
        if st.st_uid != os.getuid():
            return None, st, "not owned by current user"
        if max_bytes is not None and st.st_size > max_bytes:
            return None, st, f"file exceeds {max_bytes} bytes"
        chunks = []
        total = 0
        limit = max_bytes if max_bytes is not None else MAX_RESPONSE_BYTES
        while True:
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                return None, st, f"file exceeds {limit} bytes"
            chunks.append(chunk)
        return b"".join(chunks), st, None
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return None, None, "ENOENT"
        if exc.errno in (errno.ELOOP, errno.EMLINK):
            return None, None, "symlink refused"
        if exc.errno in (errno.ENXIO, errno.EISDIR):
            return None, None, "non-regular file"
        return None, None, exc.strerror or str(exc)
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def is_contained_path(root_dir, target_path, allow_self=False):
    abs_root = os.path.abspath(root_dir)
    abs_target = os.path.abspath(target_path)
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
    """Return ('missing'|'ok'|'error', detail) without creating anything."""
    abs_p = os.path.abspath(path)
    try:
        st = os.lstat(abs_p)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return "missing", None
        return "error", f"unreadable directory ({exc.strerror or exc})"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return "error", "symlinked or non-directory state path"
    if st.st_uid != os.getuid():
        return "error", "state directory not owned by current user"
    return "ok", None


def preflight_pidfd():
    if not (hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")):
        return False, "os.pidfd_open or signal.pidfd_send_signal unavailable"
    self_pid = os.getpid()
    pfd = None
    try:
        pfd = os.pidfd_open(self_pid, 0)
        fd_pid = None
        with open(f"/proc/self/fdinfo/{pfd}", "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if line.startswith("Pid:"):
                    val = line.split(":", 1)[1].strip()
                    if val.isdigit():
                        fd_pid = int(val)
                    break
        if fd_pid != self_pid:
            return False, f"/proc/self/fdinfo/{pfd} Pid mismatch"
        with open("/proc/self/stat", "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read().strip()
        rparen = raw.rfind(")")
        if rparen == -1 or len(raw[rparen + 2 :].split()) <= 19:
            return False, "malformed /proc/self/stat"
        with open("/proc/self/environ", "rb") as fh:
            fh.read(1)
        signal.pidfd_send_signal(pfd, 0)
        return True, None
    except OSError as exc:
        return False, exc.strerror or str(exc)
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
                raise RuntimeError("unexpected fdinfo Pid")
    raise RuntimeError("missing Pid in fdinfo")


def read_proc_stat(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read().strip()
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ESRCH):
            return None
        raise RuntimeError(f"unable to read /proc/{pid}/stat")
    rparen = raw.rfind(")")
    if rparen == -1:
        raise RuntimeError(f"malformed /proc/{pid}/stat")
    fields = raw[rparen + 2 :].split()
    if len(fields) <= 19:
        raise RuntimeError(f"truncated /proc/{pid}/stat")
    state = fields[0]
    if state in ("Z", "X", "x"):
        return None
    ppid = int(fields[1])
    pgid = int(fields[2])
    starttime = fields[19]
    return state, ppid, pgid, starttime


def read_proc_env_dict(pid):
    try:
        with open(f"/proc/{pid}/environ", "rb") as fh:
            data = fh.read()
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ESRCH):
            return None
        raise RuntimeError(f"unable to read /proc/{pid}/environ")
    env = {}
    for entry in data.split(b"\0"):
        if b"=" in entry:
            k, v = entry.split(b"=", 1)
            env[k.decode("utf-8", errors="surrogateescape")] = v.decode(
                "utf-8", errors="surrogateescape"
            )
    return env


def env_matches(pid, name, instance_id, canon_state):
    env = read_proc_env_dict(pid)
    if env is None:
        return False
    return (
        bool(instance_id)
        and env.get("PROJ_WEB_MANAGED") == "1"
        and env.get("PROJ_WEB_NAME") == name
        and env.get("PROJ_WEB_SERVICE") == name
        and env.get("PROJ_WEB_INSTANCE_ID") == instance_id
        and env.get("PROJ_WEB_STATE_DIR") == canon_state
    )


def open_verified_pidfd(pid, name, instance_id, canon_state, meta_pgid=None, meta_start="", require_primary_stat=False):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1 or pid == os.getpid():
        return None
    try:
        pfd = os.pidfd_open(pid, 0)
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return None
        raise RuntimeError(f"pidfd_open({pid}) failed")
    try:
        if fdinfo_pid(pfd) != pid:
            os.close(pfd)
            return None
        st = read_proc_stat(pid)
        if st is None:
            os.close(pfd)
            return None
        _, _, live_pgid, live_start = st
        if require_primary_stat:
            if not meta_start or live_start != meta_start:
                os.close(pfd)
                return None
            if meta_pgid is None or live_pgid != meta_pgid:
                os.close(pfd)
                return None
        if not env_matches(pid, name, instance_id, canon_state) or fdinfo_pid(pfd) != pid:
            os.close(pfd)
            return None
        return pfd
    except Exception:
        os.close(pfd)
        raise


def listening_inodes_for_port(port):
    """Return (my_uid_inodes, other_uid_present) from /proc/net/tcp and tcp6."""
    my_uid = os.getuid()
    port_hex = f"{int(port):04X}"
    my_inodes = set()
    other_uid_present = False
    for proc_net in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(proc_net, "r", encoding="utf-8", errors="ignore") as fh:
                next(fh, None)
                for line in fh:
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


def collect_owned_service_pids(sup_pid, name, instance_id, canon_state):
    my_uid = os.getuid()
    ppid_map = {}
    same_uid_pids = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        return set()
    for entry in entries:
        if not entry.isdigit():
            continue
        p = int(entry)
        if p <= 1 or p == sup_pid:
            continue
        try:
            if os.stat(f"/proc/{p}").st_uid != my_uid:
                continue
            st = read_proc_stat(p)
        except (OSError, RuntimeError):
            continue
        if st is None:
            continue
        ppid_map[p] = st[1]
        same_uid_pids.append(p)

    matched = set()
    for p in same_uid_pids:
        cur = p
        for _ in range(32):
            parent = ppid_map.get(cur)
            if parent == sup_pid:
                matched.add(p)
                break
            if parent is None or parent <= 1 or parent not in ppid_map:
                break
            cur = parent
    for p in same_uid_pids:
        if p not in matched:
            try:
                if env_matches(p, name, instance_id, canon_state):
                    matched.add(p)
            except RuntimeError:
                continue
    return matched


def collect_pid_socket_inodes(pids):
    inodes = set()
    for p in pids:
        try:
            fds = os.listdir(f"/proc/{p}/fd")
        except OSError:
            continue
        for fd_name in fds:
            try:
                target = os.readlink(f"/proc/{p}/fd/{fd_name}")
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]"):
                inodes.add(target[8:-1])
    return inodes


def probe_http_request(port, method, path, headers, body=None, timeout=0.4):
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
    try:
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for key, value in headers:
            conn.putheader(key, value)
        if body is not None:
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders()
        if body is not None:
            conn.send(body)
        resp = conn.getresponse()
        chunks = []
        total = 0
        while True:
            chunk = resp.read(8192)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_RESPONSE_BYTES:
                raise RuntimeError("HTTP response exceeded 1 MiB cap")
            chunks.append(chunk)
        raw_body = b"".join(chunks)
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return resp.status, resp_headers, raw_body
    finally:
        try:
            conn.close()
        except Exception:
            pass


def inspect_managed_service(name, port, canon_state, run_dir, pidfd_ok, pidfd_err, http_deadline):
    item = {
        "name": name,
        "port": port,
        "status": "fail",
        "service_status": "unknown",
        "supervised": False,
        "supervisor_state": None,
        "stopped_intentionally": False,
        "owns_listener": False,
        "port_conflict": False,
        "http_status": None,
        "detail": "",
    }

    if not SERVICE_NAME_RE.match(name):
        item["detail"] = "invalid service name"
        return item
    if not isinstance(port, int) or port < 1 or port > 65535:
        item["detail"] = "invalid port"
        return item

    stopped_path = os.path.join(run_dir, f"{name}.stopped")
    meta_path = os.path.join(run_dir, f"{name}.meta")
    sup_path = os.path.join(run_dir, f"{name}.supervisor.json")

    stopped_bytes, _, stopped_err = open_regular_ro(stopped_path, max_bytes=64 * 1024)
    if stopped_err not in (None, "ENOENT"):
        item["detail"] = f"unsafe .stopped marker ({stopped_err})"
        return item
    stopped_intentionally = stopped_bytes is not None
    item["stopped_intentionally"] = stopped_intentionally

    if not pidfd_ok:
        item["service_status"] = "unverifiable"
        item["detail"] = f"process verification unavailable ({pidfd_err})"
        return item

    meta_bytes, _, meta_err = open_regular_ro(meta_path, max_bytes=64 * 1024)
    if meta_err not in (None, "ENOENT"):
        item["detail"] = f"unsafe .meta file ({meta_err})"
        return item

    meta = None
    if meta_bytes is not None:
        try:
            parsed_meta = json.loads(meta_bytes.decode("utf-8"))
            if isinstance(parsed_meta, dict) and parsed_meta.get("name") == name:
                meta = parsed_meta
        except Exception:
            meta = None

    handles = {}
    recorded_pid = None
    instance_id = ""
    try:
        if meta is not None:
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
            if recorded_pid is not None:
                pfd = open_verified_pidfd(
                    recorded_pid,
                    name,
                    instance_id,
                    canon_state,
                    meta_pgid=meta_pgid,
                    meta_start=meta_start,
                    require_primary_stat=True,
                )
                if pfd is not None:
                    handles[recorded_pid] = pfd
            if instance_id:
                my_uid = os.getuid()
                for entry in os.listdir("/proc"):
                    if not entry.isdigit():
                        continue
                    p = int(entry)
                    if p <= 1 or p == os.getpid() or p in handles:
                        continue
                    try:
                        if os.stat(f"/proc/{p}").st_uid != my_uid:
                            continue
                    except OSError:
                        continue
                    pfd = open_verified_pidfd(
                        p,
                        name,
                        instance_id,
                        canon_state,
                        require_primary_stat=False,
                    )
                    if pfd is not None:
                        handles[p] = pfd
    except Exception as exc:
        item["service_status"] = "unverifiable"
        item["detail"] = f"process verification error ({exc})"
        return item
    finally:
        for pfd in handles.values():
            try:
                os.close(pfd)
            except OSError:
                pass

    if stopped_intentionally:
        if handles:
            item["service_status"] = "running"
            item["detail"] = "managed process still alive while .stopped marker is present"
            return item
        item["status"] = "stopped"
        item["service_status"] = "stopped"
        item["detail"] = "intentionally stopped (.stopped marker)"
        return item

    my_inodes, other_uid_present = listening_inodes_for_port(port)
    any_listener = bool(my_inodes) or other_uid_present

    if not handles:
        if any_listener:
            item["service_status"] = "port-conflict"
            item["port_conflict"] = True
            item["detail"] = f"port {port} held by unmanaged listener"
        else:
            item["service_status"] = "stopped"
            item["detail"] = "service is not running (no .stopped marker)"
        return item

    if recorded_pid is None or recorded_pid not in handles:
        item["service_status"] = "unsupervised"
        item["detail"] = "unsupervised managed process running without verified supervisor"
        return item

    if meta.get("supervised") is not True:
        item["service_status"] = "legacy"
        item["detail"] = "legacy unsupervised service (run proj web ensure to upgrade)"
        return item

    item["supervised"] = True

    sup_bytes, _, sup_err = open_regular_ro(sup_path, max_bytes=64 * 1024)
    if sup_err == "ENOENT":
        item["detail"] = "missing supervisor state file"
        return item
    if sup_err is not None:
        item["detail"] = f"unsafe supervisor state file ({sup_err})"
        return item
    try:
        sup = json.loads(sup_bytes.decode("utf-8"))
    except Exception:
        item["detail"] = "corrupt supervisor state JSON"
        return item

    if (
        not isinstance(sup, dict)
        or sup.get("name") != name
        or str(sup.get("instance_id") or "") != instance_id
        or sup.get("supervisor_pid") != recorded_pid
    ):
        item["detail"] = "supervisor state identity mismatch"
        return item

    sup_state = sup.get("state")
    item["supervisor_state"] = sup_state if isinstance(sup_state, str) else None
    if sup_state == "backoff":
        item["service_status"] = "restarting"
        item["detail"] = "supervisor is in restart backoff"
        return item
    if sup_state == "stopping":
        item["service_status"] = "stopping"
        item["detail"] = "supervisor is stopping"
        return item
    if sup_state != "running":
        item["service_status"] = str(sup_state or "unknown")
        item["detail"] = f"unexpected supervisor state '{sup_state}'"
        return item

    child_pid = sup.get("child_pid")
    if not isinstance(child_pid, int) or isinstance(child_pid, bool) or child_pid <= 1:
        item["detail"] = "missing valid supervised child_pid"
        return item

    item["service_status"] = "running"
    owned_pids = collect_owned_service_pids(recorded_pid, name, instance_id, canon_state)
    owned_socket_inodes = collect_pid_socket_inodes(owned_pids)

    if not any_listener:
        item["owns_listener"] = False
        item["detail"] = f"supervisor running but nothing is listening on port {port}"
        return item

    if other_uid_present or not my_inodes or not my_inodes.issubset(owned_socket_inodes):
        item["owns_listener"] = False
        item["port_conflict"] = True
        item["service_status"] = "port-conflict"
        item["detail"] = f"port-conflict: port {port} owned by unrelated listener"
        return item

    item["owns_listener"] = True

    try:
        http_status, _, _ = probe_http_request(
            port,
            "GET",
            "/health",
            [("Host", f"127.0.0.1:{port}"), ("Connection", "close")],
            timeout=remaining_timeout(http_deadline),
        )
        item["http_status"] = http_status
    except Exception:
        item["detail"] = f"GET http://127.0.0.1:{port}/health failed"
        return item

    if http_status != 200:
        item["detail"] = f"GET http://127.0.0.1:{port}/health returned HTTP {http_status}"
        return item

    item["status"] = "pass"
    item["detail"] = "supervised, listener owned, /health HTTP 200"
    return item


def verify_ancestor_dir_stat(st, my_uid):
    if not stat.S_ISDIR(st.st_mode):
        raise ValueError("non-directory ancestor in QUOTA_STATE")
    if st.st_uid not in (0, my_uid):
        raise ValueError("untrusted ancestor directory owner in QUOTA_STATE")
    if (st.st_mode & 0o022) != 0 and (st.st_mode & 0o1000) == 0:
        raise ValueError("group/world-writable ancestor directory in QUOTA_STATE")


def verify_leaf_dir_stat(st, my_uid):
    if not stat.S_ISDIR(st.st_mode):
        raise ValueError("unsafe QUOTA_STATE directory: not a directory")
    if st.st_uid != my_uid:
        raise ValueError("QUOTA_STATE directory not owned by current user")
    if (st.st_mode & 0o022) != 0:
        raise ValueError("QUOTA_STATE directory has group/world-writable permissions")


def verify_ancestor_chain_ro(ancestor_dir, depth=0):
    if depth > MAX_ANCESTOR_SYMLINK_DEPTH:
        raise ValueError("too many symbolic links in QUOTA_STATE path")
    my_uid = os.getuid()
    root_dir = "/"
    try:
        parent_st = os.lstat(root_dir)
    except OSError as exc:
        raise ValueError(f"unreadable root directory ({exc.errno})")
    if stat.S_ISLNK(parent_st.st_mode):
        raise ValueError("symlinked root directory in QUOTA_STATE path")
    verify_ancestor_dir_stat(parent_st, my_uid)

    rel = os.path.relpath(ancestor_dir, root_dir)
    parts = [] if rel == "." else [p for p in rel.split(os.sep) if p]
    cur = root_dir

    for seg in parts:
        cur = os.path.join(cur, seg)
        try:
            st = os.lstat(cur)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return None
            raise ValueError(f"unreadable QUOTA_STATE ancestor ({exc.errno})")

        if stat.S_ISLNK(st.st_mode):
            if not (st.st_uid == 0 and parent_st.st_uid == 0 and (parent_st.st_mode & 0o022) == 0):
                raise ValueError("refusing untrusted symlink in QUOTA_STATE path")
            link_target = os.readlink(cur)
            resolved_link = os.path.abspath(os.path.join(os.path.dirname(cur), link_target))
            sub = verify_ancestor_chain_ro(resolved_link, depth=depth + 1)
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


def check_quota_allowed_host(quota_item, quota_state_dir, http_deadline):
    if quota_item is None:
        return {"status": "skip", "detail": "quota-mcp not registered"}
    if quota_item["stopped_intentionally"]:
        return {"status": "skip", "detail": "quota-mcp intentionally stopped"}

    resolved_dir = os.path.abspath(quota_state_dir)
    if resolved_dir == "/":
        return {"status": "fail", "detail": "refusing root directory as QUOTA_STATE"}

    try:
        canon_anc = verify_ancestor_chain_ro(os.path.dirname(resolved_dir))
    except ValueError as exc:
        return {"status": "fail", "detail": str(exc)}
    if canon_anc is None:
        return {"status": "skip", "detail": "http.env not present"}

    leaf_path = os.path.join(canon_anc, os.path.basename(resolved_dir))
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    dir_fd = None
    try:
        try:
            dir_fd = os.open(leaf_path, dir_flags)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return {"status": "skip", "detail": "http.env not present"}
            if exc.errno in (errno.ELOOP, errno.EMLINK):
                return {"status": "fail", "detail": "refusing symlinked QUOTA_STATE directory"}
            return {"status": "fail", "detail": "refusing unsafe or unreadable QUOTA_STATE directory"}

        dir_st = os.fstat(dir_fd)
        try:
            verify_leaf_dir_stat(dir_st, os.getuid())
        except ValueError as exc:
            return {"status": "fail", "detail": str(exc)}

        anchor_dir = leaf_path
        if os.path.exists("/proc/self/fd"):
            proc_dir = f"/proc/self/fd/{dir_fd}"
            try:
                pst = os.stat(proc_dir)
                if stat.S_ISDIR(pst.st_mode) and pst.st_dev == dir_st.st_dev and pst.st_ino == dir_st.st_ino:
                    anchor_dir = proc_dir
            except OSError:
                return {"status": "fail", "detail": "QUOTA_STATE /proc/self/fd anchor check failed"}

        anchored_env_path = f"{anchor_dir}/http.env"
        raw_bytes, fst, read_err = open_regular_ro(anchored_env_path, max_bytes=MAX_HTTP_ENV_BYTES)
        if read_err == "ENOENT":
            return {"status": "skip", "detail": "http.env not present"}
        if read_err == "symlink refused":
            return {"status": "fail", "detail": "refusing symlinked http.env"}
        if read_err is not None:
            return {"status": "fail", "detail": f"refusing unsafe http.env ({read_err})"}
        mode = stat.S_IMODE(fst.st_mode)
        if mode not in (0o600, 0o400):
            return {
                "status": "fail",
                "detail": "refusing http.env with unsafe permissions (require 0600 or 0400)",
            }
    finally:
        if dir_fd is not None:
            try:
                os.close(dir_fd)
            except OSError:
                pass

    try:
        values = parse_http_env_text(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        return {"status": "fail", "detail": str(exc)}

    token = values.get("QUOTA_HTTP_TOKEN", "")
    raw_hosts = values.get("QUOTA_ALLOWED_HOSTS", "")
    if not token or not raw_hosts:
        return {
            "status": "skip",
            "detail": "http.env does not configure both QUOTA_ALLOWED_HOSTS and QUOTA_HTTP_TOKEN",
        }

    segments = [seg.strip() for seg in raw_hosts.split(",") if seg.strip()]
    if not segments:
        return {"status": "skip", "detail": "QUOTA_ALLOWED_HOSTS has no host entries"}

    parsed_entries = []
    for seg in segments:
        parsed = parse_host_entry(seg)
        if parsed is None:
            return {"status": "fail", "detail": "invalid QUOTA_ALLOWED_HOSTS entry in http.env"}
        parsed_entries.append(parsed)

    if quota_item["status"] != "pass":
        return {"status": "skip", "detail": "quota-mcp is not running (see services check)"}

    hostname, entry_port, bracketed = parsed_entries[0]
    host_part = f"[{hostname}]" if bracketed or ":" in hostname else hostname
    probe_port = entry_port if entry_port is not None else quota_item["port"]
    host_header = f"{host_part}:{probe_port}"

    try:
        status_code, _, _ = probe_http_request(
            quota_item["port"],
            "GET",
            "/health",
            [("Host", host_header), ("Connection", "close")],
            timeout=remaining_timeout(http_deadline),
        )
    except Exception:
        return {
            "status": "fail",
            "http_status": None,
            "detail": "allowed-host /health probe failed",
        }

    if status_code != 200:
        return {
            "status": "fail",
            "http_status": status_code,
            "detail": f"allowed-host /health probe returned HTTP {status_code} (expected 200)",
        }

    return {
        "status": "pass",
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
        raise ValueError("SSE response contained no JSON-RPC payload")
    return json.loads(text)


def check_kb_mcp_write_fence(kb_item, http_deadline):
    if kb_item is None:
        return {"status": "skip", "detail": "kb-mcp not registered"}
    if kb_item["stopped_intentionally"]:
        return {"status": "skip", "detail": "kb-mcp intentionally stopped"}
    if kb_item["status"] != "pass":
        return {"status": "skip", "detail": "kb-mcp is not running (see services check)"}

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
        status_code, resp_headers, raw_body = probe_http_request(
            port, "POST", "/mcp", base_headers, body=list_req, timeout=remaining_timeout(http_deadline)
        )
    except Exception as exc:
        return {"status": "fail", "detail": f"POST /mcp tools/list failed ({exc})"}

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
            pass

    if needs_init:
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
            init_status, init_headers, _ = probe_http_request(
                port,
                "POST",
                "/mcp",
                base_headers,
                body=init_req,
                timeout=remaining_timeout(http_deadline),
            )
            if init_status != 200:
                return {"status": "fail", "detail": f"POST /mcp initialize returned HTTP {init_status}"}
            retry_headers = list(base_headers)
            session_id = init_headers.get("mcp-session-id")
            if session_id:
                retry_headers.append(("Mcp-Session-Id", session_id))
            status_code, resp_headers, raw_body = probe_http_request(
                port,
                "POST",
                "/mcp",
                retry_headers,
                body=list_req,
                timeout=remaining_timeout(http_deadline),
            )
            parsed = None
        except Exception as exc:
            return {"status": "fail", "detail": f"POST /mcp initialized tools/list failed ({exc})"}

    if status_code != 200:
        return {"status": "fail", "http_status": status_code, "detail": f"POST /mcp returned HTTP {status_code}"}

    try:
        if parsed is None:
            parsed = extract_jsonrpc_from_response(resp_headers, raw_body, expected_id=1)
    except Exception as exc:
        return {"status": "fail", "detail": f"invalid /mcp JSON-RPC response ({exc})"}

    if not isinstance(parsed, dict) or parsed.get("jsonrpc") != "2.0" or "error" in parsed:
        return {"status": "fail", "detail": "POST /mcp returned JSON-RPC error or malformed envelope"}

    result = parsed.get("result")
    tools = result.get("tools") if isinstance(result, dict) else None
    if not isinstance(tools, list) or len(tools) == 0:
        return {"status": "fail", "detail": "POST /mcp tools/list returned empty or non-list tools"}

    tool_names = []
    for entry in tools:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str) or not entry["name"].strip():
            return {"status": "fail", "detail": "POST /mcp tools/list contained invalid tool descriptor"}
        tool_names.append(entry["name"])

    exposed_write = sorted(n for n in tool_names if n in FORBIDDEN_KB_WRITE_TOOLS)
    if exposed_write:
        return {
            "status": "fail",
            "tool_count": len(tool_names),
            "exposed_write_tools": exposed_write,
            "detail": f"unauthenticated /mcp exposed write tools: {', '.join(exposed_write)}",
        }

    return {
        "status": "pass",
        "tool_count": len(tool_names),
        "exposed_write_tools": [],
        "detail": f"unauthenticated /mcp tools/list read-only ({len(tool_names)} tools, 0 write tools)",
    }


def run_doctor():
    started = time.monotonic()
    http_deadline = started + TOTAL_HTTP_BUDGET_SEC

    home_dir = os.environ.get("HOME") or os.path.expanduser("~")
    state_dir = os.environ.get("PROJ_STATE") or os.path.join(home_dir, ".config", "proj")
    registry_path = os.environ.get("PROJ_WEB_REGISTRY") or os.path.join(state_dir, "web.tsv")
    run_dir = os.environ.get("PROJ_WEB_RUN") or os.path.join(state_dir, "web-run")
    quota_state_dir = os.environ.get("QUOTA_STATE") or os.path.join(home_dir, ".config", "quota")

    report = {
        "ok": True,
        "duration_ms": 0,
        "checks": {
            "services": {
                "status": "skip",
                "total": 0,
                "active": 0,
                "stopped": 0,
                "failed": 0,
                "items": [],
                "detail": "no registered Managed services",
            },
            "quota_allowed_host": {"status": "skip", "detail": "quota-mcp not registered"},
            "kb_mcp_write_fence": {"status": "skip", "detail": "kb-mcp not registered"},
        },
    }

    state_status, state_err = verify_dir_not_symlink(state_dir)
    if state_status == "error":
        report["ok"] = False
        report["checks"]["services"] = {
            "status": "fail",
            "total": 0,
            "active": 0,
            "stopped": 0,
            "failed": 1,
            "items": [],
            "detail": f"unsafe PROJ_STATE ({state_err})",
        }
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report
    if state_status == "missing":
        report["checks"]["services"]["detail"] = "PROJ_STATE not present"
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    if not is_contained_path(state_dir, registry_path, allow_self=False):
        report["ok"] = False
        report["checks"]["services"]["status"] = "fail"
        report["checks"]["services"]["failed"] = 1
        report["checks"]["services"]["detail"] = "PROJ_WEB_REGISTRY escapes PROJ_STATE"
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    if not is_contained_path(state_dir, run_dir, allow_self=False):
        report["ok"] = False
        report["checks"]["services"]["status"] = "fail"
        report["checks"]["services"]["failed"] = 1
        report["checks"]["services"]["detail"] = "PROJ_WEB_RUN escapes PROJ_STATE"
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    run_status, run_err = verify_dir_not_symlink(run_dir)
    if run_status == "error":
        report["ok"] = False
        report["checks"]["services"]["status"] = "fail"
        report["checks"]["services"]["failed"] = 1
        report["checks"]["services"]["detail"] = f"unsafe PROJ_WEB_RUN ({run_err})"
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    reg_bytes, _, reg_err = open_regular_ro(registry_path, max_bytes=1024 * 1024)
    if reg_err == "ENOENT":
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report
    if reg_err is not None:
        report["ok"] = False
        report["checks"]["services"]["status"] = "fail"
        report["checks"]["services"]["failed"] = 1
        report["checks"]["services"]["detail"] = f"unsafe web.tsv ({reg_err})"
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    try:
        reg_text = reg_bytes.decode("utf-8")
    except UnicodeDecodeError:
        report["ok"] = False
        report["checks"]["services"]["status"] = "fail"
        report["checks"]["services"]["failed"] = 1
        report["checks"]["services"]["detail"] = "invalid UTF-8 in web.tsv"
        report["duration_ms"] = int((time.monotonic() - started) * 1000)
        return report

    entries = []
    parse_errors = []
    for line in reg_text.splitlines():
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
                    "supervised": False,
                    "supervisor_state": None,
                    "stopped_intentionally": False,
                    "owns_listener": False,
                    "port_conflict": False,
                    "http_status": None,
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
                    "supervised": False,
                    "supervisor_state": None,
                    "stopped_intentionally": False,
                    "owns_listener": False,
                    "port_conflict": False,
                    "http_status": None,
                    "detail": f"invalid port '{port_raw}'",
                }
            )
            continue
        entries.append((svc_name, int(port_raw)))

    canon_state = os.path.realpath(os.path.abspath(state_dir))
    pidfd_ok, pidfd_err = preflight_pidfd()

    items = list(parse_errors)
    by_name = {}
    for svc_name, port in entries:
        item = inspect_managed_service(
            svc_name, port, canon_state, run_dir, pidfd_ok, pidfd_err, http_deadline
        )
        items.append(item)
        by_name[svc_name] = item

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
        "total": total,
        "active": active_count,
        "stopped": stopped_count,
        "failed": failed_count,
        "items": items,
        "detail": svc_detail,
    }

    report["checks"]["quota_allowed_host"] = check_quota_allowed_host(
        by_name.get("quota-mcp"), quota_state_dir, http_deadline
    )
    report["checks"]["kb_mcp_write_fence"] = check_kb_mcp_write_fence(
        by_name.get("kb-mcp"), http_deadline
    )

    report["ok"] = all(c["status"] != "fail" for c in report["checks"].values())
    report["duration_ms"] = int((time.monotonic() - started) * 1000)
    return report


def format_human(report):
    checks = report["checks"]
    svc = checks["services"]
    q_host = checks["quota_allowed_host"]
    kb_fence = checks["kb_mcp_write_fence"]
    lines = [
        f"proj web doctor: {'OK' if report['ok'] else 'FAILED'} ({report['duration_ms']}ms)",
        f"  [services:{svc['status']}] {svc['detail']}",
    ]
    for item in svc["items"]:
        port_lbl = f":{item['port']}" if item["port"] is not None else ""
        lines.append(
            f"    - {item['name']}{port_lbl}: {item['status']} ({item['service_status']}) — {item['detail']}"
        )
    lines.append(f"  [quota-allowed-host:{q_host['status']}] {q_host['detail']}")
    lines.append(f"  [kb-mcp-write-fence:{kb_fence['status']}] {kb_fence['detail']}")
    return "\n".join(lines)


def main():
    json_out = parse_args(sys.argv[1:])
    report = run_doctor()
    if json_out:
        sys.stdout.write(json.dumps(report, separators=(",", ":")) + "\n")
    else:
        sys.stdout.write(format_human(report) + "\n")
    sys.exit(0 if report["ok"] else 1)


if __name__ == "__main__":
    main()
