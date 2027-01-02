# SPA 路线图

本文基于 [研究备忘录 §3 的 S1–S22 采纳建议](research/super-agent-ideas.md) 与实际代码状态编写。v0.1.0 之后的增量见下方各节；**已交付的能力会如实标注「已实现 / 部分实现」，未交付的才留在「未实现」**，不把已交付能力包装成规划，也不把未验证项写成已验证。

## 本次增量（v0.1.0 之后，尚未发版）

| 能力 | 已交付内容 | 对应研究条目 |
| --- | --- | --- |
| 任务核验与自动修复闭环 | 每次运行持久化任务状态与证据；写操作、Shell 退出码等结果在收尾前核验；未通过时按 `agent.maxRepairAttempts` 带错误摘要重试，仍失败则以 `TASK_UNVERIFIED` 明确结束而非假装完成；CLI `spa task list/show/resume` 可查看并恢复历史任务；SSE `done` 事件携带 `taskId / task / verification` | S17（部分） |
| 停滞检测 | 连续重复同一工具调用达到 `agent.stallThreshold` 次时中止当前运行、发出 `STALLED` 事件并把任务写为 `stalled` | S8（部分） |
| 记忆治理 | 新增 `memory.governance.mode`（默认 `proposal`）：自动抽取的记忆进入待确认队列，Web 面板与 CLI（`spa memory pending/approve/reject`）可批准或拒绝；批准时可带 `replaceIds` 替换冲突旧记忆；`auto` 直接写入，`off` 关闭提案 | S14（部分） |
| 可执行技能库 | `~/.spa/skills/<name>/SKILL.md`（frontmatter + 正文）、`SkillStore`、内置工具 `skill_list` / `skill_load`（渐进披露，按需加载正文）、使用统计（加载/成功/失败次数）、CLI `spa skills ...`（list/show/create/update/remove/import/record），并记录任务成功/失败结果 | S16（部分 / MVP） |
| 多邮箱只读读取 | `email.accounts` 多账户 IMAP 配置（`imapflow` + `mailparser`，密码支持 `env:VAR` 占位）；4 个只读工具 `email_accounts` / `email_list` / `email_read` / `email_search`（跨账户列出、阅读、搜索，单账户失败隔离）；`/api/email/*` 路由与 Web「邮件」面板（账户增删、连接测试、读信）；只读（不改已读、不发送、不删除），附件只返回元数据；凭据掩码与输出脱敏；邮件文本作为不可信数据 | 增量（未发版） |
| 自定义系统提示词与 Dock 常驻 | `agent.systemPrompt` 追加自定义提示词（Web 工具面板可编辑/保存/重置/预览，`GET/PUT /api/system-prompt`，上限 20000 字符，始终位于不可覆盖的安全与审批边界之后）；桌面端 `ui.showInDock` 控制 macOS Dock 常驻 | 增量（未发版） |
| 对话权限（Default / Full Access） | 会话新增 `access` 字段（默认 `default`，可设为 `full`，旧库自动迁移）；Default Access 沿用逐次审批，Full Access 在当前会话内自动放行需审批的工具调用（审计 `approval_decision`，`reason:'access:full'`），但不越过 `deny` 列表、`denyRules`、`preToolUse deny`、`approval mode: deny`、参数校验与工作区边界；Web 输入框右侧切换、CLI `spa sessions access <id> <default\|full>` 与 `chat` 内 `/access`、REST `PATCH /api/sessions/:id {access}` / `POST /api/chat {access}` / 远程 RPC `sessions.update` 与 `chat.send`（`access`）；委派 Worker 继承父会话权限；`session_access_changed` 审计 | 增量（未发版） |
| 多 Agent 委派适配器（LoopForge 借鉴 Phase 1） | `delegated_run` 新增可选 `agent`（默认 `spa` 内置 Worker）与 `session_id`（仅外部适配器，续接持久会话）；新增 `src/agents/` 适配器层（`AgentAdapterRegistry`、`DshAdapter`、`LocalOpenAIAdapter`、`registerDelegatedRunTool`）；DSH 适配器经 `dsh --profile headless --json` 读取 NDJSON 事件流，默认 `permissionMode:'read-only'` + `approvalPolicy:'never'`，支持 `addDirs` / `timeoutMs` / `maxOutputChars`，脱敏截断、超时与取消时终止进程树；本地 OpenAI 兼容小模型 Worker（`agents.local` 默认关闭，`permissions:'write'` 或只读，内置 `fs_*`/`shell_exec` 工具循环，`maxSteps`/`tokenBudget`/`timeoutMs` 限制，返回 provider/model/usage/costUsd）；新配置 `agents`；`GET /api/agents` 与 CLI `spa agents`。外部 CLI 首版仅接 DSH；本机经 Muse（`glimmer_1_5`）实测只读工具任务完成 | 增量（未发版） |
| 预算护栏与用量账本 | 顶层 `budget` 配置单次/每日 token 上限与 `warnAtPercent`（默认 80），Agent 运行达到阈值发出 `budget_warning`，超限以 `BUDGET_EXCEEDED` 停止；`pricing` 按 provider/model 每百万 token 单价换算 `costUsd`；SQLite `usage_ledger` 记录主会话与委派 Worker 的 token/费用/耗时/状态，`/api/usage`、`/api/usage/ledger`、`/api/budget` 查询今日汇总、明细与预算进度 | 增量（未发版） |
| 桌面与浏览器操控 | 可选桌面驱动（默认关闭）：`src/computer/index.js` + `native/macos/SPAComputer.swift`（按需 `swiftc` 编译、AXUIElement/CGEvent/CoreGraphics），13 个 `desktop_*` 工具（权限检查/请求、截屏、应用列表/聚焦、`active_app`、点击/拖拽/滚动/输入/按键、AX 快照/点击/设值），支持 `computer.allowedApps` / `blockedApps` 应用策略，`desktop_screenshot` 默认写入工作区并限制路径，风险 `read`/`privacy`/`exec` 仍走审批；可选浏览器驱动（默认关闭）：零依赖 CDP 客户端（`src/browser/cdp.js`）启动本机 Chrome/Chromium 临时 profile，12 个 `browser_*` 工具（导航、DOM 快照、点击、输入、按键、等待、滚动、悬停、下拉选择、前进/后退、截图、关闭）。`computer` / `browser` 配置默认关闭，`GET /api/tools` 仅在启用后暴露。macOS arm64 实测辅助程序编译、权限检查、应用列表与 `active_app`；真实 Chrome 实测启动/导航/快照/新增交互；本地 `LocalOpenAIAdapter` 经 Muse 实测只读工具循环；语音 TTS `say` 实测 WAV，流式分块朗读与打断已接线；测试机未授予辅助功能/屏幕录制，未实测真实点击/输入/截屏，`whisper-cli`/`piper`/`ffmpeg` 与模型未安装故 ASR/piper 未端到端验证 | 增量（未发版） |
| 语音协作 | `src/voice/index.js` 语音服务：`whisper.cpp` + `ffmpeg` 转写、`piper` 合成，TTS 另支持 macOS 内置 `say`（无需模型，输出 WAV）；`src/voice/session.js` 的 `VoiceSession` 闭环；`voice` 配置（ASR/TTS 引擎、二进制、模型、超时，默认启用但需配置模型与安装二进制才 available）；REST `GET /api/voice/status`、`POST /api/voice/transcribe`（base64 音频 ≤25MB）、`POST /api/voice/speak`（文本 ≤20000 字符，返回音频，no-store/nosniff）；Web/桌面输入框麦克风与朗读按钮（`src/web/voice.js`），流式回复按句分块朗读并支持再次开口打断；CSP 允许同源/blob 媒体；ASR/TTS 引擎调用由注入 runner 与 macOS `say` 实测 WAV 覆盖，本机未安装 `whisper-cli`/`piper`/`ffmpeg` 与模型，未做真实麦克风语音端到端验证 | 增量（未发版） |

