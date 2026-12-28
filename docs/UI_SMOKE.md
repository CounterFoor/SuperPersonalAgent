# SPA UI 端到端冒烟测试

`scripts/ui-smoke.cjs` 驱动**真实 Electron Chromium** 加载**真实 SPA Web UI**，完成一次「发消息 → 工具审批 → 工具执行 → 最终回答」的完整闭环，并校验过程中无控制台/页面错误。它是纯本地、可复现的自动化测试：不联网、不需要 API Key、不修改用户真实 `~/.spa` 数据。

## 覆盖范围

1. 在 `os.tmpdir()` 下创建临时 `SPA_HOME` 与 `workspace`，写入 `config.json`：mock LLM（`openai-compatible`）、`tools.approval = "ask"`、`memory.autoExtract = false`、hashed 嵌入。
2. 在 `127.0.0.1` 随机端口启动脚本化 OpenAI 兼容 SSE mock LLM：
   - 第 1 次请求返回工具调用流，要求 `fs_write` 写入 `ui-smoke-proof.txt`（固定内容）；
   - 收到 `tool` 角色的工具结果后，第 2 次请求返回包含 `UI_E2E_OK` 的最终回答流。
3. 用 `require('electron')` 解析真实 Electron 可执行文件，启动 `scripts/ui-smoke-main.cjs`（已移除 `ELECTRON_RUN_AS_NODE`）。
4. Electron 主进程通过 `import('../src/server/index.js')` 启动真实服务（端口 0），创建隐藏 `BrowserWindow`（`show:false`、`backgroundThrottling:false`、`contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`），加载 `${url}/?desktop=1`。
5. 通过 `webContents.executeJavaScript` 驱动页面：
   - 等待 `#composer-input`，填入中文提示词并派发 `input` 事件，确认 `#btn-send` 变为可用后点击发送；
   - 等待 `.approval-card` 的「批准」按钮，点击前保存 `ui-approval.png`；
   - 点击「批准」，等待 `.tool-card[data-tool-name="fs_write"]` 出现成功结果；
   - 等待 `#messages` 中出现最终标记 `UI_E2E_OK`，保存 `ui-final.png`；
   - 收集 `console-message` 与页面未捕获错误（含 `window.onerror` / `unhandledrejection`），断言零错误。
6. 编排脚本额外校验 mock LLM 确实收到了 `fs_write` 的工具结果，且工作区文件 `ui-smoke-proof.txt` 内容与预期完全一致。成功后清理临时目录；失败时保留 `SPA_HOME` 以便排查。
7. 全局超时 90 秒，失败时主动结束 Electron 进程树，不会挂死。

## 为什么不在 `npm test` 中

- 需要已安装的 Electron 二进制和图形显示环境（Windows/macOS 桌面，或 Linux + Xvfb）；CI 的无显示容器无法运行。
- 会启动真实 Chromium 渲染进程与真实 HTTP/SSE 服务，单次约数秒，明显慢于单元测试。
- 因此作为独立显式执行的端到端冒烟脚本，不纳入 `npm test`。

## 运行方式

在项目根目录执行：

```bash
node --check scripts/ui-smoke.cjs && node --check scripts/ui-smoke-main.cjs
npm run test:ui
npm run test:ui -- --screenshots .spa-ui-shots
```

### 参数与环境变量

| 项 | 说明 |
|---|---|
| `--screenshots <dir>` | 截图输出目录；也支持 `--screenshots=<dir>` |
| `SPA_UI_SHOTS` | 同上的环境变量形式；优先级低于 `--screenshots` |
| 默认截图目录 | 未指定时为 `os.tmpdir()/spa-ui-smoke-shots` |
| `SPA_HOME` | 由脚本强制设为自建临时目录，避免污染本机真实配置 |
| `ELECTRON_RUN_AS_NODE` | 子进程环境中会被删除，防止 Electron 以 Node 模式启动 |
| 无显示 Linux | 无 `DISPLAY` / `WAYLAND_DISPLAY` 时打印 `SKIP` 并以退出码 **2** 结束 |

