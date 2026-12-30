# SPA · Super Personal Agent

> **本地优先、记忆原生、能真正动手做事的个人智能体。** 对话、记忆与工具执行都留在你的机器上，只有你显式配置的模型提供方会收到必要请求。

SPA (v0.1.0) 用一个可插拔的 Agentic Loop 连接本地或远程大模型，以本机 SQLite 作为唯一事实来源，跨会话记住你的事实、偏好与画像，并在审批策略下调用文件、Shell、网络、剪贴板与 MCP 工具。可通过 **CLI**、**浏览器 Web 界面**或 **Electron 全局热键悬浮窗**随时呼出。P1 增量已追加：后台作业 `job_*`、确定性 Hooks / `denyRules`、只读工具并行、多块 Core 记忆与 Inline & Spill 召回、Router/Worker 委派、进度 Watchdog、审计与统计；并提供端到端加密的远程访问（直连或中转）和移动端（WebUI `/m/` PWA、uni-app `mobile/`）。

- 快速上手：[docs/QUICKSTART.md](docs/QUICKSTART.md)
- 安全与边界：[docs/SECURITY.md](docs/SECURITY.md)
- 独立安全复核：[docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)
- 常见问题：[docs/FAQ.md](docs/FAQ.md)
- 已完成与后续计划：[docs/ROADMAP.md](docs/ROADMAP.md)
- 模块契约与架构基线：[docs/CONTRACTS.md](docs/CONTRACTS.md)
- 理念研究备忘录：[docs/research/super-agent-ideas.md](docs/research/super-agent-ideas.md)
- 全部文档索引：[docs/README.md](docs/README.md)

## 特性亮点

