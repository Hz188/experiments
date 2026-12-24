// Lightweight reactive hook: checks the CURRENTLY FOCUSED pane (via panes()/agents())
// and notifies Hammerspoon whenever it toggles between plain shell and AI agent (agy/claude/codex).
import { View, div } from "gpui-kit";
import { focused, panes, agents, window, exec, checking } from "herdr";

const HS_BIN = "/opt/homebrew/bin/hs";

export default class ImSync extends View {
  init() {
    this.lastStateKey = null;
    this.lastPaneKey = null;
    this.lastIsAgent = null;
    this.seq = 0;
  }

  render(cx) {
    if (!checking() && window()?.active !== false) {
      const f = focused();
      const paneList = panes();
      const pane = f?.pane ? paneList.find(p => p.pane === f.pane) : paneList.find(p => p.focused);
      const paneKey = pane
        ? `${pane.tab || ""}|${pane.pane || ""}|${pane.terminal || ""}`
        : (f ? `${f.space || ""}|${f.tab || ""}|${f.pane || ""}|${f.terminal || ""}` : "");

      const termAddr = pane?.terminal || f?.terminal || null;
      // Ignore transient mid-switch frames where pane info hasn't resolved yet
      if (!pane && !termAddr) return div().size_full();
      const agentMatch = termAddr ? agents().some(a => a.address === termAddr) : false;
      // Only treat as active agent when `status` is live or present in `agents()` (ignore sticky `pane.app` after exit)
      const isAgent = Boolean((pane && pane.status) || agentMatch);
      const stateKey = `${paneKey}|${isAgent ? "1" : "0"}`;

      if (paneKey && stateKey !== this.lastStateKey) {
        const modeChanged = this.lastIsAgent !== isAgent;
        const paneChanged = this.lastPaneKey !== null && this.lastPaneKey !== paneKey;
        this.lastStateKey = stateKey;
        this.lastPaneKey = paneKey;
        this.lastIsAgent = isAgent;

        // Fire when switching shell <-> agent, or switching panes into any shell/agent pane
        if (modeChanged || paneChanged) {
          const seq = ++this.seq;
          const label = isAgent ? (pane?.app || "agent") : "shell";
          cx.spawn(async cx => {
            await cx.sleep(120);
            if (this.seq !== seq) return;
            await exec(HS_BIN, ["-c", `if SyncHerdrIM then SyncHerdrIM(${isAgent ? "true" : "false"}, ${JSON.stringify(label)}) end`], {
              on: null,
              timeout: 2000,
            }).catch(() => null);
          });
        }
      }
    }
    return div().size_full();
  }
}