## 预期输出

成功时（退出码 0，最后一行为 `UI_SMOKE_OK`）：

```text
[ui-smoke] Electron binary: .../node_modules/electron/dist/electron.exe
[ui-smoke] mock LLM: http://127.0.0.1:<port>/v1
[ui-smoke] SPA_HOME: <tmp>/spa-ui-smoke-*/home
[ui-smoke] spawned Electron pid: <pid>
[ui-smoke] SPA server ready at http://127.0.0.1:<port>
[ui-smoke] UI loaded
[ui-smoke] prompt entered
[ui-smoke] clicked send
[ui-smoke] approval requested: {"approvalId":"...","tool":"fs_write","text":"批准"}
[ui-smoke] captured .../ui-approval.png
[ui-smoke] clicked approve
[ui-smoke] tool result: {"ok":true,"failed":false,"status":"完成 · ... ms",...}
[ui-smoke] final marker found in #messages
[ui-smoke] captured .../ui-final.png
[ui-smoke] zero console/page errors; messages length: ...
[ui-smoke] verified: approval -> fs_write tool result -> proof file content
[ui-smoke] PASS: mock LLM calls=2, proof=<tmp>/.../ui-smoke-proof.txt
UI_SMOKE_OK
```

证据截图：`ui-approval.png`（审批卡片可见）、`ui-final.png`（工具结果与 `UI_E2E_OK` 最终回答可见）。仓库 [docs/assets](assets) 中的三张截图（`ui-home.png`、`ui-approval.png`、`ui-final.png`）即来自本机该流程的真实 Electron 运行；其中欢迎页在审批流程开始前截取。Windows 11 + Node 24.15 + Electron 45 上已实测通过（`PASS: mock LLM calls=2`，零控制台/页面错误）。

失败时（非零退出码）会打印失败步骤、控制台消息、mock 请求数以及保留的临时 `SPA_HOME` 路径。

## 故障排查

- **`Cannot resolve the Electron binary` / `Electron binary is missing`**：项目 `devDependencies` 中的 `electron` 未正确安装，或二进制下载被跳过。在允许安装依赖的环境中执行 `npm install`；若默认下载源不可达，可设置 `ELECTRON_MIRROR` 后重装（本项目在受限网络下即通过镜像完成安装）。本冒烟脚本自身不会安装依赖。
- **`ELECTRON_RUN_AS_NODE` 干扰**：若外层工具把该变量设为 `1`，Electron 会作为普通 Node 运行、没有 `app`/`BrowserWindow`。脚本已在子进程环境中删除它；若手动运行 `scripts/ui-smoke-main.cjs` 请注意清除。
- **Linux 无头环境（退出码 2）**：真实 Chromium 需要显示服务，可安装 `xvfb` 后用 `xvfb-run -a node scripts/ui-smoke.cjs` 运行。
- **90 秒超时**：查看 stdout/stderr 中的 `FAIL at step` 及控制台消息；检查本机是否有安全软件拦截隐藏 Electron 窗口或本地回环端口。
- **残留进程**：脚本在超时或异常时会调用 `taskkill /t /f`（Windows）或 `SIGKILL`（POSIX）清理自己启动的 Electron 进程树。

## 局限性

- 使用脚本化 mock LLM，只校验 SSE wire 格式与 UI 交互链路，**不测试真实模型质量、中文表达或复杂推理**。
- 采用隐藏窗口 + `executeJavaScript` 驱动 DOM 与点击，不模拟操作系统级鼠标/键盘、系统托盘、全局热键或窗口 blur 行为；这些桌面外壳行为需要在真实桌面会话中手动确认（`SPA_SMOKE` 模式只验证服务启动、页面加载与退出码，且会跳过单实例锁与快捷键注册）。
- 仅覆盖「写文件工具 + 一次批准」这条端到端主路径；记忆面板、会话切换、拒绝/取消、窄屏布局等分支主要由单元/接口测试或人工检查覆盖，未全部纳入自动 UI 测试。
