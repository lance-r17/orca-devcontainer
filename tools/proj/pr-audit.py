#!/usr/bin/env python3
"""Deterministic blast-radius risk classifier and pre-audit self-flight check."""

import errno
import json
import os
import re
import stat
import subprocess
import sys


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

MAX_PR_BODY_BYTES = 256 * 1024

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
RE_ROLLBACK_HEADING = re.compile(
    r"^##\s+Blast Radius\s*&\s*Rollback Plan\s*$", re.IGNORECASE
)


def usage(exit_code=0):
    sys.stdout.write(
        "usage: proj pr-audit [--repo <dir>] [--base <ref>] [--head <ref>] "
        "[--pr-body <file>] [--require-pr-body] [--json]\n"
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
    paths = [item["path"] for item in file_stats]

    for p in paths:
        base = os.path.basename(p)
        if p.startswith(".devcontainer/"):
            reasons.append(f"touches .devcontainer/ ({p})")
        if p.startswith(".github/workflows/"):
            reasons.append(f"touches .github/workflows/ ({p})")
        if p == "tools/proj/web-supervisor.py" or re.match(r"^tools/proj/.*supervisor.*\.py$", p):
            reasons.append(f"touches supervisor ({p})")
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

    return findings


def scan_added_diff_and_body(diff_text, pr_body_text):
    findings = []
    cur_file = None
    cur_line = 0
    for raw_line in diff_text.splitlines():
        if raw_line.startswith("+++ b/"):
            cur_file = raw_line[6:]
            cur_line = 0
            continue
        if raw_line.startswith("+++ /dev/null"):
            cur_file = None
            continue
        if raw_line.startswith("@@ "):
            m = re.search(r"\+(\d+)(?:,\d+)?", raw_line)
            cur_line = int(m.group(1)) if m else 1
            continue
        if cur_file is not None and raw_line.startswith("+") and not raw_line.startswith("+++"):
            added_text = raw_line[1:]
            findings.extend(scan_line_for_leaks(added_text, cur_file, cur_line))
            cur_line += 1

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
    if cli_name == "proj" and first in ("manifest", "project", "skill", "server", "web", "quota", "self"):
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

    m_doctor = re.search(r"\ncli_web_doctor\(\)\s*\{(.*?)\n\}", proj_text, re.DOTALL)
    if m_doctor:
        cmds["web doctor"] = extract_flags_from_block(m_doctor.group(1))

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


def check_skill_parity(repo_root):
    issues = []
    checked_pairs = []

    proj_bin = os.path.join(repo_root, "tools", "proj", "proj")
    proj_skill = os.path.join(repo_root, "tools", "proj", "proj-cli", "SKILL.md")
    if os.path.isfile(proj_bin) and os.path.isfile(proj_skill):
        checked_pairs.append("proj")
        proj_text = read_regular_text(proj_bin, max_bytes=512 * 1024)
        skill_text = read_regular_text(proj_skill, max_bytes=512 * 1024)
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

    quota_bin = os.path.join(repo_root, "tools", "quota", "bin", "quota.mjs")
    quota_skill = os.path.join(repo_root, "tools", "quota", "skills", "quota-broker", "SKILL.md")
    if os.path.isfile(quota_bin) and os.path.isfile(quota_skill):
        checked_pairs.append("quota")
        q_text = read_regular_text(quota_bin, max_bytes=512 * 1024)
        q_skill = read_regular_text(quota_skill, max_bytes=512 * 1024)
        q_usage = extract_quota_usage(q_text)
        q_doc = {}
        for line in extract_fenced_bash_lines(q_skill):
            merge_cmd_map(q_doc, expand_usage_command_line("quota", line))
        if q_usage is None:
            issues.append("quota: unable to parse USAGE in tools/quota/bin/quota.mjs")
        else:
            issues.extend(compare_cli_maps("quota(USAGE->SKILL.md)", q_usage, q_doc))

    kb_bin = os.path.join(repo_root, "tools", "kb", "bin", "kb.mjs")
    kb_skill = os.path.join(repo_root, "tools", "kb", "skills", "researcher", "SKILL.md")
    if os.path.isfile(kb_bin) and os.path.isfile(kb_skill):
        checked_pairs.append("kb-ingest-youtube")
        kb_text = read_regular_text(kb_bin, max_bytes=512 * 1024)
        kb_skill_text = read_regular_text(kb_skill, max_bytes=512 * 1024)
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
            "detail": "no CLI/SKILL.md pairs present in repository",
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


def run_audit(opts):
    rc, top_out, top_err = run_git(opts["repo"], ["rev-parse", "--show-toplevel"])
    if rc != 0:
        sys.stderr.write(f"pr-audit error: not a git repository ({opts['repo']}): {top_err.strip()}\n")
        sys.exit(2)
    repo_root = top_out.strip()

    base_ref = opts["base"]
    if base_ref is None:
        for cand in ("origin/main", "main"):
            rc_c, _, _ = run_git(repo_root, ["rev-parse", "--verify", "--quiet", cand])
            if rc_c == 0:
                base_ref = cand
                break
        if base_ref is None:
            sys.stderr.write("pr-audit error: unable to find default base ref (origin/main or main); pass --base\n")
            sys.exit(2)
    else:
        rc_b, _, _ = run_git(repo_root, ["rev-parse", "--verify", "--quiet", base_ref])
        if rc_b != 0:
            sys.stderr.write(f"pr-audit error: base ref not found: {base_ref}\n")
            sys.exit(2)

    head_ref = opts["head"]
    rc_h, _, _ = run_git(repo_root, ["rev-parse", "--verify", "--quiet", head_ref])
    if rc_h != 0:
        sys.stderr.write(f"pr-audit error: head ref not found: {head_ref}\n")
        sys.exit(2)

    pr_body_text = None
    if opts["pr_body"] is not None:
        try:
            pr_body_text = read_regular_text(opts["pr_body"])
        except ValueError as exc:
            sys.stderr.write(f"pr-audit error: {exc}\n")
            sys.exit(2)

    rc_mb, mb_out, _ = run_git(repo_root, ["merge-base", base_ref, head_ref])
    diff_left = mb_out.strip() if rc_mb == 0 and mb_out.strip() else base_ref

    rc_ns, ns_out, ns_err = run_git(
        repo_root, ["diff", "--numstat", "--no-renames", diff_left, head_ref]
    )
    if rc_ns != 0:
        sys.stderr.write(f"pr-audit error: git diff --numstat failed: {ns_err.strip()}\n")
        sys.exit(2)

    file_stats = []
    changed_lines = 0
    any_binary = False
    for line in ns_out.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t", 2)
        if len(parts) < 3:
            continue
        add_s, del_s, path = parts
        if add_s == "-" or del_s == "-":
            any_binary = True
            file_stats.append({"path": path, "added": 0, "deleted": 0, "binary": True})
        else:
            added = int(add_s)
            deleted = int(del_s)
            changed_lines += added + deleted
            file_stats.append({"path": path, "added": added, "deleted": deleted, "binary": False})

    risk_tier, risk_reasons = classify_risk(file_stats, changed_lines, any_binary)

    rc_df, df_out, df_err = run_git(
        repo_root, ["diff", "-U0", "--no-color", "--no-renames", diff_left, head_ref]
    )
    if rc_df != 0:
        sys.stderr.write(f"pr-audit error: git diff failed: {df_err.strip()}\n")
        sys.exit(2)

    rollback_check = evaluate_rollback_plan(risk_tier, pr_body_text, opts["require_pr_body"])
    leak_findings = scan_added_diff_and_body(df_out, pr_body_text)
    public_safety_check = {
        "status": "fail" if leak_findings else "pass",
        "finding_count": len(leak_findings),
        "findings": leak_findings,
        "detail": (
            f"{len(leak_findings)} open-source public-safety leak pattern(s) detected"
            if leak_findings
            else "no private repo URLs, tailnet hostnames, pairing links, or secret tokens in added lines"
        ),
    }

    try:
        skill_parity_check = check_skill_parity(repo_root)
    except ValueError as exc:
        skill_parity_check = {
            "status": "fail",
            "checked": [],
            "issues": [str(exc)],
            "detail": str(exc),
        }

    checks = {
        "rollback_plan": rollback_check,
        "public_safety": public_safety_check,
        "skill_parity": skill_parity_check,
    }
    ok = all(c["status"] != "fail" for c in checks.values())

    return {
        "ok": ok,
        "base": base_ref,
        "head": head_ref,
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
