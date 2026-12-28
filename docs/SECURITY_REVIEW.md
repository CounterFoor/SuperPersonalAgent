# 安全审查与加固记录

> 版本：v0.1.0 · 审查日期：2026-12-29 · 环境：Windows 11、Node v24.15.0
>
> 对应代码：当前仓库 `main` 分支。运行时的安全策略与用户须知见 [SECURITY.md](SECURITY.md)。

## 1. 摘要

发布前，SPA 做了一轮独立的代码审查与离线 PoC 验证（覆盖 `src/**`、`desktop/**`、`scripts/**`、`package.json` 与配置），并在审查后把修复当作第一优先级处理。**共发现 14 条问题：Critical 0、High 0、Medium 4、Low 8、Info 2**。其中：

- **11 条已修复**（W13-01、03、04、05、06、07、08、09、10、11，以及 W13-14 的文档与 `spa ingest` 部分）；
- **1 条已做分层缓解**（W13-02：定界/转义/系统规则声明，残余是自动记忆仍不经审批）；
- **1 条部分修复**（W13-12：stdout 缓冲已限 4 MiB；MCP 环境变量白名单与 Windows `.cmd` 引号处理保留为已知风险）；
- **1 条接受为已知限制**（W13-13：长会话默认取最近 200 条、检索全表扫描的规模问题）。

审查基线是 97 个测试通过的版本；修复后完整套件为 **117 个测试，115 通过、2 个仅在 POSIX 运行的断言在 Windows 跳过、0 失败**，另外用真实 Electron 窗口执行了端到端 UI 冒烟测试，并重新运行了审查时的利用脚本（PoC）验证修复。

**核心结论**：未发现 Critical/High 级别的直接 RCE 或本地提权。原有防线（默认仅 loopback 绑定、Host 检查防 DNS rebinding、工作区 realpath 路径防护、工具审批顺序与 fail-closed、参数校验、Electron 沙箱、Markdown 转义、SQLite 参数化查询）是扎实的；问题集中在**信任边界**——浏览器跨源、自动记忆抽取、隐私类工具分类、审批信息完整性与子进程生命周期。本次修复都围绕这些边界展开，但仍保留下面「残余风险」中明确列出的限制。

## 2. 范围与方法

