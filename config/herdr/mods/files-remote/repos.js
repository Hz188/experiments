// Shared fast Git repository & submodule discovery, status scanning, and iDev helper
// Used by both changes-remote and files-remote; runtime cache shared via globalThis.
import { spaces, panes, focused, machines, home, exec, notify, checking } from "herdr";

export const IDEV_BIN = "/Applications/iDev.app/Contents/Resources/app/bin/idev";
const SHARE_PREFIX = "/data/shared-alt/";
const GPFS2_PREFIX = "/data/shared/";

export const repoCache = (globalThis[Symbol.for("herdr.workspaceRepos.v2")] ??= new Map());
export const statusCache = (globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map());

export function basename(p) {
  return p ? p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p : "";
}

export function dirname(p) {
  if (!p) return "/";
  const clean = p.replace(/[\\/]+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx <= 0 ? "/" : clean.slice(0, idx);
}

export function under(root, rel) {
  return `${root.endsWith("/") ? root : root + "/"}${rel}`;
}

export function normalizeRemoteAlias(path) {
  if (!path) return path;
  return path.startsWith(SHARE_PREFIX) ? GPFS2_PREFIX + path.slice(SHARE_PREFIX.length) : path;
}

export function shortRepoLabel(path) {
  if (!path) return "";
  const parts = path.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length <= 1) return parts[0] || path;
  const last = parts[parts.length - 1];
  const prev = parts[parts.length - 2];
  if ((prev === "third_party" || prev === "3rdparty") && parts.length >= 3) {
    return `${parts[parts.length - 3]} / ${last}`;
  }
  return `${prev} / ${last}`;
}

