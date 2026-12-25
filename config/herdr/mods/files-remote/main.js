// Redesigned Files panel: repo/submodule quick switcher, submodule-aware & folder-propagated git marks,
// terminal Cmd+click file preview, and one-click Diff / iDev integration.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState } from "gpui-base";
import {
  exec,
  readTextFile,
  watchFolder,
  appHome,
  focused,
  panes,
  agents,
  theme,
  settings,
  window,
  props,
  shared,
  setShared,
  run,
  openOverlay,
  checking,
} from "herdr";
import {
  basename,
  dirname,
  under,
  baseLocation,
  connectedRemotes,
  normalizeRemoteAlias,
  openInIDev,
  discoverWorkspaceRepos,
  fetchFullRepoStatuses,
  filterAndSortRepos,
} from "./repos.js";

const LANG = {
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js",
  toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html",
  sh: "bash", zsh: "bash", bash: "bash",
  py: "python", md: "markdown",
  cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cu: "cpp", cuh: "cpp",
};
const PER_FOLDER = 500, TOTAL = 5000;
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"]);

const SEARCH_PATHS_PY = `
import json, os, sys, time

root = sys.argv[1]
query = sys.argv[2].strip().lower()
dirs_only = sys.argv[3] == "1"
limit = 60
max_depth = 9
deadline = time.monotonic() + 2.8

skip_dirs = {
    ".git", "node_modules", "__pycache__", ".pytest_cache", ".ruff_cache",
    ".mypy_cache", ".venv", "venv", "dist", ".cache", ".tox", ".eggs",
}
tokens = [tok for tok in query.replace("\\\\", "/").split() if tok]
if not tokens or not os.path.isdir(root):
    print(json.dumps({"items": [], "truncated": False}))
    raise SystemExit(0)

root_clean = root.rstrip("/") or "/"
root_depth = root_clean.count("/")
matches = []
truncated = False

for dirpath, dirnames, filenames in os.walk(root_clean, followlinks=False):
    if time.monotonic() > deadline:
        truncated = True
        break
    depth = dirpath.count("/") - root_depth
    # Prune noisy dirs & respect max depth
    dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs and (depth < max_depth))
    rel_dir = "" if dirpath == root_clean else dirpath[len(root_clean) + 1:]

    for d in dirnames:
        rel = f"{rel_dir}/{d}" if rel_dir else d
        low = rel.lower()
        if all(tok in low for tok in tokens):
            b_low = d.lower()
            score = (0 if b_low == tokens[-1] else (1 if tokens[-1] in b_low else 2), depth, len(rel))
            matches.append((score, {"rel": rel, "name": d, "dir": True}))
            if len(matches) >= limit * 3:
                truncated = True
                break
    if truncated:
        break

    if not dirs_only:
        for fn in filenames:
            rel = f"{rel_dir}/{fn}" if rel_dir else fn
            low = rel.lower()
            if all(tok in low for tok in tokens):
                b_low = fn.lower()
                score = (3 if b_low == tokens[-1] else (4 if tokens[-1] in b_low else 5), depth, len(rel))
                matches.append((score, {"rel": rel, "name": fn, "dir": False}))
                if len(matches) >= limit * 3:
                    truncated = True
                    break
    if truncated:
        break

matches.sort(key=lambda x: x[0])
print(json.dumps({"items": [m[1] for m in matches[:limit]], "truncated": truncated or len(matches) > limit}, ensure_ascii=False))
`;

const FETCH_IMG_PY = `
import hashlib, json, os, re, shutil, subprocess, sys, time

on_machine = sys.argv[1]
abs_path = sys.argv[2]
cache_dir = sys.argv[3]
os.makedirs(cache_dir, exist_ok=True)

ext = os.path.splitext(abs_path)[1].lower().lstrip(".") or "png"
h = hashlib.sha1(f"{on_machine}:{abs_path}:{int(time.time()//5)}".encode("utf-8")).hexdigest()[:12]
fname = f"img-{h}.{ext}"
dst = os.path.join(cache_dir, fname)

if on_machine:
    hc = os.path.expanduser("~/.local/bin/hc")
    r = subprocess.run([hc, "exec", "--on", on_machine, "--", "cat", abs_path], capture_output=True, timeout=15)
    if r.returncode != 0 or not r.stdout:
        print(json.dumps({"error": (r.stderr.decode("utf-8", "replace").strip() or "Failed to fetch remote image")}))
        raise SystemExit(0)
    if len(r.stdout) > 20 * 1024 * 1024:
        print(json.dumps({"error": "Image too large (> 20 MB)"}))
        raise SystemExit(0)
    with open(dst, "wb") as f:
        f.write(r.stdout)
else:
    if not os.path.isfile(abs_path):
        print(json.dumps({"error": "Image file not found"}))
        raise SystemExit(0)
    shutil.copyfile(abs_path, dst)

size = os.path.getsize(dst)
w, h_px = 0, 0
try:
    sr = subprocess.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", dst], capture_output=True, text=True, timeout=3)
    mw = re.search(r"pixelWidth:\\s*(\\d+)", sr.stdout)
    mh = re.search(r"pixelHeight:\\s*(\\d+)", sr.stdout)
    if mw: w = int(mw.group(1))
    if mh: h_px = int(mh.group(1))
except Exception:
    pass

# Keep only the 12 most recent cached previews
try:
    entries = sorted(
        [os.path.join(cache_dir, x) for x in os.listdir(cache_dir) if x.startswith("img-")],
        key=lambda p: os.path.getmtime(p),
        reverse=True,
    )
    for old in entries[12:]:
        try: os.remove(old)
        except OSError: pass
except OSError:
    pass

print(json.dumps({
    "relPath": f"data/preview-cache/{fname}",
    "absCache": dst,
    "bytes": size,
    "width": w,
    "height": h_px,
}))
`;

