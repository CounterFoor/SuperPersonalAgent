import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureHome, loadConfig, deepMerge } from '../src/config.js';
import { MemoryStore } from '../src/memory/index.js';
import { ToolRegistry } from '../src/tools/index.js';
import { Agent, AgentError, AgentAbortError, planToolCallBatches, executeToolCalls } from '../src/core/agent.js';
import { Watchdog } from '../src/core/watchdog.js';
import { delegateTask, RestrictedToolRegistry, selectAllowedTools } from '../src/core/delegator.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const textEvents = (text, finish = 'stop') => [
  { type: 'text-delta', text },
  { type: 'usage', inputTokens: 10, outputTokens: 5 },
  { type: 'done', finishReason: finish },
];

function toolCallEvents(toolCalls) {
  return [
    ...toolCalls.map((tc) => ({
      type: 'tool-call',
      id: tc.id,
      name: tc.name,
      arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
    })),
    { type: 'done', finishReason: 'tool_calls' },
  ];
}

/** Scripted mock provider. */
function mockProvider(handler, { name = 'mock', model = 'mock-model' } = {}) {
  const requests = [];
  return {
    name,
    model,
    requests,
    async *chatStream(req, { signal } = {}) {
      requests.push(req);
      const idx = requests.length - 1;
      const step = await handler(req, idx, signal);
      if (!step) return;
      if (step.delayMs) await sleep(step.delayMs);
      if (step.throw) throw step.throw;
      for await (const ev of step.events ?? step) yield ev;
    },
  };
}

