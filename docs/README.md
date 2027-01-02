# SPA 文档索引

| 文档 | 读它了解什么 |
|---|---|
| [README（仓库首页）](../README.md) | 产品是什么、核心特性（含 P1、远程 E2EE 与移动端）、三张界面截图、快速开始、验证结果、平台状态、已知限制 |
| [QUICKSTART.md](QUICKSTART.md) | 从零安装：Node、Ollama / 远程 API、CLI、Web、桌面悬浮窗、远程访问与移动端入口、首次工具调用与记忆检查、常见问题入口 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 架构总览、请求时序、记忆/检索、Agent 循环、P1 模块（Hooks/并行/作业/委派/Watchdog/审计统计）、远程 E2EE 安全模型、工具与安全边界、Provider、MCP、HTTP/SSE、桌面壳、事务与错误模型、配置、测试矩阵、S1–S22、ADR 设计决策、实现细节附录 |
| [CONTRACTS.md](CONTRACTS.md) | 模块接口契约：Config、Memory/Embeddings/Consolidation、Providers、Tools（21 个内置工具 + 4 个只读邮件工具 + 可选 13 个 `desktop_*` / 12 个 `browser_*` 工具与 Hooks/denyRules/并行/审批审计）、MCP、HTTP API/SSE（含 stats/jobs/tasks/audit/asOf/cursor/并发 run/系统提示词/邮件/voice/usage/budget）、远程 E2EE 协议与网关 RPC、Web UI、Desktop、Agent 主循环、验证命令 |
| [SECURITY.md](SECURITY.md) | 威胁模型、数据流、本地服务防护、工具风险与审批（Hooks/denyRules）、远程 E2EE 安全模型与中转信任边界、密钥与数据库、提示词注入、供应链、审计、残余风险与报告漏洞 |
| [SECURITY_REVIEW.md](SECURITY_REVIEW.md) | 发布前独立审查的 14 条发现（0 Critical / 0 High）、逐条修复与验证、PoC 方法、残余风险、后续建议 |
| [FAQ.md](FAQ.md) | 实际使用问题：模型配置、记忆机制、审批、MCP、桌面热键、故障排查、数据备份、测试与已知限制 |
| [DEMO.md](DEMO.md) | 不配置模型/Key 的离线演示：mock 模型如何驱动一次包含工具调用、审批与 SQLite 会话持久化的对话 |
| [UI_SMOKE.md](UI_SMOKE.md) | 真实 Electron 窗口冒烟测试：运行方式、覆盖的交互、产物截图与限制 |
| [ROADMAP.md](ROADMAP.md) | 已完成状态、P1 与远程/移动端交付状态（含未验证边界）、S1–S22 未实现方向与优先级 |
| [../mobile/README.md](../mobile/README.md) | uni-app 移动端：功能页、协议细节、H5 构建命令（已实测成功）、原生三端构建步骤（未验证）与已知限制 |
| [research/super-agent-ideas.md](research/super-agent-ideas.md) | 先进 Agent 理念调研（MemGPT/Letta、Generative Agents、A-MEM、Mem0、Graphiti、CoALA、ReAct、Reflexion、Voyager 等）及其在 SPA 中的落地映射与未采纳项 |

## 界面截图

| 欢迎页 | 工具审批 | 完成回答 |
|---|---|---|
| ![欢迎页](assets/ui-home.png) | ![工具审批](assets/ui-approval.png) | ![完成回答](assets/ui-final.png) |

截图来自本仓库实际运行的 Electron 桌面悬浮窗与本地 mock 模型（测试数据：用户请求在当前工作区写入 `ui-smoke-proof.txt` 并回报结果；文中 `mock · mock-model` 表示离线演示模式，不是真实模型回答）。

## 安全与边界速查

- 默认只自动放行 `read` 工具；`write / exec / privacy / network` 都需要批准，`deny` 优先；`clipboard_read` 属于 `privacy`。
- `tools.denyRules` 与 `tools.hooks`（`preToolUse` / `postToolUse` / `stop`）可额外拒绝或要求审批，但不会放宽审批与工作区边界；审批决策写 `approval_decision` 审计。
- 文件工具限制在工作区（含 realpath 检查与 Windows ADS 拒绝）；`shell_exec` 在批准后以当前用户权限运行。
- 数据在 `~/.spa/`（或 `SPA_HOME`）明文 SQLite；POSIX 下目录 0700、文件 0600；没有静态加密，不要把数据目录提交到版本库。
- 本地 HTTP 服务仅用于本机，默认回环绑定；有精确 Origin / Fetch Metadata / JSON Content-Type 校验，但**没有认证 token**。
- 远程访问默认关闭（`remote.enabled: false`）：开启后必须经 E2EE 握手（P-256 ECDH + ECDSA + PSK proof，AES-256-GCM 加密帧）与已授权设备校验；直连必须自备 TLS 证书并校验 Origin / Host（`remote.direct.allowedHosts`），中转只转发密文；PSK 邀请码与主机公钥须走安全渠道分发。手机端未做真机网络端到端验证。
- 自动记忆抽取默认开启，抽取的记忆默认进入待确认队列（`memory.governance.mode: "proposal"`），批准/拒绝后再入库或丢弃；`"auto"` 直接写入，`"off"` 或 `memory.autoExtract: false` 关闭抽取；`profile` 更新与摘要仍自动保存。
- 完整列表与残余风险见 [SECURITY.md](SECURITY.md) 和 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。

## 资产

`docs/assets/` 中的截图用于 README 与本文档；`docs/research/` 为调研原文。所有图片均为本地文件，不依赖外链。

## 贡献与验证

```powershell
npm test          # 共 38 个测试文件 435 项（macOS 实测 432 通过、2 项平台专用用例跳过、0 失败）
npm run verify    # 完整测试 + 静态自检（文件、脚本、CLI、语法、路由、链接、截图、泄漏扫描）
npm run demo      # 离线单次演示（mock 模型 + time_now）
npm run test:ui   # 真实 Electron 端到端冒烟（需图形会话）
```

接口变更时请同步更新 [CONTRACTS.md](CONTRACTS.md)、对应测试与 [ARCHITECTURE.md](ARCHITECTURE.md)；安全策略变更必须同时更新 [SECURITY.md](SECURITY.md)。许可证：[MIT](../LICENSE)。