未包含：从轨迹自动编译候选技能与版本演进（S16 剩余）、`validFrom/validTo/supersededReason` 与 `asOf` 检索（S14 剩余）、外部 Watchdog 进程与 `watchdog_stop` 审计事件（S8 剩余）、只读工具失败反思写入 `insight`（S17 剩余）。

## P1 与远程/移动端增量（已交付，尚未发版）

以下内容在代码中已实现并加入 `tests/p1_*.test.js`；上节「未包含」是当时的记录，P1 已补齐其中的 S14 剩余、S8 剩余与 S17 剩余（见下表）。

| 条目 | 状态 | 已交付内容与边界 |
| --- | --- | --- |
| S9 Core / Recall / Archival 显式分层 | **已实现** | `profile` 升级为按块存储：`human` / `persona` / `active_task` / `general`，默认字符上限 `1200 / 1200 / 800 / 800`（`memory.layers.enabled` 默认 `true`）；系统提示以 `<core_memory block="...">` 分块注入并带记忆统计；新增 `profile_patch` 工具（`block / set / remove`），`GET /api/profile?block=`、`PUT /api/profile` 支持 `block` |
| S14 记忆冲突与时序有效性 | **已实现** | 提案队列、批准/拒绝、`replaceIds` 替换；新增 `validFrom` / `validTo` / `supersededReason`、`supersedeMemory()`、`asOf` 时序检索（`GET /api/memories?asOf=`）、抽取输出 `add / update / invalidate / supersede`（兼容旧格式） |
| S17 失败反思与自修正闭环 | **已实现** | 写操作/Shell 退出码等结果核验、`maxRepairAttempts` 自动重试、`TASK_UNVERIFIED`、任务持久化与恢复；新增只读工具失败反思写入 `kind:'insight'` 记忆并带 `reflection_step` 标记（`task.reflection` 控制，默认开启） |
| S18 确定性 Hooks 与命令级策略 | **已实现** | `tools.hooks`（`preToolUse` / `postToolUse` / `stop`，可 deny / ask / flag）与 `tools.denyRules`，在 `ToolRegistry.execute` 内确定性阻断；`shell_exec` 命令模式匹配由规则声明；审批决策写 `approval_decision` 审计 |
| S19 并行安全工具调用 | **已实现** | `context.maxParallelToolCalls`（默认 4）；只读且 `parallelSafe` 的工具并发执行，写 / exec 作为屏障；SSE 事件携带 `id` 按原顺序配对 |
| S8 外部 Watchdog / 停滞检测 | **已实现（进程内）** | 在原有连续重复调用停滞检测（`STALLED`）之上，新增 `Watchdog`：顶层配置 `watchdog`（`enabled: false`、`stallMs: 120000`、`intervalMs: 5000`）检测无进展后中止运行、记录 `lastProgressAt`、写 `watchdog_stop` 审计并发 `watchdog_stop` 事件 |
| S3 Inline & Spill 与链式召回 | **已实现** | 上下文装配优先内联 ID + 内容，超预算只保留 ID + 摘要并提示用 `memory_search` 续读（Spill 计数入 `memory_context` 事件）；`GET /api/memories` 支持 `cursor` / `nextCursor` 分页与 `linkedIds` 多跳召回；`memory_search` 工具本身仍只接受 `query` / `k` |
| S5 异步 `start()` / `stop()` 与后台作业 | **已实现** | `shell_exec.run_in_background` 返回 `jobId`，配合 `job_output` / `job_list` / `job_kill`；`tools.jobs` 默认最多 16 个、单作业输出 1 MiB、保留 1 小时；Agent 新增 `start()` / `stop(runId)` 与 `activeRuns()`；运行中允许继续提交新消息与并发 run |
| S1 Router / Worker 与任务委派 | **已实现** | `delegated_run` 工具创建独立 `sessionId` 的 Worker，默认只暴露只读工具（`allowed_tools` 可指定，禁止递归委派），只回传摘要；多 run 并发与 `POST /api/tasks`、`GET /api/tasks`、`GET /api/tasks/:id`（恢复用 CLI `spa task resume`） |
| S22 审计事件规范与可观测性 | **已实现（不含 benchmark）** | 固定 `AUDIT_TYPES`（含 `approval_decision`、`watchdog_stop`、`task_started` / `task_finished`、`remote_*` 等）、`GET /api/audit?type=&since=&limit=&offset=&sessionId=` 过滤、`GET /api/stats` 汇总 run 成功率 / token / 任务 / 工具 / 审批 / 记忆 / 审计 / 会话、`audit.maxEntries` 与 `audit.retentionDays` 保留策略；run / token / 审批计数为进程内统计，未实现 benchmark |

