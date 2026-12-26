// Cloned from sheet-tabs:
// 1) Unnamed shell tabs automatically show live folder/submodule name (e.g. sub-repo-b, my-repo, workspace).
// 2) Low-frequency (60s) remote host load indicator (remote-dev load 1m) on top-right bar.
// 3) Adds `Jobs` panel button next to `Files` and `Changes` for on-demand `aq` GPU queue status.
import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, checking, run, exec, home, openOverlay, closeOverlay, props, theme, window, shared, setShared, layout, settings } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

const AGY_TITLES_PY = `
import glob, json, os, sqlite3

out = {}
base_candidates = [
    "/data/shared/<USER>/tool/agy/home/.gemini/antigravity-cli",
    os.path.expanduser("~/.gemini/antigravity-cli"),
]
db_path = None
for b in base_candidates:
    p = os.path.join(b, "conversation_summaries.db")
    if os.path.isfile(p):
        db_path = p
        break

if not db_path:
    print("{}")
    raise SystemExit(0)

pairs = []
for pid_dir in glob.glob("/proc/[0-9]*"):
    try:
        cmd = open(os.path.join(pid_dir, "cmdline"), "rb").read()
        if b"agy" not in cmd:
            continue
        env_raw = open(os.path.join(pid_dir, "environ"), "rb").read().decode("utf-8", "replace")
        tid = ""
        for item in env_raw.split("\\0"):
            if item.startswith("HC_TERMINAL_ID="):
                tid = item.split("=", 1)[1].strip()
                break
        if not tid:
            continue
        for fd in glob.glob(os.path.join(pid_dir, "fd", "*")):
            try:
                tgt = os.readlink(fd)
                if "/presence/" in tgt and tgt.endswith(".lock"):
                    cid = os.path.basename(tgt)[:-5]
                    pairs.append((tid, cid))
                    break
            except OSError:
                pass
    except OSError:
        continue

if pairs:
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2)
        cur = con.cursor()
        for tid, cid in pairs:
            row = cur.execute("SELECT title FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()
            if row and row[0]:
                out[tid] = row[0].strip()
        con.close()
    except Exception:
        pass

print(json.dumps(out, ensure_ascii=False))
`;

function shortDirName(cwd) {
  if (!cwd) return "";
  const h = home();
  const c = cwd.replace(/\/+$/, "");
  if (!c || c === "/") return "/";
  if (c === h || c === "/root") return "~";
  return c.split("/").pop() || c;
}

