// Redesigned Changes panel: recursive submodule & nested-repo discovery, All-Dirty multi-repo view,
// complete untracked folder expansion, one-click submodule drill-down, and Files/iDev integration.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import {
  exec,
  readTextFile,
  watchFolder,
  theme,
  settings,
  window,
  props,
  shared,
  setShared,
  run,
  checking,
} from "herdr";
import {
  basename,
  shortRepoLabel,
  baseLocation,
  connectedRemotes,
  normalizeRemoteAlias,
  openInIDev,
  discoverWorkspaceRepos,
  fetchFullRepoStatuses,
  filterAndSortRepos,
} from "./repos.js";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

const rowHeight = size => Math.ceil(size * 1.8);
const charWidth = size => size * 0.64;
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

function buildFileTree(files) {
  const root = { name: "", path: "", dirs: new Map(), files: [] };
  for (const f of files) {
    const clean = (f.path || "").replace(/^\/+|\/+$/g, "");
    const segs = clean.split("/").filter(Boolean);
    if (segs.length <= 1) {
      root.files.push(f);
      continue;
    }
    let cur = root;
    let acc = "";
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i];
      acc = acc ? `${acc}/${seg}` : seg;
      if (!cur.dirs.has(seg)) {
        cur.dirs.set(seg, { name: seg, path: acc, dirs: new Map(), files: [] });
      }
      cur = cur.dirs.get(seg);
    }
    cur.files.push(f);
  }

  const finalize = (node, isRoot) => {
    const childDirs = [];
    for (const d of node.dirs.values()) {
      childDirs.push(finalize(d, false));
    }
    childDirs.sort((a, b) => a.name.localeCompare(b.name));
    const childFiles = [...node.files].sort((a, b) => (a.path || "").localeCompare(b.path || ""));

    // Compact single-child intermediate folders (e.g. perfsim/ppsim)
    if (!isRoot && childFiles.length === 0 && childDirs.length === 1) {
      const only = childDirs[0];
      return {
        name: `${node.name}/${only.name}`,
        path: only.path,
        dirs: only.dirs,
        files: only.files,
        fileCount: only.fileCount,
        add: only.add,
        del: only.del,
      };
    }

    let fileCount = childFiles.length;
    let add = childFiles.reduce((s, f) => s + (f.add || 0), 0);
    let del = childFiles.reduce((s, f) => s + (f.del || 0), 0);
    for (const d of childDirs) {
      fileCount += d.fileCount;
      add += d.add;
      del += d.del;
    }
    return { name: node.name, path: node.path, dirs: childDirs, files: childFiles, fileCount, add, del };
  };

  return finalize(root, true);
}

function sortChangeFiles(files) {
  const rank = f => {
    if (f.kind === "submodule" || f.kind === "nested_repo") return 1;
    if (f.kind === "dir_summary") return 3;
    if (!f.fresh) return 0;
    return 2;
  };
  return [...files].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
}

function loadSavedRepo() {
  try {
    const raw = localStorage.getItem("changesRemote.lastRepo");
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (obj && typeof obj.cwd === "string") return { cwd: obj.cwd, on: obj.on ?? null };
  } catch {}
  return null;
}

function saveRepo(repo) {
  if (checking()) return;
  try {
    if (repo?.cwd) localStorage.setItem("changesRemote.lastRepo", JSON.stringify({ cwd: repo.cwd, on: repo.on ?? null }));
  } catch {}
}

