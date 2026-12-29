# SPA 远程移动端（uni-app · Vue 3 · Vite）

SPA（Super Personal Agent）的跨端移动 App，与 PWA 功能等价，一套源码可编译到 **iOS、HarmonyOS Next、Android 与 H5**。

- 框架：uni-app（Vue 3 + Vite）
- 源码目录：`mobile/`
- 密码学：纯 JS `@noble/curves`、`@noble/hashes`、`@noble/ciphers`（不依赖 WebCrypto / Node 内置 crypto，iOS WKWebView 与鸿蒙 JS 运行时均可用）
- 源码语言：JavaScript（ESM）；文档与界面：中文

> **验证状态（如实声明）**：本仓库开发机为 Windows，没有 macOS/Xcode、HBuilderX/DevEco Studio 或 uni-app 鸿蒙离线 SDK。
> **iOS 原生、HarmonyOS Next 原生、Android 原生安装包的真实构建均未验证，无法在本机验证。**
> **H5 构建已在本机真实验证通过**（2026-12-29）：`npm --prefix mobile install --ignore-scripts` 后在 `mobile/` 内 `npm run build:h5`，uni-app 编译器 `5.41（vue3）` 输出 `DONE  Build complete.`，退出码 0，产物位于 `dist/build/h5/`（index.html、页面 chunk、CSS 与静态资源；该目录已被 `mobile/.gitignore` 忽略）。**未做浏览器内的 UI 端到端交互验证。**
> 协议层与客户端逻辑（握手、帧加密、RPC、重连）在 Node 下用 `tests/p1_mobile_app.test.js` 对 `src/remote/crypto.js` 做了逐字节互操作验证。

## 功能

与 PWA 等价（`docs/P1_REMOTE_SPEC.md` 第 5 节 F）：

| 页面 / tab | 能力 |
| --- | --- |
| 连接（首页） | 主机信息总览（state.get）、连接状态与重连、一轮原生握手、粘贴邀请码/深链配对，配对后进入首页 |
| 对话 | 会话列表、历史消息、新建会话、发送（可切换 provider）、取消 run、流式 `text_delta` / `reasoning_delta` / `tool_call` / `tool_result` / `approval_request`（批准/拒绝）/ `usage` / `done` / `error`、多并发 run 切换、删除会话 |
| 任务 | 列表、详情（含 runs）、新建（`tasks.create`）、恢复（`tasks.resume`） |
| 记忆 | 列表、搜索（本地过滤）、添加、删除、审批提案（`memories.approve` / `memories.reject`） |
| 档案 | 查看 `profile.get`、编辑保存 `profile.set`、删除 `profile.delete` |
| 更多 | 审计过滤（`audit.list`）、统计（`stats.get`）、工具列表（`tools.list`）、技能列表（`skills.list`）、后台 jobs 查看（`jobs.list`）、输出（`jobs.output`）与终止（`jobs.kill`） |

说明：网关（`src/remote/gateway.js`）目前没有 `jobs.output` / `jobs.kill` 两个 RPC，移动端在收到 `-32601`（Method not found）时会明确提示「主机不支持该方法」，而不是静默失败；`jobs.list` 返回的 stdout/stderr 摘要仍可查看。

## 目录结构

```
mobile/
├─ package.json          uni-app 独立依赖与脚本（在 mobile/ 内安装，不影响仓库根）
├─ manifest.json         App 名称 SPA、appid 占位、iOS/Android(app-plus)、app-harmony、H5 配置
├─ pages.json            7 个页面 + 6 项底部 tabBar（首页/对话/任务/记忆/档案/更多）
├─ App.vue              主题（深色/浅色）、全局样式、启动配对深链处理
├─ main.js               createSSRApp
├─ index.html            H5 入口
├─ vite.config.js        Vite + uni 插件配置
├─ scripts/
│  ├─ uni.mjs            包装 uni CLI（设置 UNI_INPUT_DIR=项目根，兼容根目录 index.html）
│  └─ gen-icons.mjs      生成 tabBar PNG 图标
├─ static/tab/*.png      tabBar 图标（本地资源，无外链）
└─ src/shared/
   ├─ protocol.js        P-256 ECDH / ECDSA、HKDF-SHA256、AES-256-GCM、transcript、proof、
   │                     握手消息、帧编解码 FrameChannel、邀请编解码、深链 payload 提取
   ├─ spa-client.js      WebSocket 传输封装、握手、RPC 请求/事件分发、指数退避重连、hostPub 固定值校验
   ├─ transport.js       平台适配（H5/App 的 WebSocket 与 tm 存储抽象）
   ├─ deeplink.js        深链/启动参数/剪贴板文本中的邀请解析
   ├─ storage.js         本地持久化：配对信息（含 psk）、设备身份密钥（可选）、主题、待处理邀请
   ├─ store.js           响应式全局状态与动作（登录、RPC 调用、流式事件归并、审批、任务、记忆…）
   └─ ui.js              格式化、主题同步、标签与 UI 小工具
```

