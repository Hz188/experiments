#!/usr/bin/env python3
"""
Local authenticated HTTP bridge for /usr/local/bin/heptabase.
Listens ONLY on 127.0.0.1:21219 so an SSH RemoteForward from remote machines can invoke
the macOS Heptabase CLI safely with token auth, stdin forwarding, input file staging,
and output file/image return (e.g. `heptabase whiteboard screenshot -o ...`).
"""

import base64
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT = int(os.environ.get("HEPTABASE_BRIDGE_PORT", "21219"))
HEPTABASE_BIN = "/usr/local/bin/heptabase"
CONFIG_DIR = os.path.expanduser("~/.config/heptabase-bridge")
TOKEN_PATH = os.path.join(CONFIG_DIR, "token")
MAX_BODY_BYTES = 64 * 1024 * 1024  # 64 MB
MAX_RETURN_TOTAL_BYTES = 48 * 1024 * 1024  # 48 MB
EXEC_TIMEOUT_SEC = 120

MEDIA_PATH_RE = re.compile(
    r"(/(?:var/folders|tmp|private/tmp|private/var/folders|Users)/[^\s\"'<>|]+?\.(?:png|jpg|jpeg|webp|svg))",
    re.IGNORECASE,
)


def ensure_token() -> str:
    os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)
    os.chmod(CONFIG_DIR, 0o700)
    if os.path.isfile(TOKEN_PATH):
        token = open(TOKEN_PATH, "r", encoding="utf-8").read().strip()
        if len(token) >= 32:
            os.chmod(TOKEN_PATH, 0o600)
            return token
    token = secrets.token_hex(32)
    fd = os.open(TOKEN_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(token + "\n")
    os.chmod(TOKEN_PATH, 0o600)
    return token


EXPECTED_TOKEN = ensure_token()


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write(f"[heptabase-bridge] {self.address_string()} - {fmt % args}\n")
        sys.stderr.flush()

    def _check_auth(self) -> bool:
        got = self.headers.get("X-Bridge-Token", "")
        if not got or not hmac.compare_digest(got, EXPECTED_TOKEN):
            self._send_json(401, {"error": "unauthorized"})
            return False
        return True

    def _send_json(self, status: int, obj: dict):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if not self._check_auth():
            return
        if self.path == "/health":
            self._send_json(200, {"ok": True, "bin": os.path.isfile(HEPTABASE_BIN), "outputs": True})
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self):
        if not self._check_auth():
            return
        if self.path != "/exec":
            self._send_json(404, {"error": "not_found"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "invalid_content_length"})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(413, {"error": "payload_too_large_or_empty"})
            return

        try:
            body = self.rfile.read(length)
            req = json.loads(body.decode("utf-8"))
        except Exception as e:
            self._send_json(400, {"error": f"bad_json: {e}"})
            return

        argv = req.get("argv")
        if not isinstance(argv, list) or not all(isinstance(x, str) for x in argv):
            self._send_json(400, {"error": "argv must be a list of strings"})
            return

        stdin_bytes = None
        if req.get("stdin_b64") is not None:
            try:
                stdin_bytes = base64.b64decode(req["stdin_b64"])
            except Exception as e:
                self._send_json(400, {"error": f"bad_stdin_b64: {e}"})
                return

        staged_files = req.get("files") or []
        if not isinstance(staged_files, list):
            self._send_json(400, {"error": "files must be a list"})
            return

        requested_outputs = req.get("outputs") or []
        if not isinstance(requested_outputs, list):
            self._send_json(400, {"error": "outputs must be a list"})
            return

        run_argv = list(argv)
        need_tmp = bool(staged_files or requested_outputs)
        tmp_dir_ctx = tempfile.TemporaryDirectory(prefix="hb-bridge-") if need_tmp else None
        output_targets = []
        try:
            if tmp_dir_ctx is not None:
                tmp_dir = tmp_dir_ctx.name
                os.chmod(tmp_dir, 0o700)

                # 1. Stage input files (remote -> macOS)
                for idx, item in enumerate(staged_files):
                    arg_idx = item.get("arg_index")
                    prefix = item.get("prefix", "")
                    raw_name = item.get("name") or f"file_{idx}"
                    safe_name = os.path.basename(raw_name).replace("\0", "") or f"file_{idx}"
                    if not isinstance(arg_idx, int) or arg_idx < 0 or arg_idx >= len(run_argv):
                        self._send_json(400, {"error": "invalid file arg_index"})
                        return
                    data = base64.b64decode(item.get("data_b64", ""))
                    sub = os.path.join(tmp_dir, f"in_{idx}")
                    os.makedirs(sub, mode=0o700, exist_ok=True)
                    dst = os.path.join(sub, safe_name)
                    with open(dst, "wb") as f:
                        f.write(data)
                    os.chmod(dst, 0o600)
                    run_argv[arg_idx] = f"{prefix}{dst}"

                # 2. Redirect output paths (macOS -> remote)
                for idx, item in enumerate(requested_outputs):
                    arg_idx = item.get("arg_index")
                    prefix = item.get("prefix", "")
                    remote_path = item.get("remote_path") or ""
                    is_dir = bool(item.get("is_dir", False))
                    if not isinstance(arg_idx, int) or arg_idx < 0 or arg_idx >= len(run_argv):
                        self._send_json(400, {"error": "invalid output arg_index"})
                        return
                    sub = os.path.join(tmp_dir, f"out_{idx}")
                    os.makedirs(sub, mode=0o700, exist_ok=True)
                    if is_dir:
                        mac_target = sub
                    else:
                        safe_name = os.path.basename(remote_path).replace("\0", "") or f"output_{idx}.bin"
                        mac_target = os.path.join(sub, safe_name)
                    run_argv[arg_idx] = f"{prefix}{mac_target}"
                    output_targets.append({
                        "mac_target": mac_target,
                        "remote_path": remote_path,
                        "is_dir": is_dir,
                    })

            env = os.environ.copy()
            env["PATH"] = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            proc = subprocess.run(
                [HEPTABASE_BIN, *run_argv],
                input=stdin_bytes,
                capture_output=True,
                timeout=EXEC_TIMEOUT_SEC,
                env=env,
            )

            # 3. Collect output files & auto-detected media files to return to remote client
            returned_files = []
            returned_mac_paths = set()
            total_bytes = 0

            def add_return_file(mac_file: str, remote_dest):
                nonlocal total_bytes
                real_p = os.path.realpath(mac_file)
                if real_p in returned_mac_paths or not os.path.isfile(mac_file):
                    return
                sz = os.path.getsize(mac_file)
                if sz <= 0 or total_bytes + sz > MAX_RETURN_TOTAL_BYTES:
                    return
                with open(mac_file, "rb") as f:
                    raw_bytes = f.read()
                total_bytes += sz
                returned_mac_paths.add(real_p)
                returned_mac_paths.add(mac_file)
                returned_files.append({
                    "mac_path": mac_file,
                    "mac_realpath": real_p,
                    "remote_path": remote_dest,
                    "name": os.path.basename(mac_file),
                    "data_b64": base64.b64encode(raw_bytes).decode("ascii"),
                })

            for ot in output_targets:
                mt = ot["mac_target"]
                rp = ot["remote_path"]
                if os.path.isfile(mt):
                    add_return_file(mt, rp)
                elif os.path.isdir(mt):
                    for dp, _, fns in os.walk(mt):
                        for fn in sorted(fns):
                            full = os.path.join(dp, fn)
                            rel = os.path.relpath(full, mt)
                            add_return_file(full, os.path.join(rp, rel) if rp else None)

            # Auto-detect generated PNG/JPG/SVG paths printed in stdout (e.g. screenshot without -o)
            stdout_text = proc.stdout.decode("utf-8", "replace")
            for m in MEDIA_PATH_RE.finditer(stdout_text):
                cand = m.group(1)
                if os.path.isfile(cand):
                    add_return_file(cand, None)

            self._send_json(200, {
                "code": proc.returncode,
                "stdout_b64": base64.b64encode(proc.stdout).decode("ascii"),
                "stderr_b64": base64.b64encode(proc.stderr).decode("ascii"),
                "returned_files": returned_files,
            })
        except subprocess.TimeoutExpired:
            self._send_json(504, {"error": f"heptabase CLI timed out after {EXEC_TIMEOUT_SEC}s"})
        except FileNotFoundError:
            self._send_json(500, {"error": f"{HEPTABASE_BIN} not found on macOS"})
        except Exception as e:
            self._send_json(500, {"error": str(e)})
        finally:
            if tmp_dir_ctx is not None:
                tmp_dir_ctx.cleanup()


def main():
    ThreadingHTTPServer.allow_reuse_address = True
    srv = ThreadingHTTPServer((HOST, PORT), BridgeHandler)
    sys.stderr.write(f"[heptabase-bridge] listening on http://{HOST}:{PORT}\n")
    sys.stderr.flush()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
