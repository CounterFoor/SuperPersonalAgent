# AGENTS.md — 给编码 Agent 的项目约束

本文件面向在本仓库工作的编码 Agent（以及人类贡献者）。开始修改前请先阅读 `docs/CONTRACTS.md` 与相关模块文档；`docs/ROADMAP.md` 是功能清单的唯一权威来源。

## 项目速览

- **项目**：SPA（Super Personal Agent），本地优先、长期记忆、真实工具执行的个人智能体。Node.js ESM（`"type": "module"`），要求 Node >= 22.13.0。
- **核心依赖**：本地运行时只使用 Node 内置模块。`devDependencies` 含 Electron 与远程 E2EE 使用的 `@noble/ciphers`、`@noble/curves`、`@noble/hashes`；`mobile/` 有独立的 uni-app + Vue 3 依赖树。**未经明确同意，不得新增运行时依赖**。
- **持久状态**：默认为用户数据目录下的一个 SQLite 文件 `spa.db`（WAL）；仓库内不得提交 `spa.db`、`.env` 或任何真实令牌。
- **入口**：CLI `src/cli.js`、本地 HTTP/SSE 服务 `src/server/index.js`、Electron 桌面壳 `desktop/`。

## 常用命令

```sh
npm ci --ignore-scripts        # 安装开发依赖（CI 使用；不要运行依赖的安装脚本）
npm run verify                 # 必跑：静态检查 + 全部测试；提交前必须通过
npm test                       # 仅测试：node --test --test-concurrency=4
node --test tests/features.test.js   # 跑单个测试文件
node src/cli.js --help         # CLI 帮助
npm run demo                   # 演示脚本
npm run test:ui                # Electron/UI 冒烟（需要桌面环境）
```

- 当前 `npm test` / `npm run verify` 共 435 项测试（38 个测试文件）：Windows 上预期 432 通过、2 跳过（POSIX 权限断言），0 失败（本次变更后未在 Windows 重跑）；macOS 实测 432 通过、2 跳过（Windows 专用断言，如 ADS 冒号路径），0 失败。
- CI（`.github/workflows/ci.yml`）在 `ubuntu-latest`、`windows-latest`、`macos-15-intel`（x86_64）、`macos-15`（Apple Silicon arm64）上运行 `node --test --test-concurrency=2`。不要删除 arm64 任务；不要修改 macOS runner 的架构校验步骤。`mobile/` 的 H5 构建可用 `npm --prefix mobile run build:h5`（需先在 `mobile/` 安装依赖）；原生 App 构建不在 CI 内。

## 代码布局

| 路径 | 职责 |
| --- | --- |
| `src/core/agent.js` | Agent 循环、系统提示词、工具调用、任务核验/自动修复/停滞检测、记忆抽取触发 |
| `src/config.js` | 默认配置、旧配置迁移、`env:VAR` 密钥解析 |
| `src/memory/` | SQLite 记忆库、混合检索（FTS5 + 哈希向量/远程 embedding）、consolidation（抽取/摘要/档案） |
| `src/skills/index.js` | `SKILL.md` 技能库（`SkillStore`）与使用统计 |
| `src/tools/` | `ToolRegistry`、内置工具（当前 21 个）、审批与路径边界 |
| `src/computer/`、`src/browser/`、`src/voice/`、`native/` | 多端操控与语音：可选 macOS 桌面驱动（Swift 辅助程序，默认关闭）、可选 Chrome CDP 浏览器工具（默认关闭）、whisper.cpp/ffmpeg/piper 语音服务与 Web 语音控件 |
| `src/mcp/client.js` | 零依赖 stdio MCP 客户端与 `McpManager` |
| `src/providers/` | OpenAI 兼容与 Anthropic 流式客户端 |
| `src/server/index.js` | 本地 HTTP/SSE 服务、REST API、Origin/Content-Type 防护 |
| `src/web/` | 纯静态 Web UI（对话、审批卡片、记忆/档案/待确认提案面板） |
| `src/cli.js` | CLI 子命令（chat/ask/serve/desktop/memory/task/skills/remote/…） |
| `src/remote/`、`src/relay/` | E2EE 远程网关（P-256 ECDH/ECDSA、HKDF、AES-256-GCM）、WebSocket、直连/中转 |
| `src/mobile/`、`mobile/` | Web PWA（`/m/`）与 uni-app 跨端 App（HarmonyOS Next / iOS / Android / H5） |
| `src/core/{delegator,watchdog}.js`、`src/memory/layers.js`、`src/tools/{hooks,jobs}.js`、`src/server/{audit,stats}.js` | P1：委派、看门狗、分层档案、Hooks/后台作业、审计/统计 |
| `desktop/` | Electron 主进程与 preload（contextIsolation + sandbox，禁止暴露 `ipcRenderer`） |
| `tests/` | `node:test` 测试；全部使用临时目录与本地 mock，无真实网络/API Key |

