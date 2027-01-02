# SPA — 模块接口契约（v0.1.0）

这份文档描述 **Super Personal Agent (SPA)** 各模块之间稳定的接口与不变量。它是实现、测试与二次开发的参考；与安全策略相关的细节以 [SECURITY.md](SECURITY.md) 和 [SECURITY_REVIEW.md](SECURITY_REVIEW.md) 为准，整体结构与设计决策见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 0. 产品与模块地图

SPA 是 local-first、memory-native 的个人智能体：在可插拔 LLM（Ollama / 任意 OpenAI 兼容端点 / Anthropic）之上运行 Agentic Loop，通过分层记忆跨会话记住用户，在审批策略下调用内置工具与 MCP 工具，并能从 CLI、浏览器与系统级悬浮窗（Electron：全局热键 + 托盘）使用。所有个人数据保存在本机 SQLite 数据库，只发送给你配置的模型服务商。

| 模块 | 位置 | 职责 |
|---|---|---|
| 配置 | `src/config.js` | 目录/默认配置、`config.json`、密钥占位符解析 |
| 记忆 | `src/memory/{index,embeddings,consolidation}.js` | SQLite 存储（会话、消息、记忆、画像、链接、审计）、向量/词法混合检索、反思抽取与摘要 |
| 模型 | `src/providers/{index,common,openai,anthropic}.js` | 流式对话、工具调用、重试与错误归一 |
| 工具 | `src/tools/{index,builtin,hooks,jobs,email}.js`、`src/skills/index.js`、`src/email/index.js` | 工具注册表、审批策略、参数校验、超时/截断、21 个内置工具（含后台作业与 profile_patch）、4 个只读邮件工具（`createEmailTools`）与多账户 IMAP 引擎（`src/email/index.js`，`imapflow` + `mailparser`）、Hooks/denyRules、可执行技能库（`SkillStore`） |
| 桌面 / 浏览器 / 语音 | `src/computer/index.js`、`native/macos/SPAComputer.swift`、`src/browser/{cdp,tools}.js`、`src/voice/{index,session}.js`、`src/web/voice.js` | 可选桌面操控（macOS Swift 辅助程序，13 个 `desktop_*` 工具，默认关闭，支持应用允许/阻止策略）；可选浏览器操控（零依赖 CDP 客户端驱动本机 Chrome，12 个 `browser_*` 工具，默认关闭）；语音转写/合成服务与 Web 语音按钮/流式分块朗读（本机开源引擎 `whisper.cpp`/`ffmpeg`/`piper`，TTS 另支持 macOS 内置 `say`，经 REST 暴露） |
| 远程与移动端 | `src/remote/*`、`src/relay/server.js`、`src/mobile/*`、`mobile/` | E2EE 网关（P-256 ECDH/ECDSA + HKDF + AES-256-GCM）、直连 WSS / 中转 Relay、WebSocket 协议、移动 PWA 与 uni-app 跨端 App（HarmonyOS Next / iOS / Android / H5） |
| P1 核心 | `src/core/{delegator,watchdog}.js`、`src/memory/layers.js`、`src/server/{audit,stats}.js` | Router/Worker 委派、停滞看门狗、分层档案（human/persona/active_task/general）、审计与统计 |
| MCP | `src/mcp/client.js` | 零依赖 stdio MCP 客户端与管理器 |
| 核心 | `src/core/agent.js` | Agentic Loop、系统提示、记忆注入、审批桥、会话持久化、压缩、自动提取 |
| 服务 | `src/server/index.js` | 本地 HTTP + SSE API、静态资源、run/审批编排 |
| Web UI | `src/web/{index.html,styles.css,app.js,message-queue.js,favicon.svg}` | 无构建、无 CDN 的中文 SPA（`app.js` 为 ES module） |
| 桌面 | `desktop/{main.cjs,preload.cjs}`、`scripts/build-app.mjs` | Electron 无边框悬浮窗、热键、托盘、失焦隐藏；`npm run build:app` 打包独立 macOS 应用 `dist/SPA.app` |
| CLI | `src/cli.js` | `init / ask / chat / serve / doctor / memory / profile / sessions / tools / ingest / mcp / desktop` 等命令 |

## 1. 全局约定

- 运行时：Node.js >= 22.13（开发与验证使用 Node 24.15），ESM，无构建步骤。
- 核心本地运行时只使用 `node:` 内置模块（`node:sqlite`、`node:test`、全局 `fetch` 等）。`devDependencies` 含 Electron 桌面壳，以及远程 E2EE 使用的 `@noble/ciphers`、`@noble/curves`、`@noble/hashes`（v2.x）；移动端 `mobile/` 另有自己的依赖树（uni-app + Vue 3，见 `mobile/package.json`），根运行时不会加载它。
- 跨平台目标：Windows 10/11 与 macOS；Linux 在合理范围内支持。路径与 shell 调用按 `process.platform` 分支。
- 测试：`node:test` + `node:assert/strict`，通过 `npm test` 运行。测试必须自洽（临时目录、本地 mock 服务），不访问真实网络、不需要 API Key；仅在 POSIX 上成立的断言在 Windows 跳过。
- 代码：小文件、清晰错误、对 I/O 防御性处理；标识符/注释以英文为主，界面与 CLI 文案为中文。
- 密钥：配置和日志中不出现明文密钥；`config.json` 用 `env:VAR` / `${VAR}` 占位并在调用时解析。

## 2. 配置（`src/config.js`）

导出 `loadConfig({ home?, env? })`、`ensureHome(home, env?)`、`resolveHome(env?)`、`resolveSecret(value, env?)`、`getProviderConfig(config, name?)`、`redactSecrets(text)`。`config.home` 与 `config.dataDir` 为运行时字段。默认配置位于 `~/.spa/config.json`（或 `SPA_HOME`）。POSIX 上数据目录为 `0700`；首次创建 `spa.db` 为 `0600`。

```jsonc
{
  "home": "C:/Users/x/.spa",                  // 运行时注入
  "dataDir": ".../data",                      // 运行时注入
  "server": { "host": "127.0.0.1", "port": 8765 },
  "provider": "ollama",
  "providers": {
    "ollama": { "type": "openai-compatible", "baseUrl": "http://127.0.0.1:11434/v1", "model": "qwen3:8b", "apiKey": "" },
    "openai": { "type": "openai-compatible", "baseUrl": "https://api.openai.com/v1", "model": "gpt-4.1-mini", "apiKey": "env:OPENAI_API_KEY" },
    "anthropic": { "type": "anthropic", "baseUrl": "https://api.anthropic.com", "model": "claude-sonnet-4-5", "apiKey": "env:ANTHROPIC_API_KEY" }
  },
  "context": { "maxChars": 48000, "keepRecentMessages": 10, "maxSteps": 24, "maxParallelToolCalls": 4, "maxTokens": 2048, "temperature": 0.4, "requestTimeoutMs": 180000 },
  "memory": { "autoExtract": true, "topK": 6, "maxInjectChars": 4500, "dedupeThreshold": 0.92, "linkThreshold": 0.55, "halfLifeDays": 30,
              "governance": { "mode": "proposal", "conflictThreshold": 0.78, "defaultConfidence": 0.6 },
              "layers": { "enabled": true, "blocks": { "human": 1200, "persona": 1200, "active_task": 800 } } },
  "embedding": { "provider": "hashed", "dims": 384, "baseUrl": "", "model": "", "apiKey": "" },
  "tools": { "approval": "ask", "allow": [], "deny": [], "timeoutMs": 30000, "maxOutputChars": 12000, "allowOutsideWorkspace": false, "workspace": "",
             "denyRules": [], "hooks": [], // hooks: [{ id?, event: "preToolUse"|"postToolUse"|"stop", tool?, match?, flags?, action, reason? }]
             "jobs": { "maxJobs": 16, "maxOutputBytes": 1048576, "retentionMs": 3600000 } },
  "mcp": { "servers": {} },                   // name -> { command, args, env, cwd, timeoutMs }
  "agents": { "default": "spa",
              "dsh": { "enabled": true, "command": "dsh", "profile": "headless", "permissionMode": "read-only", "approvalPolicy": "never", "addDirs": [], "timeoutMs": 600000, "maxOutputChars": 12000 },
              "local": { "enabled": false, "baseUrl": "http://127.0.0.1:8000/v1", "model": "glimmer_1_5", "apiKey": "", "maxSteps": 8, "tokenBudget": 65536, "maxOutputTokens": 16384, "temperature": 0.2, "timeoutMs": 600000, "commandTimeoutMs": 120000, "maxOutputChars": 12000, "maxToolOutputChars": 16000, "permissions": "write", "stream": true, "maxConcurrent": 3, "maxRetries": 2, "retryBaseDelayMs": 500, "idleTimeoutMs": 60000, "reasoningEffort": "" } },
  "budget": { "maxTotalTokensPerRun": 0, "maxTotalTokensPerDay": 0, "warnAtPercent": 80 },
  "pricing": {}, // provider/model -> { inputPerMillion, outputPerMillion, currency? }（USD）
  "computer": { "enabled": false, "helperPath": "", "timeoutMs": 30000, "allowedApps": [], "blockedApps": [] },
  "browser": { "enabled": false, "headless": true, "executablePath": "", "userDataDir": "", "chromeArgs": [], "timeoutMs": 30000 },
  "voice": { "enabled": true, "language": "zh",
             "asr": { "engine": "whisper.cpp", "binary": "whisper-cli", "model": "", "ffmpeg": "ffmpeg", "timeoutMs": 120000 },
             "tts": { "engine": "piper", "binary": "piper", "model": "", "voice": "", "timeoutMs": 120000 } },
  "ui": { "hotkey": "CommandOrControl+Shift+Space", "alwaysOnTop": true, "hideOnBlur": true, "showInDock": false, "width": 620, "height": 780 },
  "watchdog": { "enabled": false, "stallMs": 120000, "intervalMs": 5000 },
  "audit": { "maxEntries": 5000, "retentionDays": 30 },
  "remote": { "enabled": false, "mode": "relay", "room": "", "psk": "", "relayUrl": "", "hostKeyPath": "", "devices": [],
              "direct": { "host": "127.0.0.1", "port": 8443, "cert": "", "key": "", "allowedHosts": [] },
              "limits": { "maxClients": 8, "maxMessageBytes": 262144, "ratePerSec": 60 } },
  "agent": { "name": "SPA", "workspace": "", "systemPrompt": "" }, // workspace 为空时使用启动目录
  "email": { "maxMessages": 50, "timeoutMs": 30000,             // 只读多账户 IMAP 读取
             "accounts": [ { "id": "work", "name": "工作邮箱", "host": "imap.example.com", "port": 993, "secure": true,
                             "user": "me@example.com", "password": "env:SPA_EMAIL_WORK_PASSWORD", "mailbox": "INBOX",
                             "rejectUnauthorized": true } ] }
}
```

