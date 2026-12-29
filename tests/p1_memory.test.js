import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { MemoryStore } from '../src/memory/index.js';
import { extractMemories } from '../src/memory/consolidation.js';

function tmpDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-p1-memory-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return path.join(dir, 'spa.db');
}

const LAYERED_CONFIG = {
  memory: {
    layers: {
      enabled: true,
      blocks: { human: 40, persona: 40, active_task: 12, general: 20 },
    },
  },
};

async function makeStore(t, config = {}) {
  const store = new MemoryStore({ dbPath: tmpDb(t), config });
  await store.init();
  t.after(() => store.close());
  return store;
}

test('S9 layered profile: blocks, per-block cap, patch, stats', async (t) => {
  const store = await makeStore(t, LAYERED_CONFIG);
  const human = store.setProfile('称呼', '小林', { importance: 0.9, block: 'human' });
  assert.equal(human.block, 'human');
  store.setProfile('偏好', '早起手冲咖啡', { block: 'persona' });
  store.setProfile('任务', '一个比较长的当前任务内容需要被截断', { block: 'active_task' });
  // Updating without a block keeps the existing block.
  const kept = store.setProfile('偏好', '晚起速溶咖啡');
  assert.equal(kept.block, 'persona');
  // Unknown block falls back to human.
  assert.equal(store.setProfile('杂项', '值', { block: 'nope' }).block, 'human');

  assert.equal(store.listProfile({ block: 'persona' }).length, 1);
  assert.equal(store.listProfile().every((p) => typeof p.block === 'string'), true);

  const text = store.getProfileText(4000);
  assert.match(text, /<core_memory block="human">/);
  assert.match(text, /<core_memory block="persona">/);
  assert.match(text, /<core_memory block="active_task">/);
  assert.ok(text.includes('称呼: 小林'));
  // active_task block is capped at 12 code points of inner text.
  const active = /<core_memory block="active_task">\n([\s\S]*?)\n<\/core_memory>/.exec(text);
  assert.ok(active);
  assert.ok([...active[1]].length <= 12);

  const total = store.getProfileText(30);
  assert.ok([...total].length <= 30);

  const patch = store.profilePatch({
    block: 'general',
    set: { 城市: '杭州', 语言: '中文' },
    remove: ['杂项'],
  });
  assert.deepEqual(patch.updated.sort(), ['城市', '语言'].sort());
  assert.deepEqual(patch.removed, ['杂项']);
  assert.equal(store.listProfile({ block: 'general' }).length, 2);

  const stats = store.getProfileStats();
  assert.equal(stats.blocks.human.entries, 1);
  assert.equal(stats.blocks.persona.entries, 1);
  assert.equal(stats.blocks.active_task.maxChars, 12);
  assert.equal(stats.blocks.general.entries, 2);
  assert.equal(stats.totalEntries, 5);
  assert.ok(stats.totalChars > 0);
  assert.ok(stats.blocks.human.chars <= stats.blocks.human.maxChars);

  const memStats = store.getMemoryStats();
  assert.equal(memStats.profileEntries, 5);
  assert.equal(memStats.profileBlocks.human.entries, 1);
  assert.equal(memStats.layers.enabled, true);
  assert.equal(memStats.pending, 0);
});

test('S9 legacy config without layers keeps flat profile text', async (t) => {
  const store = await makeStore(t, {});
  store.setProfile('名字', '小林（改）', { importance: 0.9 });
  store.setProfile('偏好', '早起手冲咖啡', { importance: 0.5 });
  assert.equal(store.getProfileText(100), '名字: 小林（改）\n偏好: 早起手冲咖啡');
  assert.ok([...store.getProfileText(10)].length <= 10);
  assert.equal(store.getProfileText(100, { blocks: ['human'] }), '名字: 小林（改）\n偏好: 早起手冲咖啡');
});

