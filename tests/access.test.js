/**
 * Conversation permission modes: Default Access vs Full Access.
 * Covers persistence, hard-policy precedence, Agent/delegator propagation,
 * the HTTP API + SSE flow, and the CLI `sessions access` command.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import { startServer } from '../src/server/index.js';
import { MemoryStore } from '../src/memory/index.js';
import { createEmbedder } from '../src/memory/embeddings.js';
import { ensureHome, loadConfig } from '../src/config.js';
import { ToolRegistry, createBuiltinTools } from '../src/tools/index.js';
import { Agent } from '../src/core/agent.js';
import { delegateTask } from '../src/core/delegator.js';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `spa-access-${prefix}-`));

/* ------------------------------------------------------------------ memory */

test('access: session access defaults to default, persists full, and migrates legacy DBs', async (t) => {
  const dir = tmp('mem');
  const dbPath = path.join(dir, 'spa.db');
  let store = new MemoryStore({ dbPath });
  t.after(() => {
    try { store?.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await store.init();

  const s1 = store.createSession({ title: '默认' });
  assert.equal(s1.access, 'default');
  const s2 = store.createSession({ title: '完全', access: 'full' });
  assert.equal(s2.access, 'full');
  assert.equal(store.getSession(s1.id).access, 'default');
  assert.equal(store.getSession(s2.id).access, 'full');

  assert.equal(store.updateSession(s1.id, { access: 'full' }).access, 'full');
  // Invalid values are ignored instead of corrupting the stored mode.
  assert.equal(store.updateSession(s1.id, { access: 'root' }).access, 'full');
  // A title-only update preserves access.
  assert.equal(store.updateSession(s2.id, { title: '改名' }).access, 'full');
  const listed = store.listSessions({ limit: 10 });
  assert.equal(listed.find((s) => s.id === s1.id).access, 'full');
  assert.equal(listed.find((s) => s.id === s2.id).access, 'full');
  store.close();

  // Simulate a legacy database created before the access column existed.
  const raw = new DatabaseSync(dbPath);
  raw.exec('ALTER TABLE sessions DROP COLUMN access');
  raw.close();
  store = new MemoryStore({ dbPath });
  await store.init();
  const cols = store.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  assert.ok(cols.includes('access'));
  assert.equal(store.getSession(s1.id).access, 'default');
  assert.equal(store.getSession(s2.id).access, 'default');
  assert.equal(store.createSession({ title: '新' }).access, 'default');
});

/* ------------------------------------------------------------------- tools */

test('access: full access auto-approves in-conversation prompts but never overrides hard policy', async (t) => {
  const workspace = tmp('tools');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const audit = [];
  const memory = { audit: (entry) => audit.push(entry) };
  const baseTools = { approval: 'ask', allow: [], deny: [], timeoutMs: 10000, maxOutputChars: 12000 };
  const makeRegistry = (toolsConfig) => {
    const config = { tools: { ...baseTools, ...toolsConfig } };
    const registry = new ToolRegistry({ config, workspace, memory });
    registry.registerMany(createBuiltinTools({ workspace, memory, config }));
    return registry;
  };

  const registry = makeRegistry({});
  // Default access: write needs an approver; without one it is denied.
  const denied = await registry.execute('fs_write', { path: 'a.txt', content: 'x' }, { sessionId: 's-default' });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /denied|approval/i);
  assert.equal(fs.existsSync(path.join(workspace, 'a.txt')), false);

  // Full access on this call: runs without any approver.
  let asked = 0;
  const full = await registry.execute('fs_write', { path: 'a.txt', content: 'full access' }, {
    sessionId: 's-full',
    access: 'full',
    onApproval: async () => { asked += 1; return false; },
  });
  assert.equal(full.ok, true);
  assert.equal(asked, 0);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'full access');
  const fullAudit = audit.find((e) => e.sessionId === 's-full');
  assert.equal(fullAudit.type, 'approval_decision');
  assert.deepEqual(fullAudit.data, { tool: 'fs_write', risk: 'write', decision: 'allow', reason: 'access:full', mode: 'ask' });

  // Full access is per conversation: a following default call still needs approval.
  const afterDefault = await registry.execute('fs_write', { path: 'b.txt', content: 'x' }, { sessionId: 's-default-2' });
  assert.equal(afterDefault.ok, false);
  assert.equal(fs.existsSync(path.join(workspace, 'b.txt')), false);

  // Full access does not bypass the deny list.
  const denyList = makeRegistry({ deny: ['fs_write'] });
  const denyListRes = await denyList.execute('fs_write', { path: 'c.txt', content: 'x' }, { sessionId: 's-deny-list', access: 'full' });
  assert.equal(denyListRes.ok, false);
  assert.match(denyListRes.error, /deny list/);
  assert.equal(fs.existsSync(path.join(workspace, 'c.txt')), false);

  // Full access does not bypass denyRules.
  const ruleReg = makeRegistry({ denyRules: [{ id: 'no-write', tool: 'fs_write' }] });
  const ruleRes = await ruleReg.execute('fs_write', { path: 'd.txt', content: 'x' }, { sessionId: 's-rule', access: 'full' });
  assert.equal(ruleRes.ok, false);
  assert.equal(fs.existsSync(path.join(workspace, 'd.txt')), false);

  // Full access does not bypass approval mode 'deny' (hard policy).
  const denyMode = makeRegistry({ approval: 'deny' });
  const denyModeRes = await denyMode.execute('fs_write', { path: 'e.txt', content: 'x' }, { sessionId: 's-deny-mode', access: 'full' });
  assert.equal(denyModeRes.ok, false);
  assert.match(denyModeRes.error, /approval mode: deny/);
  assert.equal(fs.existsSync(path.join(workspace, 'e.txt')), false);

  // preToolUse deny hook still blocks in full access...
  const hookDeny = makeRegistry({ hooks: { preToolUse: [{ id: 'block', tool: 'fs_write', action: 'deny', reason: 'blocked by hook' }] } });
  const hookDenyRes = await hookDeny.execute('fs_write', { path: 'f.txt', content: 'x' }, { sessionId: 's-hook-deny', access: 'full' });
  assert.equal(hookDenyRes.ok, false);
  assert.match(hookDenyRes.error, /blocked by hook/);
  assert.equal(fs.existsSync(path.join(workspace, 'f.txt')), false);

  // ...while a preToolUse 'ask' hook is still satisfied by full access.
  const hookAsk = makeRegistry({ hooks: { preToolUse: [{ id: 'ask', tool: 'fs_write', action: 'ask', reason: 'confirm' }] } });
  assert.equal((await hookAsk.execute('fs_write', { path: 'g.txt', content: 'x' }, { sessionId: 's-hook-default' })).ok, false);
  const hookFull = await hookAsk.execute('fs_write', { path: 'g.txt', content: 'x' }, { sessionId: 's-hook-full', access: 'full' });
  assert.equal(hookFull.ok, true);
  assert.equal(fs.readFileSync(path.join(workspace, 'g.txt'), 'utf8'), 'x');

  // Workspace boundaries and path validation are untouched by full access.
  const escaped = await registry.execute('fs_write', { path: '../escape.txt', content: 'x' }, { sessionId: 's-escape', access: 'full' });
  assert.equal(escaped.ok, false);
  assert.equal(fs.existsSync(path.join(path.dirname(workspace), 'escape.txt')), false);
});

/* ------------------------------------------------------- Agent + delegator */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const textEvents = (text) => [
  { type: 'text-delta', text },
  { type: 'usage', inputTokens: 10, outputTokens: 5 },
  { type: 'done', finishReason: 'stop' },
];

function toolCallEvents(name, args) {
  return [
    { type: 'tool-call', id: 'call_access', name, arguments: JSON.stringify(args) },
    { type: 'done', finishReason: 'tool_calls' },
  ];
}

function mockProvider(handler) {
  const requests = [];
  return {
    name: 'mock',
    model: 'mock-model',
    requests,
    async *chatStream(req) {
      requests.push(req);
      const step = await handler(req, requests.length - 1);
      if (!step) return;
      await sleep(0);
      for (const ev of step) yield ev;
    },
  };
}

async function setupAgent(t, providerHandler) {
  const home = tmp('agent');
  const workspace = path.join(home, 'workspace');
  ensureHome(home);
  fs.mkdirSync(workspace, { recursive: true });
  const config = loadConfig({ home, env: {} });
  config.memory.autoExtract = false;
  config.agent.workspace = workspace;
  config.tools.workspace = workspace;
  config.tools.approval = 'ask';
  const embedder = createEmbedder(config.embedding, { env: {} });
  const memory = new MemoryStore({ dbPath: config.dbPath, embedder, config });
  await memory.init();
  const registry = new ToolRegistry({ config, workspace, memory });
  registry.registerMany(createBuiltinTools({ workspace, memory, config }));
  const provider = mockProvider(providerHandler);
  t.after(() => {
    try { memory.close(); } catch { /* ignore */ }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { config, workspace, memory, registry, provider };
}

function accessTestHandler(req) {
  const messages = req.messages ?? [];
  const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
  const lastUser = String(messages[lastUserIdx]?.content ?? '');
  const afterUser = messages.slice(lastUserIdx + 1);
  const hasToolResult = afterUser.some((m) => m.role === 'tool');
  if (lastUser.includes('direct-write')) {
    if (!hasToolResult) return toolCallEvents('fs_write', { path: 'direct.txt', content: 'from agent' });
    return textEvents('已写入 direct.txt。');
  }
  if (lastUser.includes('write-full')) {
    if (!hasToolResult) return toolCallEvents('fs_write', { path: 'worker-full.txt', content: 'from worker' });
    return textEvents('已写入。');
  }
  if (lastUser.includes('write-default')) {
    if (!hasToolResult) return toolCallEvents('fs_write', { path: 'worker-default.txt', content: 'from worker' });
    return textEvents('已写入。');
  }
  return textEvents('完成');
}

test('access: Agent reads the persisted session access on each run', async (t) => {
  const { config, workspace, memory, registry, provider } = await setupAgent(t, accessTestHandler);
  const agent = new Agent({ memory, provider, registry, config, workspace, agentName: 'Test Agent' });

  const session = memory.createSession({ title: '完全权限会话', access: 'full' });
  const events = [];
  let approvals = 0;
  const result = await agent.run({
    sessionId: session.id,
    input: 'direct-write',
    onEvent: (ev) => events.push(ev),
    onApproval: async () => { approvals += 1; return false; },
  });
  assert.equal(approvals, 0);
  assert.equal(events.some((e) => e.type === 'approval_request'), false);
  assert.equal(events.some((e) => e.type === 'tool_result' && e.name === 'fs_write' && e.ok === true), true);
  assert.equal(result.answer, '已写入 direct.txt。');
  assert.equal(fs.readFileSync(path.join(workspace, 'direct.txt'), 'utf8'), 'from agent');

  // Switching the same session back to Default Access restores the approval prompt.
  memory.updateSession(session.id, { access: 'default' });
  fs.rmSync(path.join(workspace, 'direct.txt'));
  let deniedApprovals = 0;
  let error = null;
  try {
    await agent.run({
      sessionId: session.id,
      input: 'direct-write',
      onApproval: async () => { deniedApprovals += 1; return false; },
    });
  } catch (err) {
    error = err;
  }
  assert.ok(deniedApprovals >= 1);
  assert.equal(fs.existsSync(path.join(workspace, 'direct.txt')), false);
  assert.ok(error, 'a denied required write should fail the run');
  assert.equal(error.code, 'TASK_UNVERIFIED');
});

test('access: delegated workers inherit the parent conversation access', async (t) => {
  const { config, workspace, memory, registry, provider } = await setupAgent(t, accessTestHandler);
  let approvals = 0;
  const parentAgent = {
    memory,
    registry,
    config,
    workspace,
    provider,
    onApproval: async () => { approvals += 1; return false; },
  };

  // Full Access parent → worker session is full and writes without approval.
  const fullParent = memory.createSession({ title: 'full parent', access: 'full' });
  const fullResult = await delegateTask({ parentAgent, parentSessionId: fullParent.id, input: 'write-full', allowedTools: ['fs_write'] });
  assert.equal(approvals, 0);
  assert.equal(memory.getSession(fullResult.workerSessionId).access, 'full');
  assert.equal(fullResult.summary, '已写入。');
  assert.equal(fs.readFileSync(path.join(workspace, 'worker-full.txt'), 'utf8'), 'from worker');

  // Default Access parent → worker session stays default and its write still asks.
  const defaultParent = memory.createSession({ title: 'default parent' });
  let workerError = null;
  try {
    await delegateTask({ parentAgent, parentSessionId: defaultParent.id, input: 'write-default', allowedTools: ['fs_write'] });
  } catch (err) {
    workerError = err;
  }
  assert.ok(workerError, 'default-access worker write should require approval and fail when denied');
  assert.ok(approvals >= 1);
  assert.equal(fs.existsSync(path.join(workspace, 'worker-default.txt')), false);
  const workerSessions = memory.listSessions({ limit: 10 }).filter((s) => s.title === 'Worker: write-default');
  assert.equal(workerSessions.length, 1);
  assert.equal(workerSessions[0].access, 'default');
});

/* ------------------------------------------------------------------ server */

function sendChunk(res, obj) {
  if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function startSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

function textReply(res, text) {
  startSse(res);
  sendChunk(res, { choices: [{ index: 0, delta: { content: text } }] });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sendChunk(res, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  res.end('data: [DONE]\n\n');
}

function toolReply(res, { id = 'call_mock', name, args }) {
  startSse(res);
  sendChunk(res, {
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }],
  });
  sendChunk(res, {
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }],
  });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  sendChunk(res, { choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } });
  res.end('data: [DONE]\n\n');
}