async function setup(t, { configPatch = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-p1-agent-'));
  ensureHome(home);
  let config = loadConfig({ home, env: {} });
  config.memory.autoExtract = false;
  if (configPatch) config = deepMerge(config, configPatch);
  const memory = new MemoryStore({ dbPath: config.dbPath, config });
  await memory.init();
  const registry = new ToolRegistry({ config, workspace: config.agent.workspace, memory });
  const session = memory.createSession({ title: 'p1-test' });
  t.after(() => {
    try { memory.close(); } catch { /* ignore */ }
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { home, config, memory, registry, session };
}

function addTool(registry, def) {
  const ok = registry.register({
    description: def.description ?? def.name,
    parameters: def.parameters ?? { type: 'object', properties: {} },
    risk: 'read',
    parallelSafe: true,
    ...def,
  }, { override: true });
  assert.equal(ok, true, `tool ${def.name} registered`);
}

// ---------------------------------------------------------------------------
// S8 Watchdog unit
// ---------------------------------------------------------------------------

test('Watchdog fires onStall exactly once after stallMs and can be stopped', () => {
  let now = 1000;
  let tick = null;
  let cleared = null;
  const stalls = [];
  const wd = new Watchdog({
    stallMs: 100,
    intervalMs: 25,
    getLastProgress: () => 950,
    onStall: (info) => stalls.push(info),
    setIntervalImpl: (fn, ms) => {
      assert.equal(ms, 25);
      tick = fn;
      return { id: 1 };
    },
    clearIntervalImpl: (t) => { cleared = t; },
    nowImpl: () => now,
  });
  wd.start();
  assert.equal(typeof tick, 'function');
  assert.equal(wd.check(), false);
  now = 1010;
  assert.equal(wd.check(), false);
  now = 1100;
  assert.equal(wd.check(), true);
  assert.equal(stalls.length, 1);
  assert.ok(stalls[0].elapsedMs >= 100);
  assert.deepEqual(cleared, { id: 1 });
  // Second tick after firing does nothing (timer stopped, single fire).
  now = 5000;
  assert.equal(wd.check(), false);
  assert.equal(stalls.length, 1);
  wd.start();
  wd.stop();
  assert.equal(wd.running, false);
  assert.equal(stalls.length, 1);
});

test('Watchdog start is a no-op when stallMs is not positive', () => {
  let called = false;
  const wd = new Watchdog({
    stallMs: 0,
    intervalMs: 10,
    setIntervalImpl: () => { called = true; return 1; },
    clearIntervalImpl: () => {},
  });
  wd.start();
  assert.equal(called, false);
  assert.equal(wd.running, false);
});

// ---------------------------------------------------------------------------
// S19 Parallel read-only tool execution
// ---------------------------------------------------------------------------

test('planToolCallBatches groups consecutive parallel-safe reads and serializes barriers', () => {
  const tools = {
    r1: { name: 'r1', risk: 'read', parallelSafe: true },
    r2: { name: 'r2', risk: 'read', parallelSafe: true },
    r3: { name: 'r3', risk: 'read', parallelSafe: true },
    w1: { name: 'w1', risk: 'write', parallelSafe: false },
    notSafe: { name: 'notSafe', risk: 'read', parallelSafe: false },
  };
  const registry = { get: (name) => tools[name] || null };
  const calls = [
    { id: 'a', name: 'r1' },
    { id: 'b', name: 'r2' },
    { id: 'c', name: 'w1' },
    { id: 'd', name: 'r3' },
    { id: 'e', name: 'notSafe' },
    { id: 'f', name: 'r1' },
  ];
  const batches = planToolCallBatches(calls, { registry, maxParallel: 4 });
  assert.deepEqual(
    batches.map((b) => ({ parallel: b.parallel, ids: b.calls.map((c) => c.id) })),
    [
      { parallel: true, ids: ['a', 'b'] },
      { parallel: false, ids: ['c'] },
      { parallel: true, ids: ['d'] },
      { parallel: false, ids: ['e'] },
      { parallel: true, ids: ['f'] },
    ],
  );
  // maxParallel caps a long run of parallel-safe calls.
  const capped = planToolCallBatches(
    ['1', '2', '3', '4', '5'].map((id) => ({ id, name: 'r1' })),
    { registry, maxParallel: 2 },
  );
  assert.deepEqual(capped.map((b) => b.calls.map((c) => c.id)), [['1', '2'], ['3', '4'], ['5']]);
  assert.ok(capped.every((b) => b.parallel));
});

test('executeToolCalls runs parallel batch concurrently but applies results in original order', async () => {
  const tools = { r1: { name: 'r1', risk: 'read', parallelSafe: true }, r2: { name: 'r2', risk: 'read', parallelSafe: true } };
  const registry = { get: (n) => tools[n] || null };
  const timeline = [];
  const applied = [];
  await executeToolCalls({
    toolCalls: [{ id: 'a', name: 'r1' }, { id: 'b', name: 'r2' }],
    registry,
    maxParallel: 4,
    prepare: async (tc) => ({ tc }),
    invoke: async ({ tc }) => {
      timeline.push(`start:${tc.id}`);
      await sleep(tc.id === 'a' ? 40 : 10);
      timeline.push(`end:${tc.id}`);
      return `out-${tc.id}`;
    },
    apply: async (p, result) => { applied.push(`${p.tc.id}=${result}`); },
  });
  // Both started before either finished => concurrent.
  assert.deepEqual(timeline.slice(0, 2).sort(), ['start:a', 'start:b']);
  // Applied in original order regardless of completion order.
  assert.deepEqual(applied, ['a=out-a', 'b=out-b']);
});

test('agent runs consecutive read-only parallelSafe tools concurrently, keeps barriers serial and preserves order/evidence', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' }, context: { maxParallelToolCalls: 4 } },
  });
  let active = 0;
  let maxActive = 0;
  const timeline = [];
  const makeRead = (name, delay) => ({
    name,
    description: name,
    risk: 'read',
    parallelSafe: true,
    parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    handler: async ({ tag }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      timeline.push(`start:${name}:${tag}`);
      await sleep(delay);
      timeline.push(`end:${name}:${tag}`);
      active -= 1;
      return `result-${tag}`;
    },
  });
  addTool(registry, makeRead('read_slow_a', 50));
  addTool(registry, makeRead('read_slow_b', 50));
  addTool(registry, {
    name: 'write_barrier',
    description: 'write barrier',
    risk: 'write',
    parallelSafe: false,
    parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    handler: async ({ tag }) => {
      timeline.push(`start:write_barrier:${tag}`);
      await sleep(20);
      timeline.push(`end:write_barrier:${tag}`);
      return `wrote-${tag}`;
    },
  });

  const provider = mockProvider(async (req, idx) => {
    if (idx === 0) {
      return {
        events: toolCallEvents([
          { id: 'call_a', name: 'read_slow_a', arguments: { tag: 'a' } },
          { id: 'call_b', name: 'read_slow_b', arguments: { tag: 'b' } },
          { id: 'call_c', name: 'write_barrier', arguments: { tag: 'c' } },
          { id: 'call_d', name: 'read_slow_a', arguments: { tag: 'd' } },
        ]),
      };
    }
    return { events: textEvents('all done') };
  });
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  const result = await agent.run({ sessionId: session.id, input: 'run tools', onEvent: (e) => events.push(e) });

  assert.equal(result.answer, 'all done');
  assert.ok(maxActive >= 2, `expected concurrent read execution, maxActive=${maxActive}`);

  // Barrier semantics: both reads a/b end before the write starts, and write ends before read d starts.
  assert.ok(timeline.indexOf('end:read_slow_a:a') < timeline.indexOf('start:write_barrier:c'));
  assert.ok(timeline.indexOf('end:read_slow_b:b') < timeline.indexOf('start:write_barrier:c'));
  assert.ok(timeline.indexOf('end:write_barrier:c') < timeline.indexOf('start:read_slow_a:d'));

  // tool_result events are emitted in original call order and paired by id.
  const toolResults = events.filter((e) => e.type === 'tool_result');
  assert.deepEqual(toolResults.map((e) => e.id), ['call_a', 'call_b', 'call_c', 'call_d']);
  assert.deepEqual(toolResults.map((e) => e.output), ['result-a', 'result-b', 'wrote-c', 'result-d']);
  assert.ok(toolResults.every((e) => e.ok === true));

  // tool_call events exist for every call id.
  assert.deepEqual(
    events.filter((e) => e.type === 'tool_call').map((e) => e.id),
    ['call_a', 'call_b', 'call_c', 'call_d'],
  );

  // Evidence and persisted tool rows follow original order.
  const evidenceIds = result.task.evidence.map((e) => e.id);
  assert.deepEqual(evidenceIds, ['call_a', 'call_b', 'call_c', 'call_d']);
  const toolRows = memory.getMessages(session.id).filter((r) => r.role === 'tool');
  assert.deepEqual(toolRows.map((r) => r.toolCallId), ['call_a', 'call_b', 'call_c', 'call_d']);
  assert.deepEqual(toolRows.map((r) => r.name), ['read_slow_a', 'read_slow_b', 'write_barrier', 'read_slow_a']);

  // Final provider request contains tool messages in order.
  const wireTool = provider.requests[1].messages.filter((m) => m.role === 'tool');
  assert.deepEqual(wireTool.map((m) => m.toolCallId), ['call_a', 'call_b', 'call_c', 'call_d']);
});

