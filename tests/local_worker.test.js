import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LocalOpenAIAdapter } from '../src/agents/local.js';
import { createAgentRegistry } from '../src/agents/index.js';

async function startMock(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString('utf8');
    let body = null;
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    requests.push(body);
    const reply = await handler(body, requests.length - 1);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, requests, baseUrl: `http://127.0.0.1:${port}/v1` };
}

const chat = (message, usage = { prompt_tokens: 10, completion_tokens: 5 }) => ({
  choices: [{ message, finish_reason: Array.isArray(message.tool_calls) && message.tool_calls.length ? 'tool_calls' : 'stop' }],
  usage,
});

test('local worker adapter is opt-in in the agent registry', () => {
  const off = createAgentRegistry({
    config: { agents: { dsh: { enabled: false }, local: { enabled: false } } },
    env: {},
  });
  assert.equal(off.has('local'), false);
  const on = createAgentRegistry({
    config: { agents: { dsh: { enabled: false }, local: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1' } } },
    env: {},
  });
  assert.equal(on.has('local'), true);
  const desc = on.get('local').describe();
  assert.equal(desc.kind, 'local-openai');
  assert.equal(desc.available, true);
  assert.equal(desc.maxOutputTokens, 16384);
});

test('local worker runs a bounded tool loop and writes inside the workspace', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mock = await startMock(async (body, idx) => {
    if (idx === 0) {
      return chat({
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_write',
          type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: 'out.txt', content: 'hello from local worker' }) },
        }],
      });
    }
    assert.equal(body.messages.at(-1).role, 'tool');
    const toolResult = JSON.parse(body.messages.at(-1).content);
    assert.equal(toolResult.ok, true);
    return chat({ role: 'assistant', content: '已完成 out.txt' }, { prompt_tokens: 20, completion_tokens: 8 });
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const adapter = new LocalOpenAIAdapter({
    config: {
      enabled: true,
      baseUrl: mock.baseUrl,
      model: 'mock-local',
      maxSteps: 4,
      tokenBudget: 1000,
      timeoutMs: 5000,
    },
    env: {},
  });
  const events = [];
  const result = await adapter.run({ input: '写一个文件', cwd: dir, onEvent: (e) => events.push(e) });
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, '已完成 out.txt');
  assert.equal(result.steps, 2);
  assert.equal(result.provider, 'local');
  assert.equal(result.model, 'mock-local');
  assert.equal(result.usage.totalTokens, 15 + 28);
  assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'hello from local worker');
  assert.ok(events.some((e) => e.type === 'local_step' && e.step === 1));
  const toolNames = mock.requests[0].tools.map((t) => t.function.name);
  assert.deepEqual(toolNames, ['read_file', 'list_files', 'write_file', 'run_command']);
});

test('local worker enforces read-only mode and workspace boundaries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-ro-'));
  const outside = path.join(path.dirname(dir), `outside-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(outside, 'secret-outside', 'utf8');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  });
  const mock = await startMock(async (body, idx) => {
    if (idx === 0) {
      assert.deepEqual(body.tools.map((t) => t.function.name), ['read_file', 'list_files']);
      return chat({
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'x.txt', content: 'x' }) } },
          { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: outside }) } },
        ],
      });
    }
    const toolMessages = body.messages.filter((m) => m.role === 'tool');
    assert.ok(toolMessages.some((m) => JSON.parse(m.content).error));
    return chat({ role: 'assistant', content: '只读检查完成' }, { prompt_tokens: 5, completion_tokens: 2 });
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const adapter = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, permissions: 'read', maxSteps: 3, timeoutMs: 5000 },
    env: {},
  });
  const result = await adapter.run({ input: '检查', cwd: dir });
  assert.equal(result.status, 'completed');
  assert.equal(fs.existsSync(path.join(dir, 'x.txt')), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'secret-outside');
});

test('local worker stops on token budget and max steps', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let endless = true;
  const mock = await startMock(async () => {
    if (endless) {
      return chat({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'list_files', arguments: '{}' } }],
      }, { prompt_tokens: 60, completion_tokens: 20 });
    }
    return chat({ role: 'assistant', content: 'ok' });
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const limited = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, maxSteps: 5, tokenBudget: 100, timeoutMs: 5000 },
    env: {},
  });
  const budgetResult = await limited.run({ input: '循环', cwd: dir });
  assert.equal(budgetResult.status, 'failed');
  assert.equal(budgetResult.reason, 'budget_exceeded');
  const stepLimited = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, maxSteps: 1, tokenBudget: 100000, timeoutMs: 5000 },
    env: {},
  });
  const stepResult = await stepLimited.run({ input: '一步', cwd: dir });
  assert.equal(stepResult.status, 'failed');
  assert.equal(stepResult.reason, 'max_steps');
  assert.equal(stepResult.steps, 1);
});

async function startRawMock(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString('utf8');
    let body = null;
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    const record = { body, headers: req.headers };
    requests.push(record);
    await handler({ req, res, body, index: requests.length - 1 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, requests, baseUrl: `http://127.0.0.1:${port}/v1` };
}

