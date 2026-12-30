import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server/index.js';

// ---------------------------------------------------------------------------
// Helpers — everything is offline: temp home + fetchImpl mock (no sockets).
// ---------------------------------------------------------------------------

function makeTmp(prefix = 'p2') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `spa-p2-server-${prefix}-`));
}

async function rmWithRetry(dir) {
  for (let i = 0; i < 6; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sseResponse(text) {
  const frames = [
    { id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } },
  ].map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

function createMockFetch() {
  const state = {
    requests: [],
    dreamReplies: [],
    proactiveReplies: [],
    proactiveGate: null,
    failAgent: false,
  };
  const fetchImpl = async (url, init = {}) => {
    let body = {};
    try { body = JSON.parse(String(init.body || '{}')); } catch { /* non-json body */ }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');
    const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
    const lastUser = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : '';
    const record = { url: String(url), system, lastUser, messages, body };
    state.requests.push(record);

    if (system.includes('长期记忆整理器')) return sseResponse('{"memories":[],"profile":[]}');
    if (system.includes('对话压缩器')) return sseResponse('摘要：测试对话。');
    if (system.includes('offline memory consolidation')) {
      const reply = state.dreamReplies.length ? state.dreamReplies.shift() : '{"proposals":[]}';
      return sseResponse(typeof reply === 'function' ? reply(record) : reply);
    }
    if (system.includes('proactive assistant of a personal AI agent')) {
      if (state.proactiveGate) await state.proactiveGate;
      const reply = state.proactiveReplies.length ? state.proactiveReplies.shift() : '{"candidates":[]}';
      return sseResponse(typeof reply === 'function' ? reply(record) : reply);
    }
    if (state.failAgent) {
      return new Response(JSON.stringify({ error: { message: 'mock upstream failure' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    return sseResponse(`已处理：${lastUser}`);
  };
  return { fetch: fetchImpl, state };
}

function baseConfig(workspace) {
  return {
    provider: 'mock',
    providers: {
      mock: {
        type: 'openai-compatible',
        baseUrl: 'http://mock.invalid/v1',
        model: 'mock-1',
        apiKey: 'sk-test-key',
      },
    },
    embedding: { provider: 'hashed' },
    memory: { autoExtract: false },
    tools: { approval: 'ask' },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
  };
}

async function setup(t, { mock = createMockFetch(), configure = null } = {}) {
  const base = makeTmp();
  const home = path.join(base, 'home');
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const config = baseConfig(workspace);
  if (configure) configure(config);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  const app = await startServer({ home, port: 0, silent: true, fetchImpl: mock.fetch });
  t.after(async () => {
    try { await app.close(); } catch { /* ignore */ }
    await rmWithRetry(base);
  });
  return { app, mock, home, workspace, base };
}

async function api(app, method, pathname, body) {
  const init = { method, signal: AbortSignal.timeout(15000), headers: {} };
  // State-changing API calls must declare JSON even with an empty body (server returns 415 otherwise).
  if (body !== undefined || !['GET', 'HEAD'].includes(method)) init.headers['content-type'] = 'application/json';
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(app.url + pathname, init);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function waitFor(fn, { timeoutMs = 6000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(intervalMs);
  }
}

async function createMemory(app, content, kind = 'fact') {
  const res = await api(app, 'POST', '/api/memories', { content, kind });
  assert.equal(res.status, 200, `createMemory failed: ${res.text}`);
  assert.ok(res.body?.id, 'createMemory returned an id');
  return res.body.id;
}

// ---------------------------------------------------------------------------
// 1. Feature config: defaults, validation, atomic persistence, live update
// ---------------------------------------------------------------------------

test('p2: feature config defaults appear in /api/state and GET /api/features/config', async (t) => {
  const { app } = await setup(t);

  const state = await api(app, 'GET', '/api/state');
  assert.equal(state.status, 200);
  assert.ok(state.body?.features && typeof state.body.features === 'object');
  assert.equal(state.body.features.dreaming.enabled, false);
  assert.equal(state.body.features.dreaming.requireConfirmation, true);
  assert.equal(state.body.features.proactive.enabled, false);
  assert.equal(state.body.features.proactive.confidenceThreshold, 0.75);
  assert.equal(state.body.features.proactive.requireConfirmation, true);
  assert.deepEqual(state.body.features.relations.allowed, ['similar', 'supports', 'contradicts', 'causes', 'refines']);
  assert.equal(state.body.features.triggers.enabled, false);
  assert.equal(state.body.features.triggers.allowSlowPath, true);

  const all = await api(app, 'GET', '/api/features/config');
  assert.equal(all.status, 200);
  assert.deepEqual(Object.keys(all.body).sort(), ['dreaming', 'proactive', 'relations', 'triggers']);
  assert.equal(all.body.dreaming.intervalMs, 21600000);
  assert.equal(all.body.triggers.maxThreads, 50);

  const one = await api(app, 'GET', '/api/features/config/dreaming');
  assert.equal(one.status, 200);
  assert.equal(one.body.feature, 'dreaming');
  assert.equal(one.body.config.enabled, false);
  assert.equal(one.body.config.maxProposals, 10);

  const unknownGet = await api(app, 'GET', '/api/features/config/nope');
  assert.equal(unknownGet.status, 404);
  const unknownPut = await api(app, 'PUT', '/api/features/config/nope', { enabled: true });
  assert.equal(unknownPut.status, 404);
  const wrongMethod = await api(app, 'POST', '/api/features/config/dreaming', {});
  assert.equal(wrongMethod.status, 405);
});

test('p2: PUT feature config validates, merges, persists atomically and updates live state', async (t) => {
  const { app, home } = await setup(t);

  // dreaming
  const d1 = await api(app, 'PUT', '/api/features/config/dreaming', {
    enabled: true, intervalMs: 60000, maxProposals: 3, maxSessions: 4, bogusField: 'ignored',
  });
  assert.equal(d1.status, 200);
  assert.equal(d1.body.ok, true);
  assert.equal(d1.body.feature, 'dreaming');
  assert.equal(d1.body.config.enabled, true);
  assert.equal(d1.body.config.intervalMs, 60000);
  assert.equal(d1.body.config.maxProposals, 3);
  assert.equal(d1.body.config.maxSessions, 4);
  assert.equal(d1.body.config.maxMessagesPerSession, 20, 'untouched defaults are preserved');
  assert.equal('bogusField' in d1.body.config, false, 'unknown keys are ignored');
  assert.equal(app.config.memory.dreaming.enabled, true);
  assert.equal(app.config.memory.dreaming.maxProposals, 3);

  let disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(disk.memory.dreaming.enabled, true);
  assert.equal(disk.memory.dreaming.intervalMs, 60000);
  assert.equal(disk.memory.dreaming.maxProposals, 3);
  assert.equal(disk.provider, 'mock', 'other config sections are preserved on disk');
  assert.equal(disk.providers.mock.model, 'mock-1');
  assert.equal(disk.memory.autoExtract, false);
  assert.deepEqual(
    fs.readdirSync(home).filter((f) => f.includes('.tmp')),
    [],
    'no temp files are left behind by the atomic write',
  );

  // partial update keeps prior values
  const d2 = await api(app, 'PUT', '/api/features/config/dreaming', { enabled: false });
  assert.equal(d2.status, 200);
  assert.equal(d2.body.config.enabled, false);
  assert.equal(d2.body.config.intervalMs, 60000);
  disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(disk.memory.dreaming.enabled, false);
  assert.equal(disk.memory.dreaming.intervalMs, 60000);

  // state snapshot reflects the change
  const state = await api(app, 'GET', '/api/state');
  assert.equal(state.body.features.dreaming.enabled, false);
  assert.equal(state.body.features.dreaming.intervalMs, 60000);

  // invalid bodies
  assert.equal((await api(app, 'PUT', '/api/features/config/dreaming', { enabled: 'maybe' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/dreaming', { intervalMs: 'abc' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/dreaming', { maxProposals: true })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/dreaming', [1, 2])).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/dreaming', 'nope')).status, 400);
  // disk still intact after rejected writes
  disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(disk.memory.dreaming.enabled, false);
  assert.equal(disk.memory.dreaming.intervalMs, 60000);

  // numeric clamping
  const dClamp = await api(app, 'PUT', '/api/features/config/dreaming', { intervalMs: 10, maxProposals: 999 });
  assert.equal(dClamp.status, 200);
  assert.equal(dClamp.body.config.intervalMs, 1000);
  assert.equal(dClamp.body.config.maxProposals, 50);
  await api(app, 'PUT', '/api/features/config/dreaming', { enabled: false });

  // proactive
  const p1 = await api(app, 'PUT', '/api/features/config/proactive', {
    enabled: true, intervalMs: 60000, confidenceThreshold: 0.9, maxCandidates: 3,
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.config.enabled, true);
  assert.equal(p1.body.config.confidenceThreshold, 0.9);
  assert.equal(p1.body.config.maxCandidates, 3);
  assert.equal(app.config.agent.proactive.enabled, true);
  disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(disk.agent.proactive.enabled, true);
  assert.equal(disk.agent.proactive.confidenceThreshold, 0.9);
  assert.equal(disk.agent.proactive.intervalMs, 60000);
  const pClamp = await api(app, 'PUT', '/api/features/config/proactive', { confidenceThreshold: 5, maxCandidates: 99, intervalMs: 10 });
  assert.equal(pClamp.status, 200);
  assert.equal(pClamp.body.config.confidenceThreshold, 1);
  assert.equal(pClamp.body.config.maxCandidates, 20);
  assert.equal(pClamp.body.config.intervalMs, 30000);
  assert.equal((await api(app, 'PUT', '/api/features/config/proactive', { enabled: 'maybe' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/proactive', { confidenceThreshold: 'abc' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/proactive', { maxContextChars: {} })).status, 400);
  await api(app, 'PUT', '/api/features/config/proactive', { enabled: false });

  // relations (also updates the live MemoryStore relation policy)
  const r1 = await api(app, 'PUT', '/api/features/config/relations', {
    allowed: ['supports', 'refines'], defaultRelation: 'supports', minWeight: 0.4, autoLink: false,
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.body.config.allowed, ['supports', 'refines']);
  assert.equal(r1.body.config.defaultRelation, 'supports');
  assert.equal(r1.body.config.minWeight, 0.4);
  assert.equal(r1.body.config.autoLink, false);
  assert.deepEqual(app.memory.relations.allowed, ['supports', 'refines']);
  assert.equal(app.memory.relations.defaultRelation, 'supports');
  assert.equal(app.memory.relations.autoLink, false);
  disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(disk.memory.relations.allowed, ['supports', 'refines']);
  assert.equal(disk.memory.relations.defaultRelation, 'supports');

  // changing allowed without defaultRelation coerces default into the allowed set
  const r2 = await api(app, 'PUT', '/api/features/config/relations', { allowed: ['causes', 'causes', 'contradicts'] });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.body.config.allowed, ['causes', 'contradicts']);
  assert.equal(r2.body.config.defaultRelation, 'causes');
  assert.equal(r2.body.config.minWeight, 0.4);

  assert.equal((await api(app, 'PUT', '/api/features/config/relations', { allowed: ['bogus'] })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/relations', { allowed: [] })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/relations', { allowed: 'supports' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/relations', { allowed: ['supports'], defaultRelation: 'refines' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/relations', { defaultRelation: 'nope' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/relations', { minWeight: 'x' })).status, 400);
  const rGet = await api(app, 'GET', '/api/features/config/relations');
  assert.equal(rGet.status, 200);
  assert.deepEqual(rGet.body.config.allowed, ['causes', 'contradicts']);

  // triggers
  const t1 = await api(app, 'PUT', '/api/features/config/triggers', {
    enabled: true, maxThreads: 10, maxEventsPerThread: 50, allowSlowPath: false,
  });
  assert.equal(t1.status, 200);
  assert.equal(t1.body.config.enabled, true);
  assert.equal(t1.body.config.maxThreads, 10);
  assert.equal(t1.body.config.maxEventsPerThread, 50);
  assert.equal(t1.body.config.allowSlowPath, false);
  assert.equal(app.config.triggers.enabled, true);
  disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(disk.triggers.enabled, true);
  assert.equal(disk.triggers.allowSlowPath, false);
  const tClamp = await api(app, 'PUT', '/api/features/config/triggers', { maxThreads: 0, maxEventsPerThread: 2.6 });
  assert.equal(tClamp.status, 200);
  assert.equal(tClamp.body.config.maxThreads, 1);
  assert.equal(tClamp.body.config.maxEventsPerThread, 3);
  assert.equal(tClamp.body.config.allowSlowPath, false, 'partial update keeps untouched fields');
  assert.equal((await api(app, 'PUT', '/api/features/config/triggers', { allowSlowPath: 'yes' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/features/config/triggers', { maxThreads: null })).status, 400);

  const stateAfter = await api(app, 'GET', '/api/state');
  assert.equal(stateAfter.body.features.triggers.maxThreads, 1);
  assert.equal(stateAfter.body.features.triggers.allowSlowPath, false);
  assert.equal(stateAfter.body.features.relations.autoLink, false);
});

// ---------------------------------------------------------------------------
// 2. Dreaming routes
// ---------------------------------------------------------------------------

test('p2: dreaming run, proposals list, apply and reject (mocked LLM)', async (t) => {
  const { app, mock } = await setup(t);

  const memA = await createMemory(app, '用户偏好本地优先的笔记工具', 'preference');
  const memB = await createMemory(app, '用户每周末会整理一次项目复盘笔记', 'fact');

  mock.state.dreamReplies.push(() => JSON.stringify({
    proposals: [
      {
        type: 'insight',
        title: '周末整理习惯',
        content: '用户习惯在周末整理项目复盘，并偏好本地优先的笔记工具。',
        kind: 'insight',
        reason: '综合两条记忆',
        confidence: 0.82,
      },
      {
        type: 'link',
        title: '关联两条记忆',
        memoryIds: [memA, memB],
        relation: 'supports',
        reason: '两条记忆相关',
        confidence: 0.7,
      },
      {
        type: 'insight',
        title: '将被拒绝',
        content: '这是一条会被人工拒绝的洞察内容。',
        kind: 'insight',
        reason: '测试拒绝',
        confidence: 0.4,
      },
    ],
  }));

  const run = await api(app, 'POST', '/api/dream', {});
  assert.equal(run.status, 200, run.text);
  assert.equal(run.body.ok, true);
  assert.equal(run.body.parseError, null);
  assert.equal(run.body.proposals.length, 3);
  assert.ok(run.body.examined.memories >= 2);
  for (const p of run.body.proposals) {
    assert.equal(p.status, 'pending');
    assert.ok(p.id);
  }

  const llmReq = mock.state.requests.filter((r) => r.system.includes('offline memory consolidation')).pop();
  assert.ok(llmReq, 'dreaming called the configured provider');
  assert.ok(llmReq.lastUser.includes('用户偏好本地优先的笔记工具'), 'prompt includes existing memories');
  assert.ok(llmReq.lastUser.includes('用户每周末会整理一次项目复盘笔记'));

  const pending = await api(app, 'GET', '/api/dream/proposals');
  assert.equal(pending.status, 200);
  assert.equal(pending.body.proposals.length, 3);
  assert.ok(pending.body.proposals.every((p) => p.status === 'pending'));
  assert.equal((await api(app, 'GET', '/api/dream/proposals?status=bogus')).status, 400);
  const all = await api(app, 'GET', '/api/dream/proposals?status=all');
  assert.equal(all.body.proposals.length, 3);

  const insight = run.body.proposals.find((p) => p.type === 'insight' && p.title === '周末整理习惯');
  const linkProp = run.body.proposals.find((p) => p.type === 'link');
  const rejectProp = run.body.proposals.find((p) => p.title === '将被拒绝');

  // apply insight -> creates a new active memory
  const applied = await api(app, 'POST', `/api/dream/proposals/${insight.id}/apply`, { reviewedBy: 'alice' });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.body.ok, true);
  assert.ok(applied.body.resultId);
  assert.equal(applied.body.proposal.status, 'applied');
  assert.equal(applied.body.proposal.reviewedBy, 'alice');
  const newMem = app.memory.getMemory(applied.body.resultId);
  assert.ok(newMem, 'applied insight memory exists');
  assert.equal(newMem.content, '用户习惯在周末整理项目复盘，并偏好本地优先的笔记工具。');
  assert.equal(newMem.source, 'dream');
  assert.equal(newMem.status, 'active');

  // applying a second time is rejected
  const applyAgain = await api(app, 'POST', `/api/dream/proposals/${insight.id}/apply`, {});
  assert.equal(applyAgain.status, 400);

  // apply link proposal -> creates a typed link between the two memories
  const appliedLink = await api(app, 'POST', `/api/dream/proposals/${linkProp.id}/apply`, {});
  assert.equal(appliedLink.status, 200, appliedLink.text);
  assert.equal(appliedLink.body.ok, true);
  assert.equal(appliedLink.body.resultId, null);
  const links = app.memory.listMemoryLinks(memA);
  assert.ok(links.some((l) => l.otherId === memB && l.relation === 'supports'), 'supports link created by dream apply');

  // reject the third proposal
  const rejected = await api(app, 'POST', `/api/dream/proposals/${rejectProp.id}/reject`, { reason: '不需要', reviewedBy: 'bob' });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.body.ok, true);
  assert.equal(rejected.body.proposal.status, 'rejected');
  assert.equal(rejected.body.proposal.reviewedBy, 'bob');
  assert.equal(rejected.body.proposal.result.reason, '不需要');
  const memoriesAfterReject = app.memory.listMemories({ status: 'all', limit: 200 });
  assert.equal(
    memoriesAfterReject.some((m) => m.content === '这是一条会被人工拒绝的洞察内容。'),
    false,
    'rejected proposal did not create a memory',
  );

  // rejecting twice / unknown ids
  assert.equal((await api(app, 'POST', `/api/dream/proposals/${rejectProp.id}/reject`, {})).status, 400);
  assert.equal((await api(app, 'POST', '/api/dream/proposals/does-not-exist/apply', {})).status, 404);
  assert.equal((await api(app, 'POST', '/api/dream/proposals/does-not-exist/reject', {})).status, 404);

  // filtered listings
  const appliedList = await api(app, 'GET', '/api/dream/proposals?status=applied');
  assert.deepEqual(appliedList.body.proposals.map((p) => p.id).sort(), [insight.id, linkProp.id].sort());
  const pendingList = await api(app, 'GET', '/api/dream/proposals?status=pending');
  assert.equal(pendingList.body.proposals.length, 0);
  const rejectedList = await api(app, 'GET', '/api/dream/proposals?status=rejected');
  assert.deepEqual(rejectedList.body.proposals.map((p) => p.id), [rejectProp.id]);

  // audit trail
  const audit = await api(app, 'GET', '/api/audit?type=dream_run');
  assert.equal(audit.status, 200);
  assert.ok(audit.body.entries.some((e) => e.type === 'dream_run' && e.data && e.data.proposals === 3));

  // malformed model output still returns 200 with parseError and no proposals
  mock.state.dreamReplies.push('not json at all');
  const bad = await api(app, 'POST', '/api/dream', {});
  assert.equal(bad.status, 200);
  assert.equal(bad.body.ok, true);
  assert.ok(bad.body.parseError);
  assert.equal(bad.body.proposals.length, 0);
});

test('p2: dreaming and proactive require a resolvable provider (400 on ConfigError)', async (t) => {
  const { app } = await setup(t, { configure: (cfg) => { cfg.provider = 'ghost'; } });

  const dream = await api(app, 'POST', '/api/dream', {});
  assert.equal(dream.status, 400, dream.text);
  assert.ok(dream.body.error);

  const proactive = await api(app, 'POST', '/api/proactive/run', {});
  assert.equal(proactive.status, 400, proactive.text);
  assert.ok(proactive.body.error);

  // config read still works even when the provider is broken
  const cfg = await api(app, 'GET', '/api/features/config');
  assert.equal(cfg.status, 200);
});

// ---------------------------------------------------------------------------
// 3. Proactive routes
// ---------------------------------------------------------------------------

test('p2: proactive run, suggestions, confirm/reject and concurrent-run guard', async (t) => {
  const { app, mock } = await setup(t);

  mock.state.proactiveReplies.push(JSON.stringify({
    candidates: [
      { content: '建议每周五整理项目周报并归档到本地知识库', confidence: 0.9, rationale: '近期会话多次提到周报', tags: ['weekly'] },
      { content: '低置信度候选不应进入队列', confidence: 0.2, rationale: '不确定', tags: [] },
    ],
  }));

  const run = await api(app, 'POST', '/api/proactive/run', {});
  assert.equal(run.status, 200, run.text);
  assert.equal(run.body.ok, true);
  assert.equal(run.body.produced.length, 1);
  assert.deepEqual(run.body.skipped, [], 'candidates below confidenceThreshold never reach proposeMemory');
  assert.equal(run.body.candidates.length, 1);
  assert.equal(run.body.candidates[0].status, 'pending');
  const firstId = run.body.produced[0];
  assert.ok(firstId);

  const llmReq = mock.state.requests.filter((r) => r.system.includes('proactive assistant of a personal AI agent')).pop();
  assert.ok(llmReq, 'proactive called the configured provider');

  const pending = await api(app, 'GET', '/api/proactive/suggestions');
  assert.equal(pending.status, 200);
  assert.equal(pending.body.suggestions.length, 1);
  assert.equal(pending.body.suggestions[0].id, firstId);
  assert.equal(pending.body.suggestions[0].source, 'proactive');
  assert.equal(pending.body.suggestions[0].status, 'pending');
  assert.ok(pending.body.suggestions[0].content.includes('项目周报'));
  assert.equal((await api(app, 'GET', '/api/proactive/suggestions?status=bogus')).status, 400);

  // confirm -> active memory reviewed by user
  const confirm = await api(app, 'POST', `/api/proactive/suggestions/${firstId}/confirm`, {});
  assert.equal(confirm.status, 200, confirm.text);
  assert.equal(confirm.body.ok, true);
  assert.equal(confirm.body.memory.id, firstId);
  assert.equal(confirm.body.memory.status, 'active');
  assert.equal(confirm.body.memory.reviewedBy, 'user');
  assert.equal(app.memory.getMemory(firstId).status, 'active');

  const pendingAfter = await api(app, 'GET', '/api/proactive/suggestions?status=pending');
  assert.equal(pendingAfter.body.suggestions.length, 0);
  const activeList = await api(app, 'GET', '/api/proactive/suggestions?status=active');
  assert.deepEqual(activeList.body.suggestions.map((s) => s.id), [firstId]);
  // no longer pending -> confirm/reject return 400
  assert.equal((await api(app, 'POST', `/api/proactive/suggestions/${firstId}/confirm`, {})).status, 400);
  assert.equal((await api(app, 'POST', `/api/proactive/suggestions/${firstId}/reject`, {})).status, 400);

  // second candidate -> reject
  mock.state.proactiveReplies.push(JSON.stringify({
    candidates: [
      { content: '建议把每周复盘结论同步给团队周会', confidence: 0.85, rationale: '复盘后常需要同步', tags: [] },
    ],
  }));
  const run2 = await api(app, 'POST', '/api/proactive/run', {});
  assert.equal(run2.status, 200, run2.text);
  assert.equal(run2.body.produced.length, 1);
  const secondId = run2.body.produced[0];
  assert.notEqual(secondId, firstId);
  const reject = await api(app, 'POST', `/api/proactive/suggestions/${secondId}/reject`, { reason: '暂不需要' });
  assert.equal(reject.status, 200, reject.text);
  assert.equal(reject.body.ok, true);
  assert.equal(reject.body.memory.status, 'rejected');
  assert.equal(reject.body.memory.conflictReason, '暂不需要');
  const pendingAfterReject = await api(app, 'GET', '/api/proactive/suggestions?status=pending');
  assert.equal(pendingAfterReject.body.suggestions.length, 0);
  const allSuggestions = await api(app, 'GET', '/api/proactive/suggestions?status=all');
  assert.deepEqual(allSuggestions.body.suggestions.map((s) => s.id).sort(), [firstId, secondId].sort());

  // unknown id and non-proactive suggestion -> 404
  assert.equal((await api(app, 'POST', '/api/proactive/suggestions/nope/confirm', {})).status, 404);
  assert.equal((await api(app, 'POST', '/api/proactive/suggestions/nope/reject', {})).status, 404);
  const userMem = await createMemory(app, '用户自己写的一条普通记忆', 'fact');
  assert.equal((await api(app, 'POST', `/api/proactive/suggestions/${userMem}/confirm`, {})).status, 404);

  // concurrent run while one scan is in flight -> 409
  let release;
  mock.state.proactiveGate = new Promise((resolve) => { release = resolve; });
  mock.state.proactiveReplies.push(JSON.stringify({ candidates: [] }));
  const proactiveCount = () => mock.state.requests.filter((r) => r.system.includes('proactive assistant of a personal AI agent')).length;
  const before = proactiveCount();
  const firstPromise = api(app, 'POST', '/api/proactive/run', {});
  await waitFor(() => proactiveCount() > before, { timeoutMs: 3000 });
  const conflict = await api(app, 'POST', '/api/proactive/run', {});
  assert.equal(conflict.status, 409, conflict.text);
  release();
  mock.state.proactiveGate = null;
  const first = await firstPromise;
  assert.equal(first.status, 200, first.text);

  const audit = await api(app, 'GET', '/api/audit?type=proactive_run');
  assert.ok(audit.body.entries.some((e) => e.type === 'proactive_run' && e.data && e.data.produced === 1));
});

// ---------------------------------------------------------------------------
// 4. S13 memory relations: links and evolve
// ---------------------------------------------------------------------------

test('p2: memory links and evolve endpoints', async (t) => {
  const { app } = await setup(t);

  const memA = await createMemory(app, '用户目前住在杭州', 'fact');
  const memB = await createMemory(app, '用户在一家本地优先的软件公司工作', 'fact');
  const memC = await createMemory(app, '用户每天早上会跑步五公里', 'fact');

  // create link
  const linked = await api(app, 'POST', `/api/memories/${memA}/links`, { toId: memB, relation: 'supports', weight: 0.8 });
  assert.equal(linked.status, 200, linked.text);
  assert.equal(linked.body.ok, true);
  assert.deepEqual(linked.body.link, { fromId: memA, toId: memB, relation: 'supports', weight: 0.8 });

  // list links from both sides
  const linksA = await api(app, 'GET', `/api/memories/${memA}/links`);
  assert.equal(linksA.status, 200);
  const outEdge = linksA.body.links.find((l) => l.otherId === memB && l.relation === 'supports');
  assert.ok(outEdge, 'outgoing link is listed');
  assert.equal(outEdge.direction, 'out');
  assert.equal(outEdge.weight, 0.8);
  assert.equal(outEdge.otherContent, '用户在一家本地优先的软件公司工作');
  const linksB = await api(app, 'GET', `/api/memories/${memB}/links`);
  const inEdge = linksB.body.links.find((l) => l.otherId === memA && l.relation === 'supports');
  assert.ok(inEdge, 'incoming link is listed');
  assert.equal(inEdge.direction, 'in');

  // validation & unknown ids
  assert.equal((await api(app, 'POST', `/api/memories/${memA}/links`, {})).status, 400);
  assert.equal((await api(app, 'POST', `/api/memories/${memA}/links`, { toId: '' })).status, 400);
  assert.equal((await api(app, 'POST', `/api/memories/${memA}/links`, { toId: memA })).status, 400);
  assert.equal((await api(app, 'POST', `/api/memories/${memA}/links`, { toId: memB, relation: 'bogus' })).status, 400);
  assert.equal((await api(app, 'POST', `/api/memories/${memA}/links`, { toId: 'missing-id' })).status, 404);
  assert.equal((await api(app, 'GET', '/api/memories/missing-id/links')).status, 404);
  assert.equal((await api(app, 'POST', '/api/memories/missing-id/links', { toId: memB })).status, 404);
  assert.equal((await api(app, 'POST', `/api/memories/${memA}/links`, { toId: memB, weight: 'abc' })).status, 400);

  // weight clamps to [0,1]
  const clamped = await api(app, 'POST', `/api/memories/${memB}/links`, { toId: memC, weight: 5 });
  assert.equal(clamped.status, 200, clamped.text);
  assert.equal(clamped.body.link.weight, 1);
  assert.equal(clamped.body.link.relation, 'similar', 'relation defaults to similar');

  // evolve: new active memory supersedes the old one and a typed link is created
  const evolved = await api(app, 'POST', `/api/memories/${memC}/evolve`, {
    content: '用户每天早上跑步五公里，周末会跑十公里',
    kind: 'fact',
    importance: 0.8,
    relation: 'refines',
    reason: '补充细节',
  });
  assert.equal(evolved.status, 200, evolved.text);
  assert.equal(evolved.body.ok, true);
  const newId = evolved.body.newMemory.id;
  assert.ok(newId);
  assert.notEqual(newId, memC);
  assert.equal(evolved.body.oldMemory.id, memC);
  assert.equal(evolved.body.oldMemory.supersededBy, newId);
  assert.equal(evolved.body.newMemory.content, '用户每天早上跑步五公里，周末会跑十公里');
  assert.equal(evolved.body.newMemory.source, 'evolve');
  assert.equal(evolved.body.newMemory.importance, 0.8);
  assert.deepEqual(evolved.body.link, { fromId: newId, toId: memC, relation: 'refines' });
  const linksNew = await api(app, 'GET', `/api/memories/${newId}/links`);
  const refineEdge = linksNew.body.links.find((l) => l.otherId === memC && l.relation === 'refines');
  assert.ok(refineEdge, 'refines link exists on the new memory');
  assert.equal(refineEdge.direction, 'out');
  const linksOld = await api(app, 'GET', `/api/memories/${memC}/links`);
  assert.ok(linksOld.body.links.some((l) => l.otherId === newId && l.relation === 'refines' && l.direction === 'in'));

  // evolve validation
  assert.equal((await api(app, 'POST', '/api/memories/missing-id/evolve', { content: 'x' })).status, 404);
  assert.equal((await api(app, 'POST', `/api/memories/${newId}/evolve`, { content: '   ' })).status, 400);
  assert.equal((await api(app, 'POST', `/api/memories/${newId}/evolve`, { relation: 'bogus' })).status, 400);
  assert.equal((await api(app, 'POST', `/api/memories/${newId}/evolve`, { content: 123 })).status, 400);

  // audit entries
  const linkAudit = await api(app, 'GET', '/api/audit?type=memory_linked');
  assert.ok(linkAudit.body.entries.some((e) => e.type === 'memory_linked'));
  const evolveAudit = await api(app, 'GET', '/api/audit?type=memory_evolved');
  assert.ok(evolveAudit.body.entries.some((e) => e.type === 'memory_evolved' && e.data && e.data.newId === newId));
});

// ---------------------------------------------------------------------------
// 5. S2 threads / subscriptions / triggers: CRUD + fast path
// ---------------------------------------------------------------------------

test('p2: threads, subscriptions, triggers CRUD and fast-path ingest', async (t) => {
  const { app } = await setup(t);
  // triggers are disabled by default: events are recorded but nothing fires
  const emptyThread = await api(app, 'POST', '/api/threads', { name: '默认禁用线程' });
  assert.equal(emptyThread.status, 200);
  const disabledIngest = await api(app, 'POST', `/api/threads/${emptyThread.body.thread.id}/events`, {
    type: 'message', payload: { kind: 'alert', text: 'ignored' },
  });
  assert.equal(disabledIngest.status, 200, disabledIngest.text);
  assert.ok(disabledIngest.body.event.id);
  assert.deepEqual(disabledIngest.body.fast, []);
  assert.deepEqual(disabledIngest.body.slow, []);
  assert.equal((await api(app, 'DELETE', `/api/threads/${emptyThread.body.thread.id}`)).status, 200);

  const enable = await api(app, 'PUT', '/api/features/config/triggers', { enabled: true, allowSlowPath: true });
  assert.equal(enable.status, 200);

  // threads
  const list0 = await api(app, 'GET', '/api/threads');
  assert.equal(list0.status, 200);
  assert.deepEqual(list0.body.threads, []);
  const created = await api(app, 'POST', '/api/threads', { name: '项目告警', description: '线上告警事件' });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.body.ok, true);
  const threadId = created.body.thread.id;
  assert.equal(created.body.thread.name, '项目告警');
  assert.equal((await api(app, 'POST', '/api/threads', {})).status, 400);
  assert.equal((await api(app, 'POST', '/api/threads', { name: '   ' })).status, 400);

  const list1 = await api(app, 'GET', '/api/threads');
  assert.deepEqual(list1.body.threads.map((x) => x.id), [threadId]);
  const detail = await api(app, 'GET', `/api/threads/${threadId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.thread.id, threadId);
  assert.deepEqual(detail.body.thread.subscriptions, []);
  assert.deepEqual(detail.body.thread.triggers, []);
  assert.deepEqual(detail.body.thread.events, []);
  const patched = await api(app, 'PATCH', `/api/threads/${threadId}`, { name: '项目告警-已更新' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.thread.name, '项目告警-已更新');
  assert.equal((await api(app, 'GET', '/api/threads/nope')).status, 404);
  assert.equal((await api(app, 'PATCH', '/api/threads/nope', { name: 'x' })).status, 404);
  assert.equal((await api(app, 'DELETE', '/api/threads/nope')).status, 404);

  // subscriptions
  const sub1 = await api(app, 'POST', '/api/subscriptions', { threadId, mode: 'fast' });
  assert.equal(sub1.status, 200, sub1.text);
  assert.equal(sub1.body.ok, true);
  const sub1Id = sub1.body.subscription.id;
  assert.equal(sub1.body.subscription.mode, 'fast');
  const sub2 = await api(app, 'POST', '/api/subscriptions', { threadId, mode: 'both' });
  assert.equal(sub2.status, 200, sub2.text);
  const sub2Id = sub2.body.subscription.id;
  assert.equal((await api(app, 'POST', '/api/subscriptions', { threadId: 'nope' })).status, 404);
  assert.equal((await api(app, 'POST', '/api/subscriptions', { threadId, mode: 'bogus' })).status, 400);
  const subs = await api(app, 'GET', `/api/subscriptions?threadId=${threadId}`);
  assert.equal(subs.status, 200);
  assert.deepEqual(subs.body.subscriptions.map((s) => s.id).sort(), [sub1Id, sub2Id].sort());
  const subPatched = await api(app, 'PATCH', `/api/subscriptions/${sub2Id}`, { mode: 'fast', enabled: false });
  assert.equal(subPatched.status, 200);
  assert.equal(subPatched.body.subscription.mode, 'fast');
  assert.equal(subPatched.body.subscription.enabled, false);
  assert.equal((await api(app, 'PATCH', `/api/subscriptions/${sub2Id}`, { mode: 'bogus' })).status, 400);
  assert.equal((await api(app, 'GET', `/api/subscriptions/${sub2Id}`)).status, 200);
  assert.equal((await api(app, 'PATCH', '/api/subscriptions/nope', { mode: 'fast' })).status, 404);
  assert.equal((await api(app, 'DELETE', `/api/subscriptions/${sub2Id}`)).status, 200);
  assert.equal((await api(app, 'GET', `/api/subscriptions/${sub2Id}`)).status, 404);
  assert.equal((await api(app, 'DELETE', `/api/subscriptions/${sub2Id}`)).status, 404);

  // triggers
  const trig1 = await api(app, 'POST', '/api/triggers', {
    threadId, name: '告警通知', eventType: 'message', pattern: { kind: 'alert' }, action: 'notify',
  });
  assert.equal(trig1.status, 200, trig1.text);
  const trig1Id = trig1.body.trigger.id;
  assert.equal(trig1.body.trigger.action, 'notify');
  assert.deepEqual(trig1.body.trigger.pattern, { kind: 'alert' });
  const trig2 = await api(app, 'POST', '/api/triggers', {
    threadId, name: '仅致命错误', eventType: 'error', pattern: { level: 'fatal' }, action: 'notify',
  });
  assert.equal(trig2.status, 200, trig2.text);
  const trig2Id = trig2.body.trigger.id;
  assert.equal((await api(app, 'POST', '/api/triggers', { threadId, name: 'bad', action: 'launch' })).status, 400);
  assert.equal((await api(app, 'POST', '/api/triggers', { threadId: 'nope', name: 'x', action: 'notify' })).status, 404);
  assert.equal((await api(app, 'POST', '/api/triggers', { threadId, name: '', action: 'notify' })).status, 400);

  const all = await api(app, 'GET', '/api/triggers');
  assert.equal(all.status, 200);
  assert.equal(all.body.threads.length, 1);
  assert.equal(all.body.subscriptions.length, 1);
  assert.equal(all.body.triggers.length, 2);
  const byThread = await api(app, 'GET', `/api/triggers?threadId=${threadId}`);
  assert.equal(byThread.body.triggers.length, 2);
  const oneTrigger = await api(app, 'GET', `/api/triggers/${trig1Id}`);
  assert.equal(oneTrigger.status, 200);
  assert.equal(oneTrigger.body.trigger.id, trig1Id);
  const trigPatched = await api(app, 'PATCH', `/api/triggers/${trig1Id}`, { name: '告警通知-改' });
  assert.equal(trigPatched.status, 200);
  assert.equal(trigPatched.body.trigger.name, '告警通知-改');
  assert.equal((await api(app, 'PATCH', `/api/triggers/${trig1Id}`, { action: 'launch' })).status, 400);
  assert.equal((await api(app, 'PATCH', '/api/triggers/nope', { name: 'x' })).status, 404);
  assert.equal((await api(app, 'GET', '/api/triggers/nope')).status, 404);
  assert.equal((await api(app, 'DELETE', '/api/triggers/nope')).status, 404);

  // literal /api/triggers/dispatches route must not collide with /api/triggers/:id
  const dispatches0 = await api(app, 'GET', '/api/triggers/dispatches');
  assert.equal(dispatches0.status, 200, dispatches0.text);
  assert.deepEqual(dispatches0.body.dispatches, []);

  // fast-path ingest
  const ingest = await api(app, 'POST', `/api/threads/${threadId}/events`, {
    type: 'message', payload: { kind: 'alert', text: 'CPU 使用率 95%' }, source: 'test-runner',
  });
  assert.equal(ingest.status, 200, ingest.text);
  assert.ok(ingest.body.event.id);
  assert.equal(ingest.body.event.type, 'message');
  assert.equal(ingest.body.event.payload.kind, 'alert');
  assert.equal(ingest.body.event.source, 'test-runner');
  assert.deepEqual(ingest.body.slow, [], 'notify triggers and fast subscriptions never use the slow path');
  assert.equal(ingest.body.fast.length, 2, 'one notify trigger dispatch plus one fast subscription dispatch');
  const triggerDispatch = ingest.body.fast.find((d) => d.triggerId === trig1Id);
  assert.ok(triggerDispatch, 'matching notify trigger fired');
  assert.equal(triggerDispatch.path, 'fast');
  assert.equal(triggerDispatch.status, 'done');
  assert.equal(triggerDispatch.detail.source, 'trigger');
  assert.equal(triggerDispatch.detail.action, 'notify');
  assert.equal(ingest.body.fast.some((d) => d.triggerId === trig2Id), false, 'non-matching event type does not fire');
  const subDispatch = ingest.body.fast.find((d) => d.triggerId === null);
  assert.ok(subDispatch, 'fast subscription fired');
  assert.equal(subDispatch.detail.source, 'subscription');
  assert.equal(subDispatch.detail.subscriptionId, sub1Id);
  assert.equal(subDispatch.path, 'fast');

  // dispatches are queryable and reflect both dispatches
  const dispatches1 = await api(app, 'GET', `/api/triggers/dispatches?threadId=${threadId}`);
  assert.equal(dispatches1.status, 200);
  assert.equal(dispatches1.body.dispatches.length, 2);
  const dispatchesByTrigger = await api(app, 'GET', `/api/triggers/dispatches?triggerId=${trig1Id}`);
  assert.equal(dispatchesByTrigger.body.dispatches.length, 1);
  assert.equal(dispatchesByTrigger.body.dispatches[0].triggerId, trig1Id);
  assert.equal(dispatchesByTrigger.body.dispatches[0].status, 'done');
  assert.equal('dispatches' in (await api(app, 'GET', `/api/triggers/${'dispatches'}`, undefined)).body, true);

  // events are listed newest first
  const events = await api(app, 'GET', `/api/threads/${threadId}/events`);
  assert.equal(events.status, 200);
  assert.equal(events.body.events.length, 1);
  assert.equal(events.body.events[0].id, ingest.body.event.id);

  // trigger_fired audits for the fast dispatches
  const firedAudit = await api(app, 'GET', '/api/audit?type=trigger_fired');
  assert.ok(firedAudit.body.entries.length >= 2);
  assert.ok(firedAudit.body.entries.some((e) => e.data && e.data.triggerId === trig1Id && e.data.path === 'fast' && e.data.status === 'done'));
  assert.ok(firedAudit.body.entries.some((e) => e.data && e.data.subscriptionId === sub1Id && e.data.path === 'fast'));

  // a non-matching event still stores the event but fires nothing
  const noMatch = await api(app, 'POST', `/api/threads/${threadId}/events`, {
    type: 'message', payload: { kind: 'info', text: '正常' },
  });
  assert.equal(noMatch.status, 200, noMatch.text);
  assert.ok(noMatch.body.event.id);
  assert.equal(noMatch.body.fast.length, 1, 'only the unfiltered fast subscription fires');
  assert.equal(noMatch.body.fast[0].detail.source, 'subscription');
  assert.equal(noMatch.body.slow.length, 0);
  const events2 = await api(app, 'GET', `/api/threads/${threadId}/events`);
  assert.equal(events2.body.events.length, 2);
  assert.equal(events2.body.events[0].id, noMatch.body.event.id, 'events are listed newest first');

  // unknown thread ingest -> 404
  assert.equal((await api(app, 'POST', '/api/threads/nope/events', { type: 'message', payload: {} })).status, 404);
  assert.equal((await api(app, 'GET', '/api/threads/nope/events')).status, 404);

  // disabling via config stops dispatching, but events are still recorded
  assert.equal((await api(app, 'PUT', '/api/features/config/triggers', { enabled: false })).status, 200);
  const disabled = await api(app, 'POST', `/api/threads/${threadId}/events`, {
    type: 'message', payload: { kind: 'alert', text: 'again' },
  });
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body.fast, []);
  assert.deepEqual(disabled.body.slow, []);
  // 3 dispatches so far: alert event (trigger + unfiltered subscription) plus the non-matching event (unfiltered subscription only)
  assert.equal((await api(app, 'GET', `/api/triggers/dispatches?threadId=${threadId}`)).body.dispatches.length, 3);
  assert.equal((await api(app, 'POST', `/api/threads/${threadId}/events`, { type: 'message', payload: { kind: 'alert', text: 'disabled again' } })).body.fast.length, 0);

  // cleanup via API
  assert.equal((await api(app, 'DELETE', `/api/triggers/${trig1Id}`)).status, 200);
  assert.equal((await api(app, 'GET', `/api/triggers/${trig1Id}`)).status, 404);
  assert.equal((await api(app, 'DELETE', `/api/triggers/${trig2Id}`)).status, 200);
  assert.equal((await api(app, 'DELETE', `/api/subscriptions/${sub1Id}`)).status, 200);
  assert.equal((await api(app, 'DELETE', `/api/threads/${threadId}`)).status, 200);
  const afterDelete = await api(app, 'GET', '/api/triggers');
  assert.deepEqual(afterDelete.body.threads, []);
  assert.deepEqual(afterDelete.body.subscriptions, []);
  assert.deepEqual(afterDelete.body.triggers, []);
});

// ---------------------------------------------------------------------------
// 6. Slow path: run_agent trigger creates a session and runs the agent
// ---------------------------------------------------------------------------

test('p2: run_agent trigger runs slow path in background and records session + dispatch result', async (t) => {
  const { app, mock } = await setup(t);
  assert.equal((await api(app, 'PUT', '/api/features/config/triggers', { enabled: true, allowSlowPath: true })).status, 200);

  const thread = await api(app, 'POST', '/api/threads', { name: '告警处理' });
  const threadId = thread.body.thread.id;
  const trigger = await api(app, 'POST', '/api/triggers', {
    threadId,
    name: '磁盘告警分析',
    eventType: 'message',
    pattern: { kind: 'disk' },
    action: 'run_agent',
    prompt: '请分析磁盘告警：{{payload}}\n线程：{{thread}}',
  });
  assert.equal(trigger.status, 200, trigger.text);
  const triggerId = trigger.body.trigger.id;

  const ingest = await api(app, 'POST', `/api/threads/${threadId}/events`, {
    type: 'message', payload: { kind: 'disk', text: '磁盘告警-42', host: 'node-7' },
  });
  assert.equal(ingest.status, 200, ingest.text);
  assert.equal(ingest.body.fast.length, 0);
  assert.equal(ingest.body.slow.length, 1);
  assert.equal(ingest.body.slow[0].path, 'slow');
  assert.equal(ingest.body.slow[0].status, 'queued');
  assert.equal(ingest.body.slow[0].triggerId, triggerId);
  assert.equal(ingest.body.slow[0].detail.action, 'run_agent');

  const doneDispatch = await waitFor(async () => {
    const res = await api(app, 'GET', `/api/triggers/dispatches?triggerId=${triggerId}`);
    const d = res.body.dispatches.find((x) => x.id === ingest.body.slow[0].id);
    if (!d || !['done', 'error'].includes(d.status)) return null;
    return d;
  });
  assert.equal(doneDispatch.status, 'done', `slow dispatch finished: ${JSON.stringify(doneDispatch.detail)}`);
  const result = doneDispatch.detail.result;
  assert.ok(result && typeof result.sessionId === 'string', 'dispatch detail carries the handler result');
  assert.ok(result.runId);
  assert.equal(typeof result.answer, 'string');
  assert.ok(doneDispatch.finishedAt, 'dispatch has finishedAt');

  const session = app.memory.getSession(result.sessionId);
  assert.ok(session, 'trigger created a real session');
  assert.ok(String(session.title).startsWith('触发：'));
  assert.equal(session.title, '触发：磁盘告警分析');
  assert.ok(result.answer.includes('磁盘告警-42'), 'agent saw the rendered payload');

  const agentReq = mock.state.requests.find((r) => !r.system.includes('offline memory consolidation')
    && !r.system.includes('proactive assistant of a personal AI agent')
    && r.lastUser.includes('磁盘告警-42'));
  assert.ok(agentReq, 'agent prompt contained the rendered event payload');
  assert.ok(agentReq.lastUser.includes('线程：告警处理'), 'agent prompt contained the rendered thread name');
  assert.ok(agentReq.lastUser.includes('node-7'), 'agent prompt contained the full payload JSON');

  const audits = await api(app, 'GET', '/api/audit?type=trigger_fired');
  assert.ok(audits.body.entries.some((e) => e.data && e.data.path === 'slow' && e.data.status === 'done' && e.data.triggerId === triggerId));
  const sessionAudit = await api(app, 'GET', '/api/audit?type=session_created');
  assert.ok(sessionAudit.body.entries.some((e) => e.sessionId === result.sessionId && e.data && e.data.source === 'trigger'));
});

test('p2: slow path failure marks dispatch error and audits trigger_run_failed', async (t) => {
  const { app, mock } = await setup(t);
  assert.equal((await api(app, 'PUT', '/api/features/config/triggers', { enabled: true, allowSlowPath: true })).status, 200);

  const thread = await api(app, 'POST', '/api/threads', { name: '失败处理' });
  const threadId = thread.body.thread.id;
  const trigger = await api(app, 'POST', '/api/triggers', {
    threadId, name: '失败触发器', eventType: 'message', pattern: { kind: 'boom' }, action: 'run_agent',
  });
  assert.equal(trigger.status, 200, trigger.text);
  const triggerId = trigger.body.trigger.id;

  mock.state.failAgent = true;
  const ingest = await api(app, 'POST', `/api/threads/${threadId}/events`, {
    type: 'message', payload: { kind: 'boom', text: 'boom' },
  });
  assert.equal(ingest.status, 200, ingest.text);
  assert.equal(ingest.body.slow.length, 1);

  const failed = await waitFor(async () => {
    const res = await api(app, 'GET', `/api/triggers/dispatches?triggerId=${triggerId}`);
    const d = res.body.dispatches.find((x) => x.id === ingest.body.slow[0].id);
    if (!d || !['done', 'error'].includes(d.status)) return null;
    return d;
  });
  mock.state.failAgent = false;
  assert.equal(failed.status, 'error', `expected failure dispatch: ${JSON.stringify(failed.detail)}`);
  assert.ok(failed.detail.error, 'dispatch detail records the error message');
  assert.ok(failed.finishedAt);

  const audit = await api(app, 'GET', '/api/audit?type=trigger_run_failed');
  assert.ok(audit.body.entries.some((e) => e.type === 'trigger_run_failed' && e.data && e.data.triggerId === triggerId));
  const slowAudits = await api(app, 'GET', '/api/audit?type=trigger_fired');
  assert.ok(slowAudits.body.entries.some((e) => e.data && e.data.path === 'slow' && e.data.status === 'error'));

  // slow path disabled -> dispatch skipped, no agent call, no failure audit
  assert.equal((await api(app, 'PUT', '/api/features/config/triggers', { allowSlowPath: false })).status, 200);
  const beforeFails = (await api(app, 'GET', '/api/audit?type=trigger_run_failed')).body.entries.length;
  const skipped = await api(app, 'POST', `/api/threads/${threadId}/events`, {
    type: 'message', payload: { kind: 'boom', text: 'again' },
  });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.slow.length, 1);
  assert.equal(skipped.body.slow[0].status, 'skipped');
  assert.equal(skipped.body.slow[0].detail.reason, 'slow path disabled');
  const afterFails = (await api(app, 'GET', '/api/audit?type=trigger_run_failed')).body.entries.length;
  assert.equal(afterFails, beforeFails);
});

// ---------------------------------------------------------------------------
// 7. Scheduler: enabling arms the timer, scheduled run is audited, disabling stops it
// ---------------------------------------------------------------------------

test('p2: dreaming scheduler arms on config change, runs on interval, re-arms and clears', async (t) => {
  const { app, mock } = await setup(t);
  const dreamRuns = async () => (await api(app, 'GET', '/api/audit?type=dream_run&limit=200')).body.entries
    .filter((e) => e.data && e.data.trigger === 'schedule');

  // disabled by default -> no scheduled runs
  await sleep(300);
  assert.equal(mock.state.requests.filter((r) => r.system.includes('offline memory consolidation')).length, 0);

  // enabling with a 1s interval arms the timer
  const put = await api(app, 'PUT', '/api/features/config/dreaming', { enabled: true, intervalMs: 1000 });
  assert.equal(put.status, 200, put.text);
  const firstRun = await waitFor(async () => {
    const entries = await dreamRuns();
    return entries.length >= 1 ? entries : null;
  }, { timeoutMs: 5000 });
  assert.ok(firstRun.length >= 1);
  assert.ok(mock.state.requests.some((r) => r.system.includes('offline memory consolidation')));

  // disabling clears the timer: count must stay put after the interval passes
  const off = await api(app, 'PUT', '/api/features/config/dreaming', { enabled: false });
  assert.equal(off.status, 200);
  const countAtDisable = (await dreamRuns()).length;
  await sleep(1300);
  assert.equal((await dreamRuns()).length, countAtDisable, 'no scheduled dream after disabling');

  // re-arm: enable again with interval 1000 -> another scheduled run happens
  await api(app, 'PUT', '/api/features/config/dreaming', { enabled: true, intervalMs: 1000 });
  await waitFor(async () => (await dreamRuns()).length > countAtDisable, { timeoutMs: 5000 });
  await api(app, 'PUT', '/api/features/config/dreaming', { enabled: false });
});

test('p2: proactive scheduler is disabled by default, arms on config change and stops on disable', async (t) => {
  const { app, mock } = await setup(t);
  const scheduled = async () => (await api(app, 'GET', '/api/audit?type=proactive_run&limit=200')).body.entries
    .filter((e) => e.data && e.data.trigger === 'schedule');

  await sleep(300);
  assert.equal(mock.state.requests.filter((r) => r.system.includes('proactive assistant')).length, 0);

  // intervalMs has a 30s floor; fake the interval clock so this test stays fast
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
  const put = await api(app, 'PUT', '/api/features/config/proactive', { enabled: true, intervalMs: 1000 });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.body.config.intervalMs, 30000, 'intervalMs is clamped to the 30s floor');
  t.mock.timers.tick(29999);
  await sleep(80);
  assert.equal((await scheduled()).length, 0, 'scheduled proactive scan does not run before the clamped interval');
  t.mock.timers.tick(1);
  const entries = await waitFor(async () => {
    const e = await scheduled();
    return e.length >= 1 ? e : null;
  }, { timeoutMs: 5000 });
  assert.ok(entries.length >= 1, 'scheduled proactive scan ran after one interval');
  assert.ok(mock.state.requests.some((r) => r.system.includes('proactive assistant of a personal AI agent')));
  const off = await api(app, 'PUT', '/api/features/config/proactive', { enabled: false });
  assert.equal(off.status, 200);
  t.mock.timers.tick(90000);
  await sleep(80);
  assert.equal((await scheduled()).length, entries.length, 'disabling clears the proactive timer');
});