`ui.showInDock` 仅影响 macOS 桌面端（默认 `false`：仅托盘与热键，不占 Dock）。`agent.systemPrompt` 为用户自定义附加提示词（默认空，上限 20000 字符），总是拼接在不可覆盖的安全与审批边界之后。`email.accounts` 中 `password` / `accessToken` 支持 `env:VAR` 占位，列表与日志只输出掩码；没有密码的账户 `configured:false`。

P2 追加配置键（默认值以 `src/config.js` 为准，均可经 `GET|PUT /api/features/config/:feature` 读取/修改并原子写回 `config.json`）：`memory.relations = {enabled:true, autoLink:true, defaultRelation:'similar', allowed:['similar','supports','contradicts','causes','refines'], minWeight:0.55}`；`memory.dreaming = {enabled:false, intervalMs:21600000, idleAfterMs:1800000, maxSessions:10, maxMessagesPerSession:20, maxMemories:100, maxProposals:10, requireConfirmation:true}`；`agent.proactive = {enabled:false, intervalMs:300000, confidenceThreshold:0.75, maxCandidates:5, maxContextChars:6000, requireConfirmation:true}`；`triggers = {enabled:false, maxThreads:50, maxEventsPerThread:200, allowSlowPath:true}`。`memory.relations.enabled` 表示是否创建新的类型化链接与自动链接（旧的 `similar` 链接仍可读）；`dreaming` / `proactive` / `triggers` 默认关闭。

**多 Agent 适配器配置（LoopForge 借鉴 Phase 1）**：`agents.default` 为 `delegated_run` 未显式指定 `agent` 时的默认适配器 id（默认 `spa`，即内置 Worker）。`agents.local`：`enabled`（默认 `false`，启用后注册 id `local`）、`baseUrl`（默认 `http://127.0.0.1:8000/v1`）、`model`（默认 `glimmer_1_5`）、`apiKey`（支持 `env:VAR`）、`maxSteps`（默认 8）、`tokenBudget`（默认 65536，累计 token 安全上限，不用于截断单次回答）、`maxOutputTokens`（默认 16384）、`temperature`（0.2）、`timeoutMs`（默认 600000）、`commandTimeoutMs`（120000）、`maxOutputChars`（12000）、`maxToolOutputChars`（16000）、`permissions`（`read` 或 `write`，默认 `write`，只影响本地 Worker 暴露的工具集合，不能覆盖工作区边界）、`stream`（默认 `true`，SSE 流式接收，服务端返回 JSON 时自动回退）、`maxConcurrent`（默认 3，按 `baseUrl` 的进程内并发信号量，超出者排队等待）、`maxRetries`（默认 2，网络错误/408/425/429/5xx 指数退避重试，遵循 `Retry-After` 上限 10s）、`retryBaseDelayMs`（默认 500）、`idleTimeoutMs`（默认 60000，流式分块空闲超时）、`reasoningEffort`（默认 `""` 不发送；仅 `low|medium|high|xhigh` 原样透传，属于影响思考深度的显式选择，不作为无损默认）。顶层 `budget.{maxTotalTokensPerRun,maxTotalTokensPerDay,warnAtPercent}` 默认 `0/0/80`；`pricing` 为 `{ "<provider>/<model>" | "<model>" | "<provider>": { inputPer1M, outputPer1M } }`（美元）。`agents.dsh`：`enabled`（默认 `true`）、`command`（默认 `dsh`；环境变量 `SPA_DSH_BIN` 优先于它）、`profile`（默认 `headless`）、`permissionMode`（`read-only|workspace-write|danger-full-access`，默认 `read-only`）、`approvalPolicy`（`ask|never`，默认 `never`）、`addDirs`（额外可访问目录，必须为绝对路径，默认 `[]`）、`timeoutMs`（默认 `600000`）、`maxOutputChars`（默认 `12000`）。`loadConfig` 要求 `agents` 与 `agents.dsh` 为普通对象（缺省时由默认值补齐）。模型经 `delegated_run` 的工具参数只能选择适配器与可选 `session_id`，**不能覆盖** `permissionMode` / `approvalPolicy` / `addDirs`。

**多端操控与语音配置**：`computer.enabled`（默认 `false`）、`helperPath`（可选自定义辅助程序路径；空时按需用 `swiftc` 编译 `native/macos/SPAComputer.swift` 并缓存，macOS 默认缓存到 `SPA_DESKTOP_CACHE` 或 `~/.spa/bin`）、`timeoutMs`（默认 30000）、`allowedApps` / `blockedApps`（应用名或 bundle id 通配策略；非空 `allowedApps` 时只允许匹配的应用，`blockedApps` 优先拒绝，影响 `desktop_focus_app` 与 `desktop_active_app` 查询以及 `desktop_screenshot`/AX 的目标应用）。`browser.enabled`（默认 `false`）、`headless`（默认 `true`）、`executablePath`（空时自动探测或读 `SPA_CHROME_PATH`）、`userDataDir`、`chromeArgs`、`timeoutMs`（默认 30000）。`voice.enabled`（默认 `true`）、`language`（默认 `zh`）、`asr.{engine,binary,model,ffmpeg,timeoutMs}`、`tts.{engine,binary,model,voice,timeoutMs}`（`engine` 支持 `piper` 与 macOS 内置 `say`；`say` 不需要模型，使用 `-o out --file-format=WAVE --data-format=LEI16@22050` 输出 WAV，可用 `voice` 指定系统语音）；ASR/TTS 引擎与模型需本机安装，未配置模型或缺少可执行文件时 `/api/voice/status` 返回 `available:false` 与原因，转录/合成返回 503。Web 端流式朗读按中文/英文句末标点或 160 字符分块调用 `/api/voice/speak` 并顺序播放，生成中再次点击麦克风会停止播放并进入下一轮录音（barge-in 为 UI 层实现，音频仍为整段合成而非逐字 PCM 流）。

`resolveSecret` 与嵌入模块每次调用都会解析 `env:VAR`、`${VAR}`，其余按字面量处理，因此在运行中更换环境变量无需重载模块。`redactSecrets` 会遮盖 `sk-…`、`Bearer …`、`key=…` 等模式。

## 3. 记忆子系统（`src/memory/*`）

```js
import { MemoryStore } from '../memory/index.js';
import { createEmbedder, cosine } from '../memory/embeddings.js';
import { extractMemories, summarizeMessages } from '../memory/consolidation.js';

const embedder = createEmbedder(config.embedding, { env: process.env }); // { id, dims, embed(texts[])=>Promise<number[][]> }
const store = new MemoryStore({ dbPath, embedder, config });
await store.init();
```

### 3.1 `MemoryStore`

除标注 `async` 外均为同步方法。数据库使用 `node:sqlite` 的 `DatabaseSync`，开启 WAL、外键与 busy timeout；FTS 表初始化失败或不可用时退化为 LIKE/词重叠。

**会话与消息**
- `createSession({ title?, model? }) → { id, title, model, createdAt, updatedAt }`；`id` 为 UUID，默认标题「新会话」。
- `getSession(id)`、`listSessions({ limit = 50 })`（按更新时间倒序，含 `messageCount`、首条用户消息截断的 `preview`）、`updateSession(id, { title?, model? })`、`deleteSession(id)`（级联消息）、`touchSession(id)`。
- `addMessage(sessionId, { role, content = '', toolCalls = null, toolCallId = null, name = null, metadata = null }) → message`。`role ∈ user|assistant|tool|system`，`seq` 在会话内从 1 自增；`toolCalls` / `metadata` 以 JSON 存储并在读取时解析。
- `getMessages(sessionId, { limit = 200, beforeSeq = null })`：按 `seq` 升序；给定 `limit` 时返回**最后** N 条，仍升序。
- `getSessionSummary(sessionId) → { summary, upToSeq, updatedAt } | null`；`setSessionSummary(sessionId, summary, upToSeq = null)`。

**长期记忆**
- `async addMemory({ content, kind = 'fact', importance = 0.5, source = 'user', tags = [], sessionId = null, dedupe = true }) → { id, action: 'added'|'merged'|'skipped', memory }`
  - `kind ∈ fact | preference | profile | event | procedure | insight | document`；空内容返回 `skipped`。
  - 计算 embedding（失败则退化到确定性 fallback 向量，仍会保存）。`dedupe` 时，同 `kind` 且 cosine ≥ `memory.dedupeThreshold` 的记忆会被合并（保留原内容、提升 importance、更新访问与标签）并返回 `merged`。
  - 新插入时会与最多 3 条最相似的现有记忆建立 `similar` 链接（cosine ≥ `memory.linkThreshold`）。
- `getMemory(id)`、`updateMemory(id, { content?, importance?, kind?, tags? })`（内容变化时先写 fallback 向量并异步刷新 embedder）、`deleteMemory(id)`（硬删除并清理链接/FTS）。
- `listMemories({ limit = 50, offset = 0, kind = null, includeSuperseded = false })`，按更新时间倒序。
- **记忆治理（提案队列）**：`async proposeMemory({ content, kind, importance, source, tags, sessionId, confidence, scope, validFrom, validTo, conflictWith }) → { id, action:'proposed'|'duplicate'|'skipped', conflict, memory }`：与同 kind 记忆去重，跳过已拒绝内容，标记与 active 记忆的相似冲突（阈值 `memory.governance.conflictThreshold`）；新记忆以 `status:'pending'` 写入，不参与普通检索。`approveMemory(id, { replaceIds = [], reviewedBy = 'user' })` 把记忆置为 `active`，可同时把 `replaceIds` 中的旧记忆标记 `supersededBy = id`（写 `memory_approved` 审计）；`rejectMemory(id, { reason, reviewedBy = 'user' })` 置为 `rejected` 并保留以便抑制重复提案（写 `memory_rejected` 审计）。两者不存在时返回 `null`。`memoryStats()` 额外给出 `pending` 计数；`listMemories`/`searchMemories` 默认只看 `active`。
- `async searchMemories(query, { k = 6, kind = null, includeSuperseded = false }) → Array<memory & { score, lexicalScore, vectorScore }>`
  - 相关度 `relevance = 0.55 * vector + 0.45 * lexical`（vector 为 cosine 归一到 0..1；lexical 综合子串、词前缀、CJK 二元组与 FTS5 bm25 信号）。
  - 最终分 `0.65 * relevance + 0.15 * importance + 0.12 * recency + 0.08 * usage`，其中 `recency = 0.5 ** (ageDays / halfLifeDays)`、`usage = min(1, accessCount / 5)`。
  - 空查询返回按 importance/recency 排序的条目；搜索本身不修改访问计数。
