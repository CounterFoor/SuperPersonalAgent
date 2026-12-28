#!/usr/bin/env node
/**
 * SPA offline demo: zero dependencies, self-contained, no real model or network.
 *
 * Starts a scripted OpenAI-compatible mock LLM and SPA's real HTTP server on a
 * temporary SPA_HOME + workspace, then drives /api/chat through the real Agentic
 * Loop (streaming SSE, built-in tools, approval policy, SQLite memory).
 *
 * Usage:
 *   node scripts/demo.mjs                     interactive server, Ctrl+C to exit
 *   node scripts/demo.mjs --ask "你好"         single non-interactive question
 *   node scripts/demo.mjs --ask "时间" --keep  preserve the temp demo directory
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server/index.js';

const PROVIDER_NAME = 'demo-mock';
const MODEL_NAME = 'demo-mock-1';
const EXAMPLES = [
  '你好',
  '请用工具告诉我现在时间',
  '请写一个文件 demo-note.txt',
];

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------
function printHelp() {
  process.stdout.write([
    'SPA 离线演示（mock 模型，零依赖，可离线运行）',
    '',
    '用法：node scripts/demo.mjs [选项]',
    '  --ask "<消息>"   非交互模式：发送一条消息，打印流式回答后退出 0',
    '  --keep           退出时保留临时数据目录（打印路径）',
    '  -h, --help       显示本帮助',
    '',
    '示例：',
    '  node scripts/demo.mjs --ask 你好',
    '  node scripts/demo.mjs --ask "请用工具告诉我现在时间"',
    '  node scripts/demo.mjs --ask "请写一个文件" --keep',
    '  node scripts/demo.mjs',
    '',
  ].join('\n'));
}

function parseArgs(argv) {
  const opts = { ask: null, keep: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--ask') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error('--ask 需要一个消息参数，例如 --ask "你好"');
      }
      opts.ask = argv[++i];
    } else if (arg.startsWith('--ask=')) {
      opts.ask = arg.slice('--ask='.length);
      if (!opts.ask.trim()) throw new Error('--ask 不能为空');
    } else {
      throw new Error(`未知参数：${arg}（使用 --help 查看用法）`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Scripted, offline OpenAI-compatible mock LLM
// ---------------------------------------------------------------------------
function startSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

function sendChunk(res, obj) {
  if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function textReply(res, text, { chunkSize = 10, delayMs = 4, finishReason = 'stop' } = {}) {
  startSse(res);
  const parts = [];
  for (let i = 0; i < text.length; i += chunkSize) parts.push(text.slice(i, i + chunkSize));
  if (parts.length === 0) parts.push('');
  let idx = 0;
  const writeNext = () => {
    if (res.destroyed || res.writableEnded) return;
    if (idx < parts.length) {
      sendChunk(res, { choices: [{ index: 0, delta: { content: parts[idx++] } }] });
      if (delayMs > 0) setTimeout(writeNext, delayMs);
      else writeNext();
      return;
    }
    sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
    sendChunk(res, { choices: [], usage: { prompt_tokens: 18, completion_tokens: 9, total_tokens: 27 } });
    res.end('data: [DONE]\n\n');
  };
  writeNext();
}

function toolReply(res, { name, args, id = 'call_demo' }) {
  startSse(res);
  sendChunk(res, {
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }],
  });
  sendChunk(res, {
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }],
  });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  sendChunk(res, { choices: [], usage: { prompt_tokens: 42, completion_tokens: 14, total_tokens: 56 } });
  res.end('data: [DONE]\n\n');
}

async function startMockLlm() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: MODEL_NAME }] }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad json' } }));
        return;
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');

      // Ignore background memory extraction / summarization in the demo.
      if (system.includes('长期记忆整理器')) return textReply(res, '{"memories":[],"profile":[]}', { chunkSize: 9999, delayMs: 0 });
      if (system.includes('对话压缩器')) return textReply(res, '摘要：离线演示对话。', { chunkSize: 9999, delayMs: 0 });

      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
      const lastUser = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : '';
      const toolMessages = messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool');
      const toolOutput = toolMessages.length ? String(toolMessages.at(-1).content || '') : '';
      const hasToolResult = toolMessages.length > 0;

      if (/写文件|写一个文件|创建文件|write[_\s-]?file/i.test(lastUser)) {
        if (!hasToolResult) {
          return toolReply(res, {
            name: 'fs_write',
            args: {
              path: 'demo-note.txt',
              content: `SPA 离线演示笔记\n生成时间：${new Date().toISOString()}\n由脚本化 mock 模型通过 fs_write 工具写入临时 workspace。\n`,
            },
          });
        }
        return textReply(res, '已通过 fs_write 工具写入 demo-note.txt（位于临时 workspace 内）。文件操作已按演示审批策略自动允许，退出演示时会随临时目录一起清理。');
      }

      if (/时间|几点|现在.*time|time|now/i.test(lastUser)) {
        if (!hasToolResult) return toolReply(res, { name: 'time_now', args: {} });
        return textReply(res, `已调用 time_now 工具获取当前时间：${toolOutput.slice(0, 260)}`);
      }

      if (/你好|hello|hi|嗨/i.test(lastUser)) {
        return textReply(res, '你好！我是 SPA 的离线演示助手（脚本化 mock 模型，不联网、不需要 API Key）。我可以流式回答，也能真实调用内置工具：试试「请用工具告诉我现在时间」或「请写一个文件 demo-note.txt」。所有会话与文件都保存在临时目录，按 Ctrl+C 退出即自动清理。');
      }

      return textReply(res, `收到「${lastUser.slice(0, 80)}」。这是 SPA 离线演示的 mock 回答；试试「请用工具告诉我现在时间」或「请写一个文件」来观看工具调用与审批流程。`);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

// ---------------------------------------------------------------------------
// SSE client + sandbox-limited approval handler
// ---------------------------------------------------------------------------
async function readSse(response, onEvent) {
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          const ev = JSON.parse(data);
          events.push(ev);
          await onEvent(ev);
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return events;
}

function isInsideWorkspace(workspace, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const resolved = path.isAbsolute(targetPath) ? targetPath : path.resolve(workspace, targetPath);
  const rel = path.relative(workspace, resolved);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function truncate(text, max = 240) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

let lastCharNewline = true;
function writeLine(line) {
  if (!lastCharNewline) process.stdout.write('\n');
  process.stdout.write(`${line}\n`);
  lastCharNewline = true;
}
function writeStream(text) {
  process.stdout.write(text);
  lastCharNewline = text.endsWith('\n');
}

async function chatOnce(appUrl, workspace, message) {
  const res = await fetch(`${appUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`POST /api/chat 返回 HTTP ${res.status}：${truncate(detail, 300)}`);
  }
  let finalAnswer = '';
  let sessionId = null;
  let streamError = null;
  await readSse(res, async (ev) => {
    switch (ev.type) {
      case 'session':
        sessionId = ev.session.id;
        break;
      case 'text_delta':
        writeStream(ev.delta || '');
        break;
      case 'tool_call':
        writeLine(`[工具调用] ${ev.name} ${truncate(ev.arguments, 200)}`);
        break;
      case 'tool_result':
        writeLine(`[工具结果] ${ev.name} ${ev.ok ? '成功' : '失败'} ${truncate(ev.ok ? ev.output : ev.error, 300)}`);
        break;
      case 'approval_request': {
        const allowed = ev.tool === 'fs_write' && isInsideWorkspace(workspace, ev.args?.path);
        writeLine(`[审批] ${ev.tool} → ${allowed ? '自动允许（临时 workspace 内 fs_write）' : '拒绝（演示沙箱外）'}`);
        const approval = await fetch(`${appUrl}/api/approvals/${ev.approvalId}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: allowed ? 'approve' : 'deny' }),
          signal: AbortSignal.timeout(5000),
        });
        if (!approval.ok) writeLine(`[审批] 提交审批结果失败：HTTP ${approval.status}`);
        break;
      }
      case 'error':
        streamError = ev.message || '未知错误';
        break;
      case 'done':
        finalAnswer = ev.answer || '';
        sessionId = ev.sessionId || sessionId;
        break;
      default:
        break;
    }
  });
  if (streamError) throw new Error(streamError);
  if (!lastCharNewline) process.stdout.write('\n');
  return { answer: finalAnswer, sessionId };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-demo-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  let llm = null;
  let app = null;
  let cleaned = false;
  const savedEnv = {
    SPA_PROVIDER: process.env.SPA_PROVIDER,
    SPA_WORKSPACE: process.env.SPA_WORKSPACE,
  };
  process.env.SPA_PROVIDER = PROVIDER_NAME;
  process.env.SPA_WORKSPACE = workspace;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try { await app?.close(); } catch (err) { process.stderr.write(`[demo] 关闭服务失败：${err.message}\n`); }
    try { await llm?.close(); } catch (err) { process.stderr.write(`[demo] 关闭 mock 模型失败：${err.message}\n`); }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (opts.keep) {
      process.stdout.write(`\n[demo] 已保留临时数据目录：${root}\n`);
    } else {
      // On Windows a just-closed SQLite file can briefly resist deletion.
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.rmSync(root, { recursive: true, force: true });
          break;
        } catch (err) {
          if (attempt === 3) process.stderr.write(`[demo] 清理临时目录失败（${root}）：${err.message}\n`);
          else await new Promise((r) => setTimeout(r, 60));
        }
      }
    }
  };

  try {
    llm = await startMockLlm();
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      provider: PROVIDER_NAME,
      providers: {
        [PROVIDER_NAME]: {
          type: 'openai-compatible',
          baseUrl: `${llm.baseUrl}/v1`,
          model: MODEL_NAME,
          apiKey: '',
        },
      },
      embedding: { provider: 'hashed' },
      memory: { autoExtract: false },
      tools: {
        approval: 'ask',
        allow: [],
        deny: ['shell_exec', 'clipboard_write', 'http_fetch'],
        allowOutsideWorkspace: false,
      },
      agent: { workspace },
      server: { host: '127.0.0.1', port: 0 },
    }, null, 2) + '\n', 'utf8');

    app = await startServer({ home, port: 0, silent: true, approvalTimeoutMs: 10000 });

    writeLine('SPA 离线演示 · mock 模型（零依赖 / 不联网 / 无需 API Key）');
    writeLine(`  演示 URL：${app.url}`);
    writeLine(`  数据目录：${home}`);
    writeLine(`  工作目录：${workspace}`);
    writeLine(`  示例消息：${EXAMPLES.join(' · ')}`);
    if (opts.ask === null) {
      writeLine('  模式：服务保持运行，浏览器打开上方 URL 即可体验；按 Ctrl+C 退出并清理临时数据（--keep 可保留）。');
      writeLine('');
      await new Promise((resolve) => {
        const onSignal = () => {
          process.removeListener('SIGINT', onSignal);
          process.removeListener('SIGTERM', onSignal);
          writeLine('\n[demo] 正在停止演示并清理临时数据…');
          resolve();
        };
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
      });
    } else {
      writeLine(`  模式：单次提问（--ask），完成后自动清理临时数据${opts.keep ? '（已指定 --keep，目录将保留）' : ''}。`);
      writeLine('');
      const result = await chatOnce(app.url, workspace, opts.ask);
      process.stderr.write(`[demo] 会话 ID：${result.sessionId || '(无)'} · 回答长度：${result.answer.length} 字\n`);
      return 0;
    }
    return 0;
  } catch (err) {
    process.stderr.write(`[demo] 演示失败：${err?.message || err}\n`);
    return 1;
  } finally {
    await cleanup();
  }
}

main().then((code) => {
  process.exitCode = code;
}, (err) => {
  process.stderr.write(`[demo] 未捕获错误：${err?.stack || err}\n`);
  process.exitCode = 1;
});
