# SPA 研究备忘录：Super-Agent 理念与先进 Agent 架构借鉴

- 作者：W1 并行研究 worker（hy4.1-flash）
- 检索状态：**已联网核实**（WebSearch / WebFetch 均可用；访问日期 **2026-12-29**）
- 对照基线：`docs/CONTRACTS.md` (v1，第 0/1/3/4/5/6/9 节)
- 用途：为 SPA 后续版本（v2+）提供可执行的架构演进清单；第 4 节的架构图与宣言可直接放入 README。

---

## 0. 诚实性声明与核心结论

1. **“DeepSeek 官方 Super-agent”确有出处，但不是产品功能。** DeepSeek Harness 团队于 **2026-10-31** 在官方微信公众号发表架构探讨文章《Super-agent 设计探索：迈向更自主的 Agent 系统》，并同步开源研究原型 `deepseek-ai/dsh-superagent-prototype`。文章开篇明确声明“本文是一篇面向工程实践的架构思路探讨，并非对 DeepSeek Harness 现有产品功能的介绍”；原型 README 首行声明“Research prototype for reference only, not an official DeepSeek product”。因此本文表述为**官方公开的架构设计概念 + 研究原型**，绝不当作已发布产品，也不引用二手营销号作为事实依据。
2. **DeepSeek 官方长期记忆的边界**：DSH 内核公开的是会话持久化、轨迹日志与会话全文搜索（0.4.0-rc.1）；“long-term memory”主要由社区第三方插件提供，不属于 DeepSeek 官方内核。
3. **对 SPA 最重要的三条结论**：
   - SPA v1 已经把「分层记忆 + 工具审批 + 本地 SQLite + 全平台入口」做对了主干，与 MemGPT/CoALA/Anthropic 上下文工程高度同构；
   - 瓶颈不在单次 ReAct 循环，而在**连续性、主动性、并发与自进化**：Router/Worker 双层、事件驱动、Watchdog、sleep-time/dreaming、Skill 编译、Hooks 是 v1 全面缺失的六块拼图；
   - 个人本地优先（local-first）反而是优势：DeepSeek 的“存算分离 + BYOM”与 Anthropic 的“脑手分离”在单机上可以退化成「无状态 loop + SQLite 状态 + 本地 workspace」，不必上云即可先拿到 80% 收益。

---

## 1. DeepSeek 的 Super-agent 理念（可核实出处）

### 1.1 官方出处清单

| 出处 | 日期 | 性质 | 核实情况 |
|---|---|---|---|
| 公众号《Super-agent 设计探索：迈向更自主的 Agent 系统》（署名 DeepSeek 产品部 / DeepSeek Harness 团队，Yujia Qiao 完成系统实现与写作）https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg | 2026-10-31 | 官方一手文章（架构思路，非产品发布） | 已抓取原文全文 |
| `github.com/deepseek-ai/dsh-superagent-prototype` | 2026-10-31 首提交 | 官方一手研究原型（MIT） | 已抓取 README、`docs/000-philosophy.md`、`docs/007-architecture.md` |
| `github.com/deepseek-ai/deepseek-harness`（`dsh`）与 `deepseek.com/harness` | 2026 年开发者预览，0.4.0-rc.1 于 2026-12-27 | 官方一手开源 Agent harness（MIT，“Everything is a Plugin”，Cordis 驱动） | 已抓取 README 与官方文档站 |
| `deepseek-harness.github.io/deepseek-harness/reference/tool-catalog` | 持续更新 | 官方工具 Schema 目录 | 已抓取 |

> 拼写说明：官方文章用 **Super-agent**，原型仓库用 **dsh-superagent**；第三方演示站使用的驼峰写法 “DeepSeek SuperAgent” 不是官方术语，本文不采用。

### 1.2 四个基础特征（原文定义）

- **连续**：跨 IM / GitHub 评论等信道始终是“同一个 Agent”，用户无需关心“Session X 中是否有 Y 信息”；在多信道之间修改决策（方案 A → 方案 B）能被理解并调整执行方向。
- **高效**：响应迅速，多任务并行推进，不必等上一条命令结束就能接受新指令。
- **主动**：持续观察环境事件并推进值得处理的事项，无需介入时保持安静。
- **持久**：始终在线、接入真实工作环境，长期运行遇异常能自动恢复。

原文核心判断：**单任务上限取决于模型能力，多任务上限取决于人的注意力**（一个人通常同时跟进 3–5 个活跃 Session）；解法是把 Session 从“产品单位”降级为“系统实现细节”。

### 1.3 五个架构模块（原文第 2–6 节）

1. **双层架构（Router / Worker）**：常驻 Router 负责全局连续性、消息分发与统一回复，**不执行具体任务**（原型甚至不给 Router 配 Bash）；Worker 各自维护隔离上下文、挂载完整工具，只向 Router 汇报关键结论。`Thread` 与 Worker 多对多订阅，已订阅事件走 **Fast Path** 程序直通 Worker，未订阅事件走 **Slow Path** 由 Router 判断。
2. **事件驱动**：输入从“人类提示词”变为环境半结构化事件 **Trigger**；程序 + 模型两级过滤降噪；上下文窗口当作 **Cache** 管理，采用 **Inline & Spill**（近期相关对象内联 ID 与首尾摘要，超预算内容 Spill 到窗口外留续读入口）与 **链式召回**（Trigger → Thread → Worker Session → 其它 Thread 沿引用图逐跳展开）；**投机执行**在后台提前试错，仅确认有价值才交付，否则保持安静。
3. **面向人的交互**：把同步阻塞的 `run()` 改成异步 `start()` / `stop()`，前台对话与后台执行解耦；输出按信道带宽定制（IM 单次回复 ≤100 词、只在需要决策/验收时说话；异步信道结构化高信息密度）。
4. **计算 / 状态 / 环境分离**：无状态计算容器 + 数据库持久化会话状态 + 执行环境留在用户机器（BYOM），使设备休眠不等于 Agent 停机。
5. **外部 Watchdog**：独立于主循环的控制回路，专门发现主循环自己看不见的停滞、死循环或目标偏离。

