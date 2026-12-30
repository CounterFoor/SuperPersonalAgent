#!/usr/bin/env node
/**
 * SPA command line interface.
 *   spa init | doctor | chat | ask | serve | desktop | memory | profile | sessions | tools | ingest
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  VERSION,
  ensureHome,
  getProviderConfig,
  listProviders,
  loadConfig,
  resolveHome,
  resolveSecret,
  isLocalUrl,
  deepMerge,
} from './config.js';
import { MemoryStore } from './memory/index.js';
import { createEmbedder } from './memory/embeddings.js';
import { createProvider } from './providers/index.js';
import { ToolRegistry, createBuiltinTools } from './tools/index.js';
import { McpManager } from './mcp/client.js';
import { Agent } from './core/agent.js';
import { listAgents, createAgentRegistry } from './agents/index.js';
import { registerDelegatedRunTool } from './agents/tool.js';
import { registerBrowserTools } from './browser/tools.js';
import { registerComputerTools } from './computer/index.js';
import { startServer } from './server/index.js';
import { SkillStore } from './skills/index.js';
import {
  createInvite,
  encodeInvite,
  encodeInviteFragment,
  decodeInvite,
  loadOrCreateHostIdentity,
} from './remote/crypto.js';
import { resolveHostKeyPath } from './remote/devices.js';
import { startDirectRemote } from './remote/direct.js';
import { startRelayClient } from './remote/relay-client.js';
import { startRelay } from './relay/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------
const COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code, text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : String(text));
const bold = (s) => paint('1', s);
const dim = (s) => paint('2', s);
const cyan = (s) => paint('36', s);
const green = (s) => paint('32', s);
const yellow = (s) => paint('33', s);
const red = (s) => paint('31', s);
const out = (s = '') => process.stdout.write(`${s}\n`);
const errOut = (s = '') => process.stderr.write(`${s}\n`);

function truncate(text, max = 160) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function oneLineTitle(message) {
  const clean = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '新会话';
  return clean.length > 28 ? `${clean.slice(0, 28)}…` : clean;
}

function flagBool(v) {
  return v === true || v === 'true' || v === '1' || v === 'yes';
}

// Switches that never take a value. Without this whitelist `spa ask --json "你好"`
// would consume "你好" as the value of --json and leave no question behind.
const BOOLEAN_FLAGS = new Set(['help', 'json', 'no-extract', 'open', 'smoke', 'version', 'y', 'yes', 'overwrite', 'ok', 'fail']);

function parseArgs(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--') && a.length > 2) {
      let key = a.slice(2);
      let val = true;
      const eq = key.indexOf('=');
      if (eq !== -1) {
        val = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (!BOOLEAN_FLAGS.has(key) && i + 1 < args.length && !args[i + 1].startsWith('--')) {
        val = args[++i];
      }
      if (key in flags) {
        flags[key] = Array.isArray(flags[key]) ? [...flags[key], val] : [flags[key], val];
      } else {
        flags[key] = val;
      }
    } else if (a === '-h') flags.help = true;
    else if (a === '-y') flags.yes = true;
    else if (a === '-v') flags.version = true;
    else if (a === '-p' && i + 1 < args.length) flags.provider = args[++i];
    else positional.push(a);
  }
  return { positional, flags };
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

/** Simple promise queue over readline, so main prompts and approval prompts never collide. */
class LineReader {
  constructor(rl, output = process.stdout) {
    this.rl = rl;
    this.output = output;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    rl.on('line', (line) => {
      if (this.waiters.length) this.waiters.shift()(line);
      else this.queue.push(line);
    });
    rl.on('close', () => {
      this.closed = true;
      while (this.waiters.length) this.waiters.shift()(null);
    });
  }

