#!/usr/bin/env python3
"""Smart path extractor & iDev opener (local Mac + remote GPFS/remote-dev + line/col jump).

Reads selected text or clipboard from stdin, extracts a file/folder path + optional line/col,
resolves relative paths against active Herdr/iDev workspaces, reuses matching open remote iDev
windows (zero Touch ID / zero duplicate windows), and opens the exact file & line in iDev.
"""

import json
import os
import re
import subprocess
import sys
import urllib.parse

IDEV_BIN = "/Applications/iDev.app/Contents/Resources/app/bin/idev"
IDEV_STORAGE = os.path.expanduser("~/Library/Application Support/iDev/User/globalStorage/storage.json")
HERDR_APP_BIN = os.path.expanduser("~/.local/bin/herdr-app")
HC_BIN = os.path.expanduser("~/.local/bin/hc")

SHARE_PREFIX = "/data/shared-alt/"
GPFS2_PREFIX = "/data/shared/"
H_GPFS_PREFIX = "/data/shared-h/"
DEFAULT_REMOTE_MACHINE = "remote-dev"
IDEV_SSH_HOST = "remote-dev-ide"

TRIM_EDGES = "`'\"<([（【《「『“‘,;.)]>，。、；：！？）】》」』”’"
DELIM_RE = re.compile(r"[\s\"'`<>()\[\]{}，。、；：！？（）【】《》「」『』“”‘’]")


def to_gpfs2(p: str) -> str:
    if p.startswith(SHARE_PREFIX):
        return GPFS2_PREFIX + p[len(SHARE_PREFIX):]
    return p


def to_share(p: str) -> str:
    if p.startswith(GPFS2_PREFIX):
        return SHARE_PREFIX + p[len(GPFS2_PREFIX):]
    return p


def is_gpfs_path(p: str) -> bool:
    return p.startswith(SHARE_PREFIX) or p.startswith(GPFS2_PREFIX)


def gpfs_domain(p: str):
    """Classify path into 'b_gpfs', 'h_gpfs', or None."""
    if not p:
        return None
    s = p.rstrip("/") + "/"
    if s.startswith(SHARE_PREFIX) or s.startswith(GPFS2_PREFIX):
        return "b_gpfs"
    if s.startswith(H_GPFS_PREFIX):
        return "h_gpfs"
    return None


def encode_uri_path(path: str) -> str:
    return "/".join(urllib.parse.quote(seg, safe="") for seg in path.split("/"))


def ssh_remote_authority(host: str) -> str:
    raw = json.dumps({"hostName": host}, separators=(",", ":")).encode("utf-8").hex()
    return f"ssh-remote%2B{raw}"


def strip_coords(token: str):
    clean = token.strip().strip(TRIM_EDGES)
    line = None
    col = None

    # #L120C5 or #L120-L140
    m = re.match(r"^(.*)#L(\d+)(?:C(\d+))?(?:-L?\d+)?$", clean, re.I)
    if m and m.group(1):
        clean, line = m.group(1), int(m.group(2))
        col = int(m.group(3)) if m.group(3) else None
        return clean, line, col

    # :120:5 or :120-140 or :120
    m = re.match(r"^(.*?):(\d+)(?::(\d+)|-\d+)?$", clean)
    if m and m.group(1):
        clean, line = m.group(1), int(m.group(2))
        col = int(m.group(3)) if m.group(3) else None
        return clean, line, col

    # (120) or (120, 5)
    m = re.match(r"^(.*?)\((\d+)(?:,\s*(\d+))?\)$", clean)
    if m and m.group(1):
        clean, line = m.group(1), int(m.group(2))
        col = int(m.group(3)) if m.group(3) else None
        return clean, line, col

    return clean, line, col