- **静态审查**：逐行阅读配置/CLI/Agent/Server/工具/记忆/嵌入/Provider/MCP/Web/桌面/脚本的实现。
- **离线 PoC**：在 `os.tmpdir()` 下创建临时 `SPA_HOME` 与工作区，使用本地 mock 模型，无真实 API Key、无外网请求、无可逆操作之外的文件改动：
  - HTTP：Host/Origin/CSRF、CSP、错误泄漏；
  - 路径：`../`、绝对路径、盘符、UNC、`\\?\`、设备路径、junction/符号链接、Windows ADS、`shell_exec cwd`；
  - 子进程：Windows 超时后孙进程是否存活；
  - 数据导入：超时/取消后是否继续写记忆、单文件导入；
  - 提示词注入：记忆/档案投毒进入系统提示词、自动抽取是否经过审批；
  - 记忆 SQL/FTS 健壮性；Markdown XSS 载荷；
  - 剪贴板工具的默认审批行为。
- **回归**：每条修复都配有单元或集成断言；修复后重新运行完整测试、UI 冒烟和关键 PoC。
- **复查范围说明**：审查后新增的 UI 冒烟脚本、CLI 小修复也纳入了同一轮修复和测试。

## 3. 发现与处置

| ID | 级别 | 问题 | 状态 | 修复/验证位置 |
|---|---|---|---|---|
| W13-01 | Medium | `Origin: null` 与任意 loopback 端口被放行；写请求不校验 Content-Type，恶意本机页面可盲 CSRF 本地 API | **已修复** | `src/server/index.js`：精确同源 Origin（含端口、拒绝 `null`）、`Sec-Fetch-Site`、非只读 `/api/*` 强制 JSON Content-Type、请求体上限；`src/web/app.js` 写请求统一带 JSON 头。`tests/server.test.js` 覆盖 null/跨端口/跨源/Sec-Fetch-Site/415；PoC 复跑返回 400/403 |
| W13-02 | Medium | 自动记忆抽取不经审批，不可信内容持久化为记忆/档案并原样进入系统提示词 | **已缓解** | `src/core/agent.js` 用 `<user_memory kind="profile|recalled">`、`<conversation_summary>` 包裹并转义数据/属性，系统提示明确数据非指令；`src/memory/consolidation.js` 加固提示词与输出解析。`tests/agent.test.js` 注入用例断言定界与转义。残余见 §4 |
| W13-03 | Medium | CLI 审批提示把参数截断到 300 字符，无法核对完整命令/写入内容 | **已修复** | `src/cli.js`：审批参数上限 8000 字符，截断时显式提示「参数过长，已截断，批准表示你同意完整内容」；chat 与 ask 两条路径统一。`tests/cli.test.js` 覆盖长命令展示与警告 |
| W13-04 | Medium | `clipboard_read` 归为 `read` 自动放行，剪贴板秘密可在无审批下进入模型上下文 | **已修复** | `src/tools/index.js`：`RISK_LEVELS` 增加 `privacy`（`read < write < exec < privacy < network`）；`src/tools/builtin.js` 中 `clipboard_read` 标为 `privacy`；Web UI 为隐私级加独立徽标；默认 `ask` 下必须经审批（`tools.allow` 显式授权仍可跳过，这是用户主动选择）。`tests/tools.test.js`、`tests/config.test.js`、`tests/server.test.js` 断言 |
| W13-05 | Low | `shell_exec` 超时/取消在 Windows 只结束直接子进程，孙进程存活 | **已修复** | `src/tools/builtin.js`：Windows 先 `taskkill /pid <pid> /T /F` 再兜底 `child.kill()`；POSIX 以 detached 进程组启动并 `process.kill(-pid, 'SIGKILL')`。`tests/tools.test.js` 含超时、进程树与取消用例。残余：完全脱离父子关系的后台孤儿进程需要 Windows Job Object，见 §4 |
| W13-06 | Low | 未预期异常（如 URI 解码错误）以 500 泄漏原始内部错误 | **已修复** | `src/server/index.js`：畸形 URL 编码返回 400；未预期异常返回泛化 500，具体错误仅写服务端日志；静态资源与 MCP/Provider 错误统一脱敏截断。`tests/server.test.js` 断言 |
| W13-07 | Low | `ingest_path` 忽略取消信号，超时/停止后仍继续写入记忆 | **已修复** | `src/tools/builtin.js`：文件与分块循环检查 `ctx.signal.aborted` 并抛出。`tests/tools.test.js` 验证超时后不再调用 `addMemory`；PoC 复跑后新增调用为 0 |
| W13-08 | Low | `ingest_path` 传入单个文件时 `resolved.name` 为 `undefined` 而崩溃 | **已修复** | 改为 `path.extname(resolved)`；`tests/tools.test.js` 覆盖单文件导入 |
| W13-09 | Low | Windows ADS（`文件:流名`）可在工作区内写隐藏数据；静态服务未做 realpath 校验 | **已修复** | `src/tools/builtin.js` 拒绝 Windows 路径组件中的冒号/ADS；`src/server/index.js` 静态服务先 realpath 规范化并再次确认位于 `src/web/`，非法编码 400。`tests/tools.test.js`、`tests/server.test.js`、PoC 复跑验证 |
| W13-10 | Low | POSIX 下数据目录与 SQLite 文件权限过宽 | **已修复** | `src/config.js`：POSIX 上目录 `0o700`，`config.json` `0o600`；`src/memory/index.js`：`init()` 后对数据库及 WAL/SHM 尝试 `chmod 0o600`。`tests/config.test.js`、`tests/memory_extras.test.js` 在 POSIX 上断言（Windows 跳过） |
| W13-11 | Low | 嵌入错误未脱敏且密钥只在构造时解析；MCP stderr 尾部经 `/api/state` 暴露可能含凭据的信息 | **已修复** | `src/memory/embeddings.js`：每次调用解析 `env:`/`${VAR}` 凭据，错误经 `redactSecrets`；`src/mcp/client.js`：stderr 诊断与对外错误分离、脱敏并限制长度；`src/server/index.js` 对会话级 MCP 错误再次脱敏/截断。`tests/memory_extras.test.js`、`tests/mcp.test.js`、`tests/server.test.js` 覆盖 |
| W13-12 | Info | MCP 继承完整环境变量、Windows `.cmd` 引号转义、stdout 无上限 | **部分修复** | `src/mcp/client.js`：stdout 缓冲上限 4 MiB，超限报错并断开；错误信息有长度上限。环境变量白名单与 `.cmd` 引号处理未改，见 §4 |
| W13-13 | Low | 长会话历史默认截断到最近 200 条；记忆检索随规模增长呈平方级 | **已知限制** | 未改算法。文档已如实说明；路线图 S7 规划历史分页与候选预筛 |
| W13-14 | Info | 文档表述不一致；`spa ingest` 为了自动批准把临时 runtime 的全局 `approval` 设为 `allow`；`will-navigate` 对非本机地址会打开系统浏览器 | **已缓解** | 文档已与代码对齐；`src/cli.js` 的 `cmdIngest` 现在只保留 `ingest_path` 工具（移除其余全部工具）并设置 `allow:['ingest_path']` + `allowOutsideWorkspace`，不再全局放宽；`will-navigate` 仍拦截并调用系统浏览器打开非本机 http(s)（与 `setWindowOpenHandler` 相同），未发现安全影响，作为行为记录保留 |

### 修复中的关键设计点

1. **浏览器来源校验（W13-01）**：带 `Origin` 的请求必须是 `http://`、无 userinfo/path/query/hash 的回环源，且 `host:port` 与请求 `Host` 完全一致；`Origin: null`、https、跨端口一律 403。带 `Sec-Fetch-Site: cross-site` 也拒绝。非只读 `/api/*`（POST/PUT/PATCH/DELETE）如果 Content-Type 不是 `application/json` 返回 415。Web UI 的所有写请求（包括 DELETE）在共用 `api()` 中统一补齐 JSON 头，服务端与 UI 同步修复后真实 Electron 端到端测试通过。
2. **隐私风险级（W13-04）**：`privacy` 独立于 `read`，位于 `exec` 与 `network` 之间；`clipboard_read` 不再因「只读」而自动放行。该等级在工具列表、设置面板、审批提示和文档中保持一致。
3. **提示词注入分层缓解（W13-02）**：原始 JSON 字符串不是可靠的安全边界，单独转义也不够。现在的做法是三层叠加：数据用不可混淆的定界元素包裹并转义标签/属性；系统规则明确这些区块与工具结果均为不可信数据；工具执行仍必须通过审批。它降低但不能消除「模型把恶意数据当指令再请求工具」的风险，所以审批、`privacy` 分类与用户核对才是主防线。
4. **取消语义贯穿工具（W13-07）**：`ToolRegistry` 的 Promise.race 只能让调用方尽早返回，真正的副作用在 handler 内部；因此所有会产生写入副作用的循环都必须检查取消信号，`ingest_path` 已处理。
5. **失败默认关闭**：未配置审批处理器、审批抛错、超时、取消、SSE 断开都会拒绝待批准调用；`deny` 始终优先于 `allow` 与模式设置。

## 4. 残余风险与已知限制（文档与实现一致的版本）

| 风险 | 当前状态与说明 |
|---|---|
| 自动记忆抽取无人工审核 | `memory.autoExtract` 默认开启：每轮最终回答后会异步于用户（同步于本轮、25 秒超时）调用模型抽取 durable 事实/画像并落库。抽取内容经过定界/转义与系统规则提示，但**不经过审批**；来自网页、文件、工具或 MCP 的间接提示词注入仍可能被写入长期记忆，影响后续轮次。可在配置中设 `"memory": { "autoExtract": false }` 关闭；记忆面板可查看与删除。 |
| 本地 API 无认证 | 服务只绑定 loopback 并经 Host/Origin/Fetch Metadata/Content-Type 防浏览器跨源与 DNS rebinding，但任何本机进程都能调用 `/api/*`；知道挂起 `approvalId` 的本机进程可以批准。未实现 token/多用户隔离。 |
| `tools.approval: "allow"` 或大范围 `tools.allow` | 用户显式配置后非只读工具（以及 `privacy` 工具）可跳过审批；在无认证本地 API 前提下这会显著放大 CSRF/本机恶意进程风险。应仅在可信环境使用。 |
| CLI `--yes` / 交互审批 | `--yes` 自动批准全部工具（含 `privacy`）；交互审批最多展示 8000 字符参数，超出会截断并明确警告，用户批准即意味着同意未展示部分；超长内容请到 Web/Desktop 审批卡查看完整 JSON（`<details>` 展开）。 |
| 审批归属 | `POST /api/approvals/:id` 仅在请求体显式提供 `runId` 时校验归属；无认证 token。审批 ID 为随机 UUID，一次性，约 180 秒超时，取消/断连自动拒绝。 |
| 进程树清理的边界 | 超时/取消会清理 shell 及其子孙进程；但命令若在后台启动完全脱离父子关系的进程（例如独立服务/守护进程）并在 shell 返回后继续运行，当前没有 Windows Job Object 约束，无法保证回收。 |
| MCP 进程信任边界 | MCP 服务器是用户配置的受信任程序，继承 `process.env`（可能含模型/云凭据）；stdout 缓冲已限 4 MiB，stderr/错误已脱敏截断，但单条 MCP 返回文本没有独立于 `tools.maxOutputChars` 之外的额外限制，MCP 工具调用仍需要审批（`risk:'network'`）。 |
| 审计日志 | 记录完整工具参数与用户消息，**明文**存储、不脱敏、不自动轮转；记录工具调用但不单独记录用户批准/拒绝的决策事件；任何能读取数据目录或调用 `/api/audit` 的本机主体都可见。 |
| 数据库明文 | 记忆、会话、画像以明文存于本机 SQLite；POSIX 上目录 0700、文件 0600，Windows 依赖用户目录 ACL；没有静态加密。 |
| 长会话与检索规模 | `getMessages()` 默认最多 200 条，UI/上下文/压缩看不到更早消息；去重、建链与检索在 JS 中对全部记忆计算 cosine，大量导入后延迟上升；`getLinkedMemories()` 尚未接入检索。 |
| 模型/嵌入信任 | 发给配置的模型服务商的内容包括系统提示、注入的记忆/画像、工具返回文本（可能含剪贴板、文件内容）；本地 Ollama 不外发，远程 API 会。嵌入默认离线哈希；配置远程嵌入时文本会发往该端点。 |
| 平台验证 | 自动化在 Windows 11 上完成；macOS/Linux 只有代码路径与条件断言（POSIX 权限用例在非 Windows 才运行，本机被跳过）；热键、托盘、失焦隐藏等桌面集成未在 macOS 真机验证。 |
| UI 冒烟与 `SPA_SMOKE` 的覆盖 | `SPA_SMOKE=1` 验证应用能启动、加载本地页面并干净退出；`npm run test:ui` 在真实窗口里驱动 mock 对话验证发送→审批→写文件→最终回答与截图，但不等同于对所有交互、热键、托盘或无障碍的完整测试。 |

## 5. 做得好的地方（保留并应在后续改动中维持）

1. **工作区边界严谨**：`resolveSafePath` 同时做词法边界与 realpath 校验；递归遍历依赖 `Dirent` 跳过符号链接；PoC 对 `../`、绝对路径、盘符、UNC、`\\?\`、设备路径、junction 的逃逸尝试全部被拒绝。
2. **审批集中且顺序合理**：`ToolRegistry._checkApproval` 的 `deny → read → allow → mode → ask` 顺序清晰；无处理器/抛错/超时默认拒绝；审批 ID 使用 `crypto.randomUUID()` 且一次性。
3. **Web 与 Electron 加固有效**：Markdown 渲染先转义再构造 HTML、链接仅 http(s)；HTML 响应带较严格 CSP；Electron 启用 `contextIsolation`、`nodeIntegration:false`、`sandbox:true`，preload 只暴露 5 个最小 IPC 方法。
4. **SQLite 查询安全**：SQL 全部参数绑定；FTS 查询构造限制短语并转义引号，失败可回退 LIKE/词重叠；PoC 的 SQLi/FTS 异常查询未破坏数据。
5. **供应链卫生**：核心零第三方运行时依赖，仅 Electron 为 devDependency；CI 最小权限。审计记录与依赖清单请见 [SECURITY.md](SECURITY.md)。

## 6. 验证记录（2026-12-29）

| 检查 | 结果 |
|---|---|
| 审查时基线测试 | 97 tests / 97 pass / 0 fail（约 5.0s） |
| 修复后完整测试 `npm test` | **117 tests / 115 pass / 2 skipped (POSIX-only on Windows) / 0 fail** |
| 分文件用例数 | config 9、memory 11、memory_extras 10、providers 18、tools 18、mcp 11、agent 15、cli 13、server 12 |
| 真实桌面端到端 `npm run test:ui` | 通过：Electron 窗口加载、发送消息、工具调用、批准卡片、写文件、最终回答、0 控制台错误（截图样例见 `docs/assets/`） |
| 离线演示 `npm run demo` | 通过：单次提问触发 mock 模型两轮响应与 `time_now` 工具调用后退出；`--ask "请写一个文件 demo-note.txt"` 可触发 `fs_write` 审批并写入临时 workspace |
| 静态自检 `npm run verify` | 通过：完整测试 + 必需文件、入口启动、API 路由、版本/截图/文档引用 |
| PoC 复跑 | `Origin:null`/跨源/无 JSON Content-Type 被拒；畸形 URL 400；`clipboard_read` 默认触发审批回调；ADS 路径被拒；超时后 `ingest_path` 不再写记忆 |

## 7. 后续建议

- 为本地 API 增加随机 token 或 Unix 域套接字/命名管道，并绑定审批到会话/连接；
- Web/Desktop 增加「待审核记忆」队列，让自动抽取的条目在进入系统提示前可由用户确认或撤销；
- 为 Windows `shell_exec` 引入 Job Object，彻底约束后台孤儿进程；
- MCP 环境变量白名单与 `cmd.exe` 兼容的参数引用；
- 审计日志加密/脱敏与审批决策事件；长会话分页与向量候选预筛；
- macOS 真机测试热键/托盘/失焦隐藏，并在 CI 的 macOS runner 上运行完整测试。

---

*本记录是对抗性审查与修复的工程总结，不构成第三方认证或渗透测试报告。*