function createMockLlm() {
  const server = http.createServer((req, res) => {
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
      if (system.includes('长期记忆整理器')) return textReply(res, '{"memories":[],"profile":[]}');
      if (system.includes('对话压缩器')) return textReply(res, '摘要：测试对话。');
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
      const lastUser = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : '';
      const afterUser = messages.slice(lastUserIdx + 1);
      const hasToolResult = afterUser.some((m) => m.role === 'tool');
      if (lastUser.includes('write-file')) {
        if (!hasToolResult) return toolReply(res, { name: 'fs_write', args: { path: 'note.txt', content: 'hello' } });
        return textReply(res, '文件已写入。');
      }
      return textReply(res, `你是说：${lastUser}`);
    });
  });
  return {
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

async function setupServer(t, configPatch = {}) {
  const home = tmp('home');
  const workspace = tmp('work');
  const llm = createMockLlm();
  const llmUrl = await llm.listen();
  const config = {
    provider: 'mock',
    providers: {
      mock: { type: 'openai-compatible', baseUrl: `${llmUrl}/v1`, model: 'mock-1', apiKey: '' },
    },
    embedding: { provider: 'hashed' },
    memory: { autoExtract: false },
    tools: { approval: 'ask' },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
    ...configPatch,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  const app = await startServer({ home, port: 0, silent: true, approvalTimeoutMs: 8000 });
  t.after(async () => {
    try { await app.close(); } catch { /* ignore */ }
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  return { app, llm, home, workspace };
}

async function readSse(response, { onEvent } = {}) {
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
          if (!data) continue;
          const ev = JSON.parse(data);
          events.push(ev);
          if (onEvent) await onEvent(ev);
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return events;
}

test('access: session REST API exposes, validates and audits the conversation access mode', async (t) => {
  const { app } = await setupServer(t);
  const request = (method, pathname, body) => fetch(app.url + pathname, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const createdRes = await request('POST', '/api/sessions', { title: '权限会话' });
  assert.equal(createdRes.status, 200);
  const created = await createdRes.json();
  assert.equal(created.session.access, 'default');

  const fullRes = await request('POST', '/api/sessions', { title: '完全权限', access: 'full' });
  assert.equal(fullRes.status, 200);
  const full = await fullRes.json();
  assert.equal(full.session.access, 'full');

  const list = await (await request('GET', '/api/sessions')).json();
  assert.equal(list.sessions.find((s) => s.id === full.session.id).access, 'full');
  assert.equal(list.sessions.find((s) => s.id === created.session.id).access, 'default');
  const detail = await (await request('GET', `/api/sessions/${created.session.id}`)).json();
  assert.equal(detail.session.access, 'default');

  // PATCH switches access without touching the title.
  const patchedRes = await request('PATCH', `/api/sessions/${created.session.id}`, { access: 'full' });
  assert.equal(patchedRes.status, 200);
  const patched = await patchedRes.json();
  assert.equal(patched.session.access, 'full');
  assert.equal(patched.session.title, '权限会话');
  const renamed = await (await request('PATCH', `/api/sessions/${created.session.id}`, { title: '新名字' })).json();
  assert.equal(renamed.session.title, '新名字');
  assert.equal(renamed.session.access, 'full');
  const back = await (await request('PATCH', `/api/sessions/${created.session.id}`, { access: 'default' })).json();
  assert.equal(back.session.access, 'default');

  // Invalid values and empty patches are rejected.
  assert.equal((await request('POST', '/api/sessions', { access: 'root' })).status, 400);
  assert.equal((await request('PATCH', `/api/sessions/${created.session.id}`, { access: 'root' })).status, 400);
  assert.equal((await request('PATCH', `/api/sessions/${created.session.id}`, {})).status, 400);
  assert.equal((await request('PATCH', `/api/sessions/${created.session.id}`, { title: '   ', access: 'full' })).status, 400);
  assert.equal((await request('POST', '/api/chat', { message: 'hi', access: 'root' })).status, 400);
  assert.equal((await request('PATCH', '/api/sessions/nope', { access: 'full' })).status, 404);

  // Audit trail records both changes.
  const audit = await (await request('GET', `/api/audit?sessionId=${created.session.id}`)).json();
  const changes = audit.entries.filter((e) => e.type === 'session_access_changed');
  assert.deepEqual(changes.map((e) => `${e.data.from}->${e.data.to}`).sort(), ['default->full', 'full->default']);
});

test('access: Full Access chat runs non-read tools without approval; Default Access still asks', async (t) => {
  const { app, workspace } = await setupServer(t);
  const notePath = path.join(workspace, 'note.txt');
  const request = (method, pathname, body) => fetch(app.url + pathname, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // New conversation created through /api/chat with access: 'full' → tool runs without approval.
  const fullRes = await request('POST', '/api/chat', { message: '请 write-file 到 note.txt', access: 'full' });
  assert.equal(fullRes.status, 200);
  const fullEvents = await readSse(fullRes);
  const sessionEv = fullEvents.find((e) => e.type === 'session');
  assert.equal(sessionEv?.session?.access, 'full');
  assert.equal(fullEvents.some((e) => e.type === 'approval_request'), false);
  const fullTool = fullEvents.find((e) => e.type === 'tool_result');
  assert.equal(fullTool?.ok, true);
  assert.equal(fullTool?.name, 'fs_write');
  assert.equal(fullEvents.find((e) => e.type === 'done')?.answer, '文件已写入。');
  assert.equal(fs.readFileSync(notePath, 'utf8'), 'hello');
  const fullId = sessionEv.session.id;

  // Existing session switched to Default Access via /api/chat: tool prompts again.
  fs.rmSync(notePath);
  const defaultEvents = await readSse(await request('POST', '/api/chat', {
    sessionId: fullId,
    message: '请 write-file 到 note.txt',
    access: 'default',
  }), {
    onEvent: async (ev) => {
      if (ev.type === 'approval_request') {
        const r = await request('POST', `/api/approvals/${ev.approvalId}`, { decision: 'approve', runId: ev.runId });
        assert.equal(r.status, 200);
      }
    },
  });
  assert.equal(defaultEvents.find((e) => e.type === 'session')?.session?.access, 'default');
  assert.equal(defaultEvents.some((e) => e.type === 'approval_request'), true);
  assert.equal(defaultEvents.find((e) => e.type === 'done')?.answer, '文件已写入。');
  assert.equal((await (await request('GET', `/api/sessions/${fullId}`)).json()).session.access, 'default');

  // Existing Default Access session upgraded to Full Access via /api/chat: no approval prompt.
  fs.rmSync(notePath);
  const upgradedEvents = await readSse(await request('POST', '/api/chat', {
    sessionId: fullId,
    message: '请 write-file 到 note.txt',
    access: 'full',
  }));
  assert.equal(upgradedEvents.find((e) => e.type === 'session')?.session?.access, 'full');
  assert.equal(upgradedEvents.some((e) => e.type === 'approval_request'), false);
  assert.equal(upgradedEvents.find((e) => e.type === 'done')?.answer, '文件已写入。');
  assert.equal(fs.readFileSync(notePath, 'utf8'), 'hello');

  // Audit trail captures the automatic allow decision and the mode changes.
  const audit = await (await request('GET', `/api/audit?sessionId=${fullId}`)).json();
  assert.ok(audit.entries.some((e) => e.type === 'approval_decision' && e.data?.reason === 'access:full' && e.data?.tool === 'fs_write'));
  assert.ok(audit.entries.some((e) => e.type === 'session_access_changed' && e.data?.from === 'full' && e.data?.to === 'default'));
  assert.ok(audit.entries.some((e) => e.type === 'session_access_changed' && e.data?.from === 'default' && e.data?.to === 'full'));
});

/* --------------------------------------------------------------------- CLI */

function runCli(args, { home, timeoutMs = 30000 } = {}) {
  const cliPath = path.resolve(import.meta.dirname, '..', 'src', 'cli.js');
  return new Promise((resolve, reject) => {
    const env = { ...process.env, SPA_HOME: home, NO_COLOR: '1' };
    for (const key of ['SPA_PROVIDER', 'SPA_WORKSPACE', 'SPA_DEBUG', 'SPA_SMOKE']) delete env[key];
    const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') });
    });
  });
}

test('access: CLI `sessions access` switches modes and `sessions show` reports them', async (t) => {
  const home = tmp('cli');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    provider: 'mock',
    providers: { mock: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'mock-1', apiKey: '' } },
    embedding: { provider: 'hashed' },
    memory: { autoExtract: false },
  }, null, 2));
  const config = loadConfig({ home, env: {} });
  const store = new MemoryStore({ dbPath: config.dbPath });
  await store.init();
  const session = store.createSession({ title: 'CLI 权限会话' });
  assert.equal(session.access, 'default');
  store.close();

  const before = await runCli(['sessions', 'show', session.id], { home });
  assert.equal(before.code, 0, before.stderr);
  assert.match(before.stdout, /默认权限（Default Access）/);

  const switched = await runCli(['sessions', 'access', session.id, 'full'], { home });
  assert.equal(switched.code, 0, switched.stderr);
  assert.match(switched.stdout, /完全权限（Full Access）/);

  const after = await runCli(['sessions', 'show', session.id], { home });
  assert.equal(after.code, 0, after.stderr);
  assert.match(after.stdout, /完全权限（Full Access）/);

  const bad = await runCli(['sessions', 'access', session.id, 'root'], { home });
  assert.notEqual(bad.code, 0);
  assert.match(`${bad.stdout}${bad.stderr}`, /default（默认权限）|full（完全权限）/);

  const list = await runCli(['sessions', 'list'], { home });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /\[完全权限\]/);
});