**原型补充的工程原则**（`docs/000-philosophy.md` / `007-architecture.md`）：
- “Take as little human attention as possible, and give as much value as possible”；只在被明确要求或书面规则允许时行动，只在需要人决策/结果可用时发言；一次只问一个具体问题；按影响而非努力程度停止；诚实报告草稿与失败。
- 状态单一写入者（Engine 独占 Trigger/Thread/Decision/Ticket/Assignment）、事务内提交 + 事务后执行持久化 Effects 队列、Outbox 保证回复顺序、角色最小权限接口（Router 与 Executor 工具集严格分离）、`paused` 全局暂停与 Policy 版本化。
- 初步实验（合成负载，约 300 条消息 / 20 个工作请求，5 次重复）：双层架构 p50/p95 = 12.4 / 15.7 分钟；单 Session + Subagent 中性提示 p95 = 29.5 分钟且 5 次中 0 次委派；去掉订阅直通使 Router 决定数 +30%、读缓存 token +37%。作者自述为初步参考，非严谨基准。
- 官方自承未解问题：跨月长程记忆、Router 水平切分、隔离实例间的 A2A 协作、安全与隐私。

### 1.4 从 DSH 开源仓库可观察到的设计原则（非 Super-agent 文章，属可核实事实）

- **一切皆插件**（Cordis 时空可组合范式）：Agent Loop、工具、技能、会话持久化、渠道都是可插拔插件；开发者预览期明确会有 breaking changes。
- **标准 Agent Loop**：`@deepseek-ai/dsh-agent-loop` 实现“call model → run tools → repeat”，支持 `maxParallelToolCalls`（默认 10，并行安全调用重叠、独占调用作屏障）、持久化会话恢复、`ctx.agents.create()/resume()`、协作式取消并保留已流式输出文本、对未回答工具调用补齐错误结果以保持消息配对。官方亦指出**没有内置轮次预算**，失控轮次需由生命周期扩展点取消。
- **工具目录与后台作业**：`dsh-tool-bash` / `dsh-tool-pwsh`（Windows 方言）支持 `run_in_background` 并注册到 `ctx.jobs`，配套 `job_*` 工具收集/停止；`ask_user_question` 暂停工具调用等待人类答复；`session_event_search` / `session_search` 提供会话检索；内置 `skill` 工具与计算机操作 MCP（`dsh-cua-mcp`）。
- **上下文与缓存意识**：DSH 明确区分 header（模型/工具声明）与消息序列，避免无谓破坏 KV Cache；0.4.0-rc.1 将 Computer Use 操作说明改为按需加载的 skill 以降低系统提示词长度与上下文开销。

---

## 2. 其他先进 Agent 理念（每家 2–4 条可落地要点 + 日期 + 来源 URL）

### 2.1 MemGPT / Letta
> 来源：https://arxiv.org/abs/2310.08560 （2023-10-12）；https://research.memgpt.ai/ ；https://www.letta.com/blog/introducing-the-agent-development-environment （2024）；https://docs.letta.com/v1-sdk/memory/memory-blocks ；https://docs.letta.com/v1-sdk/memory/archival-memory ；https://arxiv.org/abs/2504.13171 （2025-04-17）；https://docs.letta.com/guides/agents/sleep-time-agents

- **虚拟上下文管理**（Packer et al., 2023-10-12）：借操作系统虚拟内存思想，把有限上下文分成 **Core（常驻可编辑记忆块，`human` / `persona`）**、**Recall（完整对话日志，可搜索）**、**Archival（外部向量库，按需读写）**，由模型通过 `core_memory_append/replace`、`conversation_search`、`archival_memory_insert/search` 自行管理。
- **常驻记忆块 + 统计信息**（Letta 文档，2024 起）：Core 块以 XML 形式前置到系统提示词，始终可见；上下文窗口内保留外部记忆的统计信息，让模型知道“何时该去查”。
- **Sleep-time Compute / Dreaming**（Lin et al., 2025-04-17；Letta 2025-04 上线）：用交互间隙的离线算力预判可能问题、预计算并重写主 Agent 的 Core 记忆；论文报告同等准确率下测试时算力约降 5×、多查询摊销成本降 2.5×；效果与“用户问题可预测性”正相关。代码：https://github.com/letta-ai/sleep-time-compute

### 2.2 CoALA（Cognitive Architectures for Language Agents）
> 来源：https://arxiv.org/abs/2309.02427 （Sumers, Yao, Narasimhan, Griffiths，2023-09-05）

- **模块化记忆**：Working Memory + 长期记忆三分：**情景（episodic）**、**语义（semantic）**、**程序（procedural）**，为记忆类型给出认知科学锚点。
- **结构化动作空间**：区分对内部记忆的**内部动作**（读写/检索/反思）与对外部环境的**外部动作**（工具调用），并给出通用决策流程；适合用来审计“Agent 到底该改记忆还是改世界”。

### 2.3 Generative Agents
> 来源：https://arxiv.org/abs/2304.03442 （Park et al.，2023-04-07，UIST 2023）

- **Memory Stream + 三维检索**：每条经历带时间戳与最后访问时间，检索分数为 **recency（指数衰减 0.995）+ importance（写入时 LLM 打分 1–10）+ relevance（向量余弦）** 的加权和。
- **Reflection / Planning**：当近期事件累计重要性超阈值时触发高层洞察并引用来源，可递归；计划递归分解并按新观察修订。消融实验显示反思对综合判断类问题影响最大。

