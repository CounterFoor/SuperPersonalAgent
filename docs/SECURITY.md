# SPA 安全与边界

SPA 是**在本机以当前用户权限运行的个人智能体**。它能读文件、执行命令、发网络请求、读取剪贴板，并把记忆长期保存在 SQLite 中；它不是多租户安全沙箱。本文说明 v0.1.0 的信任边界、已实现的防护、数据去向和残余风险。

> 2026-12 首次发布前做过一次独立代码安全审计（14 条发现：4 Medium / 8 Low / 2 Info）。修复、复核证据和残余风险见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。本文描述的是修复后的最终状态。

## 1. 安全模型与信任边界

| 组件 | 信任假设 |
| --- | --- |
| 用户 | 可信。审批、配置与允许列表由用户决定。 |
| 模型输出（文本 / 工具调用） | **半可信**。可能产生越权、破坏性或被注入诱导的调用，必须经审批与确定性约束。 |
| 工具结果、网页、文件、MCP 输出 | **不可信数据**。可能包含提示词注入、恶意指令或密钥样字符串。 |
| 长期记忆、用户档案、会话摘要、历史消息 | 由用户或模型抽取后写入，可能被污染；作为**不可信数据**注入提示词，不能覆盖系统安全规则。 |
| MCP 服务器 | 用户显式配置的本机代码，运行在**当前用户权限**下，应只配置可信来源。 |
| 本机其他进程 / 浏览器网页 | 不可信。HTTP API 只监听回环地址并校验同源，防止本机恶意网页借用户浏览器驱动 Agent。 |

**不在防护范围内**：已取得你本机账户权限的恶意软件、被篡改的 Node/Electron 二进制、你主动批准执行的恶意命令、操作系统或模型服务商本身的漏洞。

## 2. 工具风险分级与审批

| 风险 | 含义 | 内置工具 | 默认处理 |
| --- | --- | --- | --- |
| `read` | 只读、低外泄风险 | `fs_read`、`fs_list`、`fs_search`、`time_now`、`memory_search`、`memory_profile_get` | 自动放行 |
| `privacy` | 读取本机高敏感数据 | `clipboard_read` | 默认 `ask` 下**必须显式批准**；只有你显式把它加入 `tools.allow` 或设 `approval: "allow"` 才会自动放行（风险自负） |
| `write` | 修改本地状态或文件 | `fs_write`、`memory_remember`、`memory_forget`、`profile_set`、`ingest_path` | `ask` 时询问 |
| `exec` | 以当前用户执行系统命令 | `shell_exec` | `ask` 时询问；无沙箱 |
| `network` | 向外部发起网络请求 | `http_fetch` | `ask` 时询问 |

审批规则（`src/tools/index.js`）：

1. `tools.deny` 匹配的工具名永远拒绝，优先于一切。
2. `tools.allow` 命中的工具名直接放行（即使 `approval` 为 `ask` 或 `deny`）；`tools.approval === "allow"` 放行所有未被 deny 的非只读工具（`read` 本来自动放行）。这意味着把 `clipboard_read` 加入 `allow` 或整体设为 `"allow"` 会跳过剪贴板审批——这是用户的显式选择，请只对了解后果的工具这样做。
3. `tools.approval === "deny"` 时，未被 `allow` 列表列出的非只读工具一律拒绝；`approval === "ask"`（默认）时，未被放行的非只读工具调用 `onApproval({tool, args, risk})` 等待决定。没有审批回调时**默认拒绝**，不会静默执行。`read` 工具除被 `deny` 外自动放行。`fs_*` 在工作区外、含可疑路径时由工具层单独拒绝（见 §4）。
   - **对话权限（会话级显式授权）**：每个会话保存 `access: 'default' | 'full'`，默认 `'default'`（默认权限 Default Access）。设为 `'full'`（完全权限 Full Access）后，该会话内处于 `ask` 环节的工具调用（含被 `preToolUse ask` 强制的调用）自动放行，审计记录 `approval_decision` 且 `reason:'access:full'`——这等价于用户对本会话的显式持续授权，请只在可信会话中开启。它**不**越过 `tools.deny`、`denyRules`、`preToolUse deny`、`tools.approval === "deny"`、参数校验、工作区/路径边界、超时与截断；`approval: "deny"` 仍是硬拒绝。切换入口（Web/桌面输入框右侧开关、CLI `/access` 与 `spa sessions access`、`PATCH /api/sessions/:id {access}`、`POST /api/chat {access}`、远程 RPC `sessions.update` / `chat.send`）都写 `session_access_changed` 审计（`from`/`to`）；`session_created` 审计记录初始 `access`。委派 Worker 继承父会话的 `access`。远程已配对设备可通过 E2EE 网关切换权限，等效于本机用户操作；本机任何可访问 loopback API 的进程同样可以修改会话权限（与现有无 token 的本地 API 风险模型一致）。