## 协议（与 Node 端 `src/remote/crypto.js` 逐字节一致）

- 曲线与签名：P-256 ECDH；ECDSA P-256 + SHA-256，签名为 `r || s` 64 字节（低 S 签名）。
- 公钥格式：SPKI DER 的 base64url（无填充），前缀 `3059301306072a8648ce3d020106082a8648ce3d030107034200` + 未压缩点 `04 || X || Y`（共 91 字节）。
- 密钥派生：HKDF-SHA256（info = `spa-e2ee-v1`）派生双向 AES-256-GCM 密钥 `c2h` / `h2c` 与 `clientNonce`/`hostNonce` 参与 transcript。
- transcript：`spa-auth-v1|room|clientPub|clientEph|hostPub|hostEph|clientNonce|hostNonce`；`transcriptHash = SHA256(transcript)`；`proof = HMAC-SHA256(pskRawBytes, 'spa-pair-v1|' + b64url(transcriptHash))`。
- 握手消息：明文 JSON `hello` / `challenge` / `auth` / `ready`（以及 `error`），之后全部走加密帧。
- 加密帧：`{ t: 'enc', d: 'c2h'|'h2c', seq, ct }`，`ct = base64url(iv[12] || ciphertext || tag[16])`，AAD 为 `spa-frame-v1|c2h|seq` 或 `spa-frame-v1|h2c|seq`（注意 AAD 里是方向字符串 + 十进制 seq，不是全局 seq）。
- seq：每个方向独立，从 1 开始严格递增；重复、跳号、乱序、方向不符、密文/AAD 被篡改一律拒绝，且验证失败不推进接收序号。
- 重连：指数退避（基准/上限可配），重新握手；已授权设备（主机 devices 名单中的公钥）无需 psk。
- hostPub 固定：客户端在发送 `auth` 之前就校验主机公钥与已验证/固定的值一致，不一致立即拒绝（`BAD_HOST_PUB`），并校验主机签名与 nonce。
- URL：仅允许 `wss://`（或本机回环 `ws://127.0.0.1`/`localhost`）作为直连/中转地址；`http://` 邀请地址被拒绝。

## 本地开发与测试

协议与客户端逻辑测试（在仓库根运行，无需安装 mobile 依赖，使用根 `devDependencies` 中的 noble）：

```sh
node --test tests/p1_mobile_app.test.js
```

覆盖：b64url/SPKI 互操作、ECDH、transcript/proof/HKDF、ECDSA 双向互验与篡改拒绝、AES-GCM 帧双向互解与重放/篡改/AAD 拒绝、首次配对握手与错误 PSK/hostPub 拒绝、已授权设备免 PSK 握手、SpaClient 端到端（握手、RPC、流式事件、审批、断线重连、重放拒绝、hostPub 固定值不一致拒绝）、深链解析与本地存储、静态配置检查（页面、tabBar、manifest 三端配置、无外链 CDN、无硬编码密钥）。测试不访问真实网络。

## 构建

依赖安装在 `mobile/` 内，不在仓库根安装：

```sh
npm --prefix mobile install --ignore-scripts
```

### H5

```sh
npm --prefix mobile run build:h5
# 产物：mobile/dist/build/h5/
```