### 远程访问与移动端

| 能力 | 状态 | 已交付内容与边界 |
| --- | --- | --- |
| E2EE 远程协议 | **已实现** | P-256 ECDH + ECDSA（r‖s 64 字节）+ PSK proof 握手，HKDF-SHA256 派生双向密钥，AES-256-GCM 加密帧（方向独立 seq、重放/篡改/乱序拒绝）；邀请 `spa://pair?d=...`、`#pair=...`、JSON；`src/remote/crypto.js` |
| 配对与设备授权 | **已实现** | 首次配对用 PSK；主机生成 P-256 身份密钥（默认 `~/.spa/data/remote-host-key.pem`，0600）；授权设备写入 `~/.spa/data/remote-devices.json`（`config.remote.devices` 可追加），之后免 PSK；错误码与脱敏错误消息 |
| 直连（direct） | **已实现（本地回环测试）** | 主机起 HTTPS + `wss`，必须提供 TLS 证书/私钥（不自动生成）；`/ws` 升级时校验 `Origin`（必须 `https:`、非 `null`、无 userinfo）与 `remote.direct.allowedHosts`（未配置时 Origin host 严格等于 Host）；同端口静态提供 `/m/` |
| 中转（relay） | **已实现（本地回环测试）** | `src/relay/server.js`：房间内 1 host + 1 client，只转发密文、不解析/存储；非回环地址无 TLS 拒绝启动；payload 上限 512 KiB、按连接限速、30s ping / 90s idle；可静态提供 `/m/*` |
| 网关 RPC | **已实现（全量）** | `src/remote/gateway.js`：`ping`、`state.get`、`sessions.*`、`chat.send`（流式 `chat.event` / `run.finished` / `run.error`）、`runs.cancel`、`approvals.respond`、`memories.*`、`profile.*`、`tasks.*`、`tools.list`、`skills.list`、`audit.list`、`stats.get`、`jobs.list`、`jobs.output`、`jobs.kill`；请求/并发/参数限额、JSON-RPC 错误码与 `sanitizeErrorMessage`；`jobs.output` / `jobs.kill` 需要主机提供 `JobManager`（否则返回 `-32603` `job manager unavailable`） |
| CLI 远程入口 | **已实现** | `spa remote invite [--relay wss://...] [--direct wss://...] [--room] [--psk] [--json]`、`spa remote serve [--mode relay\|direct\|both] [--invite] [--relay] [--room] [--psk]`、`spa remote relay [--host] [--port] [--cert] [--key]`；也读取 `SPA_REMOTE_INVITE` 与 `config.remote` |
| WebUI `/m/` PWA | **已实现（静态与协议测试）** | 严格 CSP、无内联脚本、同源 Service Worker 只缓存 App shell；底部 5 个 tab（主机 / 对话 / 任务 / 记忆 / 更多），"更多"含档案 / 审计 / 统计 / 工具 / 技能 / Jobs / 连接；生成中可继续输入，消息按标签排队并在当前运行完成/取消后自动发送（`src/mobile/message-queue.js`）；`tests/p1_mobile.test.js` 验证静态与协议互操作，`tests/message-queue.test.js` 验证队列与接线；**未做真实浏览器 UI 端到端交互验证** |
| uni-app 移动端 `mobile/` | **部分实现（仅 H5 构建验证）** | Vue 3 + Vite + uni-app，纯 JS `@noble/*` 密码学，7 页面 6 tab（首页/对话/任务/记忆/档案/更多）；Protocol 与 `src/remote/crypto.js` 逐字节互操作由 `tests/p1_mobile_app.test.js` 验证；**H5 构建已实测成功（`dist/build/h5/`），未做真实浏览器交互；iOS / HarmonyOS Next / Android 原生未构建、未真机验证**；`jobs.output` / `jobs.kill` 已接线且网关已提供（需主机有 `JobManager`） |

