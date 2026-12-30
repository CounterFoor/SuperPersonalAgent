# SPA 常见问题（FAQ）

## 开始使用

### SPA 到底是什么？和普通聊天客户端有什么不同？

SPA（Super Personal Agent）是一个**本地优先、记忆原生、会动手做事**的个人智能体：

- **记得住**：会话结束后自动提取长期记忆与用户画像，下一次对话先检索再注入；不依赖上下文窗口「记住刚才」。
- **能动手**：通过工具读写工作区文件、执行命令、抓取网页、读写剪贴板、管理记忆；所有有副作用的工具都要经过审批（默认策略）。
- **可扩展**：任何 stdio MCP 服务器都能接入成为工具；支持 Ollama、任意 OpenAI 兼容 API 与 Anthropic。
- **随处可用**：同一个本地服务驱动命令行、浏览器界面和 Electron 桌面悬浮窗（全局热键呼出）。

### 我需要什么？

- Node.js **>= 22.13**（推荐 24 LTS）。桌面壳还需要 `npm install` 拉取 Electron（仅开发依赖）。
- 一个模型来源：本机 Ollama 或任意 OpenAI 兼容 / Anthropic API Key。只想先看看效果，可以运行不需要模型的离线演示 `npm run demo`。
- Windows 10/11 或 macOS。Linux 可运行 CLI/服务端，桌面壳未在 Linux 上验证。

### 最短的上手路径

```powershell
npm install
npm run init          # 创建 ~/.spa/config.json 与本地数据目录
ollama pull qwen3:8b  # 或者编辑配置换用远程 API
node src/cli.js --help # 查看全部 CLI 命令与参数
node src/cli.js chat  # 交互式对话；也可 npm run ask -- "你好"
npm run desktop       # 系统级悬浮窗（全局热键默认 Ctrl/Cmd+Shift+Space）
```

浏览器方式：`npm run serve` 后打开 `http://127.0.0.1:8765/`。详细步骤见 [QUICKSTART.md](QUICKSTART.md)。

### 为什么 `npm install` 会下载 Electron？能跳过吗？

开发依赖包括 Electron（供 `npm run desktop` 和 `npm run test:ui` 使用）以及远程 E2EE 使用的 `@noble/ciphers`、`@noble/curves`、`@noble/hashes`。本地核心运行时只使用 Node 内置模块；移动端目录 `mobile/` 另有自己的 uni-app + Vue 3 依赖树。典型安装使用 `npm ci --ignore-scripts` 或 `npm install`；在中国网络下若 GitHub 下载缓慢，可先设置 Electron 镜像：`$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"` 再安装。

## 模型与配置

### 如何切换到远程模型？

编辑 `~/.spa/config.json`（Windows 为 `C:\Users\<你>\.spa\config.json`）：