test('maxParallelToolCalls caps how many read-only tools run at once', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' }, context: { maxParallelToolCalls: 2 } },
  });
  let active = 0;
  let maxActive = 0;
  addTool(registry, {
    name: 'read_cap',
    description: 'read cap',
    risk: 'read',
    parallelSafe: true,
    parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    handler: async ({ tag }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(25);
      active -= 1;
      return `ok-${tag}`;
    },
  });
  const provider = mockProvider(async (req, idx) => {
    if (idx === 0) {
      return {
        events: toolCallEvents([
          { id: 't1', name: 'read_cap', arguments: { tag: '1' } },
          { id: 't2', name: 'read_cap', arguments: { tag: '2' } },
          { id: 't3', name: 'read_cap', arguments: { tag: '3' } },
          { id: 't4', name: 'read_cap', arguments: { tag: '4' } },
        ]),
      };
    }
    return { events: textEvents('done') };
  });
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  await agent.run({ sessionId: session.id, input: 'cap test', onEvent: (e) => events.push(e) });
  assert.equal(maxActive, 2);
  assert.deepEqual(
    events.filter((e) => e.type === 'tool_result').map((e) => e.output),
    ['ok-1', 'ok-2', 'ok-3', 'ok-4'],
  );
});

test('parallel read batch can raise multiple approvals at the same time', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: {
      tools: {
        approval: 'ask',
        hooks: { preToolUse: [{ id: 'ask-read', tool: 'read_needs_ask', action: 'ask', reason: 'confirm' }] },
      },
    },
  });
  addTool(registry, {
    name: 'read_needs_ask',
    description: 'needs approval',
    risk: 'read',
    parallelSafe: true,
    parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    handler: async ({ tag }) => `approved-${tag}`,
  });
  const provider = mockProvider(async (req, idx) => {
    if (idx === 0) {
      return {
        events: toolCallEvents([
          { id: 'ap1', name: 'read_needs_ask', arguments: { tag: 'one' } },
          { id: 'ap2', name: 'read_needs_ask', arguments: { tag: 'two' } },
        ]),
      };
    }
    return { events: textEvents('both approved') };
  });
  let started = 0;
  let releaseAll;
  const gate = new Promise((resolve) => { releaseAll = resolve; });
  let bothStartedResolve;
  const bothStarted = new Promise((resolve) => { bothStartedResolve = resolve; });
  const approvalFn = async () => {
    started += 1;
    if (started >= 2) {
      bothStartedResolve(true);
      releaseAll();
    }
    // If approvals were serialized, the first would never see the second and time out.
    const outcome = await Promise.race([
      gate.then(() => 'approved'),
      sleep(300).then(() => 'timeout'),
    ]);
    return outcome === 'approved';
  };
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  const result = await agent.run({ sessionId: session.id, input: 'ask both', onEvent: (e) => events.push(e), onApproval: approvalFn });
  await bothStarted;
  assert.equal(started, 2);
  assert.equal(result.answer, 'both approved');
  const results = events.filter((e) => e.type === 'tool_result');
  assert.deepEqual(results.map((e) => e.ok), [true, true]);
  assert.deepEqual(results.map((e) => e.output), ['approved-one', 'approved-two']);
});

// ---------------------------------------------------------------------------
// S3 inline/spill memory budget and chained recall
// ---------------------------------------------------------------------------

