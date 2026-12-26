// On-demand AGY CLI daily proxy traffic monitor (remote-dev / remote host).
// Combines exact mihomo_bridge.py /proc/<pid>/io logs (实测) with historical transcript token stats (估算).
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
} from "herdr";

function targetMachine() {
  const sp = spaces().find(s => s.active);
  if (sp?.machine) return sp.machine;
  const avail = machines().find(m => m.name && m.layout !== "unavailable");
  return avail?.name ?? null;
}

function fmtBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return "0 B";
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return String(v);
}

function fmtDayLabel(day, today, yesterday) {
  if (day === today) return `今天 · ${day.slice(5)}`;
  if (day === yesterday) return `昨天 · ${day.slice(5)}`;
  return day.slice(5);
}

const TRAFFIC_STATS_PY = `
import glob, json, os, sqlite3, sys
from collections import defaultdict
from datetime import datetime, timezone, timedelta

days_back = int(sys.argv[1]) if len(sys.argv) > 1 else 14
CST = timezone(timedelta(hours=8))
now = datetime.now(CST)
today_str = now.strftime("%Y-%m-%d")
yest_str = (now - timedelta(days=1)).strftime("%Y-%m-%d")
cutoff_dt = (now - timedelta(days=days_back - 1)).replace(hour=0, minute=0, second=0, microsecond=0)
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

# 1. Read exact mihomo_traffic.jsonl deltas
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

# 3. Scan brain transcripts modified within window
brain_dir = os.path.join(cli_dir, "brain")
daily = defaultdict(lambda: {"calls": 0, "prompt_tok": 0, "out_tok": 0, "sessions": set(), "sess_map": defaultdict(lambda: {"calls": 0, "prompt_tok": 0, "hint": ""})})

def parse_ts(s):
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).astimezone(CST)
    except Exception:
        return None

if os.path.isdir(brain_dir):
    with os.scandir(brain_dir) as it:
        for entry in it:
            if not entry.is_dir():
                continue
            tfile = os.path.join(entry.path, ".system_generated", "logs", "transcript.jsonl")
            if not os.path.isfile(tfile):
                tfile = os.path.join(entry.path, ".system_generated", "logs", "transcript_full.jsonl")
            if not os.path.isfile(tfile):
                continue
            try:
                if os.stat(tfile).st_mtime < cutoff_ts:
                    continue
            except OSError:
                continue
            cid = entry.name
            first_hint = ""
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
                        if not dt or dt < cutoff_dt:
                            continue
                        day = dt.strftime("%Y-%m-%d")
                        pt = int(o.get("input_tokens") or 0) + int(o.get("cache_read_tokens") or 0)
                        ot = int(o.get("output_tokens") or 0)
                        d = daily[day]
                        d["calls"] += 1
                        d["prompt_tok"] += pt
                        d["out_tok"] += ot
                        d["sessions"].add(cid)
                        sm = d["sess_map"][cid]
                        sm["calls"] += 1
                        sm["prompt_tok"] += pt
                        if not sm["hint"] and first_hint:
                            sm["hint"] = first_hint
            except OSError:
                continue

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

# 5. Assemble sorted day list (newest first)
all_days = []
for i in range(days_back):
    day = (now - timedelta(days=i)).strftime("%Y-%m-%d")
    d = daily.get(day)
    ex_b = exact_by_day.get(day, 0)
    calls = d["calls"] if d else 0
    sess_cnt = len(d["sessions"]) if d else 0
    pt = d["prompt_tok"] if d else 0
    ot = d["out_tok"] if d else 0
    # Calibrated wire estimate: ~8 bytes/prompt-token + 4 bytes/output-token (matches 5.27B tok -> ~42-47 GB wire)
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
    this.machine = null;
    this.daysRange = 7;
    this.loading = false;
    this.error = null;
    this.data = null;
    this.updatedAt = 0;
    this.selectedDay = null;
    this.scroll = ScrollHandle.new();

    if (!checking()) {
      cx.timer.every(60000, cx => {
        if (window()?.active !== false && this.data) {
          this.refresh(cx, false);
        }
      });
    }
  }

  refresh(cx, force = false) {
    if (checking() || this.loading) return;
    const m = targetMachine();
    if (!m) {
      this.error = "未检测到远程主机";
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
          timeout: 12000,
        }).catch(e => ({ code: 1, stderr: String(e) }));
        if (r?.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout.trim());
          if (parsed?.ok) {
            this.data = parsed;
            this.updatedAt = Date.now();
            if (!this.selectedDay && parsed.days?.length) {
              const firstActive = parsed.days.find(d => d.bytes > 0) ?? parsed.days[0];
              this.selectedDay = firstActive.day;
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

  render(cx) {
    const t = theme();
    const m = targetMachine();
    if (!checking() && m && (!this.data && !this.loading && !this.error || this.machine && this.machine !== m)) {
      this.refresh(cx, true);
    }

    const days = this.data?.days ?? [];
    const today = this.data?.today ?? "";
    const yesterday = this.data?.yesterday ?? "";
    const todayEntry = days.find(d => d.day === today) ?? { bytes: 0, calls: 0, sessions: 0, exact: false };
    const totalBytes = days.reduce((s, d) => s + (d.bytes || 0), 0);
    const totalCalls = days.reduce((s, d) => s + (d.calls || 0), 0);
    const maxBytes = Math.max(1, ...days.map(d => d.bytes || 0));
    const selEntry = days.find(d => d.day === this.selectedDay) ?? days[0] ?? null;

    const barColor = bytes => {
      const gb = bytes / (1024 * 1024 * 1024);
      if (gb >= 10) return t.ansi1;
      if (gb >= 3) return t.blocked;
      return t.accent;
    };

    const pillBtn = (id, label, active, onClick) =>
      div().id(id).h(22).px(7).flex().items_center().rounded(5).text_size(11).cursor_pointer()
        .bg(active ? t.selected : t.raised)
        .text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(onClick)
        .child(label);

    return v_flex().id("traffic-remote-root").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      // Header
      .child(
        h_flex().h(38).px(12).gap(6).flex_none().items_center().border_b(1).border_color(t.border)
          .child(svg("mods/traffic-remote/traffic.svg").size(14).text_color(t.accent))
          .child(div().text_size(12.5).font_semibold().child("AGY Traffic"))
          .when(Boolean(m), el => el.child(
            div().px(5).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.muted).child(m)
          ))
          .child(div().flex_1())
          .child(pillBtn("tr-7d", "7d", this.daysRange === 7, (_e, cx) => this.setRange(7, cx)))
          .child(pillBtn("tr-14d", "14d", this.daysRange === 14, (_e, cx) => this.setRange(14, cx)))
          .child(
            div().id("tr-refresh").h(22).px(7).flex().items_center().rounded(5).text_size(11).cursor_pointer()
              .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.refresh(cx, true))
              .child(this.loading ? "…" : "刷新")
          )
      )
      // KPI summary strip
      .child(
        h_flex().px(12).py(9).gap(8).flex_none().border_b(1).border_color(t.border)
          .child(
            v_flex().flex_1().min_w(0).p(8).rounded(7).bg(t.raised).gap(2)
              .child(div().text_size(10.5).text_color(t.muted).child(todayEntry.exact ? "今日 (实测)" : "今日 (估算)"))
              .child(div().text_size(14).font_semibold().text_color(t.foreground).child(fmtBytes(todayEntry.bytes)))
              .child(div().text_size(10.5).text_color(t.dim).child(`${todayEntry.calls} 次请求 · ${todayEntry.sessions} 会话`))
          )
          .child(
            v_flex().flex_1().min_w(0).p(8).rounded(7).bg(t.raised).gap(2)
              .child(div().text_size(10.5).text_color(t.muted).child(`近 ${this.daysRange} 天合计`))
              .child(div().text_size(14).font_semibold().text_color(t.foreground).child(fmtBytes(totalBytes)))
              .child(div().text_size(10.5).text_color(t.dim).child(`${totalCalls.toLocaleString()} 次请求`))
          )
      )
      // Live mihomo bar
      .when(Boolean(this.data), el => el.child(
        h_flex().px(12).py(6).gap(6).flex_none().items_center().border_b(1).border_color(t.border).text_size(11)
          .child(div().size(6).rounded(3).bg((this.data.live_mihomo_count ?? 0) > 0 ? t.ansi2 : t.dim))
          .child(div().text_color(t.muted).child(`活跃 mihomo: ${this.data.live_mihomo_count ?? 0}`))
          .child(div().text_color(t.dim).child(`(当前会话累计 ${fmtBytes(this.data.live_mihomo_bytes ?? 0)})`))
      ))
      // Error banner
      .when(Boolean(this.error), el => el.child(
        div().mx(12).mt(8).p(8).rounded(6).bg(t.ansi1 + "20").text_size(11.5).text_color(t.ansi1).child(this.error)
      ))
      // Main scrollable body
      .child(
        v_flex().id("traffic-scroll").flex_1().min_h(0).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll).px(12).py(8).gap(6)
          .when(this.loading && !this.data, el => el.child(
            div().py(24).flex().justify_center().text_size(12).text_color(t.muted).child("正在读取 remote-dev 流量记录…")
          ))
          // Daily bars
          .children(days.map(d => {
            const isSel = selEntry && selEntry.day === d.day;
            const pct = d.bytes > 0 ? Math.max(4, Math.round((d.bytes / maxBytes) * 100)) : 0;
            const col = barColor(d.bytes);
            return v_flex().id(`day-${d.day}`).p(8).gap(5).rounded(7).cursor_pointer()
              .bg(isSel ? t.selected : t.raised)
              .hover(s => s.bg(isSel ? t.selected : t.hover))
              .on_click((_e, cx) => { this.selectedDay = d.day; cx.notify(); })
              .child(
                h_flex().items_center().gap(6)
                  .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(fmtDayLabel(d.day, today, yesterday)))
                  .child(
                    div().px(4).py(1).rounded(3).text_size(9.5)
                      .bg(d.exact ? t.ansi2 + "24" : t.dim + "20")
                      .text_color(d.exact ? t.ansi2 : t.dim)
                      .child(d.exact ? "实测" : "估算")
                  )
                  .child(div().flex_1())
                  .child(div().text_size(12).font_semibold().text_color(d.bytes > 0 ? t.foreground : t.dim).child(fmtBytes(d.bytes)))
              )
              // Progress bar
              .child(
                div().w_full().h(5).rounded(3).bg(t.background)
                  .when(pct > 0, b => b.child(div().h_full().rounded(3).bg(col).w(`${pct}%`)))
              )
              .child(
                h_flex().items_center().gap(8).text_size(10.5).text_color(t.dim)
                  .child(`${d.calls.toLocaleString()} req`)
                  .child(`${d.sessions} sess`)
                  .when(d.prompt_tok > 0, el => el.child(`prompt ${fmtTokens(d.prompt_tok)}`))
              );
          }))
          // Selected day top sessions breakdown
          .when(Boolean(selEntry && selEntry.top_sessions?.length), el => el.child(
            v_flex().mt(6).pt(8).gap(6).border_t(1).border_color(t.border)
              .child(
                h_flex().items_center().justify_between()
                  .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(`${selEntry.day} Top 会话`))
                  .child(div().text_size(10.5).text_color(t.dim).child("按 Prompt Tokens 排序"))
              )
              .children(selEntry.top_sessions.map(s =>
                v_flex().id(`sess-${selEntry.day}-${s.id}`).p(7).gap(2).rounded(6).bg(t.raised)
                  .child(
                    h_flex().items_center().gap(6)
                      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(s.title))
                      .child(div().flex_none().text_size(11).font_medium().text_color(t.accent).child(fmtBytes(s.est_bytes)))
                  )
                  .child(
                    h_flex().items_center().gap(8).text_size(10.5).text_color(t.dim)
                      .child(s.id)
                      .child(`${s.calls} req`)
                      .child(`prompt ${fmtTokens(s.prompt_tok)}`)
                  )
              ))
          ))
      );
  }
}