  next(prompt) {
    if (prompt) this.output.write(prompt);
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close() {
    try { this.rl.close(); } catch { /* ignore */ }
  }
}

const APPROVAL_ARGS_MAX_CHARS = 8000;

function truncateApprovalArgs(text, cap) {
  const hidden = text.length - cap;
  return `${text.slice(0, cap)}\n…[参数已截断：总长度 ${text.length} 字符，仅显示前 ${cap} 字符，未显示 ${hidden} 字符；输入 y/yes 表示同时批准未显示的内容，请务必核对完整参数]`;
}

/**
 * Format tool arguments for an approval prompt.
 * Shows the complete pretty JSON (or compact JSON if pretty exceeds the cap) up to
 * a generous cap; truncation is always explicit and never implies approval.
 */
export function formatApprovalArgs(args, { maxChars = APPROVAL_ARGS_MAX_CHARS } = {}) {
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : APPROVAL_ARGS_MAX_CHARS;
  let pretty;
  let compact;
  try {
    pretty = JSON.stringify(args ?? {}, null, 2);
    compact = JSON.stringify(args ?? {});
  } catch {
    return truncateApprovalArgs(String(args ?? ''), cap);
  }
  if (pretty === undefined) pretty = String(args ?? '');
  if (compact === undefined) compact = pretty;
  if (pretty.length <= cap) return pretty;
  if (compact.length <= cap) return compact;
  return truncateApprovalArgs(compact, cap);
}

export function approvalSummary({ tool, args, risk }) {
  return `[审批] 工具 ${tool} · 风险 ${risk}\n  参数：${formatApprovalArgs(args)}\n允许执行？[y/N] `;
}

function isApproved(answer) {
  return /^(y|yes|是|允许|ok)$/i.test(String(answer ?? '').trim());
}

// ---------------------------------------------------------------------------
// Runtime assembly (shared by ask / chat / memory / doctor ...)
// ---------------------------------------------------------------------------
async function openRuntime({ home, connectMcp = false, configOverride = null } = {}) {
  const root = path.resolve(home || resolveHome());
  ensureHome(root);
  let config = loadConfig({ home: root, env: process.env });
  if (configOverride) config = deepMerge(config, configOverride);
  const embedder = createEmbedder(config.embedding || {}, { env: process.env });
  const memory = new MemoryStore({ dbPath: config.dbPath, embedder, config });
  await memory.init();
  try {
    const registry = new ToolRegistry({ config, workspace: config.agent.workspace, memory });
    registry.registerMany(createBuiltinTools({ workspace: config.agent.workspace, memory, config }));
    const skills = new SkillStore({ dir: config.skills?.dir || path.join(root, 'skills') });
    try { await skills.init(); } catch { /* skills are optional */ }
    let browserManager = null;
    try {
      const browserState = registerBrowserTools({ registry, config, env: process.env });
      browserManager = browserState.manager || null;
    } catch { /* browser control is optional; CLI still boots */ }
    let computerDriver = null;
    try {
      const computerState = registerComputerTools({ registry, config, env: process.env });
      computerDriver = computerState.driver || null;
    } catch { /* desktop control is optional; CLI still boots */ }
    let mcpManager = null;
    if (connectMcp && config.mcp?.servers && Object.keys(config.mcp.servers).length > 0) {
      mcpManager = new McpManager({
        servers: config.mcp.servers,
        timeoutMs: Number(config.mcp.timeoutMs) > 0 ? Number(config.mcp.timeoutMs) : (Number(config.tools?.timeoutMs) || 30000),
        logger: null,
      });
      await mcpManager.connectAll();
      mcpManager.attach(registry);
    }
    const cache = new Map();
    const getProvider = (name) => {
      const key = name || config.provider;
      if (!cache.has(key)) {
        const pcfg = getProviderConfig(config, key, process.env);
        cache.set(key, createProvider(key, pcfg, {
          env: process.env,
          timeoutMs: Number(config.context?.requestTimeoutMs) || 180000,
        }));
      }
      return cache.get(key);
    };
    // Multi-agent delegation: expose delegated_run (built-in spa worker / external CLI adapters).
    try {
      const delegator = await import('./core/delegator.js');
      if (typeof delegator.delegateTask === 'function') {
        registerDelegatedRunTool({
          registry,
          config,
          memory,
          skills,
          workspace: config.agent.workspace,
          delegateTaskFn: delegator.delegateTask,
          agentRegistry: createAgentRegistry({ config, env: process.env }),
          resolveProvider: (name) => getProvider(name),
          source: 'cli',
        });
      }
    } catch { /* delegation is optional; CLI still boots */ }
    const close = async () => {
      try { await mcpManager?.closeAll(); } catch { /* ignore */ }
      try { await browserManager?.close?.(); } catch { /* ignore */ }
      try { await computerDriver?.close?.(); } catch { /* ignore */ }
      try { memory.close(); } catch { /* ignore */ }
    };
    return { config, memory, registry, skills, mcpManager, getProvider, close, home: root };
  } catch (err) {
    try { memory.close(); } catch { /* ignore */ }
    throw err;
  }
}

function formatMemoryLine(m, { showScore = false } = {}) {
  const score = showScore && typeof m.score === 'number' ? ` score=${m.score.toFixed(2)}` : '';
  const imp = typeof m.importance === 'number' ? m.importance.toFixed(2) : '?';
  return `${cyan(m.id)} ${dim(`[${m.kind}]`)} imp=${imp}${score}  ${truncate(m.content, 140)}`;
}

function printMemoryList(memories, { showScore = false } = {}) {
  if (!memories || memories.length === 0) {
    out(dim('（没有记忆）'));
    return;
  }
  for (const m of memories) out(`- ${formatMemoryLine(m, { showScore })}`);
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function printHelp() {
  out('');
  out(bold(`SPA · Super Personal Agent  v${VERSION}`));
  out(dim('本地优先、有长期记忆、能真正动手做事的超级个人智能体'));
  out('');
  out(bold('用法：') + ' spa <命令> [选项]');
  out('');
  out(bold('核心命令'));
  out('  spa init                     初始化配置与数据目录（~/.spa）');
  out('  spa doctor                   环境自检：Node / SQLite / 配置 / 模型连接');
  out('  spa chat [--session <id>]    交互式对话；/help 查看会话内命令');
  out('  spa ask "<问题>" [--json]    单次提问（支持管道输入、--session、--provider、--yes）');
  out('  spa serve [--port N] [--open] 启动本地 API + Web 界面（默认 http://127.0.0.1:8765）');
  out('  spa desktop                  打开系统级悬浮会话框（Electron，全局快捷键）');
  out('  spa remote invite [--relay wss://...] [--direct wss://...]  生成手机配对邀请（spa://pair?d=...）');
  out('  spa remote serve [--mode relay|direct|both] [--invite <邀请>]  启动本地 API 与远程安全网关（E2EE）');
  out('  spa remote relay [--host 127.0.0.1] [--port 9443] [--cert a.pem --key b.pem]  启动仅转发的公网中转');
  out('');
  out(bold('记忆管理'));
  out('  spa memory list [--kind fact] [--limit 20]');
  out('  spa memory search "<查询>" [--limit 10]');
  out('  spa memory add "<内容>" [--kind fact] [--importance 0.7]');
  out('  spa memory forget <id>');
  out('  spa memory stats');
  out('  spa memory export [--out <文件>]');
  out('  spa memory pending [--limit 20]        查看待确认的记忆提案');
  out('  spa memory approve <id> | reject <id> [--reason <原因>]');
  out('  spa profile list | set <key> "<value>" [--importance 0.8] | delete <key>');
  out('');
  out(bold('工具与会话'));
  out('  spa tools                    列出内置工具与 MCP 工具');
  out('  spa agents                   列出多 Agent 适配器（spa 内置 / dsh 外部 CLI）');
  out('  spa task list | show <id> | resume <id>   查看/恢复可中断续跑的任务');
  out('  spa skills list | show <name> | create <name> --description <描述> [--body <正文>]');
  out('  spa skills update <name> | remove <name> | import <路径...> | record <name> --ok|--fail');
  out('  spa ingest <路径...>         把文本文件/目录索引进长期记忆（document 分块）');
  out('  spa sessions list | show <id> | rename <id> "<标题>" | access <id> <default|full> | delete <id> | export <id> [--out <文件>]');
  out('');
  out(bold('模型配置'));
  out('  配置文件：' + dim('~/.spa/config.json') + '（可用 SPA_HOME 指定其它数据目录）');
  out('  · 本地 Ollama：ollama pull qwen3:8b && ollama serve（默认 provider）');
  out('  · OpenAI 兼容：设置 OPENAI_API_KEY，或配置 providers 里的 baseUrl/model/apiKey');
  out('  · Anthropic：设置 ANTHROPIC_API_KEY，spa ask --provider anthropic "..."');
  out('  环境变量：SPA_HOME / SPA_PROVIDER / SPA_WORKSPACE');
  out('');
}

// ---------------------------------------------------------------------------
// init / doctor
// ---------------------------------------------------------------------------
async function cmdInit() {
  const home = resolveHome();
  const file = ensureHome(home);
  const config = loadConfig({ home, env: process.env });
  out(bold('SPA 已初始化'));
  out(`  配置文件：${file}`);
  out(`  数据目录：${config.dataDir}`);
  out(`  工作目录：${config.agent.workspace}`);
  out('');
  out(bold('下一步：'));
  out('  1. 本地模型（隐私优先）：安装 Ollama → ' + cyan('ollama pull qwen3:8b') + ' → ' + cyan('ollama serve'));
  out('  2. 远程模型：设置 OPENAI_API_KEY 或 ANTHROPIC_API_KEY（或编辑配置文件里的 apiKey）');
  out('  3. 体检：' + cyan('spa doctor'));
  out('  4. 开始：' + cyan('spa chat') + ' 或 ' + cyan('spa ask "你好"') + ' 或 ' + cyan('spa desktop'));
}

async function probeProvider(config, providerName) {
  let pcfg;
  try {
    pcfg = getProviderConfig(config, providerName, process.env);
  } catch (e) {
    return { ok: false, message: e.message };
  }
  const type = pcfg.type || 'openai-compatible';
  const base = String(pcfg.baseUrl || '').replace(/\/+$/, '');
  const isLocal = isLocalUrl(base);
  if (type === 'anthropic' && !pcfg.apiKey) {
    return { ok: false, message: '未配置 API Key（设置 ANTHROPIC_API_KEY 或 config.providers.anthropic.apiKey）' };
  }
  if (type !== 'anthropic' && !pcfg.apiKey && !isLocal) {
    return { ok: false, message: '未配置 API Key（设置环境变量或 config.providers 中对应 apiKey）' };
  }
  let url;
  const headers = {};
  if (type === 'anthropic') {
    url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
    headers['x-api-key'] = pcfg.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    url = `${base}/models`;
    if (pcfg.apiKey) headers.Authorization = `Bearer ${pcfg.apiKey}`;
  }
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(4000) });
    if (!res.ok) {
      let hint = '';
      if (res.status === 401 || res.status === 403) hint = '（API Key 无效或无权限）';
      else if (isLocal) hint = `（本地服务返回错误，请确认模型已启动并 pull 了 ${pcfg.model}）`;
      return { ok: false, message: `HTTP ${res.status}${hint} @ ${url}` };
    }
    const data = await res.json().catch(() => null);
    const count = Array.isArray(data?.data) ? data.data.length : (Array.isArray(data?.models) ? data.models.length : null);
    return {
      ok: true,
      message: `可连接 ${url}${count !== null ? `（服务报告 ${count} 个模型）` : ''}`,
      models: count,
    };
  } catch (e) {
    const reason = e?.name === 'TimeoutError' ? '连接超时' : (e?.cause?.code || e?.message || String(e));
    const hint = isLocal ? `。本地服务未启动？运行 "ollama serve" 并确认 baseUrl=${base}` : '';
    return { ok: false, message: `无法连接（${reason}）${hint}` };
  }
}

