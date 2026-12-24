// tmux-style Ctrl+B leader overlay for Herdr.
// Press Ctrl+B, then one command key. Auto-dismisses on action, Esc, or 3.5s idle.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { panes, focused, run, props, closeOverlay, openOverlay, theme, checking } from "herdr";

export default class TmuxLeader extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.done = false;
    if (!checking()) {
      this.timer = cx.timer.after(3500, () => this.dismiss());
    }
  }

  close() {
    this.timer?.cancel();
  }

  dismiss() {
    if (this.done) return;
    this.done = true;
    this.timer?.cancel();
    const oid = props()?.overlay;
    if (oid) closeOverlay(oid);
  }

  execCmd(cmd, args = {}) {
    this.dismiss();
    run(cmd, args);
  }

  cyclePane(delta = 1) {
    const f = focused();
    const all = panes();
    const cur = (f?.pane ? all.find(p => p.pane === f.pane) : null) || all.find(p => p.focused);
    this.dismiss();
    if (!cur) return;
    const siblings = all.filter(p => p.tab === cur.tab);
    if (siblings.length <= 1) return;
    const idx = siblings.findIndex(p => p.pane === cur.pane);
    const next = siblings[(idx + delta + siblings.length) % siblings.length];
    if (next?.pane) run("pane.focus", { pane: next.pane });
  }

  handleKey(e) {
    const ks = String(e.keystroke || "").toLowerCase();
    const k = String(e.key || "");
    const kl = k.toLowerCase();
    const mods = e.modifiers || {};

    // Ignore bare modifier presses
    if (["shift", "control", "alt", "platform", "meta", "capslock"].includes(kl)) return false;

    // Pass-through Ctrl+B
    if (ks === "ctrl-b" || (mods.control && kl === "b")) {
      this.dismiss();
      run("terminal.send_key", { keys: "ctrl-b" });
      return true;
    }

    if (kl === "escape" || kl === "q") {
      this.dismiss();
      return true;
    }

    // Pane navigation (arrows + hjkl + Tab / Shift+Tab / o)
    if (kl === "left" || kl === "h") { this.execCmd("pane.go", { direction: "left" }); return true; }
    if (kl === "right" || kl === "l") { this.execCmd("pane.go", { direction: "right" }); return true; }
    if (kl === "up" || kl === "k") { this.execCmd("pane.go", { direction: "up" }); return true; }
    if (kl === "down" || kl === "j") { this.execCmd("pane.go", { direction: "down" }); return true; }
    if (kl === "tab" || kl === "backtab" || ks === "shift-tab") { this.cyclePane(mods.shift || kl === "backtab" ? -1 : 1); return true; }
    if (kl === "o") { this.cyclePane(1); return true; }

    // Pane split (% / v = right, " / s = down)
    if (k === "%" || ks === "shift-5" || kl === "v") { this.execCmd("pane.split", { direction: "right" }); return true; }
    if (k === "\"" || ks === "shift-'" || kl === "s") { this.execCmd("pane.split", { direction: "down" }); return true; }

    // Pane zoom / close / swap
    if (kl === "z") { this.execCmd("pane.zoom", {}); return true; }
    if (kl === "x") { this.execCmd("pane.close", {}); return true; }
    if (k === "{" || ks === "shift-[") { this.execCmd("pane.swap", { direction: "left" }); return true; }
    if (k === "}" || ks === "shift-]") { this.execCmd("pane.swap", { direction: "right" }); return true; }

    // Tab (tmux Window) operations
    if (kl === "w") { this.execCmd("mod.open", { name: "tmux-tree" }); return true; }
    if (kl === "c") { this.execCmd("tab.new", {}); return true; }
    if (kl === "n") { this.execCmd("tab.next", {}); return true; }
    if (kl === "p") { this.execCmd("tab.prev", {}); return true; }
    if (k === ",") { this.execCmd("tab.rename", {}); return true; }
    if (k === "&" || ks === "shift-7") {
      this.dismiss();
      openOverlay({ mod: "confirm-close-tab", kind: "dialog", width: 380, height: 172 });
      return true;
    }
    if (/^[1-9]$/.test(k) && !mods.shift && !mods.control && !mods.alt && !mods.platform) {
      this.execCmd("tab.select", { index: Number(k) });
      return true;
    }

    // Any other key cancels cleanly
    this.dismiss();
    return true;
  }

  render() {
    const t = theme();
    const row = (k1, d1, k2, d2) => h_flex().gap(6).items_center().min_w(0)
      .child(h_flex().flex_1().min_w(0).gap(4).items_center()
        .child(div().px(4).py(0).rounded(3).bg(t.raised).border_1().border_color(t.border).text_size(9.5).font_semibold().text_color(t.accent).flex_none().child(k1))
        .child(div().text_size(10).text_color(t.muted).truncate().child(d1)))
      .when(Boolean(k2), el => el.child(h_flex().w(68).flex_none().gap(4).items_center()
        .child(div().px(4).py(0).rounded(3).bg(t.raised).border_1().border_color(t.border).text_size(9.5).font_semibold().text_color(t.accent).flex_none().child(k2))
        .child(div().text_size(10).text_color(t.muted).truncate().child(d2))));

    return v_flex()
      .id("tmux-leader")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.handleKey(e)) cx.stop_propagation();
      })
      .size_full()
      .px(10)
      .py(8)
      .gap(5)
      .rounded(8)
      .bg(t.popover)
      .border_1()
      .border_color(t.accent)
      .text_color(t.foreground)
      .child(h_flex().gap(6).items_center()
        .child(div().px(5).py(1).rounded(4).bg(t.selected).text_size(10).font_semibold().text_color(t.accent).child("Ctrl+B"))
        .child(div().text_size(10.5).font_medium().text_color(t.foreground).child("tmux"))
        .child(div().flex_1())
        .child(div().text_size(9.5).text_color(t.dim).child("Esc")))
      .child(div().h(1).bg(t.border))
      .child(row("hjkl", "切Pane", "Tab", "轮切"))
      .child(row("% / v", "右分屏", "z", "Zoom"))
      .child(row("\" / s", "下分屏", "x", "关Pane"))
      .child(row("c/n/p", "Tab", "1-9", "直达"))
      .child(row(", / &", "改/关", "{/}", "换位"))
      .child(row("w", "列表", "^B", "透传"));
  }
}