export function baseLocation() {
  const space = spaces().find(s => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null
    ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
    : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}

export function connectedRemotes() {
  const avail = new Set(machines().filter(m => m.name && m.layout !== "unavailable").map(m => m.name));
  const out = [];
  for (const s of spaces()) {
    if (s.machine && avail.has(s.machine) && !out.includes(s.machine)) out.push(s.machine);
  }
  for (const name of avail) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

export function remoteRootsFor(machine) {
  const dirs = [];
  const add = d => { if (d && d.startsWith("/") && !dirs.includes(d)) dirs.push(d); };
  const prefix = `${machine}/`;
  for (const p of panes()) if (p.pane?.startsWith(prefix) && p.cwd) add(p.cwd);
  for (const s of spaces()) if (s.machine === machine && s.folder) add(s.folder);
  return dirs;
}

function sshRemoteAuthorityEncoded(host) {
  const json = JSON.stringify({ hostName: host });
  const utf8 = encodeURIComponent(json).replace(/%([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  let hex = "";
  for (let i = 0; i < utf8.length; i++) {
    hex += utf8.charCodeAt(i).toString(16).padStart(2, "0");
  }
  return `ssh-remote%2B${hex}`;
}

function encodeUriPath(path) {
  return path.split("/").map(seg => encodeURIComponent(seg)).join("/");
}

export async function openInIDev({ folder, file, line, on }) {
  if (!folder && !file) return;
  let targetFolder = folder;
  if (file) {
    const parent = dirname(file);
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: parent, on: on ?? null, timeout: 4000 }).catch(() => null);
    targetFolder = top?.code === 0 && top.stdout.trim() ? top.stdout.trim() : (folder || parent);
  }
  notify({ title: "正在用 iDev 打开", body: targetFolder || file, level: "info", timeout: 2500 });
  const pyArgs = ["/Users/<YOUR_USER>/.hammerspoon/open_in_idev.py", "--direct"];
  if (on) pyArgs.push("--on", on);
  if (targetFolder) pyArgs.push("--folder", targetFolder);
  if (file) pyArgs.push("--file", file);
  if (line) pyArgs.push("--line", String(line));
  try {
    const r = await exec("/usr/bin/python3", pyArgs, { on: null, timeout: 12000 });
    if (r.code !== 0) {
      notify({ title: "iDev 打开失败", body: (r.stderr || r.stdout || `exit ${r.code}`).trim(), level: "error", timeout: 4000 });
      return;
    }
    try {
      const parsed = JSON.parse((r.stdout || "").trim());
      if (!parsed.ok) {
        notify({ title: "iDev 打开失败", body: parsed.error || "未知错误", level: "error", timeout: 4000 });
      }
    } catch {}
  } catch (e) {
    notify({ title: "无法启动 iDev", body: String(e), level: "error", timeout: 4000 });
  }
}

// Pure Python 3 fast repo + recursive submodule discovery + parallel status summary (~100ms for 37 repos on GPFS)
const DISCOVER_PY = `
import json, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

bases = [b for b in sys.argv[1:] if b and os.path.isdir(b)]
SKIP_TOP = {
    ".git", ".pytest_cache", ".ruff_cache", "node_modules", "__pycache__",
    "output", "outputs", "log", "logs", "build", "dist", "venv", ".venv",
    "pyenv", "tool", "H_gpfs", "backup", "doc", "scripts", "image", "visual",
}
NESTED_HOLDERS = ("third_party", "3rdparty", "external", "deps", "submodules", "packages")
NOISE_UNTRACKED = {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".cache", "node_modules"}

def find_outer_git(p):
    cur = os.path.abspath(p)
    outer = None
    while True:
        if os.path.exists(os.path.join(cur, ".git")):
            outer = cur
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return outer

def parse_gitmodules(repo_dir):
    gm = os.path.join(repo_dir, ".gitmodules")
    out = []
    if not os.path.isfile(gm):
        return out
    try:
        with open(gm, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                s = line.strip()
                if s.startswith("path") and "=" in s:
                    k, v = s.split("=", 1)
                    if k.strip() == "path":
                        val = v.strip()
                        if val:
                            out.append(val)
    except OSError:
        pass
    return out

def read_branch(repo_dir):
    g = os.path.join(repo_dir, ".git")
    try:
        if os.path.isfile(g):
            line = open(g, "r", encoding="utf-8", errors="ignore").readline().strip()
            if line.startswith("gitdir:"):
                gd = line[7:].strip()
                g = gd if os.path.isabs(gd) else os.path.normpath(os.path.join(repo_dir, gd))
        head = os.path.join(g, "HEAD")
        if os.path.isfile(head):
            s = open(head, "r", encoding="utf-8", errors="ignore").readline().strip()
            if s.startswith("ref: refs/heads/"):
                return (s[16:], False)
            return (s[:8], True)
    except OSError:
        pass
    return ("", True)

MAX_REPOS = 120
seen = set()
repos = []

def scan_repo(repo_dir, root_base, depth=0, parent=None, max_depth=6):
    if len(repos) >= MAX_REPOS:
        return
    real = os.path.realpath(repo_dir)
    if real in seen:
        return
    seen.add(real)
    br, detached = read_branch(repo_dir)
    is_sub = os.path.isfile(os.path.join(repo_dir, ".git"))
    rel = os.path.relpath(repo_dir, root_base)
    if rel == ".":
        rel = os.path.basename(repo_dir.rstrip("/")) or repo_dir
    repos.append({
        "path": repo_dir,
        "real": real,
        "base": root_base,
        "rel": rel,
        "name": os.path.basename(repo_dir.rstrip("/")) or repo_dir,
        "depth": depth,
        "parent": parent,
        "branch": br,
        "detached": detached,
        "isSub": is_sub,
    })
    if depth >= max_depth:
        return
    for sp in parse_gitmodules(repo_dir):
        sub = os.path.normpath(os.path.join(repo_dir, sp))
        if os.path.exists(os.path.join(sub, ".git")):
            scan_repo(sub, root_base, depth + 1, repo_dir, max_depth)
    for holder in NESTED_HOLDERS:
        hp = os.path.join(repo_dir, holder)
        if not os.path.isdir(hp) or os.path.islink(hp):
            continue
        try:
            for name in sorted(os.listdir(hp)):
                p = os.path.join(hp, name)
                if not os.path.islink(p) and os.path.isdir(p) and os.path.exists(os.path.join(p, ".git")):
                    scan_repo(p, root_base, depth + 1, repo_dir, max_depth)
        except OSError:
            pass

for b in bases:
    b = os.path.abspath(b)
    outer = find_outer_git(b)
    if outer:
        root_base = os.path.dirname(outer)
        scan_repo(outer, root_base, 0, None, 6)
        continue
    try:
        names = sorted(os.listdir(b))
    except OSError:
        names = []
    top_git = []
    for name in names:
        if name in SKIP_TOP or name.startswith(".") or name.startswith("archive") or name.endswith("_bak"):
            continue
        d1 = os.path.join(b, name)
        if os.path.islink(d1) or not os.path.isdir(d1):
            continue
        if os.path.exists(os.path.join(d1, ".git")):
            top_git.append(d1)
        else:
            try:
                for subn in sorted(os.listdir(d1)):
                    if subn in SKIP_TOP or subn.startswith("."):
                        continue
                    d2 = os.path.join(d1, subn)
                    if not os.path.islink(d2) and os.path.isdir(d2) and os.path.exists(os.path.join(d2, ".git")):
                        top_git.append(d2)
            except OSError:
                pass
    sub_depth = 6 if len(top_git) <= 2 else 1
    for gdir in top_git:
        scan_repo(gdir, b, 0, None, sub_depth)

def check_repo(item):
    p = item["path"]
    dirty_files = 0
    dirty_subs = 0
    try:
        r = subprocess.run(
            ["git", "-C", p, "--no-optional-locks", "-c", "core.fsmonitor=false",
             "status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=dirty", "--untracked-files=normal"],
            capture_output=True, timeout=6
        )
        if r.returncode == 0 and r.stdout:
            subs = set(parse_gitmodules(p))
            for entry in r.stdout.decode("utf-8", "replace").split("\\0"):
                if not entry:
                    continue
                xy = entry[:2]
                relp = entry[3:]
                clean = relp.rstrip("/")
                if clean in subs:
                    dirty_subs += 1
                elif xy == "??" and relp.endswith("/"):
                    full = os.path.join(p, clean)
                    if os.path.exists(os.path.join(full, ".git")):
                        dirty_subs += 1
                    elif os.path.basename(clean) in NOISE_UNTRACKED:
                        continue
                    else:
                        # Count non-empty untracked dir as at least 1
                        try:
                            if any(True for _ in os.scandir(full)):
                                dirty_files += 1
                        except OSError:
                            pass
                else:
                    dirty_files += 1
    except Exception:
        pass
    item["dirtyFiles"] = dirty_files
    item["dirtySubs"] = dirty_subs
    item["childDirty"] = 0
    return item

if repos:
    with ThreadPoolExecutor(max_workers=min(8, len(repos))) as ex:
        repos = list(ex.map(check_repo, repos))

# Propagate childDirty up parent pointers so superprojects indicate dirty descendants
by_path = {r["path"]: r for r in repos}
for r in repos:
    if r["dirtyFiles"] > 0:
        cur = r["parent"]
        while cur and cur in by_path:
            by_path[cur]["childDirty"] += 1
            cur = by_path[cur]["parent"]

for r in repos:
    r.pop("real", None)

print(json.dumps({"repos": repos}, ensure_ascii=False))
`;

// Fast single-repo or multi-repo full status scanner (handles submodules + smart untracked dir expansion + numstat)
const FULL_STATUS_PY = `
import json, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

repo_paths = [p for p in sys.argv[1:] if p and os.path.isdir(p)]
SKIP_NOISE_DIRS = {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".cache", "node_modules"}
COLLAPSE_DIRS = {"log", "logs", "output", "outputs", "wandb", "tensorboard", "tb_logs"}
MAX_PER_DIR = 80
MAX_EXPANDED = 400

def parse_gitmodules(repo_dir):
    gm = os.path.join(repo_dir, ".gitmodules")
    out = set()
    if not os.path.isfile(gm):
        return out
    try:
        with open(gm, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                s = line.strip()
                if s.startswith("path") and "=" in s:
                    k, v = s.split("=", 1)
                    if k.strip() == "path" and v.strip():
                        out.add(v.strip().rstrip("/"))
    except OSError:
        pass
    return out

def inspect_repo(root):
    read = ["git", "-C", root, "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"]
    st = subprocess.run(
        read + ["status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=dirty", "--untracked-files=normal"],
        capture_output=True, timeout=15
    )
    if st.returncode != 0:
        return {"root": root, "error": st.stderr.decode("utf-8", "replace").strip() or "git status failed", "files": []}

    br = subprocess.run(read + ["rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True, timeout=5)
    branch = br.stdout.strip() if br.returncode == 0 else ""

    entries = [e for e in st.stdout.decode("utf-8", "replace").split("\\0") if e]
    tracked = any(not e.startswith("??") for e in entries)
    has_head = False
    if tracked:
        hh = subprocess.run(read + ["rev-parse", "--verify", "HEAD"], capture_output=True, timeout=5)
        has_head = hh.returncode == 0

    stats = {}
    if tracked:
        cmds = [read + ["diff", "HEAD", "--numstat", "-z", "--no-renames", "--ignore-submodules=dirty"]] if has_head else [
            read + ["diff", "--cached", "--numstat", "-z", "--no-renames", "--ignore-submodules=dirty"],
            read + ["diff", "--numstat", "-z", "--no-renames", "--ignore-submodules=dirty"],
        ]
        for cmd in cmds:
            r = subprocess.run(cmd, capture_output=True, timeout=15)
            if r.returncode == 0:
                for row in r.stdout.decode("utf-8", "replace").split("\\0"):
                    parts = row.split("\\t")
                    if len(parts) < 3:
                        continue
                    a, d = parts[0], parts[1]
                    p = "\\t".join(parts[2:])
                    old = stats.get(p, {"add": 0, "del": 0, "binary": False})
                    stats[p] = {
                        "add": old["add"] + (int(a) if a.isdigit() else 0),
                        "del": old["del"] + (int(d) if d.isdigit() else 0),
                        "binary": old["binary"] or a == "-",
                    }

    sub_paths = parse_gitmodules(root)
    files = []
    expanded_count = 0
    limited = len(entries) > 1000

    for entry in entries[:1000]:
        xy = entry[:2]
        relp = entry[3:]
        fresh = xy == "??"
        clean = relp.rstrip("/")

        if clean in sub_paths:
            files.append({
                "path": clean,
                "status": "S",
                "kind": "submodule",
                "fresh": False,
                "add": 0,
                "del": 0,
                "subPath": os.path.join(root, clean),
            })
            continue

        if fresh and relp.endswith("/"):
            full = os.path.join(root, clean)
            if os.path.exists(os.path.join(full, ".git")):
                files.append({
                    "path": clean,
                    "status": "S",
                    "kind": "nested_repo",
                    "fresh": True,
                    "add": 0,
                    "del": 0,
                    "subPath": full,
                })
                continue
            base_name = os.path.basename(clean)
            if base_name in SKIP_NOISE_DIRS:
                continue
            if base_name in COLLAPSE_DIRS:
                try:
                    n_items = sum(1 for _ in os.scandir(full))
                except OSError:
                    n_items = 0
                if n_items > 0:
                    files.append({
                        "path": relp,
                        "status": "A",
                        "kind": "dir_summary",
                        "fresh": True,
                        "add": 0,
                        "del": 0,
                        "count": n_items,
                    })
                continue
            # Expand real untracked folders (e.g. conf/experiment/perfsim_b/, model_config/...)
            dir_added = 0
            truncated_dir = False
            for dp, dns, fns in os.walk(full):
                # Do not walk into nested git repos or cache dirs
                if dp != full and os.path.exists(os.path.join(dp, ".git")):
                    dns[:] = []
                    continue
                dns[:] = sorted(d for d in dns if d not in SKIP_NOISE_DIRS and not os.path.islink(os.path.join(dp, d)))
                for fn in sorted(fns):
                    if fn.endswith(".pyc"):
                        continue
                    if dir_added >= MAX_PER_DIR or expanded_count >= MAX_EXPANDED:
                        truncated_dir = True
                        break
                    abs_f = os.path.join(dp, fn)
                    rel_f = os.path.relpath(abs_f, root)
                    files.append({
                        "path": rel_f,
                        "status": "A",
                        "kind": "file",
                        "fresh": True,
                        "add": 0,
                        "del": 0,
                    })
                    dir_added += 1
                    expanded_count += 1
                if truncated_dir:
                    break
            if truncated_dir:
                files.append({
                    "path": f"{clean}/ (more files…)",
                    "status": "A",
                    "kind": "dir_summary",
                    "fresh": True,
                    "add": 0,
                    "del": 0,
                })
            continue

        conflict = ("U" in xy) or xy in ("AA", "DD")
        s = "U" if conflict else ("D" if "D" in xy else ("A" if (fresh or "A" in xy) else "M"))
        st_info = stats.get(relp, {"add": 0, "del": 0, "binary": False})
        files.append({
            "path": relp,
            "status": s,
            "kind": "file",
            "fresh": fresh,
            "add": st_info["add"],
            "del": st_info["del"],
            "binary": st_info["binary"],
        })

    return {
        "root": root,
        "branch": branch,
        "hasHead": has_head,
        "files": files,
        "limited": limited,
        "error": None,
    }

with ThreadPoolExecutor(max_workers=min(6, max(1, len(repo_paths)))) as ex:
    results = list(ex.map(inspect_repo, repo_paths))

print(json.dumps({"results": results}, ensure_ascii=False))
`;

function withTimeout(promise, ms, cx, fallback = null) {
  if (!cx?.sleep) return promise;
  return Promise.race([
    promise,
    cx.sleep(ms).then(() => fallback),
  ]);
}

export async function discoverWorkspaceRepos({ cwd, on, force = false, cx = null }) {
  if (checking()) return { repos: [], error: null };
  const targets = [];
  const localHome = (() => { try { return home(); } catch { return ""; } })();
  if (cwd) {
    // Avoid slow 2-level scan of macOS home directory (~) when sitting on local ~ space
    const isLocalHome = !on && localHome && cwd.replace(/\/+$/, "") === localHome.replace(/\/+$/, "");
    if (!isLocalHome) {
      targets.push({ on: on ?? null, bases: [cwd] });
    }
  }
  if (!on) {
    // When sitting on local machine (e.g. Mac ~), also discover connected remote machines' repos
    for (const m of connectedRemotes()) {
      const roots = remoteRootsFor(m);
      if (roots.length) targets.push({ on: m, bases: roots });
    }
  }
  if (!targets.length) return { repos: [], error: null };

  const cacheKey = JSON.stringify(targets);
  const cached = repoCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < 90000) {
    return { repos: cached.repos, error: null };
  }

  const allRepos = [];
  const seen = new Set();
  let lastError = null;
  for (const t of targets) {
    let r = null;
    try {
      r = await withTimeout(
        exec("python3", ["-c", DISCOVER_PY, ...t.bases], { on: t.on, timeout: 10000 }),
        11000,
        cx,
        { code: -1, stdout: "", stderr: "扫描超时（11s）" }
      );
    } catch (e) {
      lastError = String(e);
      continue;
    }
    if (r?.code === 0 && r.stdout) {
      try {
        const parsed = JSON.parse(r.stdout);
        for (const repo of parsed.repos || []) {
          const k = `${t.on ?? ""}::${repo.path}`;
          if (seen.has(k)) continue;
          seen.add(k);
          allRepos.push({ ...repo, on: t.on ?? null });
        }
      } catch (e) {
        lastError = `JSON parse error: ${e}`;
      }
    } else if (r) {
      lastError = (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 160);
    }
  }

  if (allRepos.length || !lastError) {
    repoCache.set(cacheKey, { at: Date.now(), repos: allRepos });
  }
  return { repos: allRepos, error: allRepos.length ? null : lastError };
}

export async function fetchFullRepoStatuses(repoPaths, on, cx = null) {
  if (!repoPaths.length) return [];
  const r = await withTimeout(
    exec("python3", ["-c", FULL_STATUS_PY, ...repoPaths], { on: on ?? null, timeout: 15000 }),
    16000,
    cx,
    { code: -1, stdout: "", stderr: "git status 扫描超时（16s）" }
  );
  if (!r || r.code !== 0) {
    throw new Error((r?.stderr || r?.stdout || `exit ${r?.code}`).trim());
  }
  const parsed = JSON.parse(r.stdout || "{}");
  return parsed.results || [];
}

export function filterAndSortRepos(repos, { query = "", showAll = false }) {
  const q = (query || "").trim().toLowerCase();
  const isInteresting = r => r.dirtyFiles > 0 || r.dirtySubs > 0 || r.childDirty > 0 || !r.detached || r.depth === 0;
  let list = repos;
  if (q) {
    list = repos.filter(r =>
      r.name.toLowerCase().includes(q)
      || r.rel.toLowerCase().includes(q)
      || (r.branch || "").toLowerCase().includes(q)
      || (r.on || "").toLowerCase().includes(q)
    );
  } else if (!showAll) {
    const filtered = repos.filter(isInteresting);
    list = filtered.length ? filtered : repos;
  }
  return list;
}
