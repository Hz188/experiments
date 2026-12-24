#!/usr/bin/env python3
"""
Remote client wrapper for macOS Heptabase CLI over SSH RemoteForward (127.0.0.1:21219).
- Bypasses http_proxy / https_proxy explicitly so localhost never hits corporate proxy.
- Authenticates with 600-perm bearer token stored in GPFS tool/agy/.
- Automatically forwards piped stdin and stages local input files (-f/--content-file,
  --input, and `file import <path>`) to the macOS bridge.
"""

import base64
import json
import os
import sys
import urllib.error
import urllib.request

BRIDGE_URL = os.environ.get("HEPTABASE_BRIDGE_URL", "http://127.0.0.1:21219/exec")
TOKEN_CANDIDATES = [
    os.environ.get("HEPTABASE_BRIDGE_TOKEN_FILE", ""),
    "/data/shared-alt/<USER>/tool/agy/heptabase_bridge.token",
    "/data/shared/<USER>/tool/agy/heptabase_bridge.token",
]
MAX_FILE_BYTES = 45 * 1024 * 1024  # 45 MB


def load_token() -> str:
    for p in TOKEN_CANDIDATES:
        if p and os.path.isfile(p):
            tok = open(p, "r", encoding="utf-8").read().strip()
            if tok:
                return tok
    sys.stderr.write(
        "heptabase bridge error: token file not found (checked GPFS tool/agy/heptabase_bridge.token).\n"
    )
    sys.exit(1)


def stage_file_args(argv):
    files = []
    file_flags = {"-f", "--content-file", "--input"}
    eq_prefixes = ("--content-file=", "--input=")

    def add_file(arg_index, prefix, path_str):
        if not path_str or path_str == "-":
            return
        expanded = os.path.expanduser(path_str)
        if not os.path.isfile(expanded):
            return
        size = os.path.getsize(expanded)
        if size > MAX_FILE_BYTES:
            sys.stderr.write(
                f"heptabase bridge error: file too large to bridge ({size} bytes > {MAX_FILE_BYTES}): {path_str}\n"
            )
            sys.exit(1)
        data = open(expanded, "rb").read()
        files.append({
            "arg_index": arg_index,
            "prefix": prefix,
            "name": os.path.basename(expanded) or "upload.bin",
            "data_b64": base64.b64encode(data).decode("ascii"),
        })

    i = 0
    while i < len(argv):
        a = argv[i]
        if a in file_flags and i + 1 < len(argv):
            add_file(i + 1, "", argv[i + 1])
            i += 2
            continue
        matched_eq = False
        for pref in eq_prefixes:
            if a.startswith(pref):
                add_file(i, pref, a[len(pref):])
                matched_eq = True
                break
        if matched_eq:
            i += 1
            continue
        i += 1

    # Also support `heptabase file import [options] <path>`
    if len(argv) >= 3 and argv[0] == "file" and argv[1] == "import":
        skip_next = False
        opts_with_val = {"--url", "--file-id", "--name"}
        for idx in range(2, len(argv)):
            if skip_next:
                skip_next = False
                continue
            tok = argv[idx]
            if tok in opts_with_val:
                skip_next = True
                continue
            if tok.startswith("-"):
                continue
            add_file(idx, "", tok)
            break

    return files


def main():
    token = load_token()
    argv = sys.argv[1:]
    staged_files = stage_file_args(argv)

    stdin_b64 = None
    if not sys.stdin.isatty():
        stdin_bytes = sys.stdin.buffer.read()
        if stdin_bytes:
            stdin_b64 = base64.b64encode(stdin_bytes).decode("ascii")

    payload = json.dumps({
        "argv": argv,
        "stdin_b64": stdin_b64,
        "files": staged_files,
    }).encode("utf-8")

    # Never send 127.0.0.1 through http_proxy / https_proxy
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(
        BRIDGE_URL,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "X-Bridge-Token": token,
        },
        method="POST",
    )

    try:
        with opener.open(req, timeout=130) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace").strip()
        sys.stderr.write(f"heptabase bridge HTTP {e.code}: {body}\n")
        sys.exit(1)
    except Exception as e:
        sys.stderr.write(
            f"heptabase bridge unreachable ({BRIDGE_URL}): {e}\n"
            "Hint: ensure SSH RemoteForward (127.0.0.1:21219) is active from your Mac "
            "(run `ssh -fN remote-dev` on Mac or reconnect remote-dev in Herdr) and Heptabase Desktop is running.\n"
        )
        sys.exit(1)

    if data.get("stdout_b64"):
        sys.stdout.buffer.write(base64.b64decode(data["stdout_b64"]))
        sys.stdout.buffer.flush()
    if data.get("stderr_b64"):
        sys.stderr.buffer.write(base64.b64decode(data["stderr_b64"]))
        sys.stderr.buffer.flush()
    sys.exit(int(data.get("code", 1)))


if __name__ == "__main__":
    main()
