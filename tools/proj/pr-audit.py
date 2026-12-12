#!/usr/bin/env python3
"""Deterministic blast-radius risk classifier and pre-audit self-flight check."""

import errno
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile


HIGH_RISK_BASENAMES = frozenset((
    "http.mjs",
    "http-env.mjs",
    "youtube.mjs",
))

SAFE_GITHUB_OWNERS = frozenset((
    "example",
    "example-org",
    "example-user",
    "your-org",
    "your-user",
    "my-org",
    "owner",
    "org",
    "user",
    "acme",
    "test-org",
    "placeholder",
))

SAFE_TAILNET_HOSTS = frozenset((
    "example-node.tailnet.ts.net",
    "my-node.tailnet.ts.net",
    "node.tailnet.ts.net",
    "host.tailnet.ts.net",
    "dev.tailnet.ts.net",
    "box.tailnet.ts.net",
    "demo.tailnet.ts.net",
    "machine.tailnet.ts.net",
    "example.tailnet.ts.net",
    "orca-devcontainer.your_tailnet.ts.net",
))

SAFE_CRED_HOSTS = frozenset((
    "example.com",
    "example.test",
    "localhost",
    "127.0.0.1",
))

PLACEHOLDER_TOKENS = frozenset((
    "<token>",
    "<secret>",
    "<key>",
    "<api-key>",
    "<api_key>",
    "<value>",
    "redacted",
    "[redacted]",
    "your_token_here",
    "your-token-here",
    "placeholder",
    "kb_mcp_token",
    "quota_http_token",
))

SAFE_OS_USERS = frozenset((
    "user",
    "username",
    "yourname",
    "your-name",
    "your_name",
    "example",
    "placeholder",
    "name",
    "me",
    "runner",
    "default",
    "public",
))

MAX_PR_BODY_BYTES = 256 * 1024
MAX_OXLINT_FILE_BYTES = 4 * 1024 * 1024
MAX_OXLINT_CONFIG_BYTES = 65536
OXLINT_TOP_LEVEL_KEYS = frozenset((
    "$schema",
    "plugins",
    "categories",
    "rules",
    "settings",
    "env",
    "globals",
    "ignorePatterns",
    "overrides",
))
OXLINT_OVERRIDE_KEYS = frozenset((
    "files",
    "plugins",
    "categories",
    "rules",
    "env",
    "globals",
))
OXLINT_BUILTIN_PLUGINS = frozenset((
    "eslint",
    "typescript",
    "unicorn",
    "oxc",
    "react",
    "react-perf",
    "nextjs",
    "import",
    "jsdoc",
    "jsx-a11y",
    "node",
    "promise",
    "jest",
    "vitest",
    "vue",
))
OXLINT_FORBIDDEN_NESTED_KEYS = frozenset(("jsPlugins", "js_plugins", "extends"))
OXLINT_SEVERITY_STRS = frozenset(("off", "warn", "error", "allow", "deny"))
OXLINT_GLOBAL_STRS = frozenset(("readonly", "writable", "off", "readable", "writeable"))
FORBIDDEN_LINTER_CONFIG_BASENAMES = frozenset((
    "oxlint.config.mjs",
    "oxlint.config.js",
    "oxlint.config.cjs",
    "oxlint.config.ts",
    "eslint.config.mjs",
    "eslint.config.js",
    "eslint.config.cjs",
    "eslint.config.ts",
    ".eslintrc.mjs",
    ".eslintrc.js",
    ".eslintrc.cjs",
))

RE_PRIVATE_KNOWLEDGE = re.compile(
    r"(?:https?://github\.com/|git@github\.com:)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]*knowledge[A-Za-z0-9_.-]*)(?:\.git)?",
    re.IGNORECASE,
)
RE_URL_CREDENTIALS = re.compile(
    r"https?://([A-Za-z0-9._~<>-]+):([^@\s/\"'`<>]+)@([A-Za-z0-9.-]+)"
)
RE_TAILNET_HOST = re.compile(
    r"(?<![A-Za-z0-9_.-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)\.ts\.net(?![A-Za-z0-9_.-])",
    re.IGNORECASE,
)
RE_ORCA_PAIR = re.compile(r"orca://pair\?([^\s\"'`<>)]+)", re.IGNORECASE)
RE_PRIVATE_KEY = re.compile(
    r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----"
)
RE_TOKEN_PATTERNS = (
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b"),
    re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"\bsk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
)
RE_BEARER_HEADER = re.compile(
    r"Authorization\s*:\s*Bearer\s+([A-Za-z0-9._~+/=-]{16,})",
    re.IGNORECASE,
)
RE_SECRET_ASSIGNMENT = re.compile(
    r"\b(?:QUOTA_HTTP_TOKEN|KB_MCP_TOKEN|GEMINI_API_KEY|GOOGLE_API_KEY|YOUTUBE_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|CLAUDE_OAUTH_ACCESS_TOKEN|KIMI_CODE_API_KEY)\s*=\s*[\"']?([A-Za-z0-9._~+/=-]{16,})[\"']?"
)
RE_MAC_USER_PATH = re.compile(r"(?<![A-Za-z0-9_.-])/Users/([A-Za-z0-9._-]+)/")
RE_WIN_USER_PATH = re.compile(r"(?<![A-Za-z0-9_.-])[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)\\", re.IGNORECASE)
RE_ROLLBACK_HEADING = re.compile(
    r"^##\s+Blast Radius\s*&\s*Rollback Plan\s*$", re.IGNORECASE
)


def usage(exit_code=0):
    sys.stdout.write(
        "usage: proj pr-audit [--repo <dir>] [--base <ref>] [--head <ref>] "
        "[--pr-body <file>] [--require-pr-body] [--json]\n"
        "\n"
        "Checks: rollback_plan (HIGH requires '## Blast Radius & Rollback Plan'),\n"
        "public_safety, skill_parity, and oxlint (skipped_missing_binary if absent).\n"
        "For MEDIUM/HIGH PRs, include a concise <= 25-line '## Structural Sketch'.\n"
    )
    sys.exit(exit_code)


def parse_args(argv):
    opts = {
        "repo": ".",
        "base": None,
        "head": "HEAD",
        "pr_body": None,
        "require_pr_body": False,
        "json": False,
    }
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg in ("-h", "--help"):
            usage(0)
        elif arg == "--json":
            opts["json"] = True
            i += 1
        elif arg == "--require-pr-body":
            opts["require_pr_body"] = True
            i += 1
        elif arg in ("--repo", "--base", "--head", "--pr-body"):
            if i + 1 >= len(argv) or not argv[i + 1]:
                sys.stderr.write(f"{arg} requires a value\n")
                sys.exit(2)
            key = arg[2:].replace("-", "_")
            opts[key] = argv[i + 1]
            i += 2
        elif arg.startswith("--repo=") or arg.startswith("--base=") or arg.startswith("--head=") or arg.startswith("--pr-body="):
            k, v = arg.split("=", 1)
            if not v:
                sys.stderr.write(f"{k} requires a value\n")
                sys.exit(2)
            opts[k[2:].replace("-", "_")] = v
            i += 1
        else:
            sys.stderr.write(f"unknown flag for pr-audit: {arg}\n")
            sys.exit(2)
    return opts


