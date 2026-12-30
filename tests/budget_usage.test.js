import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureHome, loadConfig, deepMerge } from '../src/config.js';
import { MemoryStore } from '../src/memory/index.js';
import { createEmbedder } from '../src/memory/embeddings.js';
import { ToolRegistry } from '../src/tools/index.js';
import { Agent } from '../src/core/agent.js';
import { startServer } from '../src/server/index.js';
import {
  normalizeBudget,
  computeCostUsd,
  evaluateBudget,
  buildUsageReport,
} from '../src/core/budget.js';

async function setup(t, configPatch = null) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-budget-'));
  ensureHome(home);
  let config = loadConfig({ home, env: {} });
  config.memory.autoExtract = false;
  if (configPatch) config = deepMerge(config, configPatch);
  const embedder = createEmbedder(config.embedding, { env: {} });
  const memory = new MemoryStore({ dbPath: config.dbPath, embedder, config });
  await memory.init();
  const registry = new ToolRegistry({ config, workspace: config.agent.workspace, memory });
  t.after(() => {
    try { memory.close(); } catch { /* ignore */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { config, memory, registry };
}

const usageProvider = (inputTokens, outputTokens) => ({
  name: 'mock',
  model: 'mock-model',
  async *chatStream() {
    yield { type: 'text-delta', text: '完成' };
    yield { type: 'usage', inputTokens, outputTokens };
    yield { type: 'done', finishReason: 'stop' };
  },
});

test('usage ledger records, filters and summarizes token and cost entries', async (t) => {
  const { memory } = await setup(t);
  const a = memory.recordUsage({
    sessionId: 's1',
    runId: 'r1',
    agent: 'spa',
    provider: 'openai',
    model: 'gpt-x',
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.0012,
    source: 'test',
  });
  assert.equal(a.totalTokens, 150);
  memory.recordUsage({
    sessionId: 's1',
    agent: 'local',
    provider: 'local',
    model: 'glimmer_1_5',
    inputTokens: 40,
    outputTokens: 10,
    costUsd: 0,
    source: 'delegated_run',
  });
  memory.recordUsage({ sessionId: 's2', agent: 'dsh', provider: 'dsh', inputTokens: 7, outputTokens: 3 });

  const list = memory.listUsage({ sessionId: 's1', limit: 10 });
  assert.equal(list.length, 2);
  assert.equal(list[0].source, 'delegated_run');
  const summary = memory.usageSummary({ sessionId: 's1' });
  assert.equal(summary.entries, 2);
  assert.equal(summary.totalTokens, 200);
  assert.equal(summary.costUsd, 0.0012);
  assert.deepEqual(summary.byAgent.local, {
    entries: 1, inputTokens: 40, outputTokens: 10, totalTokens: 50, costUsd: 0,
  });
  const all = memory.usageSummary();
  assert.equal(all.entries, 3);
  assert.equal(all.totalTokens, 210);
  assert.equal(all.costUsd, 0.0012);
  assert.ok(all.byDay.length >= 1);
});

test('budget helpers normalize limits and compute pricing', () => {
  assert.deepEqual(normalizeBudget({ budget: { maxTotalTokensPerRun: '100', maxTotalTokensPerDay: -5 } }), {
    maxTotalTokensPerRun: 100,
    maxTotalTokensPerDay: 0,
    warnAtPercent: 80,
  });
  assert.equal(computeCostUsd({
    usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
    provider: 'openai',
    model: 'gpt-x',
    pricing: { 'openai/gpt-x': { inputPer1M: 2, outputPer1M: 8 } },
  }), 6);
  assert.equal(computeCostUsd({ usage: { inputTokens: 10, outputTokens: 10 }, pricing: {} }), null);
  const over = evaluateBudget({
    config: { budget: { maxTotalTokensPerRun: 100, maxTotalTokensPerDay: 1000 } },
    runTokens: 101,
    dayTokens: 50,
  });
  assert.equal(over.exceeded, true);
  assert.equal(over.exceededRun, true);
  assert.match(over.message, /单次运行/);
});

test('Agent emits budget_warning, stops on BUDGET_EXCEEDED and writes the usage ledger', async (t) => {
  const { config, memory, registry } = await setup(t, {
    budget: { maxTotalTokensPerRun: 100, maxTotalTokensPerDay: 0, warnAtPercent: 80 },
  });
  const session = memory.createSession({ title: 'budget' });
  const agent = new Agent({
    memory,
    provider: usageProvider(50, 40),
    registry,
    config,
    workspace: config.agent.workspace,
  });
  const events = [];
  const result = await agent.run({ sessionId: session.id, input: '你好', runId: 'run-warn', onEvent: (e) => events.push(e) });
  assert.equal(result.answer, '完成');
  const warning = events.find((e) => e.type === 'budget_warning');
  assert.ok(warning);
  assert.equal(warning.runTokens, 90);
  assert.equal(warning.runPercent, 90);
  let rows = memory.listUsage({ sessionId: session.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].totalTokens, 90);
  assert.equal(rows[0].agent, 'spa');
  assert.equal(rows[0].model, 'mock-model');

  const overAgent = new Agent({
    memory,
    provider: usageProvider(60, 50),
    registry,
    config,
    workspace: config.agent.workspace,
  });
  const overEvents = [];
  await assert.rejects(
    () => overAgent.run({ sessionId: session.id, input: '继续', runId: 'run-over', onEvent: (e) => overEvents.push(e) }),
    (err) => err?.code === 'BUDGET_EXCEEDED',
  );
  assert.ok(overEvents.some((e) => e.type === 'budget_exceeded'));
  rows = memory.listUsage({ sessionId: session.id });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].totalTokens, 110);
});