function label(tab, lead) {
  const prog = lead?.program?.name;
  if (tab.named) return tab.name;
  if (lead?.program?.agent) {
    const agyTitle = (shared("agy.titles") ?? {})[lead.terminal];
    if (agyTitle) return agyTitle;
    const live = clean(lead.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
    if (telling) return live;
    const dir = shortDirName(lead?.cwd);
    return dir ? `${prog || "Agent"} · ${dir}` : (prog ?? "Agent");
  }
  if (lead?.program?.shell && lead?.cwd) {
    const dir = shortDirName(lead.cwd);
    if (dir) return dir;
  }
  return prog ?? "Terminal";
}

function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

export default class TabsCustom extends View {
  init(_props, cx) {
    if (props()?.hidden) {
      this.menu = { ids: props().hidden, at: 0, focus: cx.focus_handle(), scroll: ScrollHandle.new() };
      this.menu.focus.focus();
      return;
    }
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.shown = [];
    this.widths = new Map();
    this.edges = { left: [], right: [] };

    // Low-frequency (60s) remote host load monitor + agy session title sync (20s)
    this.loadMachine = null;
    this.loadInfo = null; // { m1, m5, m15 }
    this.loadBusy = false;
    this.loadAt = 0;
    this.agyBusy = false;
    this.agyAt = 0;

    if (!checking()) {
      cx.timer.every(60000, cx => {
        const sp = spaces().find(s => s.active);
        if (sp?.machine && window()?.active !== false) {
          this.refreshHostLoad(sp.machine, cx, false);
        }
      });
      cx.timer.every(20000, cx => {
        const sp = spaces().find(s => s.active);
        if (sp?.machine && window()?.active !== false) {
          this.refreshAgyTitles(sp.machine, cx, false);
        }
      });
    }
  }

  refreshAgyTitles(machine, cx, force = false) {
    if (checking() || !machine || this.agyBusy) return;
    if (!force && Date.now() - this.agyAt < 15000) return;
    const hasAgy = panes().some(p => p.program?.agent && p.terminal?.startsWith(`${machine}/`));
    if (!hasAgy) return;
    this.agyBusy = true;
    const target = machine;
    cx.spawn(async cx => {
      try {
        const r = await exec("python3", ["-c", AGY_TITLES_PY], { on: target, timeout: 5000 }).catch(() => null);
        if (r?.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout.trim() || "{}");
          const prev = shared("agy.titles") ?? {};
          const next = { ...prev };
          let changed = false;
          for (const [tid, title] of Object.entries(parsed)) {
            const fullKey = `${target}/${tid}`;
            if (next[fullKey] !== title) {
              next[fullKey] = title;
              changed = true;
            }
          }
          this.agyAt = Date.now();
          if (changed) setShared("agy.titles", next);
        }
      } catch {
      } finally {
        this.agyBusy = false;
        cx.notify();
      }
    });
  }

  refreshHostLoad(machine, cx, force = false) {
    if (checking() || !machine || this.loadBusy) return;
    if (!force && this.loadMachine === machine && Date.now() - this.loadAt < 50000) return;
    this.loadBusy = true;
    const target = machine;
    cx.spawn(async cx => {
      try {
        const r = await exec("cat", ["/proc/loadavg"], { on: target, timeout: 4000 }).catch(() => null);
        if (r?.code === 0 && r.stdout) {
          const parts = r.stdout.trim().split(/\s+/);
          if (parts.length >= 3) {
            this.loadMachine = target;
            this.loadInfo = { m1: parseFloat(parts[0]) || 0, m5: parseFloat(parts[1]) || 0, m15: parseFloat(parts[2]) || 0 };
            this.loadAt = Date.now();
          }
        }
      } finally {
        this.loadBusy = false;
        cx.notify();
      }
    });
  }

  measure(cx) {
    if (!this.shown.length || this.measuring) return;
    this.measuring = cx.timer.after(30, cx => {
      this.measuring = null;
      const next = this.hidden(), key = e => `${e.left}|${e.right}`;
      if (key(next) !== key(this.edges)) { this.edges = next; cx.notify(); }
    });
  }

  hidden() {
    const off = this.scroll.offset().x, view = this.scroll.viewport_size().width;
    const left = [], right = [];
    if (view <= 0) return { left, right };
    let x = 0;
    for (const { id } of this.shown) {
      const w = this.widths.get(id);
      if (w === undefined) return this.edges;
      if (x < off - 1) left.unshift(id);
      else if (x + w > off + view + 1) right.push(id);
      x += w;
    }
    return { left, right };
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  renderMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const allPanes = panes();
    const tabs = (spaces().find(s => s.active)?.tabs ?? []).filter(tab => this.menu.ids.includes(tab.id));
    const pick = tab => { close(); run("tab.select", { id: tab.id }); };
    return v_flex().id("hidden-tabs").track_focus(this.menu.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(tabs.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.menu.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if ((e.key === "up" || e.key === "down") && tabs.length) {
          this.menu.at = (this.menu.at + (e.key === "down" ? 1 : tabs.length - 1)) % tabs.length;
          if (tabs.length > 9) this.menu.scroll.scroll_to_item(this.menu.at);
        }
        else if (e.key === "enter") { if (tabs[this.menu.at]) pick(tabs[this.menu.at]); }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(tabs.map((tab, i) => {
        const lead = allPanes.find(p => p.tab === tab.id && p.program?.agent) ?? allPanes.find(p => p.tab === tab.id);
        const program = lead?.program;
        return h_flex().id(`hidden-tab-${tab.id}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.menu.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click(() => pick(tab))
          .child(div().size(14).flex_none().when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14))))
          .child(div().flex_1().min_w(0).truncate().child(label(tab, lead)))
          .when(tab.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(tab.status === "blocked" || tab.status === "done", el => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])));
      }));
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.renderMenu(t);
    const space = spaces().find(p => p.active);
    if (!checking() && space?.machine && (this.loadMachine !== space.machine || Date.now() - this.loadAt > 65000)) {
      this.refreshHostLoad(space.machine, cx, false);
    }
    if (!checking() && space?.machine && Date.now() - this.agyAt > 25000) {
      this.refreshAgyTitles(space.machine, cx, false);
    }

    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const baseEnabled = shared("workspace.panels") ?? ["files", "changes"];
    let enabled = baseEnabled.includes("jobs") ? baseEnabled : [...baseEnabled, "jobs"];
    if (!enabled.includes("traffic")) enabled = [...enabled, "traffic"];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;

    const showLoad = Boolean(space?.machine && this.loadMachine === space.machine && this.loadInfo && tabRoom >= 420);
    const loadWidth = showLoad ? 94 : 0;
    const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0) + 64 + 74 + loadWidth;
    const iconWidths = 4 * 32;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, iconEl, lbl, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(lbl).tooltip(lbl).on_mouse_down("left", stop).on_click(action).child(iconEl);

    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/sheet-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tb => tb.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tb => tb.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => {
            cx.stop_propagation();
            openOverlay({ mod: "confirm-close-tab", kind: "dialog", width: 380, height: 172, props: { tabId: c.id } });
          }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        .on_size_change((size, cx) => {
          this.widths.set(c.id, size.width / settings().zoom);
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
          this.measure(cx);
        })
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    this.shown = shown;
    const ids = new Set(shown.map(tb => tb.id));
    for (const id of this.widths.keys()) if (!ids.has(id)) this.widths.delete(id);
    if (!shown.length) {
      this.measuring?.cancel();
      this.measuring = null;
      this.edges = { left: [], right: [] };
    }
    const shape = `${[...ids]}|${selected}|${this.rowWidth}`;
    if (shape !== this.shape) { this.shape = shape; this.measure(cx); }
    const hiddenLeft = this.edges.left.filter(id => ids.has(id)), hiddenRight = this.edges.right.filter(id => ids.has(id));
    const more = (side, hidden) => div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center().when(side === "left", el => el.mr(4)).when(side === "right", el => el.ml(4).mr(6))
      .child(h_flex().id(`more-${side}`).h(22).px(7).items_center().rounded(11).text_size(11.5).font_medium()
        .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label(`${hidden.length} more tabs`).tooltip(`${hidden.length} more`)
        .on_mouse_down("left", stop).on_click(() => openOverlay({ mod: "sheet-tabs-custom", kind: "popup", width: 220,
          height: Math.min(310, hidden.length * 31 + 10), props: { hidden } }))
        .child(side === "left" ? `‹ ${hidden.length}` : `${hidden.length} ›`));
    const rect = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    const fade = side => div().absolute().top(0).h_full().w(36).when(side === "left", el => el.left(0)).when(side === "right", el => el.right(0))
      .child(globalThis.window.paint_path(rect, Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome)).absolute().top(0).left(0).size_full());
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);
    const panelButton = (id, lbl, iconPath) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(lbl).when(!panelLabels, el => el.tooltip(lbl))
        .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx)).child(svg(iconPath).size(14)).when(panelLabels, el => el.child(lbl));
    };
    const loadColor = this.loadInfo
      ? (this.loadInfo.m1 >= 40 ? t.ansi1 : this.loadInfo.m1 >= 20 ? t.blocked : t.dim)
      : t.dim;
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;

    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel((e, cx) => { this.wheel(e); this.measure(cx); })
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .when(hiddenLeft.length > 0, el => el.child(more("left", hiddenLeft)))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } this.measure(cx); })
          .children(shown.map(item)))
        .when(hiddenLeft.length > 0, el => el.child(fade("left")))
        .when(hiddenRight.length > 0, el => el.child(fade("right"))))
      .when(hiddenRight.length > 0, el => el.child(more("right", hiddenRight)))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().gap(2)
        .when(showLoad, el => el.child(
          h_flex().id("host-load-pill").h(22).px(7).mr(4).gap(4).flex_none().items_center().rounded(5)
            .bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .tooltip(`${space.machine} loadavg: ${this.loadInfo.m1.toFixed(1)} / ${this.loadInfo.m5.toFixed(1)} / ${this.loadInfo.m15.toFixed(1)} (点击刷新)`)
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => this.refreshHostLoad(space.machine, cx, true))
            .child(div().size(6).rounded(3).bg(loadColor))
            .child(div().text_size(11).text_color(loadColor).child(`load ${this.loadInfo.m1.toFixed(1)}`))
        ))
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(panelIcons && enabled.includes("jobs"), el => el.child(panelButton("jobs", "Jobs", "mods/jobs-remote/jobs.svg")))
        .when(panelIcons && enabled.includes("traffic"), el => el.child(panelButton("traffic", "Traffic", "mods/traffic-remote/traffic.svg")))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
