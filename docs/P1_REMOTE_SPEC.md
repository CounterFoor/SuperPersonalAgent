# SPA P1 + 远程移动端实现规格（工作契约）

本文是并行实现时的内部接口契约。所有改动必须保持 `npm test` 现有 139 项测试通过，新增行为必须有离线、可重复的测试（临时目录 + 本地 mock，不访问真实网络）。运行时零第三方依赖（仅 Node 内置模块）。配置默认值已写入 `src/config.js`。

## 0. 文件所有权（并行时禁止修改他人文件）

| 工作流 | 负责文件 | 测试文件 |
|---|---|---|
| A 记忆 | `src/memory/index.js`, `src/memory/consolidation.js`, 可新增 `src/memory/layers.js` | `tests/p1_memory.test.js` |
| B 工具 | `src/tools/index.js`, `src/tools/builtin.js`, 可新增 `src/tools/jobs.js`, `src/tools/hooks.js` | `tests/p1_tools.test.js` |
| C 核心 | `src/core/agent.js`, 可新增 `src/core/watchdog.js`, `src/core/delegator.js` | `tests/p1_agent.test.js` |
| D 服务 | `src/server/index.js`, 可新增 `src/server/audit.js`, `src/server/stats.js`, `src/server/tasks.js` | `tests/p1_server.test.js` |
| E 远程 | `src/remote/*`, `src/relay/*`（全部新文件） | `tests/p1_remote.test.js`, `tests/p1_relay.test.js` |
| F 移动端 | `src/mobile/*`（全部新文件） | `tests/p1_mobile.test.js` |
| 主控 | `src/config.js`, `src/cli.js`, `scripts/verify.mjs`, 文档, 包脚本 | 集成验证 |

测试文件名必须是 `tests/p1_*.test.js`（Node 测试运行器自动发现）。不要改已有测试文件。

## 1. 记忆（A）

### S9 分层 Core Memory
- `profile` 表新增列 `block TEXT NOT NULL DEFAULT 'human'`（迁移用 `PRAGMA table_info` + `ALTER TABLE`，兼容旧库）。允许块：`human`、`persona`、`active_task`、`general`；未知块归 `human`（或直接拒绝？统一用 `normalizeBlock`，未知→`human`，但 API 校验可拒绝）。
- `setProfile(key, value, { importance = 0.7, block } = {})`：保留旧签名；如果 `block` 未提供，默认沿用该 key 现有 block，否则 `human`。
- `listProfile({ block = null, limit = null } = {})`：旧调用 `listProfile()` 仍返回全部（带 `block` 字段）。
- `getProfileText(limitChars = 4000, { blocks = null } = {})`：按块输出，建议格式：
  ```
  <core_memory block="human">
  key: value
  </core_memory>
  ```
  每块字符上限取 `config.memory.layers.blocks[block]`（`config` 为构造时传入），未配置用默认 `{human:1200, persona:1200, active_task:800}`；`limitChars` 仍作为总上限（取 min）。`memory.layers.enabled === false` 时退化为旧的 `key: value` 平铺格式（保持旧测试通过）。
- `profilePatch({ block, set = {}, remove = [] })`：返回 `{ block, updated: [...], removed: [...] }`；对 set 每项做 setProfile（importance 可不在 patch 中）。`remove` 删除 key。
- `getProfileStats()` → `{ blocks: { human: { entries, chars, maxChars }, ... }, totalEntries, totalChars }`。
- `getMemoryStats()` / `memoryStats()` 保持旧字段并追加 `profileBlocks`、`layers` 统计。`config.memory.layers` 可能不存在时使用默认。

### S14 时序有效性
- `memories` 表已有 `validFrom, validTo, supersededBy`；新增 `supersededReason TEXT` 列（迁移）。
- `addMemory` / `proposeMemory` 接受 `validFrom`, `validTo`, `supersededReason`? addMemory 接受 `validFrom`, `validTo`；存储 NULL 表示无界。
- `_selectMemoryRows` / `searchMemories` / `listMemories` 接受 `asOf`（ISO 字符串，默认 null）：asOf 非空时仅返回 `(validFrom IS NULL OR validFrom <= asOf) AND (validTo IS NULL OR validTo > asOf)`。`includeExpired` 默认 false（现有行为已是 false）；提供 `asOf` 时应以 asOf 判断有效期。
- `supersedeMemory(oldId, newId, reason = '')`：写入 `supersededReason`。
- `approveMemory(id, { replaceIds = [], reviewedBy = 'user', reason = '' } = {})`：替换旧记忆时 `supersededBy = id` 且 `supersededReason = reason || 'replaced by ' + id`。
- `searchMemoriesPage(query, { k = 6, kind = null, asOf = null, cursor = null, linkedDepth = 1, ... })` → `{ items, nextCursor, linkedIds }`：
  - 前 `k` 条为普通检索结果；`nextCursor` 为不透明字符串（base64url JSON `{offset, query, kind, asOf}`）或 null；`items` 全量结果中按 cursor offset 分页（一次最多 100）；`linkedIds` 为结果中每个 memory 的一跳 linked id 去重列表（去掉已在 items 中的）。
  - 提供 `getMemoriesByIds(ids)` 按 id 返回（保持传入顺序，忽略不存在）。