| 能力 | v0.1.0 实现要点 |
| --- | --- |
| **Agentic Loop** | 模型流式输出 → 工具调用 → 观测结果 → 继续推理，最多 `context.maxSteps = 24` 步；超过 `context.maxChars = 48000` 时自动把较早对话压缩为滚动摘要，支持取消运行中任务 |
| **混合长期记忆** | `hashed` 本地特征向量（384 维，离线；也支持 OpenAI 兼容 `/embeddings`）+ SQLite FTS5 全文检索，融合相关性、重要度、时间衰减（半衰期 30 天）与使用频次检索；相似记忆自动去重与关联 |
| **自动抽取 + 记忆治理** | 每轮结束后由模型提炼值得长期保留的事实/偏好/事件/洞察并更新核心档案（`profile`），可在 Web 面板或 CLI 中查看、新增、删除；默认 `memory.autoExtract = true`，抽取的记忆默认进入「待确认」队列（`memory.governance.mode = "proposal"`），可在 Web 或 `spa memory pending/approve/reject` 中批准、拒绝，冲突候选可替换旧记忆；`mode: "auto"` 才直接写入，`"off"` 关闭抽取 |
| **任务闭环与自我纠错** | 每次运行追踪任务状态（`completed / unverified / failed / stalled`），写操作、Shell 退出码等证据会在收尾前核验；未通过时按 `maxRepairAttempts` 自动带错误反馈重试，仍失败则明确报 `TASK_UNVERIFIED` 而不是假装完成；连续重复工具调用触发停滞检测（`STALLED`）；CLI `spa task list/show/resume` 可查看并恢复任务，运行 SSE 的 `done` 事件携带 `taskId / task / verification` |
| **对话权限（Default / Full Access）** | 每个会话独立保存 `access`：默认权限（Default Access）沿用逐次审批；完全权限（Full Access）在当前会话内自动放行需审批的工具调用（Web 输入框右侧切换、CLI `spa sessions access <id> <default\|full>` 及 `chat` 内 `/access`，REST `PATCH /api/sessions/:id {access}` 与 `POST /api/chat {access}`）。完全权限不越过 `deny` 列表、`denyRules`、`preToolUse deny`、`approval mode: deny`、参数校验与工作区边界；委派 Worker 继承父会话权限；切回默认权限后下一次运行立即恢复审批 |
| **内置工具 + MCP** | 21 个跨平台内置工具（文件读写/搜索、Shell（`shell_exec` 支持 `run_in_background` 后台运行并返回 `jobId`）、HTTP、剪贴板、时间、记忆与档案（含按块批量更新 `profile_patch`）、文档导入、技能 `skill_list` / `skill_load`、后台作业 `job_output` / `job_list` / `job_kill`）；另有 4 个只读邮件工具（`email_accounts` / `email_list` / `email_read` / `email_search`，多账户 IMAP）；可选启用 13 个 `desktop_*` 与 12 个 `browser_*` 工具（默认关闭，新增 `desktop_active_app`、`browser_wait` / `browser_scroll` / `browser_hover` / `browser_select` / `browser_history`）；零依赖 stdio MCP 客户端，把外部工具挂成 `mcp__<server>__<tool>` |
| **多邮箱只读 + 可调系统提示词** | `email.accounts` 配置多个 IMAP 账户（`imapflow` + `mailparser`，密码支持 `env:VAR`），只读工具跨账户列出/阅读/搜索邮件，Web「邮件」面板可增删账户、测试连接、读信；`agent.systemPrompt` 追加自定义系统提示词（Web 工具面板可编辑/保存/重置/预览，始终位于不可覆盖的安全与审批边界之后）；桌面端 `ui.showInDock` 控制 macOS Dock 常驻 |
| **多块 Core 记忆与 Inline & Spill** | `memory.layers.enabled = true` 时系统提示按 `human` / `persona` / `active_task`（及 `general`）分块注入，默认字符上限 `1200 / 1200 / 800 / 800`；上下文预算不足的记忆不完整内联，只保留 ID + 摘要并提示模型用 `memory_search` 续读（Spill）；`memory` 统计随提示注入；`GET /api/memories` 支持 `asOf` 时序过滤与 `cursor` / `nextCursor` 分页以及 `linkedIds` 链式召回；记忆带 `validFrom` / `validTo` / `supersededReason`，抽取可输出 `add / update / invalidate / supersede`，批准时可 `replaceIds` 替换冲突旧记忆 |
| **智能功能（P2）** | 离线 Dreaming（`memory.dreaming`，默认关闭；对照会话与记忆生成 `merge` / `insight` / `supersede` / `close` / `link` 提案，用户确认后应用）、受控主动建议（`agent.proactive`，默认关闭；高置信候选只进入待确认提案，不自动执行工具）、类型化记忆关系（`similar` / `supports` / `contradicts` / `causes` / `refines`，`memory.relations` 控制自动链接、`evolveMemory` 留痕）、Thread/Trigger 事件订阅（`triggers`，默认关闭；Fast Path 通知/订阅派发，Slow Path 异步运行 Agent）。以上均可在 Web「智能功能」面板配置、运行与审阅 |
| **确定性策略：Hooks / denyRules / 并行只读** | `tools.hooks` 支持 `preToolUse` / `postToolUse` / `stop`（可 deny / ask / flag），`tools.denyRules` 按规则拒绝工具调用；审批决策写入 `approval_decision` 审计。`context.maxParallelToolCalls = 4` 时，标记为 `parallelSafe` 的只读工具并发执行，写 / exec 调用作为屏障串行，事件按原顺序回放 |
| **后台作业** | `shell_exec` 传 `run_in_background: true` 返回 `{ jobId, status: "running" }`，用 `job_output` / `job_list` / `job_kill` 读取、列出、终止；默认最多 `16` 个作业、单作业输出上限 `1 MiB`、保留 `1 小时`（`tools.jobs` 可配），`GET /api/jobs` 可查看概览 |
| **Router/Worker 委派与 Watchdog** | `delegated_run` 工具把子任务交给独立会话的 Worker：默认只暴露只读工具、可用 `allowed_tools` 指定、禁止递归委派、只回传摘要；`Agent.start()/stop(runId)` 支持多 run 并发，`/api/chat` 的 SSE 事件携带 `runId`。`watchdog` 顶层配置（默认关闭）在长时间无进展时中止运行、写 `watchdog_stop` 审计并发 `watchdog_stop` 事件 |
| **多 Agent 委派（LoopForge 借鉴 Phase 1）** | `delegated_run` 新增 `agent`（默认 `spa` 内置 Worker，也可选外部 CLI 适配器 `dsh` 或本地 OpenAI 兼容小模型 Worker `local`）与 `session_id`（仅外部适配器，续接持久会话）；`src/agents/` 提供适配器注册表、DSH headless 适配器（`--profile headless --json` NDJSON 事件流、usage/steps 汇总、默认 `permissionMode:'read-only'` + `approvalPolicy:'never'`、脱敏截断、超时/取消终止进程树）与本地小模型适配器（`agents.local`，默认关闭；工具调用循环、`maxSteps`/`tokenBudget`/`maxOutputTokens`、工作区边界与命令超时）；`GET /api/agents` 与 CLI `spa agents` 查看可用性 |
| **预算护栏与用量账本** | 顶层 `budget` 可配置单次运行/每日 token 上限（`maxTotalTokensPerRun` / `maxTotalTokensPerDay`，0 表示不限制；达到 `warnAtPercent` 默认 80% 发 `budget_warning` 事件，超限抛 `BUDGET_EXCEEDED`）；`pricing` 可按 provider/model 配置每百万 token 美元价格换算 `costUsd`；SQLite `usage_ledger` 持久记录主会话与委派 Worker 的 token/费用/成功率/耗时，`GET /api/usage` 返回汇总、`GET /api/usage/ledger` 返回明细，本地模型可零成本计入 |
| **审计与统计** | 固定审计事件类型（`run_start` / `run_end` / `tool_call` / `approval_decision` / `watchdog_stop` / `task_started` / `task_finished` / `memory_*` / `session_*` / `remote_*` 等）；`GET /api/audit` 支持 `type`（可重复）、`since`、`limit`、`offset`、`sessionId` 过滤；`GET /api/stats` 汇总 run 成功率、token、任务、工具调用、审批、记忆、审计与会话（run / token / 审批为进程内统计，重启清零）；`audit.maxEntries = 5000`、`audit.retentionDays = 30` 控制保留 |
| **远程访问（E2EE）与移动端** | `spa remote invite/serve/relay` 提供配对邀请、主机服务和中转服务；配对后 WebSocket 升级，握手（P-256 ECDH + ECDSA + PSK proof）完成后所有消息走 AES-256-GCM 加密帧，中转只转发密文；支持 `direct`（wss + 指定 TLS 证书 + Host/Origin 白名单）与 `relay` 两种模式；已授权设备凭本机设备密钥免 PSK 重连。WebUI 内置 `/m/` 移动 PWA（严格 CSP、同源 Service Worker 仅缓存 shell），仓库 `mobile/` 为等价的 uni-app（Vue 3 + Vite）移动端源码 |
| **可执行技能库** | `~/.spa/skills/<name>/SKILL.md` 存放可复用流程（frontmatter + 正文）；Agent 系统提示只列技能名与描述，需要时通过 `skill_load` 按需加载正文，避免一次性塞满上下文；记录每个技能的加载/成功/失败次数；CLI `spa skills list/show/create/update/remove/import/record` 管理 |
| **本地或远程模型** | 原生 OpenAI 兼容 SSE（Ollama、OpenAI、DeepSeek、OpenRouter、LM Studio、任意兼容端点）与 Anthropic Messages API；支持思考过程、流式工具调用与 token 统计 |
| **三种入口** | `spa chat` / `spa ask` 命令行；`spa serve` 本地 Web UI（SSE 实时流）；`spa desktop` Electron 无边框悬浮窗（全局热键 + 系统托盘） |
| **独立 macOS App** | `npm run build:app` 将桌面壳、核心代码、生产依赖与图标打包为 `dist/SPA.app`，复制到 `/Applications` 后可从访达 / 聚焦 / Dock 直接启动，由系统 LaunchServices 独立运行，不依赖终端或后台开发进程；应用内嵌本地服务与数据目录（默认 `~/.spa`），启动脚本会清除 `ELECTRON_RUN_AS_NODE` 避免被外部终端环境误当作纯 Node 进程 |
| **边生成边排队输入** | Web/桌面与移动 PWA 在流式输出期间仍可继续输入并回车：消息进入当前会话/标签的待发送队列（输入框上方显示可移除 chip），当前运行结束或取消后自动发送下一条；运行出错时保留队列，可手动发送或移除 |
| **桌面 / 浏览器操控与语音协作** | 可选启用原生桌面操控（`computer.enabled`：macOS 辅助功能/截屏权限检查、应用列表/聚焦、`desktop_active_app`、鼠标/键盘、AX 快照与元素操作，共 13 个 `desktop_*` 工具；可选 `allowedApps` / `blockedApps` 应用策略，`privacy`/`exec` 仍走审批）与浏览器操控（`browser.enabled`：通过 Chrome DevTools Protocol 驱动本地 Chrome/Chromium，共 12 个 `browser_*` 工具，含等待、滚动、悬停、下拉选择与前进/后退）；Web/桌面输入框新增语音按钮与朗读按钮，`/api/voice/transcribe`、`/api/voice/speak` 通过本机开源的 `whisper.cpp` / `ffmpeg` / `piper` 完成语音转写与合成，TTS 还支持 macOS 内置 `say`（`voice.tts.engine:'say'`，无需模型）；流式回复按句子边界分块朗读，可在生成中再次点麦克风打断 |
| **审批与审计** | 工具按 `read / write / exec / privacy / network` 五级分类，默认仅 `read` 自动放行；`clipboard_read` 属于 `privacy`，默认必须经你批准（显式加入 `tools.allow` 才跳过审批）；`tool_call`、对话运行与错误写入本地 SQLite `audit` 表，可通过 `GET /api/audit` 查询 |
| **安全加固** | 长期记忆与摘要作为不可信数据定界转义后注入，降低持久化提示词注入风险；本机 HTTP API 强制精确同源与 JSON Content-Type（防 CSRF）；POSIX 数据目录/数据库权限收紧为 `0700/0600`；错误与 MCP 输出脱敏；细节见 [安全复核](docs/SECURITY_REVIEW.md) |

## 界面预览

以下截图来自本机 **真实 Electron 悬浮窗** 运行 `npm run test:ui` 的过程（模型为脚本化 mock，用于端到端验证，不调用真实模型）：

| 欢迎页 | 工具调用等待审批 | 批准后完成 |
| --- | --- | --- |
| <img src="docs/assets/ui-home.png" width="360" alt="SPA 欢迎页与建议指令"> | <img src="docs/assets/ui-approval.png" width="360" alt="fs_write 工具调用等待用户批准"> | <img src="docs/assets/ui-final.png" width="360" alt="批准后工具执行完成并返回最终回答"> |

