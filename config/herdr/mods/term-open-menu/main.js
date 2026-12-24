import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { focused, panes, props, run, theme, closeOverlay } from "herdr";

export default class TermOpenMenu extends View {
  openIn(place) {
    const p = props() || {};
    const dirPath = p.dir;
    const oid = p.overlay;
    if (oid) closeOverlay(oid);
    if (!dirPath) return;

    if (place === "tab") {
      run("terminal.open", { folder: dirPath, place: "tab" });
      return;
    }
    const f = focused();
    const allPanes = panes();
    const pane = (f?.pane ? allPanes.find(x => x.pane === f.pane) : null)
      || allPanes.find(x => x.focused)
      || null;
    if (pane?.pane) {
      run("pane.focus", { pane: pane.pane });
      run("terminal.open", { folder: dirPath, place });
    } else {
      run("terminal.open", { folder: dirPath, place: "tab" });
    }
  }

  render() {
    const t = theme();
    const p = props() || {};
    const label = p.label || (p.dir ? p.dir.split("/").filter(Boolean).pop() : "") || "目录";

    const item = (id, icon, title, place) => h_flex().id(`term-menu-${id}`).h(28).px(8).gap(8).items_center().rounded(5).cursor_pointer()
      .hover(s => s.bg(t.hover))
      .on_click(() => this.openIn(place))
      .child(div().w(14).flex_none().text_size(11.5).text_color(t.accent).child(icon))
      .child(div().text_size(12).text_color(t.foreground).child(title));

    return v_flex().w_full().p(5).gap(2).text_color(t.foreground)
      .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(`>_ ${label}`))
      .child(div().h(1).bg(t.border).mx(4).my(1))
      .child(item("right", "◧", "向右分屏 (Pane)", "right"))
      .child(item("down", "⬓", "向下分屏 (Pane)", "down"))
      .child(item("tab", "＋", "新开标签 (Tab)", "tab"));
  }
}