test('S14 temporal validity: asOf filtering and supersedeMemory reason', async (t) => {
  const store = await makeStore(t);
  const early = await store.addMemory({
    content: '用户在成都工作',
    kind: 'fact',
    validFrom: '2020-01-01T00:00:00.000Z',
    validTo: '2024-01-01T00:00:00.000Z',
  });
  const late = await store.addMemory({
    content: '用户在上海工作',
    kind: 'fact',
    validFrom: '2024-01-01T00:00:00.000Z',
  });
  assert.equal(early.action, 'added');
  assert.equal(late.action, 'added');

  const in2022 = store.listMemories({ asOf: '2022-06-01T00:00:00.000Z', status: 'all' }).map((m) => m.id);
  assert.deepEqual(in2022, [early.id]);
  const in2025 = store.listMemories({ asOf: '2025-06-01T00:00:00.000Z', status: 'all' }).map((m) => m.id);
  assert.deepEqual(in2025, [late.id]);
  const searched2022 = await store.searchMemories('工作', { asOf: '2022-06-01T00:00:00.000Z', status: 'all' });
  assert.deepEqual(searched2022.map((m) => m.id), [early.id]);

  assert.equal(store.supersedeMemory(early.id, late.id, '换工作'), true);
  const retired = store.getMemory(early.id);
  assert.equal(retired.supersededBy, late.id);
  assert.equal(retired.supersededReason, '换工作');

  const third = await store.addMemory({ content: '用户换了新城市', kind: 'fact' });
  assert.equal(store.supersedeMemory(late.id, null, '手动失效'), true);
  assert.equal(store.getMemory(late.id).supersededBy, null);
  assert.equal(store.getMemory(late.id).supersededReason, '手动失效');
  assert.equal(store.supersedeMemory('missing', third.id), false);
  assert.equal(store.supersedeMemory(third.id, 'missing-new'), false);
});

test('S14 approveMemory replaceIds records supersededReason', async (t) => {
  const store = await makeStore(t);
  const old = await store.addMemory({ content: '用户喜欢喝红茶', kind: 'preference' });
  const proposal = await store.proposeMemory({
    content: '用户现在不喝红茶了',
    kind: 'preference',
    conflictWith: [old.id],
  });
  assert.equal(proposal.action, 'proposed');
  const approved = store.approveMemory(proposal.id, { replaceIds: [old.id], reason: '用户改口味' });
  assert.equal(approved.status, 'active');
  assert.equal(approved.reviewedBy, 'user');
  const retired = store.getMemory(old.id);
  assert.equal(retired.supersededBy, proposal.id);
  assert.equal(retired.supersededReason, '用户改口味');
});

test('S14 searchMemoriesPage pagination, linkedIds and getMemoriesByIds', async (t) => {
  const store = await makeStore(t);
  const a = await store.addMemory({ content: '项目 alpha 使用 Node 运行', kind: 'fact' });
  const b = await store.addMemory({ content: '项目 alpha 的测试放在 tests 目录', kind: 'fact' });
  const c = await store.addMemory({ content: '项目 alpha 的部署在周五', kind: 'fact' });
  const d = await store.addMemory({ content: '项目 alpha 的负责人是小林', kind: 'fact' });
  store.linkMemories(a.id, b.id, 'similar', 0.9);
  store.linkMemories(b.id, c.id, 'similar', 0.8);

  const first = await store.searchMemoriesPage('alpha', { k: 2, pageSize: 2 });
  assert.equal(first.items.length, 2);
  assert.ok(typeof first.nextCursor === 'string' && first.nextCursor.length > 0);
  const allIds = new Set([a.id, b.id, c.id, d.id]);
  assert.ok(first.linkedIds.every((id) => allIds.has(id)));
  assert.ok(first.linkedIds.every((id) => !first.items.some((it) => it.id === id)));
  assert.equal(new Set(first.linkedIds).size, first.linkedIds.length);

  const seen = new Set(first.items.map((it) => it.id));
  let cursor = first.nextCursor;
  let guard = 0;
  const linkedAll = new Set(first.linkedIds);
  while (cursor && guard < 10) {
    const page = await store.searchMemoriesPage('alpha', { k: 2, pageSize: 2, cursor });
    for (const it of page.items) seen.add(it.id);
    for (const id of page.linkedIds) linkedAll.add(id);
    cursor = page.nextCursor;
    guard += 1;
  }
  assert.equal(cursor, null);
  assert.equal(seen.size, 4);
  // Invalid cursor resets to the first page instead of throwing.
  const reset = await store.searchMemoriesPage('alpha', { k: 2, pageSize: 2, cursor: 'not-a-cursor' });
  assert.equal(reset.items.length, 2);
  // k > 100 on the first page is capped at 100.
  const big = await store.searchMemoriesPage('alpha', { k: 500 });
  assert.ok(big.items.length <= 100);

  const byIds = store.getMemoriesByIds([c.id, 'missing', a.id, c.id]);
  assert.deepEqual(byIds.map((m) => m.id), [c.id, a.id]);
  assert.equal(store.getMemoriesByIds([]).length, 0);
});