test('memory budget spills long memories as summaries, emits spill/linked info and passes spillIds to tools', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' }, memory: { maxInjectChars: 500, topK: 6 } },
  });
  const m1 = await memory.addMemory({ content: 'alpha ' + 'A'.repeat(100), kind: 'fact', dedupe: false });
  const m2 = await memory.addMemory({ content: 'beta ' + 'B'.repeat(350), kind: 'fact', dedupe: false });
  const m3 = await memory.addMemory({ content: 'gamma ' + 'C'.repeat(350), kind: 'fact', dedupe: false });
  const linked = await memory.addMemory({ content: 'linked-zeta fact', kind: 'fact', dedupe: false });
  const byId = new Map([m1.memory, m2.memory, m3.memory, linked.memory].map((m) => [m.id, m]));
  const pageCalls = [];
  memory.searchMemoriesPage = async (query, opts) => {
    pageCalls.push({ query, opts });
    // linkedIds intentionally includes m1 (already an item) which must be filtered out.
    return { items: [m1.memory, m2.memory, m3.memory], nextCursor: null, linkedIds: [linked.id, m1.id] };
  };
  memory.getMemoriesByIds = async (ids) => ids.map((id) => byId.get(id)).filter(Boolean);

  let capturedCtx = null;
  addTool(registry, {
    name: 'check_spill',
    description: 'capture ctx spill info',
    risk: 'read',
    parallelSafe: true,
    parameters: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      capturedCtx = ctx;
      return 'seen';
    },
  });
  const provider = mockProvider(async (req, idx) => {
    if (idx === 0) return { events: toolCallEvents([{ id: 'sp1', name: 'check_spill', arguments: {} }]) };
    return { events: textEvents('memory handled') };
  });
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  const result = await agent.run({ sessionId: session.id, input: '预算测试', onEvent: (e) => events.push(e) });
  assert.equal(result.answer, 'memory handled');

  assert.equal(pageCalls.length, 1);
  assert.equal(pageCalls[0].query, '预算测试');
  assert.equal(pageCalls[0].opts.k, 6);
  assert.equal(pageCalls[0].opts.cursor, null);
  assert.equal(pageCalls[0].opts.linkedDepth, 1);

  const memEvent = events.find((e) => e.type === 'memory_context');
  assert.ok(memEvent);
  assert.equal(memEvent.spilledCount, 2);
  assert.deepEqual(memEvent.spilledIds, [m2.id, m3.id]);
  assert.deepEqual(memEvent.linkedIds, [linked.id]);
  assert.equal(memEvent.memories.length, 2);
  const inline1 = memEvent.memories.find((m) => m.id === m1.id);
  const inline2 = memEvent.memories.find((m) => m.id === m2.id);
  assert.ok(inline1 && inline1.content === m1.memory.content && !inline1.truncated);
  assert.ok(inline2 && inline2.truncated === true);
  assert.match(inline2.content, /已截断/);
  assert.ok(inline2.content.includes(`memory_search("${m2.id}")`));
  assert.equal(memEvent.memories.some((m) => m.id === m3.id), false);

  const system = provider.requests[0].messages[0].content;
  assert.ok(system.includes(m1.memory.content), 'full memory inlined');
  assert.ok(system.includes(m2.id));
  assert.ok(system.includes('已截断'));
  assert.ok(system.includes(`memory_search("${m2.id}")`));
  assert.equal(system.includes('B'.repeat(200)), false, 'long memory must not be inlined in full');
  assert.equal(system.includes(m3.id), false, 'unbudgeted memory omitted from prompt');
  assert.ok(system.includes('Some memories are stored but omitted; call memory_search with a more specific query to retrieve them.'));
  assert.ok(system.includes(linked.id), 'linked memory shown in prompt');
  assert.ok(system.includes('linked-zeta fact'));

  // Tool ctx receives spill info.
  assert.ok(capturedCtx);
  assert.deepEqual(capturedCtx.spillIds, [m2.id, m3.id]);
  assert.equal(capturedCtx.spill.count, 2);
  assert.deepEqual(capturedCtx.spill.ids, [m2.id, m3.id]);

  // recordMemoryAccess touched inline memories only.
  assert.ok(memory.getMemory(m1.id).accessCount >= 1);
  assert.ok(memory.getMemory(m2.id).accessCount >= 1);
});

test('memory retrieval falls back to searchMemories when searchMemoriesPage is unavailable', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' }, memory: { maxInjectChars: 320, topK: 4 } },
  });
  const items = [
    { id: 'legacy-1', kind: 'fact', content: 'legacy short fact', score: 0.9 },
    { id: 'legacy-2', kind: 'fact', content: 'legacy-long ' + 'Z'.repeat(300), score: 0.8 },
  ];
  let fallbackCalls = 0;
  memory.searchMemoriesPage = undefined;
  memory.searchMemories = async (query, opts) => {
    fallbackCalls += 1;
    assert.equal(query, '回退检索');
    assert.equal(opts.k, 4);
    return items;
  };
  const provider = mockProvider(async () => ({ events: textEvents('fallback ok') }));
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  const result = await agent.run({ sessionId: session.id, input: '回退检索', onEvent: (e) => events.push(e) });
  assert.equal(result.answer, 'fallback ok');
  assert.equal(fallbackCalls, 1);
  const memEvent = events.find((e) => e.type === 'memory_context');
  assert.ok(memEvent);
  assert.equal(memEvent.spilledCount, 1);
  assert.equal('linkedIds' in memEvent, false);
  assert.equal(memEvent.memories.length, 2);
  assert.equal(memEvent.memories[0].id, 'legacy-1');
  assert.ok(!memEvent.memories[0].truncated);
  assert.equal(memEvent.memories[1].id, 'legacy-2');
  assert.equal(memEvent.memories[1].truncated, true);
  assert.match(memEvent.memories[1].content, /已截断/);
  const system = provider.requests[0].messages[0].content;
  assert.ok(system.includes('legacy short fact'));
  assert.ok(system.includes('legacy-2'));
  assert.ok(system.includes('已截断'));
  assert.ok(system.includes('Some memories are stored but omitted; call memory_search with a more specific query to retrieve them.'));
});