def extract_candidate(raw_text: str):
    text = (raw_text or "").strip()
    if not text:
        return None

    # 1. Python traceback: File "/path/to/foo.py", line 120
    m = re.search(r'File\s+"([^"]+)"\s*,\s*line\s+(\d+)', text)
    if m:
        return {"path": m.group(1), "line": int(m.group(2)), "col": None, "host": None}

    # 2. Markdown link: [label](file:///path#L120) or [label](/path:120)
    m = re.search(r"\]\((file://[^)\s]+|/[^)\s]+)\)", text)
    if m:
        text = m.group(1)

    # 3. Handle hard-wrapped single path across multiple lines (no internal spaces)
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if 1 < len(lines) <= 4 and all(" " not in l for l in lines):
        joined = "".join(lines)
        if "/" in joined:
            text = joined

    # 4. Find best path-like token inside text
    tokens = []
    # Prefer explicit file://, host:/, bounded abs/~/./ path, then relative path, then bare filename.ext
    left_b = r"(?:^|(?<=[\s\"'`(<\[（【《「『“‘]))"
    for pat in (
        r"file://[^\s\"'`<>()\[\]{}，。；：！？（）【】]+",
        left_b + r"[a-zA-Z0-9._-]+:/[^\s\"'`<>()\[\]{}，。；：！？（）【】]+",
        left_b + r"(?:~|\.\.?)?/[^\s\"'`<>()\[\]{}，。；：！？（）【】]+",
        left_b + r"[a-zA-Z0-9._-]+(?:/[a-zA-Z0-9._@+\-\u4e00-\u9fff]+)+(?::\d+(?::\d+|-\d+)?|#L\d+(?:C\d+)?)?",
        left_b + r"[a-zA-Z0-9._\-\u4e00-\u9fff]+\.[a-zA-Z0-9]{1,8}(?::\d+(?::\d+|-\d+)?|#L\d+(?:C\d+)?)?",
    ):
        for mm in re.finditer(pat, text):
            tok = mm.group(0).strip(TRIM_EDGES)
            if tok and not re.match(r"^https?://", tok, re.I):
                tokens.append(tok)
        if tokens:
            break

    if not tokens:
        return None

    tok = tokens[0]
    host = None

    if tok.lower().startswith("file://"):
        rest = tok[7:]
        m = re.match(r"^([^/]*)(/.*)$", rest)
        if m:
            if m.group(1) and m.group(1).lower() != "localhost":
                host = m.group(1)
            tok = urllib.parse.unquote(m.group(2))
    else:
        m = re.match(r"^([a-zA-Z0-9._-]+):(/.*)$", tok)
        if m:
            host = m.group(1)
            tok = m.group(2)

    path, line, col = strip_coords(tok)
    if not path:
        return None

    # Also check trailing "line 120" or "第120行" if no line extracted yet
    if line is None:
        lm = re.search(r"(?:line\s+|第\s*)(\d+)", text, re.I)
        if lm:
            line = int(lm.group(1))

    return {"path": path, "line": line, "col": col, "host": host}


def get_open_idev_remote_windows():
    """Return list of open remote iDev windows: [{folderUri, netloc, authority, folderPath, isRemoteIDE}]."""
    out = []
    try:
        d = json.load(open(IDEV_STORAGE, "r", encoding="utf-8"))
        ws = d.get("windowsState", {})
        cands = []
        if ws.get("lastActiveWindow"):
            cands.append(ws["lastActiveWindow"])
        cands.extend(ws.get("openedWindows") or [])
        seen = set()
        for w in cands:
            folder = w.get("folder")
            auth = w.get("remoteAuthority")
            if not folder or not folder.startswith("vscode-remote://"):
                continue
            if folder in seen:
                continue
            seen.add(folder)
            u = urllib.parse.urlparse(folder)
            fpath = urllib.parse.unquote(u.path).rstrip("/")
            resolved_auth = auth or urllib.parse.unquote(u.netloc)
            out.append({
                "folderUri": folder,
                "netloc": u.netloc,
                "authority": resolved_auth,
                "folderPath": fpath,
                "isRemoteIDE": "example-internal-remote-remote_ide" in resolved_auth,
            })
    except Exception:
        pass
    return out