- `supersedeMemory(oldId, newId)`（旧条目置 `supersededBy`，默认不参与检索）、`recordMemoryAccess(ids)`、`memoryStats() → { total, byKind, profileEntries }`。
- `linkMemories(fromId, toId, relation = 'similar', weight = 1)`；`getLinkedMemories(id, { depth = 1, limit = 10 })`（附加 `linkRelation`、`linkWeight`）。
- **P2 类型化关系（S13）**：`VALID_RELATIONS = ['similar','supports','contradicts','causes','refines']`；`linkMemories(fromId, toId, relation = 'similar', weight = 1)` 校验关系类型、权重（0..1）、禁止自链接、不存在返回 false；`unlinkMemories(fromId, toId, relation?)`；`listMemoryLinks(id)` 返回链接数组，每项 `{fromId, toId, relation, weight, createdAt, direction:'in'|'out', otherId, otherContent}`；`getMemory(id, { includeLinks = false })` 可带 `links` 数组；`getLinkedMemories(id, { depth = 1, limit = 10, relation = null })` 支持按关系过滤；`async evolveMemory(id, { content?, kind?, importance?, tags?, relation?, reason? })` 保存新版本并写 `memory_evolved` 审计（需要新链接时用 `relation`）。旧 `'related'` 关系读写兼容但不产生新审计。
- Memory 对象：`{ id, content, kind, importance, source, tags, sessionId, createdAt, updatedAt, lastAccessedAt, accessCount, supersededBy }`，时间为 ISO-8601 UTC 字符串。
- 记忆 `status` 可为 `pending | active | rejected | superseded | closed`；`closed` 由 Dreaming 的 `close` 提案应用后写入（不参与默认活跃检索）。
- `audit(entry)` / `listAudit({ limit = 100, sessionId = null })`：追加式 `{ sessionId, type, data, createdAt }`。注意：`data` 为明文，可能包含完整工具参数与用户消息。
- `exportData() → { exportedAt, sessions, messages, memories, profile, links }`；`close()`。

**画像（core memory）**
- `listProfile() → [{ key, value, importance, updatedAt }]`；`setProfile(key, value, { importance = 0.7 })`（空值等价删除）；`deleteProfile(key)`；`getProfileText(limitChars = 4000)`（按 importance 排序的 `key: value` 行）。

### 3.2 嵌入（`src/memory/embeddings.js`）

- `createEmbedder(config.embedding, { fetchImpl = fetch, env = process.env }) → { id, dims, embed(texts) }`。
- `provider: 'hashed'`（默认，离线）：把 ASCII 词与 CJK 单字/二元组特征哈希到 `dims`（默认 384）维并 L2 归一；空文本得到零向量。
- `provider: 'openai-compatible'`：`POST {baseUrl}/embeddings`，Bearer 可选，解析 `data[].embedding`；Ollama 对应 `http://127.0.0.1:11434/v1/embeddings`。凭据每次调用解析并在错误中脱敏。
- 导出 `cosine(a, b)`。

### 3.3 记忆认知（`src/memory/consolidation.js`）

- `async extractMemories({ complete, memory, sessionId, userText, assistantText, existingProfile = [], config, propose = false }) → { memories, profile, errors }`。`complete(prompt, { system })` 返回字符串；提示模型输出严格 JSON（新增记忆、画像键值、可选被替代的旧记忆），解析时容忍代码围栏和杂讯；当 `propose` 为真且 `memory.proposeMemory` 存在时写入待确认提案（`source:'reflection'`），否则直接 `memory.addMemory` / `memory.setProfile` 保存。Agent 在 `memory.governance.mode !== 'off'` 且非显式 `explicitRemember` 时传 `propose: true`。永不抛出，错误收集到 `errors`。
- `async summarizeMessages({ complete, messages, previousSummary = '', config }) → string`：把较早对话压缩为受长度限制的摘要，保留用户事实、决定、待办；失败返回 `previousSummary`。

## 4. 模型提供商（`src/providers/*`）

```js
import { createProvider, ProviderError, resolveApiKey } from '../providers/index.js';
const provider = createProvider('ollama', { type:'openai-compatible', baseUrl, model, apiKey, timeoutMs }, { fetchImpl = fetch, env = process.env });
// provider: { name, type, model, baseUrl, supportsTools: true, chatStream(req, { signal }?) }
```

内部消息：`{ role: 'system'|'user'|'assistant'|'tool', content, toolCalls?: [{ id, name, arguments /* JSON string */ }], toolCallId?, name? }`。工具定义：`{ name, description, parameters }`。

`chatStream({ messages, tools = [], maxTokens = 2048, temperature = 0.4 }, { signal } = {})` 是**异步生成器**，产出：
- `{ type: 'text-delta', text }`
- `{ type: 'reasoning-delta', text }`（可选）
- `{ type: 'tool-call', id, name, arguments }`（完整工具调用，每个一次，在 `done` 前；支持并行多个）
- `{ type: 'usage', inputTokens, outputTokens }`
- `{ type: 'done', finishReason }`（`stop | tool_calls | length | …`）

出错时抛出 `ProviderError`（字段 `message`、可选 `status`、`retryable`、`provider`、`code`），不产出 `error` 事件。

- **OpenAI 兼容**（`type: 'openai-compatible'`，别名 `openai/ollama/deepseek/openrouter/lmstudio`）：`POST {baseUrl}/chat/completions`，`stream:true` 且默认 `stream_options:{include_usage:true}`（`streamUsage:false` 可关）；SSE 跨任意 chunk 边界解析 `delta.content`、`delta.reasoning_content|reasoning`、`delta.tool_calls`（按 index 聚合），并支持非流式 JSON 回退。
- **Anthropic**（`type: 'anthropic'`）：`POST {baseUrl}/v1/messages`，`x-api-key`、`anthropic-version: 2023-06-01`；系统消息提升为顶层 `system`；assistant 工具调用映射为 `tool_use`、工具结果合并为 user `tool_result`；解析 `message_start/content_block_start/content_block_delta/message_delta/message_stop`；`stop_reason` 映射为 `end_turn|stop_sequence|pause_turn → stop`、`tool_use → tool_calls`、`max_tokens → length`。
- 重试：HTTP 429/500/502/503/529 与网络错误在**尚未产生任何输出**时最多重试 2 次；`Retry-After` 有界（≤ 5s）；超时由 `timeoutMs`（默认 180000）与调用方 `signal` 组合。流内 `error` 事件直接抛出，不重试。错误正文截断且不含 API Key。
- `resolveApiKey(value, env)` 解析 `env:VAR` 或字面量（provider 配置经 `getProviderConfig` 时已展开 `${VAR}`）。

## 5. 工具系统（`src/tools/*`）

```js
import { ToolRegistry, createBuiltinTools, RISK_LEVELS } from '../tools/index.js';
const registry = new ToolRegistry({ config, workspace, memory, onApproval, fetchImpl });
registry.registerMany(createBuiltinTools({ workspace, memory, config, fetchImpl }));
await registry.execute('fs_read', { path: 'a.txt' }, { sessionId, signal, onApproval });
```

- 工具定义：`{ name, description, parameters, risk: 'read'|'write'|'exec'|'privacy'|'network', handler: async (args, ctx) => any, source? }`。
- `ToolRegistry`：`register(tool)`、`registerMany(list)`、`get(name)`、`has(name)`、`names()`、`list()`（含 risk/source）、`schemas()`（LLM 可见，仅 name/description/parameters）、`async execute(name, args = {}, ctx = {}) → { ok, output, error?, meta? }`。
- **审批顺序**（`_checkApproval`，失败即拒绝，`meta.risk` 记录风险级）：
  1. `tools.deny` 命中名字 → 拒绝。
  2. `risk === 'read'` → 自动放行。
  3. `tools.allow` 命中名字 → 放行（包括 `privacy`；这是显式用户授权）。
  4. `tools.approval === 'allow'` → 放行；`=== 'deny'` → 拒绝。
  5. `ctx.access === 'full'`（会话为完全权限 Full Access）→ 自动放行（审计 `approval_decision` 的 `reason:'access:full'`），不调用审批处理器；仅在 deny 列表、`denyRules`、`preToolUse deny`、`approval === 'deny'` 与工作区边界之后的“是否询问”环节生效。`preToolUse ask` 强制审批同样会被该步骤放行，而 `approval mode: deny` 仍拒绝。
  6. `approval === 'ask'`（默认）→ 调用 `ctx.onApproval || this.onApproval({ tool, args, risk })`；无处理器、抛错或返回假值即拒绝；返回对象时 `decision/allow/approved` 为 `false|'deny'|'denied'|'reject'` 也视为拒绝。Web 端 180 秒超时自动拒绝。
  - 会话权限只有两种：`access: 'default'`（默认权限 Default Access，按上述策略逐次审批/授权）与 `access: 'full'`（完全权限 Full Access，在**当前会话内**自动放行所有未被硬策略拒绝的非只读工具调用）。完全权限不等于关闭安全边界：`deny` 列表、`denyRules`、`preToolUse` deny 与 `approval mode: deny`、工作区/路径边界、参数校验、超时与截断全部保留；每个会话独立保存，`Agent` 每次运行读取会话的 `access` 并传给 `registry.execute` 的 `ctx.access`，委派 Worker 继承父会话的 `access`。
  - 风险级：`read < write < exec < privacy < network`。`privacy` 专用于可能读取密码、令牌、验证码的 `clipboard_read`。
  - `tools.allowOutsideWorkspace` 只放宽路径限制，不是审批开关。