// ---------------------------------------------------------------------------
// S17 read-only failure reflection
// ---------------------------------------------------------------------------

test('failing read-only tool records reflection_step once with memory tags and stays in evidence', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' }, task: { reflection: true } },
  });
  addTool(registry, {
    name: 'bad_read',
    description: 'always fails',
    risk: 'read',
    parallelSafe: true,
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    handler: async () => { throw new Error('boom-read'); },
  });
  const provider = mockProvider(async (req, idx) => {
    if (idx === 0) return { events: toolCallEvents([{ id: 'r1', name: 'bad_read', arguments: { q: 'same' } }]) };
    if (idx === 1) return { events: toolCallEvents([{ id: 'r2', name: 'bad_read', arguments: { q: 'same' } }]) };
    return { events: textEvents('failed but recovered') };
  });
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  const result = await agent.run({ sessionId: session.id, input: '读失败测试', onEvent: (e) => events.push(e) });

  const reflections = result.task.reflections.filter((r) => r.kind === 'reflection_step');
  assert.equal(reflections.length, 1, 'same failing read signature reflects only once');
  assert.equal(reflections[0].reflection_step, true);
  assert.equal(reflections[0].tool, 'bad_read');

  const failedEvidence = result.task.evidence.filter((e) => e.tool === 'bad_read' && e.ok === false);
  assert.equal(failedEvidence.length, 2, 'failed reads still enter evidence');
  assert.ok(failedEvidence.every((e) => e.risk === 'read'));

  // Reflection memory is proposed as insight with the reflection_step tag.
  const pending = memory.listMemories({ status: 'pending', limit: 20 });
  const reflectionMemory = pending.find((m) => Array.isArray(m.tags) && m.tags.includes('reflection_step'));
  assert.ok(reflectionMemory, 'reflection_step tag stored on memory');
  assert.equal(reflectionMemory.kind, 'insight');

  const reflectionEvents = events.filter((e) => e.type === 'task_reflection' && e.kind === 'reflection_step');
  assert.equal(reflectionEvents.length, 1);
  assert.equal(reflectionEvents[0].reflection_step, true);
});

// ---------------------------------------------------------------------------
// S8 Watchdog agent integration + lastProgressAt
// ---------------------------------------------------------------------------

test('agent watchdog aborts a stalled run with WATCHDOG_STOP, audits and finishes task stalled', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { watchdog: { enabled: true, stallMs: 30, intervalMs: 5 } },
  });
  const provider = {
    name: 'hang',
    model: 'hang-model',
    requests: 0,
    async *chatStream(req, { signal } = {}) {
      this.requests += 1;
      yield { type: 'text-delta', text: 'working' };
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  const started = Date.now();
  await assert.rejects(
    () => agent.run({ sessionId: session.id, input: 'watchdog test', onEvent: (e) => events.push(e) }),
    (err) => err instanceof AgentError && err.code === 'WATCHDOG_STOP',
  );
  assert.ok(Date.now() - started < 5000);
  const taskStarted = events.find((e) => e.type === 'task_started');
  assert.ok(taskStarted && taskStarted.taskId);
  const task = memory.getTask(taskStarted.taskId);
  assert.equal(task.status, 'stalled');
  assert.equal(task.error, 'watchdog stop');
  assert.equal(typeof task.lastProgressAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(task.lastProgressAt)));

  const audits = memory.listAudit({ limit: 50 }).filter((e) => e.type === 'watchdog_stop');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].data.taskId, task.id);
  assert.ok(audits[0].data.elapsedMs >= 30);
  assert.equal(typeof audits[0].data.lastProgressAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(audits[0].data.lastProgressAt)));

  // The watchdog stopped: no further audit entries appear later.
  await sleep(50);
  assert.equal(memory.listAudit({ limit: 50 }).filter((e) => e.type === 'watchdog_stop').length, 1);
});