async function cmdDoctor(flags) {
  const results = [];
  const record = (name, status, detail) => {
    results.push({ name, status, detail });
    const tag = status === 'ok' ? green('[ OK ]') : status === 'warn' ? yellow('[WARN]') : red('[FAIL]');
    out(`${tag} ${name}${detail ? dim(' — ' + detail) : ''}`);
  };

  out(bold(`SPA 环境自检 · v${VERSION}`));
  out('');

  const [major, minor] = process.versions.node.split('.').map((n) => parseInt(n, 10));
  if (major > 22 || (major === 22 && minor >= 13)) {
    record('Node.js', 'ok', `v${process.versions.node}（${process.execPath}）`);
  } else {
    record('Node.js', 'fail', `v${process.versions.node} 过低，需要 >= 22.13（推荐 24 LTS）`);
  }

  const home = resolveHome();
  let config;
  try {
    ensureHome(home);
    config = loadConfig({ home, env: process.env });
    record('配置', 'ok', `${path.join(home, 'config.json')}`);
  } catch (e) {
    record('配置', 'fail', e.message);
    out('');
    out(bold('自检中止：请先修复配置。'));
    process.exitCode = 1;
    return;
  }

  try {
    fs.accessSync(config.agent.workspace, fs.constants.W_OK);
    record('工作目录', 'ok', config.agent.workspace);
  } catch (e) {
    record('工作目录', 'warn', `不可写或不存在：${config.agent.workspace}（${e.message}）`);
  }

  let runtime = null;
  try {
    runtime = await openRuntime({ home, connectMcp: false });
    const stats = runtime.memory.memoryStats();
    await runtime.memory.searchMemories('自检');
    record('SQLite / 记忆库', 'ok', `${stats.total} 条记忆 · ${stats.profileEntries} 条档案 · ${config.dbPath}`);
  } catch (e) {
    record('SQLite / 记忆库', 'fail', e.message);
  }

  const providers = listProviders(config, process.env);
  const active = config.provider;
  out('');
  out(bold('模型提供方：'));
  for (const p of providers) {
    const mark = p.active ? cyan('●') : dim('○');
    const ready = p.ready ? green('就绪') : yellow('未就绪');
    out(`  ${mark} ${p.name}  ${p.model || '?'}  ${p.baseUrl || ''}  [${ready}]${p.active ? dim(' ← 当前') : ''}`);
  }
  out('');

  if (!providers.some((p) => p.name === active)) {
    record(`模型提供方 ${active}`, 'fail', '未在 providers 中定义，请检查 config.provider');
  } else {
    const probe = await probeProvider(config, active);
    record(`模型连接（${active}）`, probe.ok ? 'ok' : 'warn', probe.message);
  }

  const mcpCount = Object.keys(config.mcp?.servers || {}).length;
  record('MCP 服务器', 'ok', mcpCount > 0 ? `已配置 ${mcpCount} 个（启动对话/服务时连接）` : '未配置（可在 config.json → mcp.servers 中添加）');

  if (runtime) await runtime.close();

  out('');
  floorSummary(results);

  if (flagBool(flags.json)) {
    out(JSON.stringify({ node: process.versions.node, home, workspace: config.agent.workspace, checks: results }, null, 2));
  }
}

function floorSummary(results) {
  const failed = results.filter((r) => r.status === 'fail').length;
  const warned = results.filter((r) => r.status === 'warn').length;
  if (failed > 0) {
    out(red(`自检完成：${failed} 项失败，${warned} 项需要关注。`));
    process.exitCode = 1;
  } else if (warned > 0) {
    out(yellow(`自检完成：基础环境可用，${warned} 项需要关注（见上）。`));
  } else {
    out(green('自检完成：一切就绪。'));
  }
}

// ---------------------------------------------------------------------------
// ask / chat
// ---------------------------------------------------------------------------
function makeToolEventPrinter({ jsonMode = false, onText = null } = {}) {
  let lastNewline = true;
  const ensureNewline = () => {
    if (!lastNewline) {
      process.stdout.write('\n');
      lastNewline = true;
    }
  };
  const onEvent = (ev) => {
    if (jsonMode) return;
    switch (ev.type) {
      case 'text_delta':
        if (onText) onText(ev.delta);
        else {
          process.stdout.write(ev.delta);
          lastNewline = ev.delta.endsWith('\n');
        }
        break;
      case 'reasoning_delta':
        break;
      case 'tool_call':
        ensureNewline();
        errOut(dim(`  ⚙ 调用工具 ${ev.name} ${truncate(ev.arguments, 180)}`));
        break;
      case 'tool_result':
        ensureNewline();
        if (ev.ok) errOut(dim(`  ✓ ${ev.name} 完成${ev.durationMs ? `（${ev.durationMs}ms）` : ''}`));
        else errOut(red(`  ✗ ${ev.name} 失败：${truncate(ev.error, 240)}`));
        break;
      case 'memory_saved':
        ensureNewline();
        for (const m of ev.memories || []) errOut(cyan(`  ✦ 已记住：${truncate(m.content, 140)}`));
        for (const p of ev.profile || []) errOut(cyan(`  ✦ 档案更新：${p.key} = ${truncate(p.value, 100)}`));
        break;
      case 'compaction':
        ensureNewline();
        errOut(dim('  … 较早的对话已压缩为摘要'));
        break;
      default:
        break;
    }
  };
  return { onEvent, ensureNewline, isLastNewline: () => lastNewline };
}

async function runOneShot(text, flags) {
  const jsonMode = flagBool(flags.json);
  const autoApprove = flagBool(flags.yes) || flagBool(flags.y);
  const interactive = !autoApprove && Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY);
  const runtime = await openRuntime({ home: flags.home });
  let reader = null;
  let rl = null;
  if (interactive) {
    rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    reader = new LineReader(rl, process.stderr);
  }
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once('SIGINT', onSigint);
  let exitCode = 0;
  try {
    const providerName = typeof flags.provider === 'string' && flags.provider ? flags.provider : runtime.config.provider;
    const provider = runtime.getProvider(providerName);
    let session;
    if (flags.session) {
      session = runtime.memory.getSession(String(flags.session));
      if (!session) throw new Error(`会话不存在：${flags.session}`);
    } else {
      session = runtime.memory.createSession({ title: oneLineTitle(text), model: provider.model || '' });
    }
    const agent = new Agent({
      memory: runtime.memory,
      provider,
      registry: runtime.registry,
      skills: runtime.skills,
      config: runtime.config,
      workspace: runtime.config.agent.workspace,
      onApproval: async ({ tool, args, risk }) => {
        if (autoApprove) return true;
        if (!interactive || !reader) return false;
        const ans = await reader.next(approvalSummary({ tool, args, risk }));
        return isApproved(ans);
      },
      logger: { debug() {} },
    });
    const printer = makeToolEventPrinter({ jsonMode });
    const result = await agent.run({
      sessionId: session.id,
      input: text,
      signal: controller.signal,
      onEvent: printer.onEvent,
      noExtract: flagBool(flags['no-extract']),
    });
    if (jsonMode) {
      out(JSON.stringify({
        sessionId: result.sessionId,
        answer: result.answer,
        usage: result.usage,
        steps: result.steps,
        provider: result.provider,
      }, null, 2));
    } else {
      printer.ensureNewline();
      if (!result.answer || !result.answer.trim()) out(dim('（模型没有返回文本）'));
    }
  } catch (e) {
    if (controller.signal.aborted || e?.name === 'AbortError' || e?.code === 'ABORTED') {
      errOut(yellow('已取消。'));
      exitCode = 130;
    } else {
      errOut(red(`错误：${e?.message || e}`));
      exitCode = 1;
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    if (rl) {
      try { rl.close(); } catch { /* ignore */ }
    }
    await runtime.close();
  }
  return exitCode;
}

async function cmdAsk(positional, flags) {
  let text = positional.join(' ').trim();
  if (!text && !process.stdin.isTTY) {
    text = (await readStdin()).trim();
  }
  if (!text) {
    errOut('错误：请提供问题内容。用法：spa ask "你的问题"（或通过管道输入）');
    process.exitCode = 1;
    return;
  }
  process.exitCode = await runOneShot(text, flags);
}

function chatHelp() {
  out('');
  out(bold('会话内命令'));
  out('  /help                 显示本帮助');
  out('  /new                  开始一个新会话');
  out('  /sessions             列出最近会话');
  out('  /use <会话id>         切换到已有会话');
  out('  /access [default|full] 查看或切换本次对话权限（默认权限 / 完全权限）');
  out('  /model [提供方名]     查看或切换模型提供方（对应 config.providers）');
  out('  /memory <查询>        搜索长期记忆');
  out('  /remember <内容>      手动保存一条长期记忆');
  out('  /forget <记忆id>      删除一条长期记忆');
  out('  /profile              查看用户档案');
  out('  /tools                列出可用工具');
  out('  /exit 或 /quit        退出（Ctrl+C 中止当前运行/退出）');
  out('');
  out(dim('提示：默认权限下工具执行前会显示审批信息；完全权限下本会话内的工具调用自动执行（拒绝规则与工作区边界仍然生效）。'));
}

/** Human-readable label for a conversation access mode. */
function accessLabel(access) {
  return access === 'full' ? '完全权限（Full Access）' : '默认权限（Default Access）';
}