**未验证 / 未实现（诚实边界）**：真实手机网络、公网中转、真实模型经远程链路联调未验证；原生三端构建与真机运行未验证；H5 与 PWA 的真实浏览器 UI 交互、Service Worker 离线行为与推送未做端到端验证；应用锁未实现；远程审计写入用 best-effort（写审计失败不阻断连接）；PSK 邀请码不含过期机制。

## P2 智能能力增量（已交付，尚未发版）

| 条目 | 状态 | 已交付内容与边界 |
| --- | --- | --- |
| S13 记忆链接演化与类型化关系 | **已实现** | `similar` / `supports` / `contradicts` / `causes` / `refines` 类型化关系（旧 `related` 仍兼容，仅保留读写、不产生新审计）；`unlinkMemories`、`listMemoryLinks`、`getMemory({includeLinks})`、`getLinkedMemories` 支持 `relation` 过滤与 `depth`；`evolveMemory` 创建新记忆、标记旧记忆 `supersededBy` 并建立类型化链接与 `memory_evolved` 审计；`memory.relations` 控制自动链接的默认关系、允许集合、最小权重与开关；API：`GET/POST /api/memories/:id/links`、`POST /api/memories/:id/evolve` |
| S10 离线 Dreaming / Sleep-time | **已实现（手动/定时，默认关闭）** | `src/memory/dreaming.js`：`runDreaming` 读取最近会话/消息与活跃记忆，调用模型生成 `merge` / `insight` / `supersede` / `close` / `link` 提案并只写入 `dream_proposals` 待确认队列（不直接改记忆）；`applyDreamProposal` / `rejectDreamProposal` 由用户确认后应用并写 `dream_applied` / `dream_rejected` 审计；`memory.dreaming` 配置 `enabled`（默认 `false`）、`intervalMs`、`idleAfterMs`、数量上限、`requireConfirmation`；API：`POST /api/dream`、`GET /api/dream/proposals`、`POST /api/dream/proposals/:id/apply|reject`；关闭的记忆状态为 `closed`（默认列表不返回） |
| S4 受控主动执行 | **已实现（仅提案，默认关闭）** | `src/core/proactive.js`：`ProactiveEngine.scan` 汇总近期会话、活跃记忆与未完成任务，模型返回高置信候选（默认阈值 `0.75`，最多 `maxCandidates` 条），全部作为 `source:'proactive'` 的待确认 `insight` 提案进入记忆治理队列，绝不自动批准或调用工具；写 `proactive_suggestion` 审计；`agent.proactive` 默认 `enabled:false`；API：`GET /api/proactive/suggestions`、`POST /api/proactive/run`、`POST /api/proactive/suggestions/:id/confirm|reject`；SSE `proactive_suggestion` 推送尚未实现（Web 通过按钮手动刷新） |
| S2 Thread / Trigger 订阅直通 | **已实现（Fast/Slow Path，默认关闭）** | `src/core/triggers.js`：`threads` / `subscriptions` / `triggers` / `thread_events` / `trigger_dispatches` 五张表；事件入线程后按事件类型与 JSON 条件过滤匹配触发器；Fast Path 记录 `notify` 或订阅派发，Slow Path 异步执行 `run_agent`（创建会话、渲染提示词、运行 Agent，记录 done/error 与 `trigger_run_failed` 审计）；`triggers` 配置 `enabled`（默认 `false`）、`maxThreads`、`maxEventsPerThread`、`allowSlowPath`；API：`/api/threads`、`/api/threads/:id/events`、`/api/subscriptions`、`/api/triggers`、`/api/triggers/:id/run`、`/api/events`、`/api/triggers/dispatches` |