test('agent task patches include lastProgressAt across steps and tool results', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' } },
  });
  const patches = [];
  const originalUpdateTask = memory.updateTask.bind(memory);
  memory.updateTask = (id, patch = {}) => {
    patches.push(patch);
    return originalUpdateTask(id, patch);
  };
  addTool(registry, {
    name: 'read_progress',
    description: 'ok',
    risk: 'read',
    parallelSafe: true,
    parameters: { type: 'object', properties: {} },
    handler: async () => 'progress-ok',
  });
  const provider = mockProvider(async (req, idx) => {
    if (idx === 0) return { events: toolCallEvents([{ id: 'p1', name: 'read_progress', arguments: {} }]) };
    return { events: textEvents('progress done') };
  });
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const result = await agent.run({ sessionId: session.id, input: 'progress test' });
  assert.equal(result.answer, 'progress done');
  assert.ok(patches.length > 0);
  const isoPatches = patches.filter((p) => typeof p.lastProgressAt === 'string');
  assert.ok(isoPatches.length > 0, 'updateTask patches carry lastProgressAt');
  for (const p of isoPatches) {
    assert.ok(!Number.isNaN(Date.parse(p.lastProgressAt)), `invalid ISO: ${p.lastProgressAt}`);
  }
  const task = memory.getTask(result.taskId);
  assert.equal(typeof task.lastProgressAt, 'string');
});

// ---------------------------------------------------------------------------
// S8 STOP hook integration
// ---------------------------------------------------------------------------

test('stop hook denies final answer with STOP_HOOK_DENIED, writes audit and fails the task', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: {
      tools: {
        approval: 'allow',
        hooks: { stop: [{ id: 'no-forbidden', match: 'forbidden', action: 'deny', reason: 'bad answer' }] },
      },
    },
  });
  const provider = mockProvider(async () => ({ events: textEvents('this is forbidden') }));
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  await assert.rejects(
    () => agent.run({ sessionId: session.id, input: 'stop hook test', onEvent: (e) => events.push(e) }),
    (err) => err instanceof AgentError && err.code === 'STOP_HOOK_DENIED',
  );
  const started = events.find((e) => e.type === 'task_started');
  const task = memory.getTask(started.taskId);
  assert.equal(task.status, 'failed');
  assert.match(task.error, /bad answer/);

  const audits = memory.listAudit({ limit: 50 }).filter((e) => e.type === 'stop_hook_denied');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].data.taskId, task.id);
  assert.deepEqual(audits[0].data.reasons, ['bad answer']);
});

test('agent stays compatible when registry has no runStopHooks method', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' } },
  });
  const legacyRegistry = {
    config: registry.config,
    workspace: registry.workspace,
    memory: registry.memory,
    get: (name) => registry.get(name),
    has: (name) => registry.has(name),
    list: () => registry.list(),
    schemas: () => registry.schemas(),
    execute: (name, args, ctx) => registry.execute(name, args, ctx),
  };
  assert.equal(typeof legacyRegistry.runStopHooks, 'undefined');
  const provider = mockProvider(async () => ({ events: textEvents('legacy ok') }));
  const agent = new Agent({ memory, provider, registry: legacyRegistry, config, workspace: config.agent.workspace });
  const result = await agent.run({ sessionId: session.id, input: 'no stop hooks' });
  assert.equal(result.answer, 'legacy ok');
});

// ---------------------------------------------------------------------------
// S1 delegation
// ---------------------------------------------------------------------------

test('delegateTask runs a worker in a new session with restricted read-only tools by default', async (t) => {
  const { config, memory, registry, session } = await setup(t, {
    configPatch: { tools: { approval: 'allow' }, memory: { autoExtract: true } },
  });
  addTool(registry, {
    name: 'read_tool',
    description: 'read',
    risk: 'read',
    parallelSafe: true,
    handler: async () => 'read-ok',
  });
  addTool(registry, {
    name: 'write_tool',
    description: 'write',
    risk: 'write',
    parallelSafe: false,
    handler: async () => 'write-ok',
  });
  addTool(registry, {
    name: 'delegated_run',
    description: 'delegated',
    risk: 'exec',
    parallelSafe: false,
    handler: async () => 'delegated-ok',
  });
  const provider = mockProvider(async () => ({ events: textEvents('worker summary answer') }));
  const parentAgent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });

  const result = await delegateTask({
    parentAgent,
    parentSessionId: session.id,
    input: 'summarize things',
  });
  assert.notEqual(result.workerSessionId, session.id);
  const workerSession = memory.getSession(result.workerSessionId);
  assert.equal(workerSession.title, 'Worker: summarize things');
  assert.ok(result.workerTaskId);
  const workerTask = memory.getTask(result.workerTaskId);
  assert.equal(workerTask.status, 'completed');
  assert.equal(workerTask.sessionId, result.workerSessionId);
  assert.equal(result.summary, 'worker summary answer');
  assert.equal(result.steps, 1);
  assert.equal(result.status, 'completed');
  assert.equal(result.verified, true);
  assert.equal(result.usage.totalTokens, 15);

  // Worker ran noExtract: only the worker's single answer request reached the provider.
  assert.equal(provider.requests.length, 1);
  const toolNames = provider.requests[0].tools.map((tool) => tool.name);
  assert.ok(toolNames.includes('read_tool'));
  assert.equal(toolNames.includes('write_tool'), false);
  assert.equal(toolNames.includes('delegated_run'), false);

  // Worker messages live in the worker session, not the parent session.
  const workerRows = memory.getMessages(result.workerSessionId).map((r) => r.role);
  assert.deepEqual(workerRows, ['user', 'assistant']);
  assert.equal(memory.getMessages(session.id).length, 0);

  // Explicit allowedTools keeps existing tools only and still filters delegated_run.
  const explicit = await delegateTask({
    parentAgent,
    input: 'explicit tools',
    allowedTools: ['write_tool', 'delegated_run', 'missing_tool', 'read_tool', 'read_tool'],
  });
  assert.equal(provider.requests.length, 2);
  const explicitTools = provider.requests[1].tools.map((tool) => tool.name).sort();
  assert.deepEqual(explicitTools, ['read_tool', 'write_tool']);
  assert.equal(explicit.status, 'completed');
});