### 2.4 A-MEM
> 来源：https://arxiv.org/abs/2502.12110 （Xu et al.，2025-02-17，NeurIPS 2025）；https://github.com/WujiangXu/AgenticMemory

- **Zettelkasten 式笔记与动态链接**：新记忆写入时生成结构化属性（上下文描述、关键词、标签）与 embedding，并分析历史记忆建立有意义链接。
- **记忆演化（memory evolution）**：新记忆整合会反向触发既有记忆的上下文表示与属性更新，检索时沿网络链接扩展；把“静态向量库”升级为“可演化知识网络”。

### 2.5 Mem0 / Zep-Graphiti
> 来源：https://arxiv.org/abs/2504.19413 （Chhikara et al.，2025-04-28）；https://docs.mem0.ai/core-concepts/how-it-works ；https://arxiv.org/abs/2501.13956 （Rasmussen et al.，2025-01-20）；https://help.getzep.com/graphiti ；https://www.getzep.com/research/

- **事实抽取 + 去重 + 实体链接 + 四信号检索**（Mem0）：先查相关旧记忆 → LLM 抽取偏好/决策/计划 → 去重与嵌入 → 实体抽取；检索融合语义、关键词、实体、时间信号；默认增量 ADD，显式 `update`/`delete` 才覆盖旧事实，论文报告 p95 延迟降 91%、token 省 90%+（作者基准）。
- **时序知识图谱**（Zep / Graphiti）：每条事实保留两条时间线——**何时为真**与**系统何时得知**；新信息与旧事实冲突时**关闭旧事实但保留历史**，支持“当前是什么”和“历史上某日是什么”两类查询；检索融合语义、关键词与图距离。
- **从验证轨迹编译技能**（Zep Agent Skills，2026-10-31，https://arxiv.org/abs/2611.01386 ）：只以独立验证过的 Trace 为证据，Reflect/Curator 分离，生成带事件引用、版本化、带准入闸门与命名空间隔离的 `SKILL.md`，检索采用渐进披露。

### 2.6 Voyager
> 来源：https://arxiv.org/abs/2305.16291 （Wang et al.，2023-05-25）；https://voyager.minedojo.org/

- **自动课程 + 可执行技能库 + 迭代提示**：把可复用行为存为可执行代码技能并持续扩充，结合环境反馈、执行错误与自验证改进程序；技能可组合、可迁移到新环境，缓解灾难性遗忘。
- **黑盒查询、免微调**：仅通过 LLM 查询构建终身学习能力，与 SPA“不微调模型、靠记忆与工具增长能力”的路径一致。

### 2.7 Reflexion / ReAct / Self-Refine
> 来源：https://arxiv.org/abs/2210.03629 （Yao et al.，2022-10-06，ICLR 2023）；https://arxiv.org/abs/2303.11366 （Shinn et al.，2023-03-20）；https://arxiv.org/abs/2303.17651 （Madaan et al.，2023-03-30）

- **ReAct**：推理轨迹与动作交错生成，用工具观测抑制幻觉与错误传播，提升可解释性与可信度——SPA v1 Agent Loop 的理论基底。
- **Reflexion**：不更新权重，用语言反馈反思失败，把反思文本存入情景记忆缓冲供后续尝试复用（论文报告 HumanEval pass@1 91%）。
- **Self-Refine**：同一模型对自身输出给反馈并迭代改写，无需额外训练数据。

### 2.8 Anthropic Context Engineering / Claude Code
> 来源：https://www.anthropic.com/engineering/building-effective-agents （2024-12-19）；https://www.anthropic.com/engineering/writing-tools-for-agents （2025-09-11）；https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents （2025-09-29）；https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents （2025-11-26）；https://www.anthropic.com/engineering/harness-design-long-running-apps （2026-03-24）；https://www.anthropic.com/engineering/managed-agents （2026-04-08）；https://www.anthropic.com/research/components-of-agent-memory （2026-11-06）；https://platform.claude.com/docs/en/managed-agents/dreams ；https://code.claude.com/docs/en/sub-agents ；https://code.claude.com/docs/en/skills ；https://code.claude.com/docs/en/hooks-guide

- **上下文工程**（2025-09-29）：系统提示词保持“恰到好处的高度”；**Just-in-time 上下文**只保留轻量标识符（路径、查询、链接），运行时再加载（渐进披露）；长程技术为 **compaction、结构化笔记、子 Agent 隔离**。
- **工具是界面**（2024-12-19 / 2025-09-11）：优先最简单可组合模式；命名空间化工具、token 高效的返回格式、用真实任务 transcript 评测工具本身。
- **长程 harness**（2025-11-26 / 2026-03-24 / 2026-04-08）：initializer + 增量编码 session + 持久化进度文件 + 机器可读特性表（JSON 比 Markdown 更难被随意篡改）+ 每次会话开始先跑端到端验证；后续提出 generator/evaluator 双 Agent 与“脑手分离”。
- **Subagents / Skills / Hooks / Memory 分层**（官方文档及 2026-11-06）：Subagent 独立上下文、工具白名单、独立模型与权限；Skill 以 `SKILL.md` frontmatter（`name`/`description`）三级渐进披露并附脚本；Hooks 提供 `PreToolUse`、`PostToolUse`、`PermissionRequest`、`SessionStart`、`PreCompact`、`Stop`、`Notification` 等确定性生命周期控制，`deny` 在任意权限模式下生效；记忆分层为日志 → 笔记 → wiki → 预注入顶层（Claude Code `MEMORY.md` 仅前 200 行 / 25KB），离线 dreaming 对照 transcript 纠错与晋升，强模型应自行判断显著性。