def classify_remote_ide_domains():
    """Infer each RemoteIDE authority's primary GPFS domain ('b_gpfs' vs 'h_gpfs') from workspace history."""
    counts = {}  # authority -> {"b_gpfs": n, "h_gpfs": m}
    try:
        d = json.load(open(IDEV_STORAGE, "r", encoding="utf-8"))
        pa = d.get("profileAssociations", {}).get("workspaces", {})
        for folder in pa.keys():
            if not isinstance(folder, str) or "example-internal-remote-remote_ide" not in folder:
                continue
            if not folder.startswith("vscode-remote://"):
                continue
            u = urllib.parse.urlparse(folder)
            auth = urllib.parse.unquote(u.netloc)
            dom = gpfs_domain(urllib.parse.unquote(u.path))
            if not dom:
                continue
            c = counts.setdefault(auth, {"b_gpfs": 0, "h_gpfs": 0})
            c[dom] += 1
    except Exception:
        pass
    domains = {}
    for auth, c in counts.items():
        if c["b_gpfs"] > c["h_gpfs"]:
            domains[auth] = "b_gpfs"
        elif c["h_gpfs"] > c["b_gpfs"]:
            domains[auth] = "h_gpfs"
        else:
            domains[auth] = "b_gpfs" if c["b_gpfs"] > 0 else None
    return domains


def get_preferred_remote_ide_window(open_windows, target_domain=None):
    """Return an active/open example-internal-remote-remote_ide window matching target_domain, or most recent from storage."""
    auth_domains = classify_remote_ide_domains() if target_domain else {}

    def matches_domain(w):
        if not target_domain:
            return True
        auth = w.get("authority") or ""
        inferred = auth_domains.get(auth)
        if inferred:
            return inferred == target_domain
        return gpfs_domain(w.get("folderPath") or "") == target_domain

    # 1. Prefer currently open RemoteIDE window whose container belongs to target_domain
    for w in open_windows:
        if w.get("isRemoteIDE") and matches_domain(w):
            return w

    # 2. Search iDev workspace history (most recent first) for an RemoteIDE container of target_domain
    try:
        d = json.load(open(IDEV_STORAGE, "r", encoding="utf-8"))
        pa = d.get("profileAssociations", {}).get("workspaces", {})
        for folder in reversed(list(pa.keys())):
            if not isinstance(folder, str) or "example-internal-remote-remote_ide" not in folder:
                continue
            if not folder.startswith("vscode-remote://"):
                continue
            u = urllib.parse.urlparse(folder)
            fpath = urllib.parse.unquote(u.path).rstrip("/")
            auth = urllib.parse.unquote(u.netloc)
            cand = {
                "folderUri": folder,
                "netloc": u.netloc,
                "authority": auth,
                "folderPath": fpath,
                "isRemoteIDE": True,
                "fromHistory": True,
            }
            if matches_domain(cand):
                return cand
    except Exception:
        pass

    # 3. Last resort: any open RemoteIDE window
    for w in open_windows:
        if w.get("isRemoteIDE"):
            return w
    return None


def get_herdr_active_dirs():
    """Return active remote/local directories from Herdr."""
    dirs = []
    try:
        r = subprocess.run([HERDR_APP_BIN, "ls"], capture_output=True, text=True, timeout=2)
        if r.returncode == 0 and r.stdout:
            data = json.loads(r.stdout)
            for sp in sorted(data.get("spaces") or [], key=lambda s: not s.get("active")):
                f = sp.get("folder")
                if f and f.startswith("/") and f not in dirs:
                    dirs.append(f)
    except Exception:
        pass
    try:
        r = subprocess.run([HC_BIN, "ls"], capture_output=True, text=True, timeout=2)
        if r.returncode == 0 and r.stdout:
            data = json.loads(r.stdout)
            for t in data.get("terminals") or []:
                c = t.get("cwd")
                if c and c.startswith("/root/") and c not in dirs:
                    dirs.append(c)
    except Exception:
        pass
    return dirs


