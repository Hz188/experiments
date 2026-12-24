-- ============================================================================
-- Hammerspoon 配置：多屏光标跟随 + 终端智能输入法切换（仅纯 shell 自动英文，agy/桌面端保持中文）
-- ============================================================================

-- 启用 CLI IPC（供 /opt/homebrew/bin/hs 与 Herdr im-sync 调用）
require("hs.ipc")

-- ----------------------------------------------------------------------------
-- 1. 跨物理屏切窗口时，把鼠标瞬移到新聚焦窗口正中心
-- ----------------------------------------------------------------------------
Warpwf = hs.window.filter.new(true)
Warpwf:subscribe(hs.window.filter.windowFocused, function(win)
  if not win or not win:isStandard() then return end
  local winScr = win:screen()
  local mouseScr = hs.mouse.getCurrentScreen()
  if winScr and mouseScr and winScr:id() ~= mouseScr:id() then
    hs.mouse.absolutePosition(hs.geometry.rectMidPoint(win:frame()))
  end
end)

-- ----------------------------------------------------------------------------
-- 2. 智能输入法切换（无 activated/deactivated 竞态污染）
--    - 仅纯命令行终端（Herdr shell tab / Terminal / iTerm2）自动切英文 ABC
--    - Herdr 的 agy/claude/codex 对话 tab 自动切中文（搜狗拼音）
--    - 从纯 shell 切回 Antigravity / Chrome / 微信 / 如流 / Heptabase 等其他 App 时，
--      自动还原进入 shell 前的输入法（不把英文带出终端污染其他软件）
-- ----------------------------------------------------------------------------
local IM_EN = "com.apple.keylayout.ABC"
local function detectChineseIM()
  local methods = hs.keycodes.methods(true) or {}
  for _, id in ipairs(methods) do
    if id and id ~= IM_EN then return id end
  end
  return "com.sogou.inputmethod.sogou.pinyin"
end
local IM_CN = detectChineseIM()

local HERDR_BUNDLE = "dev.herdr.app"
local HERDR_APP_BIN = "/Users/<YOUR_USER>/.local/bin/herdr-app"
local MACISM_BIN = "/Users/<YOUR_USER>/.local/bin/macism"

-- 纯终端 App：切入即英文
local SHELL_APPS = {
  ["com.apple.Terminal"] = true,
  ["com.googlecode.iterm2"] = true,
}

-- 总是偏好中文的聊天 / AI 对话 / 笔记 App（离开 shell 切回这些 App 时强制恢复中文）
local PREFER_CN_APPS = {
  ["com.google.antigravity"] = true,      -- Antigravity 桌面端
  ["com.tencent.xinWeChat"] = true,       -- 微信
  ["com.example.hi.mac"] = true,            -- 如流
  ["com.tencent.qq"] = true,              -- QQ
  ["app.projectmeta.projectmeta"] = true, -- Heptabase
}

local inAutoEnglishShell = false
local imBeforeShell = IM_CN
local herdrQueryTask = nil
local imSwitchTask = nil
local pendingIMTimer = nil

-- 通过 macism（Apple 原生 TSM 通道）切换输入法，避免底层 TISSelectInputSource 导致搜狗丢中文标点
local function invokeMacism(sourceID)
  if imSwitchTask and imSwitchTask:isRunning() then
    imSwitchTask:terminate()
  end
  if hs.fs.attributes(MACISM_BIN) then
    imSwitchTask = hs.task.new(MACISM_BIN, function() end, { sourceID })
    imSwitchTask:start()
  else
    hs.keycodes.currentSourceID(sourceID)
  end
end

local function setIM(sourceID, expectedBundle)
  if not sourceID then return end
  if pendingIMTimer then
    pendingIMTimer:stop()
    pendingIMTimer = nil
  end
  if hs.keycodes.currentSourceID() ~= sourceID then
    invokeMacism(sourceID)
  end
  -- 仅在切英文 ABC 时做 90ms 防回弹校验（不对搜狗重复触发，避免二次打扰 IMKClient）
  if sourceID == IM_EN then
    pendingIMTimer = hs.timer.doAfter(0.09, function()
      pendingIMTimer = nil
      if expectedBundle then
        local front = hs.application.frontmostApplication()
        if not front or front:bundleID() ~= expectedBundle then return end
      end
      if hs.keycodes.currentSourceID() ~= sourceID then
        invokeMacism(sourceID)
      end
    end)
  end
