# SPA Desktop

Electron 桌面外壳，把本地 SPA 服务包装成系统级悬浮对话窗口（全局快捷键 + 托盘 + 置顶 + 失焦隐藏）。主进程在 Electron 内直接 `import` 并启动 `src/server/index.js`（随机空闲端口、只监听 `127.0.0.1`），随后加载同一服务托管的 Web UI（`/?desktop=1`），没有额外的后端子进程。

## 启动

```bash
npm install
npm run desktop
```

需要 Node.js >= 22.13。首次安装会下载 Electron 二进制（devDependency）；若网络不可达，可设置 `ELECTRON_MIRROR` 后重试。若 Electron 无法安装，可使用等价的 Web 模式 `npm run serve`（见根 [README](../README.md)）。

### 独立 macOS App（推荐日常使用）

```bash
npm install
npm run build:app                       # 生成 dist/SPA.app
ditto dist/SPA.app /Applications/SPA.app
open /Applications/SPA.app              # 或从访达 / 聚焦 / Dock 点击
```

`npm run build:app`（`scripts/build-app.mjs`，无新增依赖）把 Electron 运行时、`desktop/`、`src/`、`native/`（macOS 桌面辅助程序 Swift 源码）、`LICENSE` 和按 `package-lock.json` 筛出的生产依赖打包为自包含的 `dist/SPA.app`（Bundle ID `com.spa.desktop`，图标取自桌面托盘图标，ad-hoc 签名；Info.plist 声明 `NSMicrophoneUsageDescription`）。启动脚本 `Contents/MacOS/SPA` 会清除 `ELECTRON_RUN_AS_NODE` 后启动 `SPA.bin`，因此无论从访达、聚焦还是带 `ELECTRON_RUN_AS_NODE=1` 的终端/IDE 启动，都会运行完整桌面应用而不是静默退出。安装后将由系统 LaunchServices 独立运行，不依赖开发终端、`npm run serve` 或后台作业；数据目录仍默认 `~/.spa`（`SPA_HOME` 可覆盖），与 CLI/Web 共享，首次启动自动初始化。已在本机 macOS arm64 上实测打包、`SPA_SMOKE=1 dist/SPA.app/Contents/MacOS/SPA`、`open -n dist/SPA.app` 与安装到 `/Applications/SPA.app` 后启动并监听本地回环端口。该包为 ad-hoc 签名、未公证，仅建议本机使用；`dist/` 不提交到仓库。

- `SPA_HOME`：指定 SPA 数据目录（默认 `~/.spa`）。
- `SPA_SMOKE`：自动化冒烟模式。页面加载完成后输出 `SPA_DESKTOP_READY <url>`，约 1.2 秒后优雅退出（exit code 0），跳过单实例锁与全局快捷键注册。

安全上下文：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；预加载脚本只通过 `contextBridge` 暴露少量窗口控制（隐藏、退出、切换置顶），不暴露 Node API。页面只从本机回环地址加载，无远程内容、无 CDN。

## 桌面操控、浏览器与语音

- 桌面操控默认关闭：在 `config.json` 设置 `"computer": {"enabled": true}` 后，桌面/Web 会话会注册 13 个 `desktop_*` 工具（含 `desktop_active_app`，并支持 `computer.allowedApps` / `blockedApps` 应用策略）；macOS 首次使用按需用 `swiftc` 编译 `native/macos/SPAComputer.swift`（需 Xcode Command Line Tools），需在「系统设置 → 隐私与安全性」授予辅助功能（鼠标/键盘/AX）与屏幕录制（截屏）权限，可用 `desktop_check_permissions` 检查或请求。独立 App 已包含该 Swift 源文件。
- 浏览器操控默认关闭：设置 `"browser": {"enabled": true}` 后注册 12 个 `browser_*` 工具（导航、快照、点击、输入、按键、等待、滚动、悬停、下拉选择、前进/后退、截图、关闭），通过本机 Chrome/Chromium 的 CDP 在临时 profile 中操作（自动探测或 `browser.executablePath` / `SPA_CHROME_PATH`）。
- 语音：Web/桌面输入框提供麦克风、朗读按钮与流式分块朗读（可打断）；在 `config.json` 的 `voice.asr.model` / `voice.tts.model` 配置模型，并确保 `ffmpeg`、`whisper-cli`、`piper` 可达；也支持 `"voice": {"tts": {"engine": "say"}}` 使用 macOS 内置 `say`。桌面壳仅对本机回环页面授予麦克风权限；未配置模型/二进制时状态接口会返回不可用及原因。
- 本地小模型 Worker 默认关闭：`config.json` 开启 `agents.local.enabled` 并配置 `baseUrl`/`model` 后，`delegated_run` 可用 `agent:"local"` 委派；`budget` 与 `pricing` 控制 token 上限与费用估算。

## 交互

- 默认全局快捷键：`CommandOrControl+Shift+Space`（可在 `config.json` 的 `ui.hotkey` 修改），切换显示/隐藏。
- 托盘菜单：显示/隐藏、新会话/呼出（快捷键提示）、退出；单击托盘图标切换窗口。
- 失焦自动隐藏（`ui.hideOnBlur`），点击窗口标题栏的图钉可置顶并取消失焦隐藏（`window.spaDesktop.togglePin()`）。
- 关闭窗口只隐藏，不退出程序；通过托盘「退出 SPA」或 `window.spaDesktop.quit()` 退出。

## macOS 权限与快捷键兜底

macOS 首次注册全局快捷键可能需要辅助功能/输入监控权限；若快捷键注册失败，程序只打印警告并继续运行，可通过托盘图标（显示/隐藏、退出）完成全部操作。若系统托盘不可用，仍可从浏览器打开启动时日志中的本地 URL 使用。

Linux 使用同一路径逻辑，但真机 GUI（托盘实现差异、Wayland 全局热键限制）未做实测。不同桌面环境中 `CommandOrControl+Shift+Space` 可能已被输入法或其他应用占用，可在 `~/.spa/config.json` 的 `ui.hotkey` 中更换；冲突时窗口仍可由托盘或 Web 服务访问。

## 已验证范围

- Windows 11 + Node 24：`SPA_SMOKE` 模式已验证（服务在 Electron 主进程内启动、真实页面加载、输出就绪标记并正常退出）。
- 真实渲染进程端到端流程（发送消息 → 工具审批卡片 → 批准 → `fs_write` 执行 → 最终回答，零 console/page 错误）由根目录 `npm run test:ui` 覆盖，截图见 [docs/UI_SMOKE.md](../docs/UI_SMOKE.md)。
- 全局热键、托盘交互与失焦隐藏在代码中实现并在本机 Electron 中初始化，但未做按键级自动化验证；macOS / Linux 未实机验证。详见根 [README](../README.md) 的平台状态。

## 手动验证建议

1. 启动 `npm run desktop`，用 `CommandOrControl+Shift+Space` 呼出/隐藏悬浮窗。
2. 发送「请用工具告诉我现在时间」验证只读工具；发送「请把 hello 写入 note.txt」验证审批卡片。
3. 在审批卡片点「拒绝」，确认没有写文件；再发一次并点「批准」，确认文件出现在工作区（可在 Web UI 设置页查看工作区路径，再到文件管理器确认）。
4. 按 ESC 或点击窗口外部验证隐藏行为；从托盘退出并确认进程结束。