export default class ChangesRemote extends View {
  init(_props, cx) {
    this.files = [];          // Single-repo file list
    this.groups = [];         // All-Dirty mode: [{ repoRoot, name, rel, branch, on, hasHead, files }]
    this.collapsedGroups = new Set();
    this.expandedUntracked = new Set();
    this.rows = [];
    this.longest = 0;
    this.gutterChars = 4;
    this.message = "";
    this.branch = "";
    this.commitHeader = "";
    this.commits = [];
    this.selectedCommit = null;
    this.commitPickerOpen = false;
    this.mode = "working";    // "working" | "last_commit"
    this.allDirty = false;    // Multi-repo grouped overview mode
    this.hideUntracked = false;
    this.showAllSingleUntracked = false;
    this.override = null;     // { cwd, on }
    this.pickerOpen = false;
    this.pickerShowAll = false;
    this.discovered = [];
    this.discoveredMap = new Map();
    this.discovering = false;
    this.discoverSeq = 0;
    this.discoverStartedAt = 0;
    this.discoverError = null;
    this.discoveredKey = "";
    this.pendingFocusFile = null;
    this.openKey = null;      // `${repoRoot}::${path}`
    this.openFile = null;     // { repoRoot, on, hasHead, ...fileObj }
    this.loadedSig = null;
    this.treeView = true;
    this.collapsedDirs = new Set();
    this.handle = cx.focus_handle();
    this.baseKey = JSON.stringify(baseLocation());

    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });

    this.pathText = "";
    this.pathInput = InputState.new({ placeholder: "搜索仓库/子模块，或粘贴路径回车" });
    this.pathInput.on("change", (_e, cx) => {
      this.pathText = this.pathInput.value();
      cx.notify();
    });
    this.pathInput.on("submit", (_e, cx) => this.applyTypedPath(cx));
    this.pathInput.on("focus", (_e, cx) => { this.typingPath = true; cx.notify(); });
    this.pathInput.on("blur", (_e, cx) => { this.typingPath = false; cx.notify(); });

    const req = shared("changesRemote.open");
    if (checking()) {
      this.lastOpenSeq = req?.seq ?? 0;
      return;
    }

    if (req?.seq && Date.now() - req.seq < 15000) {
      this.lastOpenSeq = 0;
      this.applyExternalOpen(req, cx);
    } else {
      this.lastOpenSeq = req?.seq ?? 0;
      this.refresh(cx);
    }
    this.discoverRepos(cx, false);
    cx.timer.every(2000, cx => this.refreshIfDue(cx));
  }

  close() {
    this.context?.watch?.pending?.cancel();
    this.input?.release();
    this.pathInput?.release();
  }

  effectiveTarget() {
    if (this.override) return { cwd: this.override.cwd, on: this.override.on ?? null, manual: true };
    const b = baseLocation();
    return { cwd: b.cwd, on: b.on ?? null, manual: false };
  }

  effectiveKey() {
    const t = this.effectiveTarget();
    return JSON.stringify([t.cwd, t.on, t.manual, this.mode, this.allDirty, this.mode === "last_commit" ? (this.selectedCommit || "HEAD") : null]);
  }

  selectRepo(cwd, on, cx, { closePicker = true, resetMode = false } = {}) {
    this.allDirty = false;
    this.override = { cwd, on: on ?? null };
    if (closePicker) this.pickerOpen = false;
    if (resetMode) this.mode = "working";
    this.commits = [];
    this.selectedCommit = null;
    this.commitPickerOpen = false;
    this.openKey = null;
    this.openFile = null;
    this.closed = false;
    this.setLines([]);
    if (on) saveRepo(this.override);
    this.refresh(cx, true);
    cx.notify();
  }

  enterAllDirty(cx) {
    this.allDirty = true;
    this.mode = "working";
    this.pickerOpen = false;
    this.openKey = null;
    this.openFile = null;
    this.closed = false;
    this.setLines([]);
    this.refresh(cx, true);
    cx.notify();
  }

  applyExternalOpen(req, cx) {
    this.lastOpenSeq = req.seq;
    if (!req?.cwd) return;
    this.allDirty = false;
    this.pickerOpen = false;
    this.override = { cwd: req.cwd, on: req.on ?? null };
    this.pendingFocusFile = req.filePath || null;
    if (req.on) saveRepo(this.override);
    this.refresh(cx, true);
  }

  applyTypedPath(cx) {
    let raw = (this.pathText || "").trim().replace(/^[`'"]+|[`'"]+$/g, "");
    if (!raw) return;
    // If user typed a search keyword (not a path), jump to top filtered match!
    const looksLikePath = raw.startsWith("/") || /^[a-zA-Z0-9._-]+:\//.test(raw);
    if (!looksLikePath) {
      const matches = filterAndSortRepos(this.discovered, { query: raw, showAll: true });
      if (matches.length) {
        this.pathText = "";
        this.pathInput.set_value("");
        this.selectRepo(matches[0].path, matches[0].on, cx);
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
    this.selectRepo(raw, on, cx);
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
        const list = res?.repos || [];
        this.discovered = list;
        this.rebuildDiscoveredMap();
        this.discoverError = res?.error || null;
        this.discoveredKey = key;
        // If current view is sitting in a non-git workspace wrapper (e.g. my-project or Mac ~),
        // auto-pick the best repo (or All-Dirty if multiple submodules have edits!)
        if (!this.override && !this.allDirty && !this.root && list.length) {
          const dirty = list.filter(r => r.dirtyFiles > 0 || r.dirtySubs > 0);
          const sameBase = list.filter(r => r.on === base.on);
          const saved = loadSavedRepo();
          const savedHit = saved && list.find(r => r.on === saved.on && r.path === saved.cwd);
          if (savedHit) {
            this.override = { cwd: savedHit.path, on: savedHit.on };
            this.refresh(cx, true);
          } else if (dirty.length > 1 && sameBase.length) {
            this.allDirty = true;
            this.refresh(cx, true);
          } else {
            const pick = dirty[0] || sameBase[0] || list[0];
            this.override = { cwd: pick.path, on: pick.on };
            if (pick.on) saveRepo(this.override);
            this.refresh(cx, true);
          }
        }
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

  rebuildDiscoveredMap() {
    const m = new Map();
    for (const r of this.discovered) m.set(`${r.on ?? ""}::${r.path}`, r);
    this.discoveredMap = m;
  }

  fileSignature(f) {
    if (!f) return null;
    const cSha = this.mode === "last_commit" ? (this.selectedCommit || "HEAD") : "";
    return `${f.repoRoot}::${f.path}::${this.mode}::${cSha}::${this.allDirty}::${f.status}::${f.add || 0}::${f.del || 0}::${Boolean(f.fresh)}`;
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    const now = Date.now();
    if (refocused) {
      const recentlyRefreshed = context.lastRefreshedAt && (now - context.lastRefreshedAt < 20000);
      if (context.dirtyAt || (!context.watch && !recentlyRefreshed)) context.catchUp = true;
    }
    if (!active || this.loading || this.busy) return;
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

  refresh(cx, force = false) {
    const { cwd, on, manual } = this.effectiveTarget();
    const next = this.effectiveKey();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 };
      this.root = null;
      this.branch = "";
      this.commitHeader = "";
      this.files = [];
      this.groups = [];
      this.openKey = null;
      this.openFile = null;
      this.loadedSig = null;
      this.showAllSingleUntracked = false;
      this.setLines([]);
      this.message = "";
      this.input.set_value("");
      this.error = null;
      this.note = null;
      this.closed = false;
      this.limited = false;
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd && !this.allDirty) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    context.catchUp = false;
    const pollMs = on ? 90000 : 30000;
    context.pollAt = context.watchAt = now + pollMs;
    this.loading = true;
    const mode = this.mode;
    const allDirty = this.allDirty;

    cx.spawn(async (cx) => {
      try {
        if (allDirty) {
          const base = baseLocation();
          const dRes = await discoverWorkspaceRepos({ cwd: base.cwd, on: base.on, force, cx });
          if (!this.current(context)) return;
          const repos = dRes?.repos || [];
          this.discovered = repos;
          this.rebuildDiscoveredMap();
          this.discoverError = dRes?.error || null;
          this.discoveredKey = JSON.stringify([base.cwd, base.on]);
          const dirty = repos.filter(r => r.dirtyFiles > 0 || r.dirtySubs > 0);
          // Group dirty repos by machine
          const byMachine = new Map();
          for (const r of dirty) {
            const k = r.on ?? "";
            if (!byMachine.has(k)) byMachine.set(k, []);
            byMachine.get(k).push(r);
          }
          const groups = [];
          for (const [mKey, list] of byMachine.entries()) {
            const mOn = mKey || null;
            const results = await fetchFullRepoStatuses(list.map(r => r.path), mOn, cx);
            if (!this.current(context)) return;
            for (let i = 0; i < list.length; i++) {
              const meta = list[i];
              const res = results[i];
              if (!res || res.error || !res.files?.length) continue;
              const sorted = sortChangeFiles(res.files);
              groups.push({
                repoRoot: res.root,
                name: meta.name,
                rel: meta.rel,
                branch: res.branch || meta.branch || "",
                on: mOn,
                hasHead: res.hasHead,
                files: sorted,
              });
            }
          }
          // Order groups: repos with direct tracked/file modifications first (e.g. sub-repo-b & my-repo)
          groups.sort((a, b) => {
            const aDirect = a.files.some(f => f.kind === "file" && !f.fresh) ? 0 : 1;
            const bDirect = b.files.some(f => f.kind === "file" && !f.fresh) ? 0 : 1;
            return aDirect - bDirect || a.rel.localeCompare(b.rel);
          });
          this.groups = groups;
          this.files = [];
          this.root = groups[0]?.repoRoot || null;
          this.on = groups[0]?.on ?? base.on ?? null;
          this.branch = "";
          this.commitHeader = "";
          this.error = null;
          context.dirtyAt = 0;
          context.lastRefreshedAt = Date.now();
          context.pollAt = Date.now() + (this.on ? 90000 : 30000);
          // Auto-open first modified file
          const allFlat = groups.flatMap(g => g.files.map(f => ({ ...f, repoRoot: g.repoRoot, on: g.on, hasHead: g.hasHead, key: `${g.repoRoot}::${f.path}` })));
          if (this.openKey) {
            const match = allFlat.find(f => f.key === this.openKey);
            if (match) {
              this.openFile = match;
            } else {
              this.openKey = null;
              this.openFile = null;
              this.loadedSig = null;
              this.setLines([]);
            }
          }
          if (!this.openKey && !this.closed && allFlat.length) {
            const first = allFlat.find(f => f.kind === "file" && !f.fresh) || allFlat[0];
            this.openKey = first.key;
            this.openFile = first;
          }
          if (this.openFile) {
            const sig = this.fileSignature(this.openFile);
            if (force || visiting || this.loadedSig !== sig || !this.rows.length) {
              try {
                await this.loadFile(this.openFile, context);
                if (this.current(context)) this.loadedSig = sig;
              } catch {
                if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]);
              }
            }
          }
          return;
        }

        // Single-repo mode
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) {
          this.root = null;
          this.branch = "";
          this.commitHeader = "";
          this.files = [];
          this.groups = [];
          this.setLines([]);
          this.openKey = null;
          this.openFile = null;
          this.error = "当前目录不是 Git 仓库（可从上方选择子仓库）";
          if (!manual) {
            this.loading = false;
            this.discoverRepos(cx, force);
          }
          return;
        }

        const root = top.stdout.trim();
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });

        if (mode === "last_commit") {
          const [br, logRes] = await Promise.all([
            git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null),
            git(["log", "-n", "12", "--format=%H\t%h\t%cr\t%s"]),
          ]);
          if (!this.current(context)) return;
          this.branch = br?.code === 0 ? br.stdout.trim() : "";
          if (logRes.code !== 0) throw new Error(logRes.stderr || "No commits yet");
          const parsedCommits = logRes.stdout.trim().split("\n").filter(Boolean).map(line => {
            const [full, short, relTime, ...subjParts] = line.split("\t");
            return { full, short, relTime: relTime || "", subject: subjParts.join("\t") };
          });
          if (!parsedCommits.length) throw new Error("No commits yet");
          this.commits = parsedCommits;
          const activeCommit = parsedCommits.find(c => c.full === this.selectedCommit) || parsedCommits[0];
          this.selectedCommit = activeCommit.full;
          this.commitHeader = `${activeCommit.short} ${activeCommit.subject}`.trim();
          const targetSha = activeCommit.full;

          const [nsRes, numRes] = await Promise.all([
            git(["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "--no-renames", "--root", "-m", "--first-parent", targetSha]),
            git(["diff-tree", "--no-commit-id", "--numstat", "-r", "-z", "--no-renames", "--root", "-m", "--first-parent", targetSha]),
          ]);
          if (!this.current(context)) return;
          if (nsRes.code !== 0) throw new Error(nsRes.stderr);
          if (numRes.code !== 0) throw new Error(numRes.stderr);

          const stats = {};
          for (const entry of numRes.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const p = parts.join("\t");
            stats[p] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
          }
          const tokens = nsRes.stdout.split("\0").filter(Boolean);
          const files = [];
          for (let i = 0; i + 1 < tokens.length && files.length < 1000; i += 2) {
            const st = tokens[i][0] || "M";
            const p = tokens[i + 1];
            const stat = stats[p] ?? { add: 0, del: 0 };
            files.push({ path: p, status: st, kind: "file", fresh: false, ...stat });
          }
          this.root = root;
          this.on = on;
          this.hasHead = true;
          this.files = files;
          this.groups = [];
          this.limited = tokens.length / 2 > 1000;
          this.error = null;
          context.dirtyAt = 0;
          context.lastRefreshedAt = Date.now();
          context.pollAt = Date.now() + (on ? 120000 : 60000);
          this.resolveInitialOpen(root, on, true, files);
          if (this.openFile) {
            const sig = this.fileSignature(this.openFile);
            if (force || visiting || this.loadedSig !== sig || !this.rows.length) {
              try {
                await this.loadFile(this.openFile, context);
                if (this.current(context)) this.loadedSig = sig;
              } catch {
                if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]);
              }
            }
          }
          return;
        }

        // Single-repo working mode: use fast Python scanner (submodules + untracked dir expansion + numstat)
        this.commitHeader = "";
        this.watch(root, context, cx);
        const results = await fetchFullRepoStatuses([root], on, cx);
        if (!this.current(context)) return;
        const res = results[0];
        if (!res) throw new Error("Empty git status response");
        if (res.error) throw new Error(res.error);

        const sorted = sortChangeFiles(res.files || []);
        this.root = root;
        this.on = on;
        this.branch = res.branch || "";
        this.hasHead = Boolean(res.hasHead);
        this.files = sorted;
        this.groups = [];
        this.limited = Boolean(res.limited);
        this.error = null;
        context.dirtyAt = 0;
        context.lastRefreshedAt = Date.now();
        context.pollAt = Date.now() + (on ? 90000 : 30000);
        this.resolveInitialOpen(root, on, this.hasHead, sorted);
        if (this.openFile) {
          const sig = this.fileSignature(this.openFile);
          if (force || visiting || this.loadedSig !== sig || !this.rows.length) {
            try {
              await this.loadFile(this.openFile, context);
              if (this.current(context)) this.loadedSig = sig;
            } catch {
              if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]);
            }
          }
        }
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  resolveInitialOpen(root, on, hasHead, files) {
    if (this.pendingFocusFile) {
      const rel = this.pendingFocusFile.startsWith(root + "/")
        ? this.pendingFocusFile.slice(root.length + 1)
        : this.pendingFocusFile;
      const hit = files.find(f => f.path === rel);
      if (hit) {
        this.openKey = `${root}::${hit.path}`;
        this.openFile = { ...hit, repoRoot: root, on, hasHead };
      }
      this.pendingFocusFile = null;
    }
    if (this.openKey) {
      const still = files.find(f => `${root}::${f.path}` === this.openKey);
      if (still) {
        this.openFile = { ...still, repoRoot: root, on, hasHead };
      } else {
        this.openKey = null;
        this.openFile = null;
        this.setLines([]);
      }
    }
    if (!this.openKey && !this.closed && files.length) {
      const first = files.find(f => f.kind === "file") || files[0];
      this.openKey = `${root}::${first.path}`;
      this.openFile = { ...first, repoRoot: root, on, hasHead };
    }
  }

  async loadFile(file, context) {
    if (!file) return;
    const { repoRoot: root, on, path, kind, fresh, hasHead, subPath } = file;
    const key = `${root}::${path}`;
    let lines;

    if (kind === "dir_summary") {
      lines = [
        `@@ 未追踪目录摘要: ${path} @@`,
        " 为保持 GPFS 浏览速度，该目录已折叠显示。",
        " 点击右上角「Files」可直接在文件树中浏览该目录。",
      ];
    } else if (kind === "submodule" || kind === "nested_repo") {
      const info = [`@@ 子模块 / 嵌套仓库: ${path} @@`];
      if (kind === "submodule") {
        const diffR = await exec("git", [...READ, "diff", ...(hasHead ? ["HEAD"] : []), "--no-color", "--", path], { cwd: root, on }).catch(() => null);
        if (diffR?.code === 0 && diffR.stdout.trim()) {
          for (const l of diffR.stdout.trim().split("\n")) {
            if (l.startsWith("@@") || l.startsWith("+") || l.startsWith("-") || l.startsWith(" ")) info.push(l);
          }
        }
      }
      if (subPath) {
        const [brR, stR, logR] = await Promise.all([
          exec("git", [...READ, "rev-parse", "--abbrev-ref", "HEAD"], { cwd: subPath, on }).catch(() => null),
          exec("git", [...READ, "status", "--short", "--ignore-submodules=dirty", "--untracked-files=normal"], { cwd: subPath, on }).catch(() => null),
          exec("git", [...READ, "log", "-n", "6", "--oneline"], { cwd: subPath, on }).catch(() => null),
        ]);
        if (brR?.code === 0) info.push(` 当前分支: ${brR.stdout.trim()}`);
        const stLines = (stR?.stdout || "").trim().split("\n").filter(Boolean);
        info.push(` 工作区改动条目: ${stLines.length}（点击该行右侧「进入 ↗」查看完整代码 diff）`);
        for (const sl of stLines.slice(0, 15)) info.push(`   ${sl}`);
        const logLines = (logR?.stdout || "").trim().split("\n").filter(Boolean);
        if (logLines.length) {
          info.push("@@ 最近提交 @@");
          for (const ll of logLines) info.push(` ${ll}`);
        }
      }
      lines = info;
    } else if (this.mode === "last_commit" && !this.allDirty) {
      const targetSha = this.selectedCommit || "HEAD";
      const r = await exec("git", [...READ, "show", "-m", "--first-parent", "--format=", "--no-ext-diff", "--no-textconv", "--no-color", targetSha, "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    } else if (fresh || (!hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }

    if (this.current(context) && this.openKey === key) {
      this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
      this.loadedSig = this.fileSignature(file);
    }
  }

  setLines(lines) {
    this.rows = diffRows(lines);
    this.longest = Math.max(0, ...this.rows.map(row => displayColumns(row.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => row.number ?? 0))).length);
  }

  pickFile(fileObj, cx) {
    const key = `${fileObj.repoRoot}::${fileObj.path}`;
    if (this.openKey === key) {
      this.openKey = null;
      this.openFile = null;
      this.loadedSig = null;
      this.setLines([]);
      this.closed = true;
      cx.notify();
      return;
    }
    this.openKey = key;
    this.openFile = fileObj;
    this.loadedSig = null;
    this.setLines([]);
    this.note = null;
    this.closed = false;
    const context = this.context;
    cx.spawn(async (cx) => {
      try { await this.loadFile(fileObj, context); }
      catch (e) { if (this.current(context) && this.openKey === key) this.note = `Cannot preview this diff: ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  openInFiles(targetPath, on, isDir) {
    if (!targetPath) return;
    setShared("filesRemote.open", { path: targetPath, on: on ?? null, isDir: Boolean(isDir), seq: Date.now() });
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
  }

  commit(cx) {
    if (this.mode !== "working" || this.allDirty) return;
    if (!this.message.trim() || !this.root || this.busy || this.loading || this.context?.key !== this.effectiveKey()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context)) { this.message = ""; this.input.set_value(""); }
      } catch (e) { if (this.current(context)) this.note = `Commit failed: ${e}`; }
      finally {
        this.busy = false;
        this.discoverRepos(cx, true);
        this.refresh(cx, true);
        cx.notify();
      }
    });
    cx.notify();
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, t, size) {
    const height = rowHeight(size);
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    return h_flex().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  renderFileRow(fileObj, rowId, t, cx, indented = false, opts = {}) {
    const key = `${fileObj.repoRoot}::${fileObj.path}`;
    const isSub = fileObj.kind === "submodule" || fileObj.kind === "nested_repo";
    const subMeta = isSub && fileObj.subPath
      ? this.discoveredMap.get(`${fileObj.on ?? ""}::${fileObj.subPath}`)
      : null;
    const subHasDirty = Boolean(subMeta && (subMeta.dirtyFiles > 0 || subMeta.dirtySubs > 0 || subMeta.childDirty > 0));
    const parts = fileObj.path.split("/");
    const name = parts.pop() || fileObj.path;
    const showDirPrefix = opts.showDirPrefix !== undefined ? opts.showDirPrefix : true;
    const padLeft = opts.indentPx !== undefined ? opts.indentPx : (indented ? 18 : 8);
    const statusColor = isSub ? (subHasDirty ? t.blocked : t.accent)
      : fileObj.status === "A" ? t.ansi2
      : fileObj.status === "D" || fileObj.status === "U" ? t.ansi1
      : t.blocked;

    return h_flex().id(rowId).h(26).flex_none().pl(padLeft).pr(6).gap(6).items_center().rounded(6).cursor_pointer()
      .when(this.openKey === key, e => e.bg(t.selected))
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.pickFile(fileObj, cx))
      .child(div().w(14).flex_none().text_size(11).font_medium().text_color(statusColor).child(fileObj.status))
      .child(h_flex().flex_1().min_w(0).gap(0)
        .when(showDirPrefix && parts.length > 0, e => e.child(div().text_color(t.dim).truncate().text_size(12).child(parts.join("/") + "/")))
        .child(div().max_w(260).min_w(0).truncate().text_size(12.5).when(subHasDirty, e => e.font_medium()).child(name)))
      .when(Boolean(subMeta && (subMeta.dirtyFiles > 0 || subMeta.childDirty > 0)), el => el.child(
        div().px(4).py(0).rounded(3).bg(t.ansi2 + "26").text_size(10).text_color(t.ansi2).flex_none()
          .child(subMeta.dirtyFiles > 0 ? `${subMeta.dirtyFiles}` : `${subMeta.childDirty} 子改动`)
      ))
      .when(Boolean(subMeta?.branch && !subMeta.detached), el => el.child(
        div().px(4).py(0).rounded(3).bg(t.raised).text_size(9.5).text_color(t.dim).flex_none().truncate().max_w(82).child(subMeta.branch)
      ))
      .when(isSub && Boolean(fileObj.subPath), el => el.child(
        div().id(`${rowId}-enter`).px(5).py(1).rounded(4).flex_none().bg(t.raised).text_size(10.5).text_color(t.accent).cursor_pointer()
          .hover(s => s.bg(t.selected))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.selectRepo(fileObj.subPath, fileObj.on, cx, { resetMode: true });
          })
          .child("进入 ↗")
      ))
      .when(!isSub && fileObj.add > 0, e => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${fileObj.add}`)))
      .when(!isSub && fileObj.del > 0, e => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${fileObj.del}`)));
  }

  appendTreeRows(listChildren, files, { repoRoot, on, hasHead, basePad = 8, idPrefix, t, cx }) {
    const tree = buildFileTree(files);
    let dirSeq = 0;
    let fileSeq = 0;
    const walk = (node, depth) => {
      for (const d of node.dirs) {
        const dirKey = `${repoRoot || ""}::${d.path}`;
        const collapsed = this.collapsedDirs.has(dirKey);
        const pad = basePad + Math.min(depth, 6) * 14;
        const did = `${idPrefix}-d-${dirSeq++}`;
        listChildren.push(
          h_flex().id(did).h(25).flex_none().pl(pad).pr(6).gap(5).items_center().rounded(5).cursor_pointer()
            .hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (this.collapsedDirs.has(dirKey)) this.collapsedDirs.delete(dirKey);
              else this.collapsedDirs.add(dirKey);
              cx.notify();
            })
            .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(collapsed ? "▸" : "▾"))
            .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.muted).child(d.name))
            .child(div().text_size(10).text_color(t.dim).flex_none().child(`${d.fileCount}`))
            .when(d.add > 0, e => e.child(div().flex_none().text_size(10.5).text_color(t.ansi2).child(`+${d.add}`)))
            .when(d.del > 0, e => e.child(div().flex_none().text_size(10.5).text_color(t.ansi1).child(`−${d.del}`)))
        );
        if (!collapsed) walk(d, depth + 1);
      }
      for (const f of node.files) {
        const pad = basePad + Math.min(depth, 6) * 14;
        listChildren.push(
          this.renderFileRow(
            { ...f, repoRoot, on, hasHead },
            `${idPrefix}-f-${fileSeq++}`,
            t,
            cx,
            false,
            { indentPx: pad, showDirPrefix: false }
          )
        );
      }
    };
    walk(tree, 0);
  }

  render(cx) {
    if (!checking()) {
      const nextBaseKey = JSON.stringify(baseLocation());
      if (nextBaseKey !== this.baseKey) {
        this.baseKey = nextBaseKey;
        this.override = null;
        this.allDirty = false;
        this.discovered = [];
        this.discoveredMap = new Map();
        this.discoveredKey = "";
        this.discoverRepos(cx, false, true);
      }
      const req = shared("changesRemote.open");
      if (req?.seq && req.seq !== this.lastOpenSeq) {
        this.applyExternalOpen(req, cx);
      } else if (this.effectiveKey() !== this.context?.key) {
        this.refresh(cx);
      } else {
        this.refreshIfDue(cx);
      }
    }

    const t = theme(), size = settings().font_size;
    const bare = props()?.bare === true;
    const target = this.effectiveTarget();

    // Visible files & stats
    const visibleSingle = this.hideUntracked
      ? this.files.filter(f => !f.fresh || f.kind === "nested_repo")
      : this.files;
    const untrackedCount = this.files.filter(f => f.fresh && f.kind !== "nested_repo").length;

    const allFilesForStats = this.allDirty
      ? this.groups.flatMap(g => g.files)
      : visibleSingle;
    const add = allFilesForStats.reduce((n, f) => n + (f.add || 0), 0);
    const del = allFilesForStats.reduce((n, f) => n + (f.del || 0), 0);

    const dirtyRepos = this.discovered.filter(r => r.dirtyFiles > 0 || r.dirtySubs > 0);
    const activeRepos = this.discovered.filter(r => r.dirtyFiles > 0 || r.dirtySubs > 0 || r.childDirty > 0 || !r.detached || r.depth === 0);
    const pickerList = filterAndSortRepos(this.discovered, { query: this.pathText, showAll: this.pickerShowAll });

    const activeMachine = this.allDirty
      ? (this.openFile?.on ?? this.groups[0]?.on ?? target.on)
      : (this.root ? this.on : target.on);
    const repoLabel = this.allDirty
      ? `全部有改动 (${this.groups.length} 仓库)`
      : (this.root ? basename(this.root) : (target.cwd ? shortRepoLabel(target.cwd) : "选择仓库"));

    const countBadge = this.allDirty
      ? `${this.groups.length} repos · ${allFilesForStats.length}`
      : `${visibleSingle.length} files`;

    const enabled = Boolean(!this.allDirty && this.mode === "working" && this.message.trim() && this.root && !this.busy && !this.loading);

    const modeBtn = (id, label) => {
      const onMode = !this.allDirty && this.mode === id;
      return div().id(`mode-${id}`).px(6).py(1).rounded(4).cursor_pointer().text_size(11)
        .when(onMode, e => e.bg(t.selected))
        .text_color(onMode ? t.foreground : t.dim)
        .hover(s => s.bg(onMode ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          if (!this.allDirty && this.mode === id) return;
          this.allDirty = false;
          this.mode = id;
          this.openKey = null;
          this.openFile = null;
          this.closed = false;
          this.setLines([]);
          this.refresh(cx, true);
          cx.notify();
        })
        .child(label);
    };

    // Build file list rows (either grouped multi-repo or single-repo)
    const listChildren = [];
    if (this.allDirty) {
      this.groups.forEach((g, gi) => {
        const collapsed = this.collapsedGroups.has(g.repoRoot);
        const directFiles = g.files.filter(f => !f.fresh || f.kind === "nested_repo");
        const freshFiles = g.files.filter(f => f.fresh && f.kind !== "nested_repo");
        const showAllFresh = this.expandedUntracked.has(g.repoRoot);
        const shownFresh = showAllFresh ? freshFiles : freshFiles.slice(0, 12);
        const hiddenFresh = freshFiles.length - shownFresh.length;

        listChildren.push(
          h_flex().id(`grp-hdr-${gi}`).h(26).flex_none().px(6).gap(6).items_center().rounded(5).bg(t.raised).cursor_pointer()
            .hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (collapsed) this.collapsedGroups.delete(g.repoRoot);
              else this.collapsedGroups.add(g.repoRoot);
              cx.notify();
            })
            .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(collapsed ? "▸" : "▾"))
            .child(div().font_medium().text_size(12).text_color(t.foreground).truncate().child(g.name))
            .when(Boolean(g.branch), el => el.child(div().px(4).py(0).rounded(3).bg(t.background).text_size(10).text_color(t.dim).flex_none().truncate().max_w(95).child(g.branch)))
            .child(div().text_size(10.5).text_color(t.muted).flex_none().child(`${g.files.length}`))
            .child(div().flex_1())
            .child(div().id(`grp-focus-${gi}`).px(5).py(1).rounded(4).text_size(10).text_color(t.accent).cursor_pointer().hover(s => s.bg(t.selected))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.selectRepo(g.repoRoot, g.on, cx, { resetMode: true });
              })
              .child("只看"))
        );

        if (!collapsed) {
          const toRender = [...directFiles, ...shownFresh];
          if (this.treeView) {
            this.appendTreeRows(listChildren, toRender, {
              repoRoot: g.repoRoot,
              on: g.on,
              hasHead: g.hasHead,
              basePad: 18,
              idPrefix: `gchg-${gi}`,
              t,
              cx,
            });
          } else {
            toRender.forEach((f, fi) => {
              listChildren.push(this.renderFileRow({ ...f, repoRoot: g.repoRoot, on: g.on, hasHead: g.hasHead }, `gchg-${gi}-${fi}`, t, cx, true));
            });
          }
          if (hiddenFresh > 0) {
            listChildren.push(
              h_flex().id(`grp-more-${gi}`).h(24).flex_none().pl(24).pr(8).items_center().rounded(5).cursor_pointer().hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.expandedUntracked.add(g.repoRoot);
                  cx.notify();
                })
                .child(div().text_size(11).text_color(t.accent).child(`展开其余 ${hiddenFresh} 个未追踪文件…`))
            );
          }
        }
      });
    } else {
      const directSingle = visibleSingle.filter(f => !f.fresh || f.kind === "nested_repo");
      const freshSingle = visibleSingle.filter(f => f.fresh && f.kind !== "nested_repo");
      const shownFreshSingle = this.showAllSingleUntracked ? freshSingle : freshSingle.slice(0, 30);
      const hiddenFreshSingle = freshSingle.length - shownFreshSingle.length;
      const toRenderSingle = [...directSingle, ...shownFreshSingle];
      if (this.treeView) {
        this.appendTreeRows(listChildren, toRenderSingle, {
          repoRoot: this.root,
          on: this.on,
          hasHead: this.hasHead,
          basePad: 8,
          idPrefix: "schg",
          t,
          cx,
        });
      } else {
        toRenderSingle.forEach((f, fi) => {
          listChildren.push(this.renderFileRow({ ...f, repoRoot: this.root, on: this.on, hasHead: this.hasHead }, `schg-${fi}`, t, cx, false));
        });
      }
      if (hiddenFreshSingle > 0) {
        listChildren.push(
          h_flex().id("schg-more-untracked").h(26).flex_none().px(10).items_center().rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              this.showAllSingleUntracked = true;
              cx.notify();
            })
            .child(div().text_size(11).text_color(t.accent).child(`展开其余 ${hiddenFreshSingle} 个未追踪文件…`))
        );
      }
    }

    const listDesiredH = Math.min(340, Math.max(54, listChildren.length * 27 + 16));
    const currentRepoForActions = this.openFile?.repoRoot || this.root;
    const currentOnForActions = this.openFile?.on ?? this.on ?? target.on;

    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && (this.typing || this.typingPath)) {
          this.typing = false;
          this.typingPath = false;
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
        }
      })
      // Row 1: Header
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(12).gap(6).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Changes"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).flex_none().child(countBadge))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.ansi2).flex_none().child(`+${add}`))
        .child(div().text_size(11).text_color(t.ansi1).flex_none().child(`−${del}`))
        .when(Boolean(currentRepoForActions), el => el.child(
          div().id("changes-open-files").px(6).py(2).rounded(5).flex_none().cursor_pointer()
            .bg(t.raised).text_size(11).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, _cx) => {
              const isFile = this.openFile && this.openFile.kind === "file";
              const targetPath = isFile ? `${this.openFile.repoRoot}/${this.openFile.path}` : currentRepoForActions;
              this.openInFiles(targetPath, currentOnForActions, !isFile);
            })
            .child("Files")
        ))
        .when(Boolean(currentRepoForActions), el => el.child(
          div().id("changes-open-idev").px(6).py(2).rounded(5).flex_none().cursor_pointer()
            .bg(t.raised).text_size(11).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              const folder = currentRepoForActions;
              const file = (this.openFile && this.openFile.kind === "file") ? `${this.openFile.repoRoot}/${this.openFile.path}` : null;
              const on = currentOnForActions;
              cx.spawn(async () => { await openInIDev({ folder, file, on }); });
            })
            .child("iDev")
        ))
        .child(div().id("changes-refresh").px(5).py(1).rounded(4).cursor_pointer().text_size(12).text_color(t.muted).flex_none()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            this.discoverRepos(cx, true);
            this.refresh(cx, true);
            cx.notify();
          })
          .child("↻")))
      // Row 2: Repo / Submodule selector + Mode toggles
      .child(h_flex().h(30).flex_none().px(8).gap(5).items_center().border_b(1).border_color(t.border)
        .child(h_flex().id("changes-repo-btn").flex_1().min_w(0).h(22).px(6).gap(5).items_center().rounded(5).cursor_pointer()
          .bg(this.pickerOpen ? t.selected : t.raised).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.pickerOpen = !this.pickerOpen;
            if (this.pickerOpen) this.discoverRepos(cx, false);
            cx.notify();
          })
          .when(Boolean(activeMachine), el => el.child(div().text_size(10).text_color(t.accent).flex_none().child(activeMachine)))
          .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.foreground).child(repoLabel))
          .when(!this.allDirty && Boolean(this.branch), el => el.child(div().text_size(10).text_color(t.dim).flex_none().truncate().max_w(88).child(this.branch)))
          .child(div().text_size(10).text_color(t.dim).flex_none().child(this.pickerOpen ? "▴" : "▾")))
        .child(h_flex().gap(2).flex_none()
          .when(dirtyRepos.length > 1 || this.allDirty, el => el.child(
            div().id("mode-all-dirty").px(6).py(1).rounded(4).cursor_pointer().text_size(11)
              .when(this.allDirty, e => e.bg(t.selected))
              .text_color(this.allDirty ? t.accent : t.dim)
              .hover(s => s.bg(this.allDirty ? t.selected : t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                if (this.allDirty) {
                  const first = this.groups[0];
                  if (first) this.selectRepo(first.repoRoot, first.on, cx);
                  else { this.allDirty = false; this.refresh(cx, true); cx.notify(); }
                } else {
                  this.enterAllDirty(cx);
                }
              })
              .child(`汇总${dirtyRepos.length ? `(${dirtyRepos.length})` : ""}`)
          ))
          .child(modeBtn("working", "工作区"))
          .child(modeBtn("last_commit", "提交"))))
      // Inline Repo & Submodule Picker Drawer
      .when(this.pickerOpen, el => el.child(
        v_flex().id("changes-picker").flex_none().max_h(290).overflow_y_scrollbar().p(8).gap(6).bg(t.surface).border_b(1).border_color(t.border)
          .child(h_flex().gap(6).items_center()
            .child(div().id("changes-path-box").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).bg(t.background).border_1().border_color(this.typingPath ? t.accent : t.border).cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Input.new(this.pathInput).h_full().text_size(11.5).text_color(t.foreground)))
            .child(div().id("changes-rescan").h(26).px(8).flex().items_center().rounded(6).bg(t.raised).cursor_pointer().text_size(11).text_color(t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.discoverRepos(cx, true))
              .child(this.discovering ? "扫描中…" : "重扫")))
          // Filter pills row
          .child(h_flex().gap(5).items_center()
            .when(dirtyRepos.length > 0, el => el.child(
              div().id("picker-all-dirty").px(6).py(2).rounded(4).cursor_pointer().text_size(10.5)
                .bg(this.allDirty ? t.selected : t.raised)
                .text_color(this.allDirty ? t.accent : t.foreground)
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => this.enterAllDirty(cx))
                .child(`全部有改动 (${dirtyRepos.length})`)
            ))
            .child(div().id("picker-filter-active").px(6).py(2).rounded(4).cursor_pointer().text_size(10.5)
              .bg(!this.pickerShowAll ? t.selected : t.raised)
              .text_color(!this.pickerShowAll ? t.foreground : t.dim)
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { this.pickerShowAll = false; cx.notify(); })
              .child(`活跃/改动 (${activeRepos.length})`))
            .child(div().id("picker-filter-all").px(6).py(2).rounded(4).cursor_pointer().text_size(10.5)
              .bg(this.pickerShowAll ? t.selected : t.raised)
              .text_color(this.pickerShowAll ? t.foreground : t.dim)
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { this.pickerShowAll = true; cx.notify(); })
              .child(`全部 (${this.discovered.length})`))
            .child(div().flex_1())
            .when(Boolean(this.override || this.allDirty), el => el.child(
              div().id("repo-reset-local").px(5).py(2).rounded(4).cursor_pointer().text_size(10.5).text_color(t.dim)
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.override = null;
                  this.allDirty = false;
                  this.pickerOpen = false;
                  this.refresh(cx, true);
                  cx.notify();
                })
                .child("↩ 跟随")
            )))
          // Submodule tree list
          .children(pickerList.map((r, idx) => {
            const active = !this.allDirty && this.root === r.path && this.on === r.on;
            const indent = this.pathText.trim() ? 0 : Math.min(r.depth, 4) * 12;
            const hasSelfDirty = r.dirtyFiles > 0 || r.dirtySubs > 0;
            return h_flex().id(`repo-item-${idx}`).h(25).pl(6 + indent).pr(6).gap(5).items_center().rounded(5).cursor_pointer()
              .when(active, e => e.bg(t.selected))
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => this.selectRepo(r.path, r.on, cx))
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
                : (this.pathText.trim() ? "无匹配仓库（粘贴完整路径后回车可直接跳转）" : "未发现 Git 仓库，可直接粘贴路径回车")
            )
          ))
      ))
      // View toolbar: tree/flat toggle + optional untracked filter
      .when(allFilesForStats.length > 0 || (!this.allDirty && this.mode === "working" && untrackedCount > 0), el => el.child(
        h_flex().h(24).flex_none().px(10).gap(6).items_center().bg(t.surface).border_b(1).border_color(t.border)
          .child(div().text_size(10.5).text_color(t.dim).truncate().child(
            (!this.allDirty && this.mode === "working" && untrackedCount > 0)
              ? `已追踪/子模块 ${this.files.length - untrackedCount} · 未追踪 ${untrackedCount}`
              : `共 ${allFilesForStats.length} 个改动`
          ))
          .child(div().flex_1())
          .child(div().id("toggle-tree-view").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).flex_none()
            .bg(this.treeView ? t.selected : t.raised)
            .text_color(this.treeView ? t.accent : t.muted)
            .hover(s => s.bg(t.hover))
            .tooltip(this.treeView ? "当前树状目录视图（点击切换平铺）" : "当前平铺列表（点击切换树状目录）")
            .on_click((_e, cx) => { this.treeView = !this.treeView; cx.notify(); })
            .child(this.treeView ? "树状" : "平铺"))
          .when(!this.allDirty && this.mode === "working" && untrackedCount > 0, u => u.child(
            div().id("toggle-untracked").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).flex_none()
              .bg(this.hideUntracked ? t.selected : t.raised)
              .text_color(this.hideUntracked ? t.accent : t.muted)
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { this.hideUntracked = !this.hideUntracked; cx.notify(); })
              .child(this.hideUntracked ? "显示未追踪" : "隐藏未追踪")
          ))
      ))
      // Commit history selector banner + dropdown (up to 12 recent commits)
      .when(!this.allDirty && Boolean(this.mode === "last_commit" && this.commitHeader), el => {
        const curIdx = Math.max(0, this.commits.findIndex(c => c.full === this.selectedCommit));
        const curCommit = this.commits[curIdx];
        const canNewer = curIdx > 0;
        const canOlder = curIdx >= 0 && curIdx + 1 < this.commits.length;
        return el.child(
          v_flex().flex_none().border_b(1).border_color(t.border)
            .child(h_flex().h(26).px(8).gap(4).items_center().bg(t.raised)
              .child(h_flex().id("commit-picker-btn").flex_1().min_w(0).h(20).px(5).gap(5).items_center().rounded(4).cursor_pointer()
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => { this.commitPickerOpen = !this.commitPickerOpen; cx.notify(); })
                .child(div().text_size(10.5).font_medium().text_color(t.accent).flex_none().child(curCommit ? curCommit.short : "HEAD"))
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(curCommit ? curCommit.subject : this.commitHeader))
                .when(Boolean(curCommit?.relTime), e => e.child(div().text_size(10).text_color(t.dim).flex_none().child(curCommit.relTime)))
                .child(div().text_size(10).text_color(t.dim).flex_none().child(this.commitPickerOpen ? "▴" : "▾")))
              .when(this.commits.length > 1, e => e.child(
                h_flex().gap(2).flex_none()
                  .child(div().id("commit-newer").px(4).py(0).rounded(4).text_size(11)
                    .text_color(canNewer ? t.muted : t.dim).opacity(canNewer ? 1 : 0.4)
                    .when(canNewer, b => b.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => {
                      this.selectedCommit = this.commits[curIdx - 1].full;
                      this.commitPickerOpen = false;
                      this.openKey = null;
                      this.openFile = null;
                      this.loadedSig = null;
                      this.refresh(cx, true);
                      cx.notify();
                    }))
                    .child("‹"))
                  .child(div().id("commit-older").px(4).py(0).rounded(4).text_size(11)
                    .text_color(canOlder ? t.muted : t.dim).opacity(canOlder ? 1 : 0.4)
                    .when(canOlder, b => b.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => {
                      this.selectedCommit = this.commits[curIdx + 1].full;
                      this.commitPickerOpen = false;
                      this.openKey = null;
                      this.openFile = null;
                      this.loadedSig = null;
                      this.refresh(cx, true);
                      cx.notify();
                    }))
                    .child("›"))
              )))
            .when(this.commitPickerOpen && this.commits.length > 0, e => e.child(
              v_flex().id("commit-picker-list").max_h(220).overflow_y_scrollbar().p(6).gap(2).bg(t.surface).border_t(1).border_color(t.border)
                .children(this.commits.map((c, ci) => {
                  const sel = c.full === this.selectedCommit;
                  return h_flex().id(`commit-opt-${ci}`).h(24).px(6).gap(6).items_center().rounded(5).cursor_pointer()
                    .when(sel, r => r.bg(t.selected)).hover(s => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      this.selectedCommit = c.full;
                      this.commitPickerOpen = false;
                      this.openKey = null;
                      this.openFile = null;
                      this.loadedSig = null;
                      this.refresh(cx, true);
                      cx.notify();
                    })
                    .child(div().w(54).flex_none().text_size(10.5).font_medium().text_color(t.accent).child(c.short))
                    .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(sel ? t.foreground : t.muted).child(c.subject))
                    .child(div().flex_none().text_size(10).text_color(t.dim).child(c.relTime));
                }))
            ))
        );
      })
      // Changed file list
      .child(div().flex_1().min_h(54).max_h(listDesiredH).relative().border_b(1).border_color(t.border)
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6).gap(2)
          .children(listChildren)
          .when(!listChildren.length, e => e.child(
            h_flex().p(8).gap(8).items_center()
              .child(div().text_color(t.dim).text_size(12).child(
                this.error
                || (this.loading ? "Loading changes…"
                  : this.allDirty ? "当前工作区所有仓库/子模块均无未提交改动"
                  : this.root ? (this.mode === "working" ? "当前仓库无未提交改动" : "No changes in HEAD")
                  : "No folder")
              ))
              .when(Boolean(this.root && !this.allDirty && this.mode === "working" && !this.loading && !this.error), el => el.child(
                div().id("changes-try-head").px(6).py(2).rounded(4).bg(t.raised).cursor_pointer().text_size(11).text_color(t.accent).hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.mode = "last_commit";
                    this.openKey = null;
                    this.openFile = null;
                    this.closed = false;
                    this.refresh(cx, true);
                    cx.notify();
                  })
                  .child("最近提交 Diff")
              ))
          )))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      // Active diff file context bar
      .when(Boolean(this.openFile), el => el.child(
        h_flex().h(26).flex_none().px(12).gap(6).items_center().bg(t.surface).border_b(1).border_color(t.border)
          .when(this.allDirty, e => e.child(div().px(4).py(0).rounded(3).bg(t.raised).text_size(10).text_color(t.accent).flex_none().child(basename(this.openFile.repoRoot))))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.muted).child(this.openFile.path))
          .when(this.openFile.kind === "submodule" || this.openFile.kind === "nested_repo", e => e.child(
            div().id("diff-enter-sub").px(6).py(0).rounded(4).bg(t.raised).cursor_pointer().text_size(10.5).text_color(t.accent).hover(s => s.bg(t.selected))
              .on_click((_e, cx) => this.selectRepo(this.openFile.subPath, this.openFile.on, cx, { resetMode: true }))
              .child("进入子仓库 ↗")
          ))
      ))
      // Diff viewport
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("changes-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + this.gutter(size) + 20)).h_full().child(v_virtual_list("changes-diff", this.rows.length, rowHeight(size), (i) => String(i),
            (range) => this.rows.slice(range.start, range.end).map((row) => this.diffRow(row, t, size))).size_full())))
        .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
        .when(!this.openFile && listChildren.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes"))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      // Commit bar (single-repo working tree mode only)
      .when(!this.allDirty && this.mode === "working", el => el.child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").h(32).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit"))));
  }
}