### 2.9 Model Context Protocol (MCP)
> 来源：https://www.anthropic.com/news/model-context-protocol （2024-11-25）；https://modelcontextprotocol.io/specification/ ；https://modelcontextprotocol.io/specification/versioning （当前 2026-07-28）；https://modelcontextprotocol.io/specification/2026-07-28 ；https://www.anthropic.com/engineering/code-execution-with-mcp （2025-11-04）

- **标准化工具/资源/提示词接口**：把外部能力从 N×M 集成降为 N+M；当前规范 **2026-07-28** 引入按请求版本元数据、无状态化（移除协议级 initialize 握手）、强制 `server/discover`、多轮请求（MRTR）、Tasks 移入官方扩展；历史版本 2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05 仍可互操作。
- **Code execution with MCP**（2025-11-04）：把大量工具定义转成代码 API 在沙箱中执行，减少工具 schema 常驻上下文与多轮往返。

### 2.10 Open Interpreter / 系统级助手
> 来源：https://www.openinterpreter.com/docs/terminal ；https://github.com/OpenInterpreter/open-interpreter

- **终端优先 + 沙箱/审批护栏**：当前版本为基于 Codex CLI 的 Rust fork（Apache-2.0），支持 `AGENTS.md`、技能、hooks、权限、子代理、MCP、会话恢复（`interpreter resume --last`）与多 harness 兼容模式；强调“就地编辑并审查 diff”“超出沙箱先询问”。
- **贴身工作流**：与 SPA 的 Electron 全局热键悬浮窗同属系统级入口，但把项目上下文与审批护栏做在终端里，可作为 SPA 审批与 diff 预览的交互参照。

### 2.11 2025–2026 新理念：Self-Evolving / Proactive Agent
> 来源：https://arxiv.org/abs/2507.21046 （2025-07-28，TMLR 2026-01）；https://arxiv.org/abs/2512.16301 （2025-12-18）；https://arxiv.org/abs/2605.25971 （2026-05-25）；https://github.com/AgentACE-AI/ProAct ；https://arxiv.org/abs/2410.12361 （2024-10）；https://arxiv.org/abs/2504.07079 （2025-04）；https://arxiv.org/abs/2611.01386 （2026-10-31）

- **自进化分类**（A Survey of Self-Evolving Agents，2025-07-28）：按 **What / When / How** 三维组织进化，对象覆盖模型、记忆、工具、架构；强调测试时内与跨会话的持续适应。
- **适配范式**（Adaptation of Agentic AI，2025-12-18）：A1/A2（改 Agent）与 T1/T2（改工具/记忆/技能库）四分法；记忆系统与技能库属于“工具适配”，不一定要微调权重。
- **主动式空闲算力**（ProAct，2026-05-25）：Future-State Prediction 从对话历史 + 持久记忆预测下一步需求，Idle-Time Acquisition 只对高价值候选检索证据并写入紧凑知识产物，Utility-Aware Delivery Policy 决定推送/排队/静默；论文报告轮次 −14.8%、用户提问 −11.7%、幻觉 −28.1%。关键教训：无方向乱耗空闲算力几乎无收益。
- **技能自编译**（SkillWeaver，2025-04；Zep Agent Skills，2026-10-31）：从成功轨迹编译版本化技能，带验证门禁与证据引用；配合 Proactive Agent 基准（2024-10）构成“主动 + 自进化”新方向。

---

## 3. 理念 → SPA 采纳建议（对照 Contracts v1）

> 说明：下表「v1 已实现」严格依据 `docs/CONTRACTS.md` 明确规定的接口；凡 Contracts 未定义者记为“未定义/未见”。P1 = 下一迭代优先，P2 = 后续演进。建议编号 **S1–S22** 共 22 条，均落到模块、字段、工具名或 SSE 事件。