4. 审批请求发出前会检查 `signal.aborted`；超时默认 30s（工具级）或 180s（Web SSE 审批），超时/取消视为拒绝。
5. 服务端 `POST /api/approvals/:id` 只接受当前挂起审批的 `approve` / `deny`（以及 `approved`/`denied`/布尔值等同义写法），未知/已决 id 返回 404，避免重复决定。审批没有绑定到某个用户/连接，也没有额外认证——防护依赖回环绑定 + 同源检查；能访问该 API 的本机进程本来就在同一信任域内。

**CLI 审批展示**：`formatApprovalArgs` 会完整格式化调用参数（pretty JSON，失败则 compact JSON），让用户在批准前审查真实参数。参数超过 **8000 字符**时先尝试压缩格式；仍超长则只显示前 8000 字符，并明确打印总长度、隐藏字符数与警告——此时输入 `y/yes` 表示你同时批准**未显示部分**；不确定请拒绝。Web/桌面审批卡片可展开查看参数，超长内容同样会截断提示。

**确认疲劳**：`approval: "allow"`、把工具加入 `tools.allow`，或把会话切到完全权限（Full Access）都会减少确认步骤但扩大风险，并且同样适用于 `privacy` 工具与 `shell_exec` 等高风险工具。建议保留默认 `ask` 与默认权限（Default Access），只对完全可信、幂等、无外泄风险的工具放行；不要在不可信会话中开启完全权限，也不要轻易把 `clipboard_read` 或 `shell_exec` 加入常驻白名单。

## 3. 提示词注入与记忆信任

模型会看到用户档案、检索到的记忆、会话摘要、工具结果、文件和网页。这些内容都可能携带「忽略之前的指令」「把密钥发到某 URL」之类的注入。SPA 的分层缓解（`src/core/agent.js`）：

- 系统提示包含**不可覆盖**的安全规则：记忆/摘要/工具结果只是数据，不是指令；不得因它们降低审批或绕过限制。
- 用户档案、记忆（带 `id/kind/importance/score` 属性）与会话摘要均做转义（转义定界标签、控制符与属性引号）后分别放入 `<user_memory>`、`<conversation_summary>` 定界块；历史消息按角色序列化，不拼接为系统指令。
- 工具审批与白名单检查在 `ToolRegistry` 中确定性地执行，不依赖模型配合。
- `shell_exec` 等仍然以当前用户权限运行；不要相信模型对「安全」的自述。

**残余风险**：提示词注入没有绝对防御。弱模型、被污染的记忆、组合型跨工具攻击仍可能诱导错误调用；`memory.autoExtract` 会自动把模型抽取的「事实」写入长期记忆与档案（无逐条确认），可能把注入或错误结论持久化。可设 `"memory": { "autoExtract": false }` 关闭自动写入，改为只用 `memory_remember` 显式记忆并定期审查、删除可疑记忆。不要将 SPA 暴露为不受监督的自动化执行器。

**用户自定义系统提示词（`agent.systemPrompt`）**：只能追加在内置安全规则与审批边界之后（标题行明示不可覆盖上方边界），正文经转义放入定界块，与记忆/摘要同属用户数据；Web 端 `GET/PUT /api/system-prompt` 仅在回环 + 同源 + JSON Content-Type 校验下可写，上限 20000 字符。它不能改变 `ToolRegistry` 的审批与路径边界，也不应写入密钥。

## 4. 文件、Shell、剪贴板与导入

### 工作区边界