test('RestrictedToolRegistry exposes only allowed tools and rejects disallowed execution', async (t) => {
  const { memory, registry } = await setup(t);
  const delegatedCalls = [];
  addTool(registry, {
    name: 'read_a',
    description: 'read a',
    risk: 'read',
    parallelSafe: true,
    handler: async () => { delegatedCalls.push('read_a'); return 'a-ok'; },
  });
  addTool(registry, {
    name: 'write_b',
    description: 'write b',
    risk: 'write',
    parallelSafe: false,
    handler: async () => { delegatedCalls.push('write_b'); return 'b-ok'; },
  });
  addTool(registry, {
    name: 'delegated_run',
    description: 'delegated',
    risk: 'exec',
    parallelSafe: false,
    handler: async () => { delegatedCalls.push('delegated_run'); return 'run-ok'; },
  });

  assert.deepEqual(selectAllowedTools(registry), ['read_a']);
  assert.deepEqual(selectAllowedTools(registry, ['write_b', 'delegated_run', 'nope']), ['write_b']);
  const restricted = new RestrictedToolRegistry({ registry, allowedNames: ['read_a', 'delegated_run'] });
  assert.equal(restricted.has('read_a'), true);
  assert.equal(restricted.has('write_b'), false);
  assert.equal(restricted.has('delegated_run'), false);
  assert.equal(restricted.get('write_b'), null);
  assert.deepEqual(restricted.names(), ['read_a']);
  assert.deepEqual(restricted.schemas().map((s) => s.name), ['read_a']);
  assert.deepEqual(restricted.list().map((s) => s.name), ['read_a']);

  const blocked = await restricted.execute('write_b', {}, { sessionId: 's' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /not allowed/i);
  assert.deepEqual(delegatedCalls, []);

  const allowed = await restricted.execute('read_a', {}, { sessionId: 's' });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.output, 'a-ok');
  assert.deepEqual(delegatedCalls, ['read_a']);

  const stop = await restricted.runStopHooks('hello');
  assert.equal(stop.blocked, false);
  assert.deepEqual(stop.reasons, []);
  assert.ok(memory);
});

test('delegateTask honors maxSteps in worker config', async (t) => {
  const { config, memory, registry } = await setup(t, {
    configPatch: { tools: { approval: 'allow' } },
  });
  addTool(registry, {
    name: 'read_loop',
    description: 'read',
    risk: 'read',
    parallelSafe: true,
    parameters: { type: 'object', properties: { i: { type: 'string' } }, required: ['i'] },
    handler: async ({ i }) => `step-${i}`,
  });
  const provider = mockProvider(async (req, idx) => ({
    events: toolCallEvents([{ id: `loop-${idx}`, name: 'read_loop', arguments: { i: String(idx) } }]),
  }));
  const parentAgent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  await assert.rejects(
    () => delegateTask({ parentAgent, input: 'loop with max steps', maxSteps: 2 }),
    (err) => err instanceof AgentError && err.code === 'MAX_STEPS',
  );
  assert.equal(provider.requests.length, 2);
  const sessions = memory.listSessions({ limit: 10 });
  assert.ok(sessions.some((s) => s.title === 'Worker: loop with max steps'));
});

// ---------------------------------------------------------------------------
// S1 async start()/stop() and concurrent runs
// ---------------------------------------------------------------------------