- `consolidation.extractMemories`：解析模型 JSON 时兼容新格式 `{ operations: [{op:'add'|'update'|'invalidate'|'supersede', id?, content?, kind?, importance?, validFrom?, validTo?, reason?}] }`，同时保留旧格式 `{memories:[...], profile:{...}, invalidate: [...]}`。
  - `add` → 正常 addMemory/proposeMemory（带 validFrom/validTo 若提供）。
  - `update` → 若 `memory.updateMemory` 支持则更新 content/importance/validFrom/validTo；在 propose 模式下生成 `proposeMemory` 提案并在 `conflictWith/reason` 中记录 `update:<id>`（简单起见：propose 模式下一律 propose 新内容；approve 时用 replaceIds 替换旧 id；测试可通过返回 ops 验证）。
  - `invalidate` → `supersedeMemory(id, null, reason)`？若 old 需要 supersededBy 非空外键，则用 `updateMemory(id,{validTo: now, supersededReason: reason})`；同时支持 `{id, validTo}`。
  - 返回值保留 `{memories, profile, errors}` 并追加 `{operations: [...], invalidated: [...]}`。
- 以上所有方法同步/异步保持现有习惯（除 `addMemory/proposeMemory/searchMemories` 现有 async）。

### S3 支撑 / S22 支撑
- `searchMemoriesPage` 见上。
- `listAudit({ limit = 100, sessionId = null, type = null, since = null, offset = 0 } = {})`：`type` 支持单值或数组；`since` ISO 字符串按 `createdAt >= since`；按 id DESC；返回旧格式数组。新增 `getAuditCount({sessionId, type, since})`。
- `pruneAudit({ maxEntries = 5000, retentionDays = 30 } = {})`：删除超过 retentionDays 或超出最新 maxEntries 的旧记录，返回 `{deleted}`。仅在显式调用时执行（server 启动/定时调用）。
- 注意 `_mapMemory`、`_selectMemoryRows`、`addMemory` 的所有 SQL 列顺序要一致；所有迁移幂等。旧测试不得回归。

## 2. 工具（B）

### S18 确定性 Hooks & 命令策略
- `tools.denyRules`: 数组，条目可为字符串（按工具名精确匹配，或当工具是 `shell_exec` 时视为对 command 的正则）或对象 `{id?, tool?, pattern?, flags?}`。对象：`tool` 缺省 `'*'`；`pattern` 为正则字符串（对 `shell_exec` 匹配 `args.command`，对其他工具匹配 `JSON.stringify(args)`）。非法正则不得崩溃：忽略该规则（可记录警告到 `meta`）。命中 → 拒绝且**不执行 handler**，错误包含 `denied by policy` 或 `deny rule`。
- `tools.hooks.preToolUse`: `[{id?, tool?, match?, action:'deny'|'ask', reason?}]`；`tool` 支持精确名或 `'*'`，`match` 正则对 `shell_exec.args.command` 或 `JSON.stringify(args)`；`deny` 直接返回失败（不得执行）；`ask` 强制走审批（即使 `read` 工具或 `allow` 模式），审批被拒则失败。**Hook 不得放宽审批**（不接受 `allow` 动作）。
- `tools.hooks.postToolUse`: `[{id?, tool?, match?, action:'deny'|'flag', reason?}]`；对结果 `output`/`error` 匹配；`deny` 把成功结果改为 `{ok:false, error:'blocked by postToolUse hook: ...'}`；`flag` 在 `meta.hookFlags` 数组追加。
- `tools.hooks.stop`: 供 Agent 在最终回答前调用 `registry.runStopHooks(finalAnswer)` → `{blocked:boolean, reasons:string[]}`；规则 `{id?, match?, action:'deny'|'warn', reason?}` 对 finalAnswer 正则匹配；`deny` 阻断。Agent 拿到 blocked 时抛出 `AgentError` 码 `STOP_HOOK_DENIED` 并写审计（C 负责接入）。若 registry 无此方法向后兼容。
- 需要 `registry.evaluatePreHooks(name,args)`、`registry.runPostHooks(name,args,result)`、`registry.runStopHooks(text)`（导出以便测试）。所有 hook 在 `execute` 内确定性执行，并在 `meta` 中返回 `hooks` 命中信息。审批决定审计：`_checkApproval` 在做决策（allow/deny/ask 结果）后写 `memory.audit({sessionId: ctx.sessionId, type:'approval_decision', data:{tool, risk, decision:'allow'|'deny', reason, mode}})`（try/catch）。
- `tools.approval` 等现有逻辑不回归；hook `ask` 触发审批时也要写 `approval_decision` 审计。

### S19 parallelSafe 标记
- `register` 保存 `parallelSafe`：工具显式提供时用之，否则 `risk === 'read'` 且工具名不在 `['skill_load']` 时默认 true。`list()` 输出 `parallelSafe`。工具定义可显式 `parallelSafe:false`。
- 给所有内置只读工具显式/正确标记（`fs_read`, `fs_list`, `fs_search`, `time_now`, `memory_search`, `profile_get`, `skill_list` 为 true；`skill_load` 为 false；写/exec/network/privacy 为 false）。

