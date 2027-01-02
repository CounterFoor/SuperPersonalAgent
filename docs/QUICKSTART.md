# SPA 快速上手（0 → 1）

目标：在 10 分钟内让 SPA 跑起来并完成第一次对话。默认走**本地 Ollama**路径（无需任何 API Key）；如果要使用云端模型，按「路径 B」配置。

> 前置要求：**Node.js >= 22.13**（推荐 24 LTS，因为依赖内置 `node:sqlite`）、Windows 10/11 或 macOS。检查：`node -v`。

## 第 1 步：获取项目并安装

Windows（PowerShell）：

```powershell
git clone https://github.com/CounterFoor/SuperPersonalAgent.git
cd SuperPersonalAgent
npm install
```

macOS（Terminal）：

```bash
git clone https://github.com/CounterFoor/SuperPersonalAgent.git
cd SuperPersonalAgent
npm install
```

开发依赖含 Electron 桌面外壳与远程 E2EE 的 `@noble/*` 包；本地核心运行时只使用 Node 内置模块。推荐 `npm ci --ignore-scripts`。如果 Electron 二进制下载慢或失败，见文末「Electron 下载慢 / 失败」。

## 第 2 步：初始化

```bash
npm run init
# 等价：node src/cli.js init
```

输出会列出配置文件、数据目录与工作目录。默认位置：

| 平台 | SPA 家目录（`SPA_HOME`） |
| --- | --- |
| Windows | `C:\Users\<你的用户名>\.spa` |
| macOS / Linux | `~/.spa` |

目录结构：`config.json`（配置）、`data/spa.db`（SQLite 记忆与审计）、`workspace/`（默认文件工作区）、`exports/`（默认导出位置）。`init` 不会覆盖已有 `config.json`。

## 第 3 步：选择模型路径

### 路径 A：本地 Ollama（隐私优先，无需密钥）

