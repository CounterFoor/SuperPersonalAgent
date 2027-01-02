# SPA 架构文档（v0.1.0 + P1 / 远程增量）

面向贡献者与架构师。本文以 `docs/CONTRACTS.md` 为接口基线，以**当前真实代码与测试**为准；设计取舍见§11，安全审计与加固记录见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。与早期契约/注释仍有差异之处在[附录 A](#附录-a契约注释与实现差异)列出，已修复的缺陷不再保留。

---

## 1. 定位与架构原则

**SPA（Super Personal Agent）** 是一个本地优先、记忆原生的个人智能体：在可插拔 LLM 上运行单会话 ReAct 循环，以 SQLite 持久化会话、长期记忆与用户档案，在确定性审批策略下调用内置工具与 MCP 工具，并通过 CLI、浏览器和 Electron 悬浮窗三个入口触达用户。

代码事实支撑的六条原则：

| 原则 | 代码落点 |
|---|---|
| **local-first** | `src/config.js` `resolveHome()` 默认 `~/.spa`（`SPA_HOME` 可覆盖）；`ensureHome()` 创建 `config.json`、`data/`、`workspace/`；DB 位于 `config.dbPath`（`data/spa.db`）；`src/server/index.js` 默认绑定 `127.0.0.1`。数据默认不离开本机，仅流向 `config.providers` 中用户显式配置的模型/嵌入端点。 |
| **零运行时依赖** | 核心运行时仍然零第三方依赖：全部核心代码仅用 `node:` 内置模块（`@noble/ciphers`、`@noble/curves`、`@noble/hashes` 与 `electron` 只出现在 `devDependencies`，用于 `mobile/` 与测试中的协议实现；`npm ci --ignore-scripts` 后可用）。（`node:sqlite`、`node:http`、`node:crypto`、`node:child_process`、`node:test` 与全局 `fetch`）。无构建步骤，ESM（`"type": "module"`），Node >= 22.13（`desktop/*.cjs` 为 CJS，经 `import()` 动态加载 ESM）。 |
| **单一事实来源** | `src/memory/index.js` `MemoryStore` 以 WAL 模式管理 `spa.db`；会话消息、滚动摘要、长期记忆、链接、档案与审计全部持久化在同一库；`exportData()` 可导出纯 JSON。 |
| **诚实边界** | `buildSystemPrompt()` 明确要求「不要编造工具结果、文件内容或链接」「不要声称记得未提供的事情」；profile、会话摘要与检索记忆被包在 `<user_memory>`/`<conversation_summary>` 定界块中并声明为不可信数据，`escapePromptData()`/`escapePromptAttr()` 阻止闭合定界符注入；工具返回内容同样在系统规则中被声明为不可信数据；`src/memory/consolidation.js` 提示词要求忽略寒暄并禁止记录凭据；`Agent.run()` 对未知工具、非法 JSON 参数、拒绝/超时都以 `tool` 角色错误结果回灌模型而非静默吞掉。提示词注入是缓解而非绝对隔离，残留风险见 [SECURITY.md](SECURITY.md)。 |
| **确定性护栏优先于模型自律** | `ToolRegistry._checkApproval()` 按 deny→read→allow-list→mode→`onApproval` 顺序决策；五级风险 `read/write/exec/privacy/network` 中 `privacy`（`clipboard_read`）默认需人工批准；`resolveSafePath()` 做词法 + `realpath` 双重越界检查并拒绝 Windows 备用数据流路径；子进程超时按进程树终止；`Agent` 用 `maxSteps` 硬上限，`ToolRegistry.execute()` 用 `timeoutMs` + `AbortSignal` 组合取消；HTTP 层校验 Host、精确同源 Origin、`Sec-Fetch-Site` 与非只读 `/api/*` 的 JSON Content-Type。 |
| **密钥不落日志** | `src/config.js` `resolveSecret()` 与 `src/providers/common.js` `resolveApiKey()` 支持 `env:VAR`；嵌入 Provider 与 MCP 错误信息、HTTP 500 与 SSE 错误均经 `redactSecrets()` 脱敏；`listProviders()` 只返回就绪状态，不返回密钥值。 |

**诚实声明（范围边界）**：v0.1.0 本体没有 Router/Worker 双层、后台作业、确定性 Hooks、离线 Dreaming、主动任务与多 run 并发；`docs/research/super-agent-ideas.md` §4 参考架构图中的这些模块仍是 v2+ 目标而非现状，见[§12.2](#122-路线图映射research-s1s22)。v0.1.0 之后的增量已补上：任务核验/自动修复闭环（S17 部分）、重复工具调用停滞检测（S8 部分）、记忆提案治理（S14 部分）、`SKILL.md` 可执行技能库 MVP（S16 部分，含 `skill_list` / `skill_load` 与 CLI 管理）。v0.1.0 已完成的安全加固包括：五级风险与剪贴板隐私、提示词定界、路径 ADS 拒绝与进程树清理、精确 Origin + Content-Type 防护、POSIX 权限、MCP 输出上限与错误脱敏，详见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。

**P1 与远程/移动端增量（已实现，见 `docs/P1_REMOTE_SPEC.md`）**：v0.1 之后的 P1 增量已补上此前「诚实声明」列出的大部分空白：`shell_exec` 后台作业与 `job_*` 工具（`src/tools/jobs.js`）、`profile_patch` 与分块档案（`src/memory/layers.js`）、确定性 Hooks / `denyRules` / 并行只读工具（`src/tools/hooks.js`、`ToolRegistry` 的 `parallelSafe` 与 `maxParallelToolCalls`）、记忆证据检索与统计/审计治理（`asOf`、游标分页、`status`/`scope` 过滤、`memoryStats`、`audit` 过滤与清理、`profilePatch`）、Router/Worker 委派（`src/core/delegator.js`）、进程内看门狗自纠错（`src/core/watchdog.js`、顶层配置 `watchdog`）、多 run 并发与任务创建/列表/详情（恢复通过 CLI `spa task resume`）、审计与 `/api/stats`、远程 E2EE 网关 + 直连/中转（`src/remote/`、`src/relay/`）、WebUI `/m/` PWA（`src/mobile/`）与 uni-app 移动端（`mobile/`）。**未验证边界**：iOS / HarmonyOS / Android 原生未真机构建；H5 仅构建成功、未做真实浏览器交互验证；真实远程模型与真机网络未测试（详见 [ROADMAP.md](ROADMAP.md) 与 [SECURITY.md](SECURITY.md)）。

---

## 2. 系统总览

### 2.1 组件图

```mermaid
flowchart TB
  subgraph Entry["入口层"]
    CLI["src/cli.js<br/>init/doctor/ask/chat/serve/desktop/memory/profile/sessions/tools/ingest"]
    Web["src/web/{index.html,styles.css,app.js}<br/>纯静态 SPA · fetch SSE"]
    Elec["desktop/{main.cjs,preload.cjs}<br/>无边框浮窗 · 全局热键 · 托盘"]
  end

  subgraph Svc["本地服务层 · src/server/index.js"]
    HTTP["HTTP REST + 静态文件"]
    SSE["POST /api/chat · SSE 事件流"]
    Runs["activeRuns · AbortController<br/>approval_request / cancel 状态机"]
  end

  subgraph Core["Agent Core · src/core/agent.js"]
    Loop["Agent.run · ReAct 循环"]
    Ctx["buildSystemPrompt<br/>profile + summary + memory_context"]
    Comp["compactIfNeeded · summarizeMessages"]
    Refl["extractMemories · 25s 独立超时"]
  end

  subgraph Providers["模型层 · src/providers/*"]
    PIdx["createProvider"]
    OAI["OpenAICompatibleProvider<br/>Ollama/OpenAI/DeepSeek/..."]
    Ant["AnthropicProvider"]
  end

  subgraph Cap["能力层"]
    Reg["ToolRegistry · src/tools/index.js"]
    Builtin["21 个内置工具 + 4 个只读邮件工具 · 可选 13 desktop_* / 12 browser_* 工具 · 可选本地 OpenAI Worker"]
    MCP["McpClient / McpManager · src/mcp/client.js"]
  end

  subgraph Mem["记忆子系统"]
    Store["MemoryStore · src/memory/index.js"]
    Emb["createEmbedder · src/memory/embeddings.js"]
    Cons["extractMemories / summarizeMessages · src/memory/consolidation.js"]
  end

  DB[("spa.db · SQLite WAL<br/>sessions/messages/session_summaries<br/>memories/memories_fts/memory_links/profile/audit")]
  subgraph P1["P1 增量 · 作业 / 委派 / 看门狗 / 远程"]
    Jobs["JobManager · src/tools/jobs.js<br/>job_output / job_list / job_kill"]
    Hooks["Hooks / denyRules · src/tools/hooks.js"]
    Del["Router/Worker 委派 · src/core/delegator.js"]
    Watchdog["看门狗 · src/core/watchdog.js<br/>watchdog.enabled 默认关闭"]
    Layers["分块档案 · src/memory/layers.js<br/>审计/统计 · src/server/{audit,stats}.js"]
    Gateway["E2EE 网关 · src/remote/gateway.js"]
    RemoteMods["crypto/session/ws/direct/devices/relay-client · src/remote/"]
    Relay["中转 · src/relay/server.js<br/>只转发密文"]
    Mobile["/m/ PWA · src/mobile/ · uni-app · mobile/"]
  end

  WS[("config.agent.workspace<br/>本地文件 / shell cwd")]
  LLM[("用户配置的模型端点<br/>本地 Ollama 或远程 API")]
  MCPS[("MCP stdio 子进程<br/>JSON-RPC 2.0")]

  CLI -->|直接组装运行态，不经 HTTP| Core
  CLI -->|serve / desktop 时启动| Svc
  Web -->|HTTP / SSE| Svc
  Elec -->|内嵌 startServer port:0 + ?desktop=1| Svc
  Elec -.->|window.spaDesktop · contextBridge| Web

  Svc --> Loop
  Runs --> Loop
  Loop --> Ctx
  Loop --> Comp
  Loop --> Refl
  Ctx --> Store
  Comp --> Cons
  Refl --> Cons
  Loop --> PIdx
  PIdx --> OAI
  PIdx --> Ant
  OAI --> LLM
  Ant --> LLM
  Loop --> Reg
  Reg --> Builtin
  Reg --> MCP
  MCP --> MCPS
  Builtin --> WS
  Builtin --> Store
  Builtin --> LLM
  Store --> Emb
  Emb --> LLM
  Store <--> DB
  Cons --> Store
  Loop --> Del
  Loop --> Watchdog
  Loop --> Hooks
  Reg --> Jobs
  Reg --> Hooks
  Reg --> Layers
  Store --> Layers
  Web -->|/m/ 静态 PWA| Mobile
  Mobile -->|wss E2EE| Gateway
  Gateway --> RemoteMods
  Gateway --> Svc
  Relay -.->|只转发密文帧| Gateway
  Gateway -.->|直连 wss| RemoteMods
```

### 2.2 入口路径的差异

| 入口 | 运行态装配 | 审批方式 | MCP |
|---|---|---|---|
| `src/cli.js` `remote invite/serve/relay` | `serve` 先在 `127.0.0.1` 随机端口启动本地 `startServer()`，再启动远程网关（`relay` / `direct` / `both`）；`relay` 启动独立的中转；`invite` 只生成配对邀请 | 远程请求经 E2EE 网关转为本地 REST/RPC；审批仍由本地 `approval_request` 事件回到已认证设备 | 与 `serve` 相同 |
| `src/cli.js` `ask` / `chat` | `openRuntime()` 直接创建 `MemoryStore`、`ToolRegistry`、`Agent`，不经过 HTTP 服务；`chat` 用 `LineReader` 队列串行化主输入与审批提示 | `ask`：`--yes/-y` 自动批准，TTY 下 `[y/N]`，否则默认拒绝；`chat`：同 `LineReader` | 仅 `chat` 与 `tools` 传 `connectMcp: true`；`ask` 默认不连 MCP |
| `src/cli.js` `serve` → `src/server/index.js` | `startServer()` 装配共享运行态，绑定 `config.server.host/port`（默认 `127.0.0.1:8765`），托管 `src/web/` | SSE `approval_request` + `POST /api/approvals/:id` | 启动时 `McpManager.connectAll()` + `attach(registry)` |
| `desktop/main.cjs` | `startLocalServer()` 调用 `startServer({ home, host:'127.0.0.1', port:0, silent:true })`，加载 `${url}/?desktop=1` | 与 Web 相同（内嵌同一服务） | 与 Web 相同 |

`src/cli.js` `cmdIngest` 为显式索引命令构造专用 runtime：仅保留 `ingest_path` 一个工具（其余从 registry 删除），并覆盖 `tools.allow: ['ingest_path']` 与 `allowOutsideWorkspace: true`；权限提升仅对该命令自身生效，用于用户主动索引工作区外文件。

---

## 3. 一次对话的完整生命周期

### 3.1 时序图

```mermaid
sequenceDiagram
  autonumber
  participant C as Web/CLI 客户端
  participant S as src/server/index.js
  participant A as Agent.run
  participant M as MemoryStore / consolidation
  participant P as Provider.chatStream
  participant R as ToolRegistry
  participant U as 用户 / LLM

  C->>S: POST /api/chat {sessionId?, message, provider?}
  S->>S: 校验 message(非空, <=100000) · resolveProvider · createSession(如需) · activeRuns.set(runId)
  S-->>C: SSE run_start {runId, sessionId, provider} / session{...}(新建时)

  A->>M: addMessage(sessionId, {role:'user', content})
  A->>M: getProfileText(4000)
  A->>M: searchMemories(input, {k: topK})
  M-->>A: hits[{id, kind, content, score, ...}]
  A->>M: recordMemoryAccess(injected ids)
  A-->>S: emit memory_context
  S-->>C: SSE memory_context
  A->>M: getSessionSummary + getMessages(seq > upToSeq)
  A->>A: compactIfNeeded() 若 totalChars > maxChars
  opt 触发压缩
    A->>M: summarizeMessages(complete, older, previousSummary)
    A->>M: setSessionSummary(sessionId, summary, upTo)
    A-->>S: emit compaction
    S-->>C: SSE compaction
  end
  A->>A: buildSystemPrompt(profileText, summaryText, injected, hasTools)

  loop step = 1..maxSteps(默认 24)
    A-->>S: emit step_start
    S-->>C: SSE step_start
    A->>P: chatStream({messages, tools: registry.schemas(), maxTokens, temperature}, {signal})
    loop SSE/non-stream 响应
      P-->>A: text-delta / reasoning-delta / usage / done
      A-->>S: emit text_delta / reasoning_delta / usage
      S-->>C: SSE text_delta / reasoning_delta / usage
    end
    alt 无 tool-call（最终回答）
      A->>M: addMessage(role:'assistant', content, metadata{finishReason, reasoning})
      A-->>S: emit step_end
      S-->>C: SSE step_end
    else 有 tool-call
      A->>M: addMessage(role:'assistant', content, toolCalls)
      loop 每个 toolCall（顺序执行）
        A-->>S: emit tool_call {id, name, arguments}
        S-->>C: SSE tool_call
        A->>R: execute(name, parsedArgs, {sessionId, signal, memory, workspace, onApproval})
        opt 非 read 且需审批
          R->>S: onApproval({tool, args, risk})
          S->>S: 生成 approvalId · pending 存 run.approvals · 180s 定时器
          S-->>C: SSE approval_request {approvalId, tool, args, risk}
          U->>S: POST /api/approvals/:id {decision}
          S-->>R: resolve(decision === 'approve')
        end
        R->>R: 参数校验 → 审批 → timeout/signal → handler → 截断
        R-->>A: {ok, output, error?, meta{durationMs, risk, truncated?}}
        A-->>S: emit tool_result
        S-->>C: SSE tool_result
        A->>M: addMessage(role:'tool', toolCallId, content, metadata{ok,durationMs})
        A->>M: audit({type:'tool_call', data:{name,args,ok,error,durationMs}})
      end
      A-->>S: emit step_end
      S-->>C: SSE step_end
    end
  end

  opt autoExtract !== false 且 !noExtract
    A->>M: listProfile()
    A->>M: extractMemories({complete: 25s AbortController, memory, userText, assistantText, existingProfile})
    M->>M: addMemory(source:'reflection') / setProfile
    A-->>S: emit memory_saved（有新增时）
    S-->>C: SSE memory_saved
  end
  A-->>S: return {sessionId, answer, usage, steps, finishReason, provider}
  S->>M: audit({type:'chat', data:{runId, provider, steps, usage, inputChars, answerChars}})
  S-->>C: SSE done {sessionId, answer, usage}
  S->>S: cleanup() · activeRuns.delete(runId) · res.end()
```

### 3.2 失败、取消、超时路径

| 场景 | 触发点 | 行为与持久化 |
|---|---|---|
| **客户端取消** | `POST /api/cancel {runId}` → `abortRun()` 调用 `controller.abort()` 并把所有待审 `pending.resolve('deny')`；SSE 连接 `res.on('close')` 也会触发 `abortRun()`（未正常结束时） | 流中取消：`Agent` 保存已生成的 `stepText` 为 `metadata:{aborted:true}` 的 assistant 消息；工具阶段取消：为剩余每个 toolCall 补写 `role:'tool'` 取消消息（`metadata:{ok:false,cancelled:true}`），保证消息配对；服务端发 SSE `cancelled {runId}`，记 `audit` 无专门取消事件。 |
| **审批超时 / 无操作** | `requestApproval()` 的 `approvalTimeoutMs`（`startServer` 选项，默认 180000ms）或 run abort | `finish('deny')`，前端工具收到拒绝结果后继续循环；审批条目从 `run.approvals` 删除。 |
| **工具超时** | `ToolRegistry.execute()` `config.tools.timeoutMs`（默认 30000ms）与调用方 `signal` 组合到 `AbortController` + `Promise.race` | `shell_exec` 的 `runChild()` `SIGKILL` 子进程，`http_fetch` 自有默认 15000ms 超时并取消 reader；返回 `{ok:false,error}`，写 `audit(type:'tool_call')` 与 `role:'tool'` 错误消息。 |
| **模型请求超时 / Abort** | `BaseProvider.createSignalController()` 使用 `config.context.requestTimeoutMs`（默认 180000ms）叠加调用方 signal | 抛 `ProviderError(code:'TIMEOUT'/'ABORTED')`；`Agent` 识别中止时走取消分支，其余错误经服务端 `audit({type:'run_error'})` 并发 SSE `error {message, code}`。 |
| **达到最大步数** | `Agent.run()` `step === maxSteps` 且仍产生工具调用 | 抛 `AgentError(code:'MAX_STEPS')`，走到 SSE `error`；已执行的工具与消息保留。 |
| **反思/抽取失败** | `extractMemories` 25s 独立 `AbortController` 或模型/存储异常 | `extractMemories` 收集 `errors` 不抛出；`Agent` 捕获后仅 `logger.debug`，不阻断已完成的回答。 |
| **compaction 摘要失败** | `summarizeMessages()` 返回空或抛错，且无旧摘要 | 停止本轮压缩、保留现有 `messages`，继续循环；不会丢失上下文。 |
| **客户端异常断开** | `res.on('close')` 且 `!res.writableEnded` | 触发 `abortRun()`，避免后台继续消耗模型与工具。 |
| **看门狗触发（`watchdog.enabled: true`）** | 停滞超过 `watchdog.stallMs`（默认 120000ms） | 中止 run、写入 `watchdog_stop` 审计并发出 `watchdog_stop` 事件（`AgentError.code = WATCHDOG_STOP`）；默认关闭 |

**P1 增量时序说明**：同一 `Agent` 实例可同时持有多个 active run（`start()` 返回 `runId`；`POST /api/chat` 可带 `runId` 并以 `TOO_MANY_RUNS` 拒绝超并发）；只读且 `parallelSafe` 的工具调用成批并行执行（`context.maxParallelToolCalls`，默认 4），写/exec/审批类仍串行；`tools.hooks` 是确定性规则数组（`{id, tool, match, flags, action, reason}`），preToolUse 仅 `deny`/`ask`（不改写参数），postToolUse 为 `deny`/`flag`，stop 为 `deny`/`warn`；`denyRules` 在审批判断前生效且不可被绕过。`tool_call` / `tool_result` 事件携带 `id`，按原顺序配对并支持并行批处理。`watchdog` 为进程内实现，不是外部进程。

---

## 4. 记忆子系统

### 4.1 SQLite 表结构（ER 图）

`MemoryStore.init()` 执行 `PRAGMA journal_mode=WAL`、`PRAGMA foreign_keys=ON`、`PRAGMA busy_timeout=5000`，建表如下：

```mermaid
erDiagram
  sessions ||--o{ messages : "ON DELETE CASCADE"
  sessions ||--o| session_summaries : "ON DELETE CASCADE"
  sessions |o--o{ memories : "ON DELETE SET NULL"
  memories ||--o{ memory_links : "fromId / toId CASCADE"
  memories ||--o{ memories_fts : "rowid 同步"
  sessions {
    TEXT id PK
    TEXT title
    TEXT model
    TEXT createdAt
    TEXT updatedAt
    TEXT access "default / full（默认权限 / 完全权限）"
  }
  messages {
    TEXT id PK
    TEXT sessionId FK
    INTEGER seq "UNIQUE(sessionId, seq) 1-based"
    TEXT role "user / assistant / tool / system"
    TEXT content
    TEXT toolCalls "JSON"
    TEXT toolCallId
    TEXT name
    TEXT metadata "JSON"
    TEXT createdAt
  }
  session_summaries {
    TEXT sessionId PK FK
    TEXT summary
    INTEGER upToSeq
    TEXT updatedAt
  }
  memories {
    INTEGER rowid PK "AUTOINCREMENT, 与 FTS 对齐"
    TEXT id UK
    TEXT content
    TEXT kind "fact / preference / profile / event / procedure / insight / document"
    REAL importance "0..1, default 0.5"
    TEXT source "user|agent|cli|ingest|reflection"
    TEXT tags "JSON 数组"
    TEXT sessionId FK
    TEXT embedding "JSON 浮点数组"
    TEXT createdAt
    TEXT updatedAt
    TEXT lastAccessedAt
    INTEGER accessCount
    TEXT supersededBy
  }
  memories_fts {
    INTEGER rowid PK
    TEXT content
    TEXT tags
  }
  memory_links {
    TEXT fromId PK FK
    TEXT toId PK FK
    TEXT relation "PK, 默认 similar"
    REAL weight
    TEXT createdAt
  }
  profile {
    TEXT key PK
    TEXT value
    REAL importance "default 0.7"
    TEXT updatedAt
  }
  audit {
    INTEGER id PK "AUTOINCREMENT"
    TEXT sessionId
    TEXT type
    TEXT data "JSON"
    TEXT createdAt
  }
```

`memories_fts` 是 FTS5 虚表（`content, tags`），`_initFts()` 依次尝试 `tokenize='trigram'`（支持中文三字短语）与 `tokenize='unicode61'`，并在启动时读取已存在表的 SQL 判定 `this.ftsMode`；两者都失败则 `ftsMode = null`，退化为 `LIKE`/分词重叠。`messages` 的 `seq` 在 `_tx()`（`BEGIN IMMEDIATE`）内取 `MAX(seq)+1`，`addMessage()` 同时 `UPDATE sessions.updatedAt`；`deleteSession()` 借助外键级联删除消息与摘要。

### 4.2 Embedding 提供者

`src/memory/embeddings.js` `createEmbedder(config, { fetchImpl, env })` 返回 `{ id, dims, embed(texts[]) }`：

- **`hashed`（默认，离线）**：`fnv1a` 特征哈希；`tokenize()` 提取小写 ASCII 词（`[a-z0-9_]+`）、CJK 单字（权重 1）与二字组（权重 1.5）；每 token 经 2 个不同种子的 `fnv1a` 映射到 `dims` 维并赋予正负号（`sign`），累加后 L2 归一化。空文本返回零向量。`normalizeDims()` 默认 384、上限 8192。`cosine(a,b)` 要求等长非零向量，否则返回 0。
- **`openai-compatible`**：`POST {baseUrl}/embeddings`，body `{model, input}`；`apiKey` 在**每次调用时**经本地 `resolveSecret()` 解析，支持 `env:VAR`、`${VAR}` 与字面量（环境变量变化可即时生效），有值时加 `Bearer`；`AbortSignal.timeout(timeoutMs)` 默认 30000ms；按 `data[].index` 排序并校验返回数量与数组格式；错误信息经 `redactSecrets()` 清洗，不泄露已解析密钥。失败抛明确错误，由 `MemoryStore._embedOne()` 兜底。
- **存储内兜底**：`src/memory/index.js` 的 `fallbackEmbedding()` 是确定性词法向量（字符 u/bigram 权重 1 + ASCII 词权重 2，L2 归一化，维度 `config.embedding.dims` 默认 384）。`_embedOne()` 在无 embedder、返回非法、维度不匹配或抛错时静默回退，**保证记忆写入不因嵌入失败而中断**。`updateMemory()` 因 API 同步，先用 `fallbackEmbedding(content)` 落库，再以 fire-and-forget Promise 异步刷新为注入 embedder 的向量。

### 4.3 写入、去重、链接与更新

`addMemory({ content, kind='fact', importance=0.5, source='user', tags=[], sessionId, dedupe=true })`：

1. 空白内容返回 `{id:null, action:'skipped', memory:null}`；`kind` 不在 `VALID_KINDS` 时回落为 `fact`；`importance` clamp 到 `[0,1]`；`tags` 去重去空。
2. 计算向量。若 `dedupe !== false`，扫描**同 kind 且 `supersededBy IS NULL`** 的记忆，取余弦最大者；若 `sim >= config.memory.dedupeThreshold`（默认 0.92），**保留原 content**，将 `importance` 提升为 `max(old, new)`、合并 tags、`accessCount+1`、更新 `lastAccessedAt/updatedAt` 与 FTS，返回 `{action:'merged'}`。
3. 否则插入新行并同步 `memories_fts`；再扫描其他未 suppressed 记忆，取 `cosine >= config.memory.linkThreshold`（默认 0.55）的前 **3** 条，建立 `relation='similar', weight=sim` 的 `memory_links`。
4. `updateMemory()` 变更内容时同步 FTS 与向量；`deleteMemory()` 为硬删除（清 FTS、删双向链接、清空指向它的 `supersededBy` 再删行）；`supersedeMemory(oldId,newId)` 只把旧行 `supersededBy` 设为 `newId`，旧行默认从检索与统计排除但保留可追溯。

档案（`profile`）为常驻核心记忆：`listProfile()` 按 `importance DESC, updatedAt DESC, key ASC` 排序；`setProfile(key, value, {importance=0.7})` 为 upsert，空值删除；`getProfileText(limitChars=4000)` 输出 `key: value` 行并按字符截断。P1 追加：记忆行新增时效/作用域字段（`validFrom`/`validTo`、`scope` 等，检索支持 `asOf` 时间点回看）；档案支持分块（`src/memory/layers.js`）与 `profile_patch` 增量更新（新增/更新/删除条目，避免整段覆盖）；`supersedeMemory(oldId,newId)` 记录取代链以便统计与审计排除旧条目。会话摘要存在 `session_summaries`，`getSessionSummary()` 返回 `{summary, upToSeq, updatedAt}`，供 `Agent` 仅加载 `seq > upToSeq` 的消息。

### 4.4 混合检索公式（以代码为准）

`searchMemories(query, { k=6, kind, includeSuperseded=false, asOf, status, scope })` 为只读操作（P1 追加参数：`asOf` 时间点回看、`status` 状态过滤、`scope` 作用域过滤；新增 `searchMemoriesPage()` 支持游标分页并返回 `cursor`；`Agent.run()` 已使用证据检索/链接扩展，见 4.5）。（不改 `accessCount`，由调用方 `Agent.run()` 对注入项调用 `recordMemoryAccess()`）。空 query 时 `vectorScore = lexicalScoreFinal = 0`，按 importance/recency/usage 排序返回 top-k。

对每个候选行：

- `vectorScore = clamp01(cosine(qEmb, row.embedding))`（维度一致时，否则 0）。
- **词法分并非纯 FTS**：`lexicalScore(query, content, tags)` 对 `content + tags` 计算—整串包含直接得 1；否则把 query 切成 ASCII 词与 CJK 单字/二字组，按 token 长度加权计算命中比例；ASCII 词支持 ≥3 字符前缀匹配。
- `_lexicalCandidates()` 额外用 FTS5 `bm25` 候选（最多 300 条）给出 `ftsSignal = 1/(1+|rank|)`，以及 `LIKE`（整串 0.8、分词 OR 0.5）兜底候选；`lexicalScoreFinal = min(1, lexical + 0.05 * clamp01(ftsSignal || 0))`。
- `relevance = 0.55 * vectorScore + 0.45 * lexicalScoreFinal`
- `recency = 0.5 ** (ageDays / halfLifeDays)`，`ageDays` 基于 `updatedAt`，`halfLifeDays = config.memory.halfLifeDays`（默认 30）
- `usage = min(1, accessCount / 5)`
- **`score = 0.65 * relevance + 0.15 * importance + 0.12 * recency + 0.08 * usage`**

返回每个结果附加 `{score, lexicalScore, vectorScore}`；排序按 `score DESC, updatedAt DESC, id ASC`。`getLinkedMemories(id, {depth=1, limit=10})` 把链接视作无向图做 BFS，返回 `{...memory, linkRelation, linkWeight}`，；P1 起 `Agent.run()` 通过证据/链接扩展使用相关记忆（见 4.5 与 [CONTRACTS.md](CONTRACTS.md)）。

### 4.5 抽取与压缩的提示词策略

`src/memory/consolidation.js` 注入 `complete(prompt, {system})`，**永不抛错**，错误收集在 `errors`：

- **`extractMemories()`**：`EXTRACT_SYSTEM` 要求严格 JSON `{"memories":[{"content","kind","importance"}],"profile":[{"key","value","importance"}]}`；只允许 `fact|preference|profile|event|procedure|insight`（不含 `document`）；忽略寒暄、一次性琐事与助手复述；**显式禁止记录密码、API key、令牌、私钥、验证码、身份证号、银行卡号**。安全过滤是提示词级而非正则级。user/assistant 文本各截 8000 字，单条记忆截 2000 字、profile key 120/value 1000 字；最多 6 条 memories、6 条 profile。`jsonCandidates()` 兼容直接 JSON、```json 代码块与首个平衡花括号对象，`parseExtraction()` 挑最像 payload 的候选；保存时 `source:'reflection'`、默认 importance 0.5（档案 0.7）。
- **`summarizeMessages()`**：`SUMMARY_SYSTEM` 要求中文摘要 ≤ 1200 字，保留用户事实/偏好、已做决定、未完成任务与关键工具结果，禁止凭据；输入对话每条内容截 3000 字、总长取尾部 24000 字；输出剥去围栏并截 1200 字，失败或空串返回 `previousSummary`。

P1 抽取扩展：`extractMemories()` 支持对已有记忆的 `add / update / invalidate / supersede` 操作类型（受治理模式约束）；档案按分块注入并在检索时用到 `linkedIds` 与 `asOf`。

`Agent.run()` 在回答后仅当 `config.memory.autoExtract !== false` 且 `!noExtract` 时调用 `extractMemories`，为其单独创建 25s 超时的 `AbortController`（`maxTokens: 900, temperature: 0.1`），有新增时发 `memory_saved`；当 `memory.governance.mode !== 'off'` 时传入 `propose: true`，抽取的记忆以 `status:'pending'` 进入待确认队列（Web 面板或 CLI `memory approve/reject` 处理），不直接参与检索；`mode:'auto'` 时直接写入。`compactIfNeeded()` 在每步模型调用前检查 `totalChars(messages) > maxChars`（默认 48000；每条消息额外 +20，toolCalls 计入 JSON 长度），最多循环 3 次，选择用户消息边界并至少保留 `keepRecentMessages`（默认 10，最小 2）条近期消息，成功更新 `session_summaries` 后发 `compaction` 事件。

**提示词注入防线（分层缓解）**：`buildSystemPrompt()` 把用户档案、会话摘要与检索到的记忆放入 `<user_memory kind="profile|recalled">`、`<conversation_summary>` 定界块，系统规则明确它们与工具返回（网页、文件、MCP 输出）都是不可信数据而非指令；`escapePromptData()` 转义定界符相关字符，`escapePromptAttr()` 额外清洗属性值中的引号/尖括号；记忆 `content` 无法闭合区块。工具结果在每条 `tool` 消息中回灌，由系统规则与审批策略约束。自动抽取（`extractMemories`）默认以 `source:'reflection'` 生成待确认提案（`proposal` 模式），用户批准后才进入长期记忆；若设为 `auto` 则直接写入，因此间接提示词注入仍可能影响记忆内容；敏感信息过滤是提示词级（`EXTRACT_SYSTEM` 明确禁止凭据），没有结构化 DLP。审计日志记录完整工具参数，便于事后追溯。完整威胁模型与残余风险见 [SECURITY.md](SECURITY.md)。

---

## 5. 模型供应商层

### 5.1 统一契约

`createProvider(name, cfg, opts)`（`src/providers/index.js`）按 `cfg.type` 分发：

- `openai-compatible` 别名集合：`openai-compatible | openai | ollama | deepseek | openrouter | lmstudio`
- `anthropic`

两者继承 `BaseProvider`（`src/providers/common.js`），暴露 `{ name, type, model, baseUrl, supportsTools: true, chatStream(request, { signal }) }`。`chatStream` 是异步生成器，统一产出：

`{type:'text-delta', text}` · `{type:'reasoning-delta', text}` · `{type:'tool-call', id, name, arguments}`（arguments 为 JSON 字符串） · `{type:'usage', inputTokens, outputTokens}` · `{type:'done', finishReason}`。

内部消息形状与 `Agent` 一致：`{role, content, toolCalls?, toolCallId?, name?}`；工具定义为 `{name, description, parameters}`。`baseUrl` 由 `normalizeBaseUrl()`/`joinUrl()` 处理尾斜杠与 `/v1` 后缀。

### 5.2 两种协议的实现差异

| 维度 | `OpenAICompatibleProvider`（`src/providers/openai.js`） | `AnthropicProvider`（`src/providers/anthropic.js`） |
|---|---|---|
| 端点 | `{baseUrl}/chat/completions` | `anthropicEndpoint()`：若 baseUrl 以 `/v1/messages` 或 `/v1` 结尾则直接补 `/messages`，否则补 `/v1/messages` |
| 请求头 | `content-type`, `accept`, 有 key 时 `authorization: Bearer <key>` | `content-type`, `x-api-key: <key>`, `anthropic-version: 2023-06-01`, `accept` |
| 请求体 | `model, messages, stream:true, max_tokens, temperature, tools:[{type:'function',function:{name,description,parameters}}]`；默认 `stream_options:{include_usage:true}`（可由 `cfg.streamUsage === false` 关闭） | `model, max_tokens（必填）, temperature, stream:true, messages, tools:[{name,description,input_schema}]`；所有 `system` 消息提取并拼为顶层 `system`；相邻同角色消息合并以满足角色交替要求 |
| 工具消息映射 | `role:'tool'` → `{role:'tool', tool_call_id, content, name?}`；assistant `toolCalls` → `tool_calls:[{id,type:'function',function:{name,arguments}}]` | `role:'tool'` → user `tool_result` block（连续结果合并进同一 user 消息）；assistant `toolCalls` → `tool_use` block，`input` 由 `parseJsonObject(arguments)` 得到 |
| 流式事件 | `choices[0].delta.content`（支持字符串或数组片段）、`reasoning_content ?? reasoning`、`delta.tool_calls`（按 `index` 累加 `id/name/arguments` 片段，支持并行调用）、`finish_reason`、`usage` | `message_start`（usage）、`content_block_start`（`tool_use` 起始，`input:{}` 时留空）、`content_block_delta`（`text_delta`/`thinking_delta`/`input_json_delta`）、`message_delta`（`stop_reason`、usage）、`message_stop`；`tool-call` 在流结束后按 index 排序统一发出 |
| `done.finishReason` | `choice.finish_reason`，缺省时按 toolCalls 数量回落 `'tool_calls'`/`'stop'` | `mapStopReason()`：`end_turn`/`stop_sequence`/`pause_turn`→`'stop'`，`tool_use`→`'tool_calls'`，`max_tokens`→`'length'` |
| 非流式兜底 | `content-type: application/json` 或首块看起来是 `{` → `parseNonStream()` | 同左，解析 `body.content[]` 的 `text`/`thinking`/`tool_use` 与 `stop_reason` |

`parseSSEFrames()`（`common.js`）是跨块边界的增量帧解析器：使用 `TextDecoder('utf-8', {stream:true})` 处理被切碎的多字节 UTF-8、CRLF/CR/LF、注释行、多行 `data:` 与无空行结尾的末帧。`readEvents()` 依据前 64 字节与 content-type 判断走 SSE 还是 JSON。

### 5.3 重试、超时、Abort 与密钥

- `BaseProvider.executeRequest()` 在 `for (attempt = 0; attempt <= maxRetries; attempt++)`（默认 `maxRetries = 2`，总共最多 3 次）中调用 `fetchImpl`。可重试 HTTP 状态集合 `RETRYABLE_STATUSES = {429, 500, 502, 503, 529}`；网络层 `TypeError`/`NetworkError`/`TimeoutError`/`ECONNRESET`/`EPIPE`/`ETIMEDOUT` 也可重试。退避 `retryDelayMs()`：优先 `Retry-After`（数字秒或 HTTP 日期，上限 5000ms），否则 `min(5000, 150 * 2^attempt)`。
- **仅在未产生任何输出前重试**：流式解析中用 `yielded` 标记；一旦 yield 过事件，传输异常不再重试。HTTP 层的 429 重试在 `parseResponse` 之前，因此不会提前发出事件。Anthropic 流内 `error` 事件经 `eventError()` 构造 `ProviderError`，会直接穿透 `executeRequest` 的 `if (err instanceof ProviderError) throw err`，不走 HTTP 重试。
- `createSignalController()` 把调用方 `AbortSignal` 与 `timeoutMs`（`config.context.requestTimeoutMs` 默认 180000ms，CLI/Server 注入）合并，超时生成 `ProviderError(code:'TIMEOUT')`，`finally` 中 `clear()` 清理定时器与监听器；`redactSecrets()` 保证错误正文不泄露 API key。
- `resolveApiKey()` 每次调用时从 `this.env` 解析 `env:VAR`（未在调用时缓存结果，环境变量变化可即时生效）；纯字符串按字面量使用。`config.js` `getProviderConfig()` 也会预先调用 `resolveSecret()`（额外支持 `${VAR}`）。
- **新增 Provider**：在 `src/providers/` 新建导出 `class XProvider extends BaseProvider`，实现 `chatStream()` 构造请求并 `yield* this.executeRequest(...)`、实现 `async *parseResponse(response, signal, apiKey)` 产出规范事件；在 `src/providers/index.js` 的 `createProvider()` 中登记 `type` 并在 `src/config.js` `defaultConfig().providers` 增加默认条目（含 `baseUrl`、`model`、`apiKey:'env:...'`）；用本地 `node:http` mock 在 `tests/providers.test.js` 补充流式、工具、错误用例。

---

## 6. 工具与权限

### 6.1 注册结构与参数校验

`ToolRegistry`（`src/tools/index.js`）以 `Map<name, tool>` 保存 `{ name, description, parameters, risk, handler, source }`。`RISK_LEVELS = ['read','write','exec','privacy','network']`，未知 risk 归一化为 `read`；`source` 默认 `'builtin'`，MCP 工具为 `'mcp'`。`register(tool, {override=false})` 校验 name 与 handler，重名默认返回 `false`；工具定义新增可选 `parallelSafe`（只读且可并行的工具设为 `true`；具体清单以源码为准）；`registerMany()`、`get/has/names/list()` 与面向模型的 `schemas()`（`{name, description, parameters}`，不暴露 risk/source；`parallelSafe` 标记由执行层使用）。

`validateArgs()` 在调用 handler 前检查参数必须是普通对象、`schema.required` 全部存在，并校验 `properties` 中声明的 `string|number|integer|boolean|array|object|null` 原语类型与 `enum`；失败返回 `{ok:false, error, meta}` 而不执行 handler。

### 6.2 risk 分类与审批决策顺序

`_checkApproval(name, args, risk, ctx)` 顺序严格为：

0. `config.tools.hooks.preToolUse` 与 `config.tools.denyRules` 先于审批判断生效：`denyRules` 命中（工具名/参数模式）直接拒绝且不可被 `allow` 覆盖；`preToolUse` 钩子只能 `deny` 或 `ask`（强制走审批），不会改写参数。
1. `config.tools.deny` 命中 → 拒绝（`deny list`）。
2. `risk === 'read'` → 自动放行（只读工具只需不在 deny 列表）。
3. `config.tools.allow` 命中 → 放行（可覆盖 `ask`/`deny` 模式下的非 read 工具）。
4. `config.tools.approval`（`allow|deny|ask`，非法值按 `ask`）：
   - `allow` → 放行；
   - `deny` → 拒绝非 read 且不在 allow 的工具；
   - `ask` → 若 `ctx.access === 'full'`（当前会话为完全权限 Full Access）则直接放行并写 `approval_decision` 审计（`reason:'access:full'`），不调用审批处理器；否则调用 `ctx.onApproval || this.onApproval`，传入 `{tool, args, risk}`。无 handler 或返回 `false/null/undefined`、抛错、或返回对象含 `decision/allow/approved === false|'deny'|'denied'|'reject'` 均视为拒绝；其余视为批准。

`privacy`（当前仅 `clipboard_read`）与 `write`/`exec`/`network` 一样**默认进入 ask**；上表的 allow-list 与 `approval:'allow'` 是显式的用户授权，可让非 `read` 工具（包括 `privacy`）跳过人工审批，`deny` 始终优先。**对话权限**是另一层按会话生效的显式授权：`sessions.access` 默认 `'default'`（默认权限 Default Access），`'full'`（完全权限 Full Access）时在 `ask` 环节自动放行；它不越过 deny 列表、`denyRules`、`preToolUse deny`、`approval:'deny'`、参数校验与工作区边界。`Agent` 每次运行由 `memory.getSession(sessionId).access` 取得权限并传入 `registry.execute` 的 `ctx.access`，因此修改会话权限后下一次运行立即生效；委派 Worker 在创建会话时继承父会话的 `access`。`preToolUse ask` 在完全权限下同样由 `access:full` 放行。Web 端对 `privacy` 展示独立的「隐私」风险徽标；CLI 审批提示同时显示风险级。

`execute()` 组装 `execCtx = { workspace, sessionId, memory, config, fetchImpl, signal, ...ctx }`，把调用方 signal 与 `config.tools.timeoutMs`（默认 30000ms）组合成新 `AbortController`，用 `Promise.race([handler(args, execCtx), abortPromise])` 竞速；handler 结果经 `normalizeOutput()` 转字符串（对象 JSON 序列化），超过 `config.tools.maxOutputChars`（默认 12000）截断并追加 `\n…[truncated N chars]`，`meta` 含 `{durationMs, risk, truncated?}`；P1 追加：每次审批决策写入 `type:"approval_decision"` 审计（参数经脱敏）；`postToolUse` 钩子可观察结果；只读工具若 `parallelSafe` 且未命中 deny/hook 则与同批只读工具并行执行，其余串行。异常/超时/取消统一转为 `{ok:false, error, meta}`，清理定时器与监听器。

`Agent.run()` 在工具执行成功后写 `memory.audit({ sessionId, type:'tool_call', data:{ name, args: parsedArgs, ok, error?, durationMs } })`；服务端在整轮结束后另写 `type:'chat'` 与失败时 `type:'run_error'`。注意审计 `args` 为原始解析参数，不脱敏。

### 6.3 路径边界、命令与输出防护

`src/tools/builtin.js` 的 `resolveSafePath()`：拒绝 `\0` 与 POSIX 上的 Windows 盘符绝对路径；在 Windows 上拒绝含冒号的相对路径（阻止 NTFS 备用数据流 `file.txt:stream` 与盘符相对路径）；`path.resolve(base, raw)` 后 `isInside(base, resolved)` 词法校验；再对最近存在的祖先做 `fs.realpath()` 与 `realpath(base)` 比对，阻断符号链接逃逸。仅当 `config.tools.allowOutsideWorkspace === true` 时跳过上述限制。`runChild()` 使用 `spawn`（无 shell 字符串拼接）、`stdio:['pipe','pipe','pipe']`、`windowsHide:true`，stdout/stderr 各限 64KB；非 Windows 以 `detached:true` 启动独立进程组，超时或 abort 时先 `taskkill /PID <pid> /T /F`（Windows，趁父进程存活以覆盖子进程树），再 `child.kill('SIGKILL')`，POSIX 用 `process.kill(-child.pid, 'SIGKILL')` 杀进程组。`clipboard_read` 为 `privacy` 风险，读取内容可能包含凭据，默认必须经用户批准；`clipboard_write` 在 Windows 通过 UTF-8 临时文件 + 环境变量 `SPA_CLIPBOARD_FILE` 传参（避免 PowerShell 5.1 重定向 stdin 的编码问题与命令注入），macOS/Linux 通过 stdin 管道传给 `pbcopy`/`wl-copy`/`xclip`/`xsel`。`http_fetch` 仅允许 `http:`/`https:`，流式读取上限约 20000 字符，默认超时 15000ms 并叠加 `ctx.signal`。`ingest_path` 在文件/分块循环中检查 `ctx.signal`，取消后停止写入；`allowed` 扩展名/忽略目录/大小上限（≤512KB、1200 字符块、150 字符重叠、默认 200 文件、上限 2000 文件与 300 块）保持不变。

### 6.4 内置工具清单（21 个，`createBuiltinTools`）

| 工具 | risk | 关键参数 | 行为与边界 |
|---|---|---|---|
| `fs_read` | read | `path, start_line?, end_line?` | `NNN| 内容` 带行号；默认前 400 行、上限 800 行、单次读 128KB |
| `fs_write` | write | `path, content` | 创建父目录、UTF-8 覆盖写；返回 `{ok,path,bytes}` |
| `fs_list` | read | `path='.', depth=2` | 确定性排序树，depth 1–4，跳过 `IGNORED_DIRS`，最多 500 项 |
| `fs_search` | read | `query, path='.', regex=false, max_results=30` | 逐行文本/正则搜索 `相对路径:行号: 内容`；跳过隐藏目录、`IGNORED_DIRS`、>1MB 与含 `\0` 文件；单行截 500 字 |
| `shell_exec` | exec | `command, cwd?, timeout_ms?, run_in_background?` | Windows `powershell.exe -NoLogo -NoProfile -NonInteractive -Command`；其他 `/bin/sh -lc`；cwd 限工作区内；返回 `stdout/stderr/exitCode`；`run_in_background: true` 时交给 `JobManager` 后台运行并返回 `jobId`（不阻塞本步） |
| `job_output` | read | `job_id` | 读取后台作业当前输出快照；作业由 `JobManager` 持有，默认 `tools.jobs` 限 `maxJobs:16`、`maxOutputBytes:1048576`、`retentionMs:3600000` |
| `job_list` | read | `{}` | 列出当前进程内后台作业及状态 |
| `job_kill` | exec | `job_id` | 终止后台作业（按进程树清理），返回是否命中 |
| `http_fetch` | network | `url, method='GET', headers?, body?, timeout_ms?` | 限 http/https，返回 `status/ok/contentType/body/truncated` |
| `time_now` | read | `timezone?` | `Intl` 格式化本地时间、UTC 与中文星期 |
| `clipboard_read` | privacy | `{}` | Win `Get-Clipboard -Raw` / macOS `pbpaste` / Linux `wl-paste|xclip|xsel`；默认必须批准 |
| `clipboard_write` | write | `text` | Win 临时文件 + `SPA_CLIPBOARD_FILE` / macOS `pbcopy` / Linux `wl-copy|xclip|xsel` |
| `memory_search` | read | `query, k=5` | 调用 `memory.searchMemories()`，格式化 `[id] (kind, importance, score) content` |
| `memory_remember` | write | `content, kind?, importance?` | 默认 `memory.governance.mode === 'proposal'` 时走 `memory.proposeMemory()` 进入待确认队列（`{id, action:'proposed', status:'pending'}`）；`auto` 或关闭治理/开启 `explicitRemember` 时直接 `addMemory({..., source:'agent'})` |
| `memory_forget` | write | `id` | `memory.deleteMemory(id)` 硬删除 |
| `profile_set` | write | `key, value, importance?` | `memory.setProfile()`；空 `value` 删除 |
| `profile_patch` | write | 见 `src/tools/builtin.js` 与 [CONTRACTS.md](CONTRACTS.md) | 增量修改档案条目/分块（新增、更新、删除条目，避免整段覆盖） |
| `profile_get` | read | `{}` | `memory.listProfile()` 格式化 |
| `ingest_path` | write | `path, max_files=200` | 递归索引文本扩展名文件（≤512KB），1200 字符分块/150 重叠，写入 `kind:'document', source:'ingest', importance:0.35, tags:['ingest', relPath]`；上限 300 块、2000 文件 |
| `skill_list` | read | `{}` | 返回 `{skills:[{name, description, version, tags, ...}]}`（来自 `ctx.skills.list()`） |
| `skill_load` | read | `name` | 按名称加载 `~/.spa/skills/<name>/SKILL.md` 正文并递增 load 计数；不存在时抛 `技能不存在：<name>` |

`IGNORED_DIRS = {node_modules,.git,.svn,.hg,.next,__pycache__}`。

### 6.4.1 邮件读取（4 个只读工具，`src/tools/email.js` + `src/email/index.js`）

多账户只读 IMAP 引擎：`imapflow` 建连（`secure:true` 默认 993，`rejectUnauthorized` 默认 `true`，可配置 `mailbox`，默认 `INBOX`），`mailparser` 解析正文；只读访问（`BODY.PEEK`，不改变已读状态），不提供发信/删除/移动。`createEmailEngine({ ImapFlowClass, parseImpl, idleTimeoutMs })` 支持注入替身；连接按账户缓存并按空闲超时（默认 60s）断开，`closeAll()` 在服务关闭时调用。`listAllMessages` / `searchAllMessages` 并发读取全部账户，单账户失败只进入 `errors` 而不使整体失败。列表仅取头部与文本片段（单账户 256KB 源上限、摘要 240 字、列表/正文 20k 字截断），附件只输出元数据（数量上限 30）。凭据只经 `resolveAccountSecrets()` 解析（`env:VAR` / `${VAR}` / 字面量），`listAccounts()` 只返回 `configured` / `hasPassword` 等布尔标记，工具输出再做一次密钥字符串替换脱敏；邮件文本作为不可信外部数据，工具返回带 `note`。服务端 `/api/email/*` 路由用同一引擎，`/api/email/test` 连接测试返回 `{ok, message, mailboxes?}`。

依赖约定：除 Electron、E2EE 使用的 `@noble/*` 与这里的 `imapflow` / `mailparser`（`package.json` `dependencies`，仅邮件功能使用）外，其余运行时只使用 Node 内置模块。

### 6.4.2 桌面 / 浏览器操控与语音（可选）

- **桌面操控（`src/computer/index.js` + `native/macos/SPAComputer.swift`）**：默认关闭，仅当 `config.computer.enabled === true` 时 `registerComputerTools({registry, config, env, driver?})` 才会注册 13 个 `desktop_*` 工具（`source:'computer'`；含 `desktop_active_app` 与跨平台 `check_permissions`/`list_apps`，其余操作仍走 `ask` 审批）。新增 `computer.allowedApps` / `computer.blockedApps` 策略：`blockedApps` 优先拦截目标应用，`allowedApps` 非空时仅允许列出的应用；`desktop_screenshot` 默认写入工作区临时文件，拒绝工作区外路径。真实驱动 `createDesktopDriver` 在 macOS 上按需用 `swiftc` 编译 Swift 辅助程序（缓存到 `SPA_DESKTOP_CACHE` 或 `<home>/bin`），工具调用转成 kebab-case 子命令与位置参数；辅助程序基于 AXUIElement、CGEvent、CoreGraphics 实现权限检查/请求、截屏、应用列表/聚焦、鼠标/键盘、辅助功能树快照与元素点击/设值。测试机已编译并验证 `check-permissions`、`list-apps`；辅助功能/屏幕录制未授权时真实鼠标键盘与截屏操作需用户授权。`close()` 清理辅助程序。所有工具参数由 `ToolRegistry` 校验，危险操作走审批策略（默认 ask）。
- **浏览器操控（`src/browser/{cdp,tools}.js`）**：默认关闭，仅当 `config.browser.enabled === true` 时 `registerBrowserTools` 注册 12 个 `browser_*` 工具（`source:'browser'`；新增 `browser_wait`、`browser_scroll`、`browser_hover`、`browser_select`、`browser_history`，均走风险分级与审批）。`src/browser/cdp.js` 是零第三方依赖的 CDP 客户端（内置最小 WebSocket 实现），自动探测本机 Chrome/Chromium（或 `browser.executablePath` / `SPA_CHROME_PATH`），用临时 user-data-dir 启动，支持导航、DOM 可见文本与可交互元素快照（refs）、选择器/文本/ref 点击、输入与动作、按键、截图与关闭。管理器的 `close()` 在进程退出时终止浏览器并清理临时 profile；工具参数由 schema 校验。真实 Chrome 的启动/快照/导航由 `tests/browser.test.js` 冒烟覆盖（未安装 Chrome 时该用例跳过）。
- **语音服务（`src/voice/{index,session}.js`）**：`createVoiceService({config, env, ...})` 归一化 `voice` 配置，`status()` 返回 ASR/TTS 的引擎、模型是否配置、二进制是否可用；`transcribe({audio, mimeType})` 将音频写入临时文件，经 `ffmpeg` 转码为 16kHz 单声道 WAV 后调用 `whisper.cpp`（`whisper-cli`）输出文本；`synthesize({text})` 优先调用 `piper` 生成 WAV（可选 `voice` 参数；`tts.engine` 另支持 macOS 内置 `say` 的开源替代/本地回退，生成 AIFF 再转 WAV），清理临时文件并做超时/取消控制。未配置模型或缺少二进制/引擎时返回结构化错误，HTTP 层映射为 400/500/503，不泄露临时路径。`src/voice/session.js` 的 `VoiceSession` 封装转写→Agent 回答→语音合成闭环；Web 端通过 `/api/voice/status`、`/api/voice/transcribe`、`/api/voice/speak` 与 `src/web/voice.js` 的麦克风/朗读按钮接入（媒体权限仅对同源页面授予；`WEB_CSP` 允许 `media-src 'self' blob:`）；自动朗读支持按句分块流式读出的队列并可在用户再次开口或点击停止时立刻打断已排队音频。本机未安装 `whisper-cli`/`piper`/`ffmpeg` 与模型，未做真实麦克风语音端到端验证；`say` 真实合成 WAV 已由 `tests/voice.test.js` 覆盖（有 say 时），其余由注入 runner 覆盖命令构造、错误与清理。
- **本地 OpenAI Worker（`src/agents/local.js`）**：`LocalOpenAIAdapter` 通过 OpenAI 兼容 `/chat/completions` 驱动本地小参数模型，带 `read_file`/`list_files`/`write_file`/`run_command` 工具循环、`permissions`（默认 `write`，只读时禁止写入与命令）、`maxSteps`、`tokenBudget`（累计安全上限，不再截断单次回答）、`maxOutputTokens`（默认 16384）、`timeoutMs`（默认 600000）与 `commandTimeoutMs`；默认 `stream:true` 消费 SSE（content/reasoning_content/分片 tool_calls/末尾 usage），服务端返回 JSON 时自动回退；请求带 `x-muse-inference-timings: 1` 并在 `local_step` 事件记录 `durationMs`、`attempts`、`finishReason`、`timings`、逐 token 明细（含 `reasoningTokens`/`cachedTokens`）；429/5xx/网络错误指数退避重试（`maxRetries` 默认 2，`local_retry` 事件），按 `baseUrl` 进程内并发信号量（`maxConcurrent` 默认 3）排队；同一步只读工具并发执行并按原顺序回填结果，多次相同只读调用命中运行内缓存（写/命令即失效）；`finish_reason:'length'` 返回 `status:'truncated'`/`truncated:true`，最终回答不受预算失败影响，`costUsd:null` 交给调用方按 `pricing` 计算；返回标准化委派结果（含 provider/model/usage/durationMs）。默认关闭（`agents.local.enabled`），启用后以 `agent:"local"` 调用 `delegated_run`；不透传审批。`reasoningEffort` 仅显式配置时透传（默认不发送，保持模型默认行为）。顶层 `budget`（单次/每日 token 上限与告警阈值）与 `pricing`（每百万 token 单价）驱动 Agent 预算事件与 `usage_ledger` 账本，`/api/usage`、`/api/usage/ledger`、`/api/budget` 提供查询。

### 6.5 MCP 桥接与失败隔离

`src/mcp/client.js` 实现零依赖 stdio MCP 客户端（JSON-RPC 2.0 + 换行分隔 JSON）：

- `McpClient.connect()`：`spawn` 子进程后发 `initialize`（`protocolVersion:'2024-11-05'`, `clientInfo:{name:'spa',version:'0.1.0'}`），接受服务端协商的任意版本，随后发 `notifications/initialized`。`env` 合并 `process.env` 且支持 `env:VAR` 占位；Windows 对 `.cmd`/`.bat`/无扩展名命令经 `findWindowsExecutable()` 解析 `PATHEXT` 并以 `shell:true` + `windowsVerbatimArguments:true` 启动。
- `listTools()` 处理 `nextCursor` 分页（最多 100 页并检测重复 cursor）；`callTool(name,args)` 返回 `{content, isError, text, raw}`，`extractText()` 拼接 text 项、把图片转为 `[image: mime, N base64 chars]`、资源转 JSON。
- 服务端→客户端 `ping` 回 `{}`，未知请求回 JSON-RPC `-32601`；通知忽略。请求超时（`timeoutMs`，默认 30000；server 注入 `config.mcp.timeoutMs` 或 `config.tools.timeoutMs`）或子进程退出时 `_failPending()` 拒绝所有挂起请求。stdout 行缓冲上限 **4 MiB**，异常超长行触发错误并丢弃缓冲（防止子进程洪水耗尽内存，测试夹具 `tests/fixtures/mcp-flood-server.mjs`）；stderr 仅保留尾部 4096 字节，对外错误摘要截断至 1000 字，`McpError` 总长上限 2000 字，并经 `redactSecrets()` 清洗 `sk-*`、`Bearer` 令牌与 `api_key/token/password/secret/authorization` 赋值。
- `close()` 幂等：先 `stdin.end()`，Windows shell 启动的子进程用 `taskkill /pid <pid> /T /F` 杀进程树，再经宽限期/`SIGKILL` 兜底并 `_detachChild()`。
- `McpManager.connectAll()` 以 `Promise.all` 并行连接所有 `config.mcp.servers`，单服务器失败只记录到 `errors[name]`（截断 1000 字并经脱敏）并关闭该客户端，不影响其他服务器。子进程继承当前进程环境变量（`env:VAR` 占位从 `process.env` 展开），因此配置 MCP 服务器时应留意其中可读取的凭据；该继承行为与隔离边界见 [SECURITY.md](SECURITY.md)。
- `getToolDefs()` 命名 `sanitizeToolName('mcp__' + server + '__' + tool.name)`（非 `[A-Za-z0-9_-]` 替换为 `_`、总长 ≤64、冲突加 `_2` 后缀），固定 `risk:'network', source:'mcp'`，`parameters = inputSchema || {type:'object', properties:{}}`。`attach(registry, {override=false})` 跳过与已有工具重名；handler 调用 `client.callTool()`，`isError` 时抛错（由 `ToolRegistry` 转成 `{ok:false,error}`），否则返回 `res.text`。

### 6.6 多 Agent 委派与 DSH 外部 CLI 适配器

`src/agents/` 提供统一的子 Agent 适配器层（LoopForge 借鉴 Phase 1）：

- `AgentAdapterRegistry`（`src/agents/index.js`）：`register(adapter)` 校验 `id`（`^[a-z0-9_-]+$`）、`run` 函数与唯一性；`createAgentRegistry({config, env})` 注册 `DshAdapter`；`listAgents({config, env, registry})` 返回内置 `spa`（kind `internal`，始终可用）与各适配器 `describe()`。
- `DshAdapter`（`src/agents/dsh.js`）：参数 `--profile <profile> --json [--session-id <id>] --permission-mode <m> --approval-policy <p> [--add-dir <绝对路径>...] -`，prompt 经 stdin 写入；Windows 的 `.cmd`/`.bat` 经 `cmd.exe /d /s /c` 启动。stdout 按行解析 NDJSON：`session` → `agent_session`，`status` → `agent_status`，`text`/`thinking`/`tool_call`/`tool_result`/`error` 映射为同名 `agent_*` 事件（未知类型 → `agent_event`）；累计 `step_end.usage`，`step_start` 计步。仅 `exitCode === 0` 且收到 `final` 才返回 `status:'completed'`；否则 `status:'failed'` 并带 `error`（`dsh: ...` stderr 首行、`dsh 退出码 N`、`dsh 运行超时（Nms）` 或 `dsh 运行已取消`）。`final.text` 经 `redactAgentText` 脱敏后截断到 `maxOutputChars` 并置 `truncated`；无 `final` 时 summary 回退到已流式文本。超时/abort 时 Windows 用 `taskkill /pid <pid> /T /F`，POSIX 杀进程组。
- `registerDelegatedRunTool(...)`（`src/agents/tool.js`）：服务端与 CLI `openRuntime` 共用注册 `delegated_run`（risk `exec`，参数 `input` / `allowed_tools` / `max_steps` / `agent` / `session_id`）。`agent` 默认 `config.agents.default || 'spa'`，`session_id` 仅适用于外部适配器（传给 `spa` 会报错）；工具参数不能覆盖适配器的 `permissionMode` / `approvalPolicy` / `addDirs`。
- `delegateTask`（`src/core/delegator.js`）在 `agent !== 'spa'` 时走外部适配器分支，返回 `{adapter, workerSessionId:null, workerTaskId:null, summary, truncated, sessionId, steps, usage, verified:false, status, exitCode?, reason?, error?}`；内置 Worker 分支附加 `adapter:'spa'`。默认安全配置为 `permissionMode:'read-only'`、`approvalPolicy:'never'`；`SPA_DSH_BIN` 覆盖 `agents.dsh.command`。

---

## 7. 服务端与协议

`startServer(opts)`（`src/server/index.js`）返回 `{ url, port, host, close, config, memory, registry, skills, server }`（P1 起另装配后台作业 `JobManager`、审计/统计相关组件；`close()` 同时清理后台作业与活跃 run）。启动时装配 `MemoryStore` + `embedder` + `ToolRegistry` + 21 内置工具 + 4 个只读邮件工具（`createEmailTools({ config, env })`，失败只记日志不阻断启动）+ `SkillStore`（`config.skills.dir` 或 `<home>/skills`，启动时 best-effort 初始化索引）+ 可选 `McpManager` + `providerCache` + `voiceService = opts.voiceService || createVoiceService({config, env})`；当 `config.browser.enabled === true` / `config.computer.enabled === true` 时分别注册浏览器/桌面工具（可用 `opts.browserManager`、`opts.computerDriver` 注入替身；初始化失败只记日志不阻断启动）。`close()` 中止所有 activeRuns、等待 HTTP 关闭（1500ms 后 `closeAllConnections()`）、关闭 MCP、邮件引擎连接（`closeAll()`）、浏览器 manager（`close()`）、桌面 driver（`close()`）与 SQLite。除 `config.json` 外，`startServer` 还接受测试/嵌入选项 `port`、`host`、`silent`、`fetchImpl`、`approvalTimeoutMs`、`memory`、`mcpManager`、`skills`、`browserManager`、`computerDriver`、`voiceService`（用于注入替身）。

### 7.1 REST 端点表

P1 追加端点（完整字段以 [CONTRACTS.md](CONTRACTS.md) 与 `src/server/index.js` 为准）：`GET /api/audit`（`type`、`since`、`offset`、`limit`、`sessionId` 过滤，返回 `{entries, total, limit, offset, offsetExceeded?}`；`limit` 上限 500；保留上限与天数由 `config.audit` 控制，服务器启动时和每小时内部清理，没有 HTTP prune 端点）；`GET /api/stats`；`GET /api/tasks`、`POST /api/tasks`、`GET /api/tasks/:id`（恢复通过 CLI `spa task resume`，没有 HTTP resume/PATCH/DELETE）；`GET /api/jobs`（后台作业输出与终止通过 `job_output` / `job_kill` 工具，没有 HTTP 端点）；`GET /api/skills`；`GET /api/agents`（内置 `spa` 加各外部 CLI 适配器的 `describe()`，见 6.6 节）；`/m/` 与 `/m/*` 由 `src/mobile/` 提供静态 PWA（`/m` 重定向到 `/m/`）；`GET /api/memories` 支持 `asOf`、`cursor`、`limit`、`status`、`scope`；`GET /api/profile` 支持 `block` 并返回 `blocks`；`POST /api/chat` 可携带 `runId`（并发 run，超限返回 `TOO_MANY_RUNS`）与 `delegated_run`（委派子运行）。

P2 追加端点：`GET /api/features/config`（一次返回 `dreaming/proactive/relations/triggers` 四块配置）；`GET|PUT /api/features/config/:feature`（`feature ∈ dreaming|proactive|relations|triggers`，校验后原子写回 `config.json`，更新内存配置与对应调度器）；`POST /api/dream`（手动运行一次整理，返回 `{ok, ...result}`，并发时 409，缺 Provider 400）、`GET /api/dream/proposals?status=pending|applied|rejected|all&limit=`、`POST /api/dream/proposals/:id/apply|reject`；`POST /api/proactive/run`（手动扫描，返回 `{ok, ...result}`）、`GET /api/proactive/suggestions?status=pending|active|all&limit=`、`POST /api/proactive/suggestions/:id/confirm|reject`；`GET|POST /api/memories/:id/links`（列出/创建类型化链接）、`POST /api/memories/:id/evolve`（演化记忆）；`GET|POST /api/threads`、`GET /api/threads/:id/events?limit=` 与 `POST /api/threads/:id/events`（写入事件并按订阅/触发器执行 Fast/Slow Path）、`GET|POST /api/subscriptions`、`GET|POST /api/triggers`、`GET /api/triggers/dispatches`（派发记录；不会撞上 `/api/triggers/:id`）；`/api/threads/:id`、`/api/subscriptions/:id`、`/api/triggers/:id` 另支持 GET/PATCH/DELETE。具体请求/响应字段见 [CONTRACTS.md](CONTRACTS.md) 7.6 节。

| 方法 + 路径 | 请求 | 响应 |
|---|---|---|
| `GET /healthz` | — | `{ok:true, app:'spa', version:'0.1.0'}` |
| `GET /api/state` | — | `{app, version, workspace, provider:{name,model,type,baseUrl,error?}, providers:[{name,type,model,baseUrl,active,ready}], tools:[{name,risk,source}], memory, profile, ui:{hotkey,desktop:false}, mcp:{servers,errors}}` |
| `GET / POST /api/sessions` | POST `{title?, access?}` | `{sessions:[...]}`（limit 100，每项含 `access`）/ `{session}`；`access` 仅接受 `default`/`full`，否则 400 |
| `GET / PATCH / DELETE /api/sessions/:id` | PATCH `{title?, access?}`（至少一个） | `{session,messages,summary}` / `{session}` / `{ok:true}`；改标题保留 `access`，切换权限写 `session_access_changed` 审计；DELETE 会先中止该 session 的活跃 run |
| `POST /api/chat` | `{sessionId?, message, provider?, access?}` | `text/event-stream`（见 7.2），`message` 非空且 ≤100000 字，服务关闭中返回 503；`access` 对新建会话作为初始权限、对已有会话先更新再运行 |
| `POST /api/cancel` | `{runId}` | `{ok:true}`（命中并 abort）或 `{ok:false}`（未知 runId） |
| `POST /api/approvals/:id` | `{decision:'approve'|'deny', runId?}` | `{ok:true}`；未知/过期 404；`runId` 不符 404 |
| `GET / POST /api/memories` | GET `?q=&limit=&kind=&status=`；POST `{content,kind?,importance?}` | `{memories:[...]}`（q 走 `searchMemories`，否则 `listMemories`；`status=pending|active|rejected|superseded` 过滤）/ `{id,action,memory}`（提案模式下可能返回 `action:'proposed'`） |
| `POST /api/memories/:id/approve` | `{replaceIds?: string[]}` | `{ok:true, memory}`；批准待确认提案，可同时取代列出的旧记忆；不存在返回 404 `{error:'待确认记忆不存在'}` |
| `POST /api/memories/:id/reject` | `{reason?}` | `{memory}`；拒绝待确认提案并记录原因；不存在返回 404 |
| `DELETE /api/memories/:id` | — | `{ok:boolean}` |
| `GET / PUT /api/profile` | PUT `{key,value,importance?}` | `{profile:[...]}` / `{entry}`（空 value 删除） |
| `DELETE /api/profile/:key` | — | `{ok:boolean}` |
| `GET /api/tools` | — | `{tools: registry.list()}`（含 `description/parameters`） |
| `GET /api/audit` | `?limit=&sessionId=` | `{entries:[...]}`（按 id 倒序，limit 上限 500） |

静态服务：`serveStatic()` 仅 GET/HEAD，从 `src/web/` 提供 `index.html`/`app.js`/`styles.css`/`favicon.svg` 等；`/favicon.ico` 返回 204；非法百分号编码 400，`\0` 或 `realpath` 越界 403，设置 `x-content-type-options: nosniff`。所有 `/api/*` 的 POST/PATCH/PUT/DELETE 请求（包括空 body）必须带 `Content-Type: application/json`，否则 415；非 `HttpError` 的未预期异常统一回 500 `{error:'服务器内部错误'}`（细节只进服务端 stderr）；畸形 HTTP 语法由 `clientError` 返回 400。`/api/state` 返回的会话级 MCP 错误经 `sanitizeMcpError()` 截断至约 300 字并脱敏；`/healthz` 额外返回 `app`、`version`。

### 7.2 SSE 事件表

响应头：`content-type: text/event-stream; charset=utf-8`、`cache-control: no-cache, no-transform`、`connection: keep-alive`、`x-accel-buffering: no`；每条事件为 `data: <json>\n\n`。

| `type` | 字段 | 发出者 / 时机 |
|---|---|---|
| `run_start` | `{runId, sessionId, provider}` | server，流开始 |
| `session` | `{session}` | server，新建会话时，或本次 `/api/chat` 的 `access` 变更了已有会话权限时（`session.access` 为最新权限） |
| `memory_context` | `{memories:[{id,kind,content,score}]}` | Agent，检索并注入长期记忆后 |
| `step_start` / `step_end` | `{step}` | Agent，每步循环起止 |
| `text_delta` / `reasoning_delta` | `{delta}` | Agent，provider 文本/思考增量 |
| `tool_call` | `{id, name, arguments}` | Agent，执行工具前（arguments 为原始 JSON 字符串） |
| `approval_request` | `{approvalId, tool, args, risk}` | server `requestApproval()`，仅非 read 且需人工决策时 |
| `tool_result` | `{id, name, ok, output?, error?, durationMs}` | Agent，工具返回后 |
| `usage` | `{inputTokens, outputTokens, totalTokens}` | Agent，provider 给出 usage 时累加发出 |
| `memory_saved` | `{memories:[{id,content,kind}], profile:[{key,value}]}` | Agent，自动抽取有新增（`proposal` 模式下为待确认提案）时 |
| `task_verification` | `{taskId, verified, reasons, attempt}` | Agent，收尾核验未通过（将自动修复重试）或最终核验结果确定时 |
| `task_stalled` | `{taskId, tool, signature, count}` | Agent，同一工具同参数连续调用达到 `task.stallThreshold` 次、即将中止运行时 |
| `compaction` | `{summary}` | Agent，滚动摘要更新时 |
| `done` | `{sessionId, answer, usage, taskId, task, verification}` | server，`agent.run()` 正常返回并写 `audit(type:'chat')` 后；`task` 为任务状态/证据摘要，`verification` 为最终核验结果 |
| `cancelled` | `{runId}` | server，abort 路径 |
| `error` | `{message, code?}` | server，异常路径（先写 `audit(type:'run_error')`） |

流总是在 `done`/`cancelled`/`error` 之一后 `res.end()`。Web 端 `src/web/app.js` 的 `streamChat()` 用 `fetch().body.getReader()` + `TextDecoder('utf-8',{stream:true})` 按 `\n\n` 切帧、`data:` 提取并 `JSON.parse`；`handleEvent()` 用 `state.streamToken` 防止过期 run 回调污染界面；`text_delta` 通过 `requestAnimationFrame` 合并渲染，`renderMarkdown()` 先 `esc()` 转义再构造 HTML，链接仅允许 `http:`/`https:`。

### 7.3 审批与取消状态机

```mermaid
stateDiagram-v2
  [*] --> Running: POST /api/chat 创建 runId/AbortController
  Running --> Running: text_delta / tool_result (read 或 allow)
  Running --> PendingApproval: requestApproval 生成 approvalId + 180s 定时器
  PendingApproval --> Running: POST /api/approvals/:id approve
  PendingApproval --> Running: deny / 超时 / abort 均自动 deny
  Running --> Done: agent.run 返回，audit(chat)，done
  Running --> Cancelled: POST /api/cancel 或 SSE close，abortRun，cancelled
  Running --> Error: 异常，audit(run_error)，error
  Done --> [*]
  Cancelled --> [*]
  Error --> [*]
```

`requestApproval()` 的 pending 对象存 `{tool,args,risk,resolve}`，`findApproval()` 遍历 `activeRuns` 定位；`abortRun()` 中止 controller 并 resolve 所有 pending 为 `'deny'`。`POST /api/approvals/:id` 接受 `approve|approved|true` 与 `deny|denied|false`；若请求体携带 `runId` 会校验归属，否则仅凭 `approvalId` 生效。

### 7.4 安全校验

- **loopback / DNS-rebinding 防护**：仅当 `host` 为 loopback（`127.0.0.1`/`localhost`/`::1`）时检查 `Host` 头；Host 缺失或主机名非 loopback 返回 403 `{error:'仅允许本机访问'}`。
- **精确同源 Origin**：浏览器带上 `Origin` 时，必须可解析为 `http:`（无 userinfo/path/query/hash）、hostname 为 loopback，且 `u.host` 与 `Host` 头逐字（大小写不敏感）相同；`Origin: null`、https、跨端口 loopback 与任何跨源一律 403 `{error:'不允许跨源访问'}`。没有 `Origin` 的非浏览器客户端（curl/本机脚本）仍可访问，因此防护目标是浏览器跨源/DNS rebinding，而非本机进程隔离。
- **Fetch Metadata**：`Sec-Fetch-Site: cross-site`，或 `same-site` 但无匹配 Origin，返回 403 `{error:'不允许跨站访问'}`。
- **Content-Type 强制**：`POST/PATCH/PUT/DELETE` 的 `/api/*` 必须带 JSON `Content-Type`（允许带 charset 等参数），否则 415 `{error:'请求必须使用 application/json'}`。这阻止 HTML 表单与 `text/plain` 等 CORS 简单请求直接改状态；DELETE 也不例外。
- **请求体限制**：`MAX_BODY_BYTES = 2 * 1024 * 1024`，超限 413；必须是 JSON 对象（空体视作 `{}`），非法 JSON 400，非法 URL 编码 400。
- **错误处理**：4xx 使用明确的 `HttpError` 文案，未预期异常为 500 泛化文案；所有响应 `x-content-type-options: nosniff`，错误响应带 `cache-control: no-store`。
- **明确不做的**：没有认证 token、CSRF token 或权限分离；任意本机进程、任意已打开的 loopback 页面如果通过 Web UI 自身逻辑，仍可调用 API 与审批。审计日志记录完整工具参数与用户消息且不脱敏。完整边界见 [SECURITY.md](SECURITY.md)。

---

## 8. 桌面端

`desktop/main.cjs`（CJS，根包为 ESM）与 `desktop/preload.cjs`；`package.json` `"desktop": "electron desktop/main.cjs"`，`src/cli.js cmdDesktop` 通过 `createRequire(import.meta.url)('electron')` 找到可执行文件并 spawn `desktop/main.cjs`（`--smoke` 会设置 `SPA_SMOKE=1`）。

**独立 macOS App（`npm run build:app`）**：`scripts/build-app.mjs` 复用 `node_modules/electron/dist/Electron.app`，复制为 `dist/SPA.app` 后改名为 `SPA`、Bundle ID `com.spa.desktop`、图标由 `desktop/main.cjs` 的托盘图标生成；`Contents/Resources/app` 只包含 `package.json`（补 `main: "desktop/main.cjs"`）、`LICENSE`、`desktop/`、`src/` 与 `package-lock.json` 中标记为生产依赖的顶层包（当前 31 个，`imapflow`/`mailparser` 等；不含 Electron/devDependencies）。`Contents/MacOS/Electron` 改名为 `SPA.bin`，入口 `Contents/MacOS/SPA` 是 `#!/bin/sh` 启动脚本，先 `unset ELECTRON_RUN_AS_NODE` 再 `exec SPA.bin "$@"`——DSH/Electron 系终端会导出 `ELECTRON_RUN_AS_NODE=1`，`open` 继承该变量会让 Electron 以纯 Node 模式静默退出，启动脚本规避了这一点，使 App 从访达、聚焦或外部终端启动都独立运行。最后 `codesign --force --deep --sign -` 做 ad-hoc 签名（未公证，仅本机使用）；`tests/app_bundle.test.js` 验证生产依赖筛选、载荷暂存与脚本静态接线。`dist/` 被 `.gitignore` 忽略，不随仓库分发二进制。

### 8.1 主进程生命周期

1. 模块加载时，非 smoke 模式调用 `app.requestSingleInstanceLock()`；未获锁则 `app.quit()`，已运行实例收到 `second-instance` 时 `showWindow()`。
2. `app.whenReady()` → `boot()`：`loadConfigAndHome()` 动态 `import('../src/config.js')` 读取 `ui` 配置并 `ensureHome()`；`registerIPC()`；`startLocalServer()` 动态 `import('../src/server/index.js')` 并调用 `startServer({home, host:'127.0.0.1', port:0, silent:true})`；`createWindow()` → `createTray()` → `registerGlobalShortcut()`。
3. `BrowserWindow`：`frame:false, show:false, skipTaskbar:true, alwaysOnTop:ui.alwaysOnTop, backgroundColor:'#0b0f14'`，尺寸 `ui.width/height`（默认 620×780，最小 420×560），`webPreferences: { preload, contextIsolation:true, nodeIntegration:false, sandbox:true }`；加载 `${serverUrl}/?desktop=1`。渲染进程仅对本地回环来源授予 `media`（麦克风）权限；独立 App 的 Info.plist 声明 `NSMicrophoneUsageDescription`，打包载荷包含 `native/`。
4. 导航安全：`setWindowOpenHandler()` 仅允许通过 `openExternalSafe()`（`/^https?:\/\//i`）打开外部链接并 deny 窗口创建；`will-navigate` 仅放行 `origin === localOrigin` 的 http(s) URL，其余阻止后转外部浏览器。
5. 窗口行为：`ready-to-show` 显示并聚焦；`blur` 在 `ui.hideOnBlur && !pinned` 且非 smoke/退出中时 `hideWindow()`；`close` 在未退出时 `event.preventDefault()` + `hideWindow()`；macOS `ready-to-show` 与 `boot()` 均调用 `app.dock?.hide?.()`，`activate` 事件显示/重建窗口。
6. 系统托盘：`TRAY_ICON_DATA_URL` 内嵌 32×32 base64 PNG（`nativeImage.createFromDataURL`），tooltip「SPA · 超级个人智能体」；菜单「显示 / 隐藏 SPA」「新会话 / 呼出 (<hotkey>)」「退出 SPA」，单击图标切换窗口；macOS 额外 `tray.setIgnoreDoubleClickEvents(true)`。
7. 全局热键：`config.ui.hotkey` 默认 `CommandOrControl+Shift+Space`，`globalShortcut.register()` 切换窗口；注册失败仅 `warn`，不阻断托盘兜底；smoke 模式跳过注册。
8. 置顶与 IPC：`ipcMain.handle('spa:get-info')` 返回 `{version, platform, hotkey, alwaysOnTop: win.isAlwaysOnTop()}`；`ipcMain.on('spa:hide')`、`ipcMain.handle('spa:toggle-pin')`、`ipcMain.on('spa:quit')`。`togglePin()` 切换 `pinned` 并 `win.setAlwaysOnTop(pinned || ui.alwaysOnTop)`，macOS 置顶时同时 `setVisibleOnAllWorkspaces(pinned, {visibleOnFullScreen:pinned})`。
9. 退出清理：`before-quit` 置 `isQuitting=true`；`will-quit` `preventDefault()` 后 `cleanup()`（注销快捷键、销毁托盘与窗口、3s 超时内 `await server.close()`）再 `app.exit(0)`；`window-all-closed` 在未退出时不做处理，维持托盘常驻。

### 8.2 preload 边界

`desktop/preload.cjs` 仅通过 `contextBridge.exposeInMainWorld('spaDesktop', ...)` 暴露 `{ isDesktop:true, platform, hide(), togglePin(), quit(), getInfo() }`，不暴露 `ipcRenderer`、`fs` 或任意 Channel 调用。`src/web/app.js` `setupDesktop()` 检测 `?desktop=1 || window.spaDesktop?.isDesktop` 以启用紧凑桌面栏（`-webkit-app-region: drag`，按钮 `no-drag`），通过 `window.spaDesktop` 调隐藏/置顶并从 `getInfo()` 获取平台与热键提示。

### 8.3 SPA_SMOKE 与未验证项

`process.env.SPA_SMOKE` 为真时：跳过单实例锁与全局热键；`did-finish-load` 打印 `SPA_DESKTOP_READY <url>`，1200ms 后 `app.quit()`（exit 0）；`did-fail-load` 或 `loadURL` 失败 `app.exit(1)`；另有 20s `smokeBackstop` 防止挂起。

**验证状态与平台差异**：本机（Windows 11、Node v24.15.0、Electron 45）已实测通过：`npm run desktop` 启动流程、`SPA_SMOKE=1`（打印 `SPA_DESKTOP_READY` 后 1200ms 内退出 0，`desktop/main.cjs` 修复为正确传入 `process.env` 给 `resolveHome()`），以及 `npm run test:ui` 的真实 Electron 渲染进程 e2e（mock 模型经 SSE 触发 `fs_write`，画面出现审批卡片，点击批准后落盘并完成回答，最终零控制台错误；截图见 `docs/assets/ui-*.png`）。`ui.alwaysOnTop` 初始值已与 `pinned` 状态同步。**尚未自动化或未实测**：全局快捷键 `CommandOrControl+Shift+Space` 的真实按键呼出、系统托盘点击与菜单、失焦自动隐藏、图钉切换的实际可见效果（`SPA_SMOKE` 按设计跳过单实例锁与热键注册）；macOS 全局快捷键辅助功能权限、托盘模板图标、`setVisibleOnAllWorkspaces` 与 Linux 桌面环境均未在真机验证。快捷键注册失败时按设计仅告警并降级为托盘/Web 访问。详见 [UI_SMOKE.md](UI_SMOKE.md) 与 `desktop/README.md`。

---

## 9. 配置参考

`src/config.js`：`loadConfig({home, env})` = `defaultConfig()` ← `<home>/config.json`（`deepMerge`，数组/基本类型整体替换）← 环境变量覆盖，再补运行时字段。`ensureHome()` 创建目录并仅在不存在时用 mode `0o600` 写默认 `config.json`；在 POSIX 上把 home、data、workspace 以 `0o700` 创建（已存在目录会在初始化时收紧权限），`config.json` 若非仅属主可读写则尝试 `chmod 0600`（失败仅告警）；`MemoryStore` 对 `spa.db` 及 `-wal`/`-shm` 做同样的 `0600` 尽力收紧。Windows 上 mode 被忽略，依赖用户目录 ACL。`VERSION = '0.1.0'`；`APP_NAME = 'SPA'`。

| 配置路径 | 默认值 | 含义 |
|---|---|---|
| 环境变量 `SPA_HOME` | `~/.spa` | `resolveHome()` 决定的数据根目录；`<home>/config.json`、`data/spa.db`、`workspace/` |
| 环境变量 `SPA_PROVIDER` | — | 覆盖 `config.provider` |
| 环境变量 `SPA_WORKSPACE` | — | 覆盖 `config.agent.workspace` 与 `config.tools.workspace`；相对路径按 `home` 解析 |
| `server.host` / `server.port` | `127.0.0.1` / `8765` | `startServer()` 默认监听地址与端口（`0` 随机端口） |
| `provider` | `'ollama'` | 默认 provider 名称；`getProviderConfig()` 校验其存在 |
| `providers` | `ollama`(qwen3:8b, `http://127.0.0.1:11434/v1`)、`openai`(gpt-4.1-mini, `env:OPENAI_API_KEY`)、`anthropic`(claude-sonnet-4-5, `env:ANTHROPIC_API_KEY`) | 每个条目 `{type, baseUrl, model, apiKey}`；`type` 为 `openai-compatible` 或 `anthropic`；`apiKey` 支持 `env:VAR` / `${VAR}` / 字面量；`listProviders().ready` 对 Anthropic 要求有 key，对 OpenAI-compatible 允许本地 URL 无 key |
| `context.maxChars` | `48000` | `compactIfNeeded()` 触发压缩的字符阈值 |
| `context.keepRecentMessages` | `10` | 压缩时至少保留的近期消息数（下限 2） |
| `context.maxSteps` | `24` | `Agent.run()` 单轮最大步数，超出抛 `MAX_STEPS` |
| `context.maxTokens` / `temperature` | `2048` / `0.4` | 主模型每次请求参数 |
| `context.requestTimeoutMs` | `180000` | CLI/Server 注入 `BaseProvider` 的请求超时 |
| `memory.autoExtract` | `true` | 回答后是否自动 `extractMemories`（`false` 跳过） |
| `memory.governance.mode` | `'proposal'` | 抽取记忆的治理模式：`proposal` 进入待确认队列（Web / CLI `memory pending|approve|reject`）；`auto` 直接写入；`off` 不生成提案 |
| `memory.governance.conflictThreshold` / `defaultConfidence` | `0.78` / `0.6` | 提案与已有记忆的冲突判定阈值 / 默认置信度 |
| `memory.topK` / `maxInjectChars` | `6` / `4500` | 检索条数与注入 system prompt 的字符预算（每条额外计 40 字） |
| `memory.dedupeThreshold` / `linkThreshold` | `0.92` / `0.55` | 同 kind 去重合并阈值 / 自动建 `similar` 链接阈值（最多 3 条） |
| `memory.halfLifeDays` | `30` | 检索公式 `recency = 0.5 ** (ageDays / halfLifeDays)` 的半衰期 |
| `embedding.provider` / `dims` | `'hashed'` / `384` | `'hashed'`（离线特征哈希）或 `'openai-compatible'` |
| `embedding.baseUrl` / `model` / `apiKey` | `''` / `''` / `''` | `openai-compatible` 嵌入端点参数；`apiKey` 支持 `env:VAR` |
| `tools.approval` | `'ask'` | `allow` / `deny` / `ask` |
| `tools.allow` / `tools.deny` | `[]` / `[]` | 按工具名放行/拒绝；`deny` 优先于 `allow` 与 read 自动放行 |
| `tools.timeoutMs` / `maxOutputChars` | `30000` / `12000` | 单次工具执行超时与输出截断阈值 |
| `tools.allowOutsideWorkspace` / `tools.workspace` | `false` / `''` | 路径越界策略与工作区；实际有效工作区写入 `config.agent.workspace` 与 `config.tools.workspace` |
| `tools.hooks` | `{preToolUse:[], postToolUse:[], stop:[]}` | 确定性钩子列表（工具前/后与收尾阶段；详见 [CONTRACTS.md](CONTRACTS.md) 5 节） |
| `tools.denyRules` | `[]` | 显式拒绝规则，优先级高于 `allow`，不可被审批绕过 |
| `tools.jobs` | `{maxJobs:16, maxOutputBytes:1048576, retentionMs:3600000}` | 后台作业上限与保留策略 |
| `context.maxParallelToolCalls` | `4` | 单步可并行执行的只读工具批上限 |
| `memory.layers` | 分块档案/证据检索配置（以 `src/config.js` 为准） | 分块记忆层配置 |
| `memory.relations` | `{enabled:true, autoLink:true, defaultRelation:'similar', allowed:['similar','supports','contradicts','causes','refines'], minWeight:0.55}` | 类型化记忆关系开关、自动 `similar` 链接、允许的关系集合与链接权重下限 |
| `memory.dreaming` | `{enabled:false, intervalMs:21600000, idleAfterMs:1800000, maxSessions:10, maxMessagesPerSession:20, maxMemories:100, maxProposals:10, requireConfirmation:true}` | 离线 Dreaming 整理：默认关闭、仅在 `spa serve` 进程内定时；提案默认需确认 |
| `agent.proactive` | `{enabled:false, intervalMs:300000, confidenceThreshold:0.75, maxCandidates:5, maxContextChars:6000, requireConfirmation:true}` | 主动扫描：只生成待确认 `proactive` 提案，不自动执行工具；默认关闭 |
| `triggers` | `{enabled:false, maxThreads:50, maxEventsPerThread:200, allowSlowPath:true}` | Thread/Subscribe/Trigger 分发；默认关闭；Slow Path 可独立关闭 |
| `watchdog` | `{enabled:false, stallMs:120000, intervalMs:5000}` | 进程内看门狗自纠错：停滞超过 `stallMs` 中止当前 run 并记录 `watchdog_stop`；默认关闭 |
| `audit` | `{maxEntries:5000, retentionDays:30}` | 审计日志保留上限；启动时与每小时内部清理默认使用 |
| `remote` | `{enabled:false, mode:'relay', room:'', psk:'', relayUrl:'', hostKeyPath:'', devices:[], direct:{host:'127.0.0.1', port:8443, cert:'', key:'', allowedHosts:[]}, limits:{maxClients:8, maxMessageBytes:262144, ratePerSec:60}}` | 远程 E2EE 网关（直连/中转）配置；`enabled` 默认关闭；`direct.cert`/`key` 为用户自带 TLS 证书（不自动生成）；详见 [SECURITY.md](SECURITY.md) |
| `mcp.servers` | `{}` | `{ "<name>": { command, args, env, cwd, timeoutMs } }`；`env` 支持 `env:VAR` |
| `mcp.timeoutMs` | 未设（运行时回落 `tools.timeoutMs` 或 30000） | MCP 请求超时 |
| `agents` | `{default:'spa', dsh:{enabled:true, command:'dsh', profile:'headless', permissionMode:'read-only', approvalPolicy:'never', addDirs:[], timeoutMs:600000, maxOutputChars:12000}}` | 多 Agent 委派适配器：`agents.default` 为 `delegated_run` 默认适配器；`agents.dsh` 配置 DSH headless 适配器（`SPA_DSH_BIN` 覆盖 `command`）；`permissionMode`/`approvalPolicy` 不能经工具参数覆盖 |
| `ui.hotkey` / `alwaysOnTop` / `hideOnBlur` | `CommandOrControl+Shift+Space` / `true` / `true` | 桌面端全局热键、置顶、失焦隐藏 |
| `ui.width` / `ui.height` | `620` / `780` | 桌面窗口尺寸（最小 420×560） |
| `agent.name` / `agent.workspace` | `'SPA'` / `''` | system prompt 中的名称与有效工作区目录（默认 `<home>/workspace`） |
| `task.verification` / `task.reflection` | `true` / `true` | 收尾任务核验开关 / 失败时记录反思开关 |
| `task.stallThreshold` / `task.maxRepairAttempts` / `task.maxEvidence` | `3` / `1` / `200` | 同一工具同参数重复多少次判定停滞 / 核验未通过后的自动修复重试次数 / 任务持久化的证据条数上限 |
| `skills.dir` | `''`（默认 `<home>/skills`） | 可执行技能库目录；目录下每个子目录含一个 `SKILL.md` |
| `computer` | `{enabled:false, helperPath:'', timeoutMs:30000, allowedApps:[], blockedApps:[]}` | 可选桌面操控；启用后在 macOS 按需编译 `native/macos/SPAComputer.swift` 并缓存（`SPA_DESKTOP_CACHE` 或 `~/.spa/bin`）；注册 13 个 `desktop_*` 工具；应用白/黑名单与工作区截图边界 |
| `browser` | `{enabled:false, headless:true, executablePath:'', userDataDir:'', chromeArgs:[], timeoutMs:30000}` | 可选浏览器操控；经 CDP 驱动本机 Chrome/Chromium（`SPA_CHROME_PATH` 可覆盖可执行文件）；注册 12 个 `browser_*` 工具 |
| `voice` | `{enabled:true, language:'zh', asr:{engine:'whisper.cpp', binary:'whisper-cli', model:'', ffmpeg:'ffmpeg', timeoutMs:120000}, tts:{engine:'piper', binary:'piper', model:'', voice:'', timeoutMs:120000}}` | 语音转写/合成；ASR 需 whisper.cpp/ffmpeg 与 `asr.model`，TTS 用 piper 与 `tts.model` 或 macOS `say` 本地合成；Web 支持分块朗读与打断
| `agents.local` / `budget` / `pricing` | `{enabled:false, baseUrl:'http://127.0.0.1:8000/v1', model:'glimmer_1_5', maxSteps:8, tokenBudget:65536, maxOutputTokens:16384, timeoutMs:600000, stream:true, maxConcurrent:3, maxRetries:2, retryBaseDelayMs:500, idleTimeoutMs:60000, reasoningEffort:'', permissions:'write', ...}` / `{maxTotalTokensPerRun:0, maxTotalTokensPerDay:0, warnAtPercent:80}` / `{}` | 本地 OpenAI 兼容 Worker（默认关闭）、单次/每日 token 预算与告警、按 provider/model 的每百万 token 单价（USD） |

运行时派生字段：`config.home`、`config.dataDir`（`<home>/data`）、`config.dbPath`（`<home>/data/spa.db`）、`config.agent.workspace`、`config.tools.workspace`。`startServer()` 额外支持不在 `config.json` 中的选项：`approvalTimeoutMs`（默认 180000）、`fetchImpl`、`silent`。

---

## 10. 测试策略与质量现状

### 10.1 测试矩阵

全部测试使用 `node:test` + `node:assert/strict`，临时目录在 `os.tmpdir()`，provider/MCP/HTTP 用本地 mock，无真实外网与 API key。

| 文件 | 用例数 | 覆盖点 |
|---|---:|---|
| `tests/config.test.js` | 9 | `SPA_HOME`、`ensureHome` 不覆盖、POSIX 目录 `0700`/配置 `0600`（非 POSIX 跳过 1）、deepMerge、env 覆盖、错误 JSON/非对象、`resolveSecret`、`getProviderConfig`、`listProviders` 不泄露 key |
| `tests/memory.test.js` | 11 | 会话/消息/seq/JSON 往返/摘要/级联删除、`addMemory` 去重合并、`updateMemory`/`deleteMemory`、自动与显式链接及深度遍历、中英混合与短查询检索、importance/recency/access/supersede、profile 排序与文本、audit/exportData/close、embedder 失败兜底、LIKE 与 unicode61 FTS 回退、POSIX 数据库文件 `0600`（非 POSIX 跳过 1） |
| `tests/memory_extras.test.js` | 10 | hashed 嵌入确定性/归一化/中文相似度、openai-compatible 嵌入 env key/index 排序/500 错误、每次请求重新解析 env 密钥、HTTP 与抛出错误脱敏、`extractMemories` 严格 JSON/围栏与 6 条上限/坏 JSON 不抛、`summarizeMessages` 长度与回退 |
| `tests/providers.test.js` | 18 | `resolveApiKey`、类型别名分发、OpenAI 跨块 SSE/注释/CRLF/`[DONE]`/usage、reasoning、分片与并行 tool_calls、非流式兜底、消息映射、429 `Retry-After`、503 重试耗尽、400 脱敏、abort/timeout、Anthropic 文本+thinking+tool_use、stop_reason、非流式与 `/v1`、每次调用解析 env、SSE 帧解析器 |
| `tests/tools.test.js` | 18 | `RISK_LEVELS`（含 `privacy`）、fs CRUD、路径越界与 `allowOutsideWorkspace`、approve/allow/deny/allow/deny 列表、参数校验不执行 handler、输出截断与异常、timeout/abort、`shell_exec` 跨平台与超时、子进程树清理、`http_fetch` 本地服务、`time_now`、记忆包装器、`clipboard_read` 隐私审批与剪贴板（不可用则跳过）、`ingest_path` 分块与单文件/取消后停止写入、Windows ADS 冒号路径拒绝 |
| `tests/mcp.test.js` | 11 | `connect/listTools/callTool`、`isError` 与 text/image/resource 提取、分页、ping/未知请求、子进程退出与超时、manager 命名/失败隔离/attach、64 字符清洗、close/closeAll 幂等、Windows `.cmd`（非 Win 跳过）、stdout 4MiB 洪水上限、stderr 密钥脱敏与截断；夹具 `tests/fixtures/fake-mcp-server.mjs`、`mcp-flood-server.mjs` |
| `tests/agent.test.js` | 15 | `buildSystemPrompt` 定界注入、定界符逃逸转义（profile/记忆/摘要 3 项）、普通流与历史持久化、记忆上下文注入、工具循环、未知工具/非法参数回灌、写工具审批拒绝与放行、`MAX_STEPS`、流中取消保存部分文本、工具阶段取消补齐结果、provider 错误一致性、自动抽取与 `memory_saved`、compaction 与滚动摘要、空输入与 `makeCompleter` |
| `tests/cli.test.js` | 13 | `--help/--version`、`init` 不覆盖配置、`tools`、`memory`/`profile` 子命令、`ask` 流式回答与 `--yes` 工具写入、`sessions list/show`、`doctor`、管道 stdin 非交互 `chat`、布尔参数不会吞掉问题文本（回归）、审批参数截断（长参数显式警告）、`ingest` 仅对 `ingest_path` 提权 |
| `tests/access.test.js` | 7 | 对话权限（Default Access / Full Access）：`sessions.access` 持久化与旧库迁移、完全权限仅在 ask 环节放行且不越过 deny 列表/denyRules/preToolUse deny/approval deny/工作区边界、`Agent` 每次运行读取会话权限、委派 Worker 继承父会话权限、REST 会话 API 校验与 `session_access_changed` 审计、`/api/chat` 全权限免审批与切回默认权限后恢复审批、CLI `sessions access` 与 `sessions show/list` 权限显示 |
| `tests/p1_tools.test.js` | 以最新实测为准 | P1 工具：`job_*` 后台作业、`shell_exec run_in_background`、`profile_patch`、`parallelSafe` 并行批、`hooks`（pre/post/stop）、`denyRules`、`approval_decision` 审计 |
| `tests/p1_memory.test.js` | 以最新实测为准 | 分块档案、`supersededBy`/时效、`asOf`、游标分页、统计、审计过滤/清理、`profilePatch`、`extractMemories` 操作类型 |
| `tests/p1_agent.test.js` | 以最新实测为准 | 多 run 并发、`Agent.start()/stop()`、`runId`、Router/Worker 委派、看门狗 `WATCHDOG_STOP` 与 `watchdog_stop` 审计、并行工具批 |
| `tests/p1_server.test.js` | 以最新实测为准 | 新 REST 端点（audit 过滤、stats、tasks 创建/列表/详情、jobs 列表、skills 列表、`/m/`、memories asOf/cursor、profile blocks）、审计内部清理、`delegated_run`、`runId` 并发、SSE 新事件 |
| `tests/p1_remote.test.js` | 以最新实测为准 | E2EE 协议（P-256 ECDH/ECDSA、HKDF、AES-256-GCM 帧、序号防重放、握手/错误码）、邀请解析、设备授权、网关 RPC、直连 Host/Origin 校验、中转只转发 |
| `tests/p1_mobile.test.js` | 以最新实测为准 | `/m/` 静态 PWA 与 `src/mobile/` 模块（协议/应用逻辑） |
| `tests/p1_mobile_app.test.js` | 以最新实测为准 | `mobile/` uni-app 应用相关断言 |
| `tests/message-queue.test.js` | 5 | Web/移动端消息队列（按会话/标签 FIFO、去空白、移除、移动与清空）以及两端「生成中排队 + 结束后自动 flush」的接线断言（`src/web/app.js`、`src/mobile/app.js`、`message-queue.js` 与 `#composer-queue`） |
| `tests/memory_relations.test.js` | 13 | S13 类型化关系校验/upsert/审计、旧 `related` 兼容、解除链接、入/出链接列表、`getMemory` 带链接、按 relation 过滤遍历、`evolveMemory` 演化与审计、自动链接配置（defaultRelation/allowed/minWeight/autoLink） |
| `tests/dreaming.test.js` | 12 | S10 表创建、提案校验与过滤、配置数量上限、围栏/嵌入 JSON 解析、`merge/close/insight/link/supersede` 应用、拒绝、待确认排序与过滤、目标记忆删除后拒绝、模型输出异常处理 |
| `tests/proactive.test.js` | 10 | S4 配置默认值/别名/夹取、模型候选过滤与阈值边界、`maxCandidates`、待确认 `proactive` 提案与审计、不自动批准/不修改活跃记忆、去重、上下文截断、异常/取消 |
| `tests/triggers.test.js` | 17 | S2 配置、JSON 条件匹配、模板渲染、五张表 CRUD/校验、事件入线程、Fast Path 触发与订阅、Slow Path 异步运行/错误/跳过、审计、级联删除、线程与事件上限 |
| `tests/p2_server.test.js` | 11 | 四块功能配置 GET/PUT 校验与原子持久化、Dreaming/Proactive 路由与确认/拒绝（mock LLM）、记忆关系/演化路由、Thread/订阅/触发器 CRUD 与事件分发、Slow Path 成功/失败/跳过、调度器 arm/re-arm/clear 与 409 并发保护 |
| `tests/p2_web.test.js` | 14 | Web「智能功能」面板导航/结构/元素 id/事件绑定/接口方法覆盖、渲染转义与防御式数组处理、JSON 解析错误、加载函数异常处理、纯函数行为、`node --check` |
| `tests/p1_relay.test.js` | 以最新实测为准 | `src/relay/server.js` 中转：房间/角色配对、只转发密文、限速、TLS 要求、`/m` 静态 |
| `tests/server.test.js` | 12 | health/state/tools/sessions CRUD/静态 UI、完整工具调用 SSE 审批流、只读免审批与拒绝写盘、cancel、memory/profile CRUD 与校验、自动抽取、provider 错误转 SSE `error`、严格 Origin（null/跨端口/跨站）、JSON Content-Type 强制、非法百分号编码 400、未预期异常泛化 500、`/api/state` MCP 错误脱敏截断 |
| `tests/email.test.js` | 5 | 邮件引擎（注入假 `ImapFlow` 与解析器）：默认配置/密钥解析与掩码、多账户列表归一化与单账户失败隔离、`getMessage`/`search`/`testAccount`/连接缓存与 `closeAll`、`createEmailTools` 定义与只读执行（含脱敏）、默认导出函数绑定 |
| `tests/system_prompt.test.js` | 4 | `defaultConfig`/`loadConfig` 暴露 `agent.systemPrompt`；`buildSystemPrompt` 在安全边界后定界追加并转义；`/api/system-prompt` GET/PUT 持久化、状态即时更新与输入校验；Agent 下一轮生效无需重启 |
| `tests/skills.test.js` | 16 | `SkillStore` 初始化、frontmatter/tag 解析、缺失 frontmatter 回退、list/get/load 计数、create/update/remove、非法名称与路径穿越拒绝、importFrom 文件/目录/名称清洗、usage 持久化与损坏容错、符号链接/junction 逃逸防护、`parseSkillMarkdown` |
| `tests/agents.test.js` | 23 | `agents` 配置默认值与对象校验；`DshAdapter.buildArgs`（profile/`--json`/`session-id`/`--add-dir`/非法 `permissionMode`/`approvalPolicy`/相对 addDirs/控制字符 sessionId 抛错）；`redactAgentText`；`describe()` 可用/不可用/禁用/`SPA_DSH_BIN`；用 fake 可执行文件离线跑 NDJSON 事件流、usage 累计、steps、argv/stdin/cwd、错误退出与 stderr 脱敏、exit 0 无 final、坏行忽略、`maxOutputChars` 截断、超时与 abort 进程树终止；`AgentAdapterRegistry` 校验；`listAgents`；`delegateTask` 的 `agent:'DSH'` 归一化结果、`session_id` 转发、未知适配器与空 input 错误；`delegated_run` 参数 schema 与 handler 转发/校验；服务端 `GET /api/agents` 与 `/api/tools` 中 `delegated_run` 参数；CLI `spa agents` 与 `--help` |
| `tests/features.test.js` | 6 | 记忆提案/批准/冲突替换/拒绝；Agent `fs_write` 任务核验通过；Shell 非零退出码触发自动修复后仍 `TASK_UNVERIFIED`；重复工具调用停滞检测 `STALLED` + `task_stalled`；系统提示列出技能、`skill_load` 注入正文与使用计数；服务端提案列表/批准/拒绝路由与 404 |
| `tests/desktop.test.js` | 9 | 桌面驱动：默认关闭不注册；配置启用后注册 13 个 `desktop_*` 工具及风险；`check_permissions`/`list_apps` 豁免平台限制、其余操作在非 macOS 明确报不支持；`allowedApps`/`blockedApps` 策略（blocked 优先、allowed 非空白名单、空目标拒绝）；`active_app` 与参数校验；工作区截图路径边界；kebab-case 参数转发与 driver 映射；runChild 协议与超时；Swift 辅助程序编译缓存/协议解析 |
| `tests/browser.test.js` | 9 | 浏览器工具与 CDP：默认关闭不注册；配置启用注册 12 个 `browser_*` 与风险；新增 wait/scroll/hover/select/history 参数与行为、截图路径边界在工作区内；参数校验/必填；CDP 消息编号与事件解析、最小 WebSocket 帧编解码、管理器会话生命周期与 close 清理；工具 handler 转发与错误传播；真实 Chrome 启动/导航/快照/关闭冒烟（Chrome 不存在则跳过） |
| `tests/voice.test.js` | 13 | 语音服务：配置归一化与默认值、enabled=false 报错、状态可用性/原因；whisper.cpp 命令参数与 ffmpeg 转码、piper 合成 WAV 与 voice、`say` 引擎命令参数与真实 macOS 合成 WAV（有 say 时）、临时文件清理、超时/取消/非零退出/缺二进制/模型错误与错误码；VoiceSession 转写—合成流程与空文本处理 |
| `tests/voice_ui.test.js` | 4 | Web 语音控件静态接线（麦克风/朗读按钮、`src/web/voice.js`、CSP `media-src`）、`cleanSpeechText` 清理思考块/代码/URL/空白、朗读截断与错误降级、按句分块流式朗读队列与再次开口打断 |
| `tests/multimodal.test.js` | 4 | 语音 REST（status/transcribe/speak 参数校验、base64/大小、引擎错误映射 503/500、返回音频与脱敏）；默认关闭时桌面/浏览器工具不注册；显式启用时经注入 manager/driver 注册 25 个工具（13 桌面 + 12 浏览器）并走审批策略；服务端注入 voiceService 替身 |
| `tests/local_worker.test.js` | 10 | `LocalOpenAIAdapter`：默认关闭、mock 工具循环与结果归一化、权限与 token 预算/步数、SSE 流式与 usage/timings 记录、流式 tool_call 分片拼接、429/5xx 重试与永久错误、按端点并发排队、只读工具并行/读缓存与写失效、`length` 截断与超预算最终回答；真实 Muse 可选冒烟 |
| `tests/budget_usage.test.js` | 5 | 预算与账本：`normalizeBudget`/`computeCostUsd`/`evaluateBudget`、SQLite `usage_ledger` 记录/过滤/汇总、Agent 预算告警/超限停止并落账、`/api/usage` 汇总与 `/api/usage` 日预算进度、`/api/usage/ledger` 与 `/api/budget` REST |

### 10.2 运行结果与命令

在 Windows 11 + Node `v26.13.0` 上实测（多 Agent 适配器 Phase 1 增量）：`npm test`（`node --test --test-concurrency=4`）→ **378 tests, 376 pass, 0 fail, 2 skipped**（跳过项为 POSIX 专用的权限断言），约 19s；`npm run verify` 静态自检与测试全部通过（需确保仓库内没有未跟踪的临时目录，例如 `.tmp/` 会被静态扫描计入）。此前 P2 基线为 355 项（353 通过、2 跳过），P1 基线为 276 项（274 通过、2 跳过），v0.1.0 基线为 117 项。`npm run test:ui`（真实 Electron 渲染进程 + mock SSE + 审批点击）通过；`npm run demo` 与 `npm run demo:serve` 正常；`node --check` 覆盖 `desktop/main.cjs`、`desktop/preload.cjs`、`src/web/app.js` 与 `scripts/ui-smoke*.cjs`。测试全部离线、使用本地 mock 服务器与临时目录。

在 macOS arm64 + Node `v24.24.0` 上实测（独立 App 打包增量）：修复 `tests/agents.test.js` 的 `samePath` 为 `fs.realpathSync.native` 规范化后，`npm test` → **381 tests, 379 pass, 0 fail, 2 skipped**（跳过项为 Windows 专用断言），`npm run verify` 静态自检与测试全部通过；`npm run build:app` 生成 `dist/SPA.app`（约 265 MB），`SPA_SMOKE=1 dist/SPA.app/Contents/MacOS/SPA` 在继承 `ELECTRON_RUN_AS_NODE=1` 的环境下仍输出 `SPA_DESKTOP_READY` 并退出 0；`open -n dist/SPA.app` 启动后常驻并监听随机 `127.0.0.1` 端口。

在 macOS arm64 + Node `v24.24.0` 上实测（多端操控与语音增量）：`npm test` → **435 tests, 432 pass, 0 fail, 2 skipped**（跳过项为平台专用断言；真实 Chrome 冒烟与 macOS `say` 合成通过），`npm run verify` 静态自检与测试全部通过；`SPAComputer.swift` 经 `swiftc` 编译成功，`check-permissions` 返回 `{ok:true, accessibility:false, screenRecording:false}`、`list-apps` 返回应用列表（测试机未授予辅助功能/屏幕录制权限，因此未实测真实鼠标键盘/AX 操控与截屏）；`tests/browser.test.js` 启动真实 Chrome 完成导航/快照/关闭；本地 `LocalOpenAIAdapter` 经 Muse 端点完成只读工具冒烟；`whisper-cli`/`piper`/`ffmpeg` 与模型本机未安装，语音引擎调用仅由注入 runner 与 `say` 实测验证，未做真实麦克风语音端到端验证。

### 10.3 已知限制

- **本地认证缺失（历史）**：本地 HTTP 服务靠 loopback Host、精确同源 Origin、Fetch Metadata 与 JSON Content-Type 阻止浏览器跨源/DNS rebinding；P1 起远程访问必须经 E2EE 网关（设备配对 + 邀请校验 + 只转发密文的中转），但本机进程仍可直接调用 loopback `/api/*`，本地接口没有 token 认证。
- **run 与审批不跨进程持久**：`activeRuns` 仅存内存；服务重启会中止进行中的 run，无法恢复未完成工具调用。
- **多 run 并发（P1）**：`Agent` 支持同一实例多个活跃 run（`start()` 返回 `runId`），服务端以 `runId` 关联审批与取消，超并发由服务层拒绝（`TOO_MANY_RUNS`）；Web UI 在运行中切换会话会先取消当前运行，运行中继续发送则进入当前会话的消息队列（`src/web/message-queue.js`），当前运行结束后自动发送下一条；移动 PWA 每个标签页同样有独立队列，且新发送前会清掉上一轮 `runId`，迟到的旧运行 `run.finished`/`run.error` 不会误结束新运行。
- **提示词注入与敏感信息过滤是缓解而非绝对隔离**：定界符转义与规则声明降低直接注入风险，自动抽取在 `proposal` 模式下把对话内容放入待确认队列、批准后才写入（`auto` 模式直接写入）；`EXTRACT_SYSTEM`/`SUMMARY_SYSTEM` 对凭据只有提示词级禁止；P1 起审计记录 `approval_decision` 与 `watchdog_stop` 等事件并支持保留裁剪，但审计参数仍为明文存储。
- **嵌入为词法特征哈希**：`hashed` 不是语义模型，同义但字面不同的记忆召回能力有限；切换 `embedding.provider` 后需重建 `memories.embedding` 才能保证向量兼容。
- **工具并行（P1）**：只读且 `parallelSafe` 的工具调用可成批并行（上限 `context.maxParallelToolCalls`，默认 4）；写/exec/审批类仍逐个串行。
- **push 通道与 P2 定时器**：P1 远程网关使用 WebSocket 推送事件（`chat.event`/`run.finished`/`run.error`）；P2 起 `spa serve` 进程内新增 Dreaming 与 Proactive 的 `setInterval` 定时器（默认关闭，`unref()`，`close()` 清理），进程退出即停止且不跨重启恢复进行中的派发；Proactive 只写入待确认提案、不自动执行工具，SSE `proactive_suggestion` 推送尚未实现（Web 通过手动刷新/操作）；Trigger 的 Slow Path 通过后台 `Agent` 运行，不跨重启恢复。
- **P2 数据与边界**：`memory.relations` 默认开启（保持旧自动 `similar` 链接兼容；旧的 `'related'` 关系仍可读写但不产生新审计）；`memory.dreaming`、`agent.proactive`、`triggers` 默认关闭；Dreaming/Proactive 需要可用模型 Provider，配置与运行均可由 `/api/features/config` 与 Web「智能功能」面板操作，但 Web 面板只有静态/纯函数测试，未做真实浏览器点击端到端验证；`closed` 记忆状态不参与默认活跃列表。
- **历史加载有上限**：`MemoryStore.getMessages()` 默认最多 200 条，超长会话需依赖滚动摘要与 compaction；P1 起链接扩展已接入证据检索/主循环。
- **平台验证不均**：Windows 11 已实测 CLI/服务端/真实 Electron；P1 移动端 H5 仅构建成功，iOS/HarmonyOS/Android 原生未真机构建，真实远程模型/真机网络未测；macOS arm64 已实测自动化测试、独立 App 打包与启动，Linux 只做代码路径级兼容（POSIX 权限/进程组测试在非 Windows 才运行），全局热键、托盘点击、失焦隐藏在真机桌面仍未自动化验证；真实远程 LLM API 未用密钥测试（OpenAI 兼容与 Anthropic 协议用本地 mock 验证）。
- **外部工具与 MCP**：MCP 子进程继承整个环境变量，会读取其中凭据；MCP 输出只限制缓冲（4 MiB stdout 行），单次返回文本本身未设独立上限；工具与 MCP 结果进入模型上下文前只有输出截断（`tools.maxOutputChars`）。
- **孤儿进程残余**：`shell_exec` 超时/取消会终止进程树，但若命令在后台启动分离进程并在 shell 返回后继续存活，当前未用 Windows Job Object 约束；这属于已记录残余风险。
- **桌面 / 浏览器操控与语音边界**：`computer.*` 与 `browser.*` 默认关闭，需在 `config.json` 显式启用；桌面驱动目前仅实现 macOS Swift 辅助程序（依赖 Xcode Command Line Tools 的 `swiftc`），其他平台返回不支持；真实鼠标键盘、AX 操作与截屏依赖用户授予辅助功能与屏幕录制权限，测试机未授权故未实测；浏览器工具启动的本机 Chrome 与临时 profile 受工具审批控制，但页面内容/截图可能含敏感信息（`privacy` 风险仍需确认）；语音 ASR 需自行安装开源 `whisper.cpp`、`ffmpeg` 与模型，TTS 可用 `piper` 模型或 macOS 内置 `say`；默认配置下 `whisper-cli` 未安装故 `available:false`，本机未做真实麦克风语音端到端验证；浏览器与桌面工具在启用后进入模型工具列表，未经启用不会暴露；本地 OpenAI Worker 为文本工具循环（无流式增量、无审批透传），依赖本机 OpenAI 兼容模型端点。

---

## 11. 设计决策记录（ADR 风格）

### ADR-01：零第三方运行时依赖
- **状态**：已实施。
- **依据**：`package.json` 仅 `devDependencies.electron`；`src/memory/index.js` 用 `node:sqlite DatabaseSync`，SSE 解析（`src/providers/common.js:parseSSEFrames`、`src/web/app.js:streamChat`）手写增量解码，MCP 用 `node:child_process` 直接实现 JSON-RPC。
- **理由**：本地优先的个人数据场景要求安装面小、无构建步骤、无供应链更新负担；Node >= 22.13 已内建 SQLite 与 fetch，足以覆盖核心能力。代价是 SSE 分帧、FTS 回退、Windows 进程树清理都需自行维护。

### ADR-02：SQLite + hashed embedding 兜底
- **状态**：已实施。
- **依据**：`MemoryStore` WAL + `memories_fts` + `fallbackEmbedding()` + `createEmbedder()` 默认 `'hashed'`。
- **理由**：默认 Ollama 可能不提供嵌入模型，且用户可能完全离线；特征哈希保证「装好即用」且确定性、无网络。`_embedOne()` 在自定义嵌入失败时静默回退到词法向量，优先保障记忆不丢。代价是语义召回弱于真实 embedding；`searchMemories()` 用 `0.45` 权重的词法分与 FTS/BM25 信号补足中文与专有名词匹配。

### ADR-03：本地 HTTP + SSE 而非 WebSocket
- **状态**：已实施。
- **依据**：`src/server/index.js` 单 `http.createServer` 同时服务 REST、静态文件与 `POST /api/chat` 的 SSE；`src/web/app.js:streamChat()` 用 `fetch().body.getReader()`。
- **理由**：对话是单向模型流 + 少量客户端控制请求（审批/取消），SSE 足够；`POST` 传消息避免 URL 长度限制，且 GET `/api/*` 与静态资源可共用简单路由；浏览器端无需额外协议握手库，Electron 内嵌同一 URL。取消/审批通过独立 REST 端点 + `AbortController` 实现，而非双向长连接。代价是无法服务器主动推送（主动任务/S4 若落地需另增通道）。

### ADR-04：Electron 全局热键 + 托盘悬浮窗
- **状态**：已实施。
- **依据**：`desktop/main.cjs` `globalShortcut.register(config.ui.hotkey)`、`Tray`、`hideOnBlur`、`skipTaskbar`、`setWindowOpenHandler` 与 `will-navigate` 白名单、preload `contextBridge` 最小 API。
- **理由**：系统级助手需要在任意应用中呼出，同时不抢任务栏与焦点；`hideOnBlur` + 置顶 + 托盘保证「随叫随到、不用即隐」；关闭窗口仅隐藏、由托盘显式退出，避免误关服务。`contextIsolation/nodeIntegration:false/sandbox:true` 把渲染层限制在 `window.spaDesktop` 五项能力内。

### ADR-05：非只读工具默认 `ask` 审批，`privacy` 单列风险级
- **状态**：已实施（`config.tools.approval = 'ask'`）；`privacy` 风险级为安全审计后的加固项。
- **依据**：`ToolRegistry._checkApproval()` 决策顺序与 `server` 的 `approval_request` / `POST /api/approvals/:id` / 180s 自动拒绝；`RISK_LEVELS = ['read','write','exec','privacy','network']`，`clipboard_read` 为 `privacy`。
- **理由**：`fs_write`、`shell_exec`、`http_fetch`、`clipboard_write` 可修改本机文件或发起网络请求，`clipboard_read` 可能读取密码、验证码、令牌并发送给模型供应商；这些副作用不可逆或涉及隐私，因此默认都需用户批准，只读工具免打扰。`tools.allow`、`tools.allowOutsideWorkspace` 与 CLI `--yes` 是显式的用户授权，可让可信场景提效（包括放行 `privacy`）；`deny` 始终优先。审批提示对超长参数显式警告截断（CLI 上限 8000 字符，Web 折叠查看）。超时默认拒绝（fail-closed），符合最小意外原则。

### ADR-06：以 `spa.db` 为唯一持久状态、run 态留在进程内
- **状态**：已实施。
- **依据**：`MemoryStore` 全量表与 `activeRuns` 内存 Map。
- **理由**：v0.1.0 是同步单轮请求-响应模型，消息先落库再进循环，模型流/工具结果实时回写，因此崩溃时对话历史与审计可追溯，而进行中的取消语义由 `AbortController` 即时完成。代价是重启不能续跑，也是路线图 S7 的改进点。

---

## 12. 扩展指南与路线图映射

### 12.1 扩展步骤

| 扩展点 | 步骤 |
|---|---|
| **新增内置工具** | 在 `src/tools/builtin.js` `createBuiltinTools()` 数组追加 `{name, description, parameters: JSON Schema, risk, handler: async (args, ctx) => ...}`；路径访问用 `resolveSafePath()`，子进程用 `runChild()`，长耗时尊重 `ctx.signal`；在 `tests/tools.test.js` 补参数校验、越界、审批与超时用例。无需改 `ToolRegistry`（`src/server/index.js` 与 `src/cli.js` 均通过 `createBuiltinTools()` 自动加载）。 |
| **新增 Provider** | 见[§5.3](#53-重试超时abort-与密钥)：子类继承 `BaseProvider`，实现 `chatStream` + `parseResponse`，在 `src/providers/index.js` `createProvider()` 登记 `type`，在 `src/config.js` `defaultConfig().providers` 增默认条目，补 `tests/providers.test.js` 本地 mock 用例。 |
| **新增 MCP server** | 在 `<home>/config.json` 的 `mcp.servers` 增加 `{ "<name>": { command, args, env, cwd, timeoutMs } }`；`startServer()` / `cmdChat` 启动时自动 `connectAll()` + `attach(registry)`，工具以 `mcp__<name>__<tool>` 暴露；故障见 `/api/state.mcp.errors`。无需改代码。若需新传输或资源/提示词能力，改 `src/mcp/client.js`（对应 S20）。 |
| **新增记忆 kind** | 在 `src/memory/index.js` `VALID_KINDS` 与 `src/tools/builtin.js` `memory_remember` 的 `enum` 增加取值；若允许自动抽取，同步更新 `src/memory/consolidation.js` `ALLOWED_KINDS` 与 `EXTRACT_SYSTEM`；前端标签在 `src/web/app.js` `KIND_LABELS` 增加中文名。`memoryStats().byKind` 会自动包含新 kind。 |

### 12.2 路线图映射（research S1–S22）

`docs/research/super-agent-ideas.md` §1–§4 描述的「连续/高效/主动/持久」「Router/Worker」「事件驱动」「Dreaming/Skills/Hooks」是 v2+ 方向。v1 **已落地的理念主干**：单会话 ReAct 循环与工具观测（ReAct）、分层上下文（Core≈`profile` ≤4000 字、Recall≈`sessions/messages/session_summaries`、Archival≈`memories` `kind:'document'`）、四信号混合打分中的 relevance/importance/recency/usage（Generative Agents / MemGPT）、去重与相似链接（Mem0 / A-MEM 雏形）、每轮反思抽取（Reflexion 雏形）、标准化工具接口与审批护栏（MCP 2024-11-05 / Anthropic 工具原则）、系统级入口（Open Interpreter 式悬浮框）。

| # | 建议项 | 当前状态 | 代码证据 / 缺口 |
|---|---|---|---|
| S1 | Router/Worker 双层 | 已实现 | `delegated_run` 委派独立会话 Worker（默认只读工具、禁止递归、返回摘要），多 run 并发 |
| S2 | Thread/Trigger Fast/Slow Path | 已实现（默认关闭） | `src/core/triggers.js` 五张表 + Fast/Slow 分发；Server 路由与 Web 面板；Slow Path 异步 `run_agent`；见 §10.1 `triggers.test.js` |
| S3 | Inline & Spill + 链式召回 | 已实现 | 上下文超预算保留 ID+摘要并提示续读；`getLinkedMemories(depth)`、REST `nextCursor`/`linkedIds`；`memory_search` 工具仅 query/k |
| S4 | 投机执行 / 受控主动 | 已实现（仅提案，默认关闭） | `src/core/proactive.js` 高置信候选→待确认 `proactive` 提案 + 审计；不自动批准/不执行工具；SSE `proactive_suggestion` 未实现 |
| S5 | 异步 `start()`/`stop()` 全双工 | 已实现 | `Agent.start()/stop(runId)`、`runId` 并发、`job_*` 后台作业工具、消息队列；见 P1 测试 |
| S6 | 输出按信道定制 | 未实现 | 统一渲染；`?desktop=1` 仅调整 UI 紧凑度，system prompt 不含渠道策略 |
| S7 | 存算分离 / 状态外置 | 部分实现 | `spa.db` 为唯一持久状态且 loop 与 workspace 同机；run 态在内存，不可重建 |
| S8 | 外部 Watchdog | 已实现（进程内） | 连续重复工具调用停滞检测 + `Watchdog` 无进展中止、`watchdog_stop` 审计；非独立进程 |
| S9 | Core / Recall / Archival 三分 | 已实现 | 分块 `profile`（human/persona/active_task/general）+ `memoryStats()` 注入 + `profile_patch` |
| S10 | 离线 Dreaming / Sleep-time | 已实现（手动/定时，默认关闭） | `src/memory/dreaming.js` 对照会话/活跃记忆生成待确认提案 `dream_proposals`，`apply`/`reject` 写审计；Server 路由与调度器、Web 面板 |
| S11 | 情景/语义/程序记忆分层 | 部分实现 | `kind` 已含 `event/fact/procedure/insight`，无层映射与分类权重 |
| S12 | 写入时 importance + 反思触发 | 部分实现 | JSON 抽取含 `importance` 且参与检索（0.15）；无 1–10 打分与累计阈值触发反思 |
| S13 | 记忆链接演化与类型化关系 | 已实现 | `VALID_RELATIONS`（similar/supports/contradicts/causes/refines）、`unlinkMemories`、`listMemoryLinks`、`getMemory({includeLinks})`、`getLinkedMemories(relation)`、`evolveMemory` + 审计；旧 `related` 兼容 |
| S14 | 事实冲突与时序有效性 | 已实现 | 提案治理（`proposal`/`auto`/`off`）+ 待确认队列、`replaceIds`、`validFrom`/`validTo`/`supersededReason`、`asOf` 检索、抽取 `add/update/invalidate/supersede` |
| S15 | 四信号检索 | 部分实现 | 向量 + 词法/FTS + recency + usage + importance；无实体/时间意图信号 |
| S16 | 可执行技能库与自编译 | 部分实现 | 新增：`SkillStore`、`~/.spa/skills/<name>/SKILL.md`、`skill_list` / `skill_load` 渐进披露、使用统计、CLI `skills` 管理；无轨迹自动编译候选技能与人工准入/版本演进 |
| S17 | 失败反思与自修正闭环 | 已实现 | 任务核验（写操作/Shell 退出码证据）、自动修复重试、`TASK_UNVERIFIED`、任务持久化与恢复、只读工具失败反思 `insight`（`reflection_step`） |
| S18 | 确定性 Hooks | 已实现 | `tools.hooks`（preToolUse/postToolUse/stop）与 `tools.denyRules`，审批决策审计 |
| S19 | 并行安全工具调用 | 已实现 | `parallelSafe` 只读工具成批并行（`context.maxParallelToolCalls`，默认 4），写/exec 作为屏障 |
| S20 | MCP 规范演进与能力扩展 | 部分实现 | stdio JSON-RPC `2024-11-05`、`tools/list`（含分页）、`tools/call`、`ping`；无 resources/prompts、2026-07-28 规范与 HTTP 传输，MCP 工具统一 `risk:'network'` |
| S21 | 系统级助手操作规范 | 部分实现 | 全局热键/托盘/失焦隐藏/置顶/剪贴板安全传参已落地；系统通知、全局暂停、diff 预览、`AGENTS.md` 自动加载未实现 |
| S22 | 可观测性与评测闭环 | 已实现（不含 benchmark） | 固定审计类型、`/api/audit` 过滤、`/api/stats` 汇总、保留策略；run/token/审批为进程内统计；无 benchmark |

---

## 附录 A：契约/注释与实现差异

以下以**当前代码**为准，只记录仍存在的契约细化/实现细节，不再列出已修复缺陷。安全审计发现的问题及其修复、回归测试与残余风险见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。

| 主题 | 接口文档/直觉表述 | 当前实现细节 |
|---|---|---|
| 记忆词法召回 | 「FTS5 优先，短查询或失败时回退 LIKE/词重叠」 | `src/memory/index.js` 的 `lexicalScore()` 对每个查询都用 JS 子串/词前缀/CJK n-gram 加权；FTS5 `bm25` 与其他候选只贡献 `+0.05 * clamp01(ftsSignal)` 的加分。FTS 表初始化失败时自动退化到 LIKE/词重叠。 |
| `updateMemory` 的向量刷新 | 「内容变更时重算 embedding」 | 同步先写入 `fallbackEmbedding(content)` 保持方法同步，再用 fire-and-forget Promise 调用注入的 embedder 刷新；失败不影响调用方。 |
| 密钥占位符 | 「`env:VAR`」 | `config.js` 的 `resolveSecret()` 与 `embeddings.js` 支持 `env:VAR`、`${VAR}` 与字面量；`providers/common.js` 的 `resolveApiKey()` 只解析 `env:VAR`（provider 配置在 `getProviderConfig()` 阶段已预解析 `${VAR}`）。嵌入与 MCP 每次请求重新读取 env。 |
| Provider 重试 | 「可重试错误」 | HTTP 429/500/502/503/529 与网络错误最多重试 2 次（仅在未产生任何流式输出前）；Anthropic 流内 `error` 事件中 `eventError()` 只把 429/500/529 标为 retryable，但流内 `ProviderError` 实际直接抛出、不再重试。OpenAI 兼容请求默认带 `stream_options:{include_usage:true}`，可用 `streamUsage:false` 关闭。Anthropic `stop_sequence`/`pause_turn` 映射为 `'stop'`。 |
| MCP handler 返回值 | 「返回 `{ok, output}`」 | `McpManager.getToolDefs()` 的 handler 直接返回 `res.text`，`isError` 时抛错，最终由 `ToolRegistry.execute()` 归一为 `{ok:false,error}`；`McpManager.errors` 是普通对象，值为经脱敏/截断的错误字符串。 |
| `POST /api/cancel` | 取消运行 | 命中返回 `{ok:true}`，未知 `runId` 返回 `{ok:false}`（仍 200）。审批 `decision` 另接受 `approved`/`denied`/布尔值。 |
| 审批归属 | 「其他 run 不能批准」 | 只有请求体显式带 `runId` 时才校验归属；未认证的本机请求只要知道挂起 `approvalId` 即可批准。`approvalTimeoutMs` 是 `startServer` 选项（默认 180000），不在 `config.json` 中。 |
| `/api/*` 细节 | REST 端点表 | `/api/state` 额外返回 `mcp:{servers,errors}`、`provider.error` 与会话级 MCP 错误（脱敏截断）；`/healthz` 返回 `app,version`；`/api/sessions` GET 固定 limit 100；`/api/memories` GET 支持 `kind` 与 `status`，新增 `POST /api/memories/:id/approve`（可带 `replaceIds`）与 `/reject`（`reason`）；`/api/audit` 支持 `sessionId`、limit 上限 500；`startServer` 还接受测试注入的 `memory`/`mcpManager`/`skills`。 |
| 审计内容 | 「安全审计」 | `tool_call` 审计记录完整 `args`（不脱敏）；服务端另有 `chat`、`run_error` 两类审计；不记录审批决策事件；`src/core/agent.js` 的 `userId` 变量是遗留死代码（`void userId`）。 |
| 测试与脚本 | — | `npm test` 运行全部 38 个测试文件（共 435 个用例；macOS 实测 432 通过、2 项平台专用用例跳过、0 失败；含 Linux/macOS 上 `NODE_TLS_REJECT_UNAUTHORIZED=0` 会让 `tests/p1_remote.test.js` 的 TLS 拒绝断言失效，属环境因素）；`tests/app_bundle.test.js` 覆盖独立 App 打包的依赖筛选、载荷复制与启动脚本；`tests/desktop.test.js`、`tests/browser.test.js`、`tests/voice.test.js`、`tests/voice_ui.test.js`、`tests/multimodal.test.js` 覆盖可选桌面/浏览器工具、语音服务与 REST/Web 接线；`scripts/verify.mjs` 先做静态自检（必需文件、脚本引用、CLI 入口/版本、语法、API 路由、相对链接、截图、泄漏扫描）再运行完整测试；`npm run test:ui` 运行真实 Electron 冒烟（需要本机 Electron 二进制与图形会话）。 |

**P1 未验证边界**：iOS / HarmonyOS / Android 原生包未做真机构建与安装；H5 仅构建成功（`mobile/dist/build/h5`），未做真实浏览器交互验收；远程模型与真机网络（公网 wss、真实证书、跨网络中转）未测试；`mobile/` 的 uni-app 构建依赖 devDependencies 与 H5 构建产物，不代表移动端原生可用性。详见 [ROADMAP.md](ROADMAP.md)。