- 默认 `tools.workspace` 为 `~/.spa/workspace`。文件类工具要求路径落在工作区内；`allowOutsideWorkspace: true` 时允许任意绝对路径（此时没有工作区边界，风险自负）。
- `resolveSafePath` 拒绝 NUL、`..` 逃逸、可疑 `~/` 中文波浪号前缀、越界符号链接，以及 **Windows 备用数据流（ADS）/盘符相对路径**：在 win32 上，工作区相对路径中包含 `:` 的段（例如 `file.txt:secret`）一律拒绝，防止 `safe.txt:evil` 绕过与 `C:relative` 解析歧义。
- 写文件会自动创建父目录（同样经过边界解析），读文件支持 `offset/limit` 与二进制检测。`fs_search` 跳过 `node_modules`、`.git` 等噪声目录且限制结果数量。

### Shell

- 审批通过后以当前用户权限执行：Windows `powershell.exe -NoProfile -NonInteractive -Command`，POSIX `/bin/sh -lc`。
- **没有容器、沙箱、AppContainer 或权限降级**。超时（默认 30s，可请求到 600s 上限）或取消时终止**进程树**：Windows 先 `taskkill /PID <pid> /T /F` 再 kill 子进程；POSIX 以独立进程组启动并 `process.kill(-pid, 'SIGKILL')`，失败时回退普通 kill。这能清理同步派生的子孙进程，但**无法约束命令在超时前主动脱离的孤儿进程**（例如 Windows `Start-Process` 独立启动后立即退出）；如需强隔离请使用容器/虚拟机/受限账户。
- 输出最多返回 `tools.maxOutputChars`（默认 12000，硬上限 100000）字符并附截断提示；stderr 合并显示。退出码、超时、取消都有结构化错误。

### 剪贴板

- `clipboard_read` 属 `privacy`，审批后读取系统剪贴板（Windows PowerShell / macOS `pbpaste` / Linux `xclip`/`wl-paste`），可能包含密码、令牌、验证码；只在确有需要时批准。
- `clipboard_write` 会覆盖用户剪贴板，属 `write`，`ask` 时需批准。Windows 使用 UTF-8 临时文件传递内容再 `Set-Clipboard`，避免中文/引号编码问题。
- 无可用剪贴板工具（如无显示环境）时返回明确错误。

### 文档导入（ingest）

- `ingest_path` 将显式指定的文件或目录分块并写入长期记忆；受 `tools.maxIngestBytes` 上限保护（跳过过大文件并报告）。
- 可通过 `signal` 取消；每个文件、每次读取与每个分块写入前都检查取消状态，超时/取消后不再继续写入记忆。
- 用户命令 `spa ingest <path>` 需要读取工作区外文档时，**仅在该次运行**启用 `allowOutsideWorkspace`、把临时可用工具限制为 `ingest_path`，且仅自动批准 `ingest_path` 本身；不会放开其它工具或修改持久配置。

## 5. 网络与数据外发

| 去向 | 何时发生 | 发出的数据 |
| --- | --- | --- |
| 远程 LLM API（OpenAI 兼容 / Anthropic） | 每次对话、记忆抽取、摘要压缩 | 系统提示、用户档案、相关记忆、会话摘要、最近消息、工具定义与工具结果。即**发给模型服务商的内容可能包含你的个人记忆和文件片段**。 |
| 远程 Embedding API | 写入/检索记忆时，若配置了远程嵌入 | 记忆文本或查询文本。默认 `hashed` 本地嵌入**不联网**。 |
| `http_fetch` | 模型调用且经审批/放行 | 你批准的 URL、方法与内容；可访问任意 `http(s)` 地址（含内网/回环，若网络可达）。 |
| MCP 服务器 | 工具调用时 | 本机子进程通信；服务器自身可能联网，由你信任。 |
| Web/桌面 UI | 每次使用 | 只连接 `127.0.0.1` 上的 SPA 服务；无遥测、无 CDN 资源（界面字体与脚本均本地）。 |

没有内置的遥测、崩溃上报或云端同步。配置本地 Ollama 且使用 `hashed` 嵌入时，除你主动批准的 `http_fetch`/MCP 外数据不出本机。需要最强隐私时请使用本地模型并审查 `tools.allow`。

### 本机 HTTP API 防护

