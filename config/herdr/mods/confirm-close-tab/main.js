// Confirmation dialog before closing any tab (wired to Cmd+W and tab close button).
// Enter confirms, Esc cancels.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, shared, run, props, closeOverlay, theme } from "herdr";

export default class ConfirmCloseTab extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  target() {
    const p = props() ?? {};
    const allSpaces = spaces();
    if (p.tabId) {
      for (const sp of allSpaces) {
        const hit = (sp.tabs ?? []).find(tb => tb.id === p.tabId);
        if (hit) return { space: sp, tab: hit };
      }
    }
    const sp = allSpaces.find(s => s.active) ?? allSpaces[0] ?? null;
    const tb = (sp?.tabs ?? []).find(t => t.active) ?? (sp?.tabs ?? [])[0] ?? null;
    return sp && tb ? { space: sp, tab: tb } : null;
  }

  confirm() {
    const oid = props()?.overlay;
    const hit = this.target();
    if (oid) closeOverlay(oid);
    if (hit?.tab?.id) {
      run("tab.close", { id: hit.tab.id, confirmed: true });
    }
  }

  cancel() {
    const oid = props()?.overlay;
    if (oid) closeOverlay(oid);
  }

  render() {
    const t = theme();
    const hit = this.target();
    if (!hit) {
      return v_flex().p(16).bg(t.popover).rounded(8).child("没有可关闭的标签页");
    }
    const { space, tab } = hit;
    const tabPanes = panes().filter(p => p.tab === tab.id);
    const agyTitles = shared("agy.titles") ?? {};
    const agentNames = tabPanes
      .filter(p => p.program?.agent)
      .map(p => {
        const sTitle = p.terminal ? agyTitles[p.terminal] : "";
        return sTitle ? `${p.program.name || "Agent"} (${sTitle})` : (p.program.name || "Agent");
      });
    const isLastTab = (space.tabs ?? []).length <= 1;
    const tabTitle = tab.name || "当前标签页";

    const details = [`该标签页包含 ${tabPanes.length} 个分屏窗格`];
    if (agentNames.length) details.push(`含运行中 Agent：${agentNames.join("、")}`);
    if (isLastTab) details.push(`这也是 Space「${space.name}」的最后一个标签页，关闭后将同时关闭该 Space`);
    details.push("关闭后将结束其中终端且无法撤销。");

    const btn = (id, label, bg, fg, border, onClick) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(border)
        .bg(bg).text_color(fg).cursor_pointer().hover(s => s.opacity(0.88))
        .on_click(onClick).child(label);

    return v_flex()
      .id("confirm-close-tab")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.confirm();
        else if (e.key === "escape") this.cancel();
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(`关闭标签页「${tabTitle}」？`))
        .child(div().text_size(11).text_color(t.dim).flex_none().child("Esc")))
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().text_size(12.5).text_color(t.muted).child(details.join("；")))
      .child(h_flex().justify_end().gap(8).text_size(12)
        .child(btn("cct-no", "取消 (Esc)", t.raised, t.foreground, t.border, () => this.cancel()))
        .child(btn("cct-yes", "确认关闭 (Enter)", t.ansi1, "#ffffff", t.ansi1, () => this.confirm())));
  }
}