test('S14 extractMemories supports new operations format and legacy format', async (t) => {
  const store = await makeStore(t);
  const old = await store.addMemory({ content: '用户住在南京', kind: 'fact' });
  const stale = await store.addMemory({ content: '用户使用旧手机', kind: 'fact' });

  const payload = {
    operations: [
      { op: 'add', content: '用户喜欢猫', kind: 'preference', importance: 0.8, validFrom: '2025-01-01T00:00:00.000Z' },
      { op: 'update', id: old.id, content: '用户住在苏州', kind: 'fact', importance: 0.9 },
      { op: 'invalidate', id: stale.id, validTo: '2025-02-01T00:00:00.000Z', reason: '换了新手机' },
      { op: 'supersede', id: old.id, content: '用户居住在苏州工业园区', kind: 'fact', importance: 0.7, reason: '更精确' },
    ],
  };
  const complete = async () => JSON.stringify(payload);
  const res = await extractMemories({ complete, memory: store, sessionId: null });
  assert.deepEqual(res.errors, []);
  assert.equal(res.operations.length, 4);
  assert.equal(res.operations[0].op, 'add');
  assert.ok(res.operations[0].id);
  assert.equal(res.operations[1].op, 'update');
  assert.equal(res.operations[1].replaces, old.id);
  assert.equal(store.getMemory(old.id).content, '用户住在苏州');
  const added = res.memories[0];
  assert.equal(store.getMemory(added.id).validFrom, '2025-01-01T00:00:00.000Z');
  // invalidate set validTo and supersededReason
  const staleAfter = store.getMemory(stale.id);
  assert.equal(staleAfter.validTo, '2025-02-01T00:00:00.000Z');
  assert.equal(staleAfter.supersededReason, '换了新手机');
  // supersede created a new memory and retired old
  const newestId = res.invalidated.at(-1).supersededBy;
  assert.ok(newestId);
  assert.equal(store.getMemory(old.id).supersededBy, newestId);
  assert.equal(store.getMemory(old.id).supersededReason, '更精确');
  assert.equal(res.invalidated.length, 2);

  // Legacy format continues to work.
  const legacy = async () => JSON.stringify({
    memories: [{ content: '用户养了一只狗', kind: 'fact', importance: 0.6, validTo: '2030-01-01T00:00:00.000Z' }],
    profile: [{ key: '宠物', value: '狗', importance: 0.8 }],
  });
  const legacyRes = await extractMemories({ complete: legacy, memory: store, sessionId: null });
  assert.deepEqual(legacyRes.errors, []);
  assert.equal(legacyRes.memories.length, 1);
  assert.equal(legacyRes.profile.length, 1);
  assert.equal(store.getMemory(legacyRes.memories[0].id).validTo, '2030-01-01T00:00:00.000Z');
  assert.equal(store.listProfile().find((p) => p.key === '宠物').value, '狗');

  // Legacy format with an object profile map and an invalidate list also works.
  const legacy2 = async () => JSON.stringify({
    memories: [],
    profile: { 城市: '苏州' },
    invalidate: [stale.id, { id: old.id, reason: '旧格式失效', validTo: '2025-03-01T00:00:00.000Z' }],
  });
  const legacy2Res = await extractMemories({ complete: legacy2, memory: store, sessionId: null });
  assert.deepEqual(legacy2Res.errors, []);
  assert.equal(store.listProfile().find((p) => p.key === '城市').value, '苏州');
  assert.ok(legacy2Res.invalidated.some((x) => x.id === old.id && x.reason === '旧格式失效'));
  assert.equal(store.getMemory(old.id).validTo, '2025-03-01T00:00:00.000Z');
  assert.ok(legacy2Res.operations.every((x) => x.op === 'invalidate' && x.legacy === true));

  // Propose mode: update yields a pending proposal referencing the old memory.
  const proposeRes = await extractMemories({
    complete: async () => JSON.stringify({
      operations: [{ op: 'update', id: old.id, content: '用户住在无锡', kind: 'fact', importance: 0.8 }],
    }),
    memory: store,
    sessionId: null,
    propose: true,
  });
  assert.deepEqual(proposeRes.errors, []);
  const op = proposeRes.operations[0];
  assert.equal(op.replaces, old.id);
  assert.equal(op.reason, `update:${old.id}`);
  const proposal = store.getMemory(op.id);
  assert.equal(proposal.status, 'pending');
  assert.ok(proposal.conflictWith.includes(old.id));
  assert.equal(proposal.conflictReason, `update:${old.id}`);
  const approved = store.approveMemory(op.id, { replaceIds: [old.id], reason: '确认更新' });
  assert.equal(approved.status, 'active');
  assert.equal(store.getMemory(old.id).supersededBy, op.id);
  assert.equal(store.getMemory(old.id).supersededReason, '确认更新');
});