**P2 诚实边界**：Dreaming 与 Proactive 需要可用的模型 Provider，测试用本地 mock 覆盖；自动定时调度以 `setInterval` 进程内实现，进程退出即停止（无独立守护进程）；Proactive 不执行工具、不自动确认；Trigger 的 Slow Path 为受控异步 Agent 运行，不跨重启恢复进行中的派发；Web「智能功能」面板用静态/纯函数测试覆盖，未做真实浏览器点击端到端验证；新配置均默认关闭（除 S13 关系默认开启，保持旧自动链接行为兼容）；`/api/features/config` 之外没有通用配置写入接口。

## 多 Agent 适配器（LoopForge 借鉴 Phase 1，已交付，尚未发版）

| 条目 | 状态 | 已交付内容与边界 |
| --- | --- | --- |
| 适配器层与 DSH 外部 CLI | **已实现（DSH 外部 CLI + 本地 OpenAI Worker）** | `src/agents/dsh.js` 启动 DSH headless（`dsh --profile headless --json`，prompt 经 stdin 的 `-` 传入），解析 NDJSON 事件并归一化为 `agent_session` / `agent_status` / `agent_text` / `agent_thinking` / `agent_tool_call` / `agent_tool_result` / `agent_error` 事件；汇总 `usage` 与 `steps`，仅退出码 0 且有 `final` 时判定完成；`summary` 脱敏并截断到 `maxOutputChars`；超时/取消终止进程树。`delegated_run` 参数新增 `agent`（默认 `spa`）与 `session_id`；`GET /api/agents` 与 CLI `spa agents` 列出适配器可用性；配置见 `agents`。本地 Worker：`src/agents/local.js` 调用 OpenAI 兼容 `/chat/completions`，内置 `fs_read`/`fs_list`/`fs_search`/`fs_write`/`shell_exec` 工具循环，`permissions` 默认 `write`（只读三工具模式可设 `read`），受 `maxSteps`、`tokenBudget`、`timeoutMs`、`commandTimeoutMs` 限制，返回 `provider/model/usage/costUsd`；`agents.local` 默认关闭，启用后以 `agent:'local'` 调用。 |