function formatBytes(b) {
  if (!b) return "";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function lineRange(text, lineNum, colNum) {
  if (!lineNum || lineNum < 1) return null;
  let start = 0, cur = 1;
  while (cur < lineNum) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) return null;
    start = nl + 1;
    cur++;
  }
  const nextNl = text.indexOf("\n", start);
  const end = nextNl === -1 ? text.length : nextNl;
  if (colNum && colNum > 1) {
    const c = Math.min(start + colNum - 1, end);
    return { start: c, end };
  }
  return { start, end };
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

function propagateMark(marks, absPath, rootPath, mark) {
  marks[absPath] = mark;
  const cleanRoot = (rootPath || "").replace(/\/+$/, "");
  let cur = dirname(absPath);
  while (cur && cur !== "/" && cur.length > cleanRoot.length && cur.startsWith(cleanRoot + "/")) {
    if (!marks[cur]) marks[cur] = "•";
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
}

export default class FilesRemote extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map();
    this.folders = new Set();
    this.pending = new Set();
    this.marks = {};
    this.repoByPath = new Map();
    this.dirOverride = null;
    this.linkFile = null;
    this.imgPreview = null;
    this.imgFullSize = false;
    this.panelWidth = 368;
    this.hoveredRow = null;
    this.previewToken = 0;
    this.pickerOpen = false;
    this.pickerShowAll = false;
    this.discovered = [];
    this.discovering = false;
    this.discoverSeq = 0;
    this.discoverStartedAt = 0;
    this.discoverError = null;
    this.discoveredKey = "";
    this.handle = cx.focus_handle();
    this.baseKey = JSON.stringify(baseLocation());

    this.pathText = "";
    this.pathInput = InputState.new({ placeholder: "搜索仓库/子模块，或粘贴路径回车" });
    this.pathInput.on("change", (_e, cx) => {
      this.pathText = this.pathInput.value();
      cx.notify();
    });
    this.pathInput.on("submit", (_e, cx) => this.applyTypedPath(cx));
    this.pathInput.on("focus", (_e, cx) => { this.typingPath = true; cx.notify(); });
    this.pathInput.on("blur", (_e, cx) => { this.typingPath = false; cx.notify(); });

    this.searchText = "";
    this.searchDirsOnly = false;
    this.searchResults = [];
    this.searching = false;
    this.searchTruncated = false;
    this.searchSeq = 0;
    this.searchTimer = null;
    this.typingSearch = false;
    this.searchInput = InputState.new({ placeholder: "搜索子目录 / 文件 (如 ppsim plan)" });
    this.searchInput.on("change", (_e, cx) => {
      this.searchText = this.searchInput.value();
      this.scheduleSearch(cx);
      cx.notify();
    });
    this.searchInput.on("submit", (_e, cx) => {
      if (this.searchResults.length) this.openSearchItem(this.searchResults[0], cx);
    });
    this.searchInput.on("focus", (_e, cx) => { this.typingSearch = true; cx.notify(); });
    this.searchInput.on("blur", (_e, cx) => { this.typingSearch = false; cx.notify(); });

    const req = shared("filesRemote.open");
    if (checking()) {
      this.lastOpenSeq = req?.seq ?? 0;
      return;
    }

    if (req?.seq && Date.now() - req.seq < 15000) {
      this.lastOpenSeq = 0;
      this.refresh(cx);
      this.openExternal(req, cx);
    } else {
      this.lastOpenSeq = req?.seq ?? 0;
      this.refresh(cx);
    }
    this.discoverRepos(cx, false);
    cx.timer.every(2000, cx => this.refreshIfDue(cx));
  }

  close() {
    this.context?.watch?.pending?.cancel();
    this.searchTimer?.cancel();
    this.code?.release();
    this.code = null;
    this.pathInput?.release();
    this.searchInput?.release();
  }

  clearSearch(cx) {
    this.searchTimer?.cancel();
    this.searchSeq++;
    this.searchText = "";
    this.searchResults = [];
    this.searching = false;
    this.searchTruncated = false;
    this.searchInput?.set_value("");
    if (cx) cx.notify();
  }

  scheduleSearch(cx) {
    this.searchTimer?.cancel();
    const q = (this.searchText || "").trim();
    if (!q) {
      this.searchSeq++;
      this.searchResults = [];
      this.searching = false;
      this.searchTruncated = false;
      return;
    }
    this.searching = true;
    this.searchTimer = cx.timer.after(240, cx => this.runSearch(cx));
  }

  runSearch(cx) {
    if (checking() || !this.root) return;
    const q = (this.searchText || "").trim();
    if (!q) return;
    const seq = ++this.searchSeq;
    const root = this.root;
    const on = this.on;
    const dirsOnly = this.searchDirsOnly ? "1" : "0";
    this.searching = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exec("python3", ["-c", SEARCH_PATHS_PY, root, q, dirsOnly], { on, timeout: 6000 });
        if (this.searchSeq !== seq) return;
        if (r.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout.trim() || "{}");
          this.searchResults = Array.isArray(parsed.items) ? parsed.items : [];
          this.searchTruncated = Boolean(parsed.truncated);
        } else {
          this.searchResults = [];
          this.searchTruncated = false;
        }
      } catch {
        if (this.searchSeq === seq) {
          this.searchResults = [];
          this.searchTruncated = false;
        }
      } finally {
        if (this.searchSeq === seq) {
          this.searching = false;
          cx.notify();
        }
      }
    });
  }

  openSearchItem(item, cx) {
    if (!item || !this.root) return;
    const abs = under(this.root, item.rel);
    if (item.dir) {
      this.clearSearch(null);
      this.selectRoot(abs, this.on, cx);
    } else {
      this.linkFile = { path: abs, on: this.on ?? null, line: null, column: null };
      this.loadPreview(abs, this.on ?? null, null, null, cx);
      cx.notify();
    }
  }

  effectiveLocation() {
    const base = baseLocation();
    if (this.dirOverride) {
      return { cwd: this.dirOverride.cwd, on: this.dirOverride.on, space: base.space, overridden: true };
    }
    return { ...base, overridden: false };
  }

  effectiveKey() {
    const loc = this.effectiveLocation();
    return JSON.stringify([loc.cwd, loc.on, loc.space, loc.overridden]);
  }

  selectRoot(cwd, on, cx) {
    this.linkFile = null;
    this.show(null);
    this.pickerOpen = false;
    this.dirOverride = { cwd, on: on ?? null };
    this.refresh(cx, true);
    cx.notify();
  }

  applyTypedPath(cx) {
    let raw = (this.pathText || "").trim().replace(/^[`'"]+|[`'"]+$/g, "");
    if (!raw) return;
    const looksLikePath = raw.startsWith("/") || /^[a-zA-Z0-9._-]+:\//.test(raw);
    if (!looksLikePath) {
      const matches = filterAndSortRepos(this.discovered, { query: raw, showAll: true });
      if (matches.length) {
        this.pathText = "";
        this.pathInput.set_value("");
        this.selectRoot(matches[0].path, matches[0].on, cx);
      }
      return;
    }
    let on = null;
    const remotes = connectedRemotes();
    const prefixMatch = raw.match(/^([a-zA-Z0-9._-]+):(\/.*)$/);
    if (prefixMatch && remotes.includes(prefixMatch[1])) {
      on = prefixMatch[1];
      raw = prefixMatch[2];
    } else if (/^\/(root|home|srv|mnt|data)\//.test(raw) && remotes.length) {
      on = remotes[0];
    }
    if (on) raw = normalizeRemoteAlias(raw);
    this.pathText = "";
    this.pathInput.set_value("");
    this.selectRoot(raw, on, cx);
  }

  discoverRepos(cx, force = false, fromRender = false) {
    if (checking()) return;
    const base = baseLocation();
    const key = JSON.stringify([base.cwd, base.on]);
    const stale = this.discovering && (Date.now() - this.discoverStartedAt > 12000);
    if (!force && this.discovering && !stale && this.discoverPendingKey === key) return;
    if (!force && this.discoveredKey === key && this.discovered.length) return;
    const seq = ++this.discoverSeq;
    this.discovering = true;
    this.discoverStartedAt = Date.now();
    this.discoverPendingKey = key;
    this.discoverError = null;
    if (!fromRender) cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await discoverWorkspaceRepos({ cwd: base.cwd, on: base.on, force, cx });
        if (this.discoverSeq !== seq) return;
        this.discovered = res?.repos || [];
        this.discoverError = res?.error || null;
        this.discoveredKey = key;
        this.rebuildRepoMap();
        this.applyRepoMarksToTree();
      } catch (e) {
        if (this.discoverSeq === seq) this.discoverError = String(e);
      } finally {
        if (this.discoverSeq === seq) {
          this.discovering = false;
          cx.notify();
        }
      }
    });
  }

  rebuildRepoMap() {
    const map = new Map();
    for (const r of this.discovered) {
      if (r.on === this.on) map.set(r.path.replace(/\/+$/, ""), r);
    }
    this.repoByPath = map;
  }

  applyRepoMarksToTree() {
    if (!this.root) return;
    const cleanRoot = this.root.replace(/\/+$/, "");
    const merged = { ...this.marks };
    for (const r of this.discovered) {
      if (r.on !== this.on) continue;
      if (r.dirtyFiles > 0 || r.dirtySubs > 0 || r.childDirty > 0) {
        const rp = r.path.replace(/\/+$/, "");
        if (rp.startsWith(cleanRoot + "/")) {
          propagateMark(merged, rp, cleanRoot, r.dirtyFiles > 0 ? "M" : "S");
        }
      }
    }
    this.marks = merged;
  }

  openExternal(req, cx) {
    this.lastOpenSeq = req.seq;
    if (!req?.path) return;
    this.pickerOpen = false;
    if (req.isDir) {
      this.linkFile = null;
      this.show(null);
      this.dirOverride = { cwd: req.path, on: req.on ?? null };
      this.refresh(cx, true);
      return;
    }
    this.linkFile = {
      path: req.path,
      on: req.on ?? null,
      line: req.line ?? null,
      column: req.column ?? null,
    };
    this.loadPreview(req.path, req.on ?? null, req.line ?? null, req.column ?? null, cx);
  }

  loadPreview(absPath, on, line, column, cx) {
    this.code?.release();
    this.code = null;
    this.imgPreview = null;
    this.imgFullSize = false;
    this.fileError = null;
    const token = ++this.previewToken;
    if (!absPath || !cx) return;

    const name = basename(absPath);
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "txt";
    if (IMAGE_EXTS.has(ext)) {
      cx.spawn(async cx => {
        try {
          const cacheDir = `${appHome()}/data/preview-cache`;
          const r = await exec("/usr/bin/python3", ["-c", FETCH_IMG_PY, on || "", absPath, cacheDir], { on: null, timeout: 18000 });
          if (this.previewToken !== token) return;
          if (r.code !== 0 || !r.stdout) {
            this.fileError = (r.stderr || "无法加载图片预览").trim();
            return;
          }
          const info = JSON.parse(r.stdout);
          if (info.error) {
            this.fileError = info.error;
            return;
          }
          this.imgPreview = info;
        } catch (e) {
          if (this.previewToken === token) this.fileError = `无法加载图片: ${e}`;
        } finally {
          cx.notify();
        }
      });
      return;
    }

    cx.spawn(async cx => {
      try {
        const text = await readTextFile(absPath, { on });
        if (this.previewToken !== token) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme();
        const content = text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text;
        this.code = EditorState.new({
          language: LANG[ext] ?? ext,
          readonly: true,
          value: content,
          syntax: {
            keyword: t.ansi5,
            string: t.ansi2,
            comment: t.dim,
            function: t.ansi4,
            type: t.ansi3,
            number: t.ansi1,
            constant: t.ansi6,
          },
        });
        const range = lineRange(content, line, column);
        if (range) {
          try { this.code.set_selected_range(range); } catch {}
        }
      } catch {
        if (this.previewToken === token) {
          this.fileError = "Cannot preview this file (binary, too large, or unreadable)";
        }
      } finally {
        cx.notify();
      }
    });
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    // Do not background-poll remote GPFS while user is reading a file preview
    if (this.linkFile || this.file) return;
    const now = Date.now();
    if (refocused) {
      const recentlyRefreshed = context.lastRefreshedAt && (now - context.lastRefreshedAt < 20000);
      if (context.dirtyAt || (!context.watch && !recentlyRefreshed)) context.catchUp = true;
    }
    if (!active || this.loading) return;
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && this.effectiveKey() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx, force = false) {
    const { cwd, on } = this.effectiveLocation(), next = this.effectiveKey();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 };
      this.root = cwd;
      this.on = on;
      this.entries = new Map();
      this.folders = new Set(saved?.folders);
      this.pending = new Set();
      this.marks = {};
      this.rebuildRepoMap();
      if (!this.linkFile) this.show(null);
      this.error = null;
      this.limited = false;
      this.loading = false;
      if (!this.linkFile && saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    context.catchUp = false;
    context.pollAt = context.watchAt = now + (on ? 90000 : 30000);
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const marks = {};
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        if (top?.code === 0) {
          const gitRoot = top.stdout.trim();
          const results = await fetchFullRepoStatuses([gitRoot], on, cx).catch(() => []);
          if (!this.current(context)) return;
          const res = results[0];
          if (res && !res.error && res.files) {
            for (const f of res.files) {
              const abs = under(gitRoot, f.path.replace(/\/+$/, ""));
              propagateMark(marks, abs, cwd, f.status);
            }
          }
        }
        if (!this.current(context)) return;
        this.marks = marks;
        this.rebuildRepoMap();
        this.applyRepoMarksToTree();
        context.dirtyAt = 0;
        context.lastRefreshedAt = Date.now();
        context.pollAt = Date.now() + (on ? 90000 : 30000);
        this.error = null;
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.linkFile = null;
    this.file = path;
    if (!path || !cx) {
      this.previewToken++;
      this.code?.release();
      this.code = null;
      this.imgPreview = null;
      this.fileError = null;
      return;
    }
    this.loadPreview(under(this.root, path), this.on, null, null, cx);
  }

  openDiffFor(cwdPath, filePath, on) {
    setShared("changesRemote.open", {
      cwd: cwdPath,
      on: on ?? null,
      filePath: filePath || null,
      seq: Date.now(),
    });
    run("layout.select", { stack: "panel-body", child: "changes" });
    run("layout.show", { id: "panel" });
  }

  insertPathToTerminal(absPath, isDir, cx) {
    if (!absPath) return;
    const f = focused();
    const allPanes = panes();
    const pane = (f?.pane ? allPanes.find(p => p.pane === f.pane) : null)
      || allPanes.find(p => p.focused)
      || null;
    const termAddr = pane?.terminal || f?.terminal || null;
    const isAgent = Boolean(pane?.status || (termAddr && agents().some(a => a.address === termAddr)));
    const termCwd = (pane?.cwd || f?.cwd || "").replace(/\/+$/, "");
    const cleanAbs = absPath.replace(/\/+$/, "");

    let displayPath = cleanAbs;
    if (termCwd && cleanAbs.startsWith(termCwd + "/")) {
      displayPath = cleanAbs.slice(termCwd.length + 1);
    }
    if (isDir && !displayPath.endsWith("/")) displayPath += "/";

    const hasSpace = /\s/.test(displayPath);
    let snippet;
    if (isAgent) {
      snippet = hasSpace ? `"${displayPath}" ` : `@${displayPath} `;
    } else {
      snippet = hasSpace ? `'${displayPath.replace(/'/g, "'\\''")}' ` : `${displayPath} `;
    }

    cx.write_to_clipboard(snippet);
    if (pane?.pane) run("pane.focus", { pane: pane.pane });
    run("terminal.paste");
  }

  openTermPopup(dirPath, label) {
    if (!dirPath) return;
    openOverlay({
      mod: "term-open-menu",
      kind: "popup",
      at: "pointer",
      width: 176,
      height: 128,
      props: { dir: dirPath, label: label || basename(dirPath) || dirPath },
    });
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = under(this.root, path);
      const open = this.folders.has(path);
      const isHovered = this.hoveredRow === path;
      const mark = this.marks[abs];
      const repoMeta = entry.dir ? this.repoByPath.get(abs.replace(/\/+$/, "")) : null;
      const markColor = mark === "A" ? t.ansi2
        : mark === "D" || mark === "U" ? t.ansi1
        : mark === "S" ? t.accent
        : t.blocked;

      out.push(h_flex().id(`file-${path}`).h(27).flex_none().pl(8 + depth * 16).pr(8).gap(6).items_center().rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) {
            if (this.hoveredRow !== path) { this.hoveredRow = path; cx.notify(); }
          } else if (this.hoveredRow === path) {
            this.hoveredRow = null; cx.notify();
          }
        })
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
        .child(entry.dir ? svg(`mods/files-remote/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files-remote/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(repoMeta ? t.accent : t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(repoMeta?.branch && !repoMeta.detached), el => el.child(
          div().px(4).py(0).rounded(3).bg(t.raised).text_size(9.5).text_color(t.dim).flex_none().truncate().max_w(80).child(repoMeta.branch)
        ))
        .when(isHovered && entry.dir, el => el.child(
          div().id(`file-term-${path}`).px(4).py(0).rounded(4).bg(t.raised).text_size(10.5).font_medium().text_color(t.muted).flex_none().cursor_pointer()
            .hover(s => s.bg(t.selected).text_color(t.foreground))
            .tooltip("在此目录打开终端")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.openTermPopup(abs, entry.name);
            })
            .child(">_")
        ))
        .when(isHovered, el => el.child(
          div().id(`file-insert-${path}`).px(5).py(0).rounded(4).bg(t.raised).text_size(11).font_medium().text_color(t.accent).flex_none().cursor_pointer()
            .hover(s => s.bg(t.selected))
            .tooltip("插入路径到当前会话")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.insertPathToTerminal(abs, entry.dir, cx);
            })
            .child("@")
        ))
        .when(Boolean(mark), el => el.child(div().text_size(11).font_medium().text_color(markColor).flex_none().child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (!checking()) {
      const nextBaseKey = JSON.stringify(baseLocation());
      if (nextBaseKey !== this.baseKey) {
        this.baseKey = nextBaseKey;
        this.linkFile = null;
        this.dirOverride = null;
        this.discovered = [];
        this.discoveredKey = "";
        this.discoverRepos(cx, false, true);
      }

      const req = shared("filesRemote.open");
      if (req?.seq && req.seq !== this.lastOpenSeq) {
        this.openExternal(req, cx);
      } else if (this.effectiveKey() !== this.context?.key) {
        this.refresh(cx);
      } else {
        this.refreshIfDue(cx);
      }
    }

    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    const previewing = Boolean(this.linkFile || this.file);
    const activeMachine = this.linkFile ? this.linkFile.on : this.on;
    const currentFilePath = this.linkFile ? this.linkFile.path : (this.file ? under(this.root, this.file) : null);
    const headerLabel = this.linkFile
      ? `${basename(this.linkFile.path)}${this.linkFile.line ? `:${this.linkFile.line}` : ""}`
      : (this.file ? basename(this.file) : basename(this.root));
    const showBack = previewing;

    const cleanRoot = (this.root || "").replace(/\/+$/, "");
    const activeRepoMeta = this.repoByPath.get(cleanRoot) || null;
    const activeRepos = this.discovered.filter(r => r.dirtyFiles > 0 || r.dirtySubs > 0 || r.childDirty > 0 || !r.detached || r.depth === 0);
    const pickerList = filterAndSortRepos(this.discovered, { query: this.pathText, showAll: this.pickerShowAll });

    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .on_size_change(({ width }) => { if (width > 120) this.panelWidth = width / settings().zoom; })
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && (this.typingPath || this.typingSearch || this.searchText)) {
          this.typingPath = false;
          this.typingSearch = false;
          if (this.searchText) this.clearSearch(null);
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
        }
      })
      // Row 1: Header
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(12).gap(6).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(showBack, el => el.child(
          div().id("files-back").w(20).cursor_pointer().text_color(t.muted).hover(s => s.text_color(t.foreground))
            .on_click((_e, cx) => {
              if (this.linkFile) {
                this.linkFile = null;
                this.show(null);
              } else if (this.file) {
                this.show(null);
              }
              cx.notify();
            })
            .child("←")
        ))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .when(Boolean(activeMachine), el => el.child(
          div().px(5).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.accent).flex_none().child(activeMachine)
        ))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(11.5).text_color(t.dim).child(headerLabel))
        .when(Boolean(currentFilePath || this.root), el => el.child(
          div().id("files-open-term").px(5).py(2).rounded(5).flex_none().cursor_pointer()
            .bg(t.raised).text_size(11).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("在当前目录打开终端")
            .on_click(() => {
              const targetDir = currentFilePath ? dirname(currentFilePath) : this.root;
              this.openTermPopup(targetDir, basename(targetDir));
            })
            .child(">_")
        ))
        .when(Boolean(currentFilePath || this.root), el => el.child(
          div().id("files-hdr-diff").px(6).py(2).rounded(5).flex_none().cursor_pointer()
            .bg(t.raised).text_size(11).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, _cx) => {
              if (currentFilePath) {
                this.openDiffFor(dirname(currentFilePath), currentFilePath, activeMachine);
              } else {
                this.openDiffFor(this.root, null, activeMachine);
              }
            })
            .child("Diff")
        ))
        .when(Boolean(currentFilePath || this.root), el => el.child(
          div().id("files-open-idev").px(6).py(2).rounded(5).flex_none().cursor_pointer()
            .bg(t.raised).text_size(11).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              const target = this.linkFile
                ? { folder: dirname(this.linkFile.path), file: this.linkFile.path, line: this.linkFile.line, on: this.linkFile.on }
                : this.file
                  ? { folder: this.root, file: under(this.root, this.file), line: null, on: this.on }
                  : { folder: this.root, file: null, line: null, on: this.on };
              cx.spawn(async () => { await openInIDev(target); });
            })
            .child("iDev")
        ))
        .child(div().id("files-refresh").px(5).py(1).rounded(4).cursor_pointer().text_size(12).text_color(t.muted).flex_none()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            this.discoverRepos(cx, true);
            this.refresh(cx, true);
            cx.notify();
          })
          .child("↻")))
      // Row 2 (when browsing tree): Repo / Submodule quick switcher
      .when(!previewing, el => el.child(
        h_flex().h(30).flex_none().px(8).gap(5).items_center().border_b(1).border_color(t.border)
          .child(h_flex().id("files-repo-btn").flex_1().min_w(0).h(22).px(6).gap(5).items_center().rounded(5).cursor_pointer()
            .bg(this.pickerOpen ? t.selected : t.raised).hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              this.pickerOpen = !this.pickerOpen;
              if (this.pickerOpen) this.discoverRepos(cx, false);
              cx.notify();
            })
            .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.foreground).child(basename(this.root) || "选择目录/子仓库"))
            .when(Boolean(activeRepoMeta?.branch), e => e.child(
              div().text_size(10).text_color(activeRepoMeta.detached ? t.dim : t.accent).flex_none().truncate().max_w(95).child(activeRepoMeta.branch)
            ))
            .when(!activeRepoMeta && this.discovered.length > 0, e => e.child(
              div().text_size(10).text_color(t.dim).flex_none().child(`${this.discovered.length} repos`)
            ))
            .child(div().text_size(10).text_color(t.dim).flex_none().child(this.pickerOpen ? "▴" : "▾")))
          .when(Boolean(this.dirOverride), e => e.child(
            div().id("files-reset-root").px(6).py(1).rounded(4).bg(t.raised).cursor_pointer().text_size(10.5).text_color(t.muted).flex_none()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.dirOverride = null;
                this.pickerOpen = false;
                this.clearSearch(null);
                this.refresh(cx, true);
                cx.notify();
              })
              .child("↩ 根目录")
          ))
      ))
      // Row 3 (when browsing tree): Recursive directory / file search bar
      .when(!previewing, el => el.child(
        h_flex().h(28).flex_none().px(8).gap(5).items_center().bg(t.surface).border_b(1).border_color(t.border)
          .child(div().id("files-search-box").flex_1().min_w(0).h(21).px(6).flex().items_center().rounded(5).bg(t.background)
            .border_1().border_color(this.typingSearch || this.searchText ? t.accent : t.border).cursor_text()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(Input.new(this.searchInput).h_full().text_size(11).text_color(t.foreground)))
          .when(Boolean(this.searchText), e => e.child(
            div().id("files-search-clear").px(4).py(0).rounded(4).cursor_pointer().text_size(11).text_color(t.dim).flex_none()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.clearSearch(cx))
              .child("×")
          ))
          .child(div().id("files-search-dirs").px(5).py(1).rounded(4).cursor_pointer().text_size(10).flex_none()
            .bg(this.searchDirsOnly ? t.selected : t.raised)
            .text_color(this.searchDirsOnly ? t.accent : t.dim)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(this.searchDirsOnly ? "当前仅搜索目录（点击搜索全部）" : "当前搜索目录和文件（点击仅搜目录）")
            .on_click((_e, cx) => {
              this.searchDirsOnly = !this.searchDirsOnly;
              if (this.searchText.trim()) this.runSearch(cx);
              cx.notify();
            })
            .child("仅目录"))
      ))
      // Repo / Submodule Picker Drawer
      .when(!previewing && this.pickerOpen, el => el.child(
        v_flex().id("files-picker").flex_none().max_h(290).overflow_y_scrollbar().p(8).gap(6).bg(t.surface).border_b(1).border_color(t.border)
          .child(h_flex().gap(6).items_center()
            .child(div().id("files-path-box").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).bg(t.background).border_1().border_color(this.typingPath ? t.accent : t.border).cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Input.new(this.pathInput).h_full().text_size(11.5).text_color(t.foreground)))
            .child(div().id("files-rescan").h(26).px(8).flex().items_center().rounded(6).bg(t.raised).cursor_pointer().text_size(11).text_color(t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.discoverRepos(cx, true))
              .child(this.discovering ? "扫描中…" : "重扫")))
          .child(h_flex().gap(5).items_center()
            .child(div().id("fpicker-filter-active").px(6).py(2).rounded(4).cursor_pointer().text_size(10.5)
              .bg(!this.pickerShowAll ? t.selected : t.raised)
              .text_color(!this.pickerShowAll ? t.foreground : t.dim)
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { this.pickerShowAll = false; cx.notify(); })
              .child(`活跃/改动 (${activeRepos.length})`))
            .child(div().id("fpicker-filter-all").px(6).py(2).rounded(4).cursor_pointer().text_size(10.5)
              .bg(this.pickerShowAll ? t.selected : t.raised)
              .text_color(this.pickerShowAll ? t.foreground : t.dim)
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { this.pickerShowAll = true; cx.notify(); })
              .child(`全部 (${this.discovered.length})`))
            .child(div().flex_1())
            .when(Boolean(this.dirOverride), e => e.child(
              div().id("fpicker-reset").px(5).py(2).rounded(4).cursor_pointer().text_size(10.5).text_color(t.dim)
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.dirOverride = null;
                  this.pickerOpen = false;
                  this.refresh(cx, true);
                  cx.notify();
                })
                .child("↩ 工作区根目录")
            )))
          .children(pickerList.map((r, idx) => {
            const active = cleanRoot === r.path.replace(/\/+$/, "") && this.on === r.on;
            const indent = this.pathText.trim() ? 0 : Math.min(r.depth, 4) * 12;
            const hasSelfDirty = r.dirtyFiles > 0 || r.dirtySubs > 0;
            return h_flex().id(`frepo-item-${idx}`).h(25).pl(6 + indent).pr(6).gap(5).items_center().rounded(5).cursor_pointer()
              .when(active, e => e.bg(t.selected))
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => this.selectRoot(r.path, r.on, cx))
              .when(r.depth > 0 && !this.pathText.trim(), el => el.child(div().text_size(10).text_color(t.dim).flex_none().child("└")))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5)
                .when(hasSelfDirty || !r.detached, e => e.font_medium())
                .text_color(hasSelfDirty || !r.detached ? t.foreground : t.muted)
                .child(r.name))
              .when(Boolean(r.branch), el => el.child(
                div().px(4).py(0).rounded(3).bg(t.background).text_size(10).flex_none().truncate().max_w(95)
                  .text_color(r.detached ? t.dim : t.accent)
                  .child(r.branch)
              ))
              .when(r.dirtyFiles > 0, el => el.child(
                div().px(4).py(0).rounded(3).bg(t.ansi2 + "26").text_size(10).text_color(t.ansi2).flex_none().child(`${r.dirtyFiles}`)
              ))
              .when(r.dirtySubs > 0, el => el.child(
                div().px(4).py(0).rounded(3).bg(t.raised).text_size(10).text_color(t.blocked).flex_none().child(`${r.dirtySubs} sub`)
              ))
              .when(r.dirtyFiles === 0 && r.dirtySubs === 0 && r.childDirty > 0, el => el.child(
                div().text_size(10).text_color(t.blocked).flex_none().child("•")
              ));
          }))
          .when(!this.discovering && !pickerList.length, el => el.child(
            div().px(6).py(4).text_size(11).text_color(this.discoverError ? t.ansi1 : t.dim).child(
              this.discoverError
                ? `扫描异常: ${this.discoverError}`
                : (this.pathText.trim() ? "无匹配仓库（粘贴路径回车可直接打开）" : "未发现 Git 仓库，可粘贴路径回车打开")
            )
          ))
      ))
      // File preview sub-bar (works for BOTH terminal-clicked linkFile and tree-clicked file)
      .when(previewing && Boolean(currentFilePath), el => el.child(
        h_flex().h(26).flex_none().px(10).gap(6).items_center().bg(t.surface).border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(currentFilePath))
          .child(
            div().id("files-insert-preview").px(6).py(1).rounded(4).cursor_pointer().text_size(11).text_color(t.accent).flex_none()
              .hover(s => s.bg(t.hover))
              .tooltip("插入当前文件路径到会话")
              .on_click((_e, cx) => this.insertPathToTerminal(currentFilePath, false, cx))
              .child("@ 插入")
          )
          .child(
            div().id("files-open-dir").px(6).py(1).rounded(4).cursor_pointer().text_size(11).text_color(t.muted).flex_none()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.selectRoot(dirname(currentFilePath), activeMachine, cx))
              .child("定位目录")
          )
      ))
      .when(!previewing && Boolean(this.searchText.trim()), el => el.child(
        v_flex().id("files-search-results").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
          .when(this.searching && !this.searchResults.length, e => e.child(
            div().p(8).text_size(11.5).text_color(t.dim).child("正在搜索子目录与文件…")
          ))
          .when(!this.searching && !this.searchResults.length, e => e.child(
            div().p(8).text_size(11.5).text_color(t.dim).child(`未找到匹配「${this.searchText.trim()}」的${this.searchDirsOnly ? "目录" : "目录或文件"}`)
          ))
          .children(this.searchResults.map((item, idx) => {
            const abs = under(this.root, item.rel);
            const parentRel = item.rel.includes("/") ? item.rel.slice(0, item.rel.lastIndexOf("/")) : "";
            const rowKey = `srch:${item.rel}`;
            const isHovered = this.hoveredRow === rowKey;
            return h_flex().id(`fsrch-${idx}`).min_h(28).px(6).py(3).gap(6).items_center().rounded(6).cursor_pointer().flex_none()
              .hover(s => s.bg(t.hover))
              .on_hover((on, cx) => {
                if (on) {
                  if (this.hoveredRow !== rowKey) { this.hoveredRow = rowKey; cx.notify(); }
                } else if (this.hoveredRow === rowKey) {
                  this.hoveredRow = null; cx.notify();
                }
              })
              .on_click((_e, cx) => this.openSearchItem(item, cx))
              .child(svg(`mods/files-remote/${item.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(item.dir ? t.accent : t.muted))
              .child(v_flex().flex_1().min_w(0).gap(0)
                .child(div().truncate().text_size(12).font_medium().text_color(t.foreground).child(item.name))
                .when(Boolean(parentRel), p => p.child(div().truncate().text_size(10).text_color(t.dim).child(parentRel))))
              .when(isHovered && item.dir, e => e.child(
                div().id(`fsrch-term-${idx}`).px(4).py(0).rounded(4).bg(t.raised).text_size(10.5).font_medium().text_color(t.muted).flex_none().cursor_pointer()
                  .hover(s => s.bg(t.selected).text_color(t.foreground))
                  .tooltip("在此目录打开终端")
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.openTermPopup(abs, item.name);
                  })
                  .child(">_")
              ))
              .when(isHovered, e => e.child(
                div().id(`fsrch-at-${idx}`).px(5).py(0).rounded(4).bg(t.raised).text_size(11).font_medium().text_color(t.accent).flex_none().cursor_pointer()
                  .hover(s => s.bg(t.selected))
                  .tooltip("插入路径到当前会话")
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.insertPathToTerminal(abs, item.dir, cx);
                  })
                  .child("@")
              ));
          }))
          .when(this.searchTruncated, e => e.child(
            div().px(8).py(4).text_size(10.5).text_color(t.dim).child("结果较多已截断，输入更精确的子路径（如 ppsim/plan）缩小范围")
          ))
      ))
      .when(!previewing && !this.searchText.trim(), el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(previewing, el => {
        if (this.imgPreview) {
          const info = this.imgPreview;
          const availW = Math.max(200, (this.panelWidth || 368) - 24);
          const rawW = info.width || availW;
          const rawH = info.height || Math.round(availW * 0.65);
          const scale = this.imgFullSize ? 1 : Math.min(1, availW / rawW);
          const dispW = Math.max(40, Math.round(rawW * scale));
          const dispH = Math.max(40, Math.round(rawH * scale));
          const metaStr = [
            info.width && info.height ? `${info.width}×${info.height}` : null,
            formatBytes(info.bytes),
          ].filter(Boolean).join(" · ");

          return el.child(
            v_flex().flex_1().min_h(0)
              .child(h_flex().h(26).flex_none().px(10).gap(6).items_center().bg(t.raised).border_b(1).border_color(t.border)
                .child(div().text_size(11).text_color(t.dim).child(metaStr || "Image"))
                .child(div().flex_1())
                .child(div().id("img-zoom-toggle").px(6).py(1).rounded(4).cursor_pointer().text_size(11)
                  .bg(this.imgFullSize ? t.selected : t.background).text_color(this.imgFullSize ? t.accent : t.muted)
                  .hover(s => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => { this.imgFullSize = !this.imgFullSize; cx.notify(); })
                  .child(this.imgFullSize ? "适配宽度" : "1:1 原图"))
                .child(div().id("img-open-preview").px(6).py(1).rounded(4).cursor_pointer().text_size(11)
                  .bg(t.background).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    const cacheFile = info.absCache;
                    cx.spawn(async () => { await exec("/usr/bin/open", [cacheFile], { on: null, timeout: 5000 }).catch(() => null); });
                  })
                  .child("系统预览")))
              .child(div().id("img-preview-scroll").flex_1().min_h(0).overflow_scrollbar().p(12)
                .child(div().w(dispW).h(dispH).rounded(6).border_1().border_color(t.border).overflow_hidden()
                  .child(image(info.relPath).w(dispW).h(dispH))))
          );
        }
        return el.child(this.code
          ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
          : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…"));
      });
  }
}