### S5 后台作业
- 新增 `src/tools/jobs.js` 导出 `JobManager`：
  - `constructor({ maxJobs=16, maxOutputBytes=1048576, retentionMs=3600000, spawnImpl? } = {})`
  - `create({ command, cwd, timeoutMs?, ownerSessionId? })` 启动后台进程（实际 spawn 逻辑在 builtin `shell_exec` 或 JobManager 内，需跨平台：Windows `powershell.exe -NoLogo -NoProfile -NonInteractive -Command`，POSIX `/bin/sh -lc`；`windowsHide:true`；分离进程组以便 kill 进程树），返回 `{ jobId, status:'running', pid }`。
  - 累积 stdout/stderr 到上限（超过截断并标记），`getOutput(jobId)` → `{ jobId, status:'running'|'completed'|'failed'|'killed', exitCode, stdout, stderr, truncated, startedAt, endedAt }`；`list()`；`kill(jobId)` 杀进程树并返回状态；`cleanup()`（过期作业及计时器，`stop`/close 时）。
- 内置工具新增（共 +4 个）：`shell_exec` 参数增加 `run_in_background`（boolean，默认 false），true 时返回 `{jobId, status:'running'}`；新工具 `job_output`（read，`{job_id}`）、`job_list`（read，`{}`）、`job_kill`（exec，`{job_id}`）。`job_kill` 按风险走审批。`createBuiltinTools({..., jobManager})` 接收可选 `jobManager`，否则内部创建并挂到返回工具上？为让 registry 能共享，`ToolRegistry` 构造时创建 `this.jobs = new JobManager(config.tools.jobs)` 并传入 builtin（但 `createBuiltinTools` 在 server 里先创建；需在 server 中创建 `JobManager` 并传 registry & builtin）。**契约**：server 负责 `const jobManager = new JobManager(config.tools?.jobs); new ToolRegistry({..., jobManager}); createBuiltinTools({..., jobManager})`；`ToolRegistry` 增加 `this.jobManager = opts.jobManager || null`。
- 测试注意 Windows 上杀进程树/清理要稳健（重试、等待事件）。

### S9 / S22 工具
- 新内置工具 `profile_patch`（write）：参数 `{ block?: 'human'|'persona'|'active_task'|'general', set?: object, remove?: string[] }`；调用 `memory.profilePatch({block, set, remove})`；返回 JSON。若 memory 无此方法则错误。
- 工具总数从 17 → 21（`profile_patch`, `job_output`, `job_list`, `job_kill`）。文档由主控更新。

## 3. Agent 核心（C）

### S19 并行只读工具
- `config.context.maxParallelToolCalls`（默认 4，最小 1）。在工具调用循环中，将连续的 `parallelSafe === true` 且 `risk === 'read'` 的调用分批并发（`Promise.all`）执行；任何非并行安全调用作为屏障单独顺序执行。保持每条调用的 stall 检测、参数解析、事件 `tool_call`、`tool_result`（按 id 配对，结果按原始顺序 emit 到 messages/evidence）与现有行为一致。并发时 `emit tool_result` 顺序按批次原始顺序（或完成顺序都行，但 id 必须正确）；`evidence` 仍在 `safeTaskUpdate` 中按 step 汇总。
- 保持审批语义：如果只读工具被 preToolUse hook 升级为 `ask`，并发批次中可同时发起审批（server 的 approvals Map 支持多个）。
- 提取 helper（如 `executeToolCalls`）便于测试；不改变最终答案与任务校验逻辑。

### S3 Inline & Spill 上下文与链式召回
- 记忆检索改用（若存在）`memory.searchMemoriesPage(textInput, {k, cursor:null, linkedDepth:1})`，否则回退 `searchMemories`。`memory_context` 事件包含 `memories`（同旧字段）并新增 `spilledCount` 与可选 `linkedIds`。
- 内联预算 `memory.maxInjectChars`：优先完整内容，超过预算时按「ID + 首段摘要（约 160 字符）」内联，超出数量记为 spill；在 system prompt 追加可用召回提示（例如 `Some memories are stored but omitted; call memory_search with a more specific query to retrieve them.`）并在运行时上下文中保存 spill 列表，使 `memory_search` 工具在结果中附带 `spilledIds`？简单契约：agent 把 spill 信息通过 `ctx.spill` 传给工具（registry.execute ctx 新增 `spillIds`）；`builtin.memory_search` 若 ctx.spillIds 非空，在输出末尾或 JSON 中附 `spillHint`。更简单可靠：内联的每条超预算记忆写为 `- [id] 摘要…（已截断，完整内容可用 memory_search("id") 查询）`；`memory_search` 增加按 id 查询：若 `query` 匹配已存 id 则返回对应完整记忆（用 `memory.getMemoriesByIds`）。**不需要改工具 schema**，agent 只负责预算/摘要与提示；B 负责 `memory_search` 支持 `id:` 前缀或 JSON 输出？为避免耦合，A 的 `getMemoriesByIds` + C 的 prompt 提示已足够：`memory_search` 当前是查询，可通过 memory agent 在 search 中支持按 id 匹配（`query` 等于 id 时返回）。C 只需实现 spill 摘要与提示，不要求工具改动。
- 链式：`memory_context` 事件携带 `linkedIds`；若检索结果有 `linkedIds`，在 system prompt 中展示一跳关联 id 与摘要（若预算允许），用户可以追问多跳。

### S17 只读失败反思
- `reflectFailure` 对 `risk === 'read'` 的工具失败记录 `kind:'reflection_step'`（record 中 `reflection_step: true`、`kind:'reflection_step'`、memory tags 包含 `reflection_step`，memory kind 仍 `insight`），并确保只触发一次（已有 signature 去重）。失败的读工具也进入 evidence（现有行为）。