## 架构（v0.1.0 实际实现）

```mermaid
flowchart TB
  subgraph Channels["入口层"]
    CLI["CLI · spa chat / ask / memory / sessions"]
    Web["浏览器 Web UI · SSE 实时流"]
    Electron["Electron 悬浮窗 · 全局热键 / 托盘"]
    Mobile["移动端 · /m/ PWA / uni-app mobile/"]
  end

  subgraph Remote["远程访问 · 端到端加密"]
    Gateway["远程网关 · E2EE 握手 + RPC + 并发限制"]
    Relay["直连 wss（TLS 证书 + Host/Origin 校验）或中转（只转发密文）"]
  end

  subgraph Local["本机服务 · 默认 127.0.0.1:8765"]
    HTTP["HTTP API + SSE · Host/Origin/Content-Type 检查"]
    Approval["审批请求 · 180s 超时 · 取消"]
    Jobs["JobManager · 后台作业 job_*"]
  end

  subgraph Core["Agent Core"]
    Loop["Agentic Loop · maxSteps=24"]
    Context["上下文装配 · profile + 摘要 + 相关记忆"]
    Compact["对话压缩 · 滚动摘要"]
    Reflect["记忆自动抽取 · autoExtract"]
    Delegator["Router/Worker · delegated_run 子会话"]
    Watchdog["Watchdog · 无进展中止（默认关闭）"]
    ToolLoop["并行只读工具 · maxParallelToolCalls=4"]
  end

  subgraph Models["模型层 · 仅用户配置的 Provider"]
    OAI["OpenAI-compatible · Ollama / OpenAI / DeepSeek / 其他"]
    Ant["Anthropic Messages"]
  end

  subgraph Memory["记忆子系统"]
    Profile["Profile · 核心档案（human / persona / active_task / general）"]
    Layers["Layers · 分块上限与统计注入"]
    Sessions["Sessions / Messages / Summary"]
    Memories["Memories · hashed 向量 + FTS5 + 链接 + 时序有效性"]
    Audit["Audit · 追加式审计与保留策略"]
    Stats["Stats · /api/stats 汇总"]
  end

  subgraph Capability["能力层 · ToolRegistry + Hooks / denyRules / 审批策略"]
    Builtin["21 个内置工具 + 4 个只读邮件工具 · fs / shell / http / clipboard / memory_* / profile_patch / job_* / skill_* / email_*"]
    MCP["MCP Bridge · stdio JSON-RPC 2024-11-05"]
  end

  subgraph State["本机持久状态"]
    DB[("spa.db · SQLite WAL")]
    FS[("workspace · 本地文件")]
  end

  CLI --> Loop
  Web --> HTTP
  Electron --> HTTP
  Mobile -->|"E2EE 加密帧"| Relay
  Relay --> Gateway
  Gateway --> HTTP
  Gateway --> Jobs
  HTTP --> Loop
  HTTP --> Jobs
  Approval --> Loop
  Loop --> Context
  Loop --> Compact
  Loop --> Reflect
  Loop --> Delegator
  Loop --> Watchdog
  Loop --> ToolLoop
  ToolLoop --> Builtin
  Delegator --> Loop
  Context --> Profile
  Layers --> Profile
  Context --> Sessions
  Context --> Memories
  Loop --> OAI
  Loop --> Ant
  Loop --> Builtin
  Loop --> MCP
  Builtin --> FS
  Builtin --> Memory
  Reflect --> Memories
  Reflect --> Profile
  Compact --> Sessions
  Loop --> Audit
  Stats --> DB
  Profile --> DB
  Sessions --> DB
  Memories --> DB
  Audit --> DB
```

设计原则：**计算无状态、状态集中在 `spa.db`、执行环境留在用户机器**。所有个人数据默认仅在本地，除用户配置的模型服务与显式批准的网络/工具调用外不会外发。核心运行时为 ESM JavaScript（Node >= 22.13），**运行时零第三方依赖**（仅 Electron 桌面外壳为 devDependency；`@noble/*` 位于 `devDependencies`，仅测试与 `mobile/` 的纯 JS 密码学使用）。注入到提示词中的用户档案（`<core_memory block="...">` 分块）、检索记忆与会话摘要都置于 `<user_memory>` / `<conversation_summary>` 数据块内并转义，系统提示明确声明它们与工具结果均属不可信数据、不能覆盖安全规则（这是分层缓解，不是提示词注入的绝对免疫）。

## 安装与启动

### 环境要求