**诚实边界**：外部 CLI 目前只实现 DSH（via `--profile headless --json`）；其它 CLI（Claude Code、Codex 等）未接入。本地 OpenAI Worker 是同步工具循环，不支持流式增量输出或审批透传，写入/命令按自身 `permissions` 执行（默认 `write`，请在可信本机端点使用）；预算控制为 token 上限与可选价格换算，不是金额硬上限校验。DSH 适配器是一次性/续接 `--session-id` 的委派调用：没有实时审批桥（默认 `approvalPolicy:'never'`，DSH 对需要审批的调用直接拒绝）、不读取/回写 DSH 本地会话历史、不支持云端 7x24 工作区或快照。LoopForge 借鉴方案的其余阶段（审批三挡/独立审查模型、跨端断点续跑、结果可信、RSI 复盘进化、定时与 Issue 自动化等）**尚未实现**。默认权限 `read-only` + `never`，可经 `config.json` 的 `agents.dsh` 显式调整，但模型不能经 `delegated_run` 工具参数覆盖。

## v0.1.0 已完成清单

| 模块 | 已交付能力 |
| --- | --- |
| Agent Core | 单会话同步 Agentic Loop（`context.maxSteps = 24`）、流式文本/思考/工具调用、顺序工具执行、滚动对话摘要压缩（`context.maxChars = 48000`）、每轮自动记忆与档案抽取（`memory.autoExtract`）、任务核验/自动修复/停滞检测、取消运行中任务 |
| 模型层 | `openai-compatible`（Ollama / OpenAI / DeepSeek / OpenRouter / LM Studio / 任意兼容端点）与 `anthropic` 两类 Provider；SSE 解析、分片工具调用拼接、429/5xx 有限重试、token 统计、错误脱敏 |
| 记忆子系统 | SQLite WAL 单库 `spa.db`；`hashed` 离线 384 维特征向量与可选 OpenAI 兼容 `/embeddings`；FTS5 trigram + 向量混合检索与四因子打分；同 kind 去重、相似自动链接、`supersedeMemory`、用户档案 `profile`、会话消息与摘要、追加式 `audit`、JSON 导出；记忆提案待确认队列与批准/拒绝/冲突替换 |
| 工具系统 | `ToolRegistry` 参数校验、超时与输出截断、五级风险（`read`/`write`/`exec`/`privacy`/`network`；默认仅 `read` 自动放行，`clipboard_read` 属 `privacy`，显式 `allow` 可放行）与 `ask`/`allow`/`deny` 审批、allow/deny 列表、工作区边界/符号链接逃逸检查/Windows ADS 拒绝；会话级对话权限 Default Access（默认）/ Full Access（完全权限，会话内自动放行需审批工具但保留硬策略）；21 个内置工具（文件、Shell、HTTP、剪贴板、时间、记忆/档案与 `profile_patch`、文档导入、技能 `skill_list` / `skill_load`、后台作业 `job_*`）与 4 个只读邮件工具（`email_*`）；可选桌面 13 个 `desktop_*` 工具与浏览器 12 个 `browser_*` 工具（`computer.enabled` / `browser.enabled` 默认关闭，均走审批）；超时或取消时终止进程树、`ingest_path` 可取消并检查单文件元数据 |
| MCP 桥接 | 零依赖 stdio JSON-RPC `2024-11-05` 客户端与 `McpManager`；`mcp__<server>__<tool>` 命名、tools/list 分页、ping 响应、失败隔离、Windows 子进程树清理、4MB stdout 上限、stderr/错误摘要截断与脱敏 |
| 服务与 API | 本地 HTTP/SSE（默认 `127.0.0.1:8765`）、Host 检查、精确同源 `Origin` 校验（拒绝 `Origin: null` 与跨端口 loopback）与变更请求强制 `application/json`（CSRF 防护）、静态文件 `realpath` 边界、未预期错误泛化、180s 审批超时、会话/消息/记忆/档案/工具/审计 API、`/healthz` |
| 三种入口 | CLI（init/doctor/chat/ask/serve/desktop/memory/profile/sessions/tools/ingest）、纯静态中文 Web UI（SSE 流式渲染、审批卡片、记忆与档案面板）、Electron 无边框悬浮窗（全局热键 + 托盘 + 置顶 + 失焦隐藏）；macOS 可用 `npm run build:app` 打包独立 `SPA.app`（`scripts/build-app.mjs`，内嵌桌面壳、核心代码、生产依赖与图标，启动脚本清除 `ELECTRON_RUN_AS_NODE`，安装到 `/Applications` 后由系统独立启动，见 [desktop/README.md](../desktop/README.md)） |
| 安全与隐私 | 记忆/摘要不可信数据定界与转义、CLI 完整参数审批（上限 8000 字符并提示未显示部分）、`ingest` 最小权限、POSIX 目录 `0700`/数据库 `0600`、embedding 密钥按调用解析与错误脱敏、Web UI 所有非 GET 请求统一 JSON Content-Type；独立审计 14 条发现（4 Medium / 8 Low / 2 Info）除 W13-13 为已知限制外均已修复/加固，详见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md) |
| 质量验证 | 435 项 hermetic 自动化测试（macOS 实测 432 通过、0 失败、2 项平台专用用例跳过；本地 mock 服务与临时目录，无真实网络/API Key）；Windows 11 上核心、服务端、CLI、CLI demo 与真实 Electron UI 端到端冒烟已实测通过；macOS arm64 上自动化测试、独立 App 打包（`npm run build:app`）与 `dist/SPA.app` / `/Applications/SPA.app` 启动、桌面辅助程序编译、Chrome CDP、本地 Muse Worker 只读工具循环、TTS `say` 实测 WAV 已覆盖；真实邮件服务器 IMAP 登录、真实语音二进制（`whisper-cli`/`piper`/`ffmpeg`）与模型、桌面真实点击/输入/截屏（需系统授权）未在本仓库测试中覆盖；Linux 真机、真实远程模型 API、原生三端与真实公网 Relay 未实测；独立安全审计与回归见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md) |