实测结果（Windows，2026-12-29）：安装成功（`npm --prefix mobile install --ignore-scripts`），构建成功，编译器版本 `5.41（vue3）`，输出 `DONE  Build complete.`，退出码 0。首次构建曾因 `@dcloudio/vite-plugin-uni` 的 CJS 默认导出在 ESM 配置里不是函数（`uni is not a function`）而失败，已在 `vite.config.js` 兼容 `uniModule.default`；另修复了 `ui.js` 缺少 `riskLabel` 导出。`manifest.json` 已通过 `uniStatistics.enable=false` 关闭 uni 统计，构建输出无外部 CDN 脚本。

开发预览：

```sh
npm --prefix mobile run dev:h5
```

### Android（未验证）

需要 Android Studio / Android SDK 与 HBuilderX（或 uni-app 离线 SDK）：

1. HBuilderX 打开 `mobile/` 目录 →「发行」→「原生 App-云打包」，选择 Android，配置包名/签名证书；或
2. 使用 uni-app CLI 离线打包：`npm --prefix mobile run build:app` 生成 `dist/build/app` 资源，放入 Android 离线 SDK 工程后由 Android Studio 打包 APK。

`manifest.json` 的 `app-plus.distribute.android.permissions` 已声明网络权限（`INTERNET` 等），本应用只访问用户自己填写的 wss 主机/中转。

### iOS（未验证）

原生 iOS 构建需要 **macOS + Xcode**（本机没有）：

1. 在 macOS 上安装 HBuilderX，打开 `mobile/` →「发行」→「原生 App-云打包」选择 iOS，上传 iOS 证书与 profile；或
2. `npm --prefix mobile run build:app` 后，将 `dist/build/app` 资源放入 uni-app iOS 离线 SDK 工程，用 Xcode 打开并编译签名。

`manifest.json` 中已配置 `app-plus.distribute.ios` 占位配置。

### HarmonyOS Next（未验证）

需要 **HBuilderX / DevEco Studio 与 uni-app 鸿蒙离线 SDK**（本机没有）：

1. 安装支持鸿蒙的 HBuilderX 及 uni-app 鸿蒙离线 SDK，按官方文档配置鸿蒙工具链；
2. `npm --prefix mobile run build:app-harmony`，或在 HBuilderX 中「发行」→「App-Harmony」；
3. 用 DevEco Studio 打开生成的鸿蒙工程，配置签名与设备后安装运行。

`manifest.json` 中已包含 `app-harmony` 配置占位与网络权限说明。

> 再次强调：以上 Android/iOS/HarmonyOS 原生步骤在本机均**未实际执行、未验证**，只给出了配置和步骤；H5 构建是否成功以仓库 CI/本地实测输出为准。

## 安全说明

- 配对码（邀请中的 psk）与 hostPub 只保存在本机存储（App 端为 uni 存储，H5 为 localStorage）；界面只显示截断指纹，不记录、不打印 psk。
- 设备身份私钥在本机生成并持久化，用于已授权设备免 psk 重连；`deviceKey` 不随日志输出。
- 所有协议消息经加密帧传输；握手阶段明文消息只含公钥、nonce、签名与 proof（proof 不泄露 psk）。
- 没有外部 CDN、没有远程脚本、没有硬编码真实密钥；`appid` 为 `__UNI__` 占位，发布前需替换为真实 DCloud appid。
- `manifest.json` 中 `app-harmony` 网络权限与 `app-plus` 权限说明仅供打包配置参考，原生端权限弹窗未经真机验证。

## 已知限制 / 未验证项

- **原生三端（iOS / HarmonyOS Next / Android）构建与真机运行未验证**（本机为 Windows，无 Xcode / HBuilderX / DevEco / 鸿蒙离线 SDK）。
- H5 仅验证了构建成功并产出静态文件，未做真实浏览器内 UI 交互与 H5 真实 WebSocket 端到端验证；原生三端仅给出了配置与步骤。
- 依赖版本取自 uni-app 官方 Vue3 模板（`3.0.0-alpha-*` 系列，如 `@dcloudio/uni-app@3.0.0-alpha-5040120261223001`、`vite@5.2.8`、`vue@3.4.21`）。
- `jobs.output` / `jobs.kill` 两个 RPC 网关暂未提供，移动端已接线，主机返回 method not found 时提示不支持。
- 对话页的响应式渲染、tabBar 图标、深色/浅色切换基于 uni-app 标准能力实现；各原生端 WebView 渲染差异未真机验证。
- 应用锁（如需要）未实现。
