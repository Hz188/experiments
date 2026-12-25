// On-demand GPU AutoQueue (`aq`) Jobs & remote host status panel.
// Zero background polling when closed or when no tasks are running/queued.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  spaces,
  machines,
  focused,
  panes,
  agents,
  exec,
  theme,
  settings,
  window,
  props,
  setShared,
  run,
  notify,
  checking,
} from "herdr";

function targetMachine() {
  const sp = spaces().find(s => s.active);
  if (sp?.machine) return sp.machine;
  const avail = machines().find(m => m.name && m.layout !== "unavailable");
  return avail?.name ?? null;
}

function fmtDuration(sec) {
  if (sec === null || sec === undefined || sec < 0) return "-";
  const s = Math.floor(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ""}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
}

function taskDuration(task) {
  const st = String(task.state || "").toUpperCase();
  const now = Date.now() / 1000;
  if (["QUEUED", "PENDING", "WAITING"].includes(st)) {
    return task.queue_time ? `排 ${fmtDuration(Math.max(0, now - task.queue_time))}` : "-";
  }
  const start = task.started_at || task.allocated_at || task.queue_time;
  if (!start) return "-";
  const end = task.finished_at || now;
  const runStr = fmtDuration(Math.max(0, end - start));
  if (task.queue_time && task.started_at && (task.started_at - task.queue_time) >= 5) {
    return `跑 ${runStr} · 排 ${fmtDuration(task.started_at - task.queue_time)}`;
  }
  return st === "RUNNING" ? `跑 ${runStr}` : runStr;
}

function taskCardType(task) {
  const raw = String(task?.remote?.to_card || "").trim().toLowerCase();
  if (raw === "h" || raw === "b" || raw === "gb") return raw;
  const name = String(task?.remote?.to_name || "").toUpperCase();
  if (name.includes("GB")) return "gb";
  if (name.includes("HZZ") || name.includes("-H")) return "h";
  if (name.includes("BZZ") || name.includes("-B")) return "b";
  return "";
}

function cardBadge(card, t) {
  if (card === "h") return { label: "H", color: t.ansi4, bg: t.ansi4 + "24" };
  if (card === "b") return { label: "B", color: t.ansi6, bg: t.ansi6 + "24" };
  if (card === "gb") return { label: "GB", color: t.ansi5, bg: t.ansi5 + "24" };
  return null;
}

function shortClusterName(task) {
  const name = String(task?.remote?.to_name || "").trim();
  if (!name) return "";
  const parts = name.split("-").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : name;
}

function taskJobId(task) {
  return String(task?.remote?.to_job || task?.job || "").trim();
}

function shortJobId(jobId) {
  const s = String(jobId || "").trim();
  if (!s) return "";
  return s.length > 6 ? s.slice(-6) : s;
}

function formatWaitHint(waitVal) {
  if (!waitVal) return "";
  if (typeof waitVal === "string") return waitVal.trim();
  if (typeof waitVal === "number" && waitVal > 0) return `预计 ${fmtDuration(waitVal)}`;
  if (typeof waitVal === "object") {
    const est = waitVal.eta_secs ?? waitVal.est_secs ?? waitVal.min_secs ?? waitVal.secs;
    const text = waitVal.text || waitVal.summary || waitVal.message;
    if (text) return String(text);
    if (typeof est === "number" && est > 0) return `预计 ${fmtDuration(est)}`;
  }
  return "";
}

function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function taskDateKey(task) {
  const ts = task.queue_time || task.started_at || task.finished_at;
  if (!ts || ts <= 0) return "未知日期";
  return localDateKey(ts * 1000);
}

function formatDateLabel(dateKey, todayKey, yestKey) {
  if (dateKey === todayKey) return `今天 (${dateKey.slice(5)})`;
  if (dateKey === yestKey) return `昨天 (${dateKey.slice(5)})`;
  return dateKey;
}