| # | 理念 | 来源 | SPA 当前 v1 已实现的对应设计（对照 Contracts） | 下一步可做（P1/P2） | 风险 |
|---|---|---|---|---|---|
| S1 | Router/Worker 双层 | DeepSeek Super-agent §2；Claude Code subagents | 单会话 Agentic Loop，`context.maxSteps=24`；无任务级 Worker/子代理 | **P1**：在 `src/core` 增 `Task`/`Worker` 概念与 `delegated_run` 工具，Worker 用独立 `sessionId` 运行并把 ≤600 字摘要回传；Router 工具集排除 `shell_exec`/`fs_write`（对标 `WORKER_PRESET`）。**P2**：`src/server` 支持多 run 并发与 `POST /api/tasks` | 多会话 token 成本上升（官方实验读缓存 token 更高）；子任务与主线程状态同步复杂 |
| S2 | Thread 订阅直通 Fast/Slow Path | DeepSeek Super-agent §3.2 | 无 Thread / Trigger 模型；`audit(entry)` 仅追加审计 | **P2**：SQLite 增 `threads`/`subscriptions`/`triggers` 表与 `threadKey`（如 `sessionId`），`MemoryStore` 增 `createThread/subscribeThread/appendTrigger`；已归属事件直通目标 session，绕过 Router | 订阅关系与全局记忆一致性难保证；过度事件化会打扰用户 |
| S3 | Inline & Spill + 链式召回 | DeepSeek Super-agent §3.3；Anthropic just-in-time context | `memory_context` SSE 注入 `config.memory.maxInjectChars=4500`；`searchMemories` 混合检索；`getLinkedMemories(depth)` | **P1**：上下文装配器改为「先内联 ID+首 50 字摘要，超预算 Spill 到 `memory_search` 续读入口」；`memory_search` 返回 `nextCursor`/`linkedIds` 支持多跳召回。**P2**：`memory_context` 事件附 `references` 字段 | 过度 Spill 增加工具调用轮次并撞 `maxSteps`；召回链路可能放大噪声 |
| S4 | 投机执行 / 静默预备 | DeepSeek Super-agent §3.4；ProAct | 无后台任务、无主动触发；`approval='ask'` 仅在前台询问 | **P2**：新增 `src/core/proactive.js` 与配置 `agent.proactive:{enabled,maxPerHour,minConfidence}`；只对 `kind:'event'` 且高置信候选做只读准备（草稿/材料摘要），结果先入 `memories` 且 `source:'proactive'`，经用户确认再交付；SSE 增 `proactive_suggestion` | 擅自行动/骚扰用户；本地模型抢占算力；必须默认关闭并遵守“只在被允许时行动” |
| S5 | 异步 `start()`/`stop()` 全双工 | DeepSeek Super-agent §4.1；DSH `ctx.jobs` | `POST /api/cancel` + `cancelled` SSE 可中止当前 run；同步等待工具完成 | **P1**：`shell_exec` 增 `run_in_background?: boolean`，返回 `jobId`；新增 `job_output`/`job_list`/`job_kill` 工具（对应 DSH `ctx.jobs`），后台完成后以 `tool_result` 异步投递；`src/web/app.js` 允许运行中继续提交新消息 | 后台作业生命周期与取消语义复杂；stdout 缓冲与超时清理易泄漏进程 |
| S6 | 输出按信道定制、注意力预算 | DeepSeek §4.2 & `000-philosophy.md` | 单一 Web/Electron/CLI 渲染；无信道策略 | **P1**：在 system prompt 注入 `ui.desktop` 与渠道标识，桌面悬浮窗默认“简短结论 + 需决策才通知”；`src/web` 增 `notification` 卡片，一个提问只问一件事 | 过短回复损失细节；需保留“展开详情”入口 |
| S7 | 存算分离 / 状态外置 | DeepSeek §5；Anthropic brain/hands | `spa.db` 已是唯一持久状态；进程内 Agent Loop 与 workspace 同机 | **P1**：确保 `src/core` 的 run 状态可由 `sessionId` 完全重建（重启后从 `getMessages` + `getSessionSummary` 恢复），并写 `audit` 恢复事件；**P2**：可选 `agent.workerHost` 将执行环境留在原地 | 单机本地优先下收益有限；勿为了概念引入云端依赖破坏 §0 隐私承诺 |
| S8 | 外部 Watchdog / 自愈 | DeepSeek §6；DSH 无内置轮次预算 | `context.maxSteps=24`、`tools.timeoutMs=30000`、`requestTimeoutMs=180000`；无停滞检测 | **P1**：在 `src/core` 增 `watchdog.js`：记录每步 `lastProgressAt`，连续 N 步无新 `tool_result`/`text-delta` 或重复工具调用哈希 ≥3 次则中断并写 `audit({type:'watchdog_stop'})`，SSE 发 `error` + 建议；**P2**：崩溃后 `interruptedTurnClosers` 式补齐未闭合工具调用 | 误杀慢命令；需区分长耗时 `shell_exec` 与真实死循环 |
| S9 | Core / Recall / Archival 三分 | MemGPT / Letta | `profile` (`getProfileText(limitChars=4000)`) ≈ Core；`sessions/messages` ≈ Recall；`memories` (`kind:'document'`) ≈ Archival | **P1**：显式把 `profile` 升级为带 `chars_limit` 的多块结构（如 `human`/`persona`/`active_task`），并在系统提示中注入记忆统计（`memoryStats()`）；新增 `profile_patch` 工具（类 `core_memory_append/replace`） | 模型误改 Core 污染所有会话；块上限需按 `context.maxChars` 硬约束 |
| S10 | 离线 Dreaming / Sleep-time | Letta sleep-time compute；Anthropic Dreams | `extractMemories` / `summarizeMessages` 仅随对话同步调用，`autoExtract` | **P1**：新增 `src/memory/dreaming.js` 与 `POST /api/dream`，在空闲时对照 `messages` 校验 `memories`：合并重复、用 `supersedeMemory` 关闭矛盾、生成 `insight`，输出预览供用户确认后应用；**P2**：按 profile 预测下一问并预计算摘要 | 离线 LLM 费用与隐私边界（需遵守配置的 provider）；未确认直接覆写会损坏记忆 |
| S11 | 情景/语义/程序记忆分层 | CoALA | `kind` 枚举已含 `event`/`fact`/`procedure`/`insight`，但无程序执行语义 | **P1**：定义 `kind` 到三层的映射与检索权重（episodic 强 recency、semantic 强 relevance、procedural 强 usage）；`memoryStats` 增 `byLayer`；**P2**：`procedure` 类记忆可由 `skill_invoke` 执行 | 标签混淆导致检索错配；向后兼容既有 `kind` 值 |
| S12 | 写入时 Importance + 反思触发 | Generative Agents | `importance=0.5` 默认、检索式已含 `0.15*importance`；`extractMemories` 无显式重要性打分 | **P1**：在 `extractMemories` 的 JSON 协议中要求 1–10 分并归一化到 0–1；`audit` 记录累计近期重要性，超阈值触发一次 `reflect` 生成 `kind:'insight'` 记忆；**P2**：`getSessionSummary` 融入反思结果 | 弱模型乱打分；反思增加 token 与延迟，需节流（如每 N 条消息一次） |
| S13 | 记忆链接演化与类型化关系 | A-MEM | `linkMemories(fromId,toId,relation='similar',weight)`；仅 `addMemory` 自动链接 ≤3 条 `similar` | **P1**：新增关系类型 `supports`/`contradicts`/`causes`/`refines` 与 `evolveMemory(id)`：新记忆入库后按 `extractMemories` 输出更新旧记忆 `tags`/摘要并调整 `weight`；`getLinkedMemories` 支持按 `relation` 过滤；**P2**：在 `src/web` 展示记忆关系图 | 反向改写旧记忆可能破坏可追溯性；必须写 `audit` 留痕 |
| S14 | 事实冲突与时序有效性 | Mem0 / Zep-Graphiti | `dedupeThreshold=0.92` **同 kind** 合并；`supersedeMemory(oldId,newId)` 需显式调用 | **P1**：`memories` 增 `validFrom`/`validTo`/`supersededReason` 字段；`extractMemories` 输出 `{op:'add'\|'update'\|'invalidate',targetId?}`，自动对冲突旧记忆调用 `supersedeMemory`；`searchMemories` 增 `asOf` 时间参数；**P2**：`memory_timeline` 工具回答“当时 vs 现在” | 误判冲突会丢失正确事实；本地弱模型抽取不稳定，须保留旧记录而非删除 |
| S15 | 实体/关键词/时间四信号检索 | Mem0 | 向量 cosine + FTS5 trigram 混合；`0.65*relevance + 0.15*importance + 0.12*recency + 0.08*usage` | **P1**：在 `MemoryStore` 增 `entities` 列（从 `tags` 与抽取结果写入），检索分数加 `entityOverlap` 与时间意图解析（配合 `time_now`）；**P2**：重排器（小模型对 top-20 重排 top-6） | 中文实体抽取质量依赖模型；复杂打分降低可解释性，需在 `memory_context` 暴露分项 |
| S16 | 可执行技能库与自编译 | Voyager；Zep Agent Skills；Claude Code Skills | `kind:'procedure'` 仅文本；无技能目录/版本/执行 | **P1**：新增 `skills/` 目录与 `SKILL.md`（YAML frontmatter `name`/`description`）+ `skill_list`/`skill_load` 工具，仅向 system prompt 预加载 `name`+`description` 实现渐进披露；**P2**：从 `audit` 中验证成功的轨迹编译候选技能，经用户批准入库并带版本号 | 自动编译技能可能注入恶意指令或泄露隐私数据；必须人工准入 + 命名空间隔离 |
| S17 | 失败反思与自修正闭环 | Reflexion / Self-Refine | `tool_result` 返回 `{ok,error}`；无自动重试/反思步骤 | **P1**：`src/core` 在 `tool_result.ok===false` 且为只读工具时，允许最多 1 次带错误摘要的 `reflection_step` 重新规划；把失败教训写 `kind:'insight'` 记忆；**P2**：`verify` 工具运行 `node --test` 或自定义校验命令作为结果 oracle | 写操作不可盲目重试；反思循环可能放大 token 消耗，需步数上限 |
| S18 | 工具设计与确定性 Hooks | Anthropic Writing tools；Claude Code Hooks | `ToolRegistry` 有 `risk` 与 `approval` 但仅按**工具名** allow/deny；`audit` 只记录不拦截 | **P1**：`config.tools` 增 `hooks:{preToolUse?,postToolUse?,stop?}` 与 `denyRules`（支持 `shell_exec` 命令模式匹配），在 `ToolRegistry.execute` 内确定性执行阻断/重注入；`approval_request` 携带 `risk` 与参数摘要；**P2**：`PreCompact` hook 在 `summarizeMessages` 前重注入当前任务约束 | 正则误拦合法命令；hook 不能放宽既有审批策略；需防 hook 自身注入 |
| S19 | 并行安全工具调用 | DSH `maxParallelToolCalls`；Anthropic advanced tool use | `registry.execute` 单工具顺序执行；未定义并发度 | **P1**：`config.context` 增 `maxParallelToolCalls`（默认 4），标记工具 `parallelSafe: true`（`fs_read`/`fs_list`/`memory_search`/`time_now` 等），只读工具并行、写/exec 独占作屏障；SSE `tool_call`/`tool_result` 用 `id` 配对 | 并行结果顺序不确定；共享 workspace 写冲突；审批弹窗并发需排队 |
| S20 | MCP 规范演进与能力扩展 | MCP 2026-07-28；Anthropic code execution with MCP | `src/mcp/client.js` 仅 stdio JSON-RPC `2024-11-05`，仅 `tools/list` + `tools/call`，命名 `mcp__<server>__<tool>`，`risk:'network'` | **P1**：`McpClient` 增加 `listResources`/`listPrompts`/`readResource` 并注册为 `mcp__<server>__resource:*` 只读工具，处理 `nextCursor` 与 server→client `ping`；**P2**：支持新规范 `server/discover` 与按 `_meta.protocolVersion` 协商，兼容旧 initialize 握手；新增 Streamable HTTP 传输 | 新规范无状态化与旧握手需双轨兼容；MCP 工具统一 `risk:'network'` 过粗，应按 server 声明分级 |
| S21 | 系统级助手操作规范 | Open Interpreter；SPA §9 | Electron 全局热键 + 托盘 + 失焦隐藏 + 置顶；路径越界由 `config.tools.allowOutsideWorkspace` 控制 | **P1**：`desktop/main.cjs` 增 `Notification` 式系统通知（需决策/审批时）、全局暂停热键（对标 `paused`）；`src/web` 增 diff 预览卡片（配合 `fs_write` 审批）；**P2**：`AGENTS.md` 项目规范自动加载进 `profile`/system prompt | 系统通知打扰；剪贴板与文件越权风险须继续坚持 stdin/env 传参、禁 shell 拼接 |
| S22 | 可观测性与评测闭环 | Anthropic Demystifying evals；DeepSeek 原型 `007-architecture.md` | `audit(entry)` / `GET /api/audit`、SSE `usage`、面板工具卡片 | **P1**：给 `audit` 定义固定事件类型（`tool_call`/`tool_result`/`memory_saved`/`watchdog_stop`/`dream_applied`/`approval_decision`），新增 `GET /api/audit?type=&since=` 过滤与 `GET /api/stats` 汇总成功率/步数/token；**P2**：本地 benchmark 夹具评估记忆检索与任务完成率 | 审计数据增长需保留/归档策略；切勿把 API key 写入 audit |

