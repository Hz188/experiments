// Visual AGY CLI daily traffic dashboard for Herdr sidebar (inspired by Codex Mixin).
// Features: 2x2 KPI cards, vertical daily bar chart (Traffic / Token / Requests, 7d / 14d / 30d),
// local Clash Verge proxy quota card, incremental /tmp cache (<100ms refresh), and click-to-inspect Top sessions.
// Zero background polling when closed.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  spaces,
  machines,
  exec,
  theme,
  window,
  checking,
  openOverlay,
  closeOverlay,
  props,
} from "herdr";

function targetMachine() {
  const sp = spaces().find(s => s.active);
  if (sp?.machine) return sp.machine;
  const avail = machines().find(m => m.name && m.layout !== "unavailable");
  return avail?.name ?? null;
}

function fmtBytes(bytes, compact = false) {
  const b = Number(bytes) || 0;
  if (b <= 0) return compact ? "0" : "0 B";
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)}${compact ? "K" : " KB"}`;
  if (b < 1024 * 1024 * 1024) {
    const m = b / (1024 * 1024);
    return `${m >= 100 || compact ? m.toFixed(0) : m.toFixed(1)}${compact ? "M" : " MB"}`;
  }
  const g = b / (1024 * 1024 * 1024);
  return `${g >= 100 ? g.toFixed(0) : compact ? g.toFixed(1) : g.toFixed(2)}${compact ? "G" : " GB"}`;
}

function fmtTokens(n, compact = false) {
  const v = Number(n) || 0;
  if (v <= 0) return "0";
  if (v >= 1e9) return `${(v / 1e9).toFixed(compact ? 1 : 2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(compact ? 0 : 1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return String(v);
}

function fmtCount(n, compact = false) {
  const v = Number(n) || 0;
  if (v <= 0) return "0";
  if (compact && v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return v.toLocaleString();
}

function fmtMetric(val, metric, compact = false) {
  if (metric === "tokens") return fmtTokens(val, compact);
  if (metric === "calls") return fmtCount(val, compact);
  return fmtBytes(val, compact);
}

function fmtCountdown(isoStr) {
  if (!isoStr) return "已满";
  const ms = Date.parse(isoStr) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "即将重置";
  const mins = Math.floor(ms / 60000);
  const d = Math.floor(mins / (60 * 24));
  const h = Math.floor((mins % (60 * 24)) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h 后重置`;
  if (h > 0) return `${h}h ${m}m 后重置`;
  return `${m}m 后重置`;
}

const AGY_USAGE_PY = `
import json, os, subprocess, sys, time

force = len(sys.argv) > 1 and sys.argv[1] == "1"
cache_path = "/tmp/agy_usage_cache_v1.json"
ttl = 180

if not force and os.path.isfile(cache_path):
    try:
        st = os.stat(cache_path)
        if time.time() - st.st_mtime < ttl:
            cached = json.load(open(cache_path, "r", encoding="utf-8"))
            if cached.get("ok"):
                cached["cached"] = True
                print(json.dumps(cached, ensure_ascii=False))
                raise SystemExit(0)
    except Exception:
        pass

launchers = [
    "/data/shared/<USER>/tool/agy/launcher",
]
launcher = next((p for p in launchers if os.path.isfile(p)), None)
if not launcher:
    print(json.dumps({"ok": False, "error": "agy launcher not found"}))
    raise SystemExit(0)

try:
    r = subprocess.run([launcher, "usage", "--json"], capture_output=True, text=True, timeout=18)
    if r.returncode != 0 or not r.stdout.strip():
        print(json.dumps({"ok": False, "error": (r.stderr or r.stdout or f"exit {r.returncode}").strip()[:120]}))
        raise SystemExit(0)
    raw = json.loads(r.stdout.strip())
    groups = (((raw.get("command") or {}).get("data") or {}).get("groups")) or []
    out_groups = []
    for g in groups:
        buckets = []
        for b in (g.get("buckets") or []):
            buckets.append({
                "id": b.get("id") or "",
                "window": b.get("window") or "",
                "name": b.get("name") or "",
                "remaining": float(b.get("remaining_fraction") if b.get("remaining_fraction") is not None else 1.0),
                "reset_time": b.get("reset_time") or "",
            })
        out_groups.append({
            "name": g.get("name") or "",
            "buckets": buckets,
        })
    res = {"ok": True, "ts": int(time.time()), "cached": False, "groups": out_groups}
    try:
        tmp = f"{cache_path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, cache_path)
    except Exception:
        pass
    print(json.dumps(res, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)[:120]}))
`;

const LOCAL_QUOTA_PY = `
import json, os, re, time

p = os.path.expanduser("~/Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/profiles.yaml")
if not os.path.isfile(p):
    print(json.dumps({"ok": False}))
    raise SystemExit(0)

txt = open(p, "r", encoding="utf-8", errors="replace").read()
m = re.search(r"current:\\s*(\\S+)", txt)
cur = m.group(1) if m else ""
idx = txt.find(f"uid: {cur}") if cur else -1
if idx == -1:
    print(json.dumps({"ok": False}))
    raise SystemExit(0)

blk = txt[idx:idx + 1400]
def grab(k):
    km = re.search(rf"{k}:\\s*(.+)", blk)
    return km.group(1).strip().strip("'\\\"") if km else ""

up = int(grab("upload") or 0)
dn = int(grab("download") or 0)
tot = int(grab("total") or 0)
exp = int(grab("expire") or 0)
name = grab("name") or "Proxy"
rem_days = max(0, int((exp - time.time()) // 86400)) if exp > 0 else -1
exp_str = time.strftime("%m-%d", time.localtime(exp)) if exp > 0 else ""

print(json.dumps({
    "ok": tot > 0,
    "name": name,
    "upload": up,
    "download": dn,
    "used": up + dn,
    "total": tot,
    "rem_days": rem_days,
    "expire_str": exp_str,
}, ensure_ascii=False))
`;

const TRAFFIC_STATS_PY = `
import glob, json, os, sqlite3, sys
from collections import defaultdict
from datetime import datetime, timezone, timedelta

days_back = int(sys.argv[1]) if len(sys.argv) > 1 else 7
CST = timezone(timedelta(hours=8))
now = datetime.now(CST)
today_str = now.strftime("%Y-%m-%d")
yest_str = (now - timedelta(days=1)).strftime("%Y-%m-%d")
cutoff_dt = (now - timedelta(days=days_back - 1)).replace(hour=0, minute=0, second=0, microsecond=0)
cutoff_day = cutoff_dt.strftime("%Y-%m-%d")
cutoff_ts = cutoff_dt.timestamp()

base_candidates = [
    "/data/shared/<USER>/tool/agy/home",
    os.path.expanduser("~"),
]
agy_home = None
cli_dir = None
for b in base_candidates:
    c = os.path.join(b, ".gemini", "antigravity-cli")
    if os.path.isdir(c):
        agy_home = b
        cli_dir = c
        break

if not cli_dir:
    print(json.dumps({"ok": False, "error": "antigravity-cli directory not found"}))
    raise SystemExit(0)

# 1. Exact mihomo_traffic.jsonl deltas
exact_by_day = defaultdict(int)
traffic_log = os.path.join(agy_home, ".local", "state", "mihomo_traffic.jsonl")
if os.path.isfile(traffic_log):
    try:
        with open(traffic_log, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                day = rec.get("day")
                if not day:
                    continue
                rchar = int(rec.get("rchar") or 0)
                wchar = int(rec.get("wchar") or 0)
                exact_by_day[day] += (rchar + wchar) // 2
    except OSError:
        pass

# 2. Live running mihomo processes
live_procs = []
for pid_dir in glob.glob("/proc/[0-9]*"):
    try:
        cmd = open(os.path.join(pid_dir, "cmdline"), "rb").read()
        if b"tool/agy/bin/mihomo" not in cmd:
            continue
        rchar = wchar = 0
        with open(os.path.join(pid_dir, "io"), "r", encoding="ascii") as f:
            for ln in f:
                if ln.startswith("rchar:"):
                    rchar = int(ln.split(":", 1)[1].strip())
                elif ln.startswith("wchar:"):
                    wchar = int(ln.split(":", 1)[1].strip())
        live_procs.append({"pid": int(os.path.basename(pid_dir)), "bytes": (rchar + wchar) // 2})
    except OSError:
        continue

# 3. Load incremental local NVMe cache (/tmp/agy_traffic_cache_v1.json)
cache_path = "/tmp/agy_traffic_cache_v1.json"
cache = {}
try:
    if os.path.isfile(cache_path):
        cache = json.load(open(cache_path, "r", encoding="utf-8"))
        if not isinstance(cache, dict):
            cache = {}
except Exception:
    cache = {}

def parse_ts(s):
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).astimezone(CST)
    except Exception:
        return None

brain_dir = os.path.join(cli_dir, "brain")
cache_dirty = False
daily = defaultdict(lambda: {
    "calls": 0, "prompt_tok": 0, "cache_tok": 0, "out_tok": 0,
    "sessions": set(),
    "sess_map": defaultdict(lambda: {"calls": 0, "prompt_tok": 0, "hint": ""}),
})

if os.path.isdir(brain_dir):
    with os.scandir(brain_dir) as it:
        for entry in it:
            if not entry.is_dir():
                continue
            cid = entry.name
            tfile = os.path.join(entry.path, ".system_generated", "logs", "transcript.jsonl")
            try:
                st = os.stat(tfile)
            except OSError:
                tfile = os.path.join(entry.path, ".system_generated", "logs", "transcript_full.jsonl")
                try:
                    st = os.stat(tfile)
                except OSError:
                    continue
            if st.st_mtime < cutoff_ts:
                continue

            mtime_i = int(st.st_mtime)
            size_i = int(st.st_size)
            rec = cache.get(cid)
            if not (rec and rec.get("m") == mtime_i and rec.get("s") == size_i):
                first_hint = ""
                per_day = defaultdict(lambda: [0, 0, 0, 0])
                try:
                    with open(tfile, "r", encoding="utf-8", errors="replace") as f:
                        for line in f:
                            if not first_hint and '"USER_INPUT"' in line:
                                try:
                                    o = json.loads(line)
                                    txt = (o.get("content") or "").replace("<USER_REQUEST>", "").replace("</USER_REQUEST>", "").strip()
                                    first_hint = " ".join(txt.split())[:70]
                                except Exception:
                                    pass
                            if '"PLANNER_RESPONSE"' not in line:
                                continue
                            try:
                                o = json.loads(line)
                            except Exception:
                                continue
                            dt = parse_ts(o.get("created_at"))
                            if not dt:
                                continue
                            day = dt.strftime("%Y-%m-%d")
                            itok = int(o.get("input_tokens") or 0)
                            ctok = int(o.get("cache_read_tokens") or 0)
                            otok = int(o.get("output_tokens") or 0)
                            b = per_day[day]
                            b[0] += 1
                            b[1] += (itok + ctok)
                            b[2] += ctok
                            b[3] += otok
                except OSError:
                    continue
                rec = {"m": mtime_i, "s": size_i, "h": first_hint, "d": dict(per_day)}
                cache[cid] = rec
                cache_dirty = True

            hint = rec.get("h") or ""
            for day, vals in (rec.get("d") or {}).items():
                if day < cutoff_day:
                    continue
                c_n, pt, ct, ot = vals
                d = daily[day]
                d["calls"] += c_n
                d["prompt_tok"] += pt
                d["cache_tok"] += ct
                d["out_tok"] += ot
                d["sessions"].add(cid)
                sm = d["sess_map"][cid]
                sm["calls"] += c_n
                sm["prompt_tok"] += pt
                if not sm["hint"] and hint:
                    sm["hint"] = hint

if cache_dirty:
    try:
        tmp_p = f"{cache_path}.{os.getpid()}.tmp"
        with open(tmp_p, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp_p, cache_path)
    except Exception:
        pass

# 4. Resolve titles for top sessions from conversation_summaries.db
top_cids = set()
day_top_raw = {}
for day, d in daily.items():
    ranked = sorted(d["sess_map"].items(), key=lambda kv: -kv[1]["prompt_tok"])[:6]
    day_top_raw[day] = ranked
    for cid, _ in ranked:
        top_cids.add(cid)

titles = {}
db_path = os.path.join(cli_dir, "conversation_summaries.db")
if top_cids and os.path.isfile(db_path):
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2)
        cur = con.cursor()
        for cid in top_cids:
            row = cur.execute("SELECT title FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()
            if row and row[0]:
                titles[cid] = row[0].strip()
        con.close()
    except Exception:
        pass

# 5. Assemble chronological day list (oldest -> today)
all_days = []
for i in range(days_back - 1, -1, -1):
    day = (now - timedelta(days=i)).strftime("%Y-%m-%d")
    d = daily.get(day)
    ex_b = exact_by_day.get(day, 0)
    calls = d["calls"] if d else 0
    sess_cnt = len(d["sessions"]) if d else 0
    pt = d["prompt_tok"] if d else 0
    ct = d["cache_tok"] if d else 0
    ot = d["out_tok"] if d else 0
    est_b = int(pt * 8 + ot * 4)
    disp_b = ex_b if ex_b > 0 else est_b
    top_list = []
    for cid, sm in day_top_raw.get(day, []):
        top_list.append({
            "id": cid[:8],
            "title": titles.get(cid) or sm["hint"] or cid[:8],
            "calls": sm["calls"],
            "prompt_tok": sm["prompt_tok"],
            "est_bytes": int(sm["prompt_tok"] * 8),
        })
    all_days.append({
        "day": day,
        "exact_bytes": ex_b,
        "est_bytes": est_b,
        "bytes": disp_b,
        "exact": ex_b > 0,
        "calls": calls,
        "sessions": sess_cnt,
        "prompt_tok": pt,
        "cache_tok": ct,
        "out_tok": ot,
        "top_sessions": top_list,
    })

print(json.dumps({
    "ok": True,
    "today": today_str,
    "yesterday": yest_str,
    "has_exact_log": os.path.isfile(traffic_log),
    "live_mihomo_count": len(live_procs),
    "live_mihomo_bytes": sum(p["bytes"] for p in live_procs),
    "days": all_days,
}, ensure_ascii=False))
`;

export default class TrafficRemote extends View {
  init(_props, cx) {
    this.isDialog = Boolean(props()?.dialog);
    this.machine = null;
    this.daysRange = props()?.daysRange ?? (this.isDialog ? 30 : 7);
    this.metric = props()?.metric ?? "bytes"; // "bytes" | "tokens" | "calls"
    this.loading = false;
    this.error = null;
    this.data = null;
    this.quota = null;
    this.agyUsage = null;
    this.agyUsageLoading = false;
    this.updatedAt = 0;
    this.selectedDay = props()?.selectedDay ?? null;
    this.scroll = ScrollHandle.new();
    this.focus = this.isDialog ? cx.focus_handle() : null;
    if (this.focus) this.focus.focus();

    if (!checking()) {
      this.refreshQuota(cx);
      this.refresh(cx, true);
      this.refreshAgyUsage(cx, false);
      cx.timer.every(60000, cx => {
        if (window()?.active === false || this.loading) return;
        const curM = targetMachine();
        if (curM) {
          this.refreshQuota(cx);
          this.refresh(cx, false);
          this.refreshAgyUsage(cx, false);
        }
      });
    }
  }

  refreshAgyUsage(cx, force = false) {
    if (checking() || this.agyUsageLoading) return;
    const m = targetMachine();
    if (!m) return;
    this.agyUsageLoading = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exec("python3", ["-c", AGY_USAGE_PY, force ? "1" : "0"], {
          on: m,
          timeout: 22000,
        });
        if (r?.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout.trim());
          if (parsed?.ok) {
            this.agyUsage = parsed;
          }
        }
      } catch {
      } finally {
        this.agyUsageLoading = false;
        cx.notify();
      }
    });
  }

  refreshQuota(cx) {
    if (checking()) return;
    cx.spawn(async cx => {
      try {
        const r = await exec("/usr/bin/python3", ["-c", LOCAL_QUOTA_PY], {
          on: null,
          timeout: 3000,
        });
        if (r?.code === 0 && r.stdout) {
          const q = JSON.parse(r.stdout.trim());
          if (q?.ok) {
            this.quota = q;
            cx.notify();
          }
        }
      } catch {}
    });
  }

  refresh(cx, force = false) {
    if (checking() || this.loading) return;
    const m = targetMachine();
    if (!m) {
      this.error = "未检测到已连接的远端机器（如 remote-dev）";
      cx.notify();
      return;
    }
    if (!force && this.machine === m && this.data && Date.now() - this.updatedAt < 45000) {
      return;
    }
    this.machine = m;
    this.loading = true;
    this.error = null;
    cx.notify();

    const range = this.daysRange;
    cx.spawn(async cx => {
      try {
        const r = await exec("python3", ["-c", TRAFFIC_STATS_PY, String(range)], {
          on: m,
          timeout: 15000,
        });
        if (r?.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout.trim());
          if (parsed?.ok) {
            this.data = parsed;
            this.updatedAt = Date.now();
            const stillExists = parsed.days?.some(d => d.day === this.selectedDay);
            if (!stillExists && parsed.days?.length) {
              const latestActive = [...parsed.days].reverse().find(d => d.bytes > 0) ?? parsed.days[parsed.days.length - 1];
              this.selectedDay = latestActive.day;
            }
          } else {
            this.error = parsed?.error || "获取流量数据失败";
          }
        } else {
          this.error = (r?.stderr || r?.stdout || `exit ${r?.code}`).trim().slice(0, 160);
        }
      } catch (e) {
        this.error = String(e).slice(0, 160);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  setRange(days, cx) {
    if (this.daysRange === days) return;
    this.daysRange = days;
    this.refresh(cx, true);
  }

  dayMetricVal(d) {
    if (this.metric === "tokens") return (d.prompt_tok || 0) + (d.out_tok || 0);
    if (this.metric === "calls") return d.calls || 0;
    return d.bytes || 0;
  }

  barColor(d, isSel, t) {
    if (this.metric === "bytes") {
      const gb = (d.bytes || 0) / (1024 * 1024 * 1024);
      if (gb >= 10) return isSel ? t.ansi1 : t.ansi1 + "cc";
      if (gb >= 3) return isSel ? t.blocked : t.blocked + "cc";
      return isSel ? t.accent : t.accent + "b8";
    }
    if (this.metric === "tokens") return isSel ? t.ansi4 : t.ansi4 + "b8";
    return isSel ? t.ansi6 : t.ansi6 + "b8";
  }

  renderChart(days, today, selDay, t) {
    const CHART_H = this.isDialog ? 176 : 112;
    const vals = days.map(d => this.dayMetricVal(d));
    const maxVal = Math.max(1, ...vals);
    const showValueTop = this.isDialog ? days.length <= 14 : days.length <= 7;
    const dense = days.length > 14;
    const barGap = this.isDialog ? (dense ? 5 : 10) : (dense ? 2 : days.length > 7 ? 4 : 8);

    const tickSet = new Set();
    if (days.length <= 7) {
      days.forEach((_, i) => tickSet.add(i));
    } else if (days.length <= 14) {
      [0, 3, 6, 9, days.length - 1].forEach(i => { if (i < days.length) tickSet.add(i); });
    } else {
      [0, 7, 14, 21, days.length - 1].forEach(i => { if (i < days.length) tickSet.add(i); });
    }

    const segBtn = (id, label, key) => {
      const on = this.metric === key;
      return div().id(id).h(20).px(7).flex().items_center().rounded(4).text_size(10.5).cursor_pointer()
        .when(on, el => el.bg(t.selected))
        .text_color(on ? t.foreground : t.muted)
        .hover(s => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.metric = key; cx.notify(); })
        .child(label);
    };

    const yAxisLabels = [maxVal, maxVal * 0.66, maxVal * 0.33, 0].map(v =>
      v === 0 ? "0" : fmtMetric(v, this.metric, true)
    );

    return v_flex().p(10).gap(8).rounded(8).bg(t.raised).border(1).border_color(t.border)
      // Chart header + metric toggle
      .child(
        h_flex().items_center().gap(6)
          .child(svg("mods/traffic-remote/traffic.svg").size(13).text_color(t.accent))
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child("每日趋势"))
          .child(div().flex_1())
          .child(
            h_flex().p(2).gap(1).rounded(5).bg(t.background)
              .child(segBtn("m-bytes", "流量", "bytes"))
              .child(segBtn("m-tokens", "Token", "tokens"))
              .child(segBtn("m-calls", "请求", "calls"))
          )
      )
      // Chart plot area
      .child(
        h_flex().gap(6).items_stretch()
          .child(
            v_flex().w(34).h(CHART_H + (showValueTop ? 16 : 0)).flex_none().justify_between().items_end()
              .when(showValueTop, el => el.pt(14))
              .children(yAxisLabels.map((lbl, idx) =>
                div().id(`y-${idx}`).text_size(9.5).text_color(t.dim).child(lbl)
              ))
          )
          .child(
            div().relative().flex_1().min_w(0).h(CHART_H + (showValueTop ? 16 : 0))
              .child(
                v_flex().absolute().left(0).right(0).top(showValueTop ? 16 : 0).h(CHART_H).justify_between()
                  .children([0, 1, 2, 3].map(i =>
                    div().id(`grid-${i}`).w_full().h(1).bg(i === 3 ? t.border : t.border + "66")
                  ))
              )
              .child(
                h_flex().relative().size_full().items_end().gap(barGap).px(2)
                  .children(days.map((d, idx) => {
                    const val = vals[idx];
                    const isSel = selDay === d.day;
                    const hPx = val > 0 ? Math.max(4, Math.round((val / maxVal) * (CHART_H - 4))) : 2;
                    const col = val > 0 ? this.barColor(d, isSel, t) : t.border + "88";
                    const tip = `${d.day} (${d.exact ? "实测" : "估算"})\n流量: ${fmtBytes(d.bytes)}  ·  请求: ${d.calls.toLocaleString()}\n会话: ${d.sessions}  ·  Prompt: ${fmtTokens(d.prompt_tok)}`;

                    return v_flex().id(`bar-col-${d.day}`).flex_1().min_w(0).h_full().justify_end().items_center().gap(2)
                      .cursor_pointer().tooltip(tip)
                      .on_click((_e, cx) => { this.selectedDay = d.day; cx.notify(); })
                      .when(showValueTop, el => el.child(
                        div().h(13).text_size(9.5).text_color(isSel ? t.foreground : t.dim)
                          .when(isSel, x => x.font_semibold())
                          .child(val > 0 ? fmtMetric(val, this.metric, true) : "")
                      ))
                      .child(
                        div().w_full().max_w(dense ? 12 : 28).h(hPx).rounded_t(dense ? 2 : 4).bg(col)
                          .when(isSel, el => el.border(1).border_color(t.foreground))
                          .hover(s => s.opacity(0.9))
                      );
                  }))
              )
          )
      )
      // X-axis date ticks
      .child(
        h_flex().pl(40).gap(barGap).px(2)
          .children(days.map((d, idx) => {
            const isSel = selDay === d.day;
            const show = tickSet.has(idx);
            const lbl = d.day === today ? "今天" : d.day.slice(5);
            return div().id(`xtick-${d.day}`).flex_1().min_w(0).flex().justify_center()
              .text_size(9.5).text_color(isSel ? t.foreground : t.dim)
              .when(isSel, el => el.font_medium())
              .child(show ? lbl : "");
          }))
      )
      // Legend + live mihomo status
      .child(
        h_flex().pt(4).border_t(1).border_color(t.border + "88").items_center().gap(10).text_size(10).text_color(t.dim)
          .when(this.metric === "bytes", el => el
            .child(h_flex().items_center().gap(4).child(div().size(6).rounded(3).bg(t.accent)).child("<3G"))
            .child(h_flex().items_center().gap(4).child(div().size(6).rounded(3).bg(t.blocked)).child("3-10G"))
            .child(h_flex().items_center().gap(4).child(div().size(6).rounded(3).bg(t.ansi1)).child(">10G"))
          )
          .child(div().flex_1())
          .when(Boolean(this.data), el => el.child(
            h_flex().items_center().gap(4)
              .child(div().size(6).rounded(3).bg((this.data.live_mihomo_count ?? 0) > 0 ? t.ansi2 : t.dim))
              .child(`活跃 ${this.data.live_mihomo_count ?? 0} (${fmtBytes(this.data.live_mihomo_bytes ?? 0, true)})`)
          ))
      );
  }

  renderAgyUsageCard(t) {
    const groups = this.agyUsage?.groups ?? [];
    if (!groups.length && !this.agyUsageLoading) return null;

    const remColor = frac => {
      if (frac <= 0.15) return t.ansi1;
      if (frac <= 0.4) return t.blocked;
      return t.ansi2;
    };

    const shortGroupName = name => {
      if (/gemini/i.test(name)) return "Gemini Models";
      if (/claude|gpt/i.test(name)) return "Claude & GPT";
      return name;
    };

    const winLabel = w => (w === "weekly" ? "周额度" : w === "5h" ? "5h 额度" : w);

    return v_flex().p(10).gap(7).rounded(8).bg(t.raised).border(1).border_color(t.border)
      .child(
        h_flex().items_center().gap(6)
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("AGY 账号额度"))
          .child(div().flex_1())
          .child(
            div().text_size(10).text_color(t.dim)
              .child(this.agyUsageLoading ? "同步中…" : (this.agyUsage?.cached ? "缓存 · 3m" : "刚刚更新"))
          )
      )
      .when(!groups.length && this.agyUsageLoading, el => el.child(
        div().py(6).text_size(10.5).text_color(t.dim).child("正在读取 agy usage …")
      ))
      .children(groups.map((g, gi) =>
        v_flex().id(`agy-grp-${gi}`).p(7).gap(5).rounded(6).bg(t.background)
          .child(div().text_size(11).font_medium().text_color(t.foreground).child(shortGroupName(g.name)))
          .children((g.buckets ?? []).map((b, bi) => {
            const frac = Math.max(0, Math.min(1, Number(b.remaining ?? 1)));
            const pct = frac * 100;
            const col = remColor(frac);
            return v_flex().id(`agy-b-${gi}-${bi}`).gap(3)
              .child(
                h_flex().items_center().gap(6).text_size(10.5)
                  .child(div().text_color(t.muted).child(winLabel(b.window)))
                  .child(div().flex_1())
                  .child(div().text_color(t.dim).child(fmtCountdown(b.reset_time)))
                  .child(div().w(44).flex().justify_end().font_semibold().text_color(col).child(`${pct.toFixed(1)}%`))
              )
              .child(
                div().w_full().h(5).rounded(3).bg(t.raised)
                  .child(div().h_full().rounded(3).bg(col).w(`${Math.max(2, Math.round(pct))}%`))
              );
          }))
      ));
  }

  renderQuotaCard(t) {
    if (!this.quota?.ok) return null;
    const q = this.quota;
    const pct = Math.min(100, Math.max(0, (q.used / q.total) * 100));
    const fillCol = pct >= 85 ? t.ansi1 : pct >= 65 ? t.blocked : t.accent;
    return v_flex().p(10).gap(6).rounded(8).bg(t.raised).border(1).border_color(t.border)
      .child(
        h_flex().items_center().gap(6)
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(`套餐额度 · ${q.name}`))
          .child(div().flex_1())
          .child(div().text_size(11).font_medium().text_color(t.foreground).child(`${fmtBytes(q.used)} / ${fmtBytes(q.total)}`))
      )
      .child(
        div().w_full().h(6).rounded(3).bg(t.background)
          .child(div().h_full().rounded(3).bg(fillCol).w(`${Math.max(2, Math.round(pct))}%`))
      )
      .child(
        h_flex().items_center().gap(8).text_size(10.5).text_color(t.dim)
          .child(`已用 ${pct.toFixed(1)}%`)
          .child(`↑ ${fmtBytes(q.upload, true)} · ↓ ${fmtBytes(q.download, true)}`)
          .child(div().flex_1())
          .when(q.rem_days >= 0, el => el.child(`剩 ${q.rem_days} 天 (${q.expire_str})`))
      );
  }

  render(cx) {
    const t = theme();
    const m = this.machine || targetMachine();

    const days = this.data?.days ?? [];
    const today = this.data?.today ?? "";
    const todayEntry = days.find(d => d.day === today) ?? { bytes: 0, calls: 0, sessions: 0, exact: false };
    const totalBytes = days.reduce((s, d) => s + (d.bytes || 0), 0);
    const totalCalls = days.reduce((s, d) => s + (d.calls || 0), 0);
    const totalPrompt = days.reduce((s, d) => s + (d.prompt_tok || 0), 0);
    const totalCache = days.reduce((s, d) => s + (d.cache_tok || 0), 0);
    const cacheRate = totalPrompt > 0 ? `${((totalCache / totalPrompt) * 100).toFixed(1)}%` : "—";
    const selEntry = days.find(d => d.day === this.selectedDay) ?? days[days.length - 1] ?? null;

    const rangeBtn = (daysNum, label) => {
      const on = this.daysRange === daysNum;
      return div().id(`tr-${daysNum}d`).h(22).px(6).flex().items_center().rounded(5).text_size(10.5).cursor_pointer()
        .when(on, el => el.bg(t.selected))
        .text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(on ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.setRange(daysNum, cx))
        .child(label);
    };

    const kpiCard = (id, title, value, sub, accentCol = t.foreground) =>
      v_flex().id(id).flex_1().min_w(0).p(8).rounded(7).bg(t.raised).border(1).border_color(t.border).gap(2)
        .child(div().text_size(10).text_color(t.muted).child(title))
        .child(div().text_size(14.5).font_semibold().text_color(accentCol).child(value))
        .child(div().text_size(10).text_color(t.dim).truncate().child(sub));

    const quotaCard = this.renderQuotaCard(t);
    const agyUsageCard = this.renderAgyUsageCard(t);

    return v_flex().id(this.isDialog ? "traffic-dialog-root" : "traffic-remote-root").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .when(Boolean(this.focus), el => el.track_focus(this.focus).on_key_down((e, cx) => {
        if (e.key === "escape" && props()?.overlay) {
          closeOverlay(props().overlay);
          cx.stop_propagation();
        }
      }))
      // Top header
      .child(
        h_flex().h(this.isDialog ? 44 : 38).px(12).gap(6).flex_none().items_center().border_b(1).border_color(t.border)
          .child(svg("mods/traffic-remote/traffic.svg").size(14).text_color(t.accent))
          .child(div().text_size(this.isDialog ? 13.5 : 12.5).font_semibold().child("AGY 用量"))
          .when(Boolean(m), el => el.child(
            div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(m)
          ))
          .child(div().flex_1())
          .child(
            h_flex().p(2).gap(1).rounded(6).bg(t.raised)
              .child(rangeBtn(7, "7天"))
              .child(rangeBtn(14, "14天"))
              .child(rangeBtn(30, "30天"))
          )
          .when(!this.isDialog, el => el.child(
            div().id("tr-expand").h(22).px(7).flex().items_center().rounded(5).text_size(10.5).cursor_pointer()
              .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("展开宽屏大看板 (支持 30 天柱状图)")
              .on_click(() => openOverlay({
                mod: "traffic-remote",
                kind: "dialog",
                width: 880,
                height: 640,
                props: { dialog: true, daysRange: this.daysRange, metric: this.metric, selectedDay: this.selectedDay },
              }))
              .child("大看板")
          ))
          .child(
            div().id("tr-refresh").h(22).px(7).flex().items_center().rounded(5).text_size(10.5).cursor_pointer()
              .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { this.refreshQuota(cx); this.refresh(cx, true); this.refreshAgyUsage(cx, true); })
              .child(this.loading ? "…" : "刷新")
          )
          .when(this.isDialog, el => el.child(
            div().id("tr-close").h(22).px(7).flex().items_center().rounded(5).text_size(10.5).cursor_pointer()
              .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => { if (props()?.overlay) closeOverlay(props().overlay); })
              .child("关闭")
          ))
      )
      // Error banner
      .when(Boolean(this.error), el => el.child(
        div().mx(12).mt(8).p(8).rounded(6).bg(t.ansi1 + "20").text_size(11.5).text_color(t.ansi1).child(this.error)
      ))
      // Scrollable dashboard content
      .child(
        v_flex().id("traffic-scroll").flex_1().min_h(0).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll).p(12).gap(10)
          .when(this.loading && !this.data, el => el.child(
            div().py(32).flex().justify_center().text_size(12).text_color(t.muted).child("正在加载流量看板…")
          ))
          // KPI Cards (4-in-a-row in dialog, 2x2 in sidebar)
          .when(Boolean(this.data), el => el.child(
            this.isDialog
              ? h_flex().gap(8)
                  .child(kpiCard("kpi-today", todayEntry.exact ? "今日流量 · 实测" : "今日流量 · 估算", fmtBytes(todayEntry.bytes), `${todayEntry.calls} 请求 · ${todayEntry.sessions} 会话`))
                  .child(kpiCard("kpi-total", `近 ${this.daysRange} 天流量`, fmtBytes(totalBytes), `日均 ${fmtBytes(totalBytes / Math.max(1, days.length))}`))
                  .child(kpiCard("kpi-calls", "LLM 请求数", totalCalls.toLocaleString(), `Prompt ${fmtTokens(totalPrompt)}`))
                  .child(kpiCard("kpi-cache", "缓存命中率", cacheRate, `命中 ${fmtTokens(totalCache)}`, t.ansi2))
              : v_flex().gap(6)
                  .child(
                    h_flex().gap(6)
                      .child(kpiCard("kpi-today", todayEntry.exact ? "今日流量 · 实测" : "今日流量 · 估算", fmtBytes(todayEntry.bytes), `${todayEntry.calls} 请求 · ${todayEntry.sessions} 会话`))
                      .child(kpiCard("kpi-total", `近 ${this.daysRange} 天流量`, fmtBytes(totalBytes), `日均 ${fmtBytes(totalBytes / Math.max(1, days.length))}`))
                  )
                  .child(
                    h_flex().gap(6)
                      .child(kpiCard("kpi-calls", "LLM 请求数", totalCalls.toLocaleString(), `Prompt ${fmtTokens(totalPrompt)}`))
                      .child(kpiCard("kpi-cache", "缓存命中率", cacheRate, `命中 ${fmtTokens(totalCache)}`, t.ansi2))
                  )
          ))
          // Vertical Bar Chart Card
          .when(days.length > 0, el => el.child(this.renderChart(days, today, selEntry?.day, t)))
          // Quotas (AGY account limits + Proxy subscription quota)
          .when(Boolean(agyUsageCard || quotaCard), el => el.child(
            this.isDialog && agyUsageCard && quotaCard
              ? h_flex().gap(8).items_start()
                  .child(div().flex_1().min_w(0).child(agyUsageCard))
                  .child(div().flex_1().min_w(0).child(quotaCard))
              : v_flex().gap(8)
                  .when(Boolean(agyUsageCard), x => x.child(agyUsageCard))
                  .when(Boolean(quotaCard), x => x.child(quotaCard))
          ))
          // Selected Day Breakdown Card
          .when(Boolean(selEntry), el => {
            const maxSessBytes = Math.max(1, ...(selEntry.top_sessions ?? []).map(s => s.est_bytes || 0));
            return el.child(
              v_flex().p(10).gap(7).rounded(8).bg(t.raised).border(1).border_color(t.border)
                .child(
                  h_flex().items_center().gap(6)
                    .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(`${selEntry.day} 明细`))
                    .child(
                      div().px(4).py(1).rounded(3).text_size(9.5)
                        .bg(selEntry.exact ? t.ansi2 + "24" : t.dim + "20")
                        .text_color(selEntry.exact ? t.ansi2 : t.dim)
                        .child(selEntry.exact ? "实测" : "估算")
                    )
                    .child(div().flex_1())
                    .child(div().text_size(11).font_semibold().text_color(t.accent).child(fmtBytes(selEntry.bytes)))
                )
                .child(
                  h_flex().gap(10).text_size(10.5).text_color(t.dim)
                    .child(`${selEntry.calls.toLocaleString()} 请求`)
                    .child(`${selEntry.sessions} 会话`)
                    .child(`Prompt ${fmtTokens(selEntry.prompt_tok)}`)
                )
                .when(!selEntry.top_sessions?.length, x => x.child(
                  div().py(8).text_size(11).text_color(t.dim).child("当天无 AGY 请求记录")
                ))
                .children((selEntry.top_sessions ?? []).map(s => {
                  const spct = Math.max(4, Math.round(((s.est_bytes || 0) / maxSessBytes) * 100));
                  return v_flex().id(`sess-${selEntry.day}-${s.id}`).p(7).gap(4).rounded(6).bg(t.background)
                    .child(
                      h_flex().items_center().gap(6)
                        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(s.title))
                        .child(div().flex_none().text_size(11).font_medium().text_color(t.foreground).child(fmtBytes(s.est_bytes, true)))
                    )
                    .child(
                      div().w_full().h(3).rounded(2).bg(t.raised)
                        .child(div().h_full().rounded(2).bg(t.accent + "cc").w(`${spct}%`))
                    )
                    .child(
                      h_flex().gap(8).text_size(10).text_color(t.dim)
                        .child(s.id)
                        .child(`${s.calls} req`)
                        .child(`prompt ${fmtTokens(s.prompt_tok)}`)
                    );
                }))
            );
          })
      );
  }
}
