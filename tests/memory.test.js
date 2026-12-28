import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../src/memory/index.js';

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic offline stub embedder: character bigrams + ASCII word hashing. */
function makeEmbedder(dims = 64) {
  return {
    id: 'stub-bigram',
    dims,
    async embed(texts) {
      return texts.map((text) => {
        const vec = new Array(dims).fill(0);
        const t = String(text ?? '').toLowerCase().trim();
        for (const w of t.match(/[a-z0-9]+/g) || []) vec[hash('w:' + w) % dims] += 2;
        const chars = [...t.replace(/\s+/g, '')];
        for (let i = 0; i + 1 < chars.length; i++) vec[hash('b:' + chars[i] + chars[i + 1]) % dims] += 1;
        let sum = 0;
        for (const v of vec) sum += v * v;
        const norm = Math.sqrt(sum);
        return norm > 0 ? vec.map((v) => v / norm) : vec;
      });
    },
  };
}

function makeStore(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-memory-'));
  const dbPath = path.join(dir, 'spa.db');
  const store = new MemoryStore({
    dbPath,
    embedder: opts.embedder === undefined ? makeEmbedder() : opts.embedder,
    config: opts.config || {},
  });
  t.after(() => {
    try { store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function isIsoUtc(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s);
}

test('sessions, messages, seq, JSON roundtrip, summary and cascade delete', async (t) => {
  const store = makeStore(t);
  await store.init();

  const s1 = store.createSession({ title: '早晨计划', model: 'qwen3:8b' });
  assert.equal(s1.title, '早晨计划');
  assert.equal(s1.model, 'qwen3:8b');
  assert.ok(isIsoUtc(s1.createdAt));
  assert.equal(s1.createdAt, s1.updatedAt);
  assert.deepEqual(store.getSession(s1.id), s1);
  assert.equal(store.getSession('missing'), null);

  const s2 = store.createSession();
  assert.equal(s2.title, '新会话');
  assert.equal(s2.model, null);

  const m1 = store.addMessage(s1.id, { role: 'user', content: '帮我规划一下周末去杭州的行程' });
  assert.equal(m1.seq, 1);
  assert.equal(m1.toolCalls, null);
  assert.equal(m1.metadata, null);
  const m2 = store.addMessage(s1.id, {
    role: 'assistant',
    content: '好的',
    toolCalls: [{ id: 'c1', name: 'time_now', arguments: '{}' }],
    metadata: { usage: { inputTokens: 12 }, flags: [1, true] },
  });
  assert.equal(m2.seq, 2);
  assert.deepEqual(m2.toolCalls, [{ id: 'c1', name: 'time_now', arguments: '{}' }]);
  assert.deepEqual(m2.metadata, { usage: { inputTokens: 12 }, flags: [1, true] });
  const m3 = store.addMessage(s1.id, { role: 'tool', content: '2026-12-29', toolCallId: 'c1', name: 'time_now' });
  assert.equal(m3.seq, 3);
  assert.equal(m3.toolCallId, 'c1');
  assert.equal(m3.name, 'time_now');
  assert.throws(() => store.addMessage(s1.id, { role: 'bogus', content: 'x' }), /Invalid message role/);
  assert.throws(() => store.addMessage('nope', { role: 'user', content: 'x' }), /Session not found/);

  const all = store.getMessages(s1.id);
  assert.deepEqual(all.map((m) => m.seq), [1, 2, 3]);
  assert.deepEqual(store.getMessages(s1.id, { limit: 2 }).map((m) => m.seq), [2, 3]);
  assert.deepEqual(store.getMessages(s1.id, { beforeSeq: 3 }).map((m) => m.seq), [1, 2]);
  assert.deepEqual(store.getMessages(s1.id, { limit: 1, beforeSeq: 3 }).map((m) => m.seq), [2]);
  assert.deepEqual(store.getMessages(s1.id, { limit: 0 }), []);

  const updated = store.updateSession(s1.id, { title: '杭州周末' });
  assert.equal(updated.title, '杭州周末');
  assert.equal(store.updateSession('missing', { title: 'x' }), null);
  assert.equal(store.touchSession(s2.id), true);
  assert.equal(store.touchSession('missing'), false);
  // Ensure distinct updatedAt values so ordering is deterministic even within one millisecond.
  store.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?')
    .run(new Date(Date.now() + 1000).toISOString(), s2.id);

  const list = store.listSessions({ limit: 10 });
  assert.equal(list.length, 2);
  assert.equal(list[0].id, s2.id); // bumped updatedAt is newest
  assert.equal(list[1].id, s1.id);
  assert.equal(list[1].messageCount, 3);
  assert.equal(list[1].preview, '帮我规划一下周末去杭州的行程');
  const long = store.addMessage(s2.id, { role: 'user', content: '长'.repeat(120) });
  assert.ok(long.content.length === 120);
  assert.equal([...store.listSessions().find((s) => s.id === s2.id).preview].length, 81); // 80 chars + ellipsis

  assert.equal(store.getSessionSummary(s1.id), null);
  const summary = store.setSessionSummary(s1.id, '用户计划周末去杭州', 3);
  assert.equal(summary.summary, '用户计划周末去杭州');
  assert.equal(summary.upToSeq, 3);
  assert.ok(isIsoUtc(summary.updatedAt));
  assert.equal(store.setSessionSummary(s1.id, '更新后的摘要', 3).summary, '更新后的摘要');
  assert.equal(store.getSessionSummary('missing'), null);

  // Memory referencing the session survives deletion with sessionId nulled.
  const mem = await store.addMemory({ content: '用户周末要去杭州', sessionId: s1.id });
  assert.equal(mem.memory.sessionId, s1.id);

  assert.equal(store.deleteSession(s1.id), true);
  assert.equal(store.deleteSession(s1.id), false);
  assert.equal(store.getSession(s1.id), null);
  assert.deepEqual(store.getMessages(s1.id), []);
  assert.equal(store.getSessionSummary(s1.id), null);
  assert.equal(store.getMemory(mem.id).sessionId, null);
});

test('addMemory dedupe merge, tags, importance, stats, update and delete', async (t) => {
  const store = makeStore(t);
  await store.init();

  const skipped = await store.addMemory({ content: '   \n\t ' });
  assert.equal(skipped.action, 'skipped');
  assert.equal(skipped.id, null);
  assert.equal(skipped.memory, null);

  const a = await store.addMemory({
    content: '用户喜欢手冲咖啡',
    kind: 'preference',
    importance: 0.4,
    tags: ['coffee'],
    source: 'user',
  });
  assert.equal(a.action, 'added');
  assert.equal(a.memory.kind, 'preference');
  assert.equal(a.memory.importance, 0.4);
  assert.deepEqual(a.memory.tags, ['coffee']);
  assert.equal(a.memory.accessCount, 0);
  assert.equal(a.memory.lastAccessedAt, null);
  assert.equal(a.memory.supersededBy, null);
  assert.ok(isIsoUtc(a.memory.createdAt) && isIsoUtc(a.memory.updatedAt));

  const merged = await store.addMemory({
    content: '用户喜欢手冲咖啡',
    kind: 'preference',
    importance: 0.9,
    tags: ['coffee', 'drink', 'coffee'],
    source: 'reflection',
  });
  assert.equal(merged.action, 'merged');
  assert.equal(merged.id, a.id);
  assert.equal(merged.memory.content, '用户喜欢手冲咖啡'); // existing content kept
  assert.equal(merged.memory.importance, 0.9);
  assert.deepEqual(merged.memory.tags, ['coffee', 'drink']);
  assert.equal(merged.memory.accessCount, 1);
  assert.ok(merged.memory.lastAccessedAt);

  // Different kind is not merged.
  const b = await store.addMemory({ content: '用户喜欢手冲咖啡', kind: 'fact' });
  assert.equal(b.action, 'added');
  assert.notEqual(b.id, a.id);

  // dedupe: false inserts another copy.
  const c = await store.addMemory({ content: '用户喜欢手冲咖啡', kind: 'preference', dedupe: false });
  assert.equal(c.action, 'added');
  assert.notEqual(c.id, a.id);

  const stats = store.memoryStats();
  assert.equal(stats.total, 3); // merge reuses existing row
  assert.equal(stats.byKind.preference, 2);
  assert.equal(stats.byKind.fact, 1);
  assert.equal(stats.profileEntries, 0);

  const updated = store.updateMemory(a.id, { content: '用户喜欢手冲咖啡和拿铁', importance: 0.8, tags: ['coffee', 'latte'] });
  assert.equal(updated.content, '用户喜欢手冲咖啡和拿铁');
  assert.equal(updated.importance, 0.8);
  assert.deepEqual(updated.tags, ['coffee', 'latte']);
  assert.equal(store.updateMemory('missing', { importance: 0.1 }), null);

  assert.equal(store.deleteMemory(a.id), true);
  assert.equal(store.deleteMemory(a.id), false);
  assert.equal(store.getMemory(a.id), null);
  assert.equal(store.memoryStats().total, 2);
  assert.equal(store.listMemories({ limit: 1 }).length, 1);
  assert.equal(store.listMemories({ limit: 10, offset: 1 }).length, 1);
  assert.equal(store.listMemories({ limit: 10, offset: 2 }).length, 0);
  assert.equal(store.listMemories({ kind: 'fact' }).length, 1);
});

test('auto-linking of similar memories and explicit links / depth traversal', async (t) => {
  const store = makeStore(t, { config: { memory: { linkThreshold: 0.1, dedupeThreshold: 0.99 } } });
  await store.init();

  const m1 = await store.addMemory({ content: '手冲咖啡', dedupe: false });
  const m2 = await store.addMemory({ content: '手冲咖啡 滤杯', dedupe: false });
  const m3 = await store.addMemory({ content: '咖啡豆研磨', dedupe: false });
  const m4 = await store.addMemory({ content: '杭州跑步路线', dedupe: false });
  assert.equal(m1.action, 'added');
  assert.equal(m2.action, 'added');

  const links = store.getLinkedMemories(m2.id, { depth: 1 });
  assert.ok(links.length > 0 && links.length <= 3);
  assert.ok(links.every((l) => l.linkRelation === 'similar' && l.linkWeight >= 0.1));
  assert.ok(!links.some((l) => l.id === m2.id));
  assert.ok(store.getLinkedMemories(m2.id).some((l) => l.id === m1.id));

  // Explicit link with custom relation and depth 2 traversal.
  assert.equal(store.linkMemories(m2.id, m4.id, 'related', 0.75), true);
  assert.equal(store.linkMemories('missing', m4.id), false);
  const d1 = store.getLinkedMemories(m2.id, { depth: 1, limit: 10 });
  assert.ok(d1.some((l) => l.id === m4.id && l.linkRelation === 'related' && l.linkWeight === 0.75));
  const d2 = store.getLinkedMemories(m3.id, { depth: 2, limit: 20 });
  assert.ok(d2.some((l) => l.id === m4.id)); // m3 -> m2 -> m4
  assert.equal(store.getLinkedMemories(m3.id, { depth: 2, limit: 1 }).length, 1);
  assert.deepEqual(store.getLinkedMemories('missing'), []);

  assert.equal(store.deleteMemory(m2.id), true);
  assert.ok(!store.getLinkedMemories(m4.id).some((l) => l.id === m2.id));
});

test('hybrid search: Chinese, English, short queries, quoting, empty query and read-only', async (t) => {
  const store = makeStore(t);
  await store.init();

  const coffee = await store.addMemory({ content: '用户喜欢用手冲咖啡壶，V60 滤杯，水温 92 度', kind: 'preference', tags: ['咖啡'] });
  const running = await store.addMemory({ content: '每周三在杭州西湖跑步 5 公里', kind: 'fact', tags: ['运动', '杭州'] });
  const english = await store.addMemory({ content: 'I love running along the river in the morning', kind: 'preference', tags: ['sport'] });
  const unrelated = await store.addMemory({ content: '键盘快捷键设置：Ctrl+S 保存文档', kind: 'procedure' });

  const zh1 = await store.searchMemories('手冲咖啡', { k: 4 });
  assert.equal(zh1[0].id, coffee.id);
  assert.ok(zh1[0].lexicalScore > 0.5);
  assert.ok(zh1[0].vectorScore > 0);
  assert.ok(zh1[0].score > 0 && zh1[0].score <= 1);
  const zh2 = await store.searchMemories('杭州跑步', { k: 4 });
  assert.equal(zh2[0].id, running.id);
  const en = await store.searchMemories('running', { k: 4 });
  assert.equal(en[0].id, english.id);
  const en2 = await store.searchMemories('西湖跑步', { k: 4 });
  assert.equal(en2[0].id, running.id);

  // Short query (< 3 chars) falls back to LIKE / token overlap.
  const short = await store.searchMemories('咖', { k: 4 });
  assert.equal(short[0].id, coffee.id);
  assert.ok(short[0].lexicalScore > 0);

  // Quotes in query must not break FTS.
  const quoted = await store.searchMemories('手冲"咖啡', { k: 4 });
  assert.equal(quoted[0].id, coffee.id);

  // Empty query returns top by importance/recency.
  const empty = await store.searchMemories('', { k: 4 });
  assert.equal(empty.length, 4);
  assert.ok(empty.every((m) => !('lexicalScore' in m) || m.lexicalScore === 0));

  // Kind filter works.
  const filtered = await store.searchMemories('咖啡', { k: 4, kind: 'fact' });
  assert.ok(filtered.every((m) => m.kind === 'fact'));

  // Read-only: access counts unchanged.
  assert.equal(store.getMemory(coffee.id).accessCount, 0);
  assert.equal(store.getMemory(running.id).accessCount, 0);
  assert.equal(store.getMemory(english.id).accessCount, 0);
  assert.equal(store.getMemory(unrelated.id).accessCount, 0);
});

test('importance, recency and access count influence ranking; supersede excludes', async (t) => {
  const store = makeStore(t);
  await store.init();

  const low = await store.addMemory({ content: '跑步相关记录甲', importance: 0.1 });
  const high = await store.addMemory({ content: '跑步相关记录乙', importance: 0.9 });
  const rankedImp = await store.searchMemories('跑步', { k: 2 });
  assert.equal(rankedImp[0].id, high.id);
  assert.ok(rankedImp[0].score > rankedImp[1].score);

  // Make the low-importance memory much newer and record accesses, so it overtakes.
  const fresh = new Date(Date.now() - 1000).toISOString();
  const old = new Date(Date.now() - 60 * 86400000).toISOString();
  store.db.prepare('UPDATE memories SET updatedAt = ? WHERE id = ?').run(fresh, low.id);
  store.db.prepare('UPDATE memories SET updatedAt = ? WHERE id = ?').run(old, high.id);
  store.recordMemoryAccess([low.id, low.id, low.id, low.id, low.id, 'missing']);
  assert.equal(store.getMemory(low.id).accessCount, 5);
  assert.ok(isIsoUtc(store.getMemory(low.id).lastAccessedAt));
  const rankedUsage = await store.searchMemories('跑步', { k: 2 });
  assert.equal(rankedUsage[0].id, low.id);

  const replacement = await store.addMemory({ content: '跑步相关记录乙（更新版）', importance: 0.9, dedupe: false });
  assert.equal(store.supersedeMemory(high.id, replacement.id), true);
  assert.equal(store.supersedeMemory('missing', replacement.id), false);
  assert.equal(store.getMemory(high.id).supersededBy, replacement.id);
  const after = await store.searchMemories('跑步', { k: 10 });
  assert.ok(!after.some((m) => m.id === high.id));
  assert.equal(store.memoryStats().total, 2); // excludes superseded
  assert.equal(store.listMemories({ includeSuperseded: true }).length, 3);
  const included = await store.searchMemories('跑步', { k: 10, includeSuperseded: true });
  assert.ok(included.some((m) => m.id === high.id));
});

test('profile CRUD, importance ordering and text rendering', async (t) => {
  const store = makeStore(t);
  await store.init();

  assert.deepEqual(store.listProfile(), []);
  assert.equal(store.getProfileText(), '');
  const p1 = store.setProfile('名字', '小林', { importance: 0.9 });
  const p2 = store.setProfile('偏好', '早起喝手冲咖啡', { importance: 0.4 });
  assert.ok(isIsoUtc(p1.updatedAt));
  assert.equal(store.listProfile().length, 2);
  assert.equal(store.listProfile()[0].key, '名字');
  assert.equal(store.setProfile('名字', '小林（改）', { importance: 0.95 }).value, '小林（改）');
  assert.equal(store.listProfile().length, 2);
  assert.equal(store.getProfileText(100), '名字: 小林（改）\n偏好: 早起喝手冲咖啡');
  assert.ok(store.getProfileText(10).length <= 10);
  assert.equal(store.setProfile('偏好', '   '), null);
  assert.equal(store.listProfile().length, 1);
  assert.equal(store.deleteProfile('名字'), true);
  assert.equal(store.deleteProfile('名字'), false);
  assert.equal(store.memoryStats().profileEntries, 0);
});

test('audit, exportData and close', async (t) => {
  const store = makeStore(t);
  await store.init();
  const s = store.createSession({ title: '审计测试' });
  store.addMessage(s.id, { role: 'user', content: '记录一下' });
  const mem = await store.addMemory({ content: '手冲咖啡参数', tags: ['coffee'] });
  const mem2 = await store.addMemory({ content: '手冲咖啡磨豆细度', tags: ['coffee'] });
  store.linkMemories(mem.id, mem2.id, 'related', 0.6);
  store.setProfile('城市', '杭州');

  const a1 = store.audit({ sessionId: s.id, type: 'chat', data: { tokens: 42, nested: [true, null] } });
  const a2 = store.audit({ type: 'system', data: 'ok' });
  assert.ok(isIsoUtc(a1.createdAt));
  const entries = store.listAudit({ limit: 10 });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].type, 'system');
  assert.equal(entries[1].data.tokens, 42);
  assert.equal(store.listAudit({ sessionId: s.id }).length, 1);
  assert.equal(store.listAudit({ limit: 1 }).length, 1);

  const data = store.exportData();
  assert.ok(isIsoUtc(data.exportedAt));
  assert.equal(data.sessions.length, 1);
  assert.equal(data.messages.length, 1);
  assert.equal(data.memories.length, 2);
  assert.equal(data.profile.length, 1);
  assert.equal(data.links.length, 1);
  assert.equal(data.links[0].relation, 'related');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(data)));

  store.close();
  store.close(); // idempotent
  assert.throws(() => store.listMemories(), /not initialized/);
});