/** Validate a CLI access argument; returns 'default' | 'full' or throws. */
function parseAccessArg(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'default' || v === 'default-access' || v === '默认') return 'default';
  if (v === 'full' || v === 'full-access' || v === '完全') return 'full';
  throw new Error('权限必须是 default（默认权限）或 full（完全权限）');
}

async function cmdChat(positional, flags) {
  if (!process.stdin.isTTY) {
    const text = (await readStdin()).trim();
    if (!text) {
      errOut('错误：非交互模式下没有收到输入。');
      process.exitCode = 1;
      return;
    }
    process.exitCode = await runOneShot(text, flags);
    return;
  }

  const runtime = await openRuntime({ home: flags.home, connectMcp: true });
  const { config, memory, registry, skills } = runtime;
  const autoApprove = flagBool(flags.yes) || flagBool(flags.y);
  let providerName = typeof flags.provider === 'string' && flags.provider ? flags.provider : config.provider;
  let provider = runtime.getProvider(providerName);

  let session = null;
  if (flags.session) {
    session = memory.getSession(String(flags.session));
    if (!session) {
      errOut(red(`会话不存在：${flags.session}`));
      await runtime.close();
      process.exitCode = 1;
      return;
    }
  } else {
    session = memory.createSession({ title: '新会话', model: provider.model || '' });
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 200 });
  const reader = new LineReader(rl, process.stdout);
  let activeController = null;
  rl.on('SIGINT', () => {
    if (activeController) {
      out('');
      out(yellow('正在取消当前运行…'));
      activeController.abort();
    } else {
      rl.close();
    }
  });

  out('');
  out(bold(`SPA · 超级个人智能体 v${VERSION}`));
  out(dim(`模型：${providerName} / ${provider.model} · 会话：${session.id} · 权限：${accessLabel(session.access)}`));
  out(dim('输入 /help 查看会话内命令，/exit 退出。'));
  if (runtime.mcpManager && Object.keys(runtime.mcpManager.errors || {}).length > 0) {
    for (const [srv, msg] of Object.entries(runtime.mcpManager.errors)) {
      errOut(yellow(`[MCP] ${srv} 连接失败：${truncate(msg, 200)}`));
    }
  }
  out('');

  const approve = async ({ tool, args, risk }) => {
    if (autoApprove) return true;
    const ans = await reader.next(yellow(`\n${approvalSummary({ tool, args, risk })}`));
    return isApproved(ans);
  };

  let firstTurn = session.title === '新会话';

  while (true) {
    const line = await reader.next(bold('你 › '));
    if (line === null) break;
    const input = line.trim();
    if (!input) continue;

    if (input === '/exit' || input === '/quit' || input === '/q') break;
    if (input === '/help' || input === '/?') {
      chatHelp();
      continue;
    }
    if (input === '/new') {
      session = memory.createSession({ title: '新会话', model: provider.model || '' });
      firstTurn = true;
      out(green(`已开始新会话：${session.id}`));
      continue;
    }
    if (input === '/sessions') {
      const list = memory.listSessions({ limit: 15 });
      out(dim('最近会话：'));
      for (const s of list) out(`  ${s.id === session.id ? cyan('●') : ' '} ${s.id}  ${truncate(s.title, 36)}  ${dim(`${s.messageCount ?? '?'} 条${s.access === 'full' ? ' · 完全权限' : ''}`)}`);
      continue;
    }
    if (input.startsWith('/use')) {
      const id = input.slice(4).trim();
      const found = memory.getSession(id);
      if (!found) {
        out(red(`找不到会话：${id}`));
      } else {
        session = found;
        firstTurn = false;
        out(green(`已切换到会话 ${session.id}（${truncate(session.title, 40)}）`));
      }
      continue;
    }
    if (input === '/access' || input.startsWith('/access ')) {
      const target = input.slice(7).trim();
      if (!target) {
        out(`当前对话权限：${accessLabel(session.access)}`);
        out(dim('  default = 默认权限：只读工具自动放行，其他工具调用前需要你批准'));
        out(dim('  full    = 完全权限：本会话内的工具调用自动执行（拒绝规则与工作区边界仍然生效）'));
      } else {
        try {
          const mode = parseAccessArg(target);
          session = memory.updateSession(session.id, { access: mode }) || session;
          out(green(`已切换对话权限：${accessLabel(session.access)}`));
          if (mode === 'full') out(yellow('提示：本会话内的工具调用将不再逐个请求批准。输入 /access default 可随时恢复。'));
        } catch (e) {
          out(red(`切换失败：${e.message}`));
        }
      }
      continue;
    }
    if (input === '/model' || input.startsWith('/model ')) {
      const target = input.slice(6).trim();
      if (!target) {
        for (const p of listProviders(config, process.env)) {
          out(`  ${p.name === providerName ? cyan('●') : ' '} ${p.name}  ${p.model}  ${p.baseUrl}  ${p.ready ? green('就绪') : yellow('未就绪')}`);
        }
      } else {
        try {
          const next = runtime.getProvider(target);
          providerName = target;
          provider = next;
          out(green(`已切换模型提供方：${providerName} / ${provider.model}`));
        } catch (e) {
          out(red(`切换失败：${e.message}`));
        }
      }
      continue;
    }
    if (input === '/memory' || input.startsWith('/memory ')) {
      const query = input.slice(7).trim();
      const found = query ? await memory.searchMemories(query, { k: 8 }) : memory.listMemories({ limit: 8 });
      printMemoryList(found, { showScore: Boolean(query) });
      continue;
    }
    if (input.startsWith('/remember ')) {
      const content = input.slice(10).trim();
      const r = await memory.addMemory({ content, source: 'cli' });
      out(green(`记忆${r.action === 'merged' ? '已合并' : '已保存'}：${r.id}`));
      continue;
    }
    if (input.startsWith('/forget ')) {
      const id = input.slice(8).trim();
      out(memory.deleteMemory(id) ? green(`已删除记忆 ${id}`) : yellow(`未找到记忆 ${id}`));
      continue;
    }
    if (input === '/profile') {
      const entries = memory.listProfile();
      if (!entries.length) out(dim('（档案为空）'));
      for (const p of entries) out(`  ${bold(p.key)}: ${p.value}`);
      continue;
    }
    if (input === '/tools') {
      for (const t of registry.list()) out(`  ${t.risk.padEnd(7)} ${t.name}${t.source === 'mcp' ? dim(' [mcp]') : ''}`);
      continue;
    }
    if (input.startsWith('/')) {
      out(yellow('未知命令。输入 /help 查看可用命令。'));
      continue;
    }

    if (firstTurn) {
      try {
        const updated = memory.updateSession(session.id, { title: oneLineTitle(input), model: provider.model || undefined });
        if (updated) session = updated;
        firstTurn = false;
      } catch { /* title update is cosmetic */ }
    }

    const controller = new AbortController();
    activeController = controller;
    const printer = makeToolEventPrinter({ jsonMode: false });
    const agent = new Agent({
      memory,
      provider,
      registry,
      skills,
      config,
      workspace: config.agent.workspace,
      onApproval: approve,
      logger: { debug() {} },
    });
    try {
      const result = await agent.run({
        sessionId: session.id,
        input,
        signal: controller.signal,
        onEvent: printer.onEvent,
        onApproval: approve,
      });
      printer.ensureNewline();
      if (!result.answer || !result.answer.trim()) out(dim('（模型没有返回文本）'));
    } catch (e) {
      printer.ensureNewline();
      if (controller.signal.aborted || e?.name === 'AbortError' || e?.code === 'ABORTED') {
        out(yellow('[已取消]'));
      } else {
        errOut(red(`[错误] ${e?.message || e}`));
      }
    } finally {
      activeController = null;
    }
    out('');
  }

  reader.close();
  await runtime.close();
  out(dim('再见。'));
}

// ---------------------------------------------------------------------------
// serve / desktop
// ---------------------------------------------------------------------------
function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* browser open is best effort */ }
}

async function cmdServe(positional, flags) {
  let port;
  if (flags.port !== undefined) {
    port = Number(flags.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      errOut('错误：--port 必须是 0–65535 的整数');
      process.exitCode = 1;
      return;
    }
  }
  const srv = await startServer({
    home: flags.home,
    ...(port !== undefined ? { port } : {}),
    ...(typeof flags.host === 'string' ? { host: flags.host } : {}),
  });
  if (flagBool(flags.open)) openBrowser(srv.url);
  out(dim(`Web 界面：${srv.url}  ·  按 Ctrl+C 停止`));
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await srv.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise(() => {});
}