已知限制（v0.1.0 接受，后续处理）：长会话恢复默认只读取最近 200 条消息（`getMessages` 默认 `limit=200`）；记忆去重与检索为全表线性计算（大库未优化）；提示词注入防护是分层缓解而非绝对保证，抽取记忆默认进入待确认队列但 `profile` 更新与原始对话仍自动保存（`memory.governance.mode: "auto"` 可跳过提案确认）；Shell/MCP 无沙箱；MCP 服务器继承当前进程环境变量；SQLite 无静态加密；无多用户认证/审计轮转；CLI 审批参数超过 8000 字符时只显示前段并明确警告。完整威胁模型与残余风险见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。

## 后续方向（未实现部分）

### P1：投入产出比最高的补齐（已交付，见上方「P1 与远程/移动端增量」）

> 下表保留当初的计划原文作为历史记录；状态列已更新为交付结果，详细边界以上方增量为准。

| 编号 | 主题 | 状态 | 计划内容 |
| --- | --- | --- | --- |
| S9 | Core / Recall / Archival 显式分层 | **已实现** | 把 `profile` 升级为带字符上限的多块结构（如 `human` / `persona` / `active_task`），在系统提示中注入 `memoryStats()` 统计；新增 `profile_patch` 工具 |
| S14 | 记忆冲突与时序有效性 | **已实现** | 提案队列、批准/拒绝、`replaceIds`；`validFrom` / `validTo` / `supersededReason`、抽取扩展为 `add`/`update`/`invalidate`/`supersede`、检索 `asOf` |
| S17 | 失败反思与自修正闭环 | **已实现** | 写操作/Shell 退出码等结果核验、失败自动重试、`TASK_UNVERIFIED`、任务持久化与恢复；只读工具失败写 `insight` 记忆的 `reflection_step` |
| S18 | 确定性 Hooks 与命令级策略 | **已实现** | `config.tools.hooks`（`preToolUse`/`postToolUse`/`stop`）与 `denyRules`，在 `ToolRegistry.execute` 内确定性阻断 |
| S19 | 并行安全工具调用 | **已实现** | `context.maxParallelToolCalls`，标记只读工具 `parallelSafe`，并行执行只读、写/exec 作屏障；SSE 用 `id` 配对 |
| S8 | 外部 Watchdog / 停滞检测 | **已实现（进程内）** | 连续重复工具调用停滞检测 + 进展 Watchdog 中止、`lastProgressAt`、`audit({type:'watchdog_stop'})` |
| S3 | Inline & Spill 上下文与链式召回 | **已实现** | 上下文装配内联 ID + 摘要，超预算 Spill 到 `memory_search` 续读入口；REST 检索返回 `nextCursor` / `linkedIds` 支持多跳 |
| S5 | 异步 `start()` / `stop()` 与后台作业 | **已实现** | `shell_exec.run_in_background` + `job_output` / `job_list` / `job_kill`；运行中允许继续提交新消息与并发 run |
| S1 | Router / Worker 双层与任务委派 | **已实现** | `delegated_run` 工具，Worker 独立 `sessionId` 与受限工具集，只回传摘要；多 run 并发与 `POST /api/tasks` |
| S22 | 审计事件规范与可观测性 | **已实现（不含 benchmark）** | 固定 `audit` 事件类型（含 `approval_decision`）、`GET /api/audit?type=&since=` 过滤、`GET /api/stats` 汇总成功率/token 与保留策略 |

