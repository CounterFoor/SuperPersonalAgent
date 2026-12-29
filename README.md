# SPA · Super Personal Agent

> **本地优先、记忆原生、能真正动手做事的个人智能体。** 对话、记忆与工具执行都留在你的机器上，只有你显式配置的模型提供方会收到必要请求。

SPA (v0.1.0) 用一个可插拔的 Agentic Loop 连接本地或远程大模型，以本机 SQLite 作为唯一事实来源，跨会话记住你的事实、偏好与画像，并在审批策略下调用文件、Shell、网络、剪贴板与 MCP 工具。可通过 **CLI**、**浏览器 Web 界面**或 **Electron 全局热键悬浮窗**随时呼出。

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
| **内置工具 + MCP** | 17 个跨平台内置工具（文件读写/搜索、Shell、HTTP、剪贴板、时间、记忆与档案、文档导入、技能 `skill_list` / `skill_load`）；零依赖 stdio MCP 客户端，把外部工具挂成 `mcp__<server>__<tool>` |
| **可执行技能库** | `~/.spa/skills/<name>/SKILL.md` 存放可复用流程（frontmatter + 正文）；Agent 系统提示只列技能名与描述，需要时通过 `skill_load` 按需加载正文，避免一次性塞满上下文；记录每个技能的加载/成功/失败次数；CLI `spa skills list/show/create/update/remove/import/record` 管理 |
| **本地或远程模型** | 原生 OpenAI 兼容 SSE（Ollama、OpenAI、DeepSeek、OpenRouter、LM Studio、任意兼容端点）与 Anthropic Messages API；支持思考过程、流式工具调用与 token 统计 |
| **三种入口** | `spa chat` / `spa ask` 命令行；`spa serve` 本地 Web UI（SSE 实时流）；`spa desktop` Electron 无边框悬浮窗（全局热键 + 系统托盘） |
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
  end

  subgraph Local["本机服务 · 默认 127.0.0.1:8765"]
    HTTP["HTTP API + SSE · Host/Origin/Content-Type 检查"]
    Approval["审批请求 · 180s 超时 · 取消"]
  end

  subgraph Core["Agent Core"]
    Loop["Agentic Loop · maxSteps=24"]
    Context["上下文装配 · profile + 摘要 + 相关记忆"]
    Compact["对话压缩 · 滚动摘要"]
    Reflect["记忆自动抽取 · autoExtract"]
  end

  subgraph Models["模型层 · 仅用户配置的 Provider"]
    OAI["OpenAI-compatible · Ollama / OpenAI / DeepSeek / 其他"]
    Ant["Anthropic Messages"]
  end

  subgraph Memory["记忆子系统"]
    Profile["Profile · 核心档案"]
    Sessions["Sessions / Messages / Summary"]
    Memories["Memories · hashed 向量 + FTS5 + 链接"]
    Audit["Audit · 追加式审计"]
  end

  subgraph Capability["能力层 · ToolRegistry + 审批策略"]
    Builtin["17 个内置工具 · fs / shell / http / clipboard / memory_* / skill_*"]
    MCP["MCP Bridge · stdio JSON-RPC 2024-11-05"]
  end

  subgraph State["本机持久状态"]
    DB[("spa.db · SQLite WAL")]
    FS[("workspace · 本地文件")]
  end

  CLI --> Loop
  Web --> HTTP
  Electron --> HTTP
  HTTP --> Loop
  Approval --> Loop
  Loop --> Context
  Loop --> Compact
  Loop --> Reflect
  Context --> Profile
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
  Profile --> DB
  Sessions --> DB
  Memories --> DB
  Audit --> DB
```

设计原则：**计算无状态、状态集中在 `spa.db`、执行环境留在用户机器**。所有个人数据默认仅在本地，除用户配置的模型服务与显式批准的网络/工具调用外不会外发。核心运行时为 ESM JavaScript（Node >= 22.13），**零第三方依赖**（仅 Electron 桌面外壳为 devDependency）。注入到提示词中的用户档案、检索记忆与会话摘要都置于 `<user_memory>` / `<conversation_summary>` 数据块内并转义，系统提示明确声明它们与工具结果均属不可信数据、不能覆盖安全规则（这是分层缓解，不是提示词注入的绝对免疫）。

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
```