async function cmdDesktop(positional, flags) {
  if (flagBool(flags.help)) {
    out('用法：spa desktop [--smoke]');
    out('启动 SPA 系统级悬浮会话框（Electron）。默认全局快捷键 Ctrl/Cmd+Shift+Space。');
    return;
  }
  const require = createRequire(import.meta.url);
  let electronPath;
  try {
    electronPath = require('electron');
  } catch {
    errOut('错误：尚未安装 Electron 桌面外壳依赖。请在项目目录运行：npm install');
    process.exitCode = 1;
    return;
  }
  if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
    errOut('错误：找不到 Electron 可执行文件，请重新运行 npm install。');
    process.exitCode = 1;
    return;
  }
  const mainFile = path.join(ROOT, 'desktop', 'main.cjs');
  if (!fs.existsSync(mainFile)) {
    errOut('错误：找不到 desktop/main.cjs。请先构建桌面外壳。');
    process.exitCode = 1;
    return;
  }
  const env = { ...process.env };
  if (flagBool(flags.smoke)) env.SPA_SMOKE = '1';
  const child = spawn(electronPath, [mainFile], { stdio: 'inherit', env, windowsHide: false });
  const code = await new Promise((resolve) => {
    child.on('error', (e) => {
      errOut(red(`启动桌面应用失败：${e.message}`));
      resolve(1);
    });
    child.on('exit', (c, sig) => resolve(c === null ? (sig ? 1 : 0) : c));
  });
  process.exitCode = code;
}

// ---------------------------------------------------------------------------
// memory / profile / sessions / tools / ingest
// ---------------------------------------------------------------------------
async function cmdMemory(positional, flags) {
  const sub = positional[0] || 'list';
  const rest = positional.slice(1);
  if (sub === 'help' || sub === '--help') {
    out('用法：spa memory list | search <查询> | add <内容> | forget <id> | stats | export | pending | approve <id> | reject <id>');
    return;
  }
  const runtime = await openRuntime({ home: flags.home });
  const { memory, config } = runtime;
  try {
    if (sub === 'list') {
      const limit = Number(flags.limit) > 0 ? Number(flags.limit) : 30;
      const memories = memory.listMemories({
        limit,
        ...(typeof flags.kind === 'string' ? { kind: flags.kind } : {}),
        ...(typeof flags.status === 'string' ? { status: flags.status } : {}),
      });
      printMemoryList(memories);
    } else if (sub === 'search') {
      const query = rest.join(' ').trim();
      if (!query) throw new Error('用法：spa memory search "<查询>"');
      const limit = Number(flags.limit) > 0 ? Number(flags.limit) : 10;
      const memories = await memory.searchMemories(query, {
        k: limit,
        ...(typeof flags.kind === 'string' ? { kind: flags.kind } : {}),
        ...(typeof flags.status === 'string' ? { status: flags.status } : {}),
      });
      printMemoryList(memories, { showScore: true });
    } else if (sub === 'add') {
      let content = rest.join(' ').trim();
      if (!content && !process.stdin.isTTY) content = (await readStdin()).trim();
      if (!content) throw new Error('用法：spa memory add "<内容>"');
      let importance = flags.importance !== undefined ? Number(flags.importance) : 0.6;
      if (!Number.isFinite(importance)) throw new Error('--importance 必须是 0–1 的数字');
      importance = Math.min(1, Math.max(0, importance));
      const result = await memory.addMemory({
        content,
        kind: typeof flags.kind === 'string' && flags.kind ? flags.kind : 'fact',
        importance,
        source: 'cli',
      });
      if (result.action === 'skipped') {
        out(yellow('内容为空，未保存。'));
      } else {
        out(green(`已${result.action === 'merged' ? '合并到已有记忆' : '保存'}：${result.id ?? result.memory?.id}`));
        if (result.memory) out(dim(`  ${truncate(result.memory.content, 200)}`));
      }
    } else if (sub === 'forget' || sub === 'delete' || sub === 'remove') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa memory forget <id>');
      const ok = memory.deleteMemory(id);
      out(ok ? green(`已删除记忆 ${id}`) : yellow(`未找到记忆 ${id}`));
    } else if (sub === 'stats') {
      out(JSON.stringify(memory.memoryStats(), null, 2));
    } else if (sub === 'pending') {
      const limit = Number(flags.limit) > 0 ? Number(flags.limit) : 30;
      const memories = memory.listMemories({ limit, status: 'pending' });
      if (!memories.length) out(dim('（没有待确认的记忆提案）'));
      for (const m of memories) {
        const conf = typeof m.confidence === 'number' ? ` conf=${m.confidence.toFixed(2)}` : '';
        out(`- ${formatMemoryLine(m)}${dim(conf)}${m.conflictReason ? dim(`  冲突：${truncate(m.conflictReason, 80)}`) : ''}`);
      }
    } else if (sub === 'approve') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa memory approve <id>');
      const updated = memory.approveMemory(id, {});
      if (!updated) throw new Error(`未找到待确认记忆：${id}`);
      out(green(`已确认记忆 ${id}`));
    } else if (sub === 'reject') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa memory reject <id> [--reason <原因>]');
      const updated = memory.rejectMemory(id, { reason: typeof flags.reason === 'string' ? flags.reason : '' });
      if (!updated) throw new Error(`未找到待确认记忆：${id}`);
      out(yellow(`已拒绝记忆 ${id}`));
    } else if (sub === 'export') {
      const data = memory.exportData();
      if (flags.out === '-') {
        out(JSON.stringify(data, null, 2));
      } else {
        const exportsDir = path.join(config.home, 'exports');
        fs.mkdirSync(exportsDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = typeof flags.out === 'string' && flags.out ? path.resolve(String(flags.out)) : path.join(exportsDir, `spa-export-${stamp}.json`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
        out(green(`已导出：${file}`));
        out(dim(`  会话 ${data.sessions?.length ?? 0} · 消息 ${data.messages?.length ?? 0} · 记忆 ${data.memories?.length ?? 0} · 档案 ${data.profile?.length ?? 0}`));
      }
    } else {
      throw new Error(`未知 memory 子命令：${sub}（可用：list/search/add/forget/stats/export）`);
    }
  } finally {
    await runtime.close();
  }
}

async function cmdProfile(positional, flags) {
  const sub = positional[0] || 'list';
  const rest = positional.slice(1);
  const runtime = await openRuntime({ home: flags.home });
  const { memory } = runtime;
  try {
    if (sub === 'list') {
      const entries = memory.listProfile();
      if (!entries.length) {
        out(dim('（用户档案为空。使用 spa profile set <key> "<value>" 添加，或在对话中让 SPA 记住。）'));
      } else {
        for (const p of entries) out(`${cyan(p.key)}: ${p.value}  ${dim(`(importance ${p.importance ?? '?'})`)}`);
      }
    } else if (sub === 'set') {
      const key = rest[0];
      const value = rest.slice(1).join(' ').trim();
      if (!key || !value) throw new Error('用法：spa profile set <key> "<value>"');
      let importance;
      if (flags.importance !== undefined) {
        importance = Number(flags.importance);
        if (!Number.isFinite(importance)) throw new Error('--importance 必须是 0–1 的数字');
        importance = Math.min(1, Math.max(0, importance));
      }
      const entry = memory.setProfile(key, value, importance !== undefined ? { importance } : undefined);
      out(green(`已更新档案 ${key}`));
      if (entry) out(`  ${entry.key}: ${entry.value}`);
    } else if (sub === 'delete' || sub === 'remove') {
      const key = rest[0];
      if (!key) throw new Error('用法：spa profile delete <key>');
      out(memory.deleteProfile(key) ? green(`已删除档案字段 ${key}`) : yellow(`未找到档案字段 ${key}`));
    } else {
      throw new Error(`未知 profile 子命令：${sub}（可用：list/set/delete）`);
    }
  } finally {
    await runtime.close();
  }
}

function labelRole(role) {
  switch (role) {
    case 'user': return '你';
    case 'assistant': return 'SPA';
    case 'tool': return '工具';
    default: return role;
  }
}