### P2：迈向主动、自进化的个人智能体

| 编号 | 主题 | 状态 | 计划内容 |
| --- | --- | --- | --- |
| S10 | 离线 Dreaming / Sleep-time | **已实现（手动/定时，默认关闭）** | `src/memory/dreaming.js` + `POST /api/dream`，对照消息校验记忆、合并重复、关闭矛盾、生成 `insight`，预览确认后应用；见上方 P2 增量 |
| S16 | 可执行技能库与自编译 | **部分实现（MVP）** | 已实现：`~/.spa/skills/<name>/SKILL.md`、frontmatter 解析、`skill_list` / `skill_load` 渐进披露、使用统计（加载/成功/失败）、CLI `skills` 管理、按任务结果记录技能成效。未实现：从已验证轨迹自动编译候选技能、人工准入队列与版本演进 |
| S4 | 受控主动执行 | **已实现（仅提案，默认关闭）** | `agent.proactive`（默认关闭），仅对高置信候选做只读准备并入 `source:'proactive'` 记忆，经用户确认后交付；Web 手动扫描/刷新（SSE `proactive_suggestion` 推送未实现） |
| S2 | Thread / Trigger 订阅直通 | **已实现（Fast/Slow Path，默认关闭）** | `threads` / `subscriptions` / `triggers` / `thread_events` / `trigger_dispatches` 表与 Fast Path / Slow Path 事件分发 |
| S13 | 记忆链接演化与类型化关系 | **已实现** | `supports` / `contradicts` / `causes` / `refines` 关系、按 relation 过滤、`evolveMemory(id)` 并写审计留痕（旧 `related` 兼容） |
| S15 | 实体/关键词/时间四信号检索 | **未实现** | `entities` 列、实体重叠打分、时间意图解析与 top-N 重排 |
| S20 | MCP 规范演进与能力扩展 | **未实现**（`nextCursor` 与 server→client `ping` 已实现） | `listResources` / `listPrompts` / `readResource`，协商新规范 `server/discover` 与 `_meta.protocolVersion`，支持 Streamable HTTP 传输，细化 MCP 工具风险分级 |
| S21 | 系统级助手操作规范 | **未实现** | 桌面系统通知、全局暂停热键、文件写入 diff 预览卡片、项目 `AGENTS.md` 规范按需加载 |

## 指导原则

后续演进保持 v0.1.0 的核心约束（参考 [研究备忘录 §0 / §3.1](research/super-agent-ideas.md#0-诚实性声明与核心结论)）：

- **local-first**：`spa.db` 仍是唯一持久状态，零第三方核心依赖，执行环境留在用户机器；不为了概念引入云端依赖。
- **隐私与安全**：密钥仅经 `env:VAR` 解析；审批策略与工作区边界不可被后续 Hook 放宽；会额外调用 LLM 的能力（S4/S10）必须默认关闭或显式确认。
- **少打扰，多成事**：以人的注意力为稀缺资源，主动/后台能力只在规则允许时行动，结果可预览、可撤销、可审计。