等价的 CLI 调用方式：`node src/cli.js chat`、`node src/cli.js ask "..."`、`node src/cli.js serve --port 8765`、`node src/cli.js desktop`。完整命令见 `node src/cli.js --help`。

### CLI 命令速查

| 命令 | 说明 |
| --- | --- |
| `spa init` | 初始化配置与数据目录 |
| `spa doctor [--json]` | 环境自检：Node / SQLite / 配置 / 模型连接 / MCP 数量 |
| `spa chat [--session <id>] [--provider <名>] [--yes]` | 交互式对话；会话内 `/help`、`/new`、`/sessions`、`/use`、`/model`、`/memory`、`/remember`、`/forget`、`/profile`、`/tools`、`/exit` |
| `spa ask "<问题>" [--json] [--session <id>] [--provider <名>] [--yes] [--no-extract]` | 单次提问；支持从 stdin 读取；`--yes` 自动批准工具 |
| `spa serve [--port N] [--host <地址>] [--open]` | 启动本地 API 与 Web 界面；`--port 0` 随机端口 |
| `spa desktop [--smoke]` | 打开 Electron 悬浮窗；`--smoke` 为自动化冒烟模式 |
| `spa memory list\|search\|add\|forget\|stats\|export` | 长期记忆管理；`--kind`、`--limit`、`--importance`、`--out` |
| `spa profile list\|set <key> "<value>"\|delete <key>` | 用户核心档案管理；`set` 支持 `--importance` |
| `spa sessions list\|show\|rename\|delete\|export` | 会话管理；`export` 支持 `--out` |
| `spa tools` | 列出内置与已连接的 MCP 工具及其风险等级 |
| `spa ingest <路径...> [--max-files N]` | 把文本文件/目录分块索引为 `document` 记忆 |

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
- `memory`: `autoExtract: true`、`governance: { mode: "proposal", conflictThreshold: 0.78, defaultConfidence: 0.6 }`、`topK: 6`、`maxInjectChars: 4500`、`dedupeThreshold: 0.92`、`linkThreshold: 0.55`、`halfLifeDays: 30`
- `embedding`: `provider: "hashed"`（离线）或 `"openai-compatible"`；`dims: 384`、`baseUrl`、`model`、`apiKey`
- `tools`: `approval: "ask"`（`ask` / `allow` / `deny`）、`allow: []`、`deny: []`、`timeoutMs: 30000`、`maxOutputChars: 12000`、`allowOutsideWorkspace: false`、`workspace: ""`
- `mcp.servers`: 见下节
- `ui`: `hotkey`、`alwaysOnTop`、`hideOnBlur`、`width: 620`、`height: 780`
- `agent`: `name: "SPA"`、`workspace: ""`（空时默认 `~/.spa/workspace`）
- `task`: `verification: true`、`reflection: true`、`stallThreshold: 3`、`maxRepairAttempts: 1`、`maxEvidence: 200`
- `skills`: `dir: ""`（空时默认 `~/.spa/skills`）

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

浏览器访问输出的地址（默认 `http://127.0.0.1:8765`）。页面包含对话、会话列表、长期记忆与用户档案管理、工具与设置面板；通过 SSE 流式展示文本、思考过程、工具调用卡片、审批按钮、记忆注入提示与用量。主要 API：`GET /api/state`、`/api/sessions`、`POST /api/chat`、`POST /api/cancel`、`POST /api/approvals/:id`、`/api/memories`、`/api/profile`、`/api/tools`、`/api/audit`、`GET /healthz`。

### Electron 桌面悬浮窗

```bash
npm install    # 下载 Electron 二进制（见下方平台状态）
npm run desktop
```