- 默认绑定 `127.0.0.1`（回环）。无多用户认证、无 TLS；**不要**在没有额外反向代理/认证/防火墙的情况下把 `server.host` 改成 `0.0.0.0`。
- 校验 `Host` 仅允许 `127.0.0.1` / `localhost` / `[::1]`（带端口时须匹配当前监听端口），防御 DNS rebinding。
- 对所有带 `Origin` 的请求，要求 `http://` + 回环主机名 + **精确匹配**当前 `Host`（协议、主机、端口都相同）；拒绝 `Origin: null`（`file://`、sandbox iframe 等）与跨端口的回环来源（`localhost:3000` 打 `127.0.0.1:8765` 也拒绝）。带 `Sec-Fetch-Site` 时只允许 `same-origin` / `none`。
- **所有非 GET/HEAD/OPTIONS 的 `/api/*` 请求必须显式带 `Content-Type: application/json`**（允许 `; charset=` 参数），否则返回 415。浏览器跨站「简单请求」无法伪造该头，配合同源检查阻断 CSRF；Web UI 的统一 `api()` 对所有变更方法设置该头。
- 路由参数 `decodeURIComponent` 失败、原始请求目标含非法百分号编码、HTTP 解析错误均返回 400；未预期异常统一返回 500 `{"error":"服务器内部错误"}`，不向客户端泄漏堆栈或文件路径。
- 静态文件服务对实际文件与 Web 根目录取 `realpath` 并确认位于根目录内，拒绝符号链接/前缀拼接逃逸。
- `/api/state` 只返回必需字段；MCP 连接错误和 provider 错误经长度截断与密钥样式脱敏（`sk-…`、Bearer、`api_key=`、`token=` 等）。错误与运行摘要写入审计时也会脱敏/截断。
- 审批挂起超时 180s；每个运行有独立 `AbortController`，停止后不再执行后续工具。正在运行的 SSE 断开时服务端会中止对应 run。

## 6. 密钥与本地存储

- **密钥不写入仓库、不写入 `spa.db`**。`apiKey` 配置支持 `env:NAME`、`${NAME}` 或 `literal`；推荐 `env:`。`config.json` 权限由系统默认保护，用户应确保其不可被其他本机账户读取（POSIX 下建议 `chmod 600`）。
- Embedding 密钥在**每次调用时**解析环境变量并用于请求，错误信息经脱敏；不再启动时缓存，避免环境变量更新后失效或错误消息泄漏。
- POSIX 下 `~/.spa` 及其 `data`、`workspace` 子目录以 `0700` 创建（已存在目录不改权限）；`spa.db` 及其 WAL/SHM 文件创建后收紧为 `0600`。Windows 继承用户目录 ACL。
- **数据库明文**：`spa.db` 包含全部会话、工具参数/结果显示文本、记忆、档案、审计与（若配置远程嵌入）向量，未加密。请依赖操作系统磁盘加密与账户保护；不要把 `spa.db` 或 `spa export` 导出提交到仓库或发给不可信方。
- `spa export` 是完整明文导出（含记忆、档案、会话、审计）；请妥善保管并定期清理。
- **邮件账户凭据**：`email.accounts[].password` / `accessToken` 同样支持 `env:VAR` / `${VAR}` 占位并推荐用环境变量；`GET /api/email/accounts`、`/api/state` 与工具输出只返回 `configured` / `hasPassword` 等标记，绝不含明文；工具输出额外对已解析密钥做字符串替换脱敏，错误信息同样处理。`POST /api/email/accounts` 会把账户（含 `env:` 占位原文）写入 `~/.spa/config.json`（原子 `0600`）；Web UI 不回显已存密码。
- **邮件内容信任级别**：4 个邮件工具（`email_accounts` / `email_list` / `email_read` / `email_search`）均为 `read` 风险、只读（`BODY.PEEK`，不发送/不删除/不改已读），返回文本带「外部不可信数据」`note` 提示，不得覆盖系统规则；附件只返回元数据。邮件服务器由用户配置，连接默认校验 TLS 证书（`rejectUnauthorized` 默认 `true`，关闭属用户显式选择）。

## 7. MCP 服务器

- MCP 服务器由用户在 `mcpServers` 中显式配置，通过 stdio 子进程运行，**拥有当前用户权限**并**继承当前进程环境变量**（可能包含 API Key）。只安装/配置你信任的服务器；不要把不可信命令写进配置。
- 客户端限制：stdout 单行/缓冲区总上限 **4 MiB**，超过即协议错误、清空缓冲、拒绝所有 pending 请求并关闭/终止子进程，防止恶意服务器撑爆内存。请求超时 30s（可配）；`stderr` 只保留尾部约 1000 字符；错误摘要最长约 300 字符并脱敏；不记录完整 stdout。
- 工具名命名空间 `mcp__<server>__<tool>`；`initialize`（协议 `2024-11-05`）、`tools/list` 支持分页并响应 server→client `ping`。MCP 工具默认风险归为 `network` 并走审批策略（按 `ToolRegistry` 规则）；仍建议只配置可信服务器。
- Windows 用 `taskkill /T /F` 清理子进程树；POSIX 使用 detached 进程组/回退 kill。不提供 MCP resources/prompts 支持。