## 契约与文档

- `docs/CONTRACTS.md` 是模块、工具、REST API、SSE 事件与持久化格式的**契约**。修改公开行为、工具参数/返回、API 路由、SSE 事件或配置键时，必须同步更新该文件；保持向后兼容，优先“新增”而不是改写已有字段。
- `docs/ARCHITECTURE.md` 记录实现细节、配置默认值与测试矩阵；`docs/ROADMAP.md` 记录已交付与未实现功能；`README.md` 是功能亮点与使用入口。
- 当行为/工具数/测试数发生变化时，同步更新：`README.md`、`docs/ARCHITECTURE.md`、`docs/CONTRACTS.md`、`docs/FAQ.md`、`docs/QUICKSTART.md`、`docs/README.md`、`docs/ROADMAP.md` 中相关数字与描述。
- **不得把未实现能力写成已实现**。未完成项明确写在 `docs/ROADMAP.md` 的未实现/部分实现中。
- 文档语言为中文；代码、注释、标识符、提交信息用英文/中文均可，但保持与周边一致。

## 测试规则

- 每个行为变更都要附测试；优先在 `tests/` 对应文件追加，或新增 `tests/<topic>.test.js`（测试运行器会自动发现）。
- 测试必须可重复、可离线：使用 `fs.mkdtemp(os.tmpdir())` 临时目录和本地 `http.createServer` mock；禁止触碰真实 `~/.spa`、真实网络或真实 API Key。
- 不要为了让测试变绿而删弱断言或跳过测试；不得改小已有断言。修不了就如实报告失败。
- Windows 注意：进程树清理/临时目录删除可能因句柄未释放产生 `EBUSY`，使用重试或事件等待，不要靠删测试。
- `npm run verify` 还会检查 Markdown 相对链接、文内 `npm run` 脚本存在性、JavaScript 语法、必需文件与内部路径/密钥泄漏，请保持干净。

## 安全与边界约束（不可放宽）

- 工具调用必须经过 `ToolRegistry` 的参数校验、风险分级（`read`/`write`/`exec`/`privacy`/`network`）与审批策略；默认仅 `read` 自动放行。`clipboard_read` 属 `privacy`，不得降级。
- 文件系统工具必须保持在 workspace 边界内，拒绝符号链接逃逸、Windows ADS/冒号路径；不要绕过 `resolveWorkspacePath` / 边界检查。
- 密钥只能经 `env:VAR` 解析；不得把密钥写入日志、错误信息、记忆或仓库文件。错误与 MCP 输出必须脱敏/截断。
- HTTP 服务必须保留精确同源 `Origin` 校验、`application/json` Content-Type 校验、Host 检查与静态文件 realpath 边界；全局绑定仅限本地回环，除非明确设计。
- 记忆/摘要注入系统提示时必须作为不可信数据定界并转义；自动抽取的记忆默认进入 `proposal` 待确认队列，不要把默认模式改成 `auto`。
- Electron 保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；preload 不暴露原始 `ipcRenderer`。
- 不要通过新增外部依赖、放宽审批或关闭测试来“解决”问题。

## Git 约定

- 提交信息使用 `<type>: <简短说明>`，type 用 `feat` / `fix` / `test` / `docs` / `ci` / `chore` / `refactor`。
- 一次提交只做一件事；提交前运行 `npm run verify` 并确保 `git status` 只剩预期改动。
- 不要提交 `.env`、`spa.db`、`node_modules`、临时日志、`.dsh-crew` 或任何本机私有路径。
- 不要强制推送；不要改写已推送的历史。推送需要维护者明确同意。
- 修改 `.github/workflows/` 需要带 `workflow` 权限的 GitHub 凭据。

## 相关文档

- [架构说明](docs/ARCHITECTURE.md)
- [模块与接口契约](docs/CONTRACTS.md)
- [路线图与未实现项](docs/ROADMAP.md)
- [安全说明](docs/SECURITY.md)
- [快速开始](docs/QUICKSTART.md)
- [常见问题](docs/FAQ.md)