### 3.1 建议优先级路线图

- **P1（投入产出比最高）**：S9 Core 块与记忆统计 → S14 冲突/时序字段 → S17 失败反思 → S18 确定性 Hooks → S19 并行只读工具 → S8 Watchdog → S3 Inline & Spill → S5 后台作业 → S1 任务级 Worker → S22 审计规范。
- **P2（真正迈向 Super-agent）**：S10 Dreaming → S16 技能库与自编译 → S4 受控主动执行 → S2 Thread/Trigger 订阅直通 → S13 记忆演化 → S15 四信号检索 → S20 MCP 新规范 → S21 系统级通知与暂停。

> 与 §0 产品目标一致性检查：所有建议均保持 **local-first、SQLite 单库、零第三方核心依赖、审批策略可调、密钥仅经 `env:` 解析**；S4/S10 等会调用已配置 LLM 的能力必须默认关闭或显式确认，绝不引入未配置的外部服务。

---

## 4. “超级个人智能体”参考架构（可直接放入 README）

### 4.1 设计宣言（≤300 字）

> SPA 是一个本地优先、记忆原生的超级个人智能体。它以 SQLite 为唯一事实来源，把会话、事实、画像与技能分层沉淀；以可插拔模型与 MCP 工具延伸能力，以确定性审批与审计守住边界。它不止被动应答：在空闲时整理记忆、在规则允许时提前准备、在长任务中并行调度并把注意力还给人类——少打扰，多成事。