async function cmdSessions(positional, flags) {
  const sub = positional[0] || 'list';
  const rest = positional.slice(1);
  const runtime = await openRuntime({ home: flags.home });
  const { memory, config } = runtime;
  try {
    if (sub === 'list') {
      const sessions = memory.listSessions({ limit: 50 });
      if (!sessions.length) out(dim('（还没有会话。运行 spa chat 开始第一次对话。）'));
      for (const s of sessions) {
        out(`${cyan(s.id)}  ${s.updatedAt || ''}  ${dim(`${s.messageCount ?? 0} 条`)}  ${truncate(s.title, 50)}${s.access === 'full' ? dim('  [完全权限]') : ''}`);
        if (s.preview) out(dim(`    ${truncate(s.preview, 90)}`));
      }
    } else if (sub === 'show') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa sessions show <id>');
      const session = memory.getSession(id);
      if (!session) throw new Error(`会话不存在：${id}`);
      out(bold(`会话 ${session.id} · ${session.title}`));
      if (session.model) out(dim(`模型：${session.model} · 更新于 ${session.updatedAt}`));
      out(dim(`对话权限：${accessLabel(session.access)}`));
      const summary = memory.getSessionSummary(id);
      if (summary?.summary) out(dim(`摘要：${summary.summary}`));
      out('');
      for (const m of memory.getMessages(id)) {
        const who = labelRole(m.role);
        if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
          out(`${bold(who)}: ${m.content ? truncate(m.content, 300) + ' ' : ''}${dim(`[调用工具: ${m.toolCalls.map((t) => t.name).join(', ')}]`)}`);
        } else if (m.role === 'tool') {
          out(`${dim(who + ' ' + (m.name || ''))}: ${truncate(m.content, 300)}`);
        } else {
          out(`${bold(who)}: ${truncate(m.content, 600)}`);
        }
      }
    } else if (sub === 'rename') {
      const id = rest[0];
      const title = rest.slice(1).join(' ').trim();
      if (!id || !title) throw new Error('用法：spa sessions rename <id> "<标题>"');
      const session = memory.updateSession(id, { title });
      if (!session) throw new Error(`会话不存在：${id}`);
      out(green(`已重命名：${session.title}`));
    } else if (sub === 'access') {
      const id = rest[0];
      const value = rest[1];
      if (!id || !value) throw new Error('用法：spa sessions access <id> <default|full>');
      const mode = parseAccessArg(value);
      const session = memory.updateSession(id, { access: mode });
      if (!session) throw new Error(`会话不存在：${id}`);
      out(green(`已切换对话权限：${accessLabel(session.access)}`));
    } else if (sub === 'delete' || sub === 'remove' || sub === 'rm') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa sessions delete <id>');
      const ok = memory.deleteSession(id);
      out(ok ? green(`已删除会话 ${id}`) : yellow(`会话不存在：${id}`));
    } else if (sub === 'export') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa sessions export <id> [--out 文件]');
      const session = memory.getSession(id);
      if (!session) throw new Error(`会话不存在：${id}`);
      const data = {
        session,
        messages: memory.getMessages(id),
        summary: memory.getSessionSummary(id),
        exportedAt: new Date().toISOString(),
      };
      if (flags.out === '-') {
        out(JSON.stringify(data, null, 2));
      } else if (typeof flags.out === 'string' && flags.out) {
        const file = path.resolve(flags.out);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
        out(green(`已导出：${file}`));
      } else {
        out(JSON.stringify(data, null, 2));
      }
    } else {
      throw new Error(`未知 sessions 子命令：${sub}（可用：list/show/rename/access/delete/export）`);
    }
  } finally {
    await runtime.close();
  }
}

async function cmdTools(flags) {
  const runtime = await openRuntime({ home: flags.home, connectMcp: true });
  try {
    const { registry, mcpManager } = runtime;
    if (mcpManager && Object.keys(mcpManager.errors || {}).length > 0) {
      for (const [srv, msg] of Object.entries(mcpManager.errors)) {
        errOut(yellow(`[MCP] ${srv} 连接失败：${truncate(msg, 200)}`));
      }
    }
    const tools = registry.list();
    out(bold(`可用工具（${tools.length}）`));
    for (const t of tools) {
      const riskTag = t.risk === 'read' ? dim(t.risk.padEnd(7)) : t.risk === 'exec' ? red(t.risk.padEnd(7)) : yellow(t.risk.padEnd(7));
      out(`  ${riskTag} ${bold(t.name)}${t.source === 'mcp' ? dim(' [mcp]') : ''}`);
      const desc = String(t.description || '').split('\n')[0];
      if (desc) out(dim(`          ${truncate(desc, 110)}`));
    }
  } finally {
    await runtime.close();
  }
}

async function cmdAgents(flags) {
  const config = loadConfig({ home: flags.home || resolveHome(), env: process.env });
  const agents = await listAgents({ config, env: process.env });
  out(bold(`多 Agent 适配器（${agents.length}）`));
  for (const a of agents) {
    const status = a.available ? green('可用') : yellow('不可用');
    const kindTag = a.kind === 'external-cli' ? dim(' [CLI]') : dim(' [内置]');
    out(`  ${bold(String(a.id).padEnd(5))} ${status}${kindTag}  ${a.label || a.id}`);
    if (a.description) out(dim(`          ${truncate(a.description, 120)}`));
    if (a.command) out(dim(`          命令：${a.command}${a.resolvedPath ? ' → ' + a.resolvedPath : ''}`));
    if (a.permissionMode) out(dim(`          权限：${a.permissionMode} · 审批策略：${a.approvalPolicy || 'never'}`));
    if (a.reason) out(dim(`          ${truncate(a.reason, 160)}`));
  }
}

async function cmdIngest(positional, flags) {
  const paths = positional.filter((p) => typeof p === 'string' && p.trim());
  if (!paths.length) {
    errOut('用法：spa ingest <文件或目录...> [--max-files N]');
    process.exitCode = 1;
    return;
  }
  // Explicit user command: only ingest_path is allowed, with outside-workspace paths enabled.
  const runtime = await openRuntime({
    home: flags.home,
    configOverride: { tools: { allow: ['ingest_path'], allowOutsideWorkspace: true } },
  });
  // Make other tools literally unavailable in this short-lived runtime.
  for (const name of runtime.registry.names()) {
    if (name !== 'ingest_path') runtime.registry.tools.delete(name);
  }
  try {
    for (const p of paths) {
      const abs = path.resolve(process.cwd(), p);
      const args = { path: abs };
      const maxFiles = Number(flags['max-files']);
      if (Number.isFinite(maxFiles) && maxFiles > 0) args.max_files = Math.round(maxFiles);
      const result = await runtime.registry.execute('ingest_path', args, {
        sessionId: 'cli-ingest',
        onApproval: async (req) => req?.tool === 'ingest_path',
      });
      if (result.ok) {
        out(green(`已索引：${abs}`));
        if (result.output) out(result.output);
      } else {
        errOut(red(`索引失败：${abs}\n${result.error || ''}`));
        process.exitCode = 1;
      }
    }
  } finally {
    await runtime.close();
  }
}