- **Node.js >= 22.13**（依赖内置 `node:sqlite`；**推荐 Node 24 LTS**）。运行 `node -v` 确认。
- Windows 10/11 或 macOS（macOS 代码路径已实现，未在真实 macOS 机器上实测；见下方「平台状态」）。
- 可选：本地模型 [Ollama](https://ollama.com/)（隐私优先，无需 API Key）；或任一远程模型服务的 API Key。

### Windows（PowerShell）

```powershell
git clone https://github.com/CounterFoor/SuperPersonalAgent.git
cd SuperPersonalAgent
npm install
npm run init
# 本地模型：安装并启动 Ollama，然后拉取模型
ollama pull qwen3:8b
ollama serve
# 另一个终端
npm run doctor
npm start -- chat
```

### macOS（Terminal / zsh）

```bash
git clone https://github.com/CounterFoor/SuperPersonalAgent.git
cd SuperPersonalAgent
npm install
npm run init
brew install ollama && ollama pull qwen3:8b && ollama serve
# 另一个终端
npm run doctor
npm start -- chat
```

> `npm run init` 创建 `~/.spa/config.json`、`~/.spa/data/`、`~/.spa/workspace/`，不会覆盖已有配置。`~/.spa` 可用 `SPA_HOME` 改到其它目录。

### 选择入口

```bash
npm start -- chat                 # 交互式对话（/help 查看会话内命令）
npm run ask -- "你好，介绍一下你自己"  # 单次提问
npm run serve                     # 本地 Web UI，默认 http://127.0.0.1:8765
npm run desktop                   # Electron 悬浮窗（需 Electron 二进制可用）
npm run build:app                 # 打包独立 macOS 应用 dist/SPA.app（可复制到 /Applications）
node src/cli.js remote invite     # 生成配对邀请（E2EE）
node src/cli.js remote serve      # 启动本机服务 + 远程网关（relay / direct / both）
node src/cli.js remote relay      # 启动只转发密文的中转服务
```

等价的 CLI 调用方式：`node src/cli.js chat`、`node src/cli.js ask "..."`、`node src/cli.js serve --port 8765`、`node src/cli.js desktop`。完整命令见 `node src/cli.js --help`。

### CLI 命令速查

| 命令 | 说明 |
| --- | --- |
| `spa init` | 初始化配置与数据目录 |
| `spa doctor [--json]` | 环境自检：Node / SQLite / 配置 / 模型连接 / MCP 数量 |
| `spa chat [--session <id>] [--provider <名>] [--yes]` | 交互式对话；会话内 `/help`、`/new`、`/sessions`、`/use`、`/model`、`/access [default|full]`、`/memory`、`/remember`、`/forget`、`/profile`、`/tools`、`/exit` |
| `spa ask "<问题>" [--json] [--session <id>] [--provider <名>] [--yes] [--no-extract]` | 单次提问；支持从 stdin 读取；`--yes` 自动批准工具 |
| `spa serve [--port N] [--host <地址>] [--open]` | 启动本地 API 与 Web 界面；`--port 0` 随机端口 |
| `spa desktop [--smoke]` | 打开 Electron 悬浮窗；`--smoke` 为自动化冒烟模式 |
| `spa memory list\|search\|add\|forget\|stats\|export` | 长期记忆管理；`--kind`、`--limit`、`--importance`、`--out` |
| `spa profile list\|set <key> "<value>"\|delete <key>` | 用户核心档案管理；`set` 支持 `--importance` |
| `spa sessions list\|show\|rename\|delete\|export\|access <id> <default\|full>` | 会话管理；`access` 切换该会话的对话权限（默认权限 Default Access / 完全权限 Full Access）；`export` 支持 `--out` |
| `spa tools` | 列出内置与已连接的 MCP 工具及其风险等级 |
| `spa ingest <路径...> [--max-files N]` | 把文本文件/目录分块索引为 `document` 记忆 |
| `spa remote invite [--relay wss://...] [--direct wss://...] [--room <id>] [--psk <key>] [--json]` | 生成 `spa://pair?d=...` 配对邀请（含房间、PSK、主机公钥与中转/直连地址） |
| `spa remote serve [--mode relay\|direct\|both] [--invite <邀请>] [--relay wss://...] [--room <id>] [--psk <key>]` | 启动回环本地 API + 远程网关；也读取 `SPA_REMOTE_INVITE` 与 `config.remote` |
| `spa remote relay [--host 127.0.0.1] [--port 9443] [--cert a.pem --key b.pem]` | 启动中转服务（非回环地址必须提供 TLS 证书；只转发密文，不解析） |

（安装并 link `spa` 命令后可直接用 `spa`；未 link 时用 `node src/cli.js <命令>` 或 `npm start -- <命令>`。）

## 配置模型提供方

配置文件在 `~/.spa/config.json`，修改后重启 CLI / 服务 / 桌面外壳生效。密钥推荐写成 `env:变量名`，由运行时从环境变量读取，**不落盘明文**（也支持 `${变量名}`）。可用 `SPA_PROVIDER` 环境变量临时切换当前提供方，`SPA_WORKSPACE` 覆盖工作目录。

下表均为**配置片段示例**，请只合并需要的 `providers` 条目并设置 `provider` 字段；不含任何真实密钥。

### 1. Ollama（默认，本地）

```json
{
  "provider": "ollama",
  "providers": {
    "ollama": {
      "type": "openai-compatible",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "qwen3:8b",
      "apiKey": ""
    }
  }
}
```

运行 `ollama pull qwen3:8b`、`ollama serve`；本地地址无需 API Key。

### 2. OpenAI

```json
{
  "provider": "openai",
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseUrl": "https://api.openai.com/v1",
      "model": "gpt-4.1-mini",
      "apiKey": "env:OPENAI_API_KEY"
    }
  }
}
```

先设置环境变量 `OPENAI_API_KEY`。

### 3. DeepSeek（OpenAI 兼容端点）

```json
{
  "provider": "deepseek",
  "providers": {
    "deepseek": {
      "type": "openai-compatible",
      "baseUrl": "https://api.deepseek.com/v1",
      "model": "deepseek-chat",
      "apiKey": "env:DEEPSEEK_API_KEY"
    }
  }
}
```

先设置环境变量 `DEEPSEEK_API_KEY`。模型名按你的账户可用列表调整；若端点实际不需要 `/v1` 后缀，请按服务商文档修改 `baseUrl`。

### 4. Anthropic

```json
{
  "provider": "anthropic",
  "providers": {
    "anthropic": {
      "type": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "model": "claude-sonnet-4-5",
      "apiKey": "env:ANTHROPIC_API_KEY"
    }
  }
}
```

先设置 `ANTHROPIC_API_KEY`。`type: "anthropic"` 使用 Messages API（`x-api-key` + `anthropic-version: 2023-06-01`），支持思考内容与工具调用。

### 5. Hugging Face / 其他 OpenAI 兼容端点

SPA 对 `type: "openai-compatible"` 统一调用 `{baseUrl}/chat/completions`（流式 SSE）。只要服务端提供 OpenAI 兼容接口即可接入，例如自建 TGI / vLLM / LM Studio，或 Hugging Face 上兼容该协议的推理端点：

```json
{
  "provider": "hf",
  "providers": {
    "hf": {
      "type": "openai-compatible",
      "baseUrl": "https://<你的端点地址>/v1",
      "model": "<端点实际提供的模型 ID>",
      "apiKey": "env:HF_TOKEN"
    }
  }
}
```

占位地址与模型名需按你的服务端实际文档替换；本项目未对特定第三方端点做联调保证。配置后运行 `npm run doctor` 检查 `/models` 可达性。

### 主要配置项

完整默认值见 `src/config.js`；常用字段：

- `server`: `host`（默认 `127.0.0.1`）、`port`（默认 `8765`）
- `context`: `maxChars: 48000`、`keepRecentMessages: 10`、`maxSteps: 24`、`maxTokens: 2048`、`temperature: 0.4`、`requestTimeoutMs: 180000`
- `context.maxParallelToolCalls`: 默认 `4`；只读且 `parallelSafe` 的工具并发执行，写 / exec 作为屏障
- `memory`: `autoExtract: true`、`governance: { mode: "proposal", conflictThreshold: 0.78, defaultConfidence: 0.6 }`、`layers: { enabled: true, blocks: { human: 1200, persona: 1200, active_task: 800 } }`（`general` 默认 `800`）、`topK: 6`、`maxInjectChars: 4500`、`dedupeThreshold: 0.92`、`linkThreshold: 0.55`、`halfLifeDays: 30`
- `embedding`: `provider: "hashed"`（离线）或 `"openai-compatible"`；`dims: 384`、`baseUrl`、`model`、`apiKey`
- `tools`: `approval: "ask"`（`ask` / `allow` / `deny`）、`allow: []`、`deny: []`、`timeoutMs: 30000`、`maxOutputChars: 12000`、`allowOutsideWorkspace: false`、`workspace: ""`；`hooks: { preToolUse: [], postToolUse: [], stop: [] }`、`denyRules: []`、`jobs: { maxJobs: 16, maxOutputBytes: 1048576, retentionMs: 3600000 }`
- `mcp.servers`: 见下节
- `ui`: `hotkey`、`alwaysOnTop`、`hideOnBlur`、`width: 620`、`height: 780`
- `agent`: `name: "SPA"`、`workspace: ""`（空时默认 `~/.spa/workspace`）
- `task`: `verification: true`、`reflection: true`、`stallThreshold: 3`、`maxRepairAttempts: 1`、`maxEvidence: 200`
- `watchdog`: `enabled: false`、`stallMs: 120000`、`intervalMs: 5000`（长时间无进展时中止运行并写 `watchdog_stop` 审计）
- `audit`: `maxEntries: 5000`、`retentionDays: 30`
- `remote`: `enabled: false`、`mode: "relay"`、`room`、`psk`、`relayUrl`、`hostKeyPath`、`devices: []`、`direct: { host: "127.0.0.1", port: 8443, cert: "", key: "", allowedHosts: [] }`、`limits: { maxClients: 8, maxMessageBytes: 262144, ratePerSec: 60 }`
- `skills`: `dir: ""`（空时默认 `~/.spa/skills`）
- `computer`: `enabled: false`、`helperPath: ""`、`timeoutMs: 30000`；启用后按需用 `swiftc` 编译 `native/macos/SPAComputer.swift` 并缓存到 `~/.spa/bin`（或 `SPA_DESKTOP_CACHE`）
- `browser`: `enabled: false`、`headless: true`、`executablePath: ""`、`userDataDir: ""`、`chromeArgs: []`、`timeoutMs: 30000`；Chrome 路径也可用 `SPA_CHROME_PATH` 指定
- `voice`: `enabled: true`、`language: "zh"`、`asr: { engine: "whisper.cpp", binary: "whisper-cli", model: "", ffmpeg: "ffmpeg", timeoutMs: 120000 }`、`tts: { engine: "piper", binary: "piper", model: "", voice: "", timeoutMs: 120000 }`

## 三种入口

### CLI

适合脚本、管道与快速问答：

```bash
node src/cli.js ask "总结今天要做的三件事" --json
echo "我的偏好是回复简洁" | node src/cli.js ask "记住这一点"
node src/cli.js memory search "偏好"
node src/cli.js ingest ./notes
node src/cli.js memory pending          # 查看待确认的记忆提案
node src/cli.js memory approve <id>     # 批准；可带 --replace <oldId> 替换冲突旧记忆
node src/cli.js memory reject <id> --reason "不准确"
node src/cli.js task list               # 查看任务状态（completed/unverified/failed/stalled）
node src/cli.js task resume <id>        # 从历史任务恢复
node src/cli.js skills list             # 查看可执行技能；create/show/update/remove/import/record 见 --help
```

`--yes` 会自动批准非只读工具；`ask` 在交互式终端中会显示审批提示 `[y/N]`。

### Web 界面

```bash
npm run serve
# 或：node src/cli.js serve --port 8766 --open
```

浏览器访问输出的地址（默认 `http://127.0.0.1:8765`）。页面包含对话、会话列表、长期记忆与用户档案管理、工具与设置面板，以及「智能功能」面板（Dreaming、Proactive、记忆关系、订阅与触发）；通过 SSE 流式展示文本、思考过程、工具调用卡片、审批按钮、记忆注入提示与用量；输入框右侧可切换当前会话的「默认权限 / 完全权限」，输入框旁有语音输入与朗读按钮（浏览器需授权麦克风）。主要 API：`GET /api/state`、`/api/stats`、`/api/usage`、`/api/usage/ledger`、`/api/budget`、`/api/jobs`、`/api/sessions`（`PATCH /api/sessions/:id {access}` 切换对话权限）、`POST /api/chat`（可并发，事件带 `runId`；可带 `access`）、`POST /api/cancel`、`POST /api/approvals/:id`、`/api/tasks`（创建 / 列表 / 详情）、`/api/memories`（支持 `asOf`、`cursor`、`nextCursor`、`linkedIds`；`GET/POST /api/memories/:id/links`、`POST /api/memories/:id/evolve`）、`/api/profile`（按 `block`）、`/api/tools`、`/api/audit`（`type`、`since`、`limit`、`offset`、`sessionId`）、`/api/features/config`（读取/保存四块智能功能配置）、`/api/dream` 与 `/api/dream/proposals`、`/api/proactive/run` 与 `/api/proactive/suggestions`、`/api/threads`、`/api/subscriptions`、`/api/triggers`、`/api/events`、`/api/triggers/dispatches`、`GET /api/voice/status`、`POST /api/voice/transcribe`、`POST /api/voice/speak`、`GET /healthz`。同一服务器在 `/m/` 提供移动端 PWA。

**智能功能（P2）使用要点**：四项功能默认除记忆关系外均关闭。在 Web「智能功能」面板中开启并保存配置（写入 `~/.spa/config.json`）后，可由调度器按间隔触发，也可点击「立即整理」「立即扫描」手动运行；Dreaming 提案与 Proactive 建议始终先进入待确认队列，逐条应用/拒绝后才修改记忆。启用 Dreaming/Proactive 需要已配置可用的模型 Provider；定时器只在 `spa serve` 进程存活期间生效，重启后重新按配置启动。

### Electron 桌面悬浮窗

```bash
npm install    # 下载 Electron 二进制（见下方平台状态）
npm run desktop
npm run build:app   # macOS：生成 dist/SPA.app，可独立安装运行
```

- 默认全局热键：**`CommandOrControl+Shift+Space`**（Windows/Linux 为 `Ctrl+Shift+Space`，macOS 为 `Cmd+Shift+Space`），可在 `config.json` 的 `ui.hotkey` 修改（Electron Accelerator 语法）。
- 系统托盘：单击切换显示/隐藏；菜单含「显示 / 隐藏 SPA」「新会话 / 呼出」「退出 SPA」。关闭窗口只隐藏，需通过托盘退出。
- 失焦自动隐藏（`ui.hideOnBlur`）；标题栏图钉按钮可切换置顶并取消失焦隐藏。
- **独立 macOS App**：`npm run build:app` 在 `dist/SPA.app` 生成自包含应用包（Electron 运行时 + `Contents/Resources/app` 内的 `desktop/`、`src/`、生产依赖与图标），ad-hoc 签名。用 `ditto dist/SPA.app /Applications/SPA.app` 安装后，直接双击或 `open /Applications/SPA.app` 即可独立运行，不依赖终端/开发服务器进程；数据目录仍由 `SPA_HOME` 控制（默认 `~/.spa`），与 CLI/Web 共享。详见 [desktop/README.md](desktop/README.md)。
- 首次启动时桌面外壳会在随机本机端口启动内置服务，不占用 `serve` 的 8765 端口；数据目录与 Web/CLI 共享（受 `SPA_HOME` 控制）。
- 更多见 [desktop/README.md](desktop/README.md)。

## 远程访问与移动端

远程访问把本机 API 通过端到端加密的 WebSocket 暴露给手机或另一台设备，支持两种传输：

- **中转（relay）**：主机主动连到中转，移动端也连到中转；中转只按房间转发密文，不持有 PSK、设备私钥或明文，也无法解析 RPC。
- **直连（direct）**：主机自己暴露 HTTPS + `wss`，必须配置有效的 TLS 证书与私钥（`remote.direct.cert` / `remote.direct.key`，不会自动生成自签证书）；可配置 `remote.direct.allowedHosts` 白名单，未配置时严格校验 `Origin` 的 host 等于 `Host`。

快速入口（均为真实 CLI 命令，完整参数见 `spa remote --help`）：

```bash
node src/cli.js remote invite --relay wss://relay.example.com:9443 --json
# 主机（把邀请码通过安全渠道交给手机）
node src/cli.js remote serve --mode relay --relay wss://relay.example.com:9443 --invite "<邀请>"
# 或：直连，需先在 config.remote.direct 配好 cert/key 与 allowedHosts
node src/cli.js remote serve --mode direct --invite "<直连邀请>"
# 中转（非回环地址必须 --cert / --key；本机回环测试可省略）
node src/cli.js remote relay --host 0.0.0.0 --port 9443 --cert relay.pem --key relay-key.pem
```

客户端打开主机的 `/m/`（WebUI 内置移动 PWA，桌面与手机浏览器均可）或 `mobile/` 构建的 App，粘贴邀请（`spa://pair?d=...`、`#pair=...` 或 JSON）完成首次配对；之后重连使用本机生成的 P-256 设备密钥，主机把授权设备记入 `~/.spa/data/remote-devices.json`（可用 `remote.devices` 追加），不再需要 PSK。传输层：WebSocket 升级后先做明文握手 `hello / challenge / auth / ready`（P-256 ECDH + ECDSA 签名 + 基于 PSK 的 proof），随后所有消息为 AES-256-GCM 加密帧 `{ t: "enc", d: "c2h"|"h2c", seq, ct }`，每个方向独立序号、拒绝重放与篡改；网关 RPC 有请求/并发/参数大小限制，错误经脱敏截断，审计记录 `remote_connect`、`remote_auth_failure`、`remote_disconnect`。

移动端构建入口（依赖只安装在 `mobile/` 内，不影响仓库根）：

```bash
node --test tests/p1_mobile_app.test.js          # 协议与客户端逻辑（无需安装 mobile 依赖）
npm --prefix mobile install --ignore-scripts
npm --prefix mobile run build:h5                 # 产物：mobile/dist/build/h5/
npm --prefix mobile run dev:h5                   # H5 开发预览
```

> **验证状态（如实声明）**：H5 构建在 Windows 上已实测成功（产物位于 `mobile/dist/build/h5/`，已被 `.gitignore` 忽略）；**未做真实浏览器内的 UI 端到端交互验证**；**iOS / HarmonyOS Next / Android 原生安装包均未构建、未真机验证**（本机无 Xcode / HBuilderX / DevEco / 鸿蒙离线 SDK，仅提供配置与步骤，见 [mobile/README.md](mobile/README.md)）；远程链路的端到端测试使用本地测试服务器与自签证书，**真实手机网络、公网中转、真实模型经远程链路的联调未验证**。网关已提供 `jobs.list` / `jobs.output` / `jobs.kill` RPC（`jobs.output` / `jobs.kill` 需要主机提供 `JobManager`，否则返回 `-32603` 错误；`jobs.list` 不依赖 `JobManager`）。

## MCP 接入示例

SPA 通过零依赖 stdio MCP 客户端（JSON-RPC 2.0、换行分隔 JSON、协议版本 `2024-11-05`）连接 MCP 服务器。工具以 `mcp__<server>__<tool>` 命名加入工具注册表，风险等级统一为 `network`，因此默认 `approval: "ask"` 下每次调用都需要你批准。

在 `~/.spa/config.json` 的 `mcp.servers` 中添加（示例一：仓库内的本地测试用 stdio 服务，便于零外部依赖验证）：

```json
{
  "mcp": {
    "servers": {
      "demo": {
        "command": "node",
        "args": ["C:/Users/<you>/SuperPersonalAgent/tests/fixtures/fake-mcp-server.mjs"],
        "env": {},
        "cwd": null,
        "timeoutMs": 30000
      }
    }
  }
}
```

示例二：任意你信任的 npm MCP 服务器（需自行安装并信任其代码）：

```json
{
  "mcp": {
    "servers": {
      "myserver": {
        "command": "npx",
        "args": ["-y", "<你信任的 MCP 服务器包>"],
        "env": { "SOME_TOKEN": "env:SOME_TOKEN" },
        "cwd": null,
        "timeoutMs": 30000
      }
    }
  }
}
```

配置后运行 `node src/cli.js tools` 查看已挂载工具。单个 MCP 服务器连接失败不会阻止 SPA 启动，错误会写入 `GET /api/state` 的 `mcp.errors`，并在 CLI 启动时打印警告。Windows 下 `.cmd` / `.bat` 启动器会自动经 `cmd.exe` 处理，退出时会清理子进程树。

## 测试与验证

```bash
npm test                        # node --test --test-concurrency=4；共 38 个测试文件 429 项（macOS 实测 427 通过、2 项平台专用用例跳过、0 失败）
npm run verify                  # 完整测试 + 静态自检（必需文件、脚本引用、CLI 入口、语法、API 路由、相对链接、截图、泄漏扫描）
npm run test:ui                 # 真实 Electron 端到端冒烟（脚本化 mock 模型；Windows 本机已实测通过，Linux 无显示环境会明确跳过并退出码 2）
npm run demo                    # 离线 mock 模型单次演示（time_now 工具调用）
npm run demo:serve              # 离线 mock 模型常驻演示服务（Ctrl+C 退出）
node --check src/web/app.js && node --check desktop/main.cjs && node --check desktop/preload.cjs
```

测试覆盖配置、SQLite 记忆库与中文检索、混合嵌入与记忆抽取、OpenAI/Anthropic 流式与工具调用（本地 mock HTTP 服务）、工具审批与路径边界（含 `privacy` 剪贴板审批、Windows ADS 拒绝、进程树终止、ingest 取消）、MCP stdio 协议与恶意输出上限、Agent Loop 与提示词信任边界、Web API/SSE 的 CSRF/Content-Type/错误泛化回归、CLI 黑盒与端到端记忆抽取，以及任务核验/自动修复/停滞检测、记忆提案审批与冲突处理、技能库与 `skill_load` 注入、对话权限（`tests/access.test.js`：Default/Full Access 持久化、硬策略优先、Worker 继承、REST/SSE/CLI 切换与审计）。P1 新增测试位于 `tests/p1_tools.test.js`（Hooks / denyRules / 并行 / 后台作业 / profile_patch）、`tests/p1_memory.test.js`（分块、统计、`asOf`、游标、替换、审计过滤、profilePatch）、`tests/p1_agent.test.js`（委派、Watchdog、并行屏障）、`tests/p1_server.test.js`（REST / SSE 新接口与并发 run）、`tests/p1_remote.test.js`（E2EE 协议、网关、直连、中转、配对与脱敏）、`tests/p1_mobile.test.js`（PWA 静态与协议互操作）、`tests/p1_mobile_app.test.js`（uni-app 协议/客户端逻辑）、`tests/message-queue.test.js`（Web/移动端生成中排队与自动发送队列，含两端 UI 接线断言）。P2 新增测试位于 `tests/memory_relations.test.js`（类型化关系、解除链接、演化与审计）、`tests/dreaming.test.js`（Dreaming 提案生成/应用/拒绝与关闭状态）、`tests/proactive.test.js`（主动建议阈值/候选/审计/不自动批准）、`tests/triggers.test.js`（线程/订阅/触发器 CRUD 与 Fast/Slow 分发）、`tests/p2_server.test.js`（四块功能配置与 API、调度器、慢路径运行）、`tests/p2_web.test.js`（智能功能面板静态接线与纯函数）、`tests/app_bundle.test.js`（独立 App 打包：生产依赖筛选、运行时载荷复制、启动脚本清除 `ELECTRON_RUN_AS_NODE` 与 `build:app` 接线）。多端操控与语音新增测试：`tests/desktop.test.js`（9 项：桌面工具注册/风险/参数校验/驱动协议、应用策略与工作区截图边界）、`tests/browser.test.js`（9 项：CDP 会话与 12 个工具、新增交互/路径边界、真实 Chrome 冒烟）、`tests/voice.test.js`（13 项：配置归一化、whisper/ffmpeg/piper/say 命令、真实 macOS say 合成、错误与清理）、`tests/voice_ui.test.js`（4 项：Web 语音控件接线、流式分块朗读与朗读文本清理）、`tests/multimodal.test.js`（4 项：语音 REST、默认关闭与显式启用注册 13 桌面 + 12 浏览器工具）；本地 Worker 与预算账本由 `tests/local_worker.test.js`（4 项：本地适配器工具循环、权限/预算/超时）与 `tests/budget_usage.test.js`（5 项：单次/每日 token 上限、费用换算、SQLite 账本、`/api/usage` 汇总与 `/api/usage/ledger`、`/api/budget` REST）覆盖，本机实测 `LocalOpenAIAdapter` 调用 Muse（`glimmer_1_5`）完成只读工具任务。所有测试使用临时目录与本地 mock 服务/回环连接，**无真实外网、无 API Key**。真实 Electron 界面验证见 [docs/UI_SMOKE.md](docs/UI_SMOKE.md) 与 [docs/DEMO.md](docs/DEMO.md)。CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）在 Ubuntu / Windows / macOS（Intel x64 与 Apple Silicon arm64）的 Node 24.x 上运行核心测试套件，并校验 macOS runner 架构与标签一致。

## 平台状态（诚实声明）

- **Windows 11 + Node 24.15 / Node 26.13**：核心库、HTTP/SSE 服务、CLI、原 139 项自动化测试（137 通过、2 项 POSIX 专用权限断言跳过）、CLI demo、真实 Electron 端到端冒烟均已在本机运行通过；`spa init`、`spa doctor`、`spa tools`、桌面启动路径已实测。首次发布前做了独立安全审计与修复复核，见 [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)。P1/P2、远程/移动端与多 Agent 适配器的自动化测试已加入：当前共 38 个测试文件 429 项（macOS 实测 427 通过、2 项平台专用用例跳过、0 失败；Windows 未在本次变更后重跑）；H5 构建成功，原生三端与真实公网远程未验证（见上）。P2 的 Web「智能功能」面板由静态测试与纯函数测试覆盖，未做真实浏览器点击端到端验证。
- **Electron 桌面外壳**：`desktop/main.cjs`、`desktop/preload.cjs` 已通过真实 Electron 运行验证——`npm run test:ui` 驱动真实界面完成「提问 → `fs_write` 待审批 → 界面点击批准 → 工具执行 → 最终回复」并检查无 console/page 错误，截图见上。全局热键、托盘与失焦隐藏逻辑在 Electron 中初始化；不同桌面环境的快捷键冲突与被系统拦截属常见差异，失败时会给出提示并保留托盘/Web 入口。macOS arm64 上已实测 `npm run build:app` 打包、`SPA_SMOKE` 冒烟及 `open dist/SPA.app` / 安装到 `/Applications/SPA.app` 后独立启动并监听本地端口；独立 App 载荷包含 `native/macos/SPAComputer.swift`，Info.plist 声明麦克风用途，渲染进程仅对本机来源授权 `media`。
- **macOS**：托盘、Dock 隐藏、剪贴板（`pbpaste`/`pbcopy`）、`/bin/sh -lc`、POSIX 文件权限与进程组终止等代码路径已实现并配有测试/断言；本次已在 macOS arm64 上验证自动化测试、独立 App 打包与启动，全局热键/托盘点击/失焦隐藏的按键级交互仍**未做自动化验证**；首次注册全局快捷键可能需要辅助功能/输入监控权限，失败时会降级为托盘操作。
- **Linux**：按 POSIX 路径兼容实现；CI 配置覆盖，未做真机 GUI 验证，`test:ui` 在无显示环境会明确跳过。
- **外部模型服务**：OpenAI、DeepSeek、Anthropic、Hugging Face 等远程 API **未使用真实密钥联调**；协议正确性由本地 mock 服务器测试保证，具体模型名、端点路径与配额请以服务商文档为准。
- **桌面 / 浏览器操控与语音**：macOS arm64 上已实测 `SPAComputer.swift` 用 `swiftc` 编译、`check-permissions`、`list-apps`（桌面驱动端到端），以及真实 Chrome 的 CDP 启动/快照/导航；测试机未授予辅助功能与屏幕录制权限，真实鼠标键盘/AX 操作与截图需用户在系统设置授权后使用。语音的 whisper.cpp/ffmpeg/piper 调用由注入 runner 的 hermetic 测试覆盖，本机未安装这些二进制与模型，未做真实麦克风/扬声器端到端验证；`tests/browser.test.js` 的真实 Chrome 用例在未安装 Chrome 的环境会自动跳过。
- 除真实 Electron UI 截图外，不包含性能基准数据，也不声称任何未实测的延迟/吞吐指标。

## 已知限制

- `shell_exec` 在审批通过后以当前用户权限直接执行系统命令（Windows PowerShell / Unix `/bin/sh -lc`），**没有容器或沙箱隔离**；请谨慎设置 `tools.approval` 与 `tools.allow`。超时/取消时会终止整个进程树，但命令若在超时前就 fire-and-forget 脱离并留下孤儿进程，SPA 无法追踪（需要 Windows Job Object 等系统级约束）。
- 提示词注入防护是**分层缓解而非绝对保证**：不可信记忆/摘要已定界转义且系统规则声明其不可信，但较弱的模型仍可能被说服；`autoExtract` 默认把抽取的记忆放入「待确认」队列（`memory.governance.mode: "proposal"`），设为 `"auto"` 会跳过逐条确认直接写入，设为 `"off"` 或 `memory.autoExtract: false` 可关闭抽取。档案（`profile`）更新、原始对话与摘要仍会自动保存。请保留 `approval: "ask"`、谨慎扩大 `tools.allow`，并定期检查记忆/档案内容。
- `http_fetch` 可向 `http(s)` 地址发起请求；模型输出引导的 URL 仍应经过人工判断。`clipboard_read` 在批准后会读取系统剪贴板（可能含密码/令牌），请只在确有需要时批准。
- MCP 服务器是受信任的本机代码，拥有当前用户权限；只配置来源可靠的服务器。MCP stdout 读取缓冲上限为 4MB，错误摘要会截断并脱敏；未做完整环境变量白名单（服务器默认继承当前进程环境）。
- 记忆与审计数据以明文 SQLite 存放于本机（POSIX 下目录 `0700`、数据库文件 `0600`），未提供静态加密、多用户认证或审计日志轮转。
- P1/P2 已补上后台作业、Router/Worker 委派、确定性 Hooks / `denyRules`、只读工具并行、多块 Core 记忆与 Spill、Watchdog、审计统计、离线 Dreaming、受控主动建议、Thread/Trigger 订阅与类型化记忆关系；**仍没有** S15 四信号检索、MCP resources/prompts 或新规范握手、S21 系统通知/全局暂停热键；P2 的定时调度仅存在于 `spa serve` 进程内，重启不保留进行中的任务，Proactive 只提出待确认建议、不自动执行工具，SSE `proactive_suggestion` 推送未实现（见 [docs/ROADMAP.md](docs/ROADMAP.md)）。
- 远程/移动端：预共享密钥邀请码（PSK）与主机公钥须通过安全渠道分发；首次配对后设备私钥保存在客户端本机；直连模式必须自行提供 TLS 证书，中转模式只保证不解析密文，但房间可用性/流量元数据对中转可见；`remote.limits` 默认每主机 `maxClients=8`、`maxMessageBytes=262144`、`ratePerSec=60`；移动端 PWA/uni-app 尚未做真实浏览器交互与真机网络端到端验证。
- 长会话恢复初始只读取最近 200 条消息（`getMessages` 默认 `limit=200`，更早内容仍保存在 SQLite，滚动摘要继续生效）；记忆去重与检索目前使用全表线性计算，超大记忆库下性能未优化。
- CLI 审批会完整显示最多 8000 字符的参数，超出时明确提示未显示字符数并要求用户知情后确认；不会在用户未确认的情况下自动批准。
- `spa ingest` 是针对显式用户命令的快捷索引操作：仅对该次运行时放开 `allowOutsideWorkspace`、把可用工具限制为 `ingest_path` 并自动批准它；其余工具不可用且仍受全局配置约束。

## 路线图摘要

v0.1.0 已完成 Agentic Loop、混合记忆 + 自动抽取 + 档案、15 个内置工具与 MCP、三种入口、审批与审计，并在首次发布前完成独立安全审计与加固（14 条发现：4 Medium / 8 Low / 2 Info；除 W13-13 记录为已知限制外均已修复或有针对性地加固，详见 [安全复核](docs/SECURITY_REVIEW.md)）。在此之后的增量已实现：**任务核验与自动修复闭环（S17 的一部分：写操作/命令退出码核验、带错误反馈重试、`TASK_UNVERIFIED`）**、**工具重复调用停滞检测（S8 的一部分：`STALLED` + 写回任务状态）**、**记忆治理（S14 的一部分：提案 / 批准 / 拒绝 / 冲突替换，默认 `proposal`）**、**可执行技能库（S16 的 MVP：`SKILL.md`、`skill_list` / `skill_load`、使用统计、CLI 管理，暂不含自动编译与版本演进）**。

**P1 增量已交付（本次）**：S9 多块 Core 记忆与统计注入、`profile_patch`；S14 时序有效性（`validFrom` / `validTo` / `supersededReason`、`asOf`、抽取 `add/update/invalidate/supersede`）；S18 确定性 Hooks 与 `denyRules`；S19 并行只读工具调用（`maxParallelToolCalls`、`parallelSafe`）；S3 Inline & Spill 与链式召回（`nextCursor` / `linkedIds`，REST 分页）；S5 后台作业 `job_*` 与多 run 并发；S1 Router/Worker 委派（`delegated_run`）；S22 审计事件规范、过滤与 `/api/stats`；S8 外部进展 Watchdog（默认关闭）；S17 只读工具失败反思（`reflection_step`，默认由 `task.reflection` 控制）。**远程与移动端已交付**：E2EE 协议、配对/设备授权、直连与中转、`spa remote invite/serve/relay`、网关 RPC、WebUI `/m/` PWA 与 uni-app `mobile/`（H5 构建成功；iOS / HarmonyOS / Android 原生未构建验证；未做真实浏览器交互与真机网络测试）。其余方向仍按研究文档 [S1–S22](docs/research/super-agent-ideas.md) 推进，**以下为未实现项**：

**多 Agent 适配器已交付（LoopForge 借鉴 Phase 1）**：`delegated_run` 支持 `agent` 与 `session_id` 参数；`src/agents/` 适配器注册表、DSH 外部 CLI 适配器（headless `--json` NDJSON 流，默认 `read-only` + `never`，可配 `agents.dsh`）与本地小模型 Worker 适配器（`LocalOpenAIAdapter`，OpenAI 兼容端点，默认关闭，可配 `agents.local`）；顶层 `budget` 预算护栏、`pricing` 价格换算与 SQLite `usage_ledger` 账本（`/api/usage`、`/api/usage/ledger`）；`GET /api/agents` 与 `spa agents`。外部 CLI 首版只接 DSH，本地 Worker 面向小参数 OpenAI 兼容模型（无流式增量、无审批透传），其它 CLI 与 LoopForge 借鉴的其余阶段（少打断审批、跨端续跑、自愈、复盘进化等）仍未实现。

**P2 增量已交付（本次）**：S10 离线 Dreaming（手动/定时，默认关闭，提案确认后应用）；S4 受控主动建议（默认关闭，只生成待确认提案）；S2 Thread/Trigger 订阅直通（默认关闭，Fast/Slow Path）；S13 类型化记忆关系与 `evolveMemory` 演化留痕；四块功能均可在 Web「智能功能」面板配置与操作。**P2 仍未实现**：S15 四信号检索、S20 MCP 新规范与 resources/prompts、S21 系统通知与全局暂停热键；Proactive 不自动执行工具，SSE `proactive_suggestion` 推送、跨重启调度未实现。

详见 [docs/ROADMAP.md](docs/ROADMAP.md)。

## 致谢与理念来源

SPA 的设计参考了以下公开研究与工程实践（链接取自 [docs/research/super-agent-ideas.md §5](docs/research/super-agent-ideas.md)）：

- **DeepSeek Super-agent**：[《Super-agent 设计探索：迈向更自主的 Agent 系统》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg) 与 [研究原型](https://github.com/deepseek-ai/dsh-superagent-prototype)（官方明确为架构探讨与研究原型，非已发布产品）——四特征（连续、高效、主动、持久）与五模块（Router/Worker、事件驱动、面向人的交互、存算分离、外部 Watchdog）。
- **MemGPT / Letta**：[MemGPT 论文](https://arxiv.org/abs/2310.08560)、[Core Memory](https://docs.letta.com/v1-sdk/memory/memory-blocks)、[Sleep-time Compute](https://arxiv.org/abs/2504.13171)——分层记忆与离线整理。
- **CoALA**：[论文](https://arxiv.org/abs/2309.02427)——情景/语义/程序记忆与结构化动作空间。
- **Generative Agents**：[论文](https://arxiv.org/abs/2304.03442)——时间衰减、重要度与相关性检索及反思。
- **A-MEM**：[论文](https://arxiv.org/abs/2502.12110)——笔记式记忆与动态链接。
- **Mem0 / Zep-Graphiti**：[Mem0](https://arxiv.org/abs/2504.19413)、[Zep](https://arxiv.org/abs/2501.13956)——事实抽取、去重与时序知识图谱。
- **Voyager**：[论文](https://arxiv.org/abs/2305.16291)——可执行技能库与免微调终身学习。
- **ReAct / Reflexion / Self-Refine**：[ReAct](https://arxiv.org/abs/2210.03629)、[Reflexion](https://arxiv.org/abs/2303.11366)——推理与行动交错、失败反思。
- **Anthropic 上下文工程与 MCP**：[Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents)、[MCP 公告](https://www.anthropic.com/news/model-context-protocol)、[MCP 规范](https://modelcontextprotocol.io/specification/)。
- **Open Interpreter / ProAct / SkillWeaver**：[Open Interpreter](https://github.com/OpenInterpreter/open-interpreter)、[ProAct](https://arxiv.org/abs/2605.25971)、[SkillWeaver](https://arxiv.org/abs/2504.07079)——系统级助手护栏、空闲算力与技能自编译。

## 许可证

MIT License，见仓库根目录的 [LICENSE](LICENSE)。