end

local function enterShellMode(bundleID)
  if not inAutoEnglishShell then
    local cur = hs.keycodes.currentSourceID()
    if cur and cur ~= IM_EN then
      imBeforeShell = cur
    end
    inAutoEnglishShell = true
  end
  setIM(IM_EN, bundleID)
end

local function leaveShellMode(targetBundle, forceCN)
  if forceCN then
    inAutoEnglishShell = false
    setIM(IM_CN, targetBundle)
  elseif inAutoEnglishShell then
    inAutoEnglishShell = false
    setIM(imBeforeShell or IM_CN, targetBundle)
  end
end

-- 供 Herdr 的 im-sync mod 在内部切 tab / 切分屏 / 启停 agy 时实时调用
function SyncHerdrIM(isAgent, label)
  local front = hs.application.frontmostApplication()
  if not front or front:bundleID() ~= HERDR_BUNDLE then return end
  hs.printf("[IM] Herdr internal -> %s (%s)", isAgent and "CN/agent" or "EN/shell", tostring(label or ""))
  if isAgent then
    leaveShellMode(HERDR_BUNDLE, true)
  else
    enterShellMode(HERDR_BUNDLE)
  end
end

-- 从 `herdr-app status` + `herdr-app ls` 精确判断当前聚焦 pane 是否是 AI agent
local function detectFocusedHerdrIsAgent(statusJson, lsJson)
  local okS, st = pcall(hs.json.decode, statusJson or "")
  local okL, ls = pcall(hs.json.decode, lsJson or "")
  if not okL or type(ls) ~= "table" or type(ls.spaces) ~= "table" then return nil end

  local focusedPane = (okS and type(st) == "table") and st.focused_pane or nil
  for _, sp in ipairs(ls.spaces) do
    if sp.active and type(sp.tabs) == "table" then
      for _, tb in ipairs(sp.tabs) do
        if tb.active and type(tb.terminals) == "table" then
          if focusedPane then
            for _, term in ipairs(tb.terminals) do
              if term.pane == focusedPane then
                return term.status ~= nil and term.status ~= ""
              end
            end
          end
          local first = tb.terminals[1]
          if first then
            return first.status ~= nil and first.status ~= ""
          end
        end
      end
    end
  end
  return false
end

local function queryHerdrAndSyncIM()
  if herdrQueryTask and herdrQueryTask:isRunning() then
    herdrQueryTask:terminate()
  end
  local cmd = string.format("%q status; printf '\\n---SPLIT---\\n'; %q ls", HERDR_APP_BIN, HERDR_APP_BIN)
  herdrQueryTask = hs.task.new("/bin/sh", function(exitCode, stdOut, _stdErr)
    local front = hs.application.frontmostApplication()
    if not front or front:bundleID() ~= HERDR_BUNDLE then return end
    if exitCode ~= 0 or not stdOut or stdOut == "" then return end
    local sPart, lPart = stdOut:match("^(.-)\n%-%-%-SPLIT%-%-%-\n(.*)$")
    local isAgent = detectFocusedHerdrIsAgent(sPart, lPart)
    if isAgent == nil then return end
    hs.printf("[IM] Herdr activate -> %s", isAgent and "CN/agent" or "EN/shell")
    if isAgent then
      leaveShellMode(HERDR_BUNDLE, true)
    else
      enterShellMode(HERDR_BUNDLE)
    end
  end, { "-c", cmd })
  herdrQueryTask:start()
end

