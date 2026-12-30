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