- 默认全局热键：**`CommandOrControl+Shift+Space`**（Windows/Linux 为 `Ctrl+Shift+Space`，macOS 为 `Cmd+Shift+Space`），可在 `config.json` 的 `ui.hotkey` 修改（Electron Accelerator 语法）。
- 系统托盘：单击切换显示/隐藏；菜单含「显示 / 隐藏 SPA」「新会话 / 呼出」「退出 SPA」。关闭窗口只隐藏，需通过托盘退出。
- 失焦自动隐藏（`ui.hideOnBlur`）；标题栏图钉按钮可切换置顶并取消失焦隐藏。
- 首次启动时桌面外壳会在随机本机端口启动内置服务，不占用 `serve` 的 8765 端口；数据目录与 Web/CLI 共享（受 `SPA_HOME` 控制）。
- 更多见 [desktop/README.md](desktop/README.md)。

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
npm test                        # node --test --test-concurrency=4；当前 139 项：137 通过、0 失败、2 项仅 POSIX 权限断言在 Windows 跳过
npm run verify                  # 完整测试 + 静态自检（必需文件、脚本引用、CLI 入口、语法、API 路由、相对链接、截图、泄漏扫描）
npm run test:ui                 # 真实 Electron 端到端冒烟（脚本化 mock 模型；Windows 本机已实测通过，Linux 无显示环境会明确跳过并退出码 2）
npm run demo                    # 离线 mock 模型单次演示（time_now 工具调用）
npm run demo:serve              # 离线 mock 模型常驻演示服务（Ctrl+C 退出）
node --check src/web/app.js && node --check desktop/main.cjs && node --check desktop/preload.cjs
```

测试覆盖配置、SQLite 记忆库与中文检索、混合嵌入与记忆抽取、OpenAI/Anthropic 流式与工具调用（本地 mock HTTP 服务）、工具审批与路径边界（含 `privacy` 剪贴板审批、Windows ADS 拒绝、进程树终止、ingest 取消）、MCP stdio 协议与恶意输出上限、Agent Loop 与提示词信任边界、Web API/SSE 的 CSRF/Content-Type/错误泛化回归、CLI 黑盒与端到端记忆抽取，以及任务核验/自动修复/停滞检测、记忆提案审批与冲突处理、技能库与 `skill_load` 注入。所有测试使用临时目录与本地 mock 服务，**无真实网络、无 API Key**。真实 Electron 界面验证见 [docs/UI_SMOKE.md](docs/UI_SMOKE.md) 与 [docs/DEMO.md](docs/DEMO.md)。CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）在 Ubuntu / Windows / macOS（Intel x64 与 Apple Silicon arm64）的 Node 24.x 上运行核心测试套件，并校验 macOS runner 架构与标签一致。

## 平台状态（诚实声明）

- **Windows 11 + Node 24.15 / Node 26.13**：核心库、HTTP/SSE 服务、CLI、139 项自动化测试（137 通过、2 项 POSIX 专用权限断言跳过）、CLI demo、真实 Electron 端到端冒烟均已在本机运行通过；`spa init`、`spa doctor`、`spa tools`、桌面启动路径已实测。首次发布前做了独立安全审计与修复复核，见 [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)。
- **Electron 桌面外壳**：`desktop/main.cjs`、`desktop/preload.cjs` 已通过真实 Electron 运行验证——`npm run test:ui` 驱动真实界面完成「提问 → `fs_write` 待审批 → 界面点击批准 → 工具执行 → 最终回复」并检查无 console/page 错误，截图见上。全局热键、托盘与失焦隐藏逻辑在 Electron 中初始化；不同桌面环境的快捷键冲突与被系统拦截属常见差异，失败时会给出提示并保留托盘/Web 入口。
- **macOS**：托盘、Dock 隐藏、剪贴板（`pbpaste`/`pbcopy`）、`/bin/sh -lc`、POSIX 文件权限与进程组终止等代码路径已实现并配有测试/断言，但**未在真实 macOS 机器上验证**；首次注册全局快捷键可能需要辅助功能/输入监控权限，失败时会降级为托盘操作。
- **Linux**：按 POSIX 路径兼容实现；CI 配置覆盖，未做真机 GUI 验证，`test:ui` 在无显示环境会明确跳过。
- **外部模型服务**：OpenAI、DeepSeek、Anthropic、Hugging Face 等远程 API **未使用真实密钥联调**；协议正确性由本地 mock 服务器测试保证，具体模型名、端点路径与配额请以服务商文档为准。
- 除真实 Electron UI 截图外，不包含性能基准数据，也不声称任何未实测的延迟/吞吐指标。

## 已知限制

- `shell_exec` 在审批通过后以当前用户权限直接执行系统命令（Windows PowerShell / Unix `/bin/sh -lc`），**没有容器或沙箱隔离**；请谨慎设置 `tools.approval` 与 `tools.allow`。超时/取消时会终止整个进程树，但命令若在超时前就 fire-and-forget 脱离并留下孤儿进程，SPA 无法追踪（需要 Windows Job Object 等系统级约束）。
- 提示词注入防护是**分层缓解而非绝对保证**：不可信记忆/摘要已定界转义且系统规则声明其不可信，但较弱的模型仍可能被说服；`autoExtract` 默认把抽取的记忆放入「待确认」队列（`memory.governance.mode: "proposal"`），设为 `"auto"` 会跳过逐条确认直接写入，设为 `"off"` 或 `memory.autoExtract: false` 可关闭抽取。档案（`profile`）更新、原始对话与摘要仍会自动保存。请保留 `approval: "ask"`、谨慎扩大 `tools.allow`，并定期检查记忆/档案内容。
- `http_fetch` 可向 `http(s)` 地址发起请求；模型输出引导的 URL 仍应经过人工判断。`clipboard_read` 在批准后会读取系统剪贴板（可能含密码/令牌），请只在确有需要时批准。
- MCP 服务器是受信任的本机代码，拥有当前用户权限；只配置来源可靠的服务器。MCP stdout 读取缓冲上限为 4MB，错误摘要会截断并脱敏；未做完整环境变量白名单（服务器默认继承当前进程环境）。
- 记忆与审计数据以明文 SQLite 存放于本机（POSIX 下目录 `0700`、数据库文件 `0600`），未提供静态加密、多用户认证或审计日志轮转。
- 目前是单会话同步 Agentic Loop：无后台作业、无 Router/Worker 子代理、无确定性 Hooks、无主动式定时执行，也不支持 MCP resources/prompts 或新规范握手（见 [docs/ROADMAP.md](docs/ROADMAP.md)）。
- 长会话恢复初始只读取最近 200 条消息（`getMessages` 默认 `limit=200`，更早内容仍保存在 SQLite，滚动摘要继续生效）；记忆去重与检索目前使用全表线性计算，超大记忆库下性能未优化。
- CLI 审批会完整显示最多 8000 字符的参数，超出时明确提示未显示字符数并要求用户知情后确认；不会在用户未确认的情况下自动批准。
- `spa ingest` 是针对显式用户命令的快捷索引操作：仅对该次运行时放开 `allowOutsideWorkspace`、把可用工具限制为 `ingest_path` 并自动批准它；其余工具不可用且仍受全局配置约束。

## 路线图摘要

v0.1.0 已完成 Agentic Loop、混合记忆 + 自动抽取 + 档案、15 个内置工具与 MCP、三种入口、审批与审计，并在首次发布前完成独立安全审计与加固（14 条发现：4 Medium / 8 Low / 2 Info；除 W13-13 记录为已知限制外均已修复或有针对性地加固，详见 [安全复核](docs/SECURITY_REVIEW.md)）。在此之后的增量（本次提交）已实现：**任务核验与自动修复闭环（S17 的一部分：写操作/命令退出码核验、带错误反馈重试、`TASK_UNVERIFIED`）**、**工具重复调用停滞检测（S8 的一部分：`STALLED` + 写回任务状态）**、**记忆治理（S14 的一部分：提案 / 批准 / 拒绝 / 冲突替换，默认 `proposal`）**、**可执行技能库（S16 的 MVP：`SKILL.md`、`skill_list` / `skill_load`、使用统计、CLI 管理，暂不含自动编译与版本演进）**。其余方向仍按研究文档 [S1–S22](docs/research/super-agent-ideas.md) 推进，**以下均为未实现项**：

- **P1**：S9 Core 记忆分块与统计注入 → S18 确定性 Hooks 与命令级 denyRules → S19 并行只读工具调用 → S3 Inline & Spill 上下文与链式召回 → S5 后台作业（`job_*`）→ S1 Router/Worker 任务委派 → S22 审计事件规范与 `/api/stats`。
- **P2**：S10 离线 Dreaming → S4 受控主动执行（默认关闭）→ S2 Thread/Trigger 订阅直通 → S13 记忆关系演化 → S15 四信号检索 → S20 MCP 新规范与 resources/prompts → S21 系统通知与全局暂停热键。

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