### 4.2 参考架构图（Mermaid）

```mermaid
flowchart TB
  subgraph Channels["入口层 · Channels"]
    CLI["CLI"]
    Web["Browser UI · SSE"]
    Electron["Electron 悬浮窗 · 全局热键 / 托盘"]
  end

  subgraph Server["服务层 · Local HTTP / SSE (127.0.0.1)"]
    API["HTTP API + SSE 事件流"]
    Approval["Approval / Cancel / Watchdog"]
  end

  subgraph Core["Agent Core · 无状态计算"]
    Loop["Agentic Loop · start/stop"]
    Context["Context Assembly · Inline & Spill / 链式召回"]
    Router["Router · 分派与统一回复"]
    Workers["Worker Sessions · 隔离上下文 · 并行执行"]
    Reflect["Reflection / Verification · 自修正"]
    Proactive["Proactive Scheduler · 受控主动 / 空闲计算"]
    Hooks["Deterministic Hooks · PreToolUse / Stop"]
  end

  subgraph Providers["模型层 · 仅用户配置的 Provider"]
    Ollama["Ollama / OpenAI-compatible / DeepSeek"]
    Anthropic["Anthropic"]
  end

  subgraph Memory["Memory Subsystem · memory-native"]
    CoreMem["Core / Profile · 常驻记忆块"]
    Episodic["Episodic · sessions / messages / summary"]
    Semantic["Semantic · memories + 向量 / FTS5 / 链接 / 时序"]
    Procedural["Procedural · skills / SKILL.md / 版本化"]
    Dream["Dreaming · 离线整理 / 纠错 / 晋升"]
  end

  subgraph Tools["能力层 · ToolRegistry + Approval Policy"]
    Builtin["Builtin Tools · fs / shell / http / clipboard / memory_*"]
    MCP["MCP Bridge · stdio / resources / prompts"]
    Jobs["Background Jobs · job_output / job_list / job_kill"]
  end

  subgraph Storage["本机持久状态 · Local Only"]
    DB[("spa.db · SQLite WAL · audit / links / profile")]
    FS[("Workspace · 本地文件")]
  end

  CLI --> API
  Web --> API
  Electron --> API
  API --> Loop
  Approval --> Loop
  Approval --> Hooks
  Loop --> Context
  Context --> CoreMem
  Context --> Semantic
  Context --> Episodic
  Loop --> Router
  Router --> Workers
  Workers --> Reflect
  Reflect --> Semantic
  Proactive --> Dream
  Dream --> Semantic
  Dream --> CoreMem
  Proactive --> Router
  Loop --> Providers
  Workers --> Providers
  Loop --> Hooks
  Hooks --> Tools
  Workers --> Tools
  Tools --> Builtin
  Tools --> MCP
  Tools --> Jobs
  Builtin --> FS
  Builtin --> Memory
  Jobs --> API
  CoreMem --> DB
  Episodic --> DB
  Semantic --> DB
  Procedural --> FS
  Builtin --> DB
  MCP --> DB
```

**架构要点**：计算无状态、状态集中在 `spa.db`、执行环境留在用户机器；Router 与 Worker 工具集按风险隔离；Hooks 与审批策略在工具执行前确定性生效；所有数据默认不出本机，仅流向用户在 `config.json` 中显式配置的模型提供方。

---

## 5. 引用 URL 清单

> 访问日期统一为 **2026-12-29**。仅列官方文档、原始论文与官方开源仓库；未引用营销号或二手转述作为事实依据。

