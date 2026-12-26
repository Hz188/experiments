# Herdr + Hammerspoon + Heptabase Bridge Backup (Sanitized)

Sanitized backup of custom macOS terminal & remote development workflow configurations.

> All personal usernames (`<YOUR_USER>`), SSH host aliases (`remote-dev` / `remote-dev-ide`), internal URLs, and shared storage paths (`/data/shared`) have been replaced with placeholders. Replace them with your own values before deploying on a new machine.

## Directory Structure

- `config/herdr/`
  - `mods/files-remote/`: Submodule-aware remote file tree, inline image preview (cached outside `mods/` to avoid hot-reload), `@` path insertion into focused terminal/agent, and pointer-anchored `>_` popup menu to open terminal in right/down split or new tab.
  - `mods/changes-remote/`: Recursive submodule & nested-repo git diff viewer with collapsible compact folder tree view, commit history selector, and All-Dirty multi-repo summary.
  - `mods/jobs-remote/`: GPU queue (`aq`) sidebar with Job ID / Date / Flat grouping, booking & timeline display, live GPU telemetry (`util`, `mem`, `power`), `--borrow` submit, and `@` / `Files` / IDE log actions.
  - `mods/traffic-remote/`: On-demand remote AGY CLI daily proxy traffic panel combining exact `mihomo` `/proc/<pid>/io` logs with historical transcript token estimates, 7d/14d daily bars, and per-day top session breakdown.
  - `mods/sheet-tabs-custom/`: Custom tab bar with low-frequency remote host load pill, automatic agent session title sync, `Jobs` panel toggle, and tab-close confirmation hook.
  - `mods/sheet-pane-space/`: Pane header showing `[machine · Space]` badge, agent session title, live working duration, and last-level directory name for unnamed shell panes.
  - `mods/confirm-close-tab/`: Confirmation dialog for `Cmd+W` and tab close button.
  - `mods/tmux-leader/`: `Ctrl+B` tmux-style leader overlay in bottom-left (`hjkl`/arrows, `Tab` pane cycle, `w` choose-tree, `%/v`, `"/s`, `z`, `x`, `c`, `n/p/1-9`, `,`, `&`, `{/}`, `Ctrl+B` pass-through).
  - `mods/tmux-tree/`: `Ctrl+B w` tmux `choose-tree` style global Space / Tab / Pane switcher (always expands all spaces, shows agent session titles & last-level folder names).
  - `mods/term-open-menu/`: Pointer-anchored popup menu for opening terminals in right/down pane or new tab.
  - `mods/im-sync/`: Syncs active terminal/agent focus state for Hammerspoon input-method switching.
  - `layouts/main-remote-files.json`, `keys.json`, `settings.json`, `themes/*.json` (6 custom themes).
- `config/hammerspoon/`
  - `init.lua`: Automatic English/Chinese input-method switching by app & terminal agent state, plus `Option+O` quick remote path opener.
  - `open_in_idev.py`: Helper to open local or remote SSH paths directly in IDE.
- `config/heptabase-bridge/`
  - `heptabase-bridge-server.py`: Local macOS HTTP bridge daemon (token-authenticated on `127.0.0.1:21219`).
  - `com.example.heptabase-bridge.plist`: LaunchAgent template.
  - `heptabase-remote-client.py`: Remote client CLI forwarded via SSH `RemoteForward`.

## Quick Restore on a New Mac

1. Copy `config/herdr/{mods,layouts,themes,keys.json,settings.json}` into `~/.config/herdr-app/`.
2. Replace `<YOUR_USER>`, `remote-dev`, `remote-dev-ide`, `/data/shared`, and `https://your-queue-dashboard.example.com/` with your environment values.
3. Validate mods with `herdr-app check ~/.config/herdr-app/mods/<mod>` and switch layout to `main-remote-files`.
4. Copy `config/hammerspoon/*` into `~/.hammerspoon/` and reload Hammerspoon.
5. For Heptabase remote bridge, generate a random 256-bit token in `~/.config/heptabase-bridge/token` (`chmod 600`) and load the LaunchAgent.
