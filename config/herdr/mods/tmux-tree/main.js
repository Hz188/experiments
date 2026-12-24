// tmux choose-tree style switcher for Herdr (Ctrl+B w).
// Always expands all Spaces, shows real agy session titles & last-level dir names,
// and lets you jump directly to any Space / Tab / Pane.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { spaces, panes, shared, run, theme, props, closeOverlay, home } from "herdr";

const STRONG = {
  ansi6: "#1b8a7e",
  ansi3: "#c8653a",
  ansi4: "#3f74d9",
  ansi5: "#7461e0",
  ansi2: "#2f8f55",
  ansi1: "#c24f84",
};

function spaceHex(t, spaceId) {
  const c = (shared("space.colors") ?? {})[spaceId] ?? "ansi6";
  if (STRONG[c]) return STRONG[c];
  if (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)) return c;
  return t[c] ?? t.accent;
}

function lastDir(cwd) {
  if (!cwd) return "";
  const h = home();
  const c = cwd.replace(/\/+$/, "");
  if (!c || c === "/") return "/";
  if (c === h || c === "/root") return "~";
  return c.split("/").pop() || c;
}

function paneDisplayName(p, agyTitles) {
  if (p.name) return p.name;
  const dir = lastDir(p.cwd);
  if (p.program?.agent) {
    const sTitle = p.terminal ? agyTitles[p.terminal] : "";
    return sTitle ? `${p.program.name || "Agent"} · ${sTitle}` : (dir ? `${p.program.name || "Agent"} · ${dir}` : (p.program.name || "Agent"));
  }
  if (p.program?.shell && dir) return dir;
  return p.title && p.title !== p.terminal ? p.title : (dir || p.program?.name || "terminal");
}

function tabDisplayName(tab, tabPanes, agyTitles) {
  if (tab.named && tab.name) return tab.name;
  const lead = tabPanes.find(p => p.program?.agent) || tabPanes[0];
  if (!lead) return tab.name || "Tab";
  if (lead.program?.agent) {
    const sTitle = lead.terminal ? agyTitles[lead.terminal] : "";
    if (sTitle) return sTitle;
  }
  return paneDisplayName(lead, agyTitles);
}