### S8 Watchdog
- 新增 `src/core/watchdog.js` 导出 `Watchdog`（或 `createWatchdog`）：按 `intervalMs` 检查 `getLastProgress()`，超过 `stallMs` 时调用 `onStall({elapsedMs})` 一次并停止；`start()/stop()`。测试用假计时（可注入 `setIntervalImpl/clearIntervalImpl/nowImpl` 或短毫秒）。
- Agent 每步、每个工具结果、流式事件更新 `lastProgressAt`（Date.now()）；`memory.updateTask` patch 增加 `lastProgressAt`（ISO 字符串，A 在 agent_tasks 加列 `lastProgressAt TEXT` 并在 `_mapTask` 映射——请 A 添加）。当 `config.watchdog.enabled` 且 `watchdog.stallMs > 0` 时 Agent 启动 Watchdog；触发时 `controller.abort`（用独立内部 AbortController 与调用方 signal 合并，或直接通过 abort 控制 provider 请求——实现方式自定），写 `memory.audit({sessionId, type:'watchdog_stop', data:{taskId, elapsedMs, lastProgressAt}})`，finishTask('stalled', {error:'watchdog stop'})，抛出 `AgentError` 码 `WATCHDOG_STOP`。可选新增 CLI/脚本外部进程由主控处理，但 Agent 内 watchdog 行为必须可测。
- 为不破坏现有 signal 语义，内部创建 `runController`，把外部 signal 的 abort 转发给它；所有内部流/工具调用使用 `runController.signal`（现有 `signal` 引用逐个替换）。

### S1 委派（Router/Worker）与 S5 异步 start/stop
- 在 `src/core/delegator.js` 导出 `async function delegateTask({ parentAgent, input, allowedTools = null, maxSteps = null, signal, onEvent = () => {} })`：
  - 创建独立会话（`memory.createSession({ title: 'Worker: ' + input.slice(0,60) })`）。
  - 构造受限 registry：仅保留 `allowedTools` 中列出的工具（若为 null/省略，默认只允许只读工具 `risk === 'read'` 且非 MCP？简单默认：`parallelSafe/read` 工具），通过包装 `ToolRegistry` 或新对象（`get/has/schemas/list/execute` 委托原 registry，但 `has/schemas` 仅暴露允许集合；execute 拒绝越权名）。不能放宽原审批/边界。若父 Agent 有 `onApproval` 传递（委派内写工具需审批，但默认无写工具）。
  - 用父 Agent 相同 provider/config/workspace/skills，`new Agent({... restrictedRegistry, onApproval: parentAgent.onApproval})`，调用 `run({sessionId, input, signal, onEvent, noExtract:true, noCompact:false})`；返回 `{ workerSessionId, workerTaskId, summary: result.answer.slice(0, 4000), steps, usage, verified, status:'completed' }`；错误时返回/抛出？让错误抛给调用方/工具。只回传摘要与元数据，不把整个 worker 对话返回。
  - `allowedTools` 校验：只允许存在的工具名；不允许 `delegated_run` 递归（过滤）。
- `Agent.prototype.start({sessionId, input, ...opts})`：创建内部 AbortController（若 opts.signal 也联动），立即返回 `{ runId, promise }`；`Agent.prototype.stop(runId?)` 触发 abort（不带 runId 则停所有本次 start 的 run），promise 以 AgentAbortError reject。保留现有 `run()` 签名与行为。`Agent` 支持同 session 多个 run 并发（不做全局锁；任务/证据写入用现有 memory）。
- `POST /api/tasks` 由 D 实现：调用 `agent.start()` 异步执行，立即返回 `202 {taskId, sessionId, runId, status:'running'}`；任务状态写入 `memory.createTask` 在 Agent 内部自动发生；D 还需能查询任务列表/详情。为避免 `taskId` 未知时挂起，D 可预生成 taskId 传入？Agent.run 当前自己创建 task；D 返回 `runId` 并在 run_start 事件拿到 taskId；`POST /api/tasks` 可同步等待到第一个 `run_start`? 简单实现：`agent.start` 同步返回后，等待 `run_start` 事件（通常立刻）或轮询 memory.listTasks 找到 goal 匹配；约定 `Agent.start` 在创建 run 前可选 `runId` 并在事件 `run_start` 中包含 `taskId`；D 的 `/api/tasks` 返回 `runId` 与 `taskId`（从 `run_start` 事件捕获，最多等待 2s，捕获不到则 `taskId:null`）。`GET /api/tasks` 列出 `memory.listTasks`，`GET /api/tasks/:id` 返回任务与关联运行状态；`POST /api/tasks/:id/resume` 调 `agent.resumeTask`。
- `delegated_run` 工具（由 D 在 server 中注册到 registry）：参数 `{input:string, allowed_tools?: string[], max_steps?: integer}`，风险 `'exec'`（需审批，或用户 `tools.allow` 放行），handler 调 `delegateTask({parentAgent: currentAgent, ...})` 返回 JSON 摘要。D 需与 C 的 delegator 导出匹配；toolRegistry 注册在 server 中（不入 builtin，以免 builtin 依赖 Agent）。若工具需要 parentAgent 但目前 server 每次请求创建 Agent：handler 可新建/复用 parent Agent（同配置，registry 为当前 registry）——因为 delegateTask 只需 memory/provider/config/workspace/skills/onApproval。`delegated_run` 注册到 registry 时使用 `ctx.sessionId` 作为 parentSessionId；`delegateTask` 接受 `parentSessionId` 可选（C 实现）。