- 校验与执行：未知工具、非对象参数、缺少必填键或基础类型不符 → `{ ok:false, error }`（不运行 handler）。超时 `tools.timeoutMs`（默认 30000）与调用方 `signal` 组合；异常转 `{ ok:false, error }`；handler 返回字符串则原样，否则 JSON 序列化（`undefined → ''`）；超过 `tools.maxOutputChars` 截断并附 `\n…[truncated N chars]`；`meta = { durationMs, risk, truncated? }`。
- 内置工具（共 21 个；路径默认限制在工作区，Windows 拒绝含冒号/ADS 的路径组件）：

| 名称 | 风险 | 参数 | 行为摘要 |
|---|---|---|---|
| `fs_read` | read | `{ path, start_line?, end_line? }` | 带行号 `N\| 内容`；1-based，默认 1–400，上限 800 行；最多读取 128KB（超出提示） |
| `fs_write` | write | `{ path, content }` | 自动创建父目录，覆盖写入 UTF-8，返回 `{ok,path,bytes}` |
| `fs_list` | read | `{ path?='.', depth?=2 }` | 确定性排序；depth 1–4；跳过 `node_modules`、`.git` 等 |
| `fs_search` | read | `{ query, path?='.', regex?=false, max_results?=30 }` | 递归文本搜索，输出 `路径:行号: 内容`；跳过二进制、>1MB 文件与被忽略目录；无效正则报错 |
| `shell_exec` | exec | `{ command, cwd?, timeout_ms?, run_in_background? }` | Windows `powershell.exe -NoLogo -NoProfile -NonInteractive -Command`，macOS/Linux `/bin/sh -lc`；cwd 限于工作区；超时/取消终止进程树（Windows `taskkill /T /F`，POSIX 进程组） |
| `http_fetch` | network | `{ url, method?='GET', headers?, body?, timeout_ms? }` | 只允许 http(s)；返回状态、content-type 与截断正文（约 20k 字符）；默认 15s |
| `time_now` | read | `{ timezone? }` | 本地时间 + UTC + 星期（Intl 时区可选） |
| `clipboard_read` | privacy | `{}` | Windows `Get-Clipboard -Raw`、macOS `pbpaste`、Linux `wl-paste`/`xclip` |
| `clipboard_write` | write | `{ text }` | 通过 UTF-8 临时文件+环境变量传给 PowerShell `Set-Clipboard`（避免命令注入/编码问题）；macOS `pbcopy`；Linux `wl-copy`/`xclip` |
| `memory_search` | read | `{ query, k? }` | `memory.searchMemories(query, { k: k ?? 5 })`，格式化输出 |
| `memory_remember` | write | `{ content, kind?, importance? }` | 默认提案治理时走 `memory.proposeMemory`（返回 `action:'proposed'`）；`auto`/`off` 或 `explicitRemember` 时 `memory.addMemory({..., source:'agent'})` |
| `memory_forget` | write | `{ id }` | `memory.deleteMemory(id)` |
| `profile_set` | write | `{ key, value, importance? }` | 更新 core profile |
| `profile_get` | read | `{}` | 列出 profile |
| `ingest_path` | write | `{ path, max_files? }` | 只递归索引文本类文件（≤512KB，跳过隐藏/`node_modules`/`.git`），约 1200 字符分块、150 overlap，`kind:'document', source:'ingest', importance:0.35, dedupe:true`；默认最多 200 个文件、300 个块；响应取消信号 |
| `skill_list` | read | `{}` | 返回技能索引 `{ skills:[{ name, description, version, tags, ... }] }` |
| `skill_load` | read | `{ name }` | 加载技能正文并累加 load 计数；不存在抛错 `技能不存在：<name>` |
| `profile_patch` | write | `{ block?='human', set?, remove? }` | 按块增量更新 profile（`set` 为 key→value，`remove` 为 key 数组），受 `memory.layers` 块限额约束 |
| `job_output` | read | `{ job_id }` | 读取后台 Shell 作业的输出快照（工具名参数为 `job_id`） |
| `job_list` | read | `{}` | 列出当前进程内的后台作业 |
| `job_kill` | exec | `{ job_id }` | 终止后台作业并返回输出快照 |

**邮件读取工具（4 个，`src/tools/email.js` 的 `createEmailTools()`，在服务启动时单独注册，不计入 21 个内置工具）**

多账户只读 IMAP 读取（`src/email/index.js`，依赖 `imapflow` 与 `mailparser`），所有工具 `risk: 'read'`、`parallelSafe: true`、`source: 'email'`；邮件正文/主题/附件名一律作为不可信外部数据处理，输出带 `note` 提示。密码/令牌在输出中按账户密钥做字符串替换脱敏。

| 名称 | 风险 | 参数 | 行为摘要 |
|---|---|---|---|
| `email_accounts` | read | `{}` | 列出配置的账户及 `configured` / `hasPassword`（绝不含密码明文） |
| `email_list` | read | `{ accountId?, limit?, unseenOnly?, mailbox? }` | 按时间倒序列出邮件摘要（最多 `limit` 封，默认 50、上限 200）；省略 `accountId` 时并发读取全部账户，单账户失败只记入 `errors` |
| `email_read` | read | `{ accountId, uid, mailbox? }` | 读取单封邮件完整正文、收发件人、头部与附件元数据；只读，不改已读状态 |
| `email_search` | read | `{ query, accountId?, limit?, mailbox? }` | 经 IMAP SEARCH 按主题/发件人/正文搜索；省略 `accountId` 时搜索全部账户 |

邮件引擎只读、不发送邮件、不修改邮箱状态（`BODY.PEEK`），连接空闲超时默认 60s，`email.timeoutMs` 默认 30000。

**桌面操控工具（13 个，`src/computer/index.js`，仅在 `config.computer.enabled === true` 且 `registerComputerTools` 收到 driver/可创建 driver 时注册；默认关闭）**

由 `registerComputerTools({ registry, config, driver?, env?, logger? })` 注册，`source:'computer'`；真实驱动 `createDesktopDriver({ config, env, runner? })` 在 macOS 上按需编译 `native/macos/SPAComputer.swift`（`swiftc`，首次编译需 Xcode Command Line Tools），以 kebab-case 位置参数调用辅助程序，非 macOS 或缺少辅助程序时抛 `UNSUPPORTED_PLATFORM` / 对应错误。所有工具都只是把参数校验后转给 driver；危险操作仍受审批策略控制（默认 ask）。

| 名称 | 风险 | 参数 | 行为摘要 |
|---|---|---|---|
| `desktop_check_permissions` | read | `{ request? }` | 检查（`request:true` 时请求）macOS 辅助功能与屏幕录制权限；请求可能弹系统授权提示 |
| `desktop_screenshot` | privacy | `{ path? }` | 截屏写 PNG（默认工作区 `screenshots/desktop-*.png`，路径限制在工作区内）；需屏幕录制权限，隐私敏感 |
| `desktop_active_app` | read | `{}` | 返回当前前台应用的 name/bundleId/pid（受 `allowedApps`/`blockedApps` 策略约束） |
| `desktop_list_apps` | read | `{}` | 列出运行中的 macOS 应用 |
| `desktop_focus_app` | exec | `{ app }` | 将应用带到前台 |
| `desktop_click` | exec | `{ x, y, button?='left'|'right', count?=1|2 }` | 绝对屏幕坐标点击（可右键/双击） |
| `desktop_drag` | exec | `{ fromX, fromY, toX, toY, durationMs? }` | 拖拽指针 |
| `desktop_scroll` | exec | `{ dx?, dy? }` | 在指针位置滚动 |
| `desktop_type` | exec | `{ text }` | 向当前焦点应用键入文本 |
| `desktop_key` | exec | `{ combo }` | 发送键盘快捷键/组合键（如 `cmd+c`） |
| `desktop_ax_snapshot` | privacy | `{ limit? }` | 取焦点应用辅助功能树快照（可能包含 UI 文本，隐私敏感） |
| `desktop_ax_click` | exec | `{ index }` | 点击上次快照指定 index 的元素 |
| `desktop_ax_set_value` | exec | `{ index, text }` | 设置上次快照指定 index 元素的文本值 |

**浏览器操控工具（12 个，`src/browser/tools.js`，仅在 `config.browser.enabled === true` 且 `registerBrowserTools` 启用时注册；默认关闭）**

零第三方依赖的 Chrome DevTools Protocol 客户端（`src/browser/cdp.js`，内置最小 WebSocket 实现），启动/连接本机 Chrome/Chromium 并在临时用户目录中运行；`createBrowserManager` 管理会话，`close()` 清理浏览器与临时 profile。工具 `source:'browser'`，危险/隐私操作同样受审批策略控制。

| 名称 | 风险 | 参数 | 行为摘要 |
|---|---|---|---|
| `browser_navigate` | network | `{ url }` | 导航到 http/https/file/data/about:blank，返回 URL 与标题 |
| `browser_snapshot` | read | `{ maxText?, maxElements? }` | 页面可见文本与可交互元素（含 ref），供后续操作定位 |
| `browser_click` | write | `{ selector?, text?, ref? }` | 按 CSS 选择器、可见文本或快照 ref 点击元素 |
| `browser_type` | write | `{ text, selector?, ref?, clear?, submit? }` | 向输入框/可编辑元素输入，可先清空并可提交表单 |
| `browser_press` | write | `{ key }` | 在页面按键（Enter/Tab/Escape/方向键等或单字符） |
| `browser_screenshot` | privacy | `{ path? }` | 截取页面 PNG（默认工作区 `screenshots/browser-*.png`，路径限制在工作区内），可能捕获页面内容 |
| `browser_wait` | read | `{ selector?, text?, gone?, timeoutMs? }` | 等待元素/文本出现或消失（可组合，默认最多 30s），超时返回失败结构 |
| `browser_scroll` | write | `{ direction?='down'|'up'|'left'|'right'|'top'|'bottom', amount? }` | 滚动页面并返回滚动位置 |
| `browser_hover` | write | `{ selector?, text?, ref? }` | 悬停元素 |
| `browser_select` | write | `{ selector?, ref?, value?, label? }` | 选择 `<select>` 选项 |
| `browser_history` | network | `{ action:'back'|'forward' }` | 浏览器历史后退/前进 |
| `browser_close` | write | `{}` | 关闭浏览器会话并清理临时 profile |