test('S22 audit filters, count, prune', async (t) => {
  const store = await makeStore(t);
  for (let i = 0; i < 6; i++) {
    store.audit({ sessionId: i % 2 === 0 ? 's1' : 's2', type: i % 3 === 0 ? 'tool_call' : 'memory_added', data: { i } });
  }
  assert.equal(store.getAuditCount(), 6);
  assert.equal(store.getAuditCount({ sessionId: 's1' }), 3);
  assert.equal(store.getAuditCount({ type: ['tool_call', 'memory_added'] }), 6);
  assert.equal(store.getAuditCount({ type: 'tool_call' }), 2);
  assert.equal(store.getAuditCount({ type: [] }), 6);

  const mixed = store.listAudit({ type: ['tool_call', 'memory_added'], limit: 100 });
  assert.equal(mixed.length, 6);
  const filtered = store.listAudit({ sessionId: 's1', type: 'tool_call' });
  assert.equal(filtered.length, 1);
  assert.deepEqual(filtered[0].data, { i: 0 });

  const page1 = store.listAudit({ limit: 2, offset: 0 });
  const page2 = store.listAudit({ limit: 2, offset: 2 });
  assert.equal(page1.length, 2);
  assert.equal(page2.length, 2);
  assert.notDeepEqual(page1.map((e) => e.data), page2.map((e) => e.data));

  // since filter: future timestamp has no rows, past timestamp has all.
  assert.equal(store.getAuditCount({ since: '2999-01-01T00:00:00.000Z' }), 0);
  assert.equal(store.getAuditCount({ since: '2000-01-01T00:00:00.000Z' }), 6);

  const before = store.getAuditCount();
  const pruned = store.pruneAudit({ maxEntries: 2, retentionDays: 36500 });
  assert.equal(pruned.deleted, before - 2);
  assert.equal(store.getAuditCount(), 2);
  // Idempotent: pruning again deletes nothing.
  assert.equal(store.pruneAudit({ maxEntries: 2, retentionDays: 36500 }).deleted, 0);
  // Retention deletes everything older than the cutoff. Wait for the audit
  // timestamps to fall strictly before the cutoff computed at prune time
  // (same-millisecond inserts are not "older than now" and must be kept).
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.pruneAudit({ maxEntries: 100, retentionDays: 0 }).deleted, 2);
});