## 4. 服务（D）

- 审计规范（`src/server/audit.js` 可选）：导出 `AUDIT_TYPES` 常量：
  `run_start, run_end, tool_call, approval_decision`（B 已写）, `watchdog_stop`, `task_started, task_finished, memory_proposed, memory_approved, memory_rejected, session_created, session_deleted, remote_connect, remote_auth_failure, remote_disconnect`。
  在 server 的关键处写审计：run_start/run_end、task 生命周期（若 Agent 未写则由 server 在事件回调写）、session create/delete、approval respond 若 B 已写不重复（B 的 registry 写 approval_decision；server 只对直接解析审批写兜底？避免重复：由 B 写；server 不写 approval_decision）。
- `GET /api/audit?type=&since=&limit=&offset=`：调用 `memory.listAudit({limit, sessionId, type: type ? [type] : null, since, offset})`（若 memory 尚无过滤参数，server 兼容回退：先取较多再过滤）。
- `GET /api/stats`：从 `memory` 聚合：`{ generatedAt, runs:{total, active, completed, failed, cancelled, successRate}, tokens:{input, output, total}, tasks:{total, byStatus, completed, ...}, tools:{calls, failures, byName}, approvals:{total, allowed, denied}, memory:{total, byKind, pending}, audit:{total, byType}, sessions:{total}, uptimeSec, version }`。run 统计保存在 server 内存 `runStats`（每次 run 结束/错误更新），审批统计由 server 在解析审批时累加（或读 audit）；token 从 run 的 usage 事件累加（需捕获 events）。持久化跨重启可选：从 audit `run_end` 数据恢复（bounded），或者提供内存统计 + 审计聚合（`audit` 中 run_end 存 usage/status/steps）。**要求**：`/api/stats` 对测试有两个 run 后返回正确 successRate/tokens/tools 计数。
- 审计保留：启动时与定时（`unref()` timer，hourly）调用 `memory.pruneAudit({maxEntries: config.audit.maxEntries, retentionDays: config.audit.retentionDays})`；关闭时清理定时器。
- 多 run 并发：审查现有 `/api/chat` 是否限制同一 session 或全局；允许并发（S1 多 run 并发），`POST /api/chat` 不再因已有 run 返回 409（若存在该逻辑）。`/api/cancel` 按 runId；`/api/approvals/:id` 与 runId 归属保持。
- `POST /api/tasks`、`GET /api/tasks`、`GET /api/tasks/:id`、`POST /api/tasks/:id/resume`（S1）；`GET /api/jobs`（若有 jobManager，返回 `jobManager.list()`）。
- `GET /api/memories` 支持 `asOf`、`status`、`cursor`（若 q 且 `memory.searchMemoriesPage` 存在，返回 `{memories, nextCursor, linkedIds}`，否则旧格式 `{memories}` 并保留兼容，新增字段不破坏测试）；`GET /api/profile` 支持 `block`；`PUT /api/profile` 接受 `block`。
- 静态 `/m/` 映射到 `src/mobile/`（F 负责文件；D 在 serveStatic 中添加 `/m/` 与 `/m` 前缀到 `src/mobile` 的目录映射，拒绝路径穿越）。`GET /api/state` 增加 `jobs` 概览/计数、`audit`、`skills` 可选；不删除旧字段。
- 注册 `delegated_run` 工具（执行 S1）。`/api/state` 的 tools 列表自动包含。
- 全部现有 139 项测试必须通过；尤其旧 `/api/chat` 测试可能断言特定事件顺序，保持顺序。

## 5. 远程访问与移动端（E、F）

目标：鸿蒙浏览器（以及 Android/iOS 浏览器）通过手机端 PWA 访问主机 Agent，流式显示输出、下发指令、查看主机全部信息与任务/记忆/审计/统计/审批，全双工 WebSocket；支持 **直连 Mac Studio** 与 **服务器中转** 两种模式；链路安全：TLS、设备配对、端到端加密（E2EE）、防重放、防 MITM、速率限制、审计；任何中转节点/端口被劫持也无法读取或篡改/冒充。

### 协议（E 实现 host/gateway + relay + crypto；F 按此实现浏览器端）
- WebSocket 消息为 JSON 文本帧。
- **配对邀请**（host 生成，CLI 输出）：
  ```
  { v:1, room: '<base64url 16B>', psk: '<base64url 32B>', relayUrl: 'wss://relay.example/ws', hostPub: '<base64url ed25519 raw 32B>' }
  ```
  直连邀请可额外字段 `directUrl: 'wss://host:8443/ws'`。URL 形式：`spa://pair?d=<base64url(JSON)>` 或 `https://relay.example/m/#pair=<base64url(JSON)>`。