function formatClockTime(sec, includeDate = false, withSeconds = false) {
  if (!sec || sec <= 0) return "";
  const d = new Date(sec * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const hm = withSeconds ? `${hh}:${mi}:${ss}` : `${hh}:${mi}`;
  return includeDate ? `${mm}-${dd} ${hm}` : hm;
}

function formatNodesSummary(task) {
  if (Array.isArray(task.members) && task.members.length > 0) {
    const nums = task.members.map(m => m.node).filter(n => n !== null && n !== undefined);
    if (nums.length === 1) return `node:${nums[0]}`;
    if (nums.length <= 4) return `nodes:${nums.join(",")}`;
    return `nodes:${nums.slice(0, 3).join(",")}+${nums.length - 3}`;
  }
  return task.node ? `node:${task.node}` : "";
}

function summarizeHealthCards(cards) {
  if (!Array.isArray(cards) || !cards.length) return null;
  let utilSum = 0;
  let memUsed = 0;
  let memTotal = 0;
  let pwrSum = 0;
  let pwrLimSum = 0;
  let busyCnt = 0;
  for (const c of cards) {
    utilSum += Number(c.util || 0);
    memUsed += Number(c.mem_used_mb || 0);
    memTotal += Number(c.mem_total_mb || 0);
    pwrSum += Number(c.power_w || 0);
    pwrLimSum += Number(c.power_limit_w || 0);
    if (String(c.kind || "").toLowerCase() !== "idle" || Number(c.util || 0) >= 10) busyCnt++;
  }
  const n = cards.length;
  return {
    count: n,
    busyCnt,
    avgUtil: Math.round(utilSum / n),
    avgMemUsedG: Math.round(memUsed / n / 1024),
    avgMemTotalG: Math.round(memTotal / n / 1024),
    avgPowerW: Math.round(pwrSum / n),
    avgPowerLimW: Math.round(pwrLimSum / n),
  };
}

function groupCardsByNode(cards) {
  const map = new Map();
  if (!Array.isArray(cards)) return map;
  for (const c of cards) {
    const k = c.node ?? "?";
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(c);
  }
  return map;
}

function gpuDesc(task) {
  if (task.nnodes && task.nnodes > 0) return `${task.nnodes} nodes`;
  if (Array.isArray(task.gpus) && task.gpus.length) return `GPU ${task.gpus.join(",")}`;
  if (task.gpus_req) return `${task.gpus_req} GPU`;
  return "-";
}

function stateStyle(state, t) {
  const s = String(state || "").toUpperCase();
  if (s === "RUNNING") return { label: "RUNNING", color: t.ansi2, bg: t.ansi2 + "24" };
  if (s === "QUEUED" || s === "PENDING" || s === "WAITING") return { label: s, color: t.blocked, bg: t.blocked + "24" };
  if (s === "COMPLETED" || s === "DONE") return { label: "DONE", color: t.muted, bg: t.raised };
  if (s === "FAILED" || s === "ERROR" || s === "TIMEOUT") return { label: s, color: t.ansi1, bg: t.ansi1 + "24" };
  return { label: s || "?", color: t.dim, bg: t.raised };
}

const FETCH_JOBS_PY = `
import concurrent.futures, json, os, subprocess

env = os.environ.copy()
user = env.setdefault("AQ_USER", "<YOUR_USER>")
out = {"load": None, "status": None, "tasks": [], "bookings": {}, "error": None}

try:
    la = open("/proc/loadavg").read().strip().split()
    out["load"] = {"m1": float(la[0]), "m5": float(la[1]), "m15": float(la[2])}
except Exception:
    pass

try:
    rs = subprocess.run(["aq", "status", "--json"], capture_output=True, text=True, env=env, timeout=6)
    if rs.returncode == 0 and rs.stdout.strip():
        out["status"] = json.loads(rs.stdout)
except Exception as e:
    out["error"] = f"aq status: {e}"

try:
    rl = subprocess.run(["aq", "ls", "--all", "--json"], capture_output=True, text=True, env=env, timeout=8)
    if rl.returncode == 0 and rl.stdout.strip():
        data = json.loads(rl.stdout)
        if isinstance(data, list):
            out["tasks"] = data[:50]
    elif rl.returncode != 0:
        msg = (rl.stderr or rl.stdout or "").strip()
        if msg and "没有任务" not in msg:
            out["error"] = msg
except Exception as e:
    out["error"] = f"aq ls: {e}"

# Fetch my bookings per distinct job_id in parallel (fast, <=6 jobs)
job_ids = []
for t in out["tasks"]:
    r = t.get("remote") or {}
    jid = r.get("to_job") or t.get("job")
    if jid and jid not in job_ids:
        job_ids.append(jid)

def fetch_book(jid):
    try:
        rb = subprocess.run(["aq", "book", "ls", "--job", str(jid), "--json"], capture_output=True, text=True, env=env, timeout=5)
        if rb.returncode == 0 and rb.stdout.strip():
            d = json.loads(rb.stdout)
            mine = [
                {
                    "id": b.get("id"),
                    "spec": b.get("spec"),
                    "span": b.get("span"),
                    "state": b.get("state"),
                    "state_text": b.get("state_text"),
                    "nnodes": b.get("nnodes"),
                    "start_at": b.get("start_at"),
                    "end_at": b.get("end_at"),
                    "level_text": b.get("level_text"),
                    "reason": b.get("reason"),
                }
                for b in (d.get("bookings") or [])
                if b.get("user") == user and b.get("state") in ("active", "approved", "pending")
            ]
            if mine:
                return (jid, mine)
    except Exception:
        pass
    return (jid, [])

if job_ids:
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(6, len(job_ids))) as ex:
        for jid, mine in ex.map(fetch_book, job_ids[:6]):
            if mine:
                out["bookings"][jid] = mine

print(json.dumps(out, ensure_ascii=False))
`;

const BORROW_SUBMIT_PY = `
import json, os, shlex, subprocess, sys

task = json.loads(sys.argv[1])
env = os.environ.copy()
env.setdefault("AQ_USER", "<YOUR_USER>")

def map_to_local(p):
    if not p:
        return p
    share = "/data/shared-alt"
    gpfs2 = "/data/shared"
    if p == share or p.startswith(share + "/"):
        return gpfs2 + p[len(share):]
    return p

cwd = map_to_local(task.get("cwd") or "")
if not cwd or not os.path.isdir(cwd):
    cwd = task.get("cwd") or "/root"

argv = ["aq", "submit", "--borrow", "--json"]

remote = task.get("remote") or {}
if remote.get("to_job"):
    argv += ["--job", str(remote["to_job"])]
elif remote.get("to_card"):
    argv += ["--on", str(remote["to_card"])]

nnodes = int(task.get("nnodes") or 0)
gpus_req = int(task.get("gpus_req") or 0)
if nnodes > 0:
    argv += ["--nodes", str(nnodes)]
elif gpus_req > 0:
    argv += ["-g", str(gpus_req)]

if task.get("machine_group"):
    argv += ["--machine-group", str(task["machine_group"])]
if int(task.get("topo_group") or 0) > 0:
    argv += ["--topo-group", str(int(task["topo_group"]))]
if task.get("notice"):
    argv += ["--notice"]
if remote.get("init"):
    argv += ["--init", str(remote["init"])]

# Custom log_path -> add _borrow suffix before extension (leave default aq remote/logs auto-named)
log_path = task.get("log_path") or ""
if log_path and "/data/remote/logs/" not in log_path:
    local_log = map_to_local(log_path)
    root_p, ext = os.path.splitext(local_log)
    if not root_p.endswith("_borrow"):
        borrow_log = f"{root_p}_borrow{ext}"
    else:
        borrow_log = local_log
    argv += ["--log", borrow_log]

orig_note = (task.get("note") or "").strip()
new_note = f"[borrow] {orig_note}" if orig_note else f"[borrow of t-{task.get('id')}]"
argv += ["--note", new_note[:200]]

cmd_str = (task.get("cmd") or "").strip()
if not cmd_str:
    print(json.dumps({"ok": False, "error": "原任务命令为空"}))
    raise SystemExit(0)

shell_ops = ("&&", "||", ";", "|", ">", "<", "\`", "$(")
if any(op in cmd_str for op in shell_ops):
    cmd_argv = ["bash", "-c", cmd_str]
else:
    try:
        cmd_argv = shlex.split(cmd_str)
    except ValueError:
        cmd_argv = ["bash", "-c", cmd_str]

argv += ["--"] + cmd_argv

r = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=20)
out = (r.stdout or "").strip()
err = (r.stderr or "").strip()
if r.returncode != 0:
    print(json.dumps({"ok": False, "error": err or out or f"exit {r.returncode}"}))
    raise SystemExit(0)

new_id = None
try:
    parsed = json.loads(out)
    new_id = parsed.get("id") or parsed.get("task_id")
except Exception:
    pass

# Spawn a lightweight detached bidirectional watcher on remote-dev:
# 1) If borrow task completes with exit_code == 0 and original is still queued -> cancel original.
# 2) If original starts running/completes while borrow task is still queued -> cancel borrow task.
# 3) If borrow task is preempted (119) / fails / canceled -> exit quietly, keeping original queued.
orig_id = task.get("id")
if new_id and orig_id:
    watcher_code = f"""
import json, os, subprocess, time
env = os.environ.copy()
env.setdefault("AQ_USER", "<YOUR_USER>")
new_id = {int(new_id)}
orig_id = {int(orig_id)}
deadline = time.time() + 24 * 3600
queued = {{"QUEUED", "PENDING", "WAITING"}}
active = queued | {{"RUNNING"}}
while time.time() < deadline:
    subprocess.run(["aq", "wait", f"t-{{new_id}}", "--no-alert", "--timeout", "120"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    r = subprocess.run(["aq", "ls", "--all", "--json"], env=env, capture_output=True, text=True, timeout=15)
    if r.returncode != 0 or not r.stdout.strip():
        time.sleep(10)
        continue
    try:
        tasks = json.loads(r.stdout)
    except Exception:
        time.sleep(10)
        continue
    cur = next((x for x in tasks if x.get("id") == new_id), None)
    orig = next((x for x in tasks if x.get("id") == orig_id), None)
    if not cur:
        break
    st = str(cur.get("state") or "").upper()
    orig_st = str((orig or {{}}).get("state") or "").upper()
    # If original already started running or completed while borrow is still queued, cancel borrow
    if st in queued and orig_st in ("RUNNING", "COMPLETED", "DONE"):
        subprocess.run(["aq", "cancel", f"t-{{new_id}}"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        break
    if st in active:
        continue
    if st in ("COMPLETED", "DONE") and cur.get("exit_code") == 0:
        if orig and orig_st in queued:
            subprocess.run(["aq", "cancel", f"t-{{orig_id}}"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    break
"""
    subprocess.Popen(
        ["python3", "-c", watcher_code],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
    )

print(json.dumps({"ok": True, "id": new_id, "stdout": out[:300]}))
`;

export default class JobsRemote extends View {
  init(_props, cx) {
    this.machine = null;
    this.loadInfo = null;
    this.aqStatus = null;
    this.tasks = [];
    this.jobBookings = {};
    this.loading = false;
    this.error = null;
    this.filter = "all"; // "active" | "all"
    this.cardFilter = "all"; // "all" | "h" | "b" | "gb"
    this.groupMode = "job"; // "job" | "date" | "flat"
    this.foldedDates = new Set();
    this.seenDates = new Set();
    this.foldedJobs = new Set();
    this.selectedId = null;
    this.drawerTab = "log"; // "log" | "detail"
    this.logLines = [];
    this.logLoading = false;
    this.confirmCancelId = null;
    this.confirmBorrowId = null;
    this.lastFetchAt = 0;
    this.waitingForMachine = false;

    if (checking()) return;
    if (targetMachine()) {
      this.refresh(cx, true);
    } else {
      // On app restart, remote SSH machines (e.g. remote-dev) may connect 1-3s after mount.
      this.waitingForMachine = true;
      let tries = 0;
      const pollConnect = cx => {
        if (this.machine || tries >= 15) {
          this.waitingForMachine = false;
          if (!this.machine) this.refresh(cx, true);
          return;
        }
        tries++;
        if (targetMachine()) {
          this.waitingForMachine = false;
          this.refresh(cx, true);
        } else {
          cx.timer.after(1000, pollConnect);
        }
      };
      cx.timer.after(800, pollConnect);
    }
    // Gentle 15s auto-refresh when active tasks exist, or auto-recover once remote reconnects
    cx.timer.every(15000, cx => {
      if (window()?.active === false || this.loading) return;
      const curM = targetMachine();
      if (!this.machine && curM) {
        this.refresh(cx, true);
        return;
      }
      const hasActive = this.tasks.some(x => ["RUNNING", "QUEUED", "PENDING", "WAITING"].includes(String(x.state || "").toUpperCase()));
      if (hasActive) this.refresh(cx, false);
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
    if (!force && this.machine === m && Date.now() - this.lastFetchAt < 10000) return;
    this.machine = m;
    this.loading = true;
    this.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exec("python3", ["-c", FETCH_JOBS_PY], { on: m, timeout: 12000 });
        if (r.code !== 0 || !r.stdout) {
          this.error = (r.stderr || r.stdout || `exit ${r.code}`).trim();
          return;
        }
        const parsed = JSON.parse(r.stdout);
        this.loadInfo = parsed.load || null;
        this.aqStatus = parsed.status || null;
        this.tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
        this.jobBookings = (parsed.bookings && typeof parsed.bookings === "object") ? parsed.bookings : {};
        this.error = parsed.error || null;
        this.lastFetchAt = Date.now();
        if (this.selectedId) {
          const hit = this.tasks.find(t => t.id === this.selectedId);
          if (hit) this.loadTaskLog(hit, cx);
        }
      } catch (e) {
        this.error = String(e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  loadTaskLog(task, cx) {
    if (!task) return;
    const st = String(task.state || "").toUpperCase();
    const isQueued = ["QUEUED", "PENDING", "WAITING"].includes(st);
    const buildQueuedSummary = () => {
      const lines = [`[排队中] t-${task.id} 尚未在 ${task.remote?.to_name || "目标集群"} 开始执行，日志文件尚未生成`];
      if (task.position > 0) {
        lines.push(`当前排位: 第 #${task.position} 位` + (task.ahead_same_node > 0 ? `（同机前 ${task.ahead_same_node} 个）` : ""));
      }
      if (Array.isArray(task.locked) && task.locked.length) {
        lines.push(`已锁节点: ${task.locked.length}/${task.nnodes || task.locked.length} 台 (trainer-${task.locked.join(",")})`);
      }
      const wh = formatWaitHint(task.wait);
      if (wh) lines.push(`排队说明: ${wh}`);
      if (task.reason) lines.push(`原因: ${task.reason}`);
      if (task.note) lines.push(`备注: ${task.note}`);
      if (task.log_path) lines.push(`开跑后日志: ${task.log_path}`);
      return lines;
    };

    if (!task.log_path || !this.machine) {
      this.logLines = isQueued ? buildQueuedSummary() : ["该任务没有可用的日志文件路径"];
      cx.notify();
      return;
    }
    if (isQueued) {
      this.logLines = buildQueuedSummary();
      this.logLoading = false;
      cx.notify();
      return;
    }
    const tid = task.id;
    const m = this.machine;
    this.logLoading = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exec("tail", ["-n", "80", task.log_path], { on: m, timeout: 6000 });
        if (this.selectedId !== tid) return;
        if (r.code !== 0) {
          this.logLines = [
            `日志暂不可读（可能尚未生成或已清理）`,
            `路径: ${task.log_path}`,
            (r.stderr || "").trim(),
          ].filter(Boolean);
        } else {
          const lines = (r.stdout || "").replace(/\n$/, "").split("\n");
          this.logLines = lines.length ? lines : ["(日志为空)"];
        }
      } catch (e) {
        if (this.selectedId === tid) this.logLines = [`读取日志失败: ${e}`];
      } finally {
        if (this.selectedId === tid) this.logLoading = false;
        cx.notify();
      }
    });
  }

  openLogInVim(task) {
    if (!task?.log_path) return;
    let p = String(task.log_path).replace(/\/+$/, "");
    const sharePrefix = "/data/shared-alt";
    const gpfs2Prefix = "/data/shared";
    if (p === sharePrefix || p.startsWith(sharePrefix + "/")) {
      p = gpfs2Prefix + p.slice(sharePrefix.length);
    }
    const idx = p.lastIndexOf("/");
    const folder = idx > 0 ? p.slice(0, idx) : "/root";
    run("terminal.open", {
      argv: ["vim", "-R", "+$", p],
      folder,
      place: "tab",
      name: `log:t-${task.id}`,
    });
  }

  insertLogToTerminal(logPath, cx) {
    if (!logPath) return;
    const f = focused();
    const allPanes = panes();
    const pane = (f?.pane ? allPanes.find(p => p.pane === f.pane) : null)
      || allPanes.find(p => p.focused)
      || null;
    const termAddr = pane?.terminal || f?.terminal || null;
    const isAgent = Boolean(pane?.status || (termAddr && agents().some(a => a.address === termAddr)));
    const termCwd = (pane?.cwd || f?.cwd || "").replace(/\/+$/, "");

    // Align GPFS mount alias with focused pane cwd so relative paths work cleanly
    let cleanPath = logPath.replace(/\/+$/, "");
    const sharePrefix = "/data/shared-alt";
    const gpfs2Prefix = "/data/shared";
    if (termCwd.startsWith(gpfs2Prefix) && (cleanPath === sharePrefix || cleanPath.startsWith(sharePrefix + "/"))) {
      cleanPath = gpfs2Prefix + cleanPath.slice(sharePrefix.length);
    }

    let displayPath = cleanPath;
    if (termCwd && cleanPath.startsWith(termCwd + "/")) {
      displayPath = cleanPath.slice(termCwd.length + 1);
    }

    const hasSpace = /\s/.test(displayPath);
    const snippet = isAgent
      ? (hasSpace ? `"${displayPath}" ` : `@${displayPath} `)
      : (hasSpace ? `'${displayPath.replace(/'/g, "'\\''")}' ` : `${displayPath} `);

    cx.write_to_clipboard(snippet);
    if (pane?.pane) run("pane.focus", { pane: pane.pane });
    run("terminal.paste");
  }

  openLogInIDev(logPath, cx) {
    if (!logPath || !this.machine) return;
    const m = this.machine;
    notify({ title: "正在用 iDev 打开完整日志", body: logPath.split("/").pop() || logPath, level: "info", timeout: 2200 });
    cx.spawn(async () => {
      const r = await exec(
        "/usr/bin/python3",
        ["/Users/<YOUR_USER>/.hammerspoon/open_in_idev.py", "--direct", "--on", m, "--file", logPath],
        { on: null, timeout: 12000 }
      ).catch(e => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) {
        notify({ title: "iDev 打开日志失败", body: (r.stderr || r.stdout || `exit ${r.code}`).trim(), level: "error", timeout: 4000 });
      }
    });
  }

  borrowSubmitTask(task, cx) {
    if (!task?.id || !this.machine) return;
    const m = this.machine;
    this.confirmBorrowId = null;
    notify({ title: "正在提交 --borrow 借卡任务", body: `保留原队列 t-${task.id}，日志加 _borrow 后缀`, level: "info", timeout: 2500 });
    const payload = {
      id: task.id,
      cmd: task.cmd,
      cwd: task.cwd,
      log_path: task.log_path,
      nnodes: task.nnodes,
      gpus_req: task.gpus_req,
      machine_group: task.machine_group,
      topo_group: task.topo_group,
      notice: task.notice,
      note: task.note,
      remote: task.remote ? { to_job: task.remote.to_job, to_card: task.remote.to_card, init: task.remote.init } : null,
    };
    cx.spawn(async cx => {
      try {
        const r = await exec("python3", ["-c", BORROW_SUBMIT_PY, JSON.stringify(payload)], {
          on: m,
          timeout: 25000,
        });
        let res = null;
        try { res = JSON.parse((r.stdout || "").trim()); } catch {}
        if (r.code === 0 && res?.ok) {
          const tid = res.id ? `t-${res.id}` : "已提交";
          notify({ title: "借卡任务已提交", body: `${tid}（成功后自动取消原排队 t-${task.id}，失败/被收回则保留）`, level: "info", timeout: 4000 });
        } else {
          const msg = res?.error || (r.stderr || r.stdout || `exit ${r.code}`).trim();
          notify({ title: "借卡提交失败", body: msg, level: "error", timeout: 4500 });
        }
      } catch (e) {
        notify({ title: "借卡提交异常", body: String(e), level: "error", timeout: 4500 });
      } finally {
        this.refresh(cx, true);
      }
    });
    cx.notify();
  }

  cancelTask(task, cx) {
    if (!task?.id || !this.machine) return;
    const m = this.machine;
    const tid = `t-${task.id}`;
    this.confirmCancelId = null;
    notify({ title: "正在取消 aq 任务", body: tid, level: "info", timeout: 2000 });
    cx.spawn(async cx => {
      try {
        const r = await exec("sh", ["-c", `AQ_USER=<YOUR_USER> aq cancel ${tid}`], { on: m, timeout: 8000 });
        if (r.code === 0) {
          notify({ title: "已取消任务", body: tid, level: "info", timeout: 2500 });
        } else {
          notify({ title: "取消失败", body: (r.stderr || r.stdout || `exit ${r.code}`).trim(), level: "error", timeout: 4000 });
        }
      } finally {
        this.refresh(cx, true);
      }
    });
    cx.notify();
  }

  render(cx) {
    const t = theme();
    const bare = props()?.bare === true;
    const m = this.machine || targetMachine();

    const activeStates = new Set(["RUNNING", "QUEUED", "PENDING", "WAITING"]);
    const queuedStates = new Set(["QUEUED", "PENDING", "WAITING"]);
    const mineTasks = this.tasks.filter(x => !x.user || x.user === "<YOUR_USER>");
    const cardTasks = this.cardFilter === "all"
      ? mineTasks
      : mineTasks.filter(x => taskCardType(x) === this.cardFilter);
    const runningTasks = cardTasks.filter(x => String(x.state || "").toUpperCase() === "RUNNING");
    const queuedTasks = cardTasks.filter(x => queuedStates.has(String(x.state || "").toUpperCase()));
    const runningCnt = runningTasks.length;
    const queuedCnt = queuedTasks.length;
    const visible = this.filter === "active"
      ? cardTasks.filter(x => activeStates.has(String(x.state || "").toUpperCase()))
      : cardTasks;

    // Aggregate live GPU & node metrics across currently running/queued tasks
    const runNodesTotal = runningTasks.reduce((acc, x) => acc + (x.members?.length || x.nnodes || (x.node ? 1 : 0)), 0);
    const allRunCards = [];
    for (const rt of runningTasks) {
      if (Array.isArray(rt.health?.cards)) allRunCards.push(...rt.health.cards);
    }
    const liveGpuSum = summarizeHealthCards(allRunCards);
    const lockedNodesTotal = queuedTasks.reduce((acc, x) => acc + (Array.isArray(x.locked) ? x.locked.length : 0), 0);
    const agentErr = this.aqStatus?.agent?.error || (this.aqStatus?.agent && this.aqStatus.agent.status !== "active" ? `status=${this.aqStatus.agent.status}` : "");
    const showSummaryStrip = Boolean(runningCnt > 0 || lockedNodesTotal > 0 || agentErr);

    const selectedTask = this.tasks.find(x => x.id === this.selectedId) || null;
    const loadColor = this.loadInfo
      ? (this.loadInfo.m1 >= 40 ? t.ansi1 : this.loadInfo.m1 >= 20 ? t.blocked : t.ansi2)
      : t.dim;
    const agentHost = this.aqStatus?.whoami?.host?.hostname || m || "";

    const cardPill = (id, label) => {
      const on = this.cardFilter === id;
      return div().id(`jobs-card-${id}`).px(5).py(1).rounded(4).cursor_pointer().text_size(10.5)
        .bg(on ? t.selected : t.raised).text_color(on ? t.accent : t.dim)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.cardFilter = id; cx.notify(); })
        .child(label);
    };

    return v_flex().id("jobs").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      // Row 1: Header (compact so ↻ never clips on narrow sidebars)
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(10).gap(5).items_center().min_w(0)
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).flex_none().child("我的排队"))
        .child(div().id("jobs-open-web").px(5).py(1).rounded(4).bg(t.raised).cursor_pointer().text_size(10.5).text_color(t.accent).flex_none()
          .hover(s => s.bg(t.hover))
          .tooltip("在浏览器打开 AutoQueue 看板 (https://your-queue-dashboard.example.com/)")
          .on_click((_e, cx) => {
            cx.spawn(async () => {
              await exec("/usr/bin/open", ["https://your-queue-dashboard.example.com/"], { on: null, timeout: 5000 }).catch(() => null);
            });
          })
          .child("看板 ↗"))
        .child(div().id("jobs-group-mode").px(5).py(1).rounded(4).cursor_pointer().text_size(10.5).flex_none()
          .bg(this.groupMode !== "flat" ? t.selected : t.raised)
          .text_color(this.groupMode !== "flat" ? t.accent : t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(
            this.groupMode === "job" ? "当前按 Job ID 分组（点击切换按日期）"
              : this.groupMode === "date" ? "当前按日期分组（点击切换平铺）"
              : "当前平铺列表（点击切换按 Job ID 分组）"
          )
          .on_click((_e, cx) => {
            this.groupMode = this.groupMode === "job" ? "date" : (this.groupMode === "date" ? "flat" : "job");
            cx.notify();
          })
          .child(this.groupMode === "job" ? "按Job" : (this.groupMode === "date" ? "按日" : "平铺")))
        .child(div().flex_1().min_w(0))
        .child(div().px(5).py(1).rounded(4).bg(runningCnt > 0 ? t.ansi2 + "24" : t.raised).text_size(10.5)
          .text_color(runningCnt > 0 ? t.ansi2 : t.dim).flex_none().child(`跑 ${runningCnt}`))
        .child(div().px(5).py(1).rounded(4).bg(queuedCnt > 0 ? t.blocked + "24" : t.raised).text_size(10.5)
          .text_color(queuedCnt > 0 ? t.blocked : t.dim).flex_none().child(`排 ${queuedCnt}`))
        .child(div().id("jobs-refresh").px(5).py(1).rounded(4).cursor_pointer().text_size(12).text_color(t.muted).flex_none()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("刷新任务列表")
          .on_click((_e, cx) => this.refresh(cx, true))
          .child("↻")))
      // Row 2: Host load + card filter + active/all strip
      .child(h_flex().h(28).flex_none().px(8).gap(4).items_center().min_w(0).bg(t.surface).border_b(1).border_color(t.border)
        .when(Boolean(this.loadInfo), el => el.child(
          h_flex().gap(4).items_center().flex_none()
            .tooltip(m ? `${m} load: ${this.loadInfo.m1.toFixed(1)} / ${this.loadInfo.m5.toFixed(1)} / ${this.loadInfo.m15.toFixed(1)}` : "")
            .child(div().size(6).rounded(3).bg(loadColor))
            .child(div().text_size(10.5).text_color(loadColor).child(`${this.loadInfo.m1.toFixed(1)}`))
        ))
        .child(div().flex_1().min_w(0))
        .child(cardPill("all", "全"))
        .child(cardPill("h", "H"))
        .child(cardPill("b", "B"))
        .child(cardPill("gb", "GB"))
        .child(div().w(1).h(12).bg(t.border).flex_none())
        .child(div().id("jobs-filter-active").px(5).py(1).rounded(4).cursor_pointer().text_size(10.5).flex_none()
          .bg(this.filter === "active" ? t.selected : t.raised).text_color(this.filter === "active" ? t.foreground : t.dim)
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { this.filter = "active"; cx.notify(); })
          .child("活跃"))
        .child(div().id("jobs-filter-all").px(5).py(1).rounded(4).cursor_pointer().text_size(10.5).flex_none()
          .bg(this.filter === "all" ? t.selected : t.raised).text_color(this.filter === "all" ? t.foreground : t.dim)
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { this.filter = "all"; cx.notify(); })
          .child(`全部(${cardTasks.length})`)))
      // Row 3 (conditional): Live GPU / node occupancy & agent health summary
      .when(showSummaryStrip, el => el.child(
        h_flex().min_h(24).flex_none().px(8).py(3).gap(6).items_center().min_w(0).bg(t.raised).border_b(1).border_color(t.border)
          .when(Boolean(agentErr), e => e.child(
            div().px(5).py(0).rounded(3).bg(t.ansi1 + "24").text_size(10).text_color(t.ansi1).flex_none().child(`agent 异常: ${agentErr}`)
          ))
          .when(runningCnt > 0, e => e.child(
            h_flex().gap(6).items_center().flex_1().min_w(0)
              .child(div().text_size(10.5).font_medium().text_color(t.ansi2).flex_none()
                .child(`在跑 ${runNodesTotal}机${liveGpuSum ? `·${liveGpuSum.count}卡` : ""}`))
              .when(Boolean(liveGpuSum), g => g.child(
                div().flex_1().min_w(0).truncate().text_size(10.5)
                  .text_color(liveGpuSum.avgUtil >= 50 ? t.ansi2 : (liveGpuSum.avgUtil > 0 ? t.blocked : t.dim))
                  .child(`GPU均 ${liveGpuSum.avgUtil}% · 显存 ${liveGpuSum.avgMemUsedG}/${liveGpuSum.avgMemTotalG}G · ${liveGpuSum.avgPowerW}W`)
              ))
          ))
          .when(lockedNodesTotal > 0, e => e.child(
            div().px(5).py(0).rounded(3).bg(t.ansi4 + "24").text_size(10).text_color(t.ansi4).flex_none()
              .child(`已锁 ${lockedNodesTotal} 台`)
          ))
      ))
      // Task list
      .child(v_flex().id("jobs-list").flex_1().min_h(100).overflow_y_scrollbar().p(8).gap(6)
        .when(Boolean(this.error), el => el.child(
          div().p(8).rounded(6).bg(t.ansi1 + "18").text_size(11.5).text_color(t.ansi1).child(this.error)
        ))
        .when(!this.error && !visible.length, el => el.child(
          v_flex().p(12).gap(4)
            .child(div().text_size(12).text_color(t.dim).child(
              this.waitingForMachine ? "正在等待远端机器连接…"
                : (this.loading ? "正在查询 aq 任务…"
                  : (this.filter === "active" ? "当前没有排队或运行中的 GPU 任务" : "当前筛选下暂无 aq 任务记录"))
            ))
            .when(Boolean(agentHost), e => e.child(div().text_size(11).text_color(t.dim).child(`CPU 提交机: ${agentHost} (H / B / GB)`)))
        ))
        .children((() => {
          const renderCard = (task, idx) => {
            const stUpper = String(task.state || "").toUpperCase();
            const st = stateStyle(task.state, t);
            const isSel = this.selectedId === task.id;
            const isLive = activeStates.has(stUpper);
            const isQueued = queuedStates.has(stUpper);
            const canBorrow = isQueued && !task.borrow;
            const borrowReadyNow = canBorrow && (
              task.wait?.why === "locked" || String(task.wait?.text || "").includes("--borrow")
            );
            const confirming = this.confirmCancelId === task.id;
            const confirmingBorrow = this.confirmBorrowId === task.id;
            const card = taskCardType(task);
            const cBadge = cardBadge(card, t);
            const cluster = shortClusterName(task);
            const jid = taskJobId(task);
            const jShort = shortJobId(jid);
            const clusterTag = cluster && jShort ? `${cluster}#${jShort}` : (cluster || jShort);
            const nodeTag = formatNodesSummary(task);
            const metaLeft = [gpuDesc(task), clusterTag, nodeTag].filter(Boolean).join(" · ");
            const isRunning = stUpper === "RUNNING";
            const gpuSum = isRunning ? summarizeHealthCards(task.health?.cards) : null;
            const lockedArr = Array.isArray(task.locked) ? task.locked : [];
            const lentNodes = Array.isArray(task.lent?.nodes) ? task.lent.nodes : [];
            const healthFindings = Array.isArray(task.health?.findings) ? task.health.findings : [];

            const alerts = [];
            if (task.borrow || task.borrowed) alerts.push("借卡");
            if (lentNodes.length) alerts.push(`借机:${lentNodes.join(",")}`);
            if (task.requeue) alerts.push("续训");
            if (task.idle) alerts.push("空闲");
            if (Array.isArray(task.stalled) && task.stalled.length) alerts.push("疑似卡住");
            if (task.overtime) alerts.push("超时");
            if (!isLive && typeof task.exit_code === "number" && task.exit_code !== 0) alerts.push(`exit ${task.exit_code}`);

            const queueParts = [];
            if (isQueued) {
              if (task.position && task.position > 0) queueParts.push(`排第 #${task.position} 位`);
              if (task.ahead_same_node && task.ahead_same_node > 0) queueParts.push(`同机前 ${task.ahead_same_node} 个`);
              if (lockedArr.length > 0) queueParts.push(`已锁 ${lockedArr.length}/${task.nnodes || lockedArr.length} 台(${lockedArr.join(",")})`);
              const wh = formatWaitHint(task.wait);
              if (wh) queueParts.push(wh);
            }
            if (isRunning && healthFindings.length > 0) {
              queueParts.push(healthFindings.map(f => (typeof f === "string" ? f : (f.text || f.message || ""))).filter(Boolean).join("; "));
            }
            if (!isLive && task.fail?.text) queueParts.push(task.fail.text);
            if (task.note) queueParts.push(task.note);
            if (task.reason) queueParts.push(task.reason);
            else if (task.stop_reason) queueParts.push(task.stop_reason);
            if (task.topo_hint) queueParts.push(task.topo_hint);

            const submitTs = task.queue_time || task.started_at || task.finished_at;
            const todayKeyNow = localDateKey(Date.now());
            const submitNeedDate = this.groupMode !== "date" && submitTs && localDateKey(submitTs * 1000) !== todayKeyNow;
            const submitStr = formatClockTime(submitTs, submitNeedDate, false);
            const submitFull = formatClockTime(submitTs, true, true);

            return v_flex().id(`job-${idx}`).p(8).gap(4).rounded(7).border_1().overflow_hidden().min_w(0)
              .border_color(isSel ? t.accent : (isQueued ? t.blocked + "66" : t.border))
              .bg(isSel ? t.selected : t.surface).cursor_pointer()
              .hover(s => s.bg(isSel ? t.selected : t.hover))
              .on_click((_e, cx) => {
                if (this.selectedId === task.id) {
                  this.selectedId = null;
                  this.logLines = [];
                } else {
                  this.selectedId = task.id;
                  this.logLines = [];
                  this.loadTaskLog(task, cx);
                }
                cx.notify();
              })
              .child(h_flex().gap(5).items_center().min_w(0)
                .child(div().px(5).py(1).rounded(4).bg(st.bg).text_size(10).font_semibold().text_color(st.color).flex_none().child(st.label))
                .when(Boolean(cBadge), e => e.child(
                  div().px(5).py(1).rounded(4).bg(cBadge.bg).text_size(10).font_semibold().text_color(cBadge.color).flex_none().child(cBadge.label)
                ))
                .child(div().text_size(11.5).font_medium().text_color(t.foreground).flex_none().child(`t-${task.id}`))
                .when(Boolean(submitStr), e => e.child(
                  div().text_size(10.5).text_color(t.dim).min_w(0).truncate()
                    .tooltip(`提交时间: ${submitFull}`)
                    .child(submitStr)
                ))
                .child(div().flex_1().min_w(0))
                .when(Boolean(task.log_path), e => e.child(
                  div().id(`job-at-${idx}`).px(4).py(1).rounded(4).bg(t.raised).text_size(10).font_medium().text_color(t.accent).flex_none().cursor_pointer().hover(s => s.bg(t.selected))
                    .tooltip("将日志路径 @ 插入到当前会话")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.insertLogToTerminal(task.log_path, cx);
                    })
                    .child("@")
                ))
                .when(Boolean(task.log_path), e => e.child(
                  div().id(`job-vim-${idx}`).px(4).py(1).rounded(4).bg(t.raised).text_size(10).font_medium().text_color(t.ansi2).flex_none().cursor_pointer().hover(s => s.bg(t.hover))
                    .tooltip("新开 Tab 用 vim 只读打开完整日志（自动跳至末尾，:q 关闭）")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.openLogInVim(task);
                    })
                    .child("Vim")
                ))
                .when(Boolean(task.log_path), e => e.child(
                  div().id(`job-idev-${idx}`).px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).flex_none().cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
                    .tooltip("在 iDev 中打开完整日志")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.openLogInIDev(task.log_path, cx);
                    })
                    .child("iDev")
                ))
                .when(canBorrow, e => e.child(
                  div().id(`job-borrow-${idx}`).px(5).py(1).rounded(4).flex_none().cursor_pointer().text_size(10)
                    .bg(confirmingBorrow ? t.blocked : (borrowReadyNow ? t.blocked + "28" : t.raised))
                    .text_color(confirmingBorrow ? "#ffffff" : (borrowReadyNow ? t.blocked : t.muted))
                    .hover(s => s.bg(t.blocked).text_color("#ffffff"))
                    .tooltip(borrowReadyNow
                      ? "当前有可借空卡！保留原排队并立刻提交 --borrow（日志加 _borrow；双向防重复）"
                      : "保留原排队并预先排队 --borrow 借卡（有空卡自动抢跑；双向防重复）")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      if (confirmingBorrow) this.borrowSubmitTask(task, cx);
                      else { this.confirmBorrowId = task.id; this.confirmCancelId = null; cx.notify(); }
                    })
                    .child(confirmingBorrow ? "确认借卡?" : "借卡")
                ))
                .when(isLive, e => e.child(
                  div().id(`job-cancel-${idx}`).px(5).py(1).rounded(4).flex_none().cursor_pointer().text_size(10)
                    .bg(confirming ? t.ansi1 : t.raised).text_color(confirming ? "#ffffff" : t.ansi1)
                    .hover(s => s.bg(t.ansi1).text_color("#ffffff"))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      if (confirming) this.cancelTask(task, cx);
                      else { this.confirmCancelId = task.id; this.confirmBorrowId = null; cx.notify(); }
                    })
                    .child(confirming ? "确认?" : "取消")
                )))
              .child(h_flex().gap(6).items_center().min_w(0)
                .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(metaLeft))
                .child(div().text_size(10.5).text_color(isQueued ? t.blocked : t.muted).flex_none().child(taskDuration(task))))
              .when(Boolean(gpuSum), e => e.child(
                h_flex().gap(5).items_center().min_w(0).px(5).py(2).rounded(4).bg(t.raised)
                  .child(div().size(6).rounded(3).flex_none()
                    .bg(gpuSum.avgUtil >= 50 ? t.ansi2 : (gpuSum.avgUtil > 0 ? t.blocked : t.dim)))
                  .child(div().text_size(10).font_medium().flex_none()
                    .text_color(gpuSum.avgUtil >= 50 ? t.ansi2 : (gpuSum.avgUtil > 0 ? t.blocked : t.dim))
                    .child(`GPU ${gpuSum.avgUtil}%`))
                  .child(div().text_size(10).text_color(t.muted).flex_none()
                    .child(`显存 ${gpuSum.avgMemUsedG}/${gpuSum.avgMemTotalG}G`))
                  .child(div().text_size(10).text_color(t.dim).flex_1().min_w(0).truncate()
                    .child(`${gpuSum.avgPowerW}/${gpuSum.avgPowerLimW}W · 忙${gpuSum.busyCnt}/${gpuSum.count}`))
                  .child(div().id(`job-gpu-${idx}`).px(4).py(0).rounded(3).bg(t.selected).text_size(9.5).text_color(t.accent).flex_none().cursor_pointer()
                    .tooltip("查看每台机器/每张卡的实时指标")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.selectedId = task.id;
                      this.drawerTab = "detail";
                      cx.notify();
                    })
                    .child("卡况"))
              ))
              .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(task.cmd || "(no command)"))
              .when(queueParts.length > 0 || alerts.length > 0, e => e.child(
                h_flex().gap(5).items_center().min_w(0)
                  .when(alerts.length > 0, el => el.child(
                    div().px(4).py(0).rounded(3).bg(t.blocked + "22").text_size(10).text_color(t.blocked).flex_none().child(alerts.join(" · "))
                  ))
                  .when(queueParts.length > 0, el => el.child(
                    div().flex_1().min_w(0).truncate().text_size(10.5).text_color(isQueued ? t.blocked : t.dim).child(queueParts.join(" · "))
                  ))
              ));
          };

          if (this.groupMode === "flat") {
            return visible.map((task, idx) => renderCard(task, idx));
          }

          if (this.groupMode === "job") {
            const jobMap = new Map();
            visible.forEach((task, idx) => {
              const jid = taskJobId(task) || "unknown-job";
              if (!jobMap.has(jid)) {
                jobMap.set(jid, {
                  jid,
                  name: String(task?.remote?.to_name || "").trim(),
                  card: taskCardType(task),
                  items: [],
                });
              }
              jobMap.get(jid).items.push({ task, idx });
            });

            // Active jobs first, then by newest task timestamp
            const groups = [...jobMap.values()].sort((a, b) => {
              const aAct = a.items.some(x => activeStates.has(String(x.task.state || "").toUpperCase())) ? 1 : 0;
              const bAct = b.items.some(x => activeStates.has(String(x.task.state || "").toUpperCase())) ? 1 : 0;
              if (aAct !== bAct) return bAct - aAct;
              const aTs = Math.max(...a.items.map(x => x.task.queue_time || x.task.started_at || 0));
              const bTs = Math.max(...b.items.map(x => x.task.queue_time || x.task.started_at || 0));
              return bTs - aTs;
            });

            const out = [];
            groups.forEach((g, gi) => {
              const gRun = g.items.filter(x => String(x.task.state || "").toUpperCase() === "RUNNING").length;
              const gQueue = g.items.filter(x => queuedStates.has(String(x.task.state || "").toUpperCase())).length;
              const folded = this.foldedJobs.has(g.jid);
              const badge = cardBadge(g.card, t);
              const jShort = shortJobId(g.jid);
              const label = g.name ? `${g.name}` : g.jid;
              const tsList = g.items.map(x => x.task.queue_time || x.task.started_at || 0).filter(v => v > 0);
              const firstTs = tsList.length ? Math.min(...tsList) : 0;
              const lastTs = tsList.length ? Math.max(...tsList) : 0;
              const firstStr = formatClockTime(firstTs, true, false);
              const lastStr = formatClockTime(lastTs, true, false);
              const books = Array.isArray(this.jobBookings?.[g.jid]) ? this.jobBookings[g.jid] : [];
              const activeBook = books.find(b => b.state === "active") || books[0] || null;
              const bookTip = activeBook
                ? `\n预约 #${activeBook.id} (${activeBook.state_text || activeBook.state}): ${activeBook.spec || ""} · ${activeBook.span || ""}${activeBook.reason ? ` · ${activeBook.reason}` : ""}`
                : "";
              const timeTip = firstStr ? `\n首任务: ${firstStr}${lastStr && lastStr !== firstStr ? ` · 最近: ${lastStr}` : ""}` : "";

              out.push(
                v_flex().id(`job-grp-${gi}`).px(6).py(4).gap(2).rounded(5).bg(t.raised).cursor_pointer().flex_none().min_w(0)
                  .hover(s => s.bg(t.hover))
                  .tooltip(`Job ID: ${g.jid}${g.name ? `\n队列名: ${g.name}` : ""}${bookTip}${timeTip}`)
                  .on_click((_e, cx) => {
                    if (this.foldedJobs.has(g.jid)) this.foldedJobs.delete(g.jid);
                    else this.foldedJobs.add(g.jid);
                    cx.notify();
                  })
                  .child(h_flex().gap(5).items_center().min_w(0)
                    .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(folded ? "▸" : "▾"))
                    .when(Boolean(badge), el => el.child(
                      div().px(4).py(0).rounded(3).bg(badge.bg).text_size(9.5).font_semibold().text_color(badge.color).flex_none().child(badge.label)
                    ))
                    .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.foreground).child(label))
                    .when(Boolean(jShort), el => el.child(
                      div().px(4).py(0).rounded(3).bg(t.background).text_size(9.5).text_color(t.dim).flex_none().child(`#${jShort}`)
                    ))
                    .child(div().text_size(10).text_color(t.dim).flex_none().child(`${g.items.length}`))
                    .when(gRun > 0, el => el.child(div().px(4).py(0).rounded(3).bg(t.ansi2 + "24").text_size(9.5).text_color(t.ansi2).flex_none().child(`跑 ${gRun}`)))
                    .when(gQueue > 0, el => el.child(div().px(4).py(0).rounded(3).bg(t.blocked + "24").text_size(9.5).text_color(t.blocked).flex_none().child(`排 ${gQueue}`))))
                  .when(Boolean(activeBook || firstStr), el => el.child(
                    h_flex().pl(15).gap(6).items_center().min_w(0)
                      .when(Boolean(activeBook), b => b.child(
                        div().px(4).py(0).rounded(3).flex_none().text_size(9.5)
                          .bg(activeBook.state === "active" ? t.ansi2 + "20" : t.ansi4 + "20")
                          .text_color(activeBook.state === "active" ? t.ansi2 : t.ansi4)
                          .child(`约 ${activeBook.nnodes ? `${activeBook.nnodes}台` : (activeBook.spec || "")} · ${activeBook.span || ""}`)
                      ))
                      .when(Boolean(firstStr), tm => tm.child(
                        div().flex_1().min_w(0).truncate().text_size(9.5).text_color(t.dim)
                          .child(activeBook ? `首交 ${firstStr.slice(6)}` : `首交 ${firstStr}${lastStr && lastStr !== firstStr ? ` · 末 ${lastStr.slice(6)}` : ""}`)
                      ))
                  ))
              );
              if (!folded) {
                for (const it of g.items) out.push(renderCard(it.task, it.idx));
              }
            });
            return out;
          }

          const nowMs = Date.now();
          const todayKey = localDateKey(nowMs);
          const yestKey = localDateKey(nowMs - 86400000);
          const groupMap = new Map();
          visible.forEach((task, idx) => {
            const dk = taskDateKey(task);
            if (!groupMap.has(dk)) groupMap.set(dk, []);
            groupMap.get(dk).push({ task, idx });
          });

          const out = [];
          let gi = 0;
          for (const [dk, items] of groupMap.entries()) {
            const gRun = items.filter(x => String(x.task.state || "").toUpperCase() === "RUNNING").length;
            const gQueue = items.filter(x => queuedStates.has(String(x.task.state || "").toUpperCase())).length;
            if (!this.seenDates.has(dk)) {
              this.seenDates.add(dk);
              // Auto-fold historical days that have no active running/queued tasks
              if (dk !== todayKey && gRun === 0 && gQueue === 0) {
                this.foldedDates.add(dk);
              }
            }
            const folded = this.foldedDates.has(dk);
            out.push(
              h_flex().id(`job-date-${gi}`).h(24).px(6).gap(6).items_center().rounded(5).bg(t.raised).cursor_pointer().flex_none()
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  if (this.foldedDates.has(dk)) this.foldedDates.delete(dk);
                  else this.foldedDates.add(dk);
                  cx.notify();
                })
                .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(folded ? "▸" : "▾"))
                .child(div().text_size(11).font_medium().text_color(dk === todayKey ? t.foreground : t.muted).child(formatDateLabel(dk, todayKey, yestKey)))
                .child(div().text_size(10).text_color(t.dim).child(`${items.length}`))
                .child(div().flex_1())
                .when(gRun > 0, el => el.child(div().px(4).py(0).rounded(3).bg(t.ansi2 + "24").text_size(9.5).text_color(t.ansi2).flex_none().child(`跑 ${gRun}`)))
                .when(gQueue > 0, el => el.child(div().px(4).py(0).rounded(3).bg(t.blocked + "24").text_size(9.5).text_color(t.blocked).flex_none().child(`排 ${gQueue}`)))
            );
            if (!folded) {
              for (const it of items) out.push(renderCard(it.task, it.idx));
            }
            gi++;
          }
          return out;
        })()))
      // Inline log tail + detail/GPU telemetry viewer when a task is selected
      .when(Boolean(selectedTask), el => el.child(
        v_flex().flex_1().min_h(130).max_h(280).border_t(1).border_color(t.border)
          .child(h_flex().h(26).flex_none().px(8).gap(5).items_center().bg(t.raised).border_b(1).border_color(t.border)
            .child(div().text_size(11).font_medium().text_color(t.foreground).flex_none().child(`t-${selectedTask.id}`))
            .child(div().id("job-drawer-log").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).flex_none()
              .bg(this.drawerTab === "log" ? t.selected : t.surface)
              .text_color(this.drawerTab === "log" ? t.accent : t.dim)
              .on_click((_e, cx) => { this.drawerTab = "log"; cx.notify(); })
              .child("日志"))
            .child(div().id("job-drawer-detail").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).flex_none()
              .bg(this.drawerTab === "detail" ? t.selected : t.surface)
              .text_color(this.drawerTab === "detail" ? t.accent : t.dim)
              .on_click((_e, cx) => { this.drawerTab = "detail"; cx.notify(); })
              .child(Array.isArray(selectedTask.health?.cards) && selectedTask.health.cards.length ? "GPU/详情" : "详情"))
            .child(div().flex_1().min_w(0))
            .when(Boolean(selectedTask.log_path), e => e.child(
              div().id("job-log-at").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).font_medium().text_color(t.accent).flex_none().hover(s => s.bg(t.selected))
                .tooltip("将日志路径 @ 插入到当前会话")
                .on_click((_e, cx) => this.insertLogToTerminal(selectedTask.log_path, cx))
                .child("@")
            ))
            .when(Boolean(selectedTask.log_path), e => e.child(
              div().id("job-log-vim").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).font_medium().text_color(t.ansi2).flex_none().hover(s => s.bg(t.hover))
                .tooltip("新开 Tab 用 vim 只读打开完整日志（自动跳至末尾，:q 关闭）")
                .on_click(() => this.openLogInVim(selectedTask))
                .child("Vim")
            ))
            .when(Boolean(selectedTask.log_path), e => e.child(
              div().id("job-log-idev").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).text_color(t.muted).flex_none().hover(s => s.bg(t.hover).text_color(t.foreground))
                .tooltip("在 iDev 中打开完整日志")
                .on_click((_e, cx) => this.openLogInIDev(selectedTask.log_path, cx))
                .child("iDev")
            ))
            .child(div().id("job-log-reload").px(5).py(0).rounded(4).cursor_pointer().text_size(10.5).text_color(t.accent).flex_none().hover(s => s.bg(t.hover))
              .on_click((_e, cx) => {
                if (this.drawerTab === "detail") this.refresh(cx, true);
                else this.loadTaskLog(selectedTask, cx);
              })
              .child((this.drawerTab === "detail" ? this.loading : this.logLoading) ? "…" : "刷新")))
          .when(this.drawerTab === "log", body => body.child(
            v_flex().id("job-log-body").flex_1().min_h(0).overflow_scrollbar().p(8).gap(2)
              .font_family(settings().font_family ?? "JetBrains Mono").text_size(Math.max(10.5, settings().font_size - 1.5))
              .children(this.logLines.map((line, li) =>
                div().id(`jlog-${li}`).flex_none().text_color(t.muted).child(line || " ")
              ))
          ))
          .when(this.drawerTab === "detail", body => body.child(
            v_flex().id("job-detail-body").flex_1().min_h(0).overflow_y_scrollbar().p(8).gap(6)
              .children((() => {
                const els = [];
                const kv = (k, v, color = t.foreground) => h_flex().gap(6).items_start().min_w(0)
                  .child(div().w(52).flex_none().text_size(10.5).text_color(t.dim).child(k))
                  .child(div().flex_1().min_w(0).text_size(10.5).text_color(color).child(String(v)));

                if (selectedTask.remote?.to_name || taskJobId(selectedTask)) {
                  const jid = taskJobId(selectedTask);
                  const qName = selectedTask.remote?.to_name || "";
                  const cardUp = (selectedTask.remote?.to_card || "").toUpperCase();
                  els.push(kv("目标队列", [qName, cardUp ? `(${cardUp})` : "", jid].filter(Boolean).join(" ")));
                }
                if (selectedTask.note) els.push(kv("备注", selectedTask.note, t.foreground));
                const stopReason = selectedTask.reason || selectedTask.stop_reason;
                if (stopReason) els.push(kv("原因", stopReason, t.blocked));
                const timeParts = [];
                if (selectedTask.queue_time) timeParts.push(`提交 ${formatClockTime(selectedTask.queue_time, true, true)}`);
                if (selectedTask.started_at) timeParts.push(`开跑 ${formatClockTime(selectedTask.started_at, false, true)}`);
                if (selectedTask.finished_at) timeParts.push(`结束 ${formatClockTime(selectedTask.finished_at, false, true)}`);
                if (timeParts.length) els.push(kv("时间线", timeParts.join(" · "), t.muted));
                if (Array.isArray(selectedTask.flags) && selectedTask.flags.length) els.push(kv("提交参数", selectedTask.flags.join(" ")));
                if (selectedTask.cmd) els.push(kv("完整命令", selectedTask.cmd, t.muted));
                if (Array.isArray(selectedTask.locked) && selectedTask.locked.length) {
                  els.push(kv("已锁节点", `${selectedTask.locked.length}/${selectedTask.nnodes || selectedTask.locked.length} 台: trainer-${selectedTask.locked.join(",")}`, t.ansi4));
                }
                if (Array.isArray(selectedTask.lent?.nodes) && selectedTask.lent.nodes.length) {
                  els.push(kv("借用节点", `trainer-${selectedTask.lent.nodes.join(",")}（CI/CE 排队时收回）`, t.blocked));
                }
                if (selectedTask.wait?.text) els.push(kv("排队状态", selectedTask.wait.text, t.blocked));
                if (selectedTask.fail?.text) els.push(kv("失败定位", selectedTask.fail.text, t.ansi1));
                if (selectedTask.day?.active && selectedTask.day?.limit) {
                  els.push(kv("日间上限", `${fmtDuration(selectedTask.day.limit)} (${selectedTask.day.mode || "yield"})${selectedTask.day.text ? ` · ${selectedTask.day.text}` : ""}`, t.muted));
                }
                if (selectedTask.cwd) els.push(kv("工作目录", selectedTask.cwd, t.muted));
                if (selectedTask.log_path) els.push(kv("日志路径", selectedTask.log_path, t.muted));

                // Assigned nodes breakdown
                if (Array.isArray(selectedTask.members) && selectedTask.members.length) {
                  els.push(div().pt(2).text_size(10.5).font_semibold().text_color(t.foreground).child(`分配机器 (${selectedTask.members.length} 台)`));
                  for (const mb of selectedTask.members) {
                    const gList = Array.isArray(mb.gpus) ? `${mb.gpus.length}卡` : "";
                    els.push(h_flex().gap(6).px(6).py(2).rounded(4).bg(t.surface).items_center().min_w(0)
                      .child(div().text_size(10.5).font_medium().text_color(t.foreground).flex_none().child(`trainer-${mb.node}`))
                      .child(div().text_size(10).text_color(t.dim).flex_none().child(`rank ${mb.rank ?? 0}`))
                      .child(div().text_size(10).text_color(t.muted).flex_1().min_w(0).truncate().child(`${mb.ip || ""} · ${gList} · ${mb.procs ?? 0} 进程`))
                      .child(div().text_size(10).flex_none().text_color(mb.joined ? t.ansi2 : t.blocked).child(mb.joined ? "已加入" : "未加入")));
                  }
                }

                // Per-node GPU telemetry breakdown
                const cards = selectedTask.health?.cards;
                if (Array.isArray(cards) && cards.length) {
                  const byNode = groupCardsByNode(cards);
                  const hLevel = String(selectedTask.health?.level || "ok").toLowerCase();
                  els.push(h_flex().pt(2).gap(6).items_center()
                    .child(div().text_size(10.5).font_semibold().text_color(t.foreground).child(`实时 GPU 指标 (${cards.length} 卡)`))
                    .child(div().px(4).py(0).rounded(3).text_size(9.5)
                      .bg(hLevel === "ok" ? t.ansi2 + "24" : t.ansi1 + "24")
                      .text_color(hLevel === "ok" ? t.ansi2 : t.ansi1)
                      .child(hLevel === "ok" ? "健康" : hLevel)));
                  for (const [nodeId, nCards] of byNode.entries()) {
                    const nSum = summarizeHealthCards(nCards);
                    els.push(v_flex().gap(3).p(6).rounded(5).bg(t.surface).border_1().border_color(t.border)
                      .child(h_flex().gap(6).items_center()
                        .child(div().text_size(10.5).font_medium().text_color(t.foreground).child(`trainer-${nodeId}`))
                        .child(div().flex_1())
                        .child(div().text_size(10).text_color(nSum.avgUtil >= 50 ? t.ansi2 : t.dim)
                          .child(`均 ${nSum.avgUtil}% · ${nSum.avgMemUsedG}/${nSum.avgMemTotalG}G · ${nSum.avgPowerW}W`)))
                      .child(h_flex().gap(4).flex_wrap()
                        .children(nCards.map(c => {
                          const u = Number(c.util || 0);
                          const mG = Math.round(Number(c.mem_used_mb || 0) / 1024);
                          const col = u >= 50 ? t.ansi2 : (u > 0 ? t.blocked : t.dim);
                          return div().px(4).py(1).rounded(3).bg(t.raised).text_size(9.5).text_color(col)
                            .tooltip(`trainer-${nodeId} GPU ${c.gpu}: 利用率 ${u}%, 显存 ${mG}/${Math.round((c.mem_total_mb || 0) / 1024)}G, 功耗 ${c.power_w || 0}/${c.power_limit_w || 0}W (${c.kind || ""})`)
                            .child(`G${c.gpu} ${u}% ${mG}G`);
                        }))));
                  }
                }
                return els;
              })())
          ))
      ));
  }
}