async function cmdSkills(positional, flags) {
  const sub = positional[0] || 'list';
  const rest = positional.slice(1);
  const home = path.resolve(flags.home || resolveHome());
  const config = loadConfig({ home, env: process.env });
  const skills = new SkillStore({ dir: config.skills?.dir || path.join(home, 'skills') });
  await skills.init();
  if (sub === 'list') {
    const items = skills.list();
    if (flagBool(flags.json)) { out(JSON.stringify({ skills: items }, null, 2)); return; }
    if (!items.length) { out(dim('（还没有技能；可用 spa skills create <name> --description <描述> --body <正文> 创建）')); return; }
    for (const s of items) {
      const stats = s.usage ? ` loads=${s.usage.loads} ok=${s.usage.successes} fail=${s.usage.failures}` : '';
      out(`- ${cyan(s.name)}  ${truncate(s.description, 110)}${dim(stats)}`);
    }
  } else if (sub === 'show' || sub === 'get' || sub === 'load') {
    const name = rest[0];
    if (!name) throw new Error('用法：spa skills show <name>');
    const skill = sub === 'load' ? skills.load(name) : skills.get(name);
    if (!skill) throw new Error(`技能不存在：${name}`);
    if (flagBool(flags.json)) { out(JSON.stringify(skill, null, 2)); return; }
    out(bold(`${skill.name}  v${skill.version || '1.0.0'}`));
    out(dim(skill.description));
    if (skill.tags?.length) out(dim(`tags: ${skill.tags.join(', ')}`));
    out('');
    out(skill.body);
  } else if (sub === 'create') {
    const name = rest[0];
    if (!name) throw new Error('用法：spa skills create <name> --description <描述> [--body <正文>] [--overwrite]');
    const description = typeof flags.description === 'string' ? flags.description : '';
    const body = typeof flags.body === 'string' ? flags.body : description;
    const tags = typeof flags.tags === 'string' ? flags.tags.split(',').map((t) => t.trim()).filter(Boolean) : [];
    const skill = skills.create({
      name,
      description,
      body,
      version: typeof flags.version === 'string' ? flags.version : undefined,
      tags,
      risk: typeof flags.risk === 'string' ? flags.risk : undefined,
      whenToUse: typeof flags.when === 'string' ? flags.when : '',
      overwrite: flagBool(flags.overwrite),
    });
    out(green(`已保存技能：${skill.name}`));
  } else if (sub === 'update') {
    const name = rest[0];
    if (!name) throw new Error('用法：spa skills update <name> [--description <描述>] [--body <正文>]');
    const patch = {};
    if (typeof flags.description === 'string') patch.description = flags.description;
    if (typeof flags.body === 'string') patch.body = flags.body;
    if (typeof flags.version === 'string') patch.version = flags.version;
    if (typeof flags.tags === 'string') patch.tags = flags.tags.split(',').map((t) => t.trim()).filter(Boolean);
    if (typeof flags.risk === 'string') patch.risk = flags.risk;
    if (typeof flags.when === 'string') patch.whenToUse = flags.when;
    const skill = skills.update(name, patch);
    out(green(`已更新技能：${skill.name}`));
  } else if (sub === 'remove' || sub === 'delete') {
    const name = rest[0];
    if (!name) throw new Error('用法：spa skills remove <name>');
    const ok = skills.remove(name);
    out(ok ? green(`已删除技能：${name}`) : yellow(`技能不存在：${name}`));
  } else if (sub === 'import') {
    if (!rest.length) throw new Error('用法：spa skills import <文件或目录...> [--overwrite]');
    let count = 0;
    for (const source of rest) {
      const result = skills.importFrom(source, { overwrite: flagBool(flags.overwrite) });
      count += Array.isArray(result) ? result.length : 1;
    }
    out(green(`已导入 ${count} 个技能`));
  } else if (sub === 'record') {
    const name = rest[0];
    if (!name) throw new Error('用法：spa skills record <name> --ok|--fail');
    if (!flagBool(flags.ok) && !flagBool(flags.fail)) throw new Error('需要 --ok 或 --fail');
    const usage = skills.recordOutcome(name, flagBool(flags.ok));
    if (!usage) throw new Error(`技能不存在：${name}`);
    out(JSON.stringify(usage));
  } else {
    throw new Error(`未知 skills 子命令：${sub}（可用：list/show/get/load/create/update/remove/import/record）`);
  }
}

async function cmdTasks(positional, flags) {
  const sub = positional[0] || 'list';
  const rest = positional.slice(1);
  const runtime = await openRuntime({ home: flags.home, connectMcp: false });
  try {
    const { memory, registry, skills, config } = runtime;
    if (sub === 'list') {
      const limit = Number(flags.limit) > 0 ? Number(flags.limit) : 20;
      const tasks = memory.listTasks({ limit, ...(typeof flags.status === 'string' ? { status: flags.status } : {}) });
      if (flagBool(flags.json)) { out(JSON.stringify({ tasks }, null, 2)); return; }
      if (!tasks.length) { out(dim('（还没有任务记录）')); return; }
      for (const t of tasks) out(`- ${cyan(t.id)} ${dim(`[${t.status}]`)} steps=${t.steps} ${truncate(t.goal, 100)}`);
    } else if (sub === 'show' || sub === 'get') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa task show <id>');
      const task = memory.getTask(id);
      if (!task) throw new Error(`任务不存在：${id}`);
      if (flagBool(flags.json)) { out(JSON.stringify(task, null, 2)); return; }
      out(bold(`任务 ${task.id}  [${task.status}]`));
      out(`目标：${task.goal}`);
      out(dim(`会话 ${task.sessionId} · steps=${task.steps} · lastVerifiedStep=${task.lastVerifiedStep} · 创建 ${task.createdAt}`));
      if (task.answer) out(`回答：${truncate(task.answer, 400)}`);
      if (task.error) out(red(`错误：${task.error}`));
      const ev = Array.isArray(task.evidence) ? task.evidence : [];
      if (ev.length) {
        out('');
        out(bold('证据：'));
        for (const e of ev.slice(-10)) out(`  · #${e.step} ${e.tool} ${e.ok ? (e.verified === false ? '未验证' : '成功') : '失败'} ${truncate(e.summary, 100)}`);
      }
    } else if (sub === 'resume') {
      const id = rest[0];
      if (!id) throw new Error('用法：spa task resume <id> [--provider <name>] [--yes]');
      const task = memory.getTask(id);
      if (!task) throw new Error(`任务不存在：${id}`);
      const providerName = typeof flags.provider === 'string' && flags.provider ? flags.provider : config.provider;
      const provider = runtime.getProvider(providerName);
      const autoApprove = flagBool(flags.yes) || flagBool(flags.y);
      const printer = makeToolEventPrinter({ jsonMode: flagBool(flags.json) });
      const agent = new Agent({
        memory,
        provider,
        registry,
        skills,
        config,
        workspace: config.agent.workspace,
        onApproval: async () => autoApprove,
        logger: { debug() {} },
      });
      const result = await agent.resumeTask(id, {
        onEvent: printer.onEvent,
        onApproval: async () => autoApprove,
      });
      printer.ensureNewline?.();
      if (flagBool(flags.json)) out(JSON.stringify({ answer: result.answer, taskId: result.taskId, verification: result.verification }));
      else out(`\n${result.answer}`);
    } else {
      throw new Error(`未知 task 子命令：${sub}（可用：list/show/resume）`);
    }
  } finally {
    await runtime.close();
  }
}