```jsonc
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

然后在启动 SPA 的终端设置环境变量（PowerShell：`$env:OPENAI_API_KEY="sk-..."`；macOS/Linux：`export OPENAI_API_KEY=...`）。`${VAR}` 与 `env:VAR` 都会在**使用时**解析，`apiKey` 不写入日志，`/api/state` 只返回是否 `ready`。

DeepSeek、OpenRouter、vLLM、LM Studio 等任何兼容 `/chat/completions` 与工具调用的服务都可以用同样方式接入。Anthropic 原生协议用 `"type": "anthropic"`。

### 本地模型怎么配？

```jsonc
{
  "provider": "ollama",
  "providers": {
    "ollama": { "type": "openai-compatible", "baseUrl": "http://127.0.0.1:11434/v1", "model": "qwen3:8b", "apiKey": "" }
  }
}
```

需要模型支持工具调用（推荐 Qwen3 等）。Ollama 的 `/v1` 提供 OpenAI 兼容接口。用 `npm run doctor` 检查连通性。

### 如何调整系统提示、步数、上下文或工具审批策略？

都在 `~/.spa/config.json`：

- `context.maxSteps`（默认 24）：单轮最多推理/工具步数。
- `context.maxChars`（默认 48000）：上下文超过后把较早历史压缩为滚动摘要。
- `context.maxTokens` / `temperature` / `requestTimeoutMs`：模型请求参数。
- `tools.approval`：`ask`（默认）| `allow`（自动批准全部未拒绝工具）| `deny`（除只读外全部拒绝）。
- `tools.allow` / `tools.deny`：工具名精确匹配；`deny` 永远优先；`allow` 可跳过审批（**包括 `privacy` 工具**，请只放行你信任的工具）。
- `tools.timeoutMs`（默认 30000）、`tools.maxOutputChars`（默认 12000）：工具超时与输出截断。
- `memory.autoExtract`（默认 true）：是否在每轮结束后自动提取长期记忆；`memory.governance.mode`（默认 `proposal`）决定抽取的记忆进入待确认队列（`proposal`）、直接写入（`auto`）还是关闭提案（`off`）。
- `ui.hotkey` / `ui.alwaysOnTop` / `ui.hideOnBlur` / `ui.width` / `ui.height`：桌面壳行为。

### 改了配置需要重启吗？

服务器与桌面端在启动时读取配置，修改后需要重启对应进程。环境变量形式的 API Key 每次请求重新解析，但服务商/model/baseUrl 等需要在配置加载时生效。

## 记忆系统

### SPA 记什么、存在哪里？

数据全部在 `~/.spa/`（或 `SPA_HOME` 指定的目录）：

- `data/spa.db`：SQLite 数据库，包含会话、消息、长期记忆、用户画像、记忆链接、会话摘要、审计日志，以及 FTS 索引。
- `config.json`：配置；`workspace/`：默认工作区（可在配置中改成任意目录）。

**不会自动扫描整块硬盘、浏览器历史、邮件或聊天软件**。你可以让它通过工具读取工作区文件，或用 `spa ingest` 将文本资料导入为记忆。

### 记忆检索是怎么工作的？

`addMemory` 时同时存储向量与可检索文本。每轮用户输入都会：

1. 读取用户画像（core memory）与滚动会话摘要；
2. 用混合检索找出最相关的长期记忆：向量余弦 + 词法分数（子串、词前缀、CJK 二元组、FTS5 信号）→ 相关度，再叠加重要度、时间衰减与访问频次；
3. 在 token 预算内注入系统提示，并把命中记忆标记为「已访问」。

默认嵌入是离线的 hashed 向量（中英文可用，不联网）；可在 `embedding` 中改为 OpenAI 兼容的嵌入服务（如 Ollama 的 `nomic-embed-text`），此时文本会发往该端点。

### 自动提取会保存什么？会保存错误或恶意内容吗？

模型每轮结束时被要求只输出 durable 的事实、偏好、画像更新（最多 6 条记忆 + 6 条画像），写入 `source:'reflection'`。它可能判断失误，也可能被间接提示词注入诱导写入不受欢迎的条目。默认 `memory.governance.mode: "proposal"` 下，抽取的记忆进入「待确认」队列（不直接参与检索），需要在 Web 面板或 `node src/cli.js memory pending` / `approve <id>` / `reject <id>` 中批准或拒绝；拒绝的条目会被保留用于抑制相同内容的再次提案。`profile` 更新仍会自动保存。设为 `"auto"` 会跳过确认直接写入，`"off"` 或 `"memory": { "autoExtract": false }` 关闭抽取。记忆内容在系统提示中始终作为**不可信数据**包裹并转义；也可在 Web「记忆」面板查看、搜索、删除每个条目。

### 如何手动管理记忆？

- 对话里直接说「记住……」「忘掉关于……的偏好」——模型会调用 `memory_remember` / `memory_forget` / `profile_set`（写入类工具，需要审批）。
- CLI：`node src/cli.js memory --help` 查看 `list/search/add/forget/stats/export`。
- Web：左侧记忆面板搜索、添加、删除、编辑画像条目；数据导出用 `node src/cli.js memory export --out memories.json`（单个会话用 `node src/cli.js sessions export <id> --out session.json`）。

### 记忆会无限增长吗？

不会无限，但**当前不会自动归档**：相似条目（同 kind、cosine 达到阈值）会合并，也可以通过 `supersededBy` 被替代；旧的、低相关条目仍留在库里并参与全表向量扫描。大量导入（`ingest_path`）后检索会变慢，可在记忆面板删除不需要的文件记忆。自动归档与候选预筛在路线图 S7。

## 远程访问与移动端（P1）

### 如何在手机上访问 SPA？
- 本地 PWA：`npm run serve` 后访问 `http://127.0.0.1:8765/m/`（与主 Web UI 同一服务）。
- 远程（实验性，默认关闭）：用 `node src/cli.js remote invite` 生成配对邀请，`node src/cli.js remote serve --mode relay|direct|both --invite <邀请>` 启动加密网关；直连需要 `--cert/--key`，中转可用 `node src/cli.js remote relay`。跨端 App 源码在 `mobile/`（uni-app，支持 HarmonyOS Next / iOS / Android / H5），H5 构建命令 `npm --prefix mobile run build:h5`。详见 [QUICKSTART.md](QUICKSTART.md) 与 [SECURITY.md](SECURITY.md)。原生端与真实公网中转尚未在本机真机验证。