**可执行技能库（`src/skills/index.js`）**：`SkillStore({ dir, maxSkillChars })`，方法 `async init()`、`list()`、`get(name)`、`load(name)`（同步读正文并递增 `usage.loads`）、`create({ name, description, body, version, tags, risk, whenToUse, overwrite })`、`update(name, patch)`、`remove(name)`、`async importFrom(source, { overwrite })`、`recordOutcome(name, success)`（统计 `successes`/`failures` 并持久化到 `.usage.json`，尽力写入不阻断主流程）。每个技能为 `<dir>/<name>/SKILL.md`（可选 frontmatter：`name/description/version/tags/risk/whenToUse`），内容含 `<!-- meta: {...} -->` 或纯正文均可解析；名称限制为 `^[a-z0-9][a-z0-9_-]{0,63}$`，拒绝路径穿越与符号链接逃逸。`parseSkillMarkdown` 同步导出供测试。

**多 Agent 委派（`src/agents/*`、`src/core/delegator.js`）**
- `delegated_run` 由 `src/agents/tool.js` 的 `registerDelegatedRunTool({ registry, config, memory, skills, workspace, delegateTaskFn, agentRegistry, resolveProvider, onApproval, logger, source })` 在服务端与 CLI `openRuntime` 注册，risk `exec`，source 为 `server`（服务端）或 `cli`（CLI）。参数：`input`（必填，非空，≤100000 字符）、`allowed_tools`（仅内置 spa Worker 使用，字符串数组）、`max_steps`（正整数，仅内置 spa Worker 使用）、`agent`（适配器 id，默认 `config.agents.default || 'spa'`，小写、匹配 `^[a-z0-9_-]+$` 且 ≤40 字符）、`session_id`（仅外部适配器使用，续接该适配器的持久会话；传给 `spa` 会被拒绝）。
- `src/core/delegator.js` 的 `delegateTask({ parentAgent, parentSessionId, input, allowedTools, maxSteps, agent = 'spa', agentOptions, adapterRegistry, signal, onEvent })`：`spa` 走内置 Worker（新建独立会话、默认只暴露只读工具、禁止递归委派），返回值新增 `adapter:'spa'`；其它 id 走外部适配器（`createAgentRegistry({config, env})` 注册 `dsh`；当 `agents.local.enabled === true` 时另注册 `local`），不创建 SPA 会话也不要求 Provider。外部路径返回统一形状：`{ adapter, workerSessionId:null, workerTaskId:null, summary, truncated, sessionId, steps, usage, verified:false, status:'completed'|'failed', exitCode?, reason?, error?, provider?, model?, costUsd? }`。未知适配器抛 `未知的 agent 适配器 "<id>"（可用：spa, dsh[, local]）`。
- `src/agents/local.js` 的 `LocalOpenAIAdapter`（id `local`，kind `local-openai`，默认关闭，配置 `agents.local`）：调用 OpenAI 兼容 `POST {baseUrl}/chat/completions`（Bearer `apiKey` 可选），内置受限工具集 `read_file`/`list_files`/`write_file`/`run_command`（`permissions:'read'` 时只暴露只读两个工具）；循环最多 `maxSteps`（默认 8），累计 token 超过 `tokenBudget`（默认 65536，仅作为继续发起工具步骤前的安全上限，不截断单次 `max_tokens`，已完成的最终回答不会因超预算被判失败）或总耗时超过 `timeoutMs`（默认 600000）停止，shell 命令受 `commandTimeoutMs` 与工作区约束；工具输出截断到 `maxToolOutputChars`，最终 summary 脱敏后截断到 `maxOutputChars`。传输层：默认 `stream:true` 解析 SSE 增量（content / reasoning_content / 分片 tool_calls / 末尾 usage，并带 `stream_options.include_usage`），服务端返回 JSON 时回退非流式；请求自动带 `x-muse-inference-timings: 1` 并把响应头 `ttft_ms/prefill_tok_s/decode_tok_s` 写入 `local_step` 事件；429/5xx/网络错误按 `maxRetries` 退避重试并发出 `local_retry` 事件；同进程内按 `baseUrl` 限制 `maxConcurrent`（默认 3）并发，其余排队；同一步中的只读工具（`read_file`/`list_files`）并发执行且结果按原 tool_call 顺序回填，跨步骤的相同只读调用命中运行内缓存（遇到 `write_file`/`run_command` 即失效）。返回 `status:'completed'|'truncated'|'failed'`（`finish_reason:'length'` 映射为 `truncated` 且 `truncated:true`、`reason:'length'`）、`steps`、`usage`（含 `inputTokens`/`outputTokens`/`totalTokens`/`reasoningTokens`/`cachedTokens`）、`durationMs`、`provider:'local'`、`model`、`costUsd`（默认 `null`，由调用方按 `pricing` 计算）与 `error/reason/finishReason`。不透传审批（写入/命令按本地 Worker 自身权限模式执行），工作区外路径拒绝。
- `AgentAdapterRegistry`（`src/agents/index.js`）：`register(adapter)`（校验 `id`、`run` 函数与重复 id）、`get`、`has`、`ids`、`list`；`id` 必须匹配 `^[a-z0-9_-]+$`。内置 `spa` 不注册在表中，`listAgents({config, env, registry})` 返回 `{...spa, enabled:true, available:true}` 加各适配器 `describe()`。
- `src/agents/dsh.js` 的 `DshAdapter`（id `dsh`，kind `external-cli`）：以 `dsh --profile <profile> --json [--session-id <id>] --permission-mode <m> --approval-policy <p> [--add-dir <绝对路径>...] -` 启动 DSH headless，prompt 经 stdin 传入；Windows 对 `.cmd`/`.bat` 经 `cmd.exe /d /s /c "<line>"` + `windowsVerbatimArguments` 启动。NDJSON 事件归一化为 `{ type:'agent_session'|'agent_status'|'agent_text'|'agent_thinking'|'agent_tool_call'|'agent_tool_result'|'agent_error'|'agent_event', agent:'dsh', ... }`（通过 `onEvent` 转发给调用方）；累计 `step_end.usage`（`inputTokens/outputTokens/totalTokens/cacheReadTokens/cacheWriteTokens/reasoningTokens`），`step_start` 计数为 `steps`。仅当退出码 0 且收到 `final` 事件时 `status:'completed'`；无 `final` 时 summary 回退到已流式文本并带 `error`（`dsh 没有返回 final 事件`）；`final.text` 经 `redactAgentText`（`sk-…`、`Bearer`、`api_key/token/secret/password` 赋值）脱敏后截断到 `maxOutputChars`。`timeoutMs` 超时或 `AbortSignal` 取消会终止进程树（Windows `taskkill /pid <pid> /T /F`，POSIX 进程组）；找不到命令时抛带配置提示的错误。`sessionId` 必须为非空、无控制字符且 ≤200 字符；`permissionMode` / `approvalPolicy` / `addDirs` 在 `buildArgs` 前校验，非法配置直接报错而不是静默降级。

- 任何剪贴板/写文件等操作都不把不可信文本拼接进 shell 命令行（用 `execFile`/`spawn` 参数或环境变量）。`shell_exec` 本身就是经用户批准后执行命令的能力。

**后台作业、Hooks 与并行只读**
- `JobManager`（`src/tools/jobs.js`）：`shell_exec` 传 `run_in_background:true` 时把进程放入后台，受 `tools.jobs.maxJobs`（默认 16）、`maxOutputBytes`（1MiB）与 `retentionMs`（1 小时）约束；`job_output`/`job_list`/`job_kill` 使用 `job_id`。
- Hooks（`src/tools/hooks.js`）是确定性规则，不是改写参数的函数：`preToolUse` 动作仅 `deny`/`ask`，`postToolUse` 仅 `deny`/`flag`，`stop` 仅 `deny`/`warn`；`tools.denyRules` 按工具名与参数文本优先拒绝；只读且标记 `parallelSafe` 的工具可按 `context.maxParallelToolCalls`（默认 4）并行执行。

## 6. MCP 桥（`src/mcp/client.js`）

零依赖 MCP **stdio** 客户端（JSON-RPC 2.0，换行分隔 JSON）。

```js
import { McpClient, McpManager } from '../mcp/client.js';
const client = new McpClient({ name, command, args = [], env = {}, cwd, timeoutMs = 30000 });
await client.connect();                  // spawn + initialize + notifications/initialized
const tools = await client.listTools();  // [{ name, description, inputSchema }]
const result = await client.callTool('tool', { a: 1 }); // { content, isError, text, ... }
await client.close();
```

- `initialize` 发送 `{ protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'spa', version: '0.1.0' } }`，容忍服务端协商其他版本；`tools/list` 支持 `nextCursor` 分页并有上限；回应服务端 `ping`，忽略通知，对未知服务端请求返回 JSON-RPC error；请求超时、子进程退出即拒绝；防泄漏子进程。Windows 的 `.cmd`/`.bat` 通过 `shell:true` 或解析路径启动，`windowsHide:true`。子进程环境 = `process.env` 合并 `env`（**会继承宿主环境变量，包括其中可能存在的凭据**）。stdout 单行缓冲上限 4MiB；stderr 尾部保留用于诊断，错误信息中只输出脱敏、截断后的片段。
- `callTool` 返回原始字段并附加 `text`：拼接 `type:'text'` 内容；图片转为 `[image: mimeType, N base64 chars]`；资源转 JSON。`isError` 默认 `false`。
- `McpManager({ servers = config.mcp.servers, timeoutMs })`：`connectAll()` 对每个服务隔离失败并记录 `errors`（普通对象 name→脱敏后的短消息）；`servers` 为 name→client；`getToolDefs()` 生成 `{ name: 'mcp__<server>__<tool>', description, parameters: inputSchema || {type:'object',properties:{}}, risk:'network', source:'mcp' }`（名称规范到 `[A-Za-z0-9_-]`，≤64 字符）；`attach(registry)` 注册工具（默认跳过重名，`{override:true}` 可覆盖）并包装执行——handler 成功返回文本，`isError` 或传输失败抛错，最终由 `ToolRegistry.execute` 归一为 `{ok, output, error}`；`closeAll()`。

## 7. HTTP API / SSE（`src/server/index.js`）