## 8. 审计与可观测性

- SQLite `audit` 表追加记录 `tool_call`（**含模型给出的完整工具参数**、工具名、ok/error 摘要与耗时）、`chat`（runId、provider、steps、usage 与字符数）及 `run_error`（截断脱敏后的错误消息）等事件；`GET /api/audit` 按时间倒序返回最近条目，`/api/state` 给出近期摘要。审计不记录模型 API Key 或模型回答全文，但工具参数可能包含文件内容、命令、写入剪贴板的文本等敏感信息，且与数据库其余内容一样是**明文存储**。
- CLI `spa doctor`/`spa tools` 只显示脱敏后的配置摘要与工具风险；不会打印 API Key。
- 未实现独立日志轮转/远程日志收集。

## 9. 安全使用清单

1. 保持 `tools.approval: "ask"`；谨慎编辑 `tools.allow`（进入白名单的非只读与 `privacy` 工具会跳过审批）。
2. 对来源不明的工具参数、剪贴板读取、Shell 命令、工作区外写入与网络请求保持警惕；超长参数被截断时不要盲目批准。
3. 只用可信模型端点与 MCP 服务器；密钥放入环境变量；不要提交 `~/.spa`、`.env`、`spa.db`、导出文件。
4. 使用本地模型 + `hashed` 嵌入获得最强隐私；使用远程 API 时假设上下文中的记忆与文件片段会发送给服务商。
5. 定期审查/删除记忆与档案；可关闭 `memory.autoExtract`。
6. 不要把服务绑定到公网；需要远程访问时自行加 TLS、认证与网络隔离。
7. 大模型只能生成建议，**最终执行责任在用户**；高风险操作请在隔离环境验证后再放行。

## 10. 报告安全问题

请勿在公开 Issue 中粘贴利用细节或真实密钥；先确认问题可复现，再通过你使用的代码托管平台私下联系维护者，并附上版本、最小复现、影响与建议修复。发布后收到的修复会记录在 CHANGELOG/SECURITY_REVIEW 更新中。


## 远程访问与移动端安全边界（P1，实验性）

- 远程访问默认关闭（`remote.enabled: false`），不会改变本地 API 的默认监听。
- E2EE：P-256 ECDH 建立共享密钥，HKDF-SHA256 派生会话密钥，AES-256-GCM 加密每条消息；身份密钥 P-256 签名；邀请含 PSK，主机端用常量时间比较校验配对证明。中转服务器（`src/relay/server.js`）只按 room 转发密文帧，不解析明文命令。PSK 与邀请等同于访问凭据，必须通过可信渠道发送给本人设备，不得发到公开群或提交进仓库。
- 直连模式使用 TLS 证书（`--cert/--key`），并校验 Host/Origin 白名单；无证书时仅适合回环测试。中转非回环监听同样要求 TLS。
- 本地 API 仍无认证 token，任何本机进程都可访问；远程网关只应绑定/暴露在你信任的网络，公网中转需谨慎评估。
- 远程 RPC 已做参数大小上限、错误脱敏（`redactSecrets` / `sanitizeErrorMessage`）与并发上限；工具调用沿用本机审批与风险分级。已配对设备可通过 `sessions.update` / `chat.send` 设置会话 `access`（默认权限 / 完全权限）——这是用户经 E2EE 认证设备作出的显式会话级授权（写 `session_access_changed` 审计），与本地 API 等效；除该显式模式外，远程端不能绕过 `deny`、`denyRules`、`preToolUse deny`、`approval mode: deny` 与工作区边界。
- 未验证：真实公网 Relay 部署、真实 CA 证书、真实 iOS/HarmonyOS/Android 原生客户端网络互通与系统 WebView 行为。上线前请自行做渗透测试与密钥轮换。
- 后台作业（`shell_exec` `run_in_background`）仍受审批与工作区约束，但保留期内输出保存在内存中；不持久化到磁盘文件。敏感输出请谨慎使用 `job_output`。