test('agent_tasks lastProgressAt supported in create/update/map', async (t) => {
  const store = await makeStore(t);
  const ts = '2026-01-02T03:04:05.000Z';
  const created = store.createTask({ goal: '演示任务', lastProgressAt: ts });
  assert.equal(created.lastProgressAt, ts);
  const plain = store.createTask({ goal: '无进度任务' });
  assert.equal(plain.lastProgressAt, null);
  const p2 = '2026-01-02T03:05:00.000Z';
  const updated = store.updateTask(plain.id, { lastProgressAt: p2 });
  assert.equal(updated.lastProgressAt, p2);
  // Updating other fields keeps lastProgressAt.
  const updated2 = store.updateTask(plain.id, { steps: 3 });
  assert.equal(updated2.steps, 3);
  assert.equal(updated2.lastProgressAt, p2);
  // Explicit null clears it.
  assert.equal(store.updateTask(plain.id, { lastProgressAt: null }).lastProgressAt, null);
  assert.equal(store.listTasks().find((x) => x.id === created.id).lastProgressAt, ts);
});

test('migrations are idempotent and compatible with legacy databases', async (t) => {
  const dbPath = tmpDb(t);
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE memories (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      content TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'fact',
      importance REAL NOT NULL DEFAULT 0.5,
      source TEXT NOT NULL DEFAULT 'user',
      tags TEXT NOT NULL DEFAULT '[]',
      sessionId TEXT,
      embedding TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      lastAccessedAt TEXT,
      accessCount INTEGER NOT NULL DEFAULT 0,
      supersededBy TEXT
    );
    CREATE TABLE profile (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      importance REAL NOT NULL DEFAULT 0.7,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE agent_tasks (
      id TEXT PRIMARY KEY,
      sessionId TEXT,
      goal TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running',
      steps INTEGER NOT NULL DEFAULT 0,
      lastVerifiedStep INTEGER NOT NULL DEFAULT 0,
      evidence TEXT NOT NULL DEFAULT '[]',
      reflections TEXT NOT NULL DEFAULT '[]',
      answer TEXT,
      error TEXT,
      resumedFrom TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      finishedAt TEXT
    );
    INSERT INTO profile (key, value, importance, updatedAt) VALUES ('旧键', '旧值', 0.7, '2020-01-01T00:00:00.000Z');
    INSERT INTO memories (id, content, kind, importance, source, tags, createdAt, updatedAt) VALUES ('m-old', '旧记忆', 'fact', 0.5, 'user', '[]', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z');
    INSERT INTO agent_tasks (id, goal, status, steps, lastVerifiedStep, evidence, reflections, createdAt, updatedAt) VALUES ('t-old', '旧任务', 'running', 0, 0, '[]', '[]', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z');
  `);
  raw.close();

  const store = new MemoryStore({ dbPath, config: LAYERED_CONFIG });
  await store.init();
  // First migration: old rows get defaults / nulls.
  const oldProfile = store.listProfile().find((p) => p.key === '旧键');
  assert.equal(oldProfile.block, 'human');
  assert.equal(store.getMemory('m-old').supersededReason, null);
  assert.equal(store.getTask('t-old').lastProgressAt, null);
  // Close and reopen: migrations must be idempotent.
  store.close();
  const store2 = new MemoryStore({ dbPath });
  await store2.init();
  t.after(() => store2.close());
  assert.equal(store2.listProfile().find((p) => p.key === '旧键').value, '旧值');
  assert.equal(store2.getMemory('m-old').content, '旧记忆');
  store2.setProfile('新键', '新值', { block: 'general' });
  assert.equal(store2.listProfile({ block: 'general' }).length, 1);
  assert.equal(store2.supersedeMemory('m-old', null, '旧数据过期'), true);
  assert.equal(store2.getMemory('m-old').supersededReason, '旧数据过期');
  assert.equal(store2.updateTask('t-old', { lastProgressAt: '2026-01-01T00:00:00.000Z' }).lastProgressAt, '2026-01-01T00:00:00.000Z');
});