`startServer({ home?, config?, memory?, mcpManager?, skills?, port = config.server.port, host = config.server.host, silent = false, approvalTimeoutMs = 180000 }) → { url, port, server, close() }`。测试可注入 `memory` / `mcpManager` / `skills`。默认绑定 `127.0.0.1`。静态资源来自 `src/web/`（`/` 提供 `index.html`）。

**传输与来源校验（细节见 SECURITY.md）**
- 仅接受 `Host` 为 `127.0.0.1`、`localhost`、`[::1]`（或显式非回环绑定地址）加端口的请求；否则 403。
- 带 `Origin` 时必须为 `http://`、无 userinfo/path/query/hash、主机为回环地址，且与 `Host` 的 host:port 完全一致；`Origin: null`、https、跨端口一律 403。
- 带 `Sec-Fetch-Site` 且值为 `cross-site` 时 403。
- 非只读的 `/api/*` 请求（POST/PUT/PATCH/DELETE）必须有 `Content-Type: application/json`，否则 415；畸形 URL 编码返回 400；未预期异常返回泛化的 500。**没有认证 token**：任何本机进程都可访问 API（包括审批），这是已知限制。

- `GET /healthz` → `{ ok:true, app:'spa', version }`
- `GET /api/state` → `{ app, version, workspace, provider:{name,model,type,baseUrl,error?}, providers:[{name,model,type,active,ready}], tools:[{name,risk,source}], memory:{total,byKind,profileEntries}, profile:[...], mcp:{servers,errors}, ui:{hotkey,desktop:false} }`
- 会话对象字段：`{id, title, model, createdAt, updatedAt, access}`，其中 `access` 为 `'default'`（默认权限 Default Access）或 `'full'`（完全权限 Full Access），默认 `'default'`；旧数据库启动时自动补列并按 `'default'` 处理。
- `GET /api/sessions`（最多 100 条）→ `{sessions}`（每项含 `access`）；`POST /api/sessions {title?, access?}` → `{session}`（`access` 非法返回 400）；`GET /api/sessions/:id` → `{session, messages, summary}`；`PATCH /api/sessions/:id {title?, access?}` → `{session}`（两者至少提供一个；只改标题时保留 `access`；切换权限写 `session_access_changed` 审计）；`DELETE /api/sessions/:id` → `{ok:true}`。
- `POST /api/chat {sessionId?, message, provider?, access?}` → `text/event-stream`，每条 `data: <json>\n\n`（`access` 可选：新建会话时作为初始权限；已有会话时若与当前值不同则先更新会话权限并写 `session_access_changed` 审计，再开始本次运行）：
  - `run_start {runId, sessionId, provider}`；`session {session}`（新建会话时，或本次 `access` 变更了已有会话权限时；`session.access` 为最新值）；`memory_context {memories:[{id,kind,content,score}]}`
  - `step_start {step}`；`text_delta {delta}`；`reasoning_delta {delta}`；`step_end {step}`
  - `tool_call {id, name, arguments}`（arguments 为原始 JSON 字符串）
  - `approval_request {approvalId, tool, args, risk}` — 客户端 `POST /api/approvals/:id {decision:'approve'|'deny', runId?}`；默认约 180 秒无响应自动拒绝；仅当请求体显式携带 `runId` 时校验归属。
  - `tool_result {id, name, ok, output?, error?, durationMs?}`
  - `usage {inputTokens, outputTokens, totalTokens}`；`memory_saved {memories:[...], profile:[...]}`；`compaction {summary}`（可选）
  - `task_verification {taskId, verified, reasons, attempt}`；`task_stalled {taskId, tool, signature, count}`；`task_started` / `task_finished` / `task_reflection` / `evidence`（任务生命周期与证据）
  - `done {sessionId, answer, usage, taskId, task, verification}`；`cancelled {runId}`；`error {message, code?}`（任务未通过核验时 `code:'TASK_UNVERIFIED'`；停滞中止时为 `STALLED`）。
  - 流在 `done` / `cancelled` / `error` 后结束。
- `POST /api/cancel {runId}` → `{ok:true}`；未知 runId 返回 `{ok:false}`。
- `POST /api/approvals/:id {decision}` → `{ok:true}`；未知/过期 404；`decision` 也接受 `approved|denied|true|false`。
- `GET /api/memories?q=&limit=&kind=&status=` → `{memories}`（有 `q` 走搜索，否则列表；`status` 过滤 `pending/active/rejected`）；`POST /api/memories {content, kind?, importance?}` → `{id, action, memory}`；`DELETE /api/memories/:id` → `{ok:true}`。
- `POST /api/memories/:id/approve {replaceIds?}` → `{ok:true, memory}`；`POST /api/memories/:id/reject {reason?}` → `{ok:true, memory}`；不存在（或无可审批记录）返回 404 `{error:'待确认记忆不存在'}`。
- `GET /api/profile` → `{profile}`；`PUT /api/profile {key, value, importance?}` → `{entry}`；`DELETE /api/profile/:key` → `{ok:true}`。
- `GET /api/tools` → `{tools}`；`GET /api/audit?limit=&sessionId=` → `{entries}`（limit 上限 500）。
- `GET /api/system-prompt` → `{custom, basePreview, effective}`；`PUT /api/system-prompt {systemPrompt}` → `{ok, custom, effective}`（字符串，≤20000 字符），写入 `config.json` 的 `agent.systemPrompt`（保留其他键，原子写回）。
- `GET /api/email/accounts` → `{accounts, maxMessages}`（掩码后账户列表）；`POST /api/email/accounts {id?, name?, host, port?, secure?, user, password?, accessToken?, mailbox?, rejectUnauthorized?, limit?}` → `{ok, accounts}`（同 id 覆盖更新，写入 `config.json` 的 `email.accounts`）；`DELETE /api/email/accounts/:id` → `{ok, accounts}`（不存在 404）。
- `POST /api/email/test {id}`（或用 `{account}` 传未保存账户）→ `{ok, message, mailboxes?}`（连接并选择邮箱成功时 `ok:true`，失败 `ok:false` 且不抛 500；账户不存在 404）。
- `GET /api/email/messages?account=&mailbox=&limit=&unseenOnly=` → `{messages, errors}`；`GET /api/email/message?account=&uid=&mailbox=` → `{message}`（参数无效 400，账户不存在 404）；`GET /api/email/search?q=&account=&limit=` → `{query, messages, errors}`（缺 `q` 400）。
- `GET /api/state` 另含 `ui.systemPromptConfigured` 与 `email:{accounts, configured}`（`configured` 为凭据齐备的账户数）。
- `GET /api/voice/status` → `{ enabled, ..., stt:{...asr, available, reason}, tts:{...tts, available, reason} }`：`available` 要求语音启用、模型已配置且可执行文件存在；不可用时给出中文原因（未启用/未配置模型/未找到可执行文件）。
- `POST /api/voice/transcribe { audio, mimeType? }` → `{ text }`：`audio` 为 base64 编码音频（默认 mimeType `audio/webm`，最大 25MB，JSON 请求体上限 36MB）；空/非法/过大 400，引擎未就绪 503，失败 500 且不泄露内部路径。
- `POST /api/voice/speak { text }` → 二进制音频（`content-type` 为合成结果或 `audio/wav`，`cache-control: no-store`，`x-content-type-options: nosniff`）；`text` 非空且 ≤20000 字符；错误映射同上；`engine:'say'` 返回 `audio/wav` 且不需要模型。

**P1 追加端点（仅这些；不存在的端点不要按文档假设）**
- `GET /api/audit?limit=&sessionId=&type=&since=&offset=` → `{entries, total, limit, offset}`（limit 上限 500，`since` 为毫秒/ISO 可解析值）；保留策略 `config.audit` 在服务器启动与每小时内部清理，**没有** HTTP prune 端点。
- `GET /api/stats` → 统计与遥测汇总（实现见 `src/server/stats.js`）。
- `GET /api/jobs` → 后台作业列表；作业输出/终止通过工具 `job_output`/`job_kill`，**没有** `/api/jobs/:id/*` HTTP 端点。
- `GET /api/skills` → 技能列表；**没有** `/api/skills/:name` 端点。
- `GET /api/agents` → `{agents}`：内置 `{id:'spa', label, kind:'internal', enabled:true, available:true, description}` 加各外部适配器的 `describe()`（DSH：`{id, label, kind:'external-cli', enabled, available, command, profile, permissionMode, approvalPolicy, resolvedPath?, reason?}`；本地 Worker：`{id:'local', label, kind:'local-openai', enabled, available, baseUrl, model, maxSteps, tokenBudget, resolvedPath?, reason?}`，仅在 `agents.local.enabled === true` 时注册）；只读，不探测登录态或实际调用 CLI。
- `GET /api/usage?limit=&sessionId=&agent=&provider=` → `{since, summary, recent, budget}`：从 SQLite `usage_ledger` 汇总今日 token、费用、`byAgent`/`byProvider`/`byModel` 与最近明细（`limit` 默认 50、上限 200）；`GET /api/usage/ledger?limit=&offset=&since=&agent=&provider=&sessionId=` → `{entries, total, limit, offset}`（明细倒序，非法 `since` 返回 400）；`GET /api/budget` → `{budget, pricing, today}`（`today` 为今日汇总并带 `since`，`budget` 含 `maxTotalTokensPerRun`/`maxTotalTokensPerDay`/`warnAtPercent`/`todayTokens`/`remainingToday`/`dayPercent`/`exceededToday`/`warningToday`）。本地模型无价格配置时 `costUsd` 为 null 而不报错。
- `POST /api/tasks {input|message, provider?}` / `GET /api/tasks?limit=&sessionId=&status=` / `GET /api/tasks/:id` → `{task, runs, run}`；**没有** PATCH/DELETE/resume HTTP 端点（恢复用 CLI `spa task resume <id>` 或远程 RPC `tasks.resume`）。
- `GET /api/memories?q=&limit=&kind=&status=&asOf=&cursor=&scope=` 支持游标分页与时间切片（返回 `memories` 与 `nextCursor`/`linkedIds` 等，详见实现）。
- `GET /api/profile?block=` 返回 `{profile, blocks}`；`PUT /api/profile` 接受 `block`；`profilePatch` 对应远程 RPC。
- `/m` 与 `/m/*` 提供 `src/mobile/` 静态 PWA（`/m` 重定向 `/m/`）。
- `POST /api/chat` 可带 `runId`（并发 run，超过上限返回 `TOO_MANY_RUNS`）、`delegated_run`（Router/Worker 委派）与 `access`（`default|full`，见上）；`POST /api/tasks {input|message, access?}` 同样接受 `access`（新建任务会话时写入）。

