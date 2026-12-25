#!/usr/bin/env python3
"""
Remote client wrapper for macOS Heptabase CLI over SSH RemoteForward (127.0.0.1:21219).
- Bypasses http_proxy / https_proxy explicitly so localhost never hits corporate proxy.
- Authenticates with 600-perm bearer token stored in GPFS tool/agy/.
- Automatically forwards piped stdin, stages local input files (-f/--content-file,
  --input, and `file import <path>`), and returns output files/screenshots
  (-o/--output, --output-dir, or auto-detected PNG/JPG/SVG paths) back to this machine.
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
DEFAULT_OUT_DIR = "/tmp/heptabase-bridge-out"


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


def detect_output_args(argv):
    outputs = []
    is_dir_cmd = "preview-interactive-cards" in argv
    out_flags = {"-o", "--output", "--output-dir"}
    eq_prefixes = ("--output=", "--output-dir=")

    def add_out(arg_index, prefix, path_str, force_dir=False):
        if not path_str or path_str == "-":
            return
        expanded = os.path.abspath(os.path.expanduser(path_str))
        is_dir = force_dir or is_dir_cmd or path_str.endswith("/") or os.path.isdir(expanded)
        outputs.append({
            "arg_index": arg_index,
            "prefix": prefix,
            "remote_path": expanded,
            "is_dir": is_dir,
        })

    i = 0
    while i < len(argv):
        a = argv[i]
        if a in out_flags and i + 1 < len(argv):
            add_out(i + 1, "", argv[i + 1], force_dir=(a == "--output-dir"))
            i += 2
            continue
        matched_eq = False
        for pref in eq_prefixes:
            if a.startswith(pref):
                add_out(i, pref, a[len(pref):], force_dir=(pref == "--output-dir="))
                matched_eq = True
                break
        if matched_eq:
            i += 1
            continue
        i += 1

    return outputs


def materialize_returned_files(returned_files):
    """Write returned files from macOS bridge to local paths and build path rewrite pairs."""
    rewrites = []
    if not returned_files:
        return rewrites
    pid = os.getpid()
    for idx, item in enumerate(returned_files):
        data_b64 = item.get("data_b64")
        if not data_b64:
            continue
        raw = base64.b64decode(data_b64)
        remote_path = item.get("remote_path")
        if remote_path:
            dst = os.path.abspath(os.path.expanduser(remote_path))
        else:
            os.makedirs(DEFAULT_OUT_DIR, exist_ok=True)
            safe_name = os.path.basename(item.get("name") or f"out_{idx}.bin").replace("\0", "")
            dst = os.path.join(DEFAULT_OUT_DIR, f"{pid}_{idx}_{safe_name}")
        parent = os.path.dirname(dst)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(dst, "wb") as f:
            f.write(raw)
        for mac_key in (item.get("mac_path"), item.get("mac_realpath")):
            if mac_key and mac_key != dst:
                rewrites.append((mac_key, dst))
    return rewrites


def apply_rewrites(raw_bytes: bytes, rewrites) -> bytes:
    if not raw_bytes or not rewrites:
        return raw_bytes
    try:
        txt = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return raw_bytes
    for old, new in rewrites:
        txt = txt.replace(old, new)
    return txt.encode("utf-8")


def main():
    token = load_token()
    argv = sys.argv[1:]
    staged_files = stage_file_args(argv)
    requested_outputs = detect_output_args(argv)

    stdin_b64 = None
    if not sys.stdin.isatty():
        stdin_bytes = sys.stdin.buffer.read()
        if stdin_bytes:
            stdin_b64 = base64.b64encode(stdin_bytes).decode("ascii")

    payload = json.dumps({
        "argv": argv,
        "stdin_b64": stdin_b64,
        "files": staged_files,
        "outputs": requested_outputs,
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

    rewrites = materialize_returned_files(data.get("returned_files") or [])

    if data.get("stdout_b64"):
        out_bytes = apply_rewrites(base64.b64decode(data["stdout_b64"]), rewrites)
        sys.stdout.buffer.write(out_bytes)
        sys.stdout.buffer.flush()
    if data.get("stderr_b64"):
        err_bytes = apply_rewrites(base64.b64decode(data["stderr_b64"]), rewrites)
        sys.stderr.buffer.write(err_bytes)
        sys.stderr.buffer.flush()
    sys.exit(int(data.get("code", 1)))


if __name__ == "__main__":
    main()