- **房间**：relay 按 `room` 配对 1 个 host 与 1 个 client，最多 2 端；超限/重复角色拒绝。relay 只转发帧，不解析加密负载。
- **E2EE 握手**（WS 建立后；host 与 mobile 各持 Ed25519 身份密钥 + X25519 临时密钥）：
  1. Client → Host: `{t:'hello', v:1, room, clientPub, clientEph, clientNonce}`（b64url）。
  2. Host → Client: `{t:'challenge', v:1, hostPub, hostEph, clientNonce, hostNonce, sig}`，`sig = Ed25519(hostKey, SHA256('spa-auth-v1|' + room + '|' + clientPub + '|' + clientEph + '|' + hostPub + '|' + hostEph + '|' + clientNonce + '|' + hostNonce))`。
  3. Client 验证 hostPub 等于邀请/已固定的 hostPub，验签；计算 `shared = X25519(clientEphPriv, hostEph)`；`secret = HKDF-SHA256(ikm=shared, salt=SHA256(room + clientNonce + hostNonce), info='spa-e2ee-v1', len=64)`；`k_c2h = secret[0..32]`, `k_h2c = secret[32..64]`；`proof = HMAC-SHA256(psk, 'spa-pair-v1|' + transcriptHash)`；Client → Host `{t:'auth', v:1, clientPub, sig: Ed25519(clientKey, transcriptHash), proof}`。首次配对（clientPub 不在 host 的已授权 devices）必须带有效 proof；已授权设备重连可省略 proof 或携带均可，由 host 校验 sig + 是否已授权。
  4. Host 验 host 自身、client sig、proof（未授权设备时用 psk 常数时间比较；配对窗口内允许）、检查 room；`Host → Client: {t:'ready', v:1, hostPub, clientPub, sessionId}`。之后所有 payload 用 AES-256-GCM 加密封装：
     `{t:'enc', d:'c2h'|'h2c', seq:<nonce integer>, ct:<base64url(iv[12] || ciphertext || tag[16])>}`；AAD = `'spa-frame-v1|' + d + '|' + seq`；随机 12B IV；每个方向 seq 严格递增，接收方记录最大 seq 并拒绝重复/过旧（允许窗口 0 之外直接要求 seq > lastSeen；乱序容忍小窗口 32 用 bitmap，或简单严格递增——WebSocket 有序，严格递增即可但需防重放：要求 seq > lastSeen，拒绝重放）。最大明文 256KiB。握手消息也设大小上限与超时（10s）。
  - 密钥只在内存；PSK 不发送；relay 看到的是未知密文。host 的 Ed25519 私钥保存在 `~/.spa/data/remote-host-key.pem`（PKCS8 PEM，mode 0600，首次自动生成）；已授权设备 pubkey 列表保存到 `~/.spa/data/remote-devices.json`（或 config.remote.devices）；配对成功后自动加入。
  - psk 比较必须 `timingSafeEqual` 且校验长度；签名使用 `crypto.sign(null, data, key)` / `crypto.verify`。
- **直连模式**：`startDirectRemote({config, localBaseUrl, hostKey, ...})` 启动 HTTPS server（`config.remote.direct.cert/key` PEM 路径；缺失则报清晰错误，不自动生成自签名给公网）监听 `direct.host:direct.port`；`/ws` 升级后执行同一 E2EE 握手（TLS 提供传输层保护 + E2EE 提供端口/代理劫持防护）；校验 `Origin` 必须是允许的 HTTPS origin（配置 `direct.allowedHosts` 或与 Host 一致）；同时可静态提供 `/m/`（从 `src/mobile`）。也可通过 `startGateway` 单独暴露 WS upgrade。直连需用户自备受信任 TLS 证书（Let's Encrypt 等）或反代；文档说明。
- **中转模式**：`startRelayClient({config, localBaseUrl, hostKey, relayUrl, room, psk, ...})`：主动连接 `wss://relay/ws?role=host&room=...`（Node 全局 WebSocket 客户端若可用，否则用 `src/remote/ws-client.js` 自实现）；断线指数退避重连（1s..30s，带抖动）；与手机完成 E2EE 握手后收发加密帧；将解密后的 RPC 分发到本机 HTTP API。
  - Relay：`src/relay/server.js` 导出 `startRelay({host, port, cert, key, silent})` 并可独立运行 `node src/relay/server.js --host 0.0.0.0 --port 9443 --cert ... --key ...`；实现 RFC6455 WebSocket 服务端（零依赖）；路径 `/ws`：host 连接 `?role=host&room=...`，client `?role=client&room=...`；room 校验 `^[A-Za-z0-9_-]{16,64}$`；同 room 最多 1 host + 1 client；端点断开通知另一端并清理；仅转发帧（对二进制/文本原样，限制 512KiB、速率限制 per-connection、`ping/pong` 心跳 30s，空闲 90s 关闭）；不做任何解密。可选 `/m/` 静态托管移动端（从 `src/mobile`，由 F 提供；relay 可从同一仓库读取）。TLS 使用 `cert/key` 配置（PEM）；无 TLS 时仅允许 `127.0.0.1/localhost` 监听否则拒绝启动（防止明文公网）。
  - 客户端实现 `src/remote/ws.js`：`createWebSocketServer`（attach to http/https server 或 standalone）、`connectWebSocket(url, {headers, timeoutMs})`（基于 `node:http`/`node:https` 的 upgrade，支持 wss；Node 内置 WebSocket 亦可作为回退）；处理分片/掩码/控制帧/ping/pong/close，服务端必须校验客户端掩码，拒绝未掩码帧。