test('Usage report exposes daily budget progress', async (t) => {
  const { config, memory } = await setup(t, {
    budget: { maxTotalTokensPerRun: 0, maxTotalTokensPerDay: 1000, warnAtPercent: 80 },
  });
  memory.recordUsage({ inputTokens: 300, outputTokens: 200, provider: 'openai', model: 'gpt-x', costUsd: 0.01 });
  const report = buildUsageReport({ memory, config, limit: 5 });
  assert.equal(report.summary.totalTokens, 500);
  assert.equal(report.budget.todayTokens, 500);
  assert.equal(report.budget.remainingToday, 500);
  assert.equal(report.budget.dayPercent, 50);
  assert.equal(report.budget.exceededToday, false);
  assert.equal(report.recent.length, 1);
});

test('usage and budget REST endpoints expose ledger entries and daily limits', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-usage-api-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-usage-ws-'));
  fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
  const config = {
    provider: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'mock', apiKey: 'x' },
    embedding: { provider: 'hashed' },
    memory: { autoExtract: false },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
    budget: { maxTotalTokensPerRun: 0, maxTotalTokensPerDay: 1000, warnAtPercent: 80 },
    pricing: { 'openai/gpt-x': { inputPer1M: 1, outputPer1M: 2 } },
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  const app = await startServer({ home, port: 0, silent: true, approvalTimeoutMs: 1000 });
  t.after(async () => {
    try { await app.close(); } catch { /* ignore */ }
    for (const dir of [home, workspace]) fs.rmSync(dir, { recursive: true, force: true });
  });
  app.memory.recordUsage({
    sessionId: 's-api', runId: 'r-api', agent: 'spa', provider: 'openai', model: 'gpt-x',
    inputTokens: 120, outputTokens: 30, costUsd: 0.00018, source: 'test',
  });
  const usage = await (await fetch(`${app.url}/api/usage?sessionId=s-api`, { signal: AbortSignal.timeout(15000) })).json();
  assert.equal(usage.summary.totalTokens, 150);
  assert.equal(usage.budget.todayTokens, 150);
  assert.equal(usage.budget.remainingToday, 850);
  const ledger = await (await fetch(`${app.url}/api/usage/ledger?sessionId=s-api&limit=10`, { signal: AbortSignal.timeout(15000) })).json();
  assert.equal(ledger.total, 1);
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.entries[0].model, 'gpt-x');
  const budget = await (await fetch(`${app.url}/api/budget`, { signal: AbortSignal.timeout(15000) })).json();
  assert.equal(budget.budget.maxTotalTokensPerDay, 1000);
  assert.equal(budget.today.totalTokens, 150);
  assert.deepEqual(budget.pricing['openai/gpt-x'], { inputPer1M: 1, outputPer1M: 2 });
  const bad = await fetch(`${app.url}/api/usage/ledger?since=not-a-date`, { signal: AbortSignal.timeout(15000) });
  assert.equal(bad.status, 400);
});