test('Agent.start returns runId/promise, emits run_start with taskId, and stop(runId) aborts with AgentAbortError', async (t) => {
  const { config, memory, registry, session } = await setup(t);
  let aborted = false;
  const provider = {
    name: 'slow',
    model: 'slow-model',
    async *chatStream(req, { signal } = {}) {
      yield { type: 'text-delta', text: 'partial' };
      await new Promise((resolve, reject) => {
        const onAbort = () => { aborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const events = [];
  const { runId, promise } = agent.start({ sessionId: session.id, input: 'start stop test', onEvent: (e) => events.push(e) });
  assert.equal(typeof runId, 'string');
  assert.ok(runId.length > 0);
  assert.ok(promise && typeof promise.then === 'function');

  // Wait until the provider is hanging (the run has emitted its startup events).
  for (let i = 0; i < 100 && !events.some((e) => e.type === 'text_delta'); i++) await sleep(5);
  const runStart = events.find((e) => e.type === 'run_start');
  assert.ok(runStart, 'run_start emitted by start()');
  assert.equal(runStart.runId, runId);
  assert.ok(runStart.taskId, 'run_start carries taskId');
  assert.equal(agent.activeRuns().some((r) => r.runId === runId), true);

  assert.equal(agent.stop(runId), true);
  await assert.rejects(promise, (err) => err instanceof AgentAbortError && err.code === 'ABORTED');
  await sleep(10);
  assert.equal(aborted, true);
  const task = memory.getTask(runStart.taskId);
  assert.equal(task.status, 'cancelled');
  assert.equal(agent.activeRuns().length, 0);
  assert.equal(agent.stop(runId), false);
  // Partial streamed text was persisted as aborted.
  const rows = memory.getMessages(session.id);
  assert.ok(rows.some((r) => r.role === 'assistant' && r.content === 'partial' && r.metadata && r.metadata.aborted === true));
});

test('Agent.start supports concurrent runs on one Agent; stop(runId) is selective and stop() aborts all', async (t) => {
  const { config, memory, registry, session } = await setup(t);
  const session2 = memory.createSession({ title: 'p1-test-2' });
  const provider = mockProvider(async (req, idx, signal) => {
    const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
    if (lastUser && String(lastUser.content).includes('HANG')) {
      return {
        events: (async function* hang() {
          yield { type: 'text-delta', text: 'hanging' };
          await new Promise((resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal?.aborted) return onAbort();
            signal?.addEventListener('abort', onAbort, { once: true });
          });
        })(),
      };
    }
    await sleep(20);
    return { events: textEvents('finished-' + idx) };
  });
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });

  // Run 1 hangs on session 1, run 2 completes normally on session 2: stop(run1) only aborts run 1.
  const events1 = [];
  const run1 = agent.start({ sessionId: session.id, input: 'HANG one', onEvent: (e) => events1.push(e) });
  const run2 = agent.start({ sessionId: session2.id, input: 'quick two' });
  for (let i = 0; i < 100 && !events1.some((e) => e.type === 'text_delta'); i++) await sleep(5);
  assert.equal(agent.activeRuns().length, 2);
  assert.equal(agent.stop(run1.runId), true);
  await assert.rejects(run1.promise, (err) => err instanceof AgentAbortError && err.code === 'ABORTED');
  const result2 = await run2.promise;
  assert.match(result2.answer, /^finished-/);
  assert.equal(agent.activeRuns().length, 0);

  assert.equal(memory.listTasks({ limit: 20, sessionId: session.id })[0].status, 'cancelled');
  assert.equal(memory.listTasks({ limit: 20, sessionId: session2.id })[0].status, 'completed');

  // Two hanging runs on the SAME session: stop() without runId aborts both, no per-session lock.
  const hangProvider = {
    name: 'always-hang',
    model: 'hang-model',
    started: 0,
    async *chatStream(req, { signal } = {}) {
      this.started += 1;
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const hangAgent = new Agent({ memory, provider: hangProvider, registry, config, workspace: config.agent.workspace });
  const run3 = hangAgent.start({ sessionId: session.id, input: 'HANG three' });
  const run4 = hangAgent.start({ sessionId: session.id, input: 'HANG four' });
  for (let i = 0; i < 100 && hangProvider.started < 2; i++) await sleep(5);
  assert.equal(hangProvider.started, 2);
  assert.equal(hangAgent.activeRuns().length, 2);
  assert.equal(hangAgent.stop(), true);
  await assert.rejects(run3.promise, (err) => err instanceof AgentAbortError && err.code === 'ABORTED');
  await assert.rejects(run4.promise, (err) => err instanceof AgentAbortError && err.code === 'ABORTED');
  await sleep(10);
  assert.equal(hangAgent.activeRuns().length, 0);
  assert.equal(hangAgent.stop(), false);
  const cancelled = memory.listTasks({ limit: 20, sessionId: session.id }).filter((task) => task.status === 'cancelled');
  assert.equal(cancelled.length, 3);
});

test('Agent.start links an external AbortSignal to its run controller', async (t) => {
  const { config, memory, registry, session } = await setup(t);
  const provider = {
    name: 'slow',
    model: 'slow-model',
    async *chatStream(req, { signal } = {}) {
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const agent = new Agent({ memory, provider, registry, config, workspace: config.agent.workspace });
  const external = new AbortController();
  const { promise } = agent.start({ sessionId: session.id, input: 'external abort', signal: external.signal });
  await sleep(20);
  external.abort();
  await assert.rejects(promise, (err) => err instanceof AgentAbortError && err.code === 'ABORTED');
  await sleep(10);
  assert.equal(agent.activeRuns().length, 0);
});