def run_git(repo_dir, args):
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    proc = subprocess.run(
        ["git", "-C", repo_dir, *args],
        env=env,
        capture_output=True,
        text=True,
    )
    return proc.returncode, proc.stdout, proc.stderr


def run_git_bytes(repo_dir, args):
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    proc = subprocess.run(
        ["git", "-C", repo_dir, *args],
        env=env,
        capture_output=True,
        text=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


def unquote_git_path(raw_path):
    """Unquote Git C-style quoted pathnames (including octal UTF-8 escapes and trailing header tab)."""
    s = raw_path.rstrip("\r").rstrip("\t")
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        inner = s[1:-1]
        out = bytearray()
        i = 0
        escape_map = {
            "a": 0x07,
            "b": 0x08,
            "f": 0x0C,
            "n": 0x0A,
            "r": 0x0D,
            "t": 0x09,
            "v": 0x0B,
            "\\": ord("\\"),
            '"': ord('"'),
        }
        while i < len(inner):
            ch = inner[i]
            if ch != "\\":
                out.extend(ch.encode("utf-8"))
                i += 1
                continue
            i += 1
            if i >= len(inner):
                out.append(ord("\\"))
                break
            nxt = inner[i]
            if nxt in escape_map:
                out.append(escape_map[nxt])
                i += 1
            elif "0" <= nxt <= "7":
                oct_digits = nxt
                j = 1
                while j < 3 and i + j < len(inner) and "0" <= inner[i + j] <= "7":
                    oct_digits += inner[i + j]
                    j += 1
                out.append(int(oct_digits, 8) & 0xFF)
                i += j
            else:
                out.extend(nxt.encode("utf-8"))
                i += 1
        return out.decode("utf-8", errors="replace")
    return s


def read_git_blob_at_commit(repo_root, commit_oid, rel_path, max_bytes=512 * 1024):
    """Read a regular blob file strictly from commit_oid (never from working tree)."""
    rc_ls, ls_out, ls_err = run_git_bytes(
        repo_root, ["ls-tree", "-z", commit_oid, "--", rel_path]
    )
    if rc_ls != 0:
        raise ValueError(
            f"git ls-tree failed for {rel_path}: {ls_err.decode('utf-8', errors='replace').strip()}"
        )
    if not ls_out:
        return None
    entry = ls_out.split(b"\0", 1)[0]
    if b"\t" not in entry:
        raise ValueError(f"unexpected ls-tree output for {rel_path}")
    meta_bytes, _ = entry.split(b"\t", 1)
    meta_parts = meta_bytes.decode("utf-8", errors="replace").split()
    if len(meta_parts) < 3:
        raise ValueError(f"malformed ls-tree metadata for {rel_path}")
    mode, obj_type, obj_oid = meta_parts[0], meta_parts[1], meta_parts[2]
    if obj_type != "blob" or mode == "120000":
        raise ValueError(f"refusing non-blob git entry at {commit_oid[:12]}:{rel_path}")

    rc_cat, blob_bytes, cat_err = run_git_bytes(repo_root, ["cat-file", "blob", obj_oid])
    if rc_cat != 0:
        raise ValueError(
            f"git cat-file failed for {rel_path}: {cat_err.decode('utf-8', errors='replace').strip()}"
        )
    if len(blob_bytes) > max_bytes:
        raise ValueError(f"git blob exceeds {max_bytes} bytes: {rel_path}")
    try:
        return blob_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"invalid UTF-8 in git blob {rel_path}") from exc


def read_regular_text(path, max_bytes=MAX_PR_BODY_BYTES):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = None
    try:
        fd = os.open(path, flags)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"refusing non-regular file: {path}")
        if st.st_size > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8")
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.EMLINK):
            raise ValueError(f"refusing symlinked file: {path}")
        raise ValueError(f"unable to read {path}: {exc.strerror or exc}")
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def is_docs_or_tests_only(path):
    base = os.path.basename(path)
    parts = path.split("/")
    if path.endswith(".md"):
        return True
    if path.startswith("docs/") and not path.endswith((".sh", ".py", ".mjs", ".js", ".ts")):
        return True
    if path.startswith("site/") and path.endswith((".md", ".mdx", ".css", ".svg", ".png")):
        return True
    if base in ("test.sh", "test.mjs", "test.js", "test.py"):
        return True
    if re.search(r"(?:\.test\.(?:mjs|js|ts)|_test\.py)$", base):
        return True
    if base.startswith("test_") and base.endswith(".py"):
        return True
    if any(seg in ("tests", "__tests__") for seg in parts[:-1]):
        return True
    return False


def classify_risk(file_stats, changed_lines, any_binary):
    reasons = []
    paths = []
    for item in file_stats:
        paths.append(item["path"])
        if item.get("old_path"):
            paths.append(item["old_path"])

    for p in paths:
        base = os.path.basename(p)
        if p.startswith(".devcontainer/"):
            reasons.append(f"touches .devcontainer/ ({p})")
        if p.startswith(".github/workflows/"):
            reasons.append(f"touches .github/workflows/ ({p})")
        if p in ("tools/proj/web-supervisor.py", "tools/proj/web-launcher.py") or re.match(
            r"^tools/proj/.*(?:supervisor|launcher).*\.py$", p
        ):
            reasons.append(f"touches supervisor/launcher ({p})")
        if base in HIGH_RISK_BASENAMES:
            reasons.append(f"touches HTTP/auth/media module ({p})")
        if p.startswith("tools/quota/lib/adapters/"):
            reasons.append(f"touches quota adapter ({p})")
        if p == "tools/quota/bin/claude-statusline-hook.sh":
            reasons.append(f"touches statusline hook ({p})")
        if base == "Dockerfile" or base.startswith("Dockerfile."):
            reasons.append(f"touches Dockerfile ({p})")

    if changed_lines > 400:
        reasons.append(f"changed_lines ({changed_lines}) > 400")

    if reasons:
        return "HIGH", reasons

    if changed_lines <= 150 and not any_binary and all(is_docs_or_tests_only(p) for p in paths):
        return "LOW", ["docs/tests-only diff <= 150 changed lines with zero high-risk triggers"]

    reason_parts = []
    if changed_lines > 150:
        reason_parts.append(f"changed_lines={changed_lines} (<= 400)")
    if any_binary:
        reason_parts.append("contains binary asset")
    non_doc_test = [p for p in paths if not is_docs_or_tests_only(p)]
    if non_doc_test:
        reason_parts.append(f"scoped code changes ({len(non_doc_test)} non-doc/test file(s))")
    if not reason_parts:
        reason_parts.append("scoped change <= 400 lines without high-risk triggers")
    return "MEDIUM", reason_parts