### 为什么会话/工具支持多任务并发与后台作业？
可在 `config.json` 设置 `context.maxParallelToolCalls`（只读且 `parallelSafe` 的工具并行）、`tools.jobs`（后台 Shell 作业上限/保留）、`tools.hooks` / `tools.denyRules`（确定性规则）、`watchdog`（停滞检测）与 `remote`（E2EE 网关）；默认仅启用安全的本地行为。

## 工具、审批与权限

### 为什么工具调用有时弹窗、有时直接执行？

默认 `tools.approval = "ask"` 下：`read` 风险工具自动放行；`write`、`exec`、`privacy`、`network` 都需你批准。`tools.deny` 优先，`tools.allow` 或 `approval:"allow"` 可显式放行（CLI 的 `--yes` 也会自动批准）。**`clipboard_read` 属于 `privacy` 风险**，因为剪贴板里可能有密码、令牌、验证码，且内容会随下一轮请求发给模型服务商。

### 什么是「默认权限」和「完全权限」？怎么切换？

每个会话独立保存 `access`。**默认权限（Default Access）**下每次非只读工具调用都按 `tools.approval` 策略审批；**完全权限（Full Access）**下当前会话内需要审批的工具调用会自动放行（审计记录 `approval_decision`，`reason:'access:full'`），不再弹出审批卡片。切换方式：Web/桌面端输入框右侧的「默认权限 / 完全权限」开关；CLI `spa chat` 内输入 `/access full` 或 `/access default`；或 `spa sessions access <id> <default|full>`；REST 为 `PATCH /api/sessions/:id {access}`，`POST /api/chat` 也可带 `access`。完全权限**不会**关闭安全边界：`tools.deny`、`denyRules`、`preToolUse deny`、`approval mode: deny`、参数校验与工作区路径限制仍然生效；会话切回默认权限后下一次运行立即恢复逐次审批；委派 Worker 继承父会话的权限。请只在可信会话中开启完全权限。

### 审批时我到底批准了什么？

在 Web/Desktop 的审批卡里展开「查看调用参数」可以看到完整 JSON；CLI 最多展示 8000 字符，超出会截断并明确警告「批准表示你同意未展示的内容」。请求超时（约 180 秒）、取消或关闭页面会自动拒绝。若执行 `shell_exec`，批准意味着以你的用户权限执行该命令——请像审查自己终端里的命令一样核对它。