1. 安装 [Ollama](https://ollama.com/) 并确保 `ollama` 命令在 PATH 中（Windows 安装后可能需要重开终端）。
2. 拉取模型并启动服务：

```bash
ollama pull qwen3:8b
ollama serve
```

`ollama serve` 需保持运行；另开一个终端继续下面的步骤。默认配置 `provider: "ollama"` 指向 `http://127.0.0.1:11434/v1`，`type: "openai-compatible"`，无需修改 `config.json`。

> 机器资源紧张时可换成更小的模型，例如 `ollama pull qwen3:4b`，并把 `config.json` 中 `providers.ollama.model` 改为 `qwen3:4b`。需要工具调用能力时请选择支持 function calling 的模型。

### 路径 B：远程 API（OpenAI / DeepSeek / Anthropic / 其他兼容端点）

**方式 1：环境变量（推荐，密钥不写入配置文件）**

Windows PowerShell（仅当前终端会话有效）：

```powershell
$env:OPENAI_API_KEY = "你的密钥"
# 或 DeepSeek：
$env:DEEPSEEK_API_KEY = "你的密钥"
# 或 Anthropic：
$env:ANTHROPIC_API_KEY = "你的密钥"
```

macOS / Linux（zsh / bash）：

```bash
export OPENAI_API_KEY="你的密钥"
# 或 export DEEPSEEK_API_KEY="你的密钥"
# 或 export ANTHROPIC_API_KEY="你的密钥"
```

**方式 2：编辑 `~/.spa/config.json`**

配置片段（拼接进已生成的 `config.json`，不含真实密钥）：

OpenAI：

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

DeepSeek：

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

Anthropic：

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

Hugging Face / 其他 OpenAI 兼容端点：把 `type` 设为 `"openai-compatible"`，`baseUrl` 填服务端提供的兼容地址（形如 `https://<你的端点>/v1`），`model` 填端点实际模型 ID，`apiKey` 写 `"env:HF_TOKEN"`。更多示例见 [README.md](../README.md#配置模型提供方)。

> 修改 `config.json` 后重启 SPA 生效；也可用 `SPA_PROVIDER=openai` 临时覆盖当前提供方。

## 第 4 步：环境自检

```bash
npm run doctor
# 或：node src/cli.js doctor --json
```

会检查 Node 版本、配置文件、工作区可写、SQLite 记忆库、当前提供方的 `/models` 连通性、MCP 配置数量。`[WARN] 模型连接` 表示服务未启动或密钥无效；其余 `[ OK ]` 说明基础环境就绪。

## 第 5 步：开始使用

### 命令行对话

```bash
npm start -- chat
# 或：node src/cli.js chat
```

会话内输入 `/help` 查看全部命令（`/new`、`/sessions`、`/use`、`/model`、`/access`、`/memory`、`/remember`、`/forget`、`/profile`、`/tools`、`/exit`）；`/access default` 与 `/access full` 在当前会话的默认权限（Default Access）与完全权限（Full Access）之间切换，也可用 `spa sessions access <id> <default|full>`。单次提问：

```bash
npm run ask -- "帮我列一下工作区里的文件"
# 或：node src/cli.js ask "你好" --json
```

当模型请求执行写文件、Shell、网络或剪贴板读取（`privacy` 风险级别）等非只读工具时，终端会显示完整参数（最多 8000 字符；超出时会明确提示还有多少字符未展示，输入 `y` 表示同时批准未显示部分）：

```text
[审批] 工具 fs_write · 风险 write
  参数：{"path":"notes.md","content":"..."}
允许执行？[y/N]
```

输入 `y` / `yes` / `是` / `允许` / `ok` 批准，其他输入或回车拒绝。默认只有只读工具（`read`）自动放行；`write`、`exec`、`network` 与 `privacy` 按 `tools.approval` 与 `tools.allow` 策略处理（显式加入 `tools.allow` 或设 `approval: "allow"` 会跳过审批，风险自负）。

### Web 界面

```bash
npm run serve
# 或：node src/cli.js serve --port 8766 --open
```

打开输出的地址（默认 `http://127.0.0.1:8765`）。支持会话列表、流式对话、审批卡片、记忆与用户档案编辑、工具查看。同一服务在 `/m/` 提供移动端 PWA。

### 手机 App（P1 实验性）

- Web PWA：直接打开 `http://<本机地址>:8765/m/`。
- 远程 E2EE：`node src/cli.js remote invite` 生成 `spa://pair?...` 邀请；`node src/cli.js remote serve --mode relay --invite <邀请>` 通过中转，或 `--mode direct --cert <pem> --key <pem>` 走 HTTPS/WSS 直连；`node src/cli.js remote relay --port 9443` 启动只转发密文的中转。邀请含 PSK，只发给自己手机，不要发公开群。
- 跨端 App 源码 `mobile/`（uni-app + Vue 3，HarmonyOS Next / iOS / Android / H5）。本地 H5 构建：`npm --prefix mobile install` 后运行 `npm --prefix mobile run build:h5`，产物 `mobile/dist/build/h5`。原生构建需 HBuilderX/uni-app 工具链，本仓库未包含其真机构建结果。

### 桌面悬浮窗

```bash
npm run desktop
npm run build:app   # macOS：打包独立 dist/SPA.app（复制到 /Applications 后可双击启动，无需终端）
```

默认全局热键 `CommandOrControl+Shift+Space`（Windows/Linux `Ctrl+Shift+Space`，macOS `Cmd+Shift+Space`）呼出/隐藏；托盘菜单可显示/隐藏与退出。窗口失焦自动隐藏，点击图钉可置顶。若 Electron 二进制未安装，请先 `npm install`，或直接使用 Web 模式。桌面悬浮窗已在 Windows 11 上通过真实 Electron 端到端冒烟测试（`npm run test:ui`，见 [UI_SMOKE.md](UI_SMOKE.md)）；macOS arm64 已实测 `npm run build:app` 打包、`SPA_SMOKE` 与 `open /Applications/SPA.app` 独立启动，全局热键/托盘点击的实际按键交互未自动化验证；Linux 真机尚未实测。独立 App 的数据目录默认 `~/.spa`（可用 `SPA_HOME` 覆盖），详见 [desktop/README.md](../desktop/README.md)。

## 常见问题

更多问答见 [FAQ.md](FAQ.md)，安全设计与复核见 [SECURITY.md](SECURITY.md)、[SECURITY_REVIEW.md](SECURITY_REVIEW.md)。

### 端口 8765 被占用

换端口或让系统分配随机端口：

```bash
node src/cli.js serve --port 8766
node src/cli.js serve --port 0
```

也可以编辑 `config.json` 的 `server.port`。`desktop` 模式内部使用随机本机端口，不受 8765 占用影响。

### 提示「未配置 API Key」或 `[WARN] 模型连接`

- 本地 Ollama：确认 `ollama serve` 正在运行，`ollama list` 中已 pull 对应模型，`config.json` 的 `providers.ollama.baseUrl` 与本地端口一致。
- 远程服务：确认环境变量在当前终端已设置（PowerShell 中新开窗口会丢失当前会话 `$env:` 设置；可写入用户环境变量或写进 `config.json` 的 `apiKey`），并确认 `apiKey` 为 `env:变量名` 时变量名拼写正确。
- `spa doctor` 只调用 `/models` 探测连通性，连接失败会以 `[WARN]` 显示而不是中断启动。

### Windows 上提示 `node` / `ollama` / `npx` 不是内部或外部命令

1. 确认 Node >= 22.13 已安装并在 PATH 中；安装后**关闭并重新打开 PowerShell / VS Code 终端**。
2. Ollama 默认安装到 `%LOCALAPPDATA%\Programs\Ollama`，确认其目录在用户 PATH 中。
3. 当前终端临时追加 PATH（示例）：

```powershell
$env:Path += ";$env:LOCALAPPDATA\Programs\Ollama"
```

4. 用 `where.exe node`、`where.exe ollama` 检查解析到的可执行文件。

### Electron 下载慢 / 失败

使用国内镜像后重装：

```bash
# macOS / Git Bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install
```

```powershell
# Windows PowerShell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm install
```

若仍失败，可完全跳过 Electron：`npm install` 失败不影响核心代码的 `npm run serve` 与 `npm start -- chat`（Electron 仅为 devDependency）。`node src/cli.js desktop` 会提示找不到 Electron 可执行文件并给出 `npm install` 指引。

### 数据都保存在哪里？如何备份或彻底重置？

- 配置：`~/.spa/config.json`
- 数据库（会话、消息、记忆、档案、审计）：`~/.spa/data/spa.db`（WAL 模式，同目录可能有 `-wal` / `-shm` 文件）
- 默认工作区：`~/.spa/workspace/`
- 导出：使用 `node src/cli.js memory export` 导出记忆 JSON，或在 Web 界面中管理记忆与档案。

**重置测试实例**：用 `SPA_HOME` 指向一个独立临时目录，完全不碰真实数据。

```bash
# Windows PowerShell
$env:SPA_HOME = "D:\temp\spa-test"
npm run init
npm run doctor

# macOS / Git Bash
SPA_HOME=/tmp/spa-test npm run init
SPA_HOME=/tmp/spa-test npm run doctor
```

要彻底清空某个 SPA_HOME 的数据，先停止所有 SPA 进程（CLI / serve / desktop），再删除该目录下的 `data/spa.db*`；保留 `config.json` 即可保留配置。删除整个目录会从零开始。

### macOS 全局快捷键无响应

首次注册全局快捷键可能需要「辅助功能 / 输入监控」权限；注册失败时 SPA 仍会启动并打印警告，可通过托盘图标显示/隐藏或改用 Web 界面。详见 [desktop/README.md](../desktop/README.md)。

### 测试命令怎么跑？

```bash
npm test                      # 全部自动化测试（无需网络或 API Key；当前 435 项：macOS 实测 432 通过、2 项平台专用用例跳过、0 失败）
npm run verify                # 同上，带汇总输出
npm run test:ui               # 真实 Electron 端到端冒烟（需图形显示；Linux 无显示环境会明确跳过，退出码 2）
npm run demo                  # 离线 mock 模型单次演示（time_now 工具调用）
npm run demo:serve            # 离线 mock 模型常驻演示服务（Ctrl+C 退出）
```

测试均为 hermetic 设计：使用临时目录与本地 mock 服务，不调用真实远程模型。参见 [README.md](../README.md#测试与验证)。

## 下一步

- 配置 MCP 服务器与更多模型提供方：[README.md](../README.md#mcp-接入示例)
- 了解权限、审批、密钥与本地存储边界：[docs/SECURITY.md](SECURITY.md)
- 查看已实现能力与后续规划：[docs/ROADMAP.md](ROADMAP.md)