IMAppWatcher = hs.application.watcher.new(function(appName, eventType, appObj)
  if eventType ~= hs.application.watcher.activated or not appObj then return end
  local bid = appObj:bundleID()
  if not bid then return end

  if bid == HERDR_BUNDLE then
    queryHerdrAndSyncIM()
  elseif SHELL_APPS[bid] then
    hs.printf("[IM] Shell app activated -> EN (%s)", tostring(appName))
    enterShellMode(bid)
  elseif PREFER_CN_APPS[bid] then
    -- 仅当刚从自动英文终端切过来时，才主动帮切回中文，平时在 App 内绝不乱抢
    if inAutoEnglishShell or hs.keycodes.currentSourceID() == IM_EN then
      hs.printf("[IM] Restore CN -> %s", tostring(appName))
      leaveShellMode(bid, true)
    else
      inAutoEnglishShell = false
    end
  else
    -- Chrome / iDev / 其他 App：只还原进入 shell 前的输入法，平时完全不管
    if inAutoEnglishShell then
      hs.printf("[IM] Restore pre-shell IM -> %s", tostring(appName))
      leaveShellMode(bid, false)
    end
  end
end)
IMAppWatcher:start()

-- ----------------------------------------------------------------------------
-- 3. 全局快捷键 Opt + O：选中（或已复制）任意本机/远端路径 → 一键直达 iDev 打开并跳行
-- ----------------------------------------------------------------------------
local OPEN_IDEV_SCRIPT = os.getenv("HOME") .. "/.hammerspoon/open_in_idev.py"
local openIDevTask = nil

local function launchOpenInIDev(rawText)
  if not rawText or rawText:match("^%s*$") then
    hs.alert.show("未选中或复制文件路径", 1.2)
    return
  end
  if openIDevTask and openIDevTask:isRunning() then
    openIDevTask:terminate()
  end
  hs.alert.show("正在定位并在 iDev 打开…", 0.9)
  openIDevTask = hs.task.new("/usr/bin/python3", function(exitCode, stdOut, stdErr)
    if exitCode ~= 0 or not stdOut or stdOut == "" then
      hs.alert.show("iDev 打开失败: " .. tostring(stdErr or exitCode), 2.5)
      return
    end
    local ok, res = pcall(hs.json.decode, stdOut)
    if not ok or type(res) ~= "table" then
      hs.alert.show("iDev 解析返回异常", 2.0)
      return
    end
    if res.ok then
      local tag = res.reusedWindow and "复用窗口" or (res.mode == "local" and "本机" or "远端")
      hs.alert.show(string.format("iDev 打开 (%s): %s", tag, tostring(res.label or "")), 1.5)
      hs.application.launchOrFocusByBundleID("com.example.comate.x")
    else
      hs.alert.show(tostring(res.error or "未找到对应路径"), 2.2)
    end
  end, { OPEN_IDEV_SCRIPT })
  openIDevTask:setInput(rawText)
  openIDevTask:start()
end

hs.hotkey.bind({ "alt" }, "o", function()
  local savedText = hs.pasteboard.getContents()
  local beforeCount = hs.pasteboard.changeCount()

  -- 尝试复制当前选区；若没有选区则直接兜底使用现有剪贴板文本
  hs.timer.doAfter(0.05, function()
    hs.eventtap.keyStroke({ "cmd" }, "c", 0)
    hs.timer.doAfter(0.11, function()
      local afterCount = hs.pasteboard.changeCount()
      local picked = nil
      if afterCount ~= beforeCount then
        picked = hs.pasteboard.getContents()
        -- 还原用户原剪贴板，不破坏剪贴板历史
        if savedText ~= nil then
          hs.pasteboard.setContents(savedText)
        end
      else
        picked = savedText
      end
      launchOpenInIDev(picked)
    end)
  end)
end)

-- ----------------------------------------------------------------------------
-- 4. 保存 ~/.hammerspoon/*.lua 时自动热重载配置
-- ----------------------------------------------------------------------------
ConfigWatcher = hs.pathwatcher.new(os.getenv("HOME") .. "/.hammerspoon/", function(files)
  for _, file in pairs(files) do
    if file:sub(-4) == ".lua" then
      hs.reload()
      return
    end
  end
end)
ConfigWatcher:start()

hs.alert.show("Hammerspoon 已更新（仅终端区分 shell/agy）", 1.5)
