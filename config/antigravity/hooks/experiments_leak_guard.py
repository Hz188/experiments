#!/usr/bin/env python3
"""Antigravity PreToolUse hook: block git commit/push in ~/Desktop/workflows on leak hits.

Scans staged changes (plus working-tree changes when `git add` is chained in the same
command, and unpushed commits when running `git push`) for:
1. Internal / corporate domains (*.internal, *.corp, *.intranet, *.lan, *.local,
   *.intra, *.home.arpa, *.corp.<tld>, plus optional local patterns file)
2. Private / internal IPv4 addresses (RFC1918 10/8, 172.16/12, 192.168/16,
   CGNAT 100.64/10, link-local 169.254/16)
3. Known API tokens / OAuth tokens / JWTs / Bearer credentials
4. Private key blocks and hardcoded secret/password/token assignments

Protocol note (per agy-customizations/docs/hooks.md):
- User/workspace PreToolUse hooks that exit non-zero FAIL OPEN in Antigravity.
- Therefore, in hook mode (stdin JSON), this script exits 0 and emits
  {"decision": "deny", "reason": "..."} on stdout (plus details on stderr) so
  Antigravity deterministically blocks the tool call.
- In standalone CLI mode (`experiments_leak_guard.py --check [repo_dir]`), it
  prints findings to stderr and exits with code 2 on violation (0 on clean).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_REPO_DIR = Path(
    os.environ.get(
        "WORKFLOWS_REPO_DIR",
        os.environ.get("EXPERIMENTS_REPO_DIR", os.path.expanduser("~/Desktop/workflows")),
    )
).resolve()

LOCAL_PATTERNS_FILE = Path(
    os.environ.get(
        "EXPERIMENTS_LOCAL_PATTERNS_FILE",
        os.path.expanduser("~/.gemini/config/hooks/local_deny_patterns.txt"),
    )
)

# Match `git [global opts] commit` or `git [global opts] push` in a shell command.
GIT_ACTION_RE = re.compile(
    r"(?:^|[\s;&|()])git(?:\s+(?:-[A-Za-z](?:\s+\S+)?|--[a-zA-Z0-9-]+(?:=\S+)?))*\s+(commit|push)\b"
)
GIT_ADD_RE = re.compile(
    r"(?:^|[\s;&|()])git(?:\s+(?:-[A-Za-z](?:\s+\S+)?|--[a-zA-Z0-9-]+(?:=\S+)?))*\s+add\b"
)
CD_RE = re.compile(r"(?:^|[\s;&|()])cd\s+([^\s;&|()]+)")
GIT_DASH_C_RE = re.compile(r"(?:^|[\s;&|()])git\s+-C\s+([^\s;&|()]+)")

# IPv4 candidate (avoid matching version strings prefixed by letters like v10.0.1.2).
IPV4_RE = re.compile(
    r"(?<![A-Za-z0-9_.])(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?![A-Za-z0-9_.])"
)

# Internal / corporate domain patterns.
INTERNAL_DOMAIN_RULES: list[tuple[str, re.Pattern[str]]] = [
    (
        "internal-domain-tld",
        re.compile(
            r"(?<![/\w.-])([a-zA-Z0-9][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9-]+)*\."
            r"(?:corp|internal|intranet|lan|local|intra|home\.arpa))(?![A-Za-z0-9_.-])",
            re.IGNORECASE,
        ),
    ),
    (
        "corporate-subdomain",
        re.compile(
            r"(?<![/\w.-])([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\."
            r"(?:corp|internal|intranet|intra)(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,})(?![A-Za-z0-9_.-])",
            re.IGNORECASE,
        ),
    ),
]

# Token / API key / private key patterns (written so the script does not match itself).
SECRET_RULES: list[tuple[str, re.Pattern[str], bool]] = [
    # (rule_name, regex, redact_value)
    (
        "private-key-header",
        re.compile(r"-{5}BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-{5}"),
        False,
    ),
    (
        "github-token",
        re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"),
        True,
    ),
    (
        "sk-api-key",
        re.compile(r"\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b"),
        True,
    ),
    (
        "google-api-key",
        re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"),
        True,
    ),
    (
        "google-oauth-token",
        re.compile(r"\bya29\.[0-9A-Za-z_-]{20,}\b"),
        True,
    ),
    (
        "aws-access-key",
        re.compile(r"\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b"),
        True,
    ),
    (
        "slack-token",
        re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b"),
        True,
    ),
    (
        "gitlab-token",
        re.compile(r"\bglpat-[0-9A-Za-z_-]{20,}\b"),
        True,
    ),
    (
        "jwt-token",
        re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"),
        True,
    ),
    (
        "bearer-token",
        re.compile(r"(?i)\bAuthorization\s*:\s*Bearer\s+([A-Za-z0-9._~+/-]{16,}=*)"),
        True,
    ),
]

HARDCODED_ASSIGN_RE = re.compile(
    r"(?i)\b([a-z0-9_]*?(?:token|secret|passwd|password|api[_-]?key|access[_-]?key|private[_-]?key))\b"
    r"""\s*[:=]\s*["']([^"'\s]{12,})["']"""
)

PLACEHOLDER_SUBSTRINGS = (
    "<",
    ">",
    "example",
    "placeholder",
    "changeme",
    "your_",
    "your-",
    "dummy",
    "sample",
    "xxxx",
    "****",
    "replace_me",
    "todo",
)


@dataclass(frozen=True)
class Finding:
    source: str
    file_path: str
    line_no: int
    rule: str
    preview: str


def _is_subpath(candidate: Path, root: Path) -> bool:
    try:
        candidate.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def _is_private_ip(ip_str: str) -> bool:
    parts = ip_str.split(".")
    if len(parts) != 4:
        return False
    try:
        a, b, c, d = (int(p) for p in parts)
    except ValueError:
        return False
    if not all(0 <= x <= 255 for x in (a, b, c, d)):
        return False
    if a == 10:
        return True
    if a == 172 and 16 <= b <= 31:
        return True
    if a == 192 and b == 168:
        return True
    if a == 100 and 64 <= b <= 127:
        return True
    if a == 169 and b == 254:
        return True
    return False


def _is_placeholder(val: str) -> bool:
    low = val.lower()
    if val.startswith(("/", "~", "$", "{", "http://", "https://")):
        return True
    return any(marker in low for marker in PLACEHOLDER_SUBSTRINGS)


def _redact(val: str) -> str:
    if len(val) <= 12:
        return val[:3] + "***"
    return f"{val[:6]}...{val[-4:]}"


def _load_local_patterns() -> list[tuple[str, re.Pattern[str]]]:
    patterns: list[tuple[str, re.Pattern[str]]] = []
    if not LOCAL_PATTERNS_FILE.is_file():
        return patterns
    try:
        for idx, raw_line in enumerate(
            LOCAL_PATTERNS_FILE.read_text(encoding="utf-8").splitlines(), start=1
        ):
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            try:
                patterns.append((f"local-pattern#{idx}", re.compile(line, re.IGNORECASE)))
            except re.error:
                continue
    except OSError:
        pass
    return patterns


def scan_text(
    text: str,
    file_path: str,
    source: str,
    local_patterns: list[tuple[str, re.Pattern[str]]],
) -> list[Finding]:
    findings: list[Finding] = []
    for line_no, line in enumerate(text.splitlines(), start=1):
        # 1. Private IPv4
        for m in IPV4_RE.finditer(line):
            ip_val = m.group(1)
            if _is_private_ip(ip_val):
                findings.append(Finding(source, file_path, line_no, "private-ip", ip_val))

        # 2. Internal / corporate domains
        for rule_name, rx in INTERNAL_DOMAIN_RULES:
            for m in rx.finditer(line):
                findings.append(Finding(source, file_path, line_no, rule_name, m.group(1)))

        # 3. Known tokens / keys
        for rule_name, rx, should_redact in SECRET_RULES:
            for m in rx.finditer(line):
                matched = m.group(1) if m.lastindex else m.group(0)
                if _is_placeholder(matched):
                    continue
                preview = _redact(matched) if should_redact else matched
                findings.append(Finding(source, file_path, line_no, rule_name, preview))

        # 4. Hardcoded secret / token / password assignments
        for m in HARDCODED_ASSIGN_RE.finditer(line):
            key_name, val = m.group(1), m.group(2)
            if _is_placeholder(val):
                continue
            findings.append(
                Finding(
                    source,
                    file_path,
                    line_no,
                    "hardcoded-secret-assignment",
                    f"{key_name}={_redact(val)}",
                )
            )

        # 5. Optional machine-local custom patterns (never committed to public repo)
        for rule_name, rx in local_patterns:
            for m in rx.finditer(line):
                findings.append(
                    Finding(source, file_path, line_no, rule_name, _redact(m.group(0)))
                )

    return findings


def _run_git(repo: Path, args: list[str]) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        check=False,
    )


def scan_staged(
    repo: Path, local_patterns: list[tuple[str, re.Pattern[str]]]
) -> list[Finding]:
    findings: list[Finding] = []
    proc = _run_git(repo, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"])
    if proc.returncode != 0 or not proc.stdout:
        return findings

    rel_paths = [p.decode("utf-8", errors="replace") for p in proc.stdout.split(b"\x00") if p]
    for rel_path in rel_paths:
        blob = _run_git(repo, ["show", f":{rel_path}"])
        if blob.returncode != 0:
            continue
        raw = blob.stdout
        if b"\x00" in raw:  # skip binary
            continue
        text = raw.decode("utf-8", errors="replace")
        findings.extend(scan_text(text, rel_path, "staged", local_patterns))
    return findings


def scan_working_tree(
    repo: Path, local_patterns: list[tuple[str, re.Pattern[str]]]
) -> list[Finding]:
    """Scan modified/untracked files when `git add` is chained with `git commit`."""
    findings: list[Finding] = []
    proc = _run_git(repo, ["status", "--porcelain", "-z", "-uall"])
    if proc.returncode != 0 or not proc.stdout:
        return findings

    entries = proc.stdout.split(b"\x00")
    idx = 0
    while idx < len(entries):
        entry = entries[idx]
        idx += 1
        if len(entry) < 4:
            continue
        status = entry[:2].decode("ascii", errors="replace")
        rel_path = entry[3:].decode("utf-8", errors="replace")
        if "R" in status or "C" in status:
            idx += 1  # skip original path in -z rename format
        if status.strip() == "D":
            continue
        full_path = repo / rel_path
        if not full_path.is_file():
            continue
        try:
            raw = full_path.read_bytes()
        except OSError:
            continue
        if b"\x00" in raw:
            continue
        text = raw.decode("utf-8", errors="replace")
        findings.extend(scan_text(text, rel_path, "working-tree", local_patterns))
    return findings


def scan_unpushed_commits(
    repo: Path, local_patterns: list[tuple[str, re.Pattern[str]]]
) -> list[Finding]:
    """Scan added lines in unpushed commits (`@{u}..HEAD`) before `git push`."""
    findings: list[Finding] = []
    up = _run_git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    if up.returncode != 0:
        return findings
    upstream = up.stdout.decode("utf-8", errors="replace").strip()
    if not upstream:
        return findings

    diff_proc = _run_git(repo, ["diff", "-U0", "--no-color", f"{upstream}..HEAD"])
    if diff_proc.returncode != 0 or not diff_proc.stdout:
        return findings

    current_file = ""
    current_line = 0
    hunk_re = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")

    for raw_line in diff_proc.stdout.decode("utf-8", errors="replace").splitlines():
        if raw_line.startswith("+++ b/"):
            current_file = raw_line[6:]
            continue
        if raw_line.startswith("+++ /dev/null"):
            current_file = ""
            continue
        m_hunk = hunk_re.match(raw_line)
        if m_hunk:
            current_line = int(m_hunk.group(1))
            continue
        if raw_line.startswith("+") and not raw_line.startswith("+++") and current_file:
            added_text = raw_line[1:]
            line_findings = scan_text(added_text, current_file, "unpushed-commit", local_patterns)
            for f in line_findings:
                findings.append(
                    Finding(f.source, f.file_path, current_line, f.rule, f.preview)
                )
            current_line += 1

    return findings


def _dedupe_findings(findings: list[Finding]) -> list[Finding]:
    seen: set[tuple[str, int, str, str]] = set()
    unique: list[Finding] = []
    for f in findings:
        key = (f.file_path, f.line_no, f.rule, f.preview)
        if key not in seen:
            seen.add(key)
            unique.append(f)
    return unique


def _expand_shell_path(raw: str, base_cwd: Path | None) -> Path | None:
    try:
        parts = shlex.split(raw)
        cleaned = parts[0] if parts else raw
    except ValueError:
        cleaned = raw.strip("'\"")
    cleaned = os.path.expandvars(os.path.expanduser(cleaned))
    p = Path(cleaned)
    if not p.is_absolute() and base_cwd is not None:
        p = base_cwd / p
    try:
        return p.resolve()
    except OSError:
        return None


def _targets_repo(cmd: str, cwd_str: str | None, repo: Path) -> bool:
    base_cwd = Path(os.path.expanduser(cwd_str)).resolve() if cwd_str else None
    if base_cwd is not None and _is_subpath(base_cwd, repo):
        return True

    for rx in (CD_RE, GIT_DASH_C_RE):
        for m in rx.finditer(cmd):
            resolved = _expand_shell_path(m.group(1), base_cwd)
            if resolved is not None and _is_subpath(resolved, repo):
                return True

    if str(repo) in cmd or "Desktop/workflows" in cmd:
        return True
    return False


def _format_block_report(repo: Path, findings: list[Finding]) -> str:
    lines = [
        f"[LEAK GUARD BLOCKED] Sensitive data detected in {repo} before git commit/push:",
    ]
    for f in findings[:50]:
        lines.append(f"  - {f.file_path}:{f.line_no} [{f.rule}] ({f.source}) -> {f.preview}")
    if len(findings) > 50:
        lines.append(f"  ... and {len(findings) - 50} more hit(s).")
    lines.append("Please sanitize/remove the sensitive items and re-stage before committing/pushing.")
    return "\n".join(lines)


def run_check(repo: Path, include_working_tree: bool, include_unpushed: bool) -> list[Finding]:
    local_patterns = _load_local_patterns()
    findings: list[Finding] = []
    findings.extend(scan_staged(repo, local_patterns))
    if include_working_tree:
        findings.extend(scan_working_tree(repo, local_patterns))
    if include_unpushed:
        findings.extend(scan_unpushed_commits(repo, local_patterns))
    return _dedupe_findings(findings)


def run_cli_mode(argv: list[str]) -> int:
    include_unpushed = "--include-unpushed" in argv
    include_wt = "--include-working-tree" in argv
    positional = [a for a in argv if not a.startswith("--")]
    repo = Path(os.path.expanduser(positional[0])).resolve() if positional else DEFAULT_REPO_DIR
    if not (repo / ".git").exists():
        sys.stderr.write(f"[LEAK GUARD] Not a git repository: {repo}\n")
        return 2
    findings = run_check(repo, include_working_tree=include_wt, include_unpushed=include_unpushed)
    if findings:
        sys.stderr.write(_format_block_report(repo, findings) + "\n")
        return 2
    return 0


def run_hook_mode() -> int:
    raw = sys.stdin.read()
    if not raw.strip():
        print(json.dumps({"decision": "allow"}))
        return 0

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        print(json.dumps({"decision": "allow"}))
        return 0

    if not isinstance(payload, dict):
        print(json.dumps({"decision": "allow"}))
        return 0

    tool_call = payload.get("toolCall")
    args = tool_call.get("args") if isinstance(tool_call, dict) else None
    if not isinstance(args, dict):
        print(json.dumps({"decision": "allow"}))
        return 0

    cmd = ""
    for key in ("CommandLine", "command", "Command"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            cmd = val
            break

    if not cmd:
        print(json.dumps({"decision": "allow"}))
        return 0

    actions = {m.group(1) for m in GIT_ACTION_RE.finditer(cmd)}
    if not actions:
        print(json.dumps({"decision": "allow"}))
        return 0

    cwd_str = args.get("Cwd") or args.get("cwd") or payload.get("cwd")
    if not isinstance(cwd_str, str):
        cwd_str = None

    if not _targets_repo(cmd, cwd_str, DEFAULT_REPO_DIR):
        print(json.dumps({"decision": "allow"}))
        return 0

    if not (DEFAULT_REPO_DIR / ".git").exists():
        print(json.dumps({"decision": "allow"}))
        return 0

    include_working_tree = bool(GIT_ADD_RE.search(cmd))
    include_unpushed = "push" in actions
    findings = run_check(
        DEFAULT_REPO_DIR,
        include_working_tree=include_working_tree,
        include_unpushed=include_unpushed,
    )

    if findings:
        report = _format_block_report(DEFAULT_REPO_DIR, findings)
        sys.stderr.write(report + "\n")
        print(json.dumps({"decision": "deny", "reason": report}, ensure_ascii=False))
        return 0

    print(json.dumps({"decision": "allow"}))
    return 0


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "--check":
        sys.exit(run_cli_mode(sys.argv[2:]))
    sys.exit(run_hook_mode())


if __name__ == "__main__":
    main()