## 7.5 远程访问与移动端（P1）

- **加密**：`src/remote/crypto.js` 使用 `@noble/curves` P-256 做身份签名（ECDSA）与临时 ECDH，`@noble/hashes` HKDF-SHA256 派生会话密钥，`@noble/ciphers` AES-256-GCM 加密帧；邀请包含 room、PSK、relay/direct URL 与主机公钥，配对使用 PSK 证明（`spa-pair-v1`）并做常量时间比较；帧序号与方向作为 AAD 防重放/反射。
- **传输**：`src/remote/ws.js` 为不依赖第三方库的 WebSocket 实现；`src/remote/session.js` 做握手、心跳、帧与审计；`src/remote/gateway.js` 把本机 HTTP API 映射为 RPC 方法：`ping`、`state.get`、`sessions.list/get/create/update/delete`、`chat.send`（可带 `access`）、`runs.cancel`、`approvals.respond`、`memories.list/add/delete/approve/reject`、`profile.get/set/delete`、`tasks.list/get/create/resume`、`tools.list`、`skills.list`、`audit.list`、`stats.get`、`jobs.list/output/kill`；其中 `sessions.update {id, title?, access?}` 映射为 `PATCH /api/sessions/:id`；错误信息脱敏并截断（`sanitizeErrorMessage`），参数有大小上限。
- **直连与中转**：`src/remote/direct.js` 启动 HTTPS/WSS 直连网关（默认端口 8443，需证书；`checkDirectOrigin` 校验 Host/Origin 白名单）并提供本地回环 API；`src/relay/server.js` 是只转发密文的 WebSocket 中转（房间名与大小限制；非回环监听须 TLS）；`src/remote/relay-client.js` 让主机主动连接 Relay。
- **CLI**：`spa remote invite|serve|relay`（见 `node src/cli.js remote --help`）。邀请含 PSK，只应通过可信渠道发给自己的手机。
- **移动端**：`src/mobile/` 是 `/m/` 提供的 PWA（`app.js`、`protocol.js`、`message-queue.js`、`sw.js`、manifest；Service Worker 缓存名 `spa-mobile-shell-v2` 并预缓存 `message-queue.js`）；`mobile/` 是 uni-app 跨端 App（Vue 3 + Vite，页面见 `mobile/pages.json`，H5 构建 `npm --prefix mobile run build:h5`，产物在 `mobile/dist/build/h5`）。移动 PWA 每个标签页有独立的待发送消息队列：当前运行流式输出时仍可输入并发送，消息进入该标签的队列并在对话区上方显示可移除的排队 chip，当前运行完成或被取消后自动发送下一条；运行失败时队列保留，等待用户手动重发或移除。原生 HarmonyOS Next / iOS / Android 未在本机真机构建验证；H5 只验证构建成功，未做真实浏览器交互验证。
- **限制**：远程网关默认关闭（`remote.enabled:false`）；真实公网 Relay、真实 CA 证书与真实设备网络未测试；见 `docs/SECURITY.md`。

## 7.6 P2 智能能力（Dreaming / Proactive / 类型化关系 / Thread-Trigger）

**配置端点**
- `GET /api/features/config` → `{dreaming, proactive, relations, triggers}`（四块完整配置）。
- `GET|PUT /api/features/config/:feature`（`feature` 仅 `dreaming|proactive|relations|triggers`）→ `{feature, config}` / `{ok:true, feature, config}`；字段做类型、范围与枚举校验后原子写回 `config.json` 并更新内存配置；`triggers` 与 `relations` 会同步更新运行中的引擎/记忆存储，`dreaming`/`proactive` 会重新 arm/clear 进程内定时器。

**S10 Dreaming（离线整理，默认关闭）**
- `POST /api/dream` → `{ok:true, ...result}`（对历史会话与活跃记忆调用模型生成待确认提案；缺 Provider 400，已有运行 409，服务关闭中 503）。
- `GET /api/dream/proposals?status=pending|applied|rejected|all&limit=` → `{proposals}`（`limit` 默认 50、上限 200）。
- `POST /api/dream/proposals/:id/apply` 或 `/reject`，请求体 `{reason?, reviewedBy?}` → `{ok:true, ...}`；`apply` 按提案类型写入 `merge/close/insight/link/supersede` 记忆或关系并写审计，`reject` 保留拒绝原因；不存在 404，不可应用 400。

**S4 Proactive（主动扫描，仅提案，默认关闭）**
- `POST /api/proactive/run` → `{ok:true, ...result}`（模型基于活跃记忆生成低风险候选，经置信度阈值过滤后写入 `source:'proactive'`、`status:'pending'` 的提案；不自动批准、不执行工具；并发 409）。
- `GET /api/proactive/suggestions?status=pending|active|all&limit=` → `{suggestions}`（仅 `source === 'proactive'` 的记忆）。
- `POST /api/proactive/suggestions/:id/confirm` 或 `/reject`，请求体 `{reason?}` → `{ok:true, memory}`；非 `proactive` 来源或不存在 404，非 pending 400。
- SSE `proactive_suggestion` 推送尚未实现（Web 通过刷新/手动运行查看）。

**S13 记忆关系**
- `GET /api/memories/:id/links` → `{links:[{fromId, toId, relation, weight, createdAt, direction, otherId, otherContent}]}`。
- `POST /api/memories/:id/links {toId, relation?, weight?}` → `{ok:true, link:{fromId,toId,relation,weight}}`；记忆不存在 404，自链接/非法关系/权重越界 400。
- `POST /api/memories/:id/evolve {content?, kind?, importance?, tags?, relation?, reason?}` → `{ok:true, ...}`（内容为空或记忆不存在 400）。

**S2 Threads / Subscriptions / Triggers（默认关闭）**
- `GET|POST /api/threads` → `{threads}` / `{ok:true, thread}`（`name` 必填）；`GET|PATCH|DELETE /api/threads/:id` → `{thread, ...detail}` / `{ok:true, thread}` / `{ok:true}`（删除级联订阅、触发器、事件与派发）。
- `GET /api/threads/:id/events?limit=` → `{events}`；`POST /api/threads/:id/events {type?, payload?, source?}` → 写入 `thread_events` 并按订阅/触发器匹配执行 Fast Path（写通知/事件）或 Slow Path（`run_agent` 启动后台 Agent 运行；失败记录 `trigger_run_failed` 审计）；`triggers.allowSlowPath:false` 时只记录事件与跳过派发；返回 `{event, ...}` 或引擎 ingest 结果（以 `src/core/triggers.js` 为准）。
- `GET|POST /api/subscriptions` → `{subscriptions}` / `{ok:true, subscription}`（`threadId` 绑定线程，`mode` 为 `fast|slow|both`）；`GET|PATCH|DELETE /api/subscriptions/:id` 同形。
- `GET|POST /api/triggers` → 不带 `threadId` 时 `{threads, subscriptions, triggers}`，带 `threadId` 时 `{triggers}` / `{ok:true, trigger}`（`threadId, name?, eventType, pattern?, action, prompt?, enabled?`）；`GET|PATCH|DELETE /api/triggers/:id` 同形。
- `GET /api/triggers/dispatches?triggerId=&threadId=&limit=` → `{dispatches}`（派发记录，含 `status/path/error?/createdAt`）。
- 五张表：`threads`、`subscriptions`、`triggers`、`thread_events`、`trigger_dispatches`；均存于 `spa.db`，外键级联删除；审计事件包括 `trigger_run_failed` 等（其余以 `src/server/index.js` 与 `src/core/triggers.js` 为准）。
- 进程内 `setInterval` 调度器只在 `spa serve` 运行期间存在（`unref()`，`close()` 清理），进程退出停止，不跨重启恢复进行中的派发/扫描。

## 8. Web UI（`src/web/*`）

纯静态 SPA，无 CDN、无构建、无第三方库，中文界面。桌面模式使用 `?desktop=1` 与 `window.spaDesktop`。
- 布局：窄侧栏（新建会话、会话搜索与列表、记忆、工具/设置）、主聊天区、输入框；桌面模式有可拖拽顶栏（`-webkit-app-region: drag`，按钮 `no-drag`）、隐藏与图钉按钮；浏览器模式自适应。
- 聊天：逐步读取 `fetch` 流并解析 SSE；渲染安全 Markdown（先转义 HTML，支持代码块、行内代码、粗斜体、标题、列表、http/https 链接）、可折叠 reasoning、工具调用卡片、审批卡片（批准/拒绝）、记忆引用 chips、usage、停止按钮；处理错误与重试。
- 边生成边排队输入：生成期间输入框保持可编辑，按 Enter 或点击发送不会丢弃文本，而是进入当前会话的消息队列（`src/web/message-queue.js`，按会话 id 隔离，新会话的首条运行绑定服务端返回的会话 id；草稿队列在新建会话或中止切换时清空）。输入框上方 `#composer-queue` 以「排队中/待发送 · N」和可截断的 chip 展示排队内容，点击 × 可移除单条；当前运行结束（完成、取消或服务端直接关闭流）时自动发送下一条；若以 `error` 结束则保留队列，此时按 Enter（输入框为空）或清空后再次发送都会触发队列。
- 对话权限：输入框右侧提供「默认权限 / 完全权限」切换（`#access-toggle`，`aria-checked` 表示当前值）；无活动会话时仅作为新会话的初始权限，有活动会话时立即 `PATCH /api/sessions/:id {access}` 并乐观更新界面，失败时回滚并提示；每次 `POST /api/chat` 都携带当前 `access` 字段；顶栏副标题在完全权限时追加「完全权限」提示。
- 会话与记忆：列表、新建、重命名、删除；记忆统计、搜索、添加、删除、画像增删；待确认记忆区（`GET /api/memories?status=pending`）支持「批准」（可附带 `replaceIds` 替换冲突旧记忆）与「拒绝」并显示冲突提示；工具/设置面板（当前 provider/model、工作区、工具清单与风险徽标、热键提示、**自定义系统提示词**：编辑、保存、恢复默认、预览有效提示词）；「邮件」面板（账户增删与连接测试、各账户/全部账户的邮件列表、按关键词搜索、邮件正文阅读）。除系统提示词与邮件账户外，不提供其他配置编辑。
- P2「智能功能」导航面板：四个卡片——Dreaming（开关/间隔/手动运行/待确认提案 apply·reject）、Proactive（开关/阈值/手动扫描/确认·拒绝）、记忆关系（开关与自动链接/为记忆创建链接/演化）、订阅与触发（Threads / Subscriptions / Triggers 创建与查看、事件派发记录）；所有配置变更走 `PUT /api/features/config/:feature`；面板只做静态/纯函数测试（`tests/p2_web.test.js`），未做真实浏览器点击端到端验证。其余配置编辑范围不变。
- 所有写请求（含 DELETE）都发送 `Content-Type: application/json`，满足服务端来源校验。模型输出不可信：不使用未转义的 `innerHTML`。

