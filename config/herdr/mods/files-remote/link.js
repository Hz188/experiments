// Terminal Cmd/Ctrl-click file link handler: opens local or remote (e.g. remote-dev) files in the right-hand Files sidebar.
// Also stitches paths split across hard-wrapped terminal lines using terminalRows().
import { exec, spaces, panes, machines, home, run, setShared, notify, terminalRows } from "herdr";

const PROBE_SCRIPT =
  'p=$1; case "$p" in "~") p=$HOME;; "~/"*) p=$HOME/${p#"~/"};; esac; ' +
  'if [ -f "$p" ]; then printf "f\\0%s" "$p"; ' +
  'elif [ -d "$p" ]; then printf "d\\0%s" "$p"; ' +
  'else exit 1; fi';

const SHARE_PREFIX = "/data/shared-alt/";
const GPFS2_PREFIX = "/data/shared/";

const PATH_DELIM_RE = /[\s"'`<>()[\]{}，。、；：！？（）【】《》「」『』“”‘’]/;
const LEADING_GUTTER_RE = /^\s*(?:[│┃┆┊|]\s+)?$/;
const STRIP_LEADING_GUTTER_RE = /^\s*(?:[│┃┆┊|]\s+)?/;
const TRIM_EDGES_RE = /^[`'"<(\[（【《「『“‘]+|[`'",;.)\]>，。、；：！？）】》」』”’]+$/g;

const under = (root, rel) => `${root.endsWith("/") ? root : root + "/"}${rel.replace(/^\.\//, "")}`;

function knownMachineSet() {
  return new Set(machines().map(m => m.name).filter(Boolean));
}

function connectedRemoteMachines() {
  const available = new Set(
    machines()
      .filter(m => m.name && m.layout !== "unavailable")
      .map(m => m.name)
  );
  const ordered = [];
  for (const s of spaces()) {
    if (s.machine && available.has(s.machine) && !ordered.includes(s.machine)) {
      ordered.push(s.machine);
    }
  }
  for (const name of available) {
    if (!ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

function remoteBaseDirs(machine) {
  const dirs = [];
  const add = d => {
    if (d && typeof d === "string" && d.startsWith("/") && !dirs.includes(d)) dirs.push(d);
  };
  const prefix = `${machine}/`;
  for (const p of panes()) {
    if (p.pane?.startsWith(prefix) && p.cwd) add(p.cwd);
  }
  for (const s of spaces()) {
    if (s.machine === machine && s.folder) add(s.folder);
  }
  add("/root");
  return dirs;
}

function stripCoords(raw) {
  let clean = String(raw || "").trim().replace(TRIM_EDGES_RE, "");
  // If CJK punctuation or trailing sentence text was glued onto the path, stop at the first delimiter
  const delimIdx = clean.search(PATH_DELIM_RE);
  if (delimIdx > 0) clean = clean.slice(0, delimIdx).replace(TRIM_EDGES_RE, "");
  let line = null;
  let column = null;

  const hashMatch = clean.match(/^(.*)#L(\d+)(?:C(\d+))?(?:-L?\d+)?$/i);
  if (hashMatch && hashMatch[1]) {
    clean = hashMatch[1];
    line = Number(hashMatch[2]) || null;
    column = Number(hashMatch[3]) || null;
  } else {
    const colonMatch = clean.match(/^(.*?):(\d+)(?::(\d+)|-\d+)?$/);
    if (colonMatch && colonMatch[1]) {
      clean = colonMatch[1];
      line = Number(colonMatch[2]) || null;
      column = Number(colonMatch[3]) || null;
    }
  }
  return { clean, line, column };
}

function addAliases(list, path) {
  if (!path) return;
  if (!list.includes(path)) list.push(path);
  if (path.startsWith(SHARE_PREFIX)) {
    const mapped = GPFS2_PREFIX + path.slice(SHARE_PREFIX.length);
    if (!list.includes(mapped)) list.push(mapped);
  }
}

function parseLink(link) {
  const known = knownMachineSet();
  let explicitMachine = null;
  let line = typeof link.line === "number" && link.line > 0 ? link.line : null;
  let column = typeof link.column === "number" && link.column > 0 ? link.column : null;

  if (link.path) {
    const candidates = [];
    addAliases(candidates, link.path);
    return { candidates, explicitMachine: null, line, column, verifiedLocal: true, rawToken: link.path };
  }

  let raw = String(link.raw || "").trim().replace(TRIM_EDGES_RE, "");
  if (!raw) return { candidates: [], explicitMachine: null, line, column, verifiedLocal: false, rawToken: "" };

  if (/^file:\/\//i.test(raw)) {
    const rest = raw.replace(/^file:\/\//i, "");
    const m = rest.match(/^([^/]*)(.*)$/);
    const host = m ? m[1] : "";
    let p = m ? m[2] : rest;
    if (host && host.toLowerCase() !== "localhost" && known.has(host)) {
      explicitMachine = host;
    }
    try { p = decodeURIComponent(p); } catch {}
    raw = p.replace(TRIM_EDGES_RE, "");
  } else {
    const m = raw.match(/^([a-zA-Z0-9._-]+):(\/.*)$/);
    if (m && known.has(m[1])) {
      explicitMachine = m[1];
      raw = m[2];
    }
  }

  const parsed = stripCoords(raw);
  if (!line && parsed.line) line = parsed.line;
  if (!column && parsed.column) column = parsed.column;

  const candidates = [];
  addAliases(candidates, parsed.clean);
  if (raw !== parsed.clean) addAliases(candidates, raw);

  return { candidates, explicitMachine, line, column, verifiedLocal: false, rawToken: parsed.clean || raw };
}

function readVisibleLines(source) {
  const term = source?.terminal;
  if (!term) return [];
  try {
    const head = terminalRows(term, 0, 1);
    if (!head || !head.total) return [];
    const total = head.total;

    let from = Math.max(0, total - 128);
    let count = Math.min(128, total);
    const paneInfo = source?.pane ? panes().find(p => p.pane === source.pane) : null;
    if (paneInfo?.scroll && typeof paneInfo.scroll.offset === "number") {
      from = Math.max(0, paneInfo.scroll.offset - 16);
      count = Math.min(128, (paneInfo.scroll.len || 60) + 32, total - from);
    }

    const snap = terminalRows(term, from, count);
    if (!snap?.rows?.length) return [];
    return snap.rows.map(r => (r.cells || []).map(c => c.text || "").join("").replace(/\s+$/, ""));
  } catch {
    return [];
  }
}

// Reconstruct full path candidates when a path was hard-wrapped across 2..4 terminal lines.
function stitchWrappedPaths(fragments, source) {
  const lines = readVisibleLines(source);
  if (!lines.length) return [];

  const needles = [...new Set(fragments.filter(f => f && f.length >= 3))];
  if (!needles.length) return [];

  const exactStitched = [];
  const fuzzyStitched = [];
  const pushStitched = (target, text) => {
    const { clean, line, column } = stripCoords(text);
    if (!clean || !clean.includes("/")) return;
    const forms = [];
    addAliases(forms, clean);
    for (const f of forms) {
      if (!exactStitched.some(x => x.path === f) && !fuzzyStitched.some(x => x.path === f)) {
        target.push({ path: f, line, column });
      }
    }
  };

  for (let i = lines.length - 1; i >= 0; i--) {
    const row = lines[i];
    if (!row) continue;

    for (const needle of needles) {
      let searchFrom = 0;
      while (searchFrom < row.length) {
        const idx = row.indexOf(needle, searchFrom);
        if (idx === -1) break;
        searchFrom = idx + needle.length;

        // Expand horizontally on line i to full token boundaries
        let start = idx;
        while (start > 0 && !PATH_DELIM_RE.test(row[start - 1])) start--;
        let end = idx + needle.length;
        while (end < row.length && !PATH_DELIM_RE.test(row[end])) end++;
        const midTok = row.slice(start, end);
        const midClean = stripCoords(midTok).clean;
        const isExact = midTok === needle || midClean === needle;
        const bucket = isExact ? exactStitched : fuzzyStitched;

        // Walk backward if midTok begins right at line i's left margin/gutter
        const beforeParts = [];
        if (LEADING_GUTTER_RE.test(row.slice(0, start))) {
          let k = i - 1;
          for (let step = 0; step < 3 && k >= 0; step++, k--) {
            const prev = lines[k];
            if (!prev) break;
            let ps = prev.length;
            while (ps > 0 && !PATH_DELIM_RE.test(prev[ps - 1])) ps--;
            const prevTok = prev.slice(ps);
            if (!prevTok) break;
            beforeParts.unshift(prevTok);
            if (!LEADING_GUTTER_RE.test(prev.slice(0, ps))) break;
          }
        }

        // Walk forward if midTok reaches the right end of trimmed line i
        const afterParts = [];
        if (end === row.length) {
          let k = i + 1;
          for (let step = 0; step < 3 && k < lines.length; step++, k++) {
            const next = lines[k];
            if (!next) break;
            const rest = next.replace(STRIP_LEADING_GUTTER_RE, "");
            if (!rest) break;
            let ne = 0;
            while (ne < rest.length && !PATH_DELIM_RE.test(rest[ne])) ne++;
            const nextTok = rest.slice(0, ne);
            if (!nextTok) break;
            afterParts.push(nextTok);
            if (ne < rest.length) break;
          }
        }

        if (!beforeParts.length && !afterParts.length) continue;

        // Generate combinations from longest to shortest (always including midTok)
        for (let b = beforeParts.length; b >= 0; b--) {
          const prefix = beforeParts.slice(beforeParts.length - b).join("");
          for (let a = afterParts.length; a >= 0; a--) {
            if (b === 0 && a === 0) continue;
            const suffix = afterParts.slice(0, a).join("");
            pushStitched(bucket, prefix + midTok + suffix);
          }
        }
      }
    }
  }

  return [...exactStitched, ...fuzzyStitched];
}

async function probe(path, on) {
  if (!path) return null;
  try {
    const r = await exec("sh", ["-c", PROBE_SCRIPT, "probe", path], {
      on: on ?? null,
      timeout: 6000,
    });
    if (r.code !== 0 || !r.stdout) return null;
    const [kind, resolved] = r.stdout.split("\0");
    if (kind !== "f" && kind !== "d") return null;
    return { kind, path: resolved || path, on: on ?? null };
  } catch {
    return null;
  }
}

async function resolveTarget(parsed, source) {
  const { candidates, explicitMachine, verifiedLocal } = parsed;
  if (!candidates.length) return null;

  const remotes = connectedRemoteMachines();
  const isAbsOrTilde = p => p.startsWith("/") || p === "~" || p.startsWith("~/");
  const isRemoteOnlyHint = p => /^\/(root|home|srv|proc|sys|mnt|data)\//.test(p);

  for (const cand of candidates) {
    if (explicitMachine) {
      const hit = await probe(cand, explicitMachine);
      if (hit) return hit;
      continue;
    }

    if (source.machine) {
      const target = isAbsOrTilde(cand)
        ? cand
        : source.cwd ? under(source.cwd, cand) : cand;
      const hit = await probe(target, source.machine);
      if (hit) return hit;
      continue;
    }

    if (verifiedLocal) {
      const hit = await probe(cand, null);
      if (hit) return hit;
    }

    if (isAbsOrTilde(cand)) {
      const localPath = cand === "~" ? home() : cand.startsWith("~/") ? home() + cand.slice(1) : cand;
      if (!isRemoteOnlyHint(cand)) {
        const localHit = await probe(localPath, null);
        if (localHit) return localHit;
      }
      for (const m of remotes) {
        const remoteHit = await probe(cand, m);
        if (remoteHit) return remoteHit;
      }
      if (isRemoteOnlyHint(cand)) {
        const localHit = await probe(localPath, null);
        if (localHit) return localHit;
      }
    } else {
      if (source.cwd) {
        const localHit = await probe(under(source.cwd, cand), null);
        if (localHit) return localHit;
      }
      for (const m of remotes) {
        for (const dir of remoteBaseDirs(m)) {
          const remoteHit = await probe(under(dir, cand), m);
          if (remoteHit) return remoteHit;
        }
      }
    }
  }

  return null;
}

export async function handleLink(click) {
  if (!click?.link || click.link.kind !== "file") return "pass";

  const parsed = parseLink(click.link);
  if (!parsed.candidates.length) return "pass";

  const source = click.source || {};
  let hit = await resolveTarget(parsed, source);
  let line = parsed.line;
  let column = parsed.column;

  // If direct probe failed OR only hit a directory (e.g. path wrapped right after a trailing `/`),
  // try stitching adjacent hard-wrapped terminal rows via terminalRows().
  const rawEndedWithSlash = parsed.candidates.some(c => c.endsWith("/"));
  if (!hit || (hit.kind === "d" && rawEndedWithSlash)) {
    const stitched = stitchWrappedPaths(parsed.candidates, source);
    for (const item of stitched) {
      const stitchedHit = await resolveTarget(
        {
          candidates: [item.path],
          explicitMachine: parsed.explicitMachine,
          line: item.line ?? line,
          column: item.column ?? column,
          verifiedLocal: false,
        },
        source
      );
      if (stitchedHit && (!hit || stitchedHit.kind === "f")) {
        hit = stitchedHit;
        if (!line && item.line) line = item.line;
        if (!column && item.column) column = item.column;
        break;
      }
    }
  }

  if (!hit) {
    const first = parsed.candidates[0];
    if (parsed.explicitMachine || /^\/root\//.test(first)) {
      const remotes = connectedRemoteMachines();
      notify({
        title: remotes.length ? "远端未找到该路径" : "远端机器未连接",
        body: first,
        level: "warning",
        timeout: 3500,
      });
      return "handled";
    }
    return "pass";
  }

  setShared("filesRemote.open", {
    path: hit.path,
    on: hit.on,
    isDir: hit.kind === "d",
    line,
    column,
    seq: Date.now(),
  });
  run("layout.select", { stack: "panel-body", child: "files" });
  run("layout.show", { id: "panel" });
  return "handled";
}