- **Host 侧 Gateway/RPC**：`src/remote/gateway.js` 导出 `dispatchRpc({method, params, baseUrl, sessionId, fetchImpl, emit, activeRuns?})`（或 `createGateway({localBaseUrl, fetchImpl})` 返回 `{handle(msg, send), onEvent?}`）。加密通道明文是 JSON：
  - 请求 `{id, method, params}` → 响应 `{id, result}` 或 `{id, error:{message, code}}`。
  - 事件 `{event:'chat.event', data:{runId, ...sseEvent}}`；`{event:'run.finished', data:{runId, taskId, status, usage}}`；`{event:'run.error', data:{runId, error}}`；`{event:'state.changed', data:{...}}`（可选）。
  - RPC 方法（至少）：
    - `ping` → `{ok:true, ts}`
    - `state.get` → GET `/api/state`
    - `sessions.list` → GET `/api/sessions`
    - `sessions.get {id}` → GET `/api/sessions/:id`
    - `sessions.create {title?}` → POST `/api/sessions`
    - `sessions.delete {id}` → DELETE `/api/sessions/:id`
    - `chat.send {sessionId?, message, provider?}` → 发起 POST `/api/chat`（SSE 流）；立即返回 `{runId}`（从 SSE `run_start` 取得后 resolve；超时 5s 返回 `{runId:null}`），后台持续把每个 SSE 事件 emit 成 `chat.event`，流结束 emit `run.finished`；支持同时多个 run。若 HTTP 非 200/SSE error 则 reject。
    - `runs.cancel {runId}` → POST `/api/cancel`
    - `approvals.respond {approvalId, decision, runId?}` → POST `/api/approvals/:id`
    - `memories.list {q?, kind?, status?, limit?, asOf?, cursor?}` → GET `/api/memories?...`（返回 body）
    - `memories.add {content, kind?, importance?}` → POST `/api/memories`
    - `memories.delete {id}` → DELETE
    - `memories.approve {id, replaceIds?}` / `memories.reject {id, reason?}` → POST
    - `profile.get {block?}` → GET `/api/profile`；`profile.set {key, value, importance?, block?}` → PUT；`profile.delete {key}` → DELETE
    - `tasks.list {limit?}` → GET `/api/tasks`；`tasks.get {id}` → GET `/api/tasks/:id`；`tasks.create {input, sessionId?, provider?}` → POST `/api/tasks`；`tasks.resume {id}` → POST `/api/tasks/:id/resume`
    - `tools.list` → GET `/api/tools`；`skills.list` → GET `/api/skills`（D 需加该路由，可选；若无则 `state.get` 替代）；`audit.list {type?, since?, limit?, offset?}` → GET `/api/audit?...`；`stats.get` → GET `/api/stats`；`jobs.list` → GET `/api/jobs`。
  - 错误脱敏（redact secrets），未知方法返回 `-32601`。
  - 限制：请求参数大小上限；每连接并发请求上限（如 16）；`chat.send` 单连接并发 run 上限 4；鉴权失败/握手失败写审计 `remote_auth_failure`（需要 host 侧 memory；可由 gateway 的 `audit` 回调传入 `memory`，`startRelayClient/startDirectRemote` 接受可选 `memory` 与 `audit` 函数）。
- E 需要导出便于测试的纯函数：crypto 握手/帧加解密（`performHostHandshake`, `performClientHandshake` 或 `createHostSession/createClientSession`），relay 服务，gateway。测试至少覆盖：握手成功、错误 psk/篡改签名/错误 hostPub 失败、重放/乱序被拒、relay 只转发密文且不持有密钥、gateway 的 state/sessions/chat SSE 事件（用本地假 HTTP server）、直连 TLS（如环境有 openssl 可生成临时证书；没有则跳过 TLS 用例，使用 http upgrade 测试核心）。
- Node 版本要求 ≥22.13，`crypto` 支持 X25519/Ed25519/HKDF；浏览器 WebCrypto 支持 P-256/ECDH 而不支持 X25519（Safari 较新支持 X25519 但 HarmonyOS 浏览器不一定）。**为兼容移动浏览器，ECDH 统一改用 P-256（prime256v1）**，签名用 Ed25519？浏览器 WebCrypto 支持 Ed25519 较新，不一定。改用 **ECDSA P-256 / SHA-256** 签名（WebCrypto 普遍支持）。Host 端 Node 用 `crypto.createSign('SHA256')`/`createVerify` 或 `crypto.sign('sha256', data, {key, dsaEncoding:'ieee-p1363'})`；浏览器 `ECDSA` + `SHA-256`。公钥统一为 **SPKI DER 的 base64url**（Host 用 `publicKey.export({type:'spki',format:'der'})`；浏览器 `crypto.subtle.exportKey('spki', key)`）。私钥 host 存 PKCS8 PEM；浏览器存 JWK（IndexedDB/localStorage，注意 XSS 风险，PWA 无内联脚本/严格 CSP）。签字：`sig = ECDSA-P256-SHA256(privateKey, data)`，格式：Host 端 `crypto.sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' })`（原始 r||s 64B），浏览器 `crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'}, key, data)` 返回同样 r||s。验签 Node 用 `crypto.verify('sha256', data, {key: pubKeyObj, dsaEncoding:'ieee-p1363'}, sig)`；浏览器用 SPKI 导入公钥。ECDH：P-256；Node `crypto.diffieHellman({privateKey, publicKey})` 得到 32B shared；浏览器 `crypto.subtle.deriveBits({name:'ECDH', public: hostPubKey}, privKey, 256)`。HKDF：Node `crypto.hkdfSync('sha256', ikm, salt, info, 64)`；浏览器 WebCrypto `deriveBits({name:'HKDF', hash:'SHA-256', salt, info}, baseKey, 512)`。AES-GCM：Node `createCipheriv('aes-256-gcm', key, iv)` + AAD；浏览器 `AES-GCM` 128-bit tag，密文末尾 tag（Node ciphertext + getAuthTag 拼接，顺序需一致：iv[12] || ciphertext || tag[16]）。**定稿**：ECDH P-256、签名 ECDSA P-256 SHA-256 (r||s)、HKDF-SHA256、AES-256-GCM、SHA-256 转录哈希。邀请中 `hostPub` = SPKI DER base64url（约 91 字节 → 124 字符）。
  - 握手转录：`transcript = 'spa-auth-v1|' + room + '|' + clientPub + '|' + clientEph + '|' + hostPub + '|' + hostEph + '|' + clientNonce + '|' + hostNonce`；`transcriptHash = SHA256(transcript)`（32B）；签名/校验均对 `transcriptHash`；`proof = HMAC-SHA256(pskRawBytes, 'spa-pair-v1|' + b64url(transcriptHash))`。客户端挑战验证 hostSig 用 `hostPub`；auth 中 clientSig。PSK 是 base64url 32B → 原始 32 字节做 HMAC key。
  - 浏览器 P-256 导入/导出：公钥 SPKI DER；临时 ECDH key 公钥导出 SPKI DER（不是 raw）；Node 用 `createPublicKey({key: der, format:'der', type:'spki'})`。