def evaluate_rollback_plan(risk_tier, pr_body_text, require_pr_body):
    required = risk_tier == "HIGH"
    if pr_body_text is None:
        if required and require_pr_body:
            return {
                "status": "fail",
                "required": True,
                "present": False,
                "detail": "HIGH risk PR requires --pr-body with non-empty '## Blast Radius & Rollback Plan'",
            }
        return {
            "status": "skip",
            "required": required,
            "present": False,
            "detail": (
                "PR body not supplied (pass --pr-body <file> before opening HIGH risk PR)"
                if required
                else "PR body not supplied (optional for LOW/MEDIUM risk)"
            ),
        }

    lines = pr_body_text.splitlines()
    found_idx = None
    for idx, line in enumerate(lines):
        if RE_ROLLBACK_HEADING.match(line.strip()):
            found_idx = idx
            break

    if found_idx is None:
        return {
            "status": "fail" if required else "skip",
            "required": required,
            "present": False,
            "detail": (
                "missing '## Blast Radius & Rollback Plan' section (required for HIGH risk)"
                if required
                else "optional '## Blast Radius & Rollback Plan' section omitted"
            ),
        }

    content_lines = []
    for line in lines[found_idx + 1 :]:
        stripped = line.strip()
        if re.match(r"^##\s+", stripped):
            break
        if not stripped or re.match(r"^<!--.*-->$", stripped) or re.match(r"^-{3,}$", stripped):
            continue
        if re.match(r"^#{1,6}\s*$", stripped):
            continue
        content_lines.append(stripped)

    if not content_lines:
        return {
            "status": "fail" if required else "skip",
            "required": required,
            "present": False,
            "detail": (
                "'## Blast Radius & Rollback Plan' section is empty (required for HIGH risk)"
                if required
                else "'## Blast Radius & Rollback Plan' section is empty"
            ),
        }

    return {
        "status": "pass",
        "required": required,
        "present": True,
        "detail": "'## Blast Radius & Rollback Plan' section present and non-empty",
    }


def is_placeholder_secret(val):
    low = val.strip().lower()
    if not low or low in PLACEHOLDER_TOKENS:
        return True
    if low.startswith("<") and low.endswith(">"):
        return True
    if "..." in low or "placeholder" in low or "redacted" in low:
        return True
    if low.startswith(("example_", "example-", "your_", "your-", "dummy_", "sample_")):
        return True
    return False


def scan_line_for_leaks(line_text, file_label, line_num):
    findings = []

    for m in RE_PRIVATE_KNOWLEDGE.finditer(line_text):
        owner = m.group(1).lower()
        if owner not in SAFE_GITHUB_OWNERS:
            findings.append({
                "rule": "private_knowledge_repo",
                "file": file_label,
                "line": line_num,
                "detail": "non-placeholder GitHub knowledge repository URL",
            })

    for m in RE_URL_CREDENTIALS.finditer(line_text):
        user_val, pass_val, host_val = m.group(1), m.group(2), m.group(3).lower()
        if host_val in SAFE_CRED_HOSTS and is_placeholder_secret(pass_val):
            continue
        if is_placeholder_secret(user_val) and is_placeholder_secret(pass_val):
            continue
        if pass_val in ("pass", "password") and host_val in SAFE_CRED_HOSTS:
            continue
        findings.append({
            "rule": "url_embedded_credentials",
            "file": file_label,
            "line": line_num,
            "detail": "URL containing embedded user:password credentials",
        })

    for m in RE_TAILNET_HOST.finditer(line_text):
        full_host = m.group(0).lower()
        if full_host in SAFE_TAILNET_HOSTS or full_host.endswith(".example.ts.net"):
            continue
        findings.append({
            "rule": "tailscale_hostname",
            "file": file_label,
            "line": line_num,
            "detail": "non-placeholder Tailscale (*.ts.net) hostname",
        })

    for m in RE_ORCA_PAIR.finditer(line_text):
        query = m.group(1)
        q_low = query.lower()
        if (
            query == "..."
            or "<" in query
            or ">" in query
            or "..." in query
            or "placeholder" in q_low
            or "example" in q_low
            or "redacted" in q_low
        ):
            continue
        findings.append({
            "rule": "orca_pairing_link",
            "file": file_label,
            "line": line_num,
            "detail": "concrete orca://pair pairing link",
        })

    if RE_PRIVATE_KEY.search(line_text):
        findings.append({
            "rule": "private_key_material",
            "file": file_label,
            "line": line_num,
            "detail": "private key PEM header detected",
        })

    token_matched = False
    for pat in RE_TOKEN_PATTERNS:
        if pat.search(line_text):
            findings.append({
                "rule": "api_or_auth_token",
                "file": file_label,
                "line": line_num,
                "detail": "hardcoded API/provider token pattern detected",
            })
            token_matched = True
            break

    if not token_matched:
        for m in RE_BEARER_HEADER.finditer(line_text):
            if not is_placeholder_secret(m.group(1)):
                findings.append({
                    "rule": "api_or_auth_token",
                    "file": file_label,
                    "line": line_num,
                    "detail": "concrete Authorization Bearer token detected",
                })
                token_matched = True
                break

    if not token_matched:
        for m in RE_SECRET_ASSIGNMENT.finditer(line_text):
            if not is_placeholder_secret(m.group(1)):
                findings.append({
                    "rule": "api_or_auth_token",
                    "file": file_label,
                    "line": line_num,
                    "detail": "concrete secret environment assignment detected",
                })
                break

    for pat in (RE_MAC_USER_PATH, RE_WIN_USER_PATH):
        for m in pat.finditer(line_text):
            uname = m.group(1)
            if uname.lower() in SAFE_OS_USERS or is_placeholder_secret(uname):
                continue
            findings.append({
                "rule": "personal_absolute_path",
                "file": file_label,
                "line": line_num,
                "detail": "non-placeholder personal home directory path",
            })
            break

    return findings