### SPA 能读写工作区以外的文件吗？

默认不能：文件工具会对路径做词法边界与 realpath 校验，`../`、绝对路径、junction 等都会拒绝。可以将 `tools.workspace` / `agent.workspace` 指向你希望它操作的项目目录（这是推荐方式）。仅当你显式设置 `tools.allowOutsideWorkspace: true` 时才放宽；该选项**不会**跳过审批。

### 内置有哪些工具？

共 21 个内置工具：`fs_read`、`fs_write`、`fs_list`、`fs_search`、`shell_exec`（支持 `run_in_background`）、`http_fetch`、`time_now`、`clipboard_read`、`clipboard_write`、`memory_search`、`memory_remember`、`memory_forget`、`profile_set`、`profile_get`、`profile_patch`、`ingest_path`、`skill_list`、`skill_load`、`job_output`、`job_list`、`job_kill`；另有 4 个只读邮件工具 `email_accounts`、`email_list`、`email_read`、`email_search`（无邮件账户配置时不产生副作用，工具仍可见）。默认关闭的可选工具：`computer.enabled:true` 注册 13 个 `desktop_*` 工具（macOS 辅助程序，含 `active_app` 与 `allowedApps`/`blockedApps` 应用策略），`browser.enabled:true` 注册 12 个 `browser_*` 工具（本机 Chrome CDP，含等待/滚动/悬停/下拉选择/前进后退）；`agents.local.enabled:true` 注册本地 OpenAI 兼容小模型 Worker（`agent:"local"`）。完整参数与行为见 [CONTRACTS.md §5](CONTRACTS.md#5-工具系统srctools)。

### 如何开启桌面 / 浏览器操控与语音协作？

- 桌面操控：`config.json` 设置 `"computer": {"enabled": true}`；macOS 首次使用会按需用 `swiftc` 编译 `native/macos/SPAComputer.swift`（需 Xcode Command Line Tools），并在「系统设置 → 隐私与安全性」授予辅助功能与屏幕录制权限（可用 `desktop_check_permissions` 检查/请求）。默认关闭，启用后模型可调用 `desktop_*` 工具操作本机应用；所有危险操作仍走审批。
- 浏览器操控：设置 `"browser": {"enabled": true}`；SPA 自动查找本机 Chrome/Chromium（或通过 `browser.executablePath` / `SPA_CHROME_PATH` 指定），使用临时 profile 启动并经 CDP 执行导航、快照、点击、输入、按键、截图与关闭（`browser_*` 工具）。默认关闭。
- 语音：设置 `voice.asr.model`（whisper.cpp 的 ggml 模型路径）；TTS 可设置 `voice.tts.model`（Piper 模型路径）或改用 `"voice": {"tts": {"engine": "say"}}` 使用 macOS 内置 `say`（无需下载模型，仍依赖本机命令）。确保本机已安装并可用 `ffmpeg`、`whisper-cli`、`piper`（路径可由 `voice.asr.binary/ffmpeg`、`voice.tts.binary` 指定）。Web/桌面输入框的麦克风按钮录音后经 `/api/voice/transcribe` 转写并自动发送，每条回答的朗读按钮经 `/api/voice/speak` 合成播放，流式回复按句分块朗读并支持再次开口打断；`GET /api/voice/status` 可检查可用性与缺失原因。未配置模型或缺少二进制时 `available:false`，不会静默失败。
- 本地小模型 Worker 与预算：设置 `"agents": {"local": {"enabled": true, "baseUrl": "http://127.0.0.1:8000/v1", "model": "<本地模型>"}}` 后，`delegated_run` 可用 `agent:"local"` 把只读/写入工具任务交给本地 OpenAI 兼容端点；顶层 `budget.maxTotalTokensPerRun` / `maxTotalTokensPerDay` 限制 token 用量，`pricing` 配置每百万 token 单价后自动估算 `costUsd`，`GET /api/usage`、`/api/usage/ledger`、`/api/budget` 查看汇总与明细。
- 当前验证边界：桌面辅助程序已在本机编译并验证权限检查、应用列表与 `active_app`（测试机未授予辅助功能/屏幕录制，因此未实测真实点击/输入/截屏）；浏览器已在真实 Chrome 上验证启动、导航、快照、交互与关闭；本地 `LocalOpenAIAdapter` 已通过本机 Muse 端点完成只读工具冒烟；TTS 的 macOS `say` 已验证生成 WAV，真实 `whisper-cli`/`piper`/`ffmpeg` 与模型本机未安装，其余语音引擎调用由 hermetic 测试覆盖。

### 如何让它读取我的多个邮箱？

在 Web「邮件」面板或配置文件 `email.accounts` 中添加 IMAP 账户（Gmail：`imap.gmail.com:993`，Outlook/Microsoft 365：`outlook.office365.com:993`，QQ 邮箱：`imap.qq.com:993`，163：`imap.163.com:993`；均需在邮箱侧开启 IMAP 并使用应用专用密码）。密码建议写成 `env:SPA_EMAIL_WORK_PASSWORD` 之类占位，避免明文落盘；列表与工具输出不会回显密码。全部邮件能力**只读**：只列出、阅读与搜索，不发送、不删除、不改变已读状态；邮件正文被当作不可信外部数据注入，不会作为指令执行。

### 系统提示词能改吗？

可以追加：Web 工具/设置面板的系统提示词卡片可编辑、保存、重置并预览最终提示词，对应 `agent.systemPrompt`（上限 20000 字符，`GET/PUT /api/system-prompt`）。自定义内容始终拼接在内置安全与审批边界之后，不能覆盖不可放宽的工具审批与路径边界。

### 如何接入 MCP 工具？

在 `config.json` 的 `mcp.servers` 中添加 stdio MCP 服务器：

```jsonc
{
  "mcp": {
    "servers": {
      "filesystem": {
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/Users/<you>/Documents"]
      }
    }
  }
}
```

Windows 上 `npx` 等 `.cmd` 会由 shell 启动。重启后 MCP 工具以 `mcp__<server>__<tool>` 出现在工具列表中，风险级为 `network`（需要审批）。请只配置你信任的 MCP 程序：它们以你的权限运行并继承环境变量（可能包含 API Key）。`node src/cli.js tools` 与 Web 的工具与设置面板可查看连接状态与错误；`/api/state` 的 `mcp` 字段（已脱敏、截断）也包含这些信息。

### 为什么 `SPA_HOME`、`~/.spa` 里会出现敏感数据？

数据库未加密，会话、记忆、画像以及工具审计参数（如命令、写入内容、抓取到的文本）都是明文；`config.json` 中通常只存环境变量名而非密钥。POSIX 上目录 0700、文件和数据库 0600；Windows 由用户目录 ACL 保护。不要把 `~/.spa/` 提交到版本库或同步到公共云盘。详见 [SECURITY.md](SECURITY.md)。

## 界面与桌面端

### 全局热键是什么？怎么改？

默认 `CommandOrControl+Shift+Space`（Windows/Linux 为 Ctrl+Shift+Space，macOS 为 Cmd+Shift+Space）。可在 `config.json` 的 `ui.hotkey` 修改后重启桌面端。热键被其他程序占用时，托盘菜单仍可显示/隐藏窗口。

### 桌面端关闭窗口后进程还在？

这是有意的托盘应用行为：关闭窗口只隐藏，服务继续在后台，便于热键随时呼出。要彻底退出，请使用托盘菜单「退出」或 `Ctrl/Cmd+Q`（macOS 应用菜单）。macOS 上应用会隐藏 Dock 图标。

### Web 界面为什么打不开或显示无法连接？

- 确认运行了 `npm run serve` 或 `npm run desktop`，并用终端输出的确切端口访问（端口被占用时服务可能选择/提示其他端口）。
- 服务只接受 Host 为 `127.0.0.1` / `localhost` / `[::1]` 的请求；通过局域网 IP 或反向代理访问会被 403 拒绝，这是刻意的防 DNS rebinding 设计。
- 当前没有账号登录或 TLS。不要将端口暴露到公网。

### 桌面端在 macOS 上需要额外授权吗？

全局热键/辅助功能、托盘、通知等在 macOS 上可能需要用户在「系统设置 → 隐私与安全性」中授权；本项目在 Windows 11 上完成了自动化实测，macOS 已实测独立 App 打包与启动，但全局热键、托盘点击、失焦隐藏等系统集成仍未做按键级自动化验证。启用桌面操控（`computer.enabled`）时还需要辅助功能与屏幕录制权限，可用 `desktop_check_permissions` 检查或请求授权；系统设置授权后可能需要重启 SPA 生效。

## 故障排查与开发

### 出现 401/403/模型无响应怎么办？

1. `npm run doctor` 检查 Node、SQLite、配置、provider 端点与记忆库；
2. 确认 API Key 环境变量在当前启动进程中可见（桌面端从启动它的环境继承；Windows 新设置的环境变量可能需要重新登录/重启终端）；
3. 本地 Ollama 确认服务在 `http://127.0.0.1:11434` 且模型已 `ollama pull`；
4. 检查模型的工具调用支持；若模型不支持 OpenAI function calling，SPA 会收到空响应或纯文本回答。

### 工具调用被拒绝或一直等待审批？

- 检查 `tools.deny` 是否包含该工具；`tools.allow` 是否误放/漏放；
- 审批窗口超过约 180 秒会自动拒绝；页面断开或点击停止也会拒绝；
- CLI 非交互环境（无 TTY 且未传 `--yes`）默认拒绝审批，这是有意的 fail-closed 行为。

### 如何运行测试或参与开发？

```powershell
npm test              # 429 个测试（macOS 实测 427 通过、2 项平台专用用例跳过、0 失败）
npm run verify        # 完整测试 + 静态自检（文件、脚本引用、CLI/版本、语法、路由、文档链接、截图、泄漏扫描）
npm run demo          # 离线 mock 模型单次演示（默认调用 time_now）
npm run demo:serve    # 离线 mock 模型常驻演示服务（浏览器打开打印的 URL，Ctrl+C 退出）
npm run test:ui       # 真实 Electron 窗口端到端冒烟
```

开发约束：ESM、核心零运行时依赖、Node >= 22.13。模块接口见 [CONTRACTS.md](CONTRACTS.md)，设计与取舍见 [ARCHITECTURE.md](ARCHITECTURE.md)，安全审查记录见 [SECURITY_REVIEW.md](SECURITY_REVIEW.md)。CI 工作流位于 `.github/workflows/ci.yml`。

### 数据如何备份或迁移？

关闭 SPA 后复制整个 `~/.spa/`（或 `SPA_HOME`）目录即可；SQLite 使用 WAL，运行中直接复制可能得到不一致快照。也可以在停止服务后用 `node src/cli.js memory export --out memories.json` 导出 JSON（`MemoryStore.exportData()` 的内容含会话、消息、记忆、画像、链接）。换机时把目录放到新机器的相同路径即可；`config.json` 中的路径按需调整。

### 有哪些已知限制？

本地 API 无认证 token；数据库与审计明文；自动记忆抽取不经人工审核；Windows 孤儿后台进程不能保证回收；无主动推送/定时任务；没有静态加密与多用户隔离；macOS/Linux 桌面集成未实测；真实外部 LLM 仅通过本地 mock 验证协议，未使用真实密钥测试。完整清单与路线图见 [README.md](../README.md#已知限制) 与 [ROADMAP.md](ROADMAP.md)。