### DeepSeek 官方
1. https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg —《Super-agent 设计探索：迈向更自主的 Agent 系统》，2026-10-31
2. https://github.com/deepseek-ai/dsh-superagent-prototype — 研究原型仓库 README，首提交 2026-10-31
3. https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md — 原型哲学文档
4. https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md — 原型架构开发指南
5. https://github.com/deepseek-ai/deepseek-harness — DSH 主仓库（MIT，开发者预览）
6. https://github.com/deepseek-ai/deepseek-harness/blob/master/README.zh.md — DSH 中文 README
7. https://www.deepseek.com/harness/en/ — DSH 官方产品页
8. https://deepseek-harness.github.io/deepseek-harness/ — DSH 官方文档站
9. https://deepseek-harness.github.io/deepseek-harness/guide/quickstart — DSH 官方快速上手
10. https://deepseek-harness.github.io/deepseek-harness/reference/tool-catalog — DSH 官方工具 Schema 目录

### 记忆与认知架构
11. https://arxiv.org/abs/2310.08560 — MemGPT: Towards LLMs as Operating Systems，2023-10-12
12. https://research.memgpt.ai/ — MemGPT 官方项目页
13. https://www.letta.com/blog/introducing-the-agent-development-environment — Letta ADE 博客，2024
14. https://docs.letta.com/v1-sdk/memory/memory-blocks — Letta Core Memory 文档
15. https://docs.letta.com/v1-sdk/memory/archival-memory — Letta Archival Memory 文档
16. https://arxiv.org/abs/2504.13171 — Sleep-time Compute: Beyond Inference Scaling at Test-time，2025-04-17
17. https://github.com/letta-ai/sleep-time-compute — Sleep-time Compute 官方代码
18. https://docs.letta.com/guides/agents/sleep-time-agents — Letta Sleep-time Agents 文档
19. https://arxiv.org/abs/2309.02427 — CoALA: Cognitive Architectures for Language Agents，2023-09-05
20. https://arxiv.org/abs/2304.03442 — Generative Agents: Interactive Simulacra of Human Behavior，2023-04-07（UIST 2023）
21. https://arxiv.org/abs/2502.12110 — A-Mem: Agentic Memory for LLM Agents，2025-02-17（NeurIPS 2025）
22. https://github.com/WujiangXu/AgenticMemory — A-MEM 官方代码
23. https://arxiv.org/abs/2504.19413 — Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory，2025-04-28
24. https://docs.mem0.ai/core-concepts/how-it-works — Mem0 官方工作原理文档
25. https://arxiv.org/abs/2501.13956 — Zep: A Temporal Knowledge Graph Architecture for Agent Memory，2025-01-20
26. https://help.getzep.com/graphiti — Graphiti 官方文档
27. https://www.getzep.com/research/ — Zep 官方研究页（含 2026-11 Agent Skills 论文信息）

### 推理、技能与工具协议
28. https://arxiv.org/abs/2305.16291 — Voyager: An Open-Ended Embodied Agent with Large Language Models，2023-05-25
29. https://voyager.minedojo.org/ — Voyager 官方项目页
30. https://arxiv.org/abs/2303.11366 — Reflexion: Language Agents with Verbal Reinforcement Learning，2023-03-20
31. https://arxiv.org/abs/2210.03629 — ReAct: Synergizing Reasoning and Acting in Language Models，2022-10-06（ICLR 2023）
32. https://arxiv.org/abs/2303.17651 — Self-Refine: Iterative Refinement with Self-Feedback，2023-03-30
33. https://www.anthropic.com/news/model-context-protocol — MCP 开源公告，2024-11-25
34. https://modelcontextprotocol.io/specification/ — MCP 官方规范入口
35. https://modelcontextprotocol.io/specification/versioning — MCP 版本与协商，当前 2026-07-28
36. https://modelcontextprotocol.io/specification/2026-07-28 — MCP 当前规范
37. https://www.openinterpreter.com/docs/terminal — Open Interpreter 官方终端文档
38. https://github.com/OpenInterpreter/open-interpreter — Open Interpreter 官方仓库

### Anthropic 官方工程与研究
39. https://www.anthropic.com/engineering/building-effective-agents — 2024-12-19
40. https://www.anthropic.com/engineering/writing-tools-for-agents — 2025-09-11
41. https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents — 2025-09-29
42. https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills — 2025-10-16
43. https://www.anthropic.com/engineering/code-execution-with-mcp — 2025-11-04
44. https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents — 2025-11-26
45. https://www.anthropic.com/engineering/harness-design-long-running-apps — 2026-03-24
46. https://www.anthropic.com/engineering/managed-agents — 2026-04-08
47. https://www.anthropic.com/research/components-of-agent-memory — 2026-11-06
48. https://platform.claude.com/docs/en/managed-agents/dreams — Dreams API 文档（研究预览）
49. https://code.claude.com/docs/en/sub-agents — Claude Code Subagents 文档
50. https://code.claude.com/docs/en/skills — Claude Code Skills 文档
51. https://code.claude.com/docs/en/hooks-guide — Claude Code Hooks 官方指南

### 2025–2026 自进化与主动式 Agent
52. https://arxiv.org/abs/2507.21046 — A Survey of Self-Evolving Agents，2025-07-28（TMLR 2026-01）
53. https://arxiv.org/abs/2512.16301 — Adaptation of Agentic AI: A Survey of Post-Training, Memory, and Skills，2025-12-18
54. https://arxiv.org/abs/2410.12361 — Proactive Agent: Shifting LLM Agents from Reactive Responses to Active Assistance，2024-10
55. https://arxiv.org/abs/2605.25971 — Anticipate and Learn: Unleashing Idle-Time Compute in Proactive Agents (ProAct)，2026-05-25
56. https://github.com/AgentACE-AI/ProAct — ProAct 官方代码
57. https://arxiv.org/abs/2611.01386 — Learning by Doing: Autonomously Compiling and Curating Agent Skills from Verified Traces，2026-10-31
58. https://arxiv.org/abs/2504.07079 — SkillWeaver: Web Agents can Self-Improve by Discovering and Honing Skills，2025-04
