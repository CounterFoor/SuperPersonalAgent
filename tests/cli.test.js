/**
 * Black-box CLI tests: every check spawns `src/cli.js` as a real child process
 * against a temporary SPA_HOME and a local, scripted OpenAI-compatible LLM.
 * Hermetic: no external network, no API keys, no imports from other test files.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatApprovalArgs, approvalSummary } from '../src/cli.js';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const CHILD_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------------------
// Minimal local OpenAI-compatible mock LLM (SSE streaming)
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

function textReply(res, text, { chunks = [text], usage = { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } } = {}) {
  startSse(res);
  for (const part of chunks) sendChunk(res, { choices: [{ index: 0, delta: { content: part } }] });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sendChunk(res, { choices: [], usage });
  res.end('data: [DONE]\n\n');
}

function toolReply(res, { name, args, id = 'call_cli_mock' }) {
  startSse(res);
  sendChunk(res, {
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }],
  });
  sendChunk(res, {
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }],
  });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  sendChunk(res, { choices: [], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } });
  res.end('data: [DONE]\n\n');
}

async function startMockLlm() {
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-cli-1' }] }));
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
      requests.push(body);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');

      // Background memory extraction and summarization should not slow down or pollute tests.
      if (system.includes('长期记忆整理器')) return textReply(res, '{"memories":[],"profile":[]}');
      if (system.includes('对话压缩器')) return textReply(res, '摘要：CLI 黑盒测试对话。');

      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
      const lastUser = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : '';
      const hasToolResult = messages.slice(lastUserIdx + 1).some((m) => m.role === 'tool');

      if (lastUser.includes('CLI-ASK-WRITE')) {
        if (!hasToolResult) return toolReply(res, { name: 'fs_write', args: { path: 'cli-note.txt', content: 'hello from cli' } });
        return textReply(res, 'CLI 文件写入完成。');
      }
      if (lastUser.includes('CLI-ASK-TIME')) {
        if (!hasToolResult) return toolReply(res, { name: 'time_now', args: {} });
        return textReply(res, 'CLI 时间工具完成。');
      }
      if (lastUser.includes('CLI-ASK-MARKER')) {
        return textReply(res, 'CLI 回答成功：你好，这是本地 mock 模型的回复。', {
          chunks: ['CLI 回答成功：', '你好，这是本地 mock 模型的回复。'],
        });
      }
      return textReply(res, `收到：${lastUser}`);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

// ---------------------------------------------------------------------------
// Child-process runner + per-test fixture
// ---------------------------------------------------------------------------
function runCli(args, { home, stdin = '', env = {}, timeoutMs = CHILD_TIMEOUT_MS, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, SPA_HOME: home, NO_COLOR: '1', ...env };
    delete childEnv.SPA_PROVIDER;
    delete childEnv.SPA_WORKSPACE;
    delete childEnv.SPA_DEBUG;
    delete childEnv.SPA_SMOKE;
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    onSpawn?.(child);
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code: code === null ? null : code,
        signal,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    if (stdin) child.stdin.write(stdin, 'utf8');
    child.stdin.end();
  });
}

function assertSuccess(result, label) {
  assert.equal(result.timedOut, false, `${label} timed out (stdout=${result.stdout}, stderr=${result.stderr})`);
  assert.equal(result.code, 0, `${label} failed with exit ${result.code} (signal=${result.signal})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
}

async function setup(t, configPatch = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-cli-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const llm = await startMockLlm();
  const config = {
    provider: 'cli-mock',
    providers: {
      'cli-mock': { type: 'openai-compatible', baseUrl: `${llm.baseUrl}/v1`, model: 'mock-cli-1', apiKey: '' },
    },
    embedding: { provider: 'hashed' },
    memory: { autoExtract: false },
    tools: { approval: 'ask' },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
    ...configPatch,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8');
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (!child.killed && child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cli = (args, opts = {}) => runCli(args, {
    home,
    ...opts,
    onSpawn: (child) => {
      children.push(child);
      opts.onSpawn?.(child);
    },
  });
  return { root, home, workspace, llm, cli };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test('cli: --help, --version and no-args help', async (t) => {
  const { cli } = await setup(t);
  const help = await cli(['--help']);
  assertSuccess(help, '--help');
  assert.match(help.stdout, /SPA · Super Personal Agent\s+v0\.1\.0/);
  assert.match(help.stdout, /spa ask/);
  assert.match(help.stdout, /spa memory/);
  assert.match(help.stdout, /spa sessions/);

  const version = await cli(['--version']);
  assertSuccess(version, '--version');
  assert.match(version.stdout, /SPA v0\.1\.0/);

  const empty = await cli([]);
  assertSuccess(empty, 'no args');
  assert.match(empty.stdout, /用法：/);
});

test('cli: init creates config in an empty SPA_HOME and never overwrites it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-cli-init-'));
  const home = path.join(root, 'empty-home');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(fs.existsSync(home), false);

  const first = await runCli(['init'], { home });
  assertSuccess(first, 'init');
  assert.match(first.stdout, /SPA 已初始化/);
  const configFile = path.join(home, 'config.json');
  assert.equal(fs.existsSync(configFile), true);
  assert.equal(fs.existsSync(path.join(home, 'data')), true);
  assert.equal(fs.existsSync(path.join(home, 'workspace')), true);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(config.provider, 'ollama');

  // Customize config, then ensure a second init keeps it untouched.
  config.provider = 'custom-provider';
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2), 'utf8');
  const second = await runCli(['init'], { home });
  assertSuccess(second, 'init (idempotent)');
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).provider, 'custom-provider');
});

test('cli: tools lists built-in tools', async (t) => {
  const { cli } = await setup(t);
  const res = await cli(['tools']);
  assertSuccess(res, 'tools');
  assert.match(res.stdout, /可用工具（\d+）/);
  for (const name of ['fs_read', 'fs_write', 'fs_list', 'time_now', 'memory_search', 'memory_remember', 'profile_get']) {
    assert.match(res.stdout, new RegExp(`\\b${name}\\b`), `missing tool ${name}`);
  }
});

test('cli: memory add / list / search / forget', async (t) => {
  const { cli } = await setup(t);
  const empty = await cli(['memory', 'list']);
  assertSuccess(empty, 'memory list (empty)');
  assert.match(empty.stdout, /（没有记忆）/);

  const added = await cli(['memory', 'add', '用户喜欢抹茶拿铁', '--kind', 'preference', '--importance', '0.9']);
  assertSuccess(added, 'memory add');
  assert.match(added.stdout, /已保存：/);
  const id = /已保存：([0-9a-f-]{36})/.exec(added.stdout)?.[1];
  assert.ok(id, `could not parse memory id from: ${added.stdout}`);

  const listed = await cli(['memory', 'list']);
  assertSuccess(listed, 'memory list');
  assert.match(listed.stdout, new RegExp(id));
  assert.match(listed.stdout, /用户喜欢抹茶拿铁/);
  assert.match(listed.stdout, /\[preference\]/);

  const found = await cli(['memory', 'search', '抹茶']);
  assertSuccess(found, 'memory search');
  assert.match(found.stdout, /用户喜欢抹茶拿铁/);
  assert.match(found.stdout, /score=/);

  const forgotten = await cli(['memory', 'forget', id]);
  assertSuccess(forgotten, 'memory forget');
  assert.match(forgotten.stdout, new RegExp(`已删除记忆 ${id}`));

  const after = await cli(['memory', 'list']);
  assertSuccess(after, 'memory list (after forget)');
  assert.match(after.stdout, /（没有记忆）/);
});

test('cli: profile set / list / delete', async (t) => {
  const { cli } = await setup(t);
  const empty = await cli(['profile', 'list']);
  assertSuccess(empty, 'profile list (empty)');
  assert.match(empty.stdout, /（用户档案为空/);

  const set = await cli(['profile', 'set', '昵称', '小王', '--importance', '0.8']);
  assertSuccess(set, 'profile set');
  assert.match(set.stdout, /已更新档案 昵称/);

  const listed = await cli(['profile', 'list']);
  assertSuccess(listed, 'profile list');
  assert.match(listed.stdout, /昵称: 小王/);

  const deleted = await cli(['profile', 'delete', '昵称']);
  assertSuccess(deleted, 'profile delete');
  assert.match(deleted.stdout, /已删除档案字段 昵称/);

  const after = await cli(['profile', 'list']);
  assertSuccess(after, 'profile list (after delete)');
  assert.match(after.stdout, /（用户档案为空/);
});

test('cli: ask produces a real streamed answer from the mock LLM', async (t) => {
  const { cli, llm } = await setup(t);
  const plain = await cli(['ask', 'CLI-ASK-MARKER 你好']);
  assertSuccess(plain, 'ask');
  assert.match(plain.stdout, /CLI 回答成功：你好，这是本地 mock 模型的回复。/);
  assert.doesNotMatch(plain.stderr, /错误：/);
  assert.ok(llm.requests.some((r) => r.stream === true), 'expected a streaming chat completion request');
  assert.equal(llm.requests.filter((r) => (r.messages?.[0]?.content || '').includes('长期记忆整理器')).length, 0,
    'autoExtract:false should avoid extraction calls');

  const json = await cli(['ask', 'CLI-ASK-MARKER 你好', '--json']);
  assertSuccess(json, 'ask --json');
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.answer, 'CLI 回答成功：你好，这是本地 mock 模型的回复。');
  assert.match(parsed.sessionId, /^[0-9a-f-]{36}$/);
  assert.ok(parsed.usage && typeof parsed.usage.totalTokens === 'number');
});

test('cli: ask executes a tool call with --yes and writes inside the temp workspace', async (t) => {
  const { cli, workspace } = await setup(t);
  const res = await cli(['ask', 'CLI-ASK-WRITE 请写文件', '--yes']);
  assertSuccess(res, 'ask --yes (tool call)');
  assert.match(res.stderr, /调用工具 fs_write/);
  assert.match(res.stderr, /✓ fs_write 完成/);
  assert.match(res.stdout, /CLI 文件写入完成。/);
  assert.equal(fs.readFileSync(path.join(workspace, 'cli-note.txt'), 'utf8'), 'hello from cli');

  const time = await cli(['ask', 'CLI-ASK-TIME 现在几点', '--yes']);
  assertSuccess(time, 'ask --yes (read-only tool)');
  assert.match(time.stderr, /调用工具 time_now/);
  assert.match(time.stdout, /CLI 时间工具完成。/);
});

test('cli: sessions list / show display the session created by ask', async (t) => {
  const { cli } = await setup(t);
  const asked = await cli(['ask', 'CLI-ASK-MARKER 会话持久化测试', '--json']);
  assertSuccess(asked, 'ask --json');
  const { sessionId } = JSON.parse(asked.stdout);

  const list = await cli(['sessions', 'list']);
  assertSuccess(list, 'sessions list');
  assert.match(list.stdout, new RegExp(sessionId));
  assert.match(list.stdout, /会话持久化测试/);

  const show = await cli(['sessions', 'show', sessionId]);
  assertSuccess(show, 'sessions show');
  assert.match(show.stdout, new RegExp(`会话 ${sessionId}`));
  assert.match(show.stdout, /你: CLI-ASK-MARKER 会话持久化测试/);
  assert.match(show.stdout, /SPA: CLI 回答成功/);
});

test('cli: doctor reports a healthy mock provider', async (t) => {
  const { cli } = await setup(t);
  const res = await cli(['doctor']);
  assertSuccess(res, 'doctor');
  assert.match(res.stdout, /\[ OK \] Node\.js/);
  assert.match(res.stdout, /\[ OK \] SQLite \/ 记忆库/);
  assert.match(res.stdout, /\[ OK \] 模型连接（cli-mock）/);
  assert.match(res.stdout, /自检完成：一切就绪。/);
});

test('cli: chat accepts piped stdin in non-interactive mode', async (t) => {
  const { cli } = await setup(t);
  const res = await cli(['chat'], { stdin: 'CLI-ASK-MARKER 管道输入\n' });
  assertSuccess(res, 'chat (piped stdin)');
  assert.match(res.stdout, /CLI 回答成功：你好，这是本地 mock 模型的回复。/);
});

test('cli: boolean flags placed before the question do not swallow it', async (t) => {
  const { cli, workspace } = await setup(t);

  const json = await cli(['ask', '--json', 'CLI-ASK-MARKER 你好']);
  assertSuccess(json, 'ask --json <question>');
  assert.equal(JSON.parse(json.stdout).answer, 'CLI 回答成功：你好，这是本地 mock 模型的回复。');

  const write = await cli(['ask', '--json', '--yes', 'CLI-ASK-WRITE 请写文件']);
  assertSuccess(write, 'ask --json --yes <question>');
  assert.match(JSON.parse(write.stdout).answer, /CLI 文件写入完成/);
  assert.equal(fs.readFileSync(path.join(workspace, 'cli-note.txt'), 'utf8'), 'hello from cli');
});

test('cli: approval formatter shows full short args and warns explicitly on long args', () => {
  const short = { path: 'a.txt', content: 'hello from cli' };
  const shortText = formatApprovalArgs(short);
  assert.equal(shortText, JSON.stringify(short, null, 2));
  assert.doesNotMatch(shortText, /参数已截断/);
  const shortSummary = approvalSummary({ tool: 'fs_write', args: short, risk: 'write' });
  assert.match(shortSummary, /"content": "hello from cli"/);
  assert.match(shortSummary, /允许执行？\[y\/N\]/);
  assert.doesNotMatch(shortSummary, /参数已截断/);

  // Compact fallback when pretty JSON exceeds the cap but compact JSON fits.
  const manyKeys = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]));
  const pretty = JSON.stringify(manyKeys, null, 2);
  const compact = JSON.stringify(manyKeys);
  const cap = Math.floor((pretty.length + compact.length) / 2);
  assert.ok(pretty.length > cap && compact.length <= cap);
  const compactText = formatApprovalArgs(manyKeys, { maxChars: cap });
  assert.equal(compactText, compact);
  assert.doesNotMatch(compactText, /参数已截断/);

  const long = { command: 'x'.repeat(12000) };
  const longCompact = JSON.stringify(long);
  const longText = formatApprovalArgs(long);
  const longCap = 8000;
  assert.equal(longText.slice(0, longCap), longCompact.slice(0, longCap));
  assert.match(longText, /参数已截断/);
  assert.match(longText, new RegExp(`总长度 ${longCompact.length} 字符`));
  assert.match(longText, new RegExp(`未显示 ${longCompact.length - longCap} 字符`));
  assert.match(longText, /输入 y\/yes 表示同时批准未显示的内容/);
  const longSummary = approvalSummary({ tool: 'shell_exec', args: long, risk: 'exec' });
  assert.match(longSummary, /\[审批\] 工具 shell_exec · 风险 exec/);
  assert.match(longSummary, /未显示/);
  assert.match(longSummary, /允许执行？\[y\/N\]/);
});

test('cli: ingest indexes outside-workspace files without granting global tool approval', async (t) => {
  const { cli, root } = await setup(t, { tools: { approval: 'deny' } });
  const docsDir = path.join(root, 'outside-docs');
  fs.mkdirSync(docsDir, { recursive: true });
  const doc = path.join(docsDir, 'note.txt');
  fs.writeFileSync(doc, 'SPA 摄入测试文档内容：用户喜欢乌龙茶。\n', 'utf8');

  const res = await cli(['ingest', doc]);
  assertSuccess(res, 'ingest');
  assert.match(res.stdout, /已索引/);
  const list = await cli(['memory', 'list']);
  assertSuccess(list, 'memory list after ingest');
  assert.match(list.stdout, /SPA 摄入测试文档内容/);
});
