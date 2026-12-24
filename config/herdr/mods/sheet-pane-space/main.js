// Upgraded pane header: displays [machine · Space] pill, live agy/agent elapsed status, and repo branch.
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, spaces, agents, shared, props, run, theme, home, checking } from "herdr";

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

function formatAge(sinceMs) {
  if (!sinceMs || sinceMs <= 0) return "";
  const sec = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${sec % 60 > 0 && min < 10 ? `${sec % 60}s` : ""}`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60 > 0 ? `${min % 60}m` : ""}`;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function lastDir(cwd) {
  if (!cwd) return "";
  const clean = cwd.replace(/\/+$/, "");
  if (!clean) return "/";
  const parts = clean.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "/";
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

export default class PaneSpace extends View {
  init(_props, cx) {
    this.hovered = false;
    this.hasLiveAgent = false;
    if (!checking()) {
      // Gentle 5s tick ONLY triggers redraw when this pane has an active agent status
      cx.timer.every(5000, cx => {
        if (this.hasLiveAgent) cx.notify();
      });
    }
  }

  button(t, id, iconName, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(14));
  }

  render() {
    const pane = props()?.pane;
    const all = panes();
    const p = all.find(o => o.pane === pane);
    if (!p) {
      this.hasLiveAgent = false;
      return div();
    }
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;

    const allSpaces = spaces();
    const sp = allSpaces.find(s => (s.tabs ?? []).some(tb => tb.id === p.tab))
      || allSpaces.find(s => s.active)
      || null;
    const spName = sp?.name || "";
    const spMachine = sp?.machine || null;
    const spColor = sp ? spaceHex(base, sp.id) : t.accent;
    const spTip = sp ? `${spMachine || "Mac"} · ${sp.name}` : "";

    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const dirName = lastDir(p.cwd);
    const agyTitle = p.program?.agent && p.terminal ? ((shared("agy.titles") ?? {})[p.terminal] || "") : "";
    const agentLabel = p.program?.agent
      ? (agyTitle ? `${p.program.name || "Antigravity"} · ${agyTitle}` : p.program.name)
      : null;
    const name = p.name
      || agentLabel
      || (p.program?.shell && dirName)
      || title
      || dirName
      || p.program?.name
      || "terminal";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;
    this.hasLiveAgent = Boolean(st);

    const ag = st ? agents().find(a => a.pane === pane || (p.terminal && a.address === p.terminal)) : null;
    const age = ag?.since ? formatAge(ag.since) : "";

    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, el => el.bg(t.background))
      .text_size(12.5)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(spName), el => el.child(
        h_flex().id(`ph-space-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
          .bg(background ? t.hover : spColor + "1c")
          .tooltip(spTip)
          .child(div().size(7).flex_none().rounded(2).bg(spColor))
          .when(Boolean(spMachine), e => e.child(
            div().text_size(10.5).text_color(background ? t.dim : t.muted).flex_none().child(`${spMachine} ·`)
          ))
          .child(div().max_w(140).truncate().text_size(11.5).font_semibold().text_color(background ? t.foreground : spColor).child(spName))
      ))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(280).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
        .bg(t.accent + "24").text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(t.accent + "38")).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/pane/unzoom.svg").size(12))
        .child(`Zoomed · ${all.filter(o => o.tab === p.tab).length} panes`)))
      .child(div().flex_1().truncate().text_color(t.dim).child(p.branch ? `${folder(p.cwd)} · ${p.branch}` : folder(p.cwd)))
      .when(st === "working", el => el.child(
        h_flex().flex_none().h(19).px(6).gap(5).items_center().rounded(5).bg(t.working + "1c")
          .child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900))
          .child(div().text_size(10.5).font_medium().text_color(t.working).child(age ? `Working ${age}` : "Working"))
      ))
      .when(st === "blocked", el => el.child(
        div().flex_none().px(6).h(19).flex().items_center().rounded(5).bg(t.blocked + "26")
          .text_size(10.5).font_semibold().text_color(t.blocked).child(age ? `Needs you ${age}` : "Needs you")
      ))
      .when(st === "done", el => el.child(
        h_flex().flex_none().h(19).px(6).gap(4).items_center().rounded(5).bg(t.done + "1e")
          .child(div().size(6).flex_none().rounded(3).bg(t.done))
          .child(div().text_size(10.5).font_medium().text_color(t.done).child(age ? `Done ${age}` : "Done"))
      ))
      .when(st === "idle" && Boolean(age), el => el.child(
        div().flex_none().px(5).h(18).flex().items_center().rounded(4).bg(t.raised)
          .text_size(10).text_color(t.dim).child(`Idle ${age}`)
      ))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