def probe_remote_candidates(candidates, machine=DEFAULT_REMOTE_MACHINE):
    """Probe multiple paths on remote machine in one fast hc exec call. Returns (kind, abs_path, git_root)."""
    if not candidates:
        return None
    py = r"""
import json, os, subprocess, sys
for p in sys.argv[1:]:
    if os.path.isfile(p):
        d = os.path.dirname(p)
        g = subprocess.run(["git", "-C", d, "rev-parse", "--show-toplevel"], capture_output=True, text=True)
        root = g.stdout.strip() if g.returncode == 0 else d
        print(json.dumps({"kind": "f", "path": p, "root": root}))
        raise SystemExit(0)
    if os.path.isdir(p):
        print(json.dumps({"kind": "d", "path": p, "root": p}))
        raise SystemExit(0)
print("{}")
"""
    try:
        r = subprocess.run(
            [HC_BIN, "exec", "--on", machine, "--", "python3", "-c", py, *candidates],
            capture_output=True,
            text=True,
            timeout=6,
        )
        if r.returncode == 0 and r.stdout.strip():
            res = json.loads(r.stdout.strip())
            if res.get("kind") in ("f", "d"):
                return res
    except Exception:
        pass
    return None


def match_open_idev_window(remote_path: str, open_windows):
    """Find the most specific open iDev remote window covering remote_path (strongly prefers RemoteIDE)."""
    norm_target = to_gpfs2(remote_path).rstrip("/")
    best = None
    best_score = (-1, -1)
    for w in open_windows:
        norm_win = to_gpfs2(w["folderPath"]).rstrip("/")
        if norm_target == norm_win or norm_target.startswith(norm_win + "/"):
            score = (1 if w.get("isRemoteIDE") else 0, len(norm_win))
            if score > best_score:
                best = w
                best_score = score
    return best


def rewrite_path_for_window(abs_path: str, ref_win) -> str:
    """Align GPFS mount prefix with the reference iDev window (leaves non-GPFS2 paths untouched)."""
    if not ref_win:
        return to_gpfs2(abs_path)
    fp = ref_win.get("folderPath") or ""
    if fp.startswith(SHARE_PREFIX):
        return to_share(abs_path)
    if fp.startswith(GPFS2_PREFIX):
        return to_gpfs2(abs_path)
    return to_share(abs_path) if is_gpfs_path(abs_path) else abs_path


def open_local(abs_path: str, is_dir: bool, line, col):
    if is_dir:
        args = [IDEV_BIN, abs_path]
    else:
        loc = abs_path
        if line:
            loc = f"{abs_path}:{line}" + (f":{col}" if col else "")
            args = [IDEV_BIN, "-g", loc]
        else:
            args = [IDEV_BIN, abs_path]
    r = subprocess.run(args, capture_output=True, text=True, timeout=10)
    return r.returncode == 0, (r.stderr or r.stdout).strip()


def resolve_remote_target(abs_path: str, git_root: str, machine: str, open_windows):
    """Always open remote paths via the permanent remote-dev-ide SSH host (sees both B and H GPFS)."""
    ssh_host = IDEV_SSH_HOST if (not machine or machine == DEFAULT_REMOTE_MACHINE) else machine
    netloc = ssh_remote_authority(ssh_host)
    auth = f"ssh-remote+{ssh_host}"
    target_path = to_gpfs2(abs_path)
    folder_path = to_gpfs2(git_root)

    # Reuse an already-open remote-dev-ide window if it covers target_path
    best_win = None
    best_len = -1
    norm_target = target_path.rstrip("/")
    for w in open_windows:
        if w.get("netloc") != netloc:
            continue
        norm_win = to_gpfs2(w.get("folderPath") or "").rstrip("/")
        if norm_target == norm_win or norm_target.startswith(norm_win + "/"):
            if len(norm_win) > best_len:
                best_win = w
                best_len = len(norm_win)

    if best_win:
        return {
            "netloc": netloc,
            "authority": auth,
            "folder_uri": best_win["folderUri"],
            "target_path": target_path,
            "reused": True,
        }

    return {
        "netloc": netloc,
        "authority": auth,
        "folder_uri": f"vscode-remote://{netloc}{encode_uri_path(folder_path)}",
        "target_path": target_path,
        "reused": False,
    }


