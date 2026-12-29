import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureHome, loadConfig, deepMerge } from '../src/config.js';
import { MemoryStore } from '../src/memory/index.js';
import { createEmbedder } from '../src/memory/embeddings.js';
import { ToolRegistry, createBuiltinTools } from '../src/tools/index.js';
import { Agent, buildSystemPrompt } from '../src/core/agent.js';
import { SkillStore } from '../src/skills/index.js';
import { startServer } from '../src/server/index.js';

function mockProvider(handler) {
  const requests = [];
  return {
    name: 'mock',
    model: 'mock-model',
    requests,
    async *chatStream(req) {
      requests.push(req);
      const step = await handler(req, requests.length - 1);
      for (const ev of step ?? []) yield ev;
    },
  };
}

const textEvents = (text) => [
  { type: 'text-delta', text },
  { type: 'usage', inputTokens: 10, outputTokens: 5 },
  { type: 'done', finishReason: 'stop' },
];

const toolCallEvents = (id, name, args) => [
  { type: 'tool-call', id, name, arguments: JSON.stringify(args ?? {}) },
  { type: 'done', finishReason: 'tool_calls' },
];

async function setup(t, { configPatch = null, provider = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-features-'));
  ensureHome(home);
  let config = loadConfig({ home, env: {} });
  config.memory.autoExtract = false;
  if (configPatch) config = deepMerge(config, configPatch);
  const embedder = createEmbedder(config.embedding, { env: {} });
  const memory = new MemoryStore({ dbPath: config.dbPath, embedder, config });
  await memory.init();
  const workspace = config.agent.workspace;
  const registry = new ToolRegistry({ config, workspace, memory });
  registry.registerMany(createBuiltinTools({ workspace, memory, config }));
  const skills = new SkillStore({ dir: config.skills?.dir || path.join(home, 'skills') });
  await skills.init();
  const session = memory.createSession({ title: 'features' });
  t.after(async () => {
    try { memory.close(); } catch { /* ignore */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, workspace, config, memory, registry, skills, session, provider };
}

test('memory governance: proposal stays pending until approved, conflict is flagged, reject suppresses', async (t) => {
  const { memory } = await setup(t);
  const first = await memory.proposeMemory({
    content: '用户偏好深色主题界面',
    kind: 'preference',
    importance: 0.8,
    source: 'reflection',
    confidence: 0.8,
  });
  assert.equal(first.action, 'proposed');
  assert.equal(first.memory.status, 'pending');
  assert.equal(memory.listMemories({ status: 'active' }).some((m) => m.id === first.id), false);
  assert.ok(memory.listMemories({ status: 'pending' }).some((m) => m.id === first.id));

  const approved = memory.approveMemory(first.id);
  assert.equal(approved.status, 'active');
  assert.equal(memory.getMemory(first.id).status, 'active');
  assert.ok(memory.listMemories({ status: 'active' }).some((m) => m.id === first.id));

  const conflicting = await memory.proposeMemory({
    content: '用户不喜欢深色主题界面',
    kind: 'preference',
    importance: 0.7,
    source: 'reflection',
    confidence: 0.9,
    conflictWith: [first.id],
  });
  assert.equal(conflicting.action, 'proposed');
  assert.equal(conflicting.conflict, true);
  const pendingRow = memory.getMemory(conflicting.id);
  assert.equal(pendingRow.status, 'pending');
  assert.deepEqual(pendingRow.conflictWith, [first.id]);

  const rejected = memory.rejectMemory(conflicting.id, { reason: '用户确认旧偏好仍有效' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(memory.listMemories({ status: 'active' }).some((m) => m.id === conflicting.id), false);
  assert.equal(memory.listMemories({ status: 'pending' }).some((m) => m.id === conflicting.id), false);
  assert.ok(memory.listMemories({ status: 'rejected' }).some((m) => m.id === conflicting.id));
});

test('agent task loop verifies mutating tool evidence and completes with task record', async (t) => {
  const provider = mockProvider(async (req) => {
    const hasTool = req.messages.some((m) => m.role === 'tool');
    if (!hasTool) return toolCallEvents('call-1', 'fs_write', { path: 'note.txt', content: 'verified content' });
    return textEvents('文件已写入并完成。');
  });
  const { config, memory, registry, skills, session } = await setup(t, { provider });
  const agent = new Agent({
    memory, provider, registry, skills, config, workspace: config.agent.workspace,
    onApproval: async () => true, logger: { debug() {} },
  });
  const events = [];
  const result = await agent.run({ sessionId: session.id, input: '把内容写入 note.txt', onEvent: (e) => events.push(e) });
  assert.equal(result.answer, '文件已写入并完成。');
  assert.equal(result.verification.verified, true);
  const task = memory.getTask(result.taskId);
  assert.ok(task);
  assert.equal(task.status, 'completed');
  const evidence = evidenceOf(task);
  assert.ok(evidence.some((e) => e.tool === 'fs_write' && e.ok === true && e.verified === true));
  assert.ok(events.some((e) => e.type === 'task_verification' && e.verified === true));
});

test('agent task loop rejects unverified shell failure after one repair attempt', async (t) => {
  const provider = mockProvider(async (req) => {
    const tools = req.messages.filter((m) => m.role === 'tool');
    if (tools.length === 0) {
      return toolCallEvents('call-1', 'shell_exec', { command: 'node -e "process.exit(3)"' });
    }
    return textEvents('命令已经完成。');
  });
  const { config, memory, registry, skills, session } = await setup(t, {
    provider,
    configPatch: { task: { maxRepairAttempts: 1 } },
  });
  const agent = new Agent({
    memory, provider, registry, skills, config, workspace: config.agent.workspace,
    onApproval: async () => true, logger: { debug() {} },
  });
  const events = [];
  await assert.rejects(
    () => agent.run({ sessionId: session.id, input: '执行一个会失败的命令', onEvent: (e) => events.push(e) }),
    (err) => err?.code === 'TASK_UNVERIFIED',
  );
  const repairs = events.filter((e) => e.type === 'task_verification' && e.verified === false);
  // one repair round: a false verification event for the repair attempt and one for the final unverified answer
  assert.equal(repairs.length, 2);
  assert.ok(provider.requests.length >= 3);
  const task = memory.listTasks({ limit: 5 }).find((x) => x.sessionId === session.id);
  assert.equal(task.status, 'unverified');
  assert.ok(evidenceOf(task).some((e) => e.tool === 'shell_exec' && e.ok === false));
});

test('agent task loop detects stalled repeated tool calls and records reflection', async (t) => {
  const provider = mockProvider(async () => toolCallEvents('call-stall', 'time_now', {}));
  const { config, memory, registry, skills, session } = await setup(t, {
    provider,
    configPatch: { task: { stallThreshold: 2 } },
  });
  const agent = new Agent({
    memory, provider, registry, skills, config, workspace: config.agent.workspace, logger: { debug() {} },
  });
  const events = [];
  await assert.rejects(
    () => agent.run({ sessionId: session.id, input: '一直查时间', onEvent: (e) => events.push(e) }),
    (err) => err?.code === 'STALLED',
  );
  assert.ok(events.some((e) => e.type === 'task_stalled' && e.count === 2));
  const task = memory.listTasks({ limit: 5 }).find((x) => x.sessionId === session.id);
  assert.equal(task.status, 'stalled');
  assert.ok(task.reflections.length >= 1);
  assert.ok(task.reflections.some((r) => r.kind === 'stall'));
});

test('skills are listed in system prompt, loaded by tool, and outcome recorded on success', async (t) => {
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-skills-prompt-'));
  const store = new SkillStore({ dir: skillDir });
  await store.init();
  store.create({
    name: 'tea-brewing',
    description: '教用户如何冲泡乌龙茶',
    body: '第一步：温杯\n第二步：投茶\n第三步：注水',
    tags: ['生活'],
  });
  const prompt = buildSystemPrompt({
    skills: store.list(),
  });
  assert.match(prompt, /可执行技能库/);
  assert.match(prompt, /tea-brewing/);
  assert.match(prompt, /教用户如何冲泡乌龙茶/);
  assert.match(prompt, /skill_load/);

  const provider = mockProvider(async (req) => {
    const toolMsg = req.messages.find((m) => m.role === 'tool');
    if (!toolMsg) return toolCallEvents('call-skill', 'skill_load', { name: 'tea-brewing' });
    return textEvents('已按技能步骤完成冲泡建议。');
  });
  const { config, memory, registry, skills, session } = await setup(t, { provider });
  // use the pre-populated store for this agent
  const agent = new Agent({
    memory, provider, registry, skills: store, config, workspace: config.agent.workspace, logger: { debug() {} },
  });
  const result = await agent.run({ sessionId: session.id, input: '用技能教我怎么泡茶' });
  assert.equal(result.answer, '已按技能步骤完成冲泡建议。');
  const toolMsg = provider.requests[1].messages.find((m) => m.role === 'tool');
  assert.match(String(toolMsg.content), /第一步：温杯/);
  const restarted = new SkillStore({ dir: skillDir });
  const usage = restarted.get('tea-brewing').usage;
  assert.equal(usage.loads, 1);
  assert.equal(usage.successes, 1);
  assert.equal(usage.failures, 0);
  fs.rmSync(skillDir, { recursive: true, force: true });
  assert.ok(memory && registry && skills);
});

test('server exposes pending memory list, approve and reject routes', async (t) => {
  const { home, memory } = await setup(t);
  const srv = await startServer({ home, port: 0, silent: true, memory });
  t.after(async () => { try { await srv.close(); } catch { /* ignore */ } });
  const proposed = await memory.proposeMemory({ content: '用户正在学习 TypeScript', kind: 'fact', confidence: 0.7 });
  const listRes = await fetch(`${srv.url}/api/memories?status=pending`);
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.ok(list.memories.some((m) => m.id === proposed.id));

  const approveRes = await fetch(`${srv.url}/api/memories/${proposed.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(approveRes.status, 200);
  assert.equal((await approveRes.json()).memory.status, 'active');

  const second = await memory.proposeMemory({ content: '用户正在学习 Rust', kind: 'fact', confidence: 0.6 });
  const rejectRes = await fetch(`${srv.url}/api/memories/${second.id}/reject`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: '不需要' }) });
  assert.equal(rejectRes.status, 200);
  assert.equal((await rejectRes.json()).memory.status, 'rejected');
  const missing = await fetch(`${srv.url}/api/memories/does-not-exist/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(missing.status, 404);
});

function evidenceOf(task) {
  return Array.isArray(task.evidence) ? task.evidence : [];
}