- F（移动端 PWA，浏览器兜底与局域网/直连轻量入口）：
  - 以下 F 为 PWA，同时 G 实现主力的跨端 App（uni-app：HarmonyOS Next + iOS + Android + H5），两者共用 E 的同一套 WebSocket/E2EE 协议。PWA 作为免安装网页入口与 uni-app H5 的参考实现保留。
  - 文件：`src/mobile/index.html`, `src/mobile/app.js`, `src/mobile/styles.css`, `src/mobile/manifest.webmanifest`, `src/mobile/sw.js`, `src/mobile/icon.svg`（可选）。无外部 CDN/字体/图片；严格 CSP（`default-src 'self'; script-src 'self'; style-src 'self'; connect-src * wss: https:; img-src 'self' data:`；页面不写内联 script/style）。响应式移动端优先（HarmonyOS 浏览器/手机视口），底部导航；深色/浅色自适应。
  - 功能：配对视图（粘贴邀请码/URL 或扫码？不引入库；支持粘贴 `spa://pair?d=...` / `#pair=` / JSON，记住设备密钥 IndexedDB/localStorage）；连接状态、断线重连；主机信息总览（state：provider/model/workspace/tools/memory/profile/mcp/版本）；会话列表+历史+发送消息/取消；流式显示 `text_delta`/`reasoning_delta`/`tool_call`/`tool_result`/`approval_request`（批准/拒绝按钮）/`usage`/`done`/`error`；任务列表/详情/新建任务/恢复；记忆列表/搜索/添加/删除/审批提案；档案查看/编辑；审计列表（按 type/since 过滤）；统计（runs/tokens/tools/approvals）；工具/技能列表；后台 jobs 列表/输出/终止（若 gateway 提供）。全双工：WebSocket 连接同时发送请求和接收事件，支持多个并发 run 的流式标签/切换。
  - 握手按上述 WebCrypto 算法实现 host/client 角色（浏览器是 client）。状态持久化：localStorage 保存 invite + device key JWK（或 IndexedDB），重连时复用设备密钥；host 已授权后无需重新配对。收到 `challenge` 必须严格校验 `hostPub` 与已保存/邀请一致，否则拒绝并显示安全警告。
  - 通过 WebSocket 加密帧发送 RPC，处理 `enc` 序号的严格递增与重放拒绝；实现重连时重新握手。提供 `window.SpaMobile` 调试接口（`connect`, `parseInvite`, `rpc`）供测试静态检查/可能的 jsdom 无需。
  - 测试 `tests/p1_mobile.test.js`：静态断言文件存在、CSP 无内联脚本、无外部 URL、必要 DOM 元素/函数、manifest/sw 存在、JS 语法解析（`new Function` 或 `node --check`）。不要尝试在无浏览器环境跑 WebCrypto。
- E 暴露的 CLI 辅助（主控接 CLI，但 E 可写 `src/remote/invite.js` 导出 `createInvite({room?, psk?, relayUrl, hostPub})`、`encodeInvite`, `decodeInvite`）。

## 6. 主控后续
- 更新 `src/cli.js`（`remote` 子命令：`invite`, `serve`, `relay`?）。
- 更新 `scripts/verify.mjs` 的必需文件/测试列表（新文件、新测试、新 npm scripts 如有）。
- 更新所有 README/docs/AGENTS/CONTRACTS/ROADMAP/ARCHITECTURE/SECURITY/FAQ/QUICKSTART 的功能清单、配置键、工具数（21）、测试数、远程安全模型与部署说明；遵循 append-not-overwrite 的诚实描述（未实测项要写明）。
- 运行完整 `npm run verify`，修复集成问题，git commit（不 push，除非用户同意）。

## 7. 验收提醒
- 不破坏现有 139 项测试；所有新功能有离线测试；每个工作流完成后在 `tests/p1_*.test.js` 跑 `node --test tests/p1_xxx.test.js` 并确保通过。
- 禁止引入第三方依赖；禁止降低安全边界/审批阈值；禁止提交密钥或临时文件。