def scan_added_diff_and_body(diff_text, pr_body_text):
    findings = []
    cur_file = None
    in_hunk = False
    old_remaining = 0
    new_remaining = 0
    cur_new_line = 0
    is_binary = False

    for raw_line in diff_text.splitlines():
        if in_hunk:
            if raw_line == "\\ No newline at end of file":
                continue
            if raw_line.startswith("+"):
                added_text = raw_line[1:]
                if cur_file is not None and not is_binary:
                    findings.extend(scan_line_for_leaks(added_text, cur_file, cur_new_line))
                cur_new_line += 1
                new_remaining -= 1
            elif raw_line.startswith("-"):
                old_remaining -= 1
            elif raw_line.startswith(" "):
                cur_new_line += 1
                old_remaining -= 1
                new_remaining -= 1
            if old_remaining <= 0 and new_remaining <= 0:
                in_hunk = False
            continue

        if raw_line.startswith("diff --git "):
            cur_file = None
            is_binary = False
            old_remaining = 0
            new_remaining = 0
            continue
        if raw_line.startswith("Binary files ") or raw_line == "GIT binary patch":
            is_binary = True
            continue
        if raw_line.startswith("+++ "):
            target = raw_line[4:]
            if target == "/dev/null":
                cur_file = None
            else:
                unquoted = unquote_git_path(target)
                cur_file = unquoted[2:] if unquoted.startswith("b/") else unquoted
            continue
        if raw_line.startswith("@@ ") and cur_file is not None and not is_binary:
            m = re.match(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", raw_line)
            if m:
                old_remaining = int(m.group(2)) if m.group(2) is not None else 1
                cur_new_line = int(m.group(3))
                new_remaining = int(m.group(4)) if m.group(4) is not None else 1
                in_hunk = old_remaining > 0 or new_remaining > 0
            continue

    if pr_body_text is not None:
        for idx, body_line in enumerate(pr_body_text.splitlines(), start=1):
            findings.extend(scan_line_for_leaks(body_line, "<pr-body>", idx))

    return findings


def expand_usage_command_line(cli_name, line_text):
    """Parse a command usage line into [(subcommand_key, set_of_long_flags), ...]."""
    stripped = line_text.split("#", 1)[0].strip()
    if not stripped.startswith(f"{cli_name} "):
        return []
    rest = stripped[len(cli_name) + 1 :].strip()
    if not rest or rest.startswith("(") or rest.startswith("<"):
        return []

    tokens = rest.split()
    if not tokens:
        return []

    first = tokens[0]
    if not re.match(r"^[a-z][a-z0-9-]*$", first):
        return []

    flags = set()
    for m in re.finditer(r"(?<![A-Za-z0-9-])--([A-Za-z][A-Za-z0-9-]+)", stripped):
        fl = "--" + m.group(1)
        if fl != "--help":
            flags.add(fl)

    # First token may have a|b or <a|b> alternatives, or optional [apply|export].
    if cli_name == "proj" and first == "bot-sync":
        return [("bot-sync", flags)]
    if cli_name == "proj" and first in ("manifest", "bot-team", "project", "skill", "server", "web", "quota", "self"):
        if len(tokens) >= 2 and not tokens[1].startswith("[") and not tokens[1].startswith("<") and not tokens[1].startswith("-"):
            verbs = tokens[1].split("|")
            return [(f"{first} {v}", set(flags)) for v in verbs if v]
        return [(first, flags)]
    if cli_name == "proj":
        return [(first, flags)]

    if cli_name == "quota":
        if first in ("latch", "record", "config") and len(tokens) >= 2:
            raw_v = tokens[1].strip("<>")
            verbs = raw_v.split("|")
            return [(f"{first} {v}", set(flags)) for v in verbs if v]
        return [(first, flags)]

    return [(first, flags)]


def extract_fenced_bash_lines(md_text):
    lines = []
    in_fence = False
    fence_lang = ""
    buf = ""
    for raw in md_text.splitlines():
        st = raw.strip()
        if st.startswith("```"):
            if not in_fence:
                in_fence = True
                fence_lang = st[3:].strip().lower()
                buf = ""
            else:
                if buf:
                    lines.append(buf)
                    buf = ""
                in_fence = False
                fence_lang = ""
            continue
        if in_fence and fence_lang in ("", "bash", "sh", "shell"):
            if st.endswith("\\"):
                buf += (" " if buf else "") + st[:-1].strip()
            else:
                full = (buf + " " + st).strip() if buf else st
                buf = ""
                if full:
                    lines.append(full)
    if buf:
        lines.append(buf)
    return lines


def merge_cmd_map(target, cmd_list):
    for cmd, fls in cmd_list:
        target.setdefault(cmd, set()).update(fls)


def extract_case_arms(body_text, arm_pattern):
    """Extract case arm blocks safely across nested `case ... esac` constructs."""
    arms = {}
    lines = body_text.splitlines()
    i = 0
    while i < len(lines):
        m = arm_pattern.match(lines[i])
        if not m:
            i += 1
            continue
        arm_name = m.group(1)
        rest = lines[i][m.end() :]
        collected = [rest] if rest.strip() else []
        case_depth = 0
        if rest.strip().endswith(";;") and case_depth == 0:
            arms[arm_name] = "\n".join(collected)
            i += 1
            continue
        i += 1
        while i < len(lines):
            ln = lines[i]
            collected.append(ln)
            stripped = ln.split("#", 1)[0].strip()
            if re.match(r"^(?:.*;\s*)?case\s+\S+\s+in\b", stripped):
                case_depth += 1
            if re.match(r"^(?:.*;\s*)?esac\b", stripped) and case_depth > 0:
                case_depth -= 1
            if case_depth == 0 and stripped.endswith(";;"):
                break
            i += 1
        arms[arm_name] = "\n".join(collected)
        i += 1
    return arms


def extract_proj_implemented(proj_text):
    """Extract implemented subcommands and long flags from tools/proj/proj."""
    cmds = {}

    def extract_flags_from_block(block_text):
        fls = set()
        # Match CLI flag comparisons (`= "--flag"`) and case patterns (`--flag)` / `--flag|--other)` / `--flag=*)`).
        for m in re.finditer(r'=\s*"(--[A-Za-z][A-Za-z0-9-]+)"', block_text):
            if m.group(1) not in ("--help", "--yes"):
                fls.add(m.group(1))
        for m in re.finditer(r"(?:^|[\s|(])(--[A-Za-z][A-Za-z0-9-]+)(?:=\*)?(?=[|)])", block_text, re.MULTILINE):
            if m.group(1) not in ("--help", "--yes"):
                fls.add(m.group(1))
        if "require_yes" in block_text:
            fls.add("--yes")
        return fls

    # Helper functions: cli_manifest, cli_bot_sync, cli_web_doctor, cli_pr_audit
    m_manifest = re.search(r"\ncli_manifest\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_manifest:
        for sub, arm_body in extract_case_arms(
            m_manifest.group(1), re.compile(r"^\t\t(export|apply)\)")
        ).items():
            cmds[f"manifest {sub}"] = extract_flags_from_block(arm_body)

    m_botsync = re.search(r"\ncli_bot_sync\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_botsync:
        cmds["bot-sync"] = extract_flags_from_block(m_botsync.group(1))

    m_botteam = re.search(r"\ncli_bot_team\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_botteam:
        for sub, arm_body in extract_case_arms(
            m_botteam.group(1), re.compile(r"^\t\t(list|render)\)")
        ).items():
            cmds[f"bot-team {sub}"] = extract_flags_from_block(arm_body)

    m_doctor = re.search(r"\ncli_web_doctor\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_doctor:
        cmds["web doctor"] = extract_flags_from_block(m_doctor.group(1))

    m_launcher = re.search(r"\ncli_web_launcher\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_launcher:
        cmds["web launcher"] = extract_flags_from_block(m_launcher.group(1))

    m_audit = re.search(r"\ncli_pr_audit\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_audit:
        cmds["pr-audit"] = extract_flags_from_block(m_audit.group(1))

    # Two-word dispatch inside cli_main
    m_main = re.search(r"\ncli_main\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_main:
        for subcmd, arm_body in extract_case_arms(
            m_main.group(1), re.compile(r'^\t\t"([a-z0-9-]+ [a-z0-9-]+)"\)')
        ).items():
            cmds[subcmd] = extract_flags_from_block(arm_body)

    return cmds


def extract_proj_usage(proj_text):
    m = re.search(r"cli_usage\(\)\s*\{\s*cat <<'EOF'\n(.*?)\nEOF", proj_text, re.DOTALL)
    if not m:
        return None
    cmds = {}
    for line in m.group(1).splitlines():
        merge_cmd_map(cmds, expand_usage_command_line("proj", line))
    return cmds


def extract_quota_usage(quota_text):
    m = re.search(r"export const USAGE = `([\s\S]*?)`;", quota_text)
    if not m:
        return None
    cmds = {}
    for line in m.group(1).splitlines():
        merge_cmd_map(cmds, expand_usage_command_line("quota", line))
    return cmds


def compare_cli_maps(label, expected_map, doc_map, skip_cmds=()):
    issues = []
    skip_set = set(skip_cmds)
    all_cmds = sorted((set(expected_map.keys()) | set(doc_map.keys())) - skip_set)
    for cmd in all_cmds:
        if cmd not in doc_map:
            issues.append(f"{label}: undocumented subcommand '{cmd}'")
            continue
        if cmd not in expected_map:
            issues.append(f"{label}: stale subcommand '{cmd}' in SKILL.md")
            continue
        missing_flags = sorted(expected_map[cmd] - doc_map[cmd])
        extra_flags = sorted(doc_map[cmd] - expected_map[cmd])
        if missing_flags:
            issues.append(
                f"{label}: '{cmd}' missing flag(s) in SKILL.md: {', '.join(missing_flags)}"
            )
        if extra_flags:
            issues.append(
                f"{label}: '{cmd}' stale flag(s) in SKILL.md: {', '.join(extra_flags)}"
            )
    return issues


def check_skill_parity(repo_root, head_oid):
    issues = []
    checked_pairs = []

    proj_text = read_git_blob_at_commit(repo_root, head_oid, "tools/proj/proj")
    skill_text = read_git_blob_at_commit(repo_root, head_oid, "tools/proj/proj-cli/SKILL.md")
    if proj_text is not None and skill_text is not None:
        checked_pairs.append("proj")
        usage_map = extract_proj_usage(proj_text)
        impl_map = extract_proj_implemented(proj_text)
        doc_map = {}
        for line in extract_fenced_bash_lines(skill_text):
            merge_cmd_map(doc_map, expand_usage_command_line("proj", line))

        if usage_map is None:
            issues.append("proj: unable to parse cli_usage() in tools/proj/proj")
        else:
            # proj quota delegates directly to tools/quota/quota (checked via quota pair)
            issues.extend(compare_cli_maps("proj(impl->usage)", impl_map, usage_map, skip_cmds=("quota status", "quota sync-logs")))
            issues.extend(compare_cli_maps("proj(usage->SKILL.md)", usage_map, doc_map))

    q_text = read_git_blob_at_commit(repo_root, head_oid, "tools/quota/bin/quota.mjs")
    q_skill = read_git_blob_at_commit(repo_root, head_oid, "tools/quota/skills/quota-broker/SKILL.md")
    if q_text is not None and q_skill is not None:
        checked_pairs.append("quota")
        q_usage = extract_quota_usage(q_text)
        q_doc = {}
        for line in extract_fenced_bash_lines(q_skill):
            merge_cmd_map(q_doc, expand_usage_command_line("quota", line))
        if q_usage is None:
            issues.append("quota: unable to parse USAGE in tools/quota/bin/quota.mjs")
        else:
            issues.extend(compare_cli_maps("quota(USAGE->SKILL.md)", q_usage, q_doc))

    kb_text = read_git_blob_at_commit(repo_root, head_oid, "tools/kb/bin/kb.mjs")
    kb_skill_text = read_git_blob_at_commit(repo_root, head_oid, "tools/kb/skills/researcher/SKILL.md")
    if kb_text is not None and kb_skill_text is not None:
        checked_pairs.append("kb-ingest-youtube")
        m_kb = re.search(r"^\s*(kb ingest-youtube .+)$", kb_text, re.MULTILINE)
        m_skill = re.search(r"`(kb ingest-youtube [^`]+)`", kb_skill_text)
        if not m_kb or not m_skill:
            issues.append("kb: unable to locate kb ingest-youtube usage in kb.mjs or researcher/SKILL.md")
        else:
            u_flags = set("--" + f for f in re.findall(r"--([A-Za-z][A-Za-z0-9-]+)", m_kb.group(1)))
            s_flags = set("--" + f for f in re.findall(r"--([A-Za-z][A-Za-z0-9-]+)", m_skill.group(1)))
            missing = sorted(u_flags - s_flags)
            extra = sorted(s_flags - u_flags)
            if missing:
                issues.append(f"kb: ingest-youtube missing flag(s) in SKILL.md: {', '.join(missing)}")
            if extra:
                issues.append(f"kb: ingest-youtube stale flag(s) in SKILL.md: {', '.join(extra)}")

    if not checked_pairs:
        return {
            "status": "skip",
            "checked": [],
            "issues": [],
            "detail": "no CLI/SKILL.md pairs present in commit",
        }

    if issues:
        return {
            "status": "fail",
            "checked": checked_pairs,
            "issues": issues,
            "detail": f"{len(issues)} CLI/SKILL.md parity issue(s) found",
        }

    return {
        "status": "pass",
        "checked": checked_pairs,
        "issues": [],
        "detail": f"CLI/SKILL.md flag parity verified ({', '.join(checked_pairs)})",
    }


def _discover_head_mjs_entries(repo_root, head_oid):
    rc_ls, ls_out, ls_err = run_git_bytes(
        repo_root, ["ls-tree", "-r", "-z", head_oid, "--", "tools/kb", "tools/quota"]
    )
    if rc_ls != 0:
        raise ValueError(
            f"git ls-tree failed for .mjs targets: {ls_err.decode('utf-8', errors='replace').strip()}"
        )
    entries = []
    for rec in ls_out.split(b"\0"):
        if not rec or b"\t" not in rec:
            continue
        meta_bytes, path_bytes = rec.split(b"\t", 1)
        rel_path = path_bytes.decode("utf-8", errors="replace")
        if not rel_path.endswith(".mjs"):
            continue
        if (
            rel_path.startswith("/")
            or ".." in rel_path.split("/")
            or any(ord(c) < 0x20 or ord(c) == 0x7F for c in rel_path)
            or not (rel_path.startswith("tools/kb/") or rel_path.startswith("tools/quota/"))
        ):
            raise ValueError(f"unsafe .mjs path in commit tree: {rel_path}")
        if os.path.basename(rel_path).lower() in FORBIDDEN_LINTER_CONFIG_BASENAMES:
            raise ValueError(f"refusing executable linter config file in lint targets: {rel_path}")
        meta_parts = meta_bytes.decode("utf-8", errors="replace").split()
        if len(meta_parts) < 3:
            raise ValueError(f"malformed ls-tree metadata for {rel_path}")
        mode, obj_type, obj_oid = meta_parts[0], meta_parts[1], meta_parts[2]
        if obj_type != "blob" or mode == "120000":
            raise ValueError(f"refusing non-blob .mjs entry at {head_oid[:12]}:{rel_path}")
        entries.append((rel_path, obj_oid))
    entries.sort(key=lambda item: item[0])
    return entries


def _format_oxlint_diagnostics(stdout_text, stderr_text):
    diagnostics = []
    parsed_json = False
    if stdout_text and stdout_text.strip().startswith("{"):
        try:
            payload = json.loads(stdout_text)
        except json.JSONDecodeError:
            payload = None
        if isinstance(payload, dict) and isinstance(payload.get("diagnostics"), list):
            parsed_json = True
            for item in payload["diagnostics"][:50]:
                if not isinstance(item, dict):
                    continue
                fn = item.get("filename") or "<unknown>"
                sev = item.get("severity") or "error"
                code = item.get("code") or "oxlint"
                msg = str(item.get("message") or "").strip().replace("\n", " ")[:200]
                loc = ""
                labels = item.get("labels")
                if isinstance(labels, list) and labels and isinstance(labels[0], dict):
                    span = labels[0].get("span")
                    if isinstance(span, dict) and isinstance(span.get("line"), int):
                        col = span.get("column")
                        loc = f":{span['line']}:{col}" if isinstance(col, int) else f":{span['line']}"
                diagnostics.append(f"{fn}{loc} [{sev}] {code}: {msg}")
            return diagnostics, parsed_json
    for stream in (stdout_text, stderr_text):
        if not stream:
            continue
        for raw_line in stream.splitlines():
            trimmed = raw_line.strip()
            if trimmed:
                diagnostics.append(trimmed[:240])
                if len(diagnostics) >= 50:
                    return diagnostics, parsed_json
    return diagnostics, parsed_json


def _check_no_forbidden_nested_keys(obj, depth=0):
    if depth > 32:
        raise ValueError(".oxlintrc.json exceeds maximum nesting depth")
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in OXLINT_FORBIDDEN_NESTED_KEYS:
                raise ValueError(f"disallowed key in .oxlintrc.json: {k}")
            _check_no_forbidden_nested_keys(v, depth + 1)
    elif isinstance(obj, list):
        for item in obj:
            _check_no_forbidden_nested_keys(item, depth + 1)


def _is_valid_oxlint_severity(val):
    if isinstance(val, str):
        return val in OXLINT_SEVERITY_STRS
    if isinstance(val, int) and not isinstance(val, bool):
        return val in (0, 1, 2)
    return False


def _validate_oxlint_plugins(val, ctx):
    if not isinstance(val, list):
        raise ValueError(f"{ctx} must be a list of built-in plugin names")
    out = []
    for item in val:
        if not isinstance(item, str) or item not in OXLINT_BUILTIN_PLUGINS:
            raise ValueError(f"{ctx} contains unsupported or non-builtin plugin: {item!r}")
        out.append(item)
    return out


def _validate_oxlint_categories(val, ctx):
    if not isinstance(val, dict):
        raise ValueError(f"{ctx} must be an object")
    for k, v in val.items():
        if not isinstance(k, str) or not k.strip():
            raise ValueError(f"{ctx} contains invalid category name")
        if not _is_valid_oxlint_severity(v):
            raise ValueError(f"{ctx}.{k} has invalid severity")
    return dict(val)


def _validate_oxlint_rules(val, ctx):
    if not isinstance(val, dict):
        raise ValueError(f"{ctx} must be an object")
    for k, v in val.items():
        if not isinstance(k, str) or not k.strip():
            raise ValueError(f"{ctx} contains invalid rule name")
        if _is_valid_oxlint_severity(v):
            continue
        if isinstance(v, list) and len(v) >= 1 and _is_valid_oxlint_severity(v[0]):
            continue
        raise ValueError(f"{ctx}.{k} has invalid rule configuration")
    return dict(val)


def _validate_oxlint_env(val, ctx):
    if not isinstance(val, dict):
        raise ValueError(f"{ctx} must be an object")
    for k, v in val.items():
        if not isinstance(k, str) or not k.strip() or not isinstance(v, bool):
            raise ValueError(f"{ctx} entries must map names to booleans")
    return dict(val)


def _validate_oxlint_globals(val, ctx):
    if not isinstance(val, dict):
        raise ValueError(f"{ctx} must be an object")
    for k, v in val.items():
        if not isinstance(k, str) or not k.strip():
            raise ValueError(f"{ctx} contains invalid global name")
        if isinstance(v, bool) or (isinstance(v, str) and v in OXLINT_GLOBAL_STRS):
            continue
        raise ValueError(f"{ctx}.{k} has invalid global access setting")
    return dict(val)


def _validate_oxlint_patterns(val, ctx, require_nonempty=False):
    if not isinstance(val, list):
        raise ValueError(f"{ctx} must be a list of path/glob strings")
    if require_nonempty and not val:
        raise ValueError(f"{ctx} must not be empty")
    out = []
    for pat in val:
        if not isinstance(pat, str) or not pat:
            raise ValueError(f"{ctx} entries must be non-empty strings")
        if any(ord(c) < 0x20 or ord(c) == 0x7F for c in pat):
            raise ValueError(f"{ctx} contains control characters")
        norm = pat.replace("\\", "/")
        if norm.startswith("/") or ".." in norm.split("/"):
            raise ValueError(f"{ctx} contains unsafe path pattern: {pat}")
        out.append(pat)
    return out


def _validate_oxlint_config(cfg_text):
    if not isinstance(cfg_text, str):
        raise ValueError(".oxlintrc.json must be UTF-8 text")
    if "\x00" in cfg_text:
        raise ValueError(".oxlintrc.json contains NUL byte")
    if len(cfg_text.encode("utf-8")) > MAX_OXLINT_CONFIG_BYTES:
        raise ValueError(f".oxlintrc.json exceeds {MAX_OXLINT_CONFIG_BYTES} bytes")

    def no_dup_pairs(pairs):
        obj = {}
        for k, v in pairs:
            if k in obj:
                raise ValueError(f"duplicate JSON key in .oxlintrc.json: {k}")
            obj[k] = v
        return obj

    def reject_constant(tok):
        raise ValueError(f"invalid JSON constant in .oxlintrc.json: {tok}")

    try:
        parsed = json.loads(
            cfg_text, object_pairs_hook=no_dup_pairs, parse_constant=reject_constant
        )
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON in .oxlintrc.json: {exc.msg}") from exc

    if not isinstance(parsed, dict):
        raise ValueError(".oxlintrc.json root must be a JSON object")

    _check_no_forbidden_nested_keys(parsed)

    unknown_top = sorted(set(parsed.keys()) - OXLINT_TOP_LEVEL_KEYS)
    if unknown_top:
        raise ValueError(f"disallowed top-level key(s) in .oxlintrc.json: {', '.join(unknown_top)}")

    sanitized = {}
    if "$schema" in parsed:
        if not isinstance(parsed["$schema"], str) or not parsed["$schema"].strip():
            raise ValueError(".oxlintrc.json $schema must be a non-empty string")
    if "plugins" in parsed:
        sanitized["plugins"] = _validate_oxlint_plugins(parsed["plugins"], "plugins")
    if "categories" in parsed:
        sanitized["categories"] = _validate_oxlint_categories(parsed["categories"], "categories")
    if "rules" in parsed:
        sanitized["rules"] = _validate_oxlint_rules(parsed["rules"], "rules")
    if "settings" in parsed:
        if not isinstance(parsed["settings"], dict):
            raise ValueError(".oxlintrc.json settings must be an object")
        sanitized["settings"] = dict(parsed["settings"])
    if "env" in parsed:
        sanitized["env"] = _validate_oxlint_env(parsed["env"], "env")
    if "globals" in parsed:
        sanitized["globals"] = _validate_oxlint_globals(parsed["globals"], "globals")
    if "ignorePatterns" in parsed:
        sanitized["ignorePatterns"] = _validate_oxlint_patterns(
            parsed["ignorePatterns"], "ignorePatterns"
        )
    if "overrides" in parsed:
        ov_raw = parsed["overrides"]
        if not isinstance(ov_raw, list):
            raise ValueError(".oxlintrc.json overrides must be a list")
        ov_out = []
        for idx, entry in enumerate(ov_raw):
            ctx = f"overrides[{idx}]"
            if not isinstance(entry, dict):
                raise ValueError(f"{ctx} must be an object")
            unknown_ov = sorted(set(entry.keys()) - OXLINT_OVERRIDE_KEYS)
            if unknown_ov:
                raise ValueError(f"{ctx} contains disallowed key(s): {', '.join(unknown_ov)}")
            if "files" not in entry:
                raise ValueError(f"{ctx} requires non-empty files list")
            ov_clean = {
                "files": _validate_oxlint_patterns(
                    entry["files"], f"{ctx}.files", require_nonempty=True
                )
            }
            if "plugins" in entry:
                ov_clean["plugins"] = _validate_oxlint_plugins(entry["plugins"], f"{ctx}.plugins")
            if "categories" in entry:
                ov_clean["categories"] = _validate_oxlint_categories(
                    entry["categories"], f"{ctx}.categories"
                )
            if "rules" in entry:
                ov_clean["rules"] = _validate_oxlint_rules(entry["rules"], f"{ctx}.rules")
            if "env" in entry:
                ov_clean["env"] = _validate_oxlint_env(entry["env"], f"{ctx}.env")
            if "globals" in entry:
                ov_clean["globals"] = _validate_oxlint_globals(entry["globals"], f"{ctx}.globals")
            ov_out.append(ov_clean)
        sanitized["overrides"] = ov_out

    return sanitized


def check_oxlint(repo_root, head_oid):
    try:
        mjs_entries = _discover_head_mjs_entries(repo_root, head_oid)
    except ValueError as exc:
        return {
            "status": "fail",
            "targets": [],
            "target_count": 0,
            "diagnostic_count": 1,
            "diagnostics": [str(exc)],
            "detail": str(exc),
        }

    mjs_paths = [p for p, _ in mjs_entries]

    has_config = False
    sanitized_cfg = {}
    try:
        cfg_text = read_git_blob_at_commit(
            repo_root, head_oid, ".oxlintrc.json", max_bytes=MAX_OXLINT_CONFIG_BYTES
        )
        if cfg_text is not None:
            has_config = True
            sanitized_cfg = _validate_oxlint_config(cfg_text)
    except ValueError as exc:
        return {
            "status": "fail",
            "reason": "unsafe_oxlint_config",
            "config": ".oxlintrc.json",
            "targets": mjs_paths,
            "target_count": len(mjs_paths),
            "diagnostic_count": 1,
            "diagnostics": [str(exc)],
            "detail": f"unsafe_oxlint_config: {exc}",
        }

    oxlint_bin = shutil.which("oxlint")
    if not oxlint_bin:
        return {
            "status": "skip",
            "reason": "skipped_missing_binary",
            "targets": mjs_paths,
            "target_count": len(mjs_paths),
            "diagnostic_count": 0,
            "diagnostics": [],
            "detail": "skipped_missing_binary: oxlint binary not found on PATH",
        }

    if not mjs_entries:
        return {
            "status": "skip",
            "reason": "no_mjs_targets",
            "targets": [],
            "target_count": 0,
            "diagnostic_count": 0,
            "diagnostics": [],
            "detail": "no tools/kb or tools/quota .mjs files present in commit",
        }

    serialized_cfg = json.dumps(sanitized_cfg, indent=2, sort_keys=True) + "\n"
    with tempfile.TemporaryDirectory(prefix="proj-pr-audit-oxlint-") as tmp_dir:
        abs_tmp = os.path.realpath(tmp_dir)
        cfg_path = os.path.join(abs_tmp, ".oxlintrc.json")
        with open(cfg_path, "w", encoding="utf-8") as cf:
            cf.write(serialized_cfg)

        for rel_path, obj_oid in mjs_entries:
            rc_cat, blob_bytes, cat_err = run_git_bytes(repo_root, ["cat-file", "blob", obj_oid])
            if rc_cat != 0:
                msg = f"git cat-file failed for {rel_path}: {cat_err.decode('utf-8', errors='replace').strip()}"
                return {
                    "status": "fail",
                    "targets": mjs_paths,
                    "target_count": len(mjs_paths),
                    "diagnostic_count": 1,
                    "diagnostics": [msg],
                    "detail": msg,
                }
            if len(blob_bytes) > MAX_OXLINT_FILE_BYTES:
                msg = f"git blob exceeds {MAX_OXLINT_FILE_BYTES} bytes: {rel_path}"
                return {
                    "status": "fail",
                    "targets": mjs_paths,
                    "target_count": len(mjs_paths),
                    "diagnostic_count": 1,
                    "diagnostics": [msg],
                    "detail": msg,
                }
            dest_path = os.path.realpath(os.path.join(abs_tmp, rel_path))
            if os.path.commonpath([abs_tmp, dest_path]) != abs_tmp or dest_path == abs_tmp:
                msg = f"unsafe materialized path: {rel_path}"
                return {
                    "status": "fail",
                    "targets": mjs_paths,
                    "target_count": len(mjs_paths),
                    "diagnostic_count": 1,
                    "diagnostics": [msg],
                    "detail": msg,
                }
            os.makedirs(os.path.dirname(dest_path), exist_ok=True)
            with open(dest_path, "wb") as fh:
                fh.write(blob_bytes)

        cmd = [
            oxlint_bin,
            "-c",
            cfg_path,
            "--disable-nested-config",
            "--deny-warnings",
            "--format",
            "json",
            *mjs_paths,
        ]
        try:
            proc = subprocess.run(cmd, cwd=abs_tmp, capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired) as exc:
            msg = f"oxlint execution failed: {exc}"
            return {
                "status": "fail",
                "config": ".oxlintrc.json" if has_config else None,
                "targets": mjs_paths,
                "target_count": len(mjs_paths),
                "diagnostic_count": 1,
                "diagnostics": [msg],
                "detail": msg,
            }

    diagnostics, parsed_json = _format_oxlint_diagnostics(proc.stdout, proc.stderr)
    if proc.returncode == 0 and (not parsed_json or not diagnostics):
        return {
            "status": "pass",
            "config": ".oxlintrc.json" if has_config else None,
            "targets": mjs_paths,
            "target_count": len(mjs_paths),
            "diagnostic_count": 0,
            "diagnostics": [],
            "detail": f"oxlint passed on {len(mjs_paths)} .mjs file(s)",
        }

    return {
        "status": "fail",
        "exit_code": proc.returncode,
        "config": ".oxlintrc.json" if has_config else None,
        "targets": mjs_paths,
        "target_count": len(mjs_paths),
        "diagnostic_count": len(diagnostics),
        "diagnostics": diagnostics,
        "detail": (
            f"oxlint reported {len(diagnostics)} finding(s) across {len(mjs_paths)} .mjs file(s)"
            if diagnostics
            else f"oxlint exited {proc.returncode} across {len(mjs_paths)} .mjs file(s)"
        ),
    }


def parse_numstat_z(ns_bytes):
    """Parse `git -c core.quotePath=false diff -z --numstat` raw bytes including rename records."""
    tokens = ns_bytes.split(b"\0")
    file_stats = []
    changed_lines = 0
    any_binary = False
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        idx += 1
        if not tok:
            continue
        parts = tok.split(b"\t", 2)
        if len(parts) < 3:
            continue
        add_b, del_b, path_b = parts
        old_path = None
        if path_b == b"" and idx + 1 < len(tokens):
            old_path = tokens[idx].decode("utf-8", errors="replace")
            path = tokens[idx + 1].decode("utf-8", errors="replace")
            idx += 2
        else:
            path = path_b.decode("utf-8", errors="replace")

        if add_b == b"-" or del_b == b"-":
            any_binary = True
            entry = {"path": path, "added": 0, "deleted": 0, "binary": True}
        else:
            added = int(add_b.decode("ascii"))
            deleted = int(del_b.decode("ascii"))
            changed_lines += added + deleted
            entry = {"path": path, "added": added, "deleted": deleted, "binary": False}
        if old_path is not None:
            entry["old_path"] = old_path
        file_stats.append(entry)
    return file_stats, changed_lines, any_binary


def run_audit(opts):
    rc, top_out, top_err = run_git(opts["repo"], ["rev-parse", "--show-toplevel"])
    if rc != 0:
        sys.stderr.write(f"pr-audit error: not a git repository ({opts['repo']}): {top_err.strip()}\n")
        sys.exit(2)
    repo_root = top_out.strip()

    base_ref = opts["base"]
    base_oid = None
    if base_ref is None:
        for cand in ("origin/main", "main"):
            rc_c, out_c, _ = run_git(repo_root, ["rev-parse", "--verify", "--quiet", f"{cand}^{{commit}}"])
            if rc_c == 0 and out_c.strip():
                base_ref = cand
                base_oid = out_c.strip()
                break
        if base_ref is None:
            sys.stderr.write("pr-audit error: unable to find default base ref (origin/main or main); pass --base\n")
            sys.exit(2)
    else:
        rc_b, out_b, _ = run_git(repo_root, ["rev-parse", "--verify", "--quiet", f"{base_ref}^{{commit}}"])
        if rc_b != 0 or not out_b.strip():
            sys.stderr.write(f"pr-audit error: base commit not found: {base_ref}\n")
            sys.exit(2)
        base_oid = out_b.strip()

    head_ref = opts["head"]
    rc_h, out_h, _ = run_git(repo_root, ["rev-parse", "--verify", "--quiet", f"{head_ref}^{{commit}}"])
    if rc_h != 0 or not out_h.strip():
        sys.stderr.write(f"pr-audit error: head commit not found: {head_ref}\n")
        sys.exit(2)
    head_oid = out_h.strip()

    pr_body_text = None
    if opts["pr_body"] is not None:
        try:
            pr_body_text = read_regular_text(opts["pr_body"])
        except ValueError as exc:
            sys.stderr.write(f"pr-audit error: {exc}\n")
            sys.exit(2)

    rc_mb, mb_out, _ = run_git(repo_root, ["merge-base", base_oid, head_oid])
    diff_left = mb_out.strip() if rc_mb == 0 and mb_out.strip() else base_oid

    rc_ns, ns_bytes, ns_err = run_git_bytes(
        repo_root, ["-c", "core.quotePath=false", "diff", "-z", "--numstat", diff_left, head_oid]
    )
    if rc_ns != 0:
        sys.stderr.write(
            f"pr-audit error: git diff --numstat failed: {ns_err.decode('utf-8', errors='replace').strip()}\n"
        )
        sys.exit(2)

    file_stats, changed_lines, any_binary = parse_numstat_z(ns_bytes)
    risk_tier, risk_reasons = classify_risk(file_stats, changed_lines, any_binary)

    rc_df, df_bytes, df_err = run_git_bytes(
        repo_root, ["diff", "-U0", "--no-color", diff_left, head_oid]
    )
    if rc_df != 0:
        sys.stderr.write(
            f"pr-audit error: git diff failed: {df_err.decode('utf-8', errors='replace').strip()}\n"
        )
        sys.exit(2)
    df_out = df_bytes.decode("utf-8", errors="replace")

    rollback_check = evaluate_rollback_plan(risk_tier, pr_body_text, opts["require_pr_body"])
    leak_findings = scan_added_diff_and_body(df_out, pr_body_text)
    public_safety_check = {
        "status": "fail" if leak_findings else "pass",
        "finding_count": len(leak_findings),
        "findings": leak_findings,
        "detail": (
            f"{len(leak_findings)} open-source public-safety leak pattern(s) detected"
            if leak_findings
            else "no private repo URLs, tailnet hostnames, pairing links, personal home paths, or secret tokens in added lines"
        ),
    }

    try:
        skill_parity_check = check_skill_parity(repo_root, head_oid)
    except ValueError as exc:
        skill_parity_check = {
            "status": "fail",
            "checked": [],
            "issues": [str(exc)],
            "detail": str(exc),
        }

    try:
        oxlint_check = check_oxlint(repo_root, head_oid)
    except ValueError as exc:
        oxlint_check = {
            "status": "fail",
            "targets": [],
            "target_count": 0,
            "diagnostic_count": 1,
            "diagnostics": [str(exc)],
            "detail": str(exc),
        }

    checks = {
        "rollback_plan": rollback_check,
        "public_safety": public_safety_check,
        "skill_parity": skill_parity_check,
        "oxlint": oxlint_check,
    }
    ok = all(c["status"] != "fail" for c in checks.values())

    return {
        "ok": ok,
        "base": base_ref,
        "head": head_ref,
        "head_oid": head_oid,
        "risk_tier": risk_tier,
        "risk_reasons": risk_reasons,
        "changed_files": len(file_stats),
        "changed_lines": changed_lines,
        "files": file_stats,
        "checks": checks,
    }


def format_human(report):
    lines = [
        f"proj pr-audit: {'OK' if report['ok'] else 'FAILED'} (risk={report['risk_tier']}, files={report['changed_files']}, lines={report['changed_lines']})",
        f"  risk reasons: {'; '.join(report['risk_reasons'])}",
        f"  [rollback_plan:{report['checks']['rollback_plan']['status']}] {report['checks']['rollback_plan']['detail']}",
        f"  [public_safety:{report['checks']['public_safety']['status']}] {report['checks']['public_safety']['detail']}",
    ]
    for f in report["checks"]["public_safety"]["findings"]:
        lines.append(f"    - {f['rule']} at {f['file']}:{f['line']} ({f['detail']})")
    lines.append(
        f"  [skill_parity:{report['checks']['skill_parity']['status']}] {report['checks']['skill_parity']['detail']}"
    )
    for issue in report["checks"]["skill_parity"]["issues"]:
        lines.append(f"    - {issue}")
    ox_check = report["checks"]["oxlint"]
    lines.append(f"  [oxlint:{ox_check['status']}] {ox_check['detail']}")
    for diag in ox_check.get("diagnostics", []):
        lines.append(f"    - {diag}")
    return "\n".join(lines)


def main():
    opts = parse_args(sys.argv[1:])
    report = run_audit(opts)
    if opts["json"]:
        sys.stdout.write(json.dumps(report, separators=(",", ":")) + "\n")
    else:
        sys.stdout.write(format_human(report) + "\n")
    sys.exit(0 if report["ok"] else 1)


if __name__ == "__main__":
    main()