// ---------------------------------------------------------------------------
// remote: E2EE mobile access (invite / serve / relay)
// ---------------------------------------------------------------------------
async function cmdRemote(positional, flags) {
  const sub = positional[0] || 'help';
  const home = path.resolve(flags.home || resolveHome());
  ensureHome(home);
  const config = loadConfig({ home, env: process.env });
  if (sub === 'help' || flagBool(flags.help)) {
    out(bold('spa remote — 远程移动端安全访问'));
    out('  spa remote invite [--relay <wss://...>] [--direct <wss://...>] [--room <id>] [--psk <key>] [--json]');
    out('      生成配对邀请，输出 spa://pair?d=... 与 #pair=... 片段（含 E2EE PSK）。');
    out('  spa remote serve [--mode relay|direct|both] [--invite <邀请>] [--relay <wss://...>] [--room <id>] [--psk <key>]');
    out('      [--cert <pem路径> --key <pem路径>] [--direct-host <host>] [--direct-port <n>] [--allowed-hosts a,b]');
    out('      [--public-host <host>] [--local-port <n>] [--local-only]');
    out('      启动回环本地 API（随机端口）、E2EE 远程网关；中转模式连 relay，直连模式监听 HTTPS/WSS。');
    out('  spa remote relay [--host 127.0.0.1] [--port 9443] [--cert <pem> --key <pem>]');
    out('      启动只转发不解析内容的 WebSocket 中转（非回环监听必须配置 TLS 证书）。');
    out(dim('  安全说明：邀请与 PSK 只发给自己的手机；通过独立可信渠道传输，不要发到公开群聊。'));
    return;
  }
  if (sub === 'invite') {
    const identity = loadOrCreateHostIdentity(resolveHostKeyPath(config, flags.hostKey));
    const relayUrl = typeof flags.relay === 'string' ? flags.relay : (config.remote?.relayUrl || '');
    const directUrl = typeof flags.direct === 'string' ? flags.direct : '';
    const invite = createInvite({
      ...(typeof flags.room === 'string' ? { room: flags.room } : (config.remote?.room ? { room: config.remote.room } : {})),
      ...(typeof flags.psk === 'string' ? { psk: flags.psk } : (config.remote?.psk ? { psk: config.remote.psk } : {})),
      ...(relayUrl ? { relayUrl } : {}),
      ...(directUrl ? { directUrl } : {}),
      hostPub: identity.hostPub,
    });
    const uri = encodeInvite(invite);
    if (flagBool(flags.json)) {
      out(JSON.stringify({ invite, uri, fragment: encodeInviteFragment(invite) }, null, 2));
      return;
    }
    out(bold('SPA 手机配对邀请（请通过可信渠道发给自己的手机，不要公开发布）'));
    out(uri);
    out('');
    if (relayUrl) out(dim(`中转：${relayUrl}`));
    if (directUrl) out(dim(`直连：${directUrl}`));
    out(dim('把上面整条 spa://pair?d=... 复制/发送到手机的 SPA 移动端（或在浏览器打开主机 /m/ 页面后粘贴）。'));
    return;
  }
  if (sub === 'relay') {
    const port = flags.port !== undefined ? Number(flags.port) : 9443;
    const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
    const relay = await startRelay({
      host,
      port,
      cert: typeof flags.cert === 'string' ? flags.cert : null,
      key: typeof flags.key === 'string' ? flags.key : null,
    });
    out(bold(`SPA 中转已启动：${relay.url || `ws://${host}:${relay.port || port}/ws`}`));
    out(dim('中转只按 room 转发密文帧，不持有密钥；按 Ctrl+C 停止。'));
    const shutdown = async () => {
      try { await relay.close(); } finally { process.exit(0); }
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await new Promise(() => {});
    return;
  }
  if (sub === 'serve') {
    let invite = null;
    const inviteInput = typeof flags.invite === 'string' ? flags.invite : (process.env.SPA_REMOTE_INVITE || '');
    if (inviteInput) invite = decodeInvite(inviteInput);
    const relayUrl = (typeof flags.relay === 'string' ? flags.relay : '') || invite?.relayUrl || config.remote?.relayUrl || '';
    const room = (typeof flags.room === 'string' ? flags.room : '') || invite?.room || config.remote?.room || '';
    const psk = (typeof flags.psk === 'string' ? flags.psk : '') || invite?.psk || config.remote?.psk || '';
    const cert = typeof flags.cert === 'string' ? flags.cert : (config.remote?.direct?.cert || '');
    const key = typeof flags.key === 'string' ? flags.key : (config.remote?.direct?.key || '');
    let mode = typeof flags.mode === 'string' ? flags.mode : '';
    if (!['relay', 'direct', 'both'].includes(mode)) {
      if (relayUrl) mode = 'relay';
      else if (cert && key) mode = 'direct';
      else mode = '';
    }
    if (!mode) {
      throw new Error('未指定远程模式：请用 --relay <wss://...>（中转）或 --cert/--key（直连 TLS），或 --invite');
    }
    const identity = loadOrCreateHostIdentity(resolveHostKeyPath(config, flags.hostKey));
    if (invite && invite.hostPub !== identity.hostPub) {
      throw new Error('邀请中的 hostPub 与当前主机身份密钥不匹配，拒绝使用该邀请');
    }
    const localPort = flags.localPort !== undefined ? Number(flags.localPort) : 0;
    const srv = await startServer({
      home,
      host: '127.0.0.1',
      port: localPort,
      silent: true,
    });
    const embedder = createEmbedder(config.embedding || {}, { env: process.env });
    const auditMemory = new MemoryStore({ dbPath: config.dbPath, embedder, config });
    await auditMemory.init();
    const controllers = [];
    try {
      if (mode === 'relay' || mode === 'both') {
        if (!relayUrl) throw new Error('中转模式缺少 relay URL：--relay 或 --invite');
        if (!room || !psk) throw new Error('中转模式缺少 room/psk：请用 --invite，或 --room 与 --psk（先运行 spa remote invite 查看/生成）');
        const relayClient = await startRelayClient({
          config,
          localBaseUrl: srv.url,
          hostKey: identity,
          relayUrl,
          room,
          psk,
          memory: auditMemory,
        });
        controllers.push(relayClient);
        relayClient.on('state', (state) => out(dim(`[remote] relay 状态：${state}`)));
        relayClient.on('connected', () => out(green('[remote] 手机已连接（E2EE 已建立）')));
        out(bold('SPA 远程中转网关已启动'));
        out(`  本地 API（仅回环）：${srv.url}`);
        out(`  中转：${relayUrl}  room=${room}`);
      }
      if (mode === 'direct' || mode === 'both') {
        const allowedHosts = typeof flags.allowedHosts === 'string'
          ? flags.allowedHosts.split(',').map((s) => s.trim()).filter(Boolean)
          : (config.remote?.direct?.allowedHosts || []);
        const direct = await startDirectRemote({
          config,
          localBaseUrl: srv.url,
          hostKey: identity,
          ...(typeof flags.directHost === 'string' ? { host: flags.directHost } : {}),
          ...(flags.directPort !== undefined ? { port: Number(flags.directPort) } : {}),
          ...(cert ? { cert } : {}),
          ...(key ? { key } : {}),
          ...(room ? { room } : {}),
          ...(psk ? { psk } : {}),
          ...(allowedHosts.length ? { allowedHosts } : {}),
          ...(typeof flags.publicHost === 'string' ? { publicHost: flags.publicHost } : {}),
          memory: auditMemory,
        });
        controllers.push(direct);
        out(bold('SPA 直连远程网关已启动（HTTPS/WSS + E2EE）'));
        out(`  本地 API（仅回环）：${srv.url}`);
        out(`  直连地址：${direct.url}`);
        const inv = direct.makeInvite();
        out(`  配对邀请：${encodeInvite(inv)}`);
        out(dim('  请确保直连地址的 TLS 证书受手机信任（使用公网域名 + 受信任证书）；不要在公网使用自签证书。'));
      }
      out(dim('按 Ctrl+C 停止远程网关。'));
      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        for (const c of controllers) {
          try { await c.close?.(); } catch { /* ignore */ }
        }
        try { await srv.close(); } catch { /* ignore */ }
        try { await auditMemory.close(); } catch { /* ignore */ }
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      await new Promise(() => {});
    } catch (err) {
      for (const c of controllers) { try { await c.close?.(); } catch { /* ignore */ } }
      try { await srv.close(); } catch { /* ignore */ }
      try { await auditMemory.close(); } catch { /* ignore */ }
      throw err;
    }
  }
  throw new Error(`未知 remote 子命令：${sub}（可用：invite/serve/relay）`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    printHelp();
    return;
  }
  const command = argv[0];
  const { positional, flags } = parseArgs(argv.slice(1));

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    out(`SPA v${VERSION}`);
    return;
  }

  switch (command) {
    case 'init':
      await cmdInit();
      break;
    case 'doctor':
      await cmdDoctor(flags);
      break;
    case 'ask':
      await cmdAsk(positional, flags);
      break;
    case 'chat':
      await cmdChat(positional, flags);
      break;
    case 'serve':
      await cmdServe(positional, flags);
      break;
    case 'desktop':
      await cmdDesktop(positional, flags);
      break;
    case 'memory':
    case 'mem':
      await cmdMemory(positional, flags);
      break;
    case 'profile':
      await cmdProfile(positional, flags);
      break;
    case 'sessions':
    case 'session':
      await cmdSessions(positional, flags);
      break;
    case 'tools':
      await cmdTools(flags);
      break;
    case 'agents':
      await cmdAgents(flags);
      break;
    case 'skills':
    case 'skill':
      await cmdSkills(positional, flags);
      break;
    case 'task':
    case 'tasks':
      await cmdTasks(positional, flags);
      break;
    case 'remote':
      await cmdRemote(positional, flags);
      break;
    case 'ingest':
      await cmdIngest(positional, flags);
      break;
    default:
      errOut(`未知命令：${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const cliPath = fileURLToPath(import.meta.url);
const isDirectRun = Boolean(entryPath) && (
  process.platform === 'win32'
    ? entryPath.toLowerCase() === cliPath.toLowerCase()
    : entryPath === cliPath
);

if (isDirectRun) {
  main().catch((err) => {
    errOut(red(`错误：${err?.message || err}`));
    if (process.env.SPA_DEBUG) errOut(err?.stack || '');
    process.exitCode = 1;
  });
}