def open_remote(abs_path: str, is_dir: bool, git_root: str, line, col, machine: str, open_windows):
    resolved = resolve_remote_target(abs_path, git_root, machine, open_windows)
    target_path = resolved["target_path"]
    netloc = resolved["netloc"]
    folder_uri = resolved["folder_uri"]
    reused = resolved["reused"]

    if is_dir:
        dir_uri = f"vscode-remote://{netloc}{encode_uri_path(target_path)}"
        args = [IDEV_BIN, "--folder-uri", dir_uri]
    else:
        file_uri = f"vscode-remote://{netloc}{encode_uri_path(target_path)}"
        if line:
            file_uri = f"{file_uri}:{line}" + (f":{col}" if col else "")
            args = [IDEV_BIN, "--folder-uri", folder_uri, "--goto", "--file-uri", file_uri]
        else:
            args = [IDEV_BIN, "--folder-uri", folder_uri, "--file-uri", file_uri]

    r = subprocess.run(args, capture_output=True, text=True, timeout=10)
    return r.returncode == 0, (r.stderr or r.stdout).strip(), reused, target_path, resolved["authority"]


def run_direct(argv):
    """Direct mode for Herdr buttons: --direct [--on <machine>] [--folder <dir>] [--file <path>] [--line <n>]"""
    on = None
    folder = None
    file_path = None
    line = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--on" and i + 1 < len(argv):
            on = argv[i + 1] or None
            i += 2
        elif a == "--folder" and i + 1 < len(argv):
            folder = argv[i + 1] or None
            i += 2
        elif a == "--file" and i + 1 < len(argv):
            file_path = argv[i + 1] or None
            i += 2
        elif a == "--line" and i + 1 < len(argv):
            try:
                line = int(argv[i + 1])
            except ValueError:
                line = None
            i += 2
        else:
            i += 1

    target = file_path or folder
    if not target:
        print(json.dumps({"ok": False, "error": "missing --folder or --file"}, ensure_ascii=False))
        return

    is_dir = not bool(file_path)
    if not on:
        ok, msg = open_local(target, is_dir, line, None)
        print(json.dumps({"ok": ok, "mode": "local", "path": target, "error": None if ok else msg}, ensure_ascii=False))
        return

    open_windows = get_open_idev_remote_windows()
    git_root = folder or os.path.dirname(target)
    ok, msg, reused, opened_path, auth = open_remote(target, is_dir, git_root, line, None, on, open_windows)
    print(json.dumps({
        "ok": ok,
        "mode": "remote",
        "reusedWindow": reused,
        "windowAuth": auth,
        "path": opened_path,
        "error": None if ok else msg,
    }, ensure_ascii=False))