function sendSSE(res, chunks, headers = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers });
  for (const item of chunks) {
    res.write(`data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`);
  }
  res.end();
}

function sendJSON(res, payload, status = 200, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

test('local worker streams SSE responses and records timings and detailed usage', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timings = { ttft_ms: 12.5, prefill_tok_s: 900, decode_tok_s: 42 };
  const mock = await startRawMock(async ({ res }) => {
    sendSSE(res, [
      { choices: [{ delta: { reasoning_content: '先想一下' }, finish_reason: null }] },
      { choices: [{ delta: { content: '你好，' }, finish_reason: null }] },
      { choices: [{ delta: { content: '世界' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 9,
          total_tokens: 29,
          prompt_tokens_details: { cached_tokens: 6 },
          completion_tokens_details: { reasoning_tokens: 4 },
        },
      },
      '[DONE]',
    ], { 'x-muse-inference-timings': JSON.stringify(timings) });
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const events = [];
  const adapter = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, model: 'mock-stream', timeoutMs: 5000 },
    env: {},
  });
  const result = await adapter.run({ input: '你好', cwd: dir, onEvent: (e) => events.push(e) });
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, '你好，世界');
  assert.equal(result.usage.inputTokens, 20);
  assert.equal(result.usage.outputTokens, 9);
  assert.equal(result.usage.totalTokens, 29);
  assert.equal(result.usage.reasoningTokens, 4);
  assert.equal(result.usage.cachedTokens, 6);
  assert.equal(typeof result.durationMs, 'number');
  const req = mock.requests[0];
  assert.equal(req.body.stream, true);
  assert.deepEqual(req.body.stream_options, { include_usage: true });
  assert.equal(req.headers['x-muse-inference-timings'], '1');
  const step = events.find((e) => e.type === 'local_step');
  assert.equal(step.timings.ttft_ms, 12.5);
  assert.equal(step.stepUsage.reasoningTokens, 4);
  assert.equal(step.finishReason, 'stop');
  assert.ok(step.durationMs >= 0);
  assert.equal(step.reasoningChars, 4);
});

test('local worker accumulates streamed tool-call deltas', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-sse-tool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const args = JSON.stringify({ path: 'stream.txt', content: 'streamed-body' });
  const mock = await startRawMock(async ({ res, body, index }) => {
    if (index === 0) {
      assert.equal(body.stream, true);
      sendSSE(res, [
        {
          choices: [{
            delta: { tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: 'write_file', arguments: '' } }] },
            finish_reason: null,
          }],
        },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 10) } }] }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(10) } }] }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 } },
        '[DONE]',
      ]);
      return;
    }
    assert.equal(body.messages.at(-1).role, 'tool');
    assert.equal(JSON.parse(body.messages.at(-1).content).ok, true);
    sendSSE(res, [
      { choices: [{ delta: { content: '写好了' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 21, completion_tokens: 3, total_tokens: 24 } },
      '[DONE]',
    ]);
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const adapter = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, timeoutMs: 5000 },
    env: {},
  });
  const result = await adapter.run({ input: '写文件', cwd: dir });
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, '写好了');
  assert.equal(result.steps, 2);
  assert.equal(result.usage.totalTokens, 39);
  assert.equal(fs.readFileSync(path.join(dir, 'stream.txt'), 'utf8'), 'streamed-body');
});

test('local worker retries transient 429/5xx responses and reports permanent HTTP errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mock = await startRawMock(async ({ res, index }) => {
    if (index === 0) {
      sendJSON(res, { error: 'busy' }, 429, { 'retry-after': '0' });
      return;
    }
    if (index === 1) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('boom');
      return;
    }
    sendJSON(res, chat({ role: 'assistant', content: 'retried-ok' }));
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const events = [];
  const adapter = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, maxRetries: 2, retryBaseDelayMs: 1, timeoutMs: 5000 },
    env: {},
  });
  const result = await adapter.run({ input: '试重试', cwd: dir, onEvent: (e) => events.push(e) });
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, 'retried-ok');
  assert.equal(mock.requests.length, 3);
  const retries = events.filter((e) => e.type === 'local_retry');
  assert.deepEqual(retries.map((e) => e.status), [429, 500]);
  assert.equal(retries[0].delayMs, 0);
  assert.ok(retries[1].delayMs >= 1);

  const bad = await startRawMock(async ({ res }) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('down');
  });
  t.after(() => new Promise((resolve) => bad.server.close(resolve)));
  const failing = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: bad.baseUrl, maxRetries: 1, retryBaseDelayMs: 1, timeoutMs: 5000 },
    env: {},
  });
  const failed = await failing.run({ input: '失败', cwd: dir });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'http_error');
  assert.match(failed.error, /HTTP 503/);
  assert.equal(bad.requests.length, 2);
});

