#!/usr/bin/env python3
"""Antigravity PostToolUse hook: validate .svg files after write/edit.

Checks:
1. XML comments do not contain forbidden double hyphens ('--') or trailing '-'
   before '-->' (which violates XML 1.0 and breaks SVG parsers).
2. Well-formed XML syntax via xml.etree.ElementTree.parse.

Protocol note (per agy-customizations/docs/hooks.md):
- User/workspace hooks that exit non-zero FAIL OPEN in Antigravity.
- Therefore, in hook mode (stdin JSON), this script exits 0 and emits
  {"overwriteResult": "..."} on stdout (plus diagnostics on stderr) so the
  agent deterministically receives the validation failure instead of a silent pass.
- In standalone CLI mode (`validate_svg.py <file.svg> ...`), it writes errors
  to stderr and exits with code 2 on failure (0 on pass).
"""

from __future__ import annotations

import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

COMMENT_RE = re.compile(r"<!--(.*?)-->", re.DOTALL)
PATH_KEYS = ("Path", "TargetFile", "file_path", "path", "target_file")


def _line_number(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def _line_snippet(lines: list[str], line_no: int) -> str:
    if 1 <= line_no <= len(lines):
        snippet = lines[line_no - 1].strip()
        return snippet[:140] + ("..." if len(snippet) > 140 else "")
    return ""


def validate_svg_file(svg_path: Path) -> list[str]:
    """Return a list of validation error messages (empty list means valid)."""
    errors: list[str] = []
    try:
        content = svg_path.read_text(encoding="utf-8")
    except Exception as exc:
        return [f"Failed to read SVG file as UTF-8: {exc}"]

    lines = content.splitlines()

    # 1. Check XML comments for illegal '--' or trailing '-' before '-->'.
    last_comment_end = 0
    for match in COMMENT_RE.finditer(content):
        body = match.group(1)
        body_start = match.start(1)
        last_comment_end = match.end()

        reported_lines: set[int] = set()
        for dh in re.finditer(r"--", body):
            line_no = _line_number(content, body_start + dh.start())
            if line_no not in reported_lines:
                reported_lines.add(line_no)
                errors.append(
                    f"Line {line_no}: XML comment contains forbidden double hyphen '--': "
                    f"{_line_snippet(lines, line_no)}"
                )

        if body.endswith("-"):
            end_line = _line_number(content, match.end(1) - 1)
            if end_line not in reported_lines:
                errors.append(
                    f"Line {end_line}: XML comment ends with '--->' (triple hyphen before close): "
                    f"{_line_snippet(lines, end_line)}"
                )

    # Check for an unclosed '<!--' after the last closed comment.
    unclosed_idx = content.find("<!--", last_comment_end)
    if unclosed_idx != -1:
        line_no = _line_number(content, unclosed_idx)
        errors.append(
            f"Line {line_no}: Unclosed XML comment '<!--': {_line_snippet(lines, line_no)}"
        )

    # 2. Parse with xml.etree.ElementTree.parse.
    try:
        ET.parse(str(svg_path))
    except ET.ParseError as exc:
        errors.append(f"xml.etree.ElementTree.parse failed: {exc}")
    except Exception as exc:
        errors.append(f"Unexpected XML parser error: {exc}")

    return errors


def _extract_svg_path(payload: dict[str, Any]) -> Path | None:
    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        return None
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return None

    raw_path: str | None = None
    for key in PATH_KEYS:
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            raw_path = val.strip()
            break

    if not raw_path or not raw_path.lower().endswith(".svg"):
        return None

    path = Path(os.path.expanduser(raw_path))
    if not path.is_absolute():
        cwd = payload.get("cwd")
        if isinstance(cwd, str) and cwd.strip():
            path = Path(os.path.expanduser(cwd)) / path
    return path


def _format_error_report(svg_path: Path, errors: list[str]) -> str:
    bullet_lines = "\n".join(f"  - {err}" for err in errors)
    return (
        f"[SVG VALIDATION FAILED] {svg_path}\n"
        f"Errors detected after write/edit:\n"
        f"{bullet_lines}\n"
        f"Action required: Fix the SVG XML syntax / remove '--' inside XML comments and re-save."
    )


def run_cli_mode(file_args: list[str]) -> int:
    has_failure = False
    for arg in file_args:
        path = Path(os.path.expanduser(arg))
        if not path.is_file():
            sys.stderr.write(f"[SVG VALIDATION FAILED] File not found: {path}\n")
            has_failure = True
            continue
        errors = validate_svg_file(path)
        if errors:
            sys.stderr.write(_format_error_report(path, errors) + "\n")
            has_failure = True
    return 2 if has_failure else 0


def run_hook_mode() -> int:
    raw = sys.stdin.read()
    if not raw.strip():
        print(json.dumps({}))
        return 0

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        print(json.dumps({}))
        return 0

    if not isinstance(payload, dict):
        print(json.dumps({}))
        return 0

    # Skip if the file tool itself failed.
    if payload.get("error"):
        print(json.dumps({}))
        return 0

    svg_path = _extract_svg_path(payload)
    if svg_path is None or not svg_path.is_file():
        print(json.dumps({}))
        return 0

    errors = validate_svg_file(svg_path)
    if not errors:
        print(json.dumps({}))
        return 0

    report = _format_error_report(svg_path, errors)
    sys.stderr.write(report + "\n")
    print(json.dumps({"overwriteResult": report}, ensure_ascii=False))
    return 0


def main() -> None:
    if len(sys.argv) > 1:
        sys.exit(run_cli_mode(sys.argv[1:]))
    sys.exit(run_hook_mode())


if __name__ == "__main__":
    main()