def main():
    if "--direct" in sys.argv:
        run_direct(sys.argv[1:])
        return
    dry_run = "--dry-run" in sys.argv
    raw = sys.stdin.read()
    cand = extract_candidate(raw)
    if not cand:
        print(json.dumps({"ok": False, "error": "剪贴板/选区中未识别到文件路径"}, ensure_ascii=False))
        return

    path = cand["path"]
    line = cand["line"]
    col = cand["col"]
    host = cand["host"]
    machine = host or DEFAULT_REMOTE_MACHINE

    # 1. Local path check (unless explicit remote host or /root/ Linux hint)
    remote_hint = bool(host) or path.startswith(("/root/", "/home/", "/srv/", "/mnt/", "/data/"))
    if not remote_hint and (path.startswith("/") or path.startswith("~")):
        local_p = os.path.expanduser(path)
        if os.path.exists(local_p):
            is_dir = os.path.isdir(local_p)
            label = os.path.basename(local_p.rstrip("/")) + (f":{line}" if line else "")
            if dry_run:
                print(json.dumps({"ok": True, "mode": "local", "path": local_p, "line": line, "label": label}, ensure_ascii=False))
                return
            ok, msg = open_local(local_p, is_dir, line, col)
            print(json.dumps({"ok": ok, "mode": "local", "label": label, "path": local_p, "error": None if ok else msg}, ensure_ascii=False))
            return

    open_windows = get_open_idev_remote_windows()

    # 2. Build remote candidates to probe on remote-dev
    remote_cands = []
    def add_cand(p):
        p = os.path.normpath(p)
        if p not in remote_cands:
            remote_cands.append(p)

    if path.startswith("/"):
        add_cand(to_gpfs2(path))
        add_cand(path)
    else:
        rel = path.lstrip("./")
        # Relative paths always prefer B/GB GPFS (primary SSOT workspace) over H GPFS (synced mirror)
        b_dirs = []
        other_dirs = []

        def push_base(d: str):
            norm = to_gpfs2(d)
            if norm.startswith(GPFS2_PREFIX):
                b_dirs.append(norm)
            else:
                other_dirs.append(norm)

        for d in get_herdr_active_dirs():
            if d.startswith("/root/"):
                push_base(d)
        for w in open_windows:
            if w["folderPath"].startswith("/root/"):
                push_base(w["folderPath"])
        for known in (
            "/data/shared/<USER>/my-project",
            "/data/shared/<USER>/my-project/my-repo",
            "/data/shared/<USER>/my-project/my-repo/third_party/sub-repo-a",
            "/data/shared/<USER>/my-project/my-repo/third_party/sub-repo-a/third_party/sub-repo-b",
            "/data/shared/<USER>/my-project/my-repo/third_party/PaPerf",
            "/data/shared/<USER>",
        ):
            b_dirs.append(known)

        seen_base = set()
        for b in b_dirs + other_dirs:
            if b in seen_base:
                continue
            seen_base.add(b)
            add_cand(os.path.join(b, rel))

    hit = probe_remote_candidates(remote_cands, machine=machine)

    # Fallback: check local home for relative path if remote miss
    if not hit and not path.startswith("/"):
        local_try = os.path.expanduser(os.path.join("~", path.lstrip("./")))
        if os.path.exists(local_try):
            is_dir = os.path.isdir(local_try)
            label = os.path.basename(local_try.rstrip("/")) + (f":{line}" if line else "")
            if dry_run:
                print(json.dumps({"ok": True, "mode": "local", "path": local_try, "line": line, "label": label}, ensure_ascii=False))
                return
            ok, msg = open_local(local_try, is_dir, line, col)
            print(json.dumps({"ok": ok, "mode": "local", "label": label, "path": local_try, "error": None if ok else msg}, ensure_ascii=False))
            return

    if not hit:
        print(json.dumps({"ok": False, "error": f"未找到文件: {path}"}, ensure_ascii=False))
        return

    abs_path = hit["path"]
    is_dir = hit["kind"] == "d"
    git_root = hit["root"]
    label = os.path.basename(abs_path.rstrip("/")) + (f":{line}" if line else "")

    if dry_run:
        resolved = resolve_remote_target(abs_path, git_root, machine, open_windows)
        print(json.dumps({
            "ok": True,
            "mode": "remote",
            "reusedWindow": resolved["reused"],
            "windowAuth": resolved["authority"],
            "path": resolved["target_path"],
            "line": line,
            "label": label,
        }, ensure_ascii=False))
        return

    ok, msg, reused, opened_path, auth = open_remote(abs_path, is_dir, git_root, line, col, machine, open_windows)
    print(json.dumps({
        "ok": ok,
        "mode": "remote",
        "reusedWindow": reused,
        "windowAuth": auth,
        "label": label,
        "path": opened_path,
        "error": None if ok else msg,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