test('embedder failure falls back gracefully without throwing', async (t) => {
  const store = makeStore(t, {
    embedder: {
      id: 'broken',
      dims: 32,
      async embed() { throw new Error('network down'); },
    },
  });
  await store.init();

  const a = await store.addMemory({ content: '杭州跑步路线推荐', kind: 'fact' });
  assert.equal(a.action, 'added');
  assert.equal(a.memory.content, '杭州跑步路线推荐');
  const b = await store.addMemory({ content: '杭州跑步路线推荐', kind: 'fact' });
  assert.equal(b.action, 'merged'); // fallback lexical vector still dedupes
  const hits = await store.searchMemories('杭州跑步');
  assert.equal(hits[0].id, a.id);
  assert.ok(!hits.some((h) => h.vectorScore === undefined));
});

test('LIKE fallback path works when FTS initialization fails', async (t) => {
  const store = makeStore(t);
  store._initFts = function () { this.ftsMode = null; }; // simulate FTS unavailable
  await store.init();
  assert.equal(store.ftsMode, null);

  const zh = await store.addMemory({ content: '手冲咖啡壶使用心得' });
  const en = await store.addMemory({ content: 'Morning running in Hangzhou' });
  assert.equal((await store.searchMemories('手冲咖啡', { k: 2 }))[0].id, zh.id);
  assert.equal((await store.searchMemories('running', { k: 2 }))[0].id, en.id);
  assert.equal((await store.searchMemories('咖', { k: 2 }))[0].id, zh.id);
});

test('unicode61 FTS fallback still supports CJK and English queries', async (t) => {
  const store = makeStore(t);
  store._initFts = function () {
    this.db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(content, tags, tokenize='unicode61')");
    this.ftsMode = 'unicode61';
  };
  await store.init();
  const zh = await store.addMemory({ content: '手冲咖啡壶使用心得' });
  const en = await store.addMemory({ content: 'Morning running in Hangzhou' });
  assert.equal((await store.searchMemories('手冲咖啡', { k: 2 }))[0].id, zh.id);
  assert.equal((await store.searchMemories('running', { k: 2 }))[0].id, en.id);
});

test('POSIX: SQLite database and WAL/SHM files are restricted to 0600',
  { skip: process.platform === 'win32' }, async (t) => {
    const store = makeStore(t);
    await store.init();
    store.createSession({ title: 'permissions' });
    const files = [store.dbPath, `${store.dbPath}-wal`, `${store.dbPath}-shm`];
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, `expected 0600 for ${file}`);
    }
    assert.equal(fs.statSync(store.dbPath).mode & 0o777, 0o600);
  });
