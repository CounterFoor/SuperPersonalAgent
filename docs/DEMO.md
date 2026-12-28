# SPA 离线演示（DEMO）

`scripts/demo.mjs` 是零依赖、可离线运行的自包含演示脚本。它内置一个脚本化的 OpenAI 兼容 mock 模型，启动 SPA 真实的 HTTP 服务与 Agentic Loop（SSE 流式输出、内置工具、审批策略、SQLite 长期记忆），**不访问外网、不需要 API Key、不改动你的 `~/.spa` 数据**。若想用真实浏览器或桌面窗口体验，优先看 [QUICKSTART.md](QUICKSTART.md)；本演示用于快速验证运行链路。

## 运行方式

在项目根目录（Node.js >= 22.13）执行：

- `npm run demo`：**单次**离线演示，等价于 `node scripts/demo.mjs --ask "请用工具告诉我现在时间"`，完成后自动退出并清理临时目录。
- `npm run demo:serve`：**常驻**演示服务，等价于 `node scripts/demo.mjs`，按 `Ctrl+C` 退出。

也可以直接调用脚本，参数更灵活（`npm run demo -- --ask 你好` 会把额外参数追加在默认参数之后，最后一次 `--ask` 生效，也可直接写成下面这样）：

```bash
node scripts/demo.mjs --ask 你好
```

### 三种模式

| 模式 | 命令 | 行为 |
|---|---|---|
| 单次提问（非交互） | `node scripts/demo.mjs --ask "你好"` | 调 `/api/chat`，把流式回答与工具事件打印到 stdout，清理临时目录后退出 0 |
| 常驻服务（默认） | `node scripts/demo.mjs` | 打印演示 URL 与示例消息，保持服务运行；浏览器打开 URL 对话，按 `Ctrl+C` 退出并清理 |
| 保留数据 | `node scripts/demo.mjs --ask "请写一个文件" --keep` | 与上面任一模式组合；退出时保留临时目录并打印路径，方便检查 `spa.db` / `demo-note.txt` |

`--help` 查看命令行帮助。

### 推荐体验的示例消息

- `你好` — 普通流式回答
- `请用工具告诉我现在时间` — 调用只读内置工具 `time_now`（无需审批）
- `请写一个文件 demo-note.txt` — 调用 `fs_write`，触发演示审批流程并把文件写入临时 workspace

在常驻模式下也可以直接用 `curl` 体验 SSE：

```bash
curl -N -H "Content-Type: application/json" -d '{"message":"请用工具告诉我现在时间"}' http://127.0.0.1:<端口>/api/chat
```

## 示例输出

`node scripts/demo.mjs --ask 你好`：

```text
SPA 离线演示 · mock 模型（零依赖 / 不联网 / 无需 API Key）
  演示 URL：http://127.0.0.1:58951
  数据目录：C:\Users\...\AppData\Local\Temp\spa-demo-3qXlDv\home
  工作目录：C:\Users\...\AppData\Local\Temp\spa-demo-3qXlDv\workspace
  示例消息：你好 · 请用工具告诉我现在时间 · 请写一个文件 demo-note.txt
  模式：单次提问（--ask），完成后自动清理临时数据。

你好！我是 SPA 的离线演示助手（脚本化 mock 模型，不联网、不需要 API Key）。我可以流式回答，也能真实调用内置工具：试试「请用工具告诉我现在时间」或「请写一个文件 demo-note.txt」。所有会话与文件都保存在临时目录，按 Ctrl+C 退出即自动清理。
```

`node scripts/demo.mjs --ask "请写一个文件 demo-note.txt"`：

```text
[工具调用] fs_write {"path":"demo-note.txt","content":"SPA 离线演示笔记\n..."}
[审批] fs_write → 自动允许（临时 workspace 内 fs_write）
[工具结果] fs_write 成功 {"ok":true,"path":"demo-note.txt","bytes":135}
已通过 fs_write 工具写入 demo-note.txt（位于临时 workspace 内）。文件操作已按演示审批策略自动允许，退出演示时会随临时目录一起清理。
```

## 演示安全边界

- 临时 `SPA_HOME` 与 `workspace` 都在系统临时目录中创建（`spa-demo-*`），退出即清理；`--keep` 可显式保留。
- mock 模型只按关键词脚本化响应；不会发送任何真实网络请求（演示里禁用了 `shell_exec`、`clipboard_write`、`http_fetch`）。
- 审批策略为 `ask`，演示脚本**只自动允许目标路径位于临时 workspace 内的 `fs_write`**，其余审批请求一律拒绝；文件写入本身也受 `allowOutsideWorkspace: false` 约束。
- 自动记忆抽取关闭（`memory.autoExtract: false`），mock 对抽取请求返回空结果，避免演示产生噪声数据。

## 切换成真实模型

演示脚本仅用于离线验证；实际使用 Ollama / OpenAI 兼容 / Anthropic 模型、配置 API Key、启动桌面端等，请阅读 [README.md](../README.md) 与 [QUICKSTART.md](QUICKSTART.md)。切换后可直接运行 `node src/cli.js doctor`、`node src/cli.js chat`、`node src/cli.js serve` 或 `npm run desktop`。真实 Electron 界面验证另见 [UI_SMOKE.md](UI_SMOKE.md)。

## 故障排查

- **`ExperimentalWarning: SQLite`**：Node 22 的 `node:sqlite` 实验性提示，属正常现象，不影响运行。
- **端口占用**：演示默认使用随机空闲端口（`port: 0`），无需手动指定；若仍报 `EADDRINUSE`，检查是否有旧演示进程残留。
- **Windows 上按 Ctrl+C 没清理临时目录**：请在终端窗口按 `Ctrl+C`（而不是从其他进程发送 `SIGINT`）——Windows 下程序化 `child.kill('SIGINT')` 会直接强制结束子进程，来不及运行清理逻辑。如需检查数据可加 `--keep`，或手动删除临时目录中的 `spa-demo-*`。
- **看不到工具调用**：使用示例中的关键词（`时间` / `写文件` / `time` / `write file`）；mock 只识别这些脚本化场景，其它消息会走普通回答。
- **中文乱码**：终端请使用 UTF-8（Windows 建议 `chcp 65001` 或使用 Windows Terminal / VS Code 终端）。
- **演示结束后残留目录**：Windows 上 SQLite 文件刚关闭时可能短暂被占用，脚本已做重试；若仍失败会打印目录路径供手动清理。