export default class TmuxTree extends View {
  init(_props, cx) {
    this.query = "";
    this.at = 0;
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "搜索 Space / Tab / agy 会话 / 目录… (↑↓ 选择, Enter 跳转, Esc 关闭)" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.at = 0;
      cx.notify();
    });
    this.input.on("submit", () => this.activateCurrent());
    this.input.focus();
  }

  close() {
    this.input?.release();
  }

  dismiss() {
    const oid = props()?.overlay;
    if (oid) closeOverlay(oid);
  }

  buildRows() {
    const allSpaces = spaces();
    const allPanes = panes();
    const agyTitles = shared("agy.titles") ?? {};
    const q = this.query.trim().toLowerCase();

    // Active space first, then other spaces
    const orderedSpaces = [...allSpaces].sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));

    const sections = [];
    const pickables = [];

    for (const sp of orderedSpaces) {
      const spTabs = sp.tabs ?? [];
      const spRows = [];
      for (let ti = 0; ti < spTabs.length; ti++) {
        const tb = spTabs[ti];
        const tbPanes = allPanes.filter(p => p.tab === tb.id);
        const tbLabel = tabDisplayName(tb, tbPanes, agyTitles);
        const lead = tbPanes.find(p => p.program?.agent) || tbPanes[0] || null;
        const tabHay = `${sp.name} ${sp.machine || "Mac"} ${tbLabel} ${tbPanes.map(p => `${paneDisplayName(p, agyTitles)} ${p.cwd || ""}`).join(" ")}`.toLowerCase();
        const tabMatch = !q || tabHay.includes(q);

        const paneMatches = tbPanes.map(p => ({
          pane: p,
          label: paneDisplayName(p, agyTitles),
          hay: `${sp.name} ${sp.machine || "Mac"} ${tbLabel} ${paneDisplayName(p, agyTitles)} ${p.cwd || ""}`.toLowerCase(),
        })).filter(x => !q || x.hay.includes(q));

        if (!tabMatch && !paneMatches.length) continue;

        const tabPickIdx = pickables.length;
        const tabItem = {
          kind: "tab",
          pickIdx: tabPickIdx,
          space: sp,
          tab: tb,
          label: tbLabel,
          lead,
          paneCount: tbPanes.length,
          isCurrent: Boolean(sp.active && tb.active),
        };
        pickables.push(tabItem);
        spRows.push(tabItem);

        // Show individual panes underneath multi-pane tabs (or when searching)
        if (tbPanes.length > 1) {
          const toShow = q ? paneMatches : tbPanes.map(p => ({ pane: p, label: paneDisplayName(p, agyTitles) }));
          for (const pm of toShow) {
            const pPickIdx = pickables.length;
            const pItem = {
              kind: "pane",
              pickIdx: pPickIdx,
              space: sp,
              tab: tb,
              pane: pm.pane,
              label: pm.label,
              cwd: pm.pane.cwd || "",
              isCurrent: Boolean(sp.active && tb.active && pm.pane.focused),
            };
            pickables.push(pItem);
            spRows.push(pItem);
          }
        }
      }
      if (spRows.length) {
        sections.push({ space: sp, rows: spRows });
      }
    }
    return { sections, pickables };
  }

  jumpTo(item) {
    if (!item) return;
    this.dismiss();
    if (!item.space.active) {
      run("space.select", { id: item.space.id });
    }
    if (!item.tab.active || !item.space.active) {
      run("tab.select", { id: item.tab.id });
    }
    if (item.kind === "pane" && item.pane?.pane) {
      run("pane.focus", { pane: item.pane.pane });
    }
  }

  activateCurrent() {
    const { pickables } = this.buildRows();
    if (!pickables.length) return;
    const idx = Math.max(0, Math.min(this.at, pickables.length - 1));
    this.jumpTo(pickables[idx]);
  }

  render(cx) {
    const t = theme();
    const { sections, pickables } = this.buildRows();
    if (this.at >= pickables.length) this.at = Math.max(0, pickables.length - 1);

    const statusBadge = st => {
      if (st === "working") return div().px(5).py(0).rounded(4).bg(t.working + "22").text_size(10).text_color(t.working).flex_none().child("Working");
      if (st === "blocked") return div().px(5).py(0).rounded(4).bg(t.blocked + "26").text_size(10).font_semibold().text_color(t.blocked).flex_none().child("Needs you");
      if (st === "done") return div().px(5).py(0).rounded(4).bg(t.done + "22").text_size(10).text_color(t.done).flex_none().child("Done");
      return null;
    };

    const listEls = [];
    for (const sec of sections) {
      const sp = sec.space;
      const spColor = spaceHex(t, sp.id);
      listEls.push(
        h_flex().h(26).px(8).mt(4).gap(6).items_center().flex_none()
          .child(div().size(8).rounded(2).bg(spColor).flex_none())
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(sp.name || "Space"))
          .child(div().px(5).py(0).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(sp.machine || "Mac"))
          .when(sp.active, el => el.child(div().text_size(10).text_color(t.accent).child("当前")))
          .child(div().flex_1())
          .child(div().text_size(10).text_color(t.dim).child(`${(sp.tabs ?? []).length} tabs`))
      );

      for (const item of sec.rows) {
        const sel = item.pickIdx === this.at;
        if (item.kind === "tab") {
          const prog = item.lead?.program;
          const stEl = statusBadge(item.tab.status);
          listEls.push(
            h_flex().id(`tt-item-${item.pickIdx}`).h(30).pl(18).pr(10).gap(7).items_center().rounded(6).cursor_pointer().flex_none()
              .when(sel, el => el.bg(t.selected))
              .hover(s => s.bg(sel ? t.selected : t.hover))
              .on_click(() => this.jumpTo(item))
              .when(Boolean(prog?.icon), el => el.child(
                div().size(14).flex_none().child(prog.tint ? svg(prog.icon).size(14).text_color(t.muted) : image(prog.icon).size(14))
              ))
              .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(item.label))
              .when(item.paneCount > 1, el => el.child(
                div().px(5).py(0).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).flex_none().child(`${item.paneCount} panes`)
              ))
              .when(Boolean(stEl), el => el.child(stEl))
              .when(item.isCurrent, el => el.child(div().size(6).rounded(3).bg(t.accent).flex_none()))
          );
        } else {
          const prog = item.pane?.program;
          const stEl = statusBadge(item.pane?.status);
          listEls.push(
            h_flex().id(`tt-item-${item.pickIdx}`).h(26).pl(36).pr(10).gap(6).items_center().rounded(5).cursor_pointer().flex_none()
              .when(sel, el => el.bg(t.selected))
              .hover(s => s.bg(sel ? t.selected : t.hover))
              .on_click(() => this.jumpTo(item))
              .child(div().text_size(10).text_color(t.dim).flex_none().child("└"))
              .when(Boolean(prog?.icon), el => el.child(
                div().size(12).flex_none().child(prog.tint ? svg(prog.icon).size(12).text_color(t.dim) : image(prog.icon).size(12))
              ))
              .child(div().text_size(11.5).text_color(t.foreground).flex_none().max_w(220).truncate().child(item.label))
              .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(item.cwd))
              .when(Boolean(stEl), el => el.child(stEl))
              .when(item.isCurrent, el => el.child(div().size(5).rounded(3).bg(t.accent).flex_none()))
          );
        }
      }
    }

    return v_flex()
      .id("tmux-tree")
      .size_full()
      .min_h(0)
      .p(12)
      .gap(8)
      .rounded(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        const k = String(e.key || "").toLowerCase();
        const ks = String(e.keystroke || "").toLowerCase();
        if (k === "escape") {
          this.dismiss();
          cx.stop_propagation();
        } else if (k === "down" || ks === "ctrl-n") {
          if (pickables.length) this.at = (this.at + 1) % pickables.length;
          cx.stop_propagation();
          cx.notify();
        } else if (k === "up" || ks === "ctrl-p") {
          if (pickables.length) this.at = (this.at - 1 + pickables.length) % pickables.length;
          cx.stop_propagation();
          cx.notify();
        } else if (k === "enter") {
          this.activateCurrent();
          cx.stop_propagation();
        }
      })
      .child(h_flex().items_center().gap(8)
        .child(div().px(5).py(1).rounded(4).bg(t.selected).text_size(10.5).font_semibold().text_color(t.accent).child("Ctrl+B w"))
        .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("全部 Space / Tab / Pane"))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child("↑↓ · Enter · Esc")))
      .child(div().h(32).px(10).flex().items_center().rounded(7).bg(t.background).border_1().border_color(t.accent)
        .child(Input.new(this.input).h_full().text_size(12.5).text_color(t.foreground)))
      .child(v_flex().id("tmux-tree-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).gap(2)
        .when(!listEls.length, el => el.child(div().p(12).text_size(12).text_color(t.dim).child("没有匹配的 Space / Tab / Pane")))
        .children(listEls));
  }
}