## 9. 桌面壳（`desktop/main.cjs`、`desktop/preload.cjs`）

- Electron 主进程（CJS，入口由根 `package.json` 的 `desktop` 脚本启动）：单实例锁；动态 `import('../src/server/index.js')` 并 `startServer({ home: cfgHome, host:'127.0.0.1', port:0, silent:true })`；`SPA_HOME` 正确传给 `resolveHome(process.env)`。
- 无边框 `BrowserWindow`（来自 `config.ui` 的尺寸，最小约 420×560，`show:false`、`skipTaskbar:true`、`alwaysOnTop`、`backgroundColor:'#0b0f14'`、`contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`、preload）；加载 `${url}/?desktop=1`。`setWindowOpenHandler` 只允许 http(s) 外链交给系统浏览器，其余拒绝；`will-navigate` 仅允许本地 URL。
- 系统集成：`globalShortcut` 注册热键（默认 `CommandOrControl+Shift+Space`）切换显示/隐藏；托盘图标（`desktop/assets/`）与菜单（显示/隐藏、新会话提示、退出）；失焦隐藏（`hideOnBlur` 且未置顶/图钉时）；`ipcMain.handle('spa:get-info') → { version, platform, hotkey, alwaysOnTop }`；`spa:hide`、`spa:toggle-pin`、`spa:quit`（HTTP 客户端用 `POST /api/sessions` 新建会话）。macOS 上由 `syncDockVisibility()` 按 `config.ui.showInDock` 调用 `app.dock.show()/hide()`（默认隐藏，仅托盘 + 热键；`true` 时在 Dock 常驻并可点 Dock 图标唤回）并处理 `activate`；关闭窗口只隐藏，托盘退出才结束服务；退出时清理热键、托盘、服务器。
- `preload.cjs` 通过 `contextBridge.exposeInMainWorld('spaDesktop', { isDesktop:true, platform, hide(), togglePin(), quit(), getInfo() })` 暴露最小 API。
- `npm run build:app`（`scripts/build-app.mjs`，仅 macOS）：把 Electron 运行时复制为 `dist/SPA.app`，改 `CFBundleName/CFBundleDisplayName/CFBundleExecutable` 为 `SPA`、Bundle ID 为 `com.spa.desktop`，用 `desktop/main.cjs` 中的托盘图标生成 `spa.icns`；在 `Contents/Resources/app` 暂存 `package.json`（补 `main: "desktop/main.cjs"`）、`LICENSE`、`desktop/`、`src/` 与按 `package-lock.json` 筛选出的顶层生产依赖（跳过 `dev`/`optional` 与嵌套项），移除 `default_app.asar` 与 `ElectronAsarIntegrity`；把真实可执行文件改名为 `MacOS/SPA.bin`，`MacOS/SPA` 为启动脚本（`unset ELECTRON_RUN_AS_NODE` 后 `exec SPA.bin`，避免被外部终端/IDE 的 `ELECTRON_RUN_AS_NODE=1` 误当作纯 Node 进程而静默退出）；最后 ad-hoc 签名（`codesign --force --deep --sign -`）。安装时用 `ditto dist/SPA.app /Applications/SPA.app`，之后可从访达/聚焦/Dock 直接启动，无需终端。脚本可执行单元测试 `tests/app_bundle.test.js`。
- `SPA_SMOKE=1` 时在 `did-finish-load` 后输出 `SPA_DESKTOP_READY <url>`，短暂延迟后以退出码 0 干净退出；`scripts/ui-smoke.cjs` 在此基础上驱动真实窗口完成「发送 → 审批 → 写文件 → 最终回答」检查。开发方式 `npm run desktop` 启动 Electron 时须确保未继承 `ELECTRON_RUN_AS_NODE=1`；独立 App 的启动脚本已自动清除该变量。

## 10. Agent 主循环（`src/core/agent.js`）

- 构造：`new Agent({ memory, provider, registry?, skills?, config, workspace?, agentName?, onApproval?, logger? })`。
- `await agent.run({ sessionId, input, signal?, onEvent?, onApproval?, noExtract?, noCompact? }) → { sessionId, answer, usage, steps, finishReason?, provider, taskId, task, verification }`。取消/错误通过抛出 `AgentAbortError` / `AgentError`（`code` 如 `MAX_STEPS`、`EMPTY_INPUT`、`TASK_UNVERIFIED`、`STALLED`）表达。
- 任务闭环：每次运行创建任务并持久化（`memory.createTask/getTask/updateTask/listTasks`），工具执行时记录证据（写操作结果、Shell `exitCode` 等）；收尾前 `verifyTaskCompletion` 核验，未通过且 `task.maxRepairAttempts > 0` 时自动把错误摘要作为内部 user 反馈回灌并重试，最终仍失败则抛 `TASK_UNVERIFIED`（不发出成功 `done`）。同一工具同参数连续调用达到 `task.stallThreshold` 时写任务 `stalled`、发出 `task_stalled` 并抛 `STALLED`。`await agent.resumeTask(taskId, opts)` 从历史任务恢复运行。任务结果（成功/失败）会回写技能库使用成效。
- 系统提示：`buildSystemPrompt({ ..., customSystemPrompt })` 在固定的安全与审批边界、记忆/技能段落之后追加 `## 用户自定义系统提示词（由用户配置，不可覆盖上方安全与审批边界）`，正文经转义作为不可信数据块注入；`Agent` 从 `config.agent.systemPrompt` 读取。
- 流程：加载历史与摘要 → 检索长期记忆并注入 → 拼装系统提示（数据区以定界标签包裹并转义）→ 调 provider 流式输出 → 若 `tool-call` 则执行工具（审批、超时、截断、审计）并把结果作为 `tool` 消息回灌 → 循环直到最终文本、步数上限（默认 24）、取消或错误。
- Agent 自身发出的事件：`memory_context, step_start, text_delta, reasoning_delta, tool_call, tool_result, step_end, usage, memory_saved, compaction, task_started, task_verification, task_stalled, task_finished, task_reflection, evidence`；`run_start, done, cancelled, error` 由调用方（server/CLI）发出。取消通过 `AbortSignal` 驱动 provider 与工具；生成中的文本在取消时仍会尽量持久化并由调用方发出 `cancelled`。
- 上下文压缩：消息总字符超过 `context.maxChars` 时调用 `summarizeMessages` 压缩较早历史为会话摘要并保留最近 `keepRecentMessages` 条；事件 `compaction`。
- 自动记忆：最终回答产生后，若 `memory.autoExtract !== false` 且未 `noExtract`，在**同一轮内**调用 `extractMemories`（25 秒超时）把 durable 事实/偏好写入长期记忆并更新画像；默认 `memory.governance.mode === 'proposal'` 时抽取的记忆以 `propose: true` 进入待确认队列（`source:'reflection'`，不直接参与检索），用户批准/拒绝后生效；失败只记日志，不影响回答，`memory_saved` 事件可选。自动抽取期间没有新的 abort 检查。
- 审计：每次工具调用写 `audit({type:'tool_call', data:{tool,args,risk,ok,durationMs,...}})`，参数为完整解析后的对象；服务端另写 `chat`、`run_error` 审计。

## 11. 验证

- `npm test`：覆盖本地核心 + P1 + P2（记忆关系/Dreaming/Proactive/Triggers/服务端/Web 面板）+ 远程/移动端 + 邮件/系统提示词 + 对话权限 + 多 Agent 适配器（`tests/agents.test.js`，23 项）+ 独立 App 打包（`tests/app_bundle.test.js`，3 项）+ 多端操控与语音（`tests/desktop.test.js` 9 项、`tests/browser.test.js` 9 项、`tests/voice.test.js` 13 项、`tests/voice_ui.test.js` 4 项、`tests/multimodal.test.js` 4 项、`tests/local_worker.test.js` 10 项、`tests/budget_usage.test.js` 5 项）共 38 个测试文件、435 个用例（macOS 实测 432 通过、2 项平台专用用例跳过、0 失败；Windows 预期 427 通过、2 项 POSIX 专用用例跳过，本次未在 Windows 重跑；`NODE_TLS_REJECT_UNAUTHORIZED=0` 会使 `tests/p1_remote.test.js` 的 TLS 拒绝断言失效）。新增测试：`tests/memory_relations.test.js`、`dreaming.test.js`、`proactive.test.js`、`triggers.test.js`、`p2_server.test.js`、`p2_web.test.js`、`tests/agents.test.js`、`tests/app_bundle.test.js`、`tests/desktop.test.js`、`tests/browser.test.js`、`tests/voice.test.js`、`tests/voice_ui.test.js`、`tests/multimodal.test.js`、`tests/local_worker.test.js`、`tests/budget_usage.test.js`；以实际运行 `npm test` 结果为准。
- `npm run test:ui`：真实 Electron 窗口端到端冒烟（生成 `ops/` 下截图，需图形会话）。
- `npm run demo`：用内置 mock 模型离线运行单次演示（`--ask "请用工具告诉我现在时间"`，触发 `time_now` 工具调用）；`npm run demo:serve` 启动常驻演示服务；`npm run verify`：自检（必需文件、语法、API 路由、版本号并运行测试）。
- `node scripts/ui-smoke.cjs`、`node scripts/verify.mjs`、`node scripts/demo.mjs` 可单独运行。

---

实现细节与设计决策（为什么这样分层、风险权衡、仍未解决的问题）见 [ARCHITECTURE.md](ARCHITECTURE.md)；安全审计的 14 项发现与修复状态见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。