test('local worker queues concurrent runs per endpoint', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const mock = await startRawMock(async ({ res }) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await gate;
    active -= 1;
    sendJSON(res, chat({ role: 'assistant', content: 'ok' }));
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const adapter = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, maxConcurrent: 1, maxRetries: 0, timeoutMs: 5000 },
    env: {},
  });
  const p1 = adapter.run({ input: 'one', cwd: dir });
  const p2 = adapter.run({ input: 'two', cwd: dir });
  const deadline = Date.now() + 2000;
  while (mock.requests.length < 1 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(mock.requests.length, 1);
  assert.equal(active, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 'completed');
  assert.equal(r2.status, 'completed');
  assert.equal(mock.requests.length, 2);
  assert.equal(maxActive, 1);
});

test('local worker runs read-only tools in parallel, caches reads, and invalidates cache on writes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\nline2', 'utf8');
  const mock = await startRawMock(async ({ res, body, index }) => {
    if (index === 0) {
      sendJSON(res, chat({
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'r1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } },
          { id: 'r2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } },
        ],
      }));
      return;
    }
    if (index === 1) {
      const toolMessages = body.messages.filter((m) => m.role === 'tool');
      assert.deepEqual(toolMessages.slice(-2).map((m) => m.tool_call_id), ['r1', 'r2']);
      assert.match(toolMessages.at(-1).content, /line1/);
      sendJSON(res, chat({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'r3', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } }],
      }));
      return;
    }
    if (index === 2) {
      assert.match(body.messages.at(-1).content, /line1/);
      sendJSON(res, chat({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'w1', type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'changed' }) },
        }],
      }));
      return;
    }
    if (index === 3) {
      assert.equal(JSON.parse(body.messages.at(-1).content).ok, true);
      sendJSON(res, chat({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'r4', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } }],
      }));
      return;
    }
    assert.match(body.messages.at(-1).content, /changed/);
    sendJSON(res, chat({ role: 'assistant', content: 'done' }));
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const adapter = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, maxSteps: 8, tokenBudget: 100000, timeoutMs: 5000 },
    env: {},
  });
  const origExecute = adapter._executeTool.bind(adapter);
  let activeReads = 0;
  let maxReads = 0;
  adapter._executeTool = async (name, args, ctx) => {
    if (name === 'read_file') {
      activeReads += 1;
      maxReads = Math.max(maxReads, activeReads);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeReads -= 1;
    }
    return origExecute(name, args, ctx);
  };
  const events = [];
  const result = await adapter.run({ input: '缓存测试', cwd: dir, onEvent: (e) => events.push(e) });
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, 'done');
  assert.equal(maxReads, 2);
  const toolEvents = events.filter((e) => e.type === 'agent_tool_result');
  assert.deepEqual(toolEvents.map((e) => e.callId), ['r1', 'r2', 'r3', 'w1', 'r4']);
  assert.equal(Boolean(toolEvents[2].cached), true);
  assert.notEqual(Boolean(toolEvents[0].cached), true);
  assert.notEqual(Boolean(toolEvents[4].cached), true);
});

test('local worker marks length-truncated output and keeps final answers over budget', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-local-worker-trunc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mock = await startRawMock(async ({ res, index }) => {
    if (index === 0) {
      sendJSON(res, {
        choices: [{ message: { role: 'assistant', content: '半截答案' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      });
      return;
    }
    sendJSON(res, {
      choices: [{ message: { role: 'assistant', content: '完整答案' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
    });
  });
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const adapter = new LocalOpenAIAdapter({
    config: { enabled: true, baseUrl: mock.baseUrl, tokenBudget: 10, timeoutMs: 5000 },
    env: {},
  });
  const truncatedResult = await adapter.run({ input: '截断', cwd: dir });
  assert.equal(truncatedResult.status, 'truncated');
  assert.equal(truncatedResult.truncated, true);
  assert.equal(truncatedResult.reason, 'length');
  assert.equal(truncatedResult.summary, '半截答案');
  assert.equal(truncatedResult.costUsd, null);
  const okResult = await adapter.run({ input: '超预算但成功', cwd: dir });
  assert.equal(okResult.status, 'completed');
  assert.equal(okResult.summary, '完整答案');
  assert.equal(okResult.usage.totalTokens, 13);
});
