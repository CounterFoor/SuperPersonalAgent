import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/memory/index.js';
import {
  ensureDreamTables,
  listDreamProposals,
  runDreaming,
  applyDreamProposal,
  rejectDreamProposal,
} from '../src/memory/dreaming.js';

async function makeStore(t) {
  const store = new MemoryStore({ dbPath: ':memory:' });
  await store.init();
  t.after(() => {
    try { store.close(); } catch {}
  });
  return store;
}

async function seedMemory(store, content, kind = 'fact') {
  const res = await store.addMemory({ content, kind, source: 'user', tags: [], dedupe: false });
  assert.ok(res && res.id, 'seedMemory must create a memory');
  return res.id;
}

function fakeComplete(payload, capture = {}) {
  return async (prompt, opts) => {
    capture.prompt = prompt;
    capture.opts = opts;
    capture.calls = (capture.calls || 0) + 1;
    return typeof payload === 'function' ? payload(prompt, opts) : payload;
  };
}

function snapshotRows(store) {
  return {
    memories: store.db.prepare('SELECT * FROM memories ORDER BY id').all(),
    links: store.db.prepare('SELECT * FROM memory_links ORDER BY fromId, toId, relation').all(),
  };
}

function countMemories(store) {
  return Number(store.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test('ensureDreamTables lazily creates dream_proposals and listDreamProposals starts empty', async (t) => {
  const store = await makeStore(t);
  const before = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dream_proposals'").get();
  assert.equal(before, undefined);

  ensureDreamTables(store);
  const after = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dream_proposals'").get();
  assert.equal(after?.name, 'dream_proposals');

  // Idempotent.
  ensureDreamTables(store);
  assert.deepEqual(listDreamProposals(store), []);

  assert.throws(() => ensureDreamTables(null), /not initialized/i);
});

test('runDreaming gathers context, validates/filters proposals, and never mutates memories', async (t) => {
  const store = await makeStore(t);
  const session = store.createSession({ title: 'Alpha session' });
  store.addMessage(session.id, { role: 'user', content: 'remember message-one' });
  store.addMessage(session.id, { role: 'assistant', content: 'message-two reply' });
  store.addMessage(session.id, { role: 'user', content: 'message-three detail' });
  store.addMessage(session.id, { role: 'assistant', content: 'message-four final' });

  const idA = await seedMemory(store, 'User likes green tea in the morning');
  const idB = await seedMemory(store, 'User drinks green tea every morning');
  await seedMemory(store, 'User works on image editing research');

  const before = snapshotRows(store);
  const captured = {};
  const fixedNow = new Date('2026-02-03T04:05:06.000Z');

  const rawPayload = {
    proposals: [
      {
        type: 'merge',
        title: 'Tea habit',
        content: 'User drinks green tea every morning',
        kind: 'preference',
        memoryIds: [idA, idB, 'missing-memory-id'],
        relation: 'similar',
        reason: 'duplicates',
        confidence: 0.9,
      },
      {
        type: 'insight',
        title: 'Image editing interest',
        content: 'User is focused on image editing research',
        kind: 'insight',
        memoryIds: [idA, 'ghost-id'],
        reason: 'pattern',
        confidence: 0.8,
      },
      {
        type: 'close',
        title: 'Obsolete close',
        memoryIds: [idA],
        relation: 'similar',
        reason: 'obsolete',
        confidence: 0.7,
      },
      {
        type: 'link',
        title: 'Tea conflict',
        memoryIds: [idA, idB],
        relation: 'contradicts',
        reason: 'possible conflict',
        confidence: 0.6,
      },
      {
        type: 'supersede',
        title: 'Corrected tea fact',
        content: 'User drinks green tea every evening',
        kind: 'preference',
        memoryIds: [idB],
        reason: 'correction',
        confidence: 1.7,
      },
      // --- invalid proposals below: all must be dropped ---
      { type: 'explode', title: 'Bad type', content: 'x', memoryIds: [idA] },
      { type: 'merge', title: 'No content', memoryIds: [idA] },
      { type: 'merge', title: 'Missing memory only', content: 'x', memoryIds: ['missing-memory-id'] },
      { type: 'merge', title: 'Empty ids', content: 'x', memoryIds: [] },
      { type: 'link', title: 'Only one id', memoryIds: [idA], relation: 'supports' },
      { type: 'link', title: 'Bad relation', memoryIds: [idA, idB], relation: 'nonsense' },
      { type: 'close', title: 'Close missing', memoryIds: ['missing-memory-id'] },
      { type: 'insight', title: 'Empty insight', content: '   ' },
      'not an object',
      null,
    ],
  };
  const raw = 'Here is my analysis:\n```json\n' + JSON.stringify(rawPayload) + '\n```\nDone.';

  const result = await runDreaming({
    memory: store,
    complete: fakeComplete(raw, captured),
    config: { maxSessions: 5, maxMessagesPerSession: 2, maxMemories: 10, maxProposals: 10 },
    now: () => fixedNow,
  });

  // Complete received a user prompt with bounded context and a system prompt.
  assert.equal(captured.calls, 1);
  assert.equal(typeof captured.prompt, 'string');
  assert.match(captured.prompt, /message-three detail/);
  assert.match(captured.prompt, /message-four final/);
  assert.doesNotMatch(captured.prompt, /message-one/);
  assert.doesNotMatch(captured.prompt, /message-two reply/);
  assert.ok(captured.prompt.includes(idA));
  assert.ok(captured.prompt.includes(idB));
  assert.match(captured.prompt, /"proposals"/);
  assert.match(captured.prompt, /at most 10 proposals/i);
  assert.equal(typeof captured.opts.system, 'string');
  assert.match(captured.opts.system, /JSON/);
  assert.match(captured.opts.system, /never invent facts/i);
  assert.match(captured.opts.system, /At most 10 proposals/);
  assert.equal(captured.opts.maxTokens, 2000);
  assert.equal(captured.opts.signal, null);

  assert.equal(result.parseError, null);
  assert.deepEqual(result.examined, { sessions: 1, messages: 2, memories: 3 });
  assert.equal(result.proposals.length, 5);
  assert.deepEqual(result.proposals.map((p) => p.type), ['merge', 'insight', 'close', 'link', 'supersede']);

  for (const p of result.proposals) {
    assert.match(p.id, UUID_RE);
    assert.equal(p.status, 'pending');
    assert.equal(p.appliedAt, null);
    assert.equal(p.reviewedBy, null);
    assert.equal(p.resultId, null);
    assert.equal(p.result, null);
    assert.equal(p.createdAt, fixedNow.toISOString());
  }

  const [merge, insight, close, link, supersede] = result.proposals;
  assert.deepEqual(merge.memoryIds, [idA, idB]);
  assert.equal(merge.kind, 'preference');
  assert.equal(merge.relation, 'similar');
  assert.equal(merge.confidence, 0.9);
  assert.equal(merge.title, 'Tea habit');
  assert.equal(merge.reason, 'duplicates');

  assert.deepEqual(insight.memoryIds, [idA]);
  assert.equal(insight.kind, 'insight');

  assert.deepEqual(close.memoryIds, [idA]);
  assert.equal(close.content, '');
  assert.equal(close.relation, 'similar');

  assert.deepEqual(link.memoryIds, [idA, idB]);
  assert.equal(link.relation, 'contradicts');

  assert.deepEqual(supersede.memoryIds, [idB]);
  assert.equal(supersede.confidence, 1, 'confidence is clamped to 1');
  assert.equal(supersede.relation, null);

  // Preview only: memories and links are byte-for-byte unchanged after runDreaming.
  const after = snapshotRows(store);
  assert.deepEqual(after, before);

  // Persisted rows are listed back as pending.
  const listed = listDreamProposals(store, { status: 'pending' });
  assert.equal(listed.length, 5);
  assert.deepEqual(new Set(listed.map((p) => p.id)), new Set(result.proposals.map((p) => p.id)));
});

test('runDreaming honors maxSessions, maxMessagesPerSession, maxMemories and maxProposals from full config', async (t) => {
  const store = await makeStore(t);
  const s1 = store.createSession({ title: 'Latest session' });
  const s2 = store.createSession({ title: 'Older session' });
  for (const text of ['first-msg', 'second-msg', 'third-msg', 'fourth-msg']) {
    store.addMessage(s1.id, { role: 'user', content: text });
  }
  store.addMessage(s2.id, { role: 'user', content: 'older-session-msg' });
  // Pin session ordering so the test is deterministic even within one millisecond.
  store.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?').run('2026-01-02T00:00:00.000Z', s1.id);
  store.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', s2.id);

  for (let i = 0; i < 3; i++) await seedMemory(store, `memory number ${i}`);

  const proposals = [1, 2, 3].map((i) => ({
    type: 'insight',
    title: `I${i}`,
    content: `insight content ${i}`,
    memoryIds: [],
  }));
  const captured = {};
  const result = await runDreaming({
    memory: store,
    complete: fakeComplete(JSON.stringify({ proposals }), captured),
    config: {
      memory: {
        dreaming: { maxSessions: 1, maxMessagesPerSession: 2, maxMemories: 1, maxProposals: 2 },
      },
    },
  });

  assert.equal(result.parseError, null);
  assert.deepEqual(result.examined, { sessions: 1, messages: 2, memories: 1 });
  assert.equal(result.proposals.length, 2);
  assert.deepEqual(result.proposals.map((p) => p.title), ['I1', 'I2']);

  assert.match(captured.prompt, /third-msg/);
  assert.match(captured.prompt, /fourth-msg/);
  assert.doesNotMatch(captured.prompt, /first-msg/);
  assert.doesNotMatch(captured.prompt, /second-msg/);
  assert.doesNotMatch(captured.prompt, /older-session-msg/);
  assert.match(captured.prompt, /at most 2 proposals/i);
  assert.match(captured.opts.system, /At most 2 proposals/);
  assert.equal((captured.prompt.match(/^- id=/gm) || []).length, 1, 'only maxMemories memory is in the prompt');

  assert.equal(listDreamProposals(store).length, 2);
});

test('runDreaming handles empty, fenced, embedded and malformed model output gracefully', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'A durable fact');

  const cases = [
    { name: 'empty', raw: '{"proposals":[]}', error: false, count: 0 },
    {
      name: 'fenced',
      raw: '```json\n{"proposals":[{"type":"insight","title":"T","content":"C","memoryIds":[]}]}\n```',
      error: false,
      count: 1,
    },
    {
      name: 'prose-embedded',
      raw: `Sure! {"proposals":[{"type":"close","title":"Old","memoryIds":["${idA}"]}]} thanks`,
      error: false,
      count: 1,
    },
    { name: 'not-json', raw: 'not json at all', error: true, count: 0 },
    { name: 'empty-string', raw: '', error: true, count: 0 },
    { name: 'bare-array', raw: '{"proposals":[{"type":"insight","title":"T","content":"C"}]', error: true, count: 0 },
    { name: 'array-root', raw: '[{"type":"insight","content":"C"}]', error: true, count: 0 },
    { name: 'missing-proposals', raw: '{"foo":1}', error: true, count: 0 },
    { name: 'proposals-not-array', raw: '{"proposals":"nope"}', error: true, count: 0 },
  ];

  for (const c of cases) {
    const result = await runDreaming({ memory: store, complete: fakeComplete(c.raw) });
    if (c.error) {
      assert.equal(typeof result.parseError, 'string', `${c.name}: parseError should be a string`);
      assert.ok(result.parseError.length > 0, `${c.name}: parseError should not be empty`);
      assert.deepEqual(result.proposals, [], `${c.name}: no proposals on parse error`);
    } else {
      assert.equal(result.parseError, null, `${c.name}: parseError should be null`);
      assert.equal(result.proposals.length, c.count, `${c.name}: proposal count`);
    }
    // examined is always filled in, even for parse failures.
    assert.deepEqual(result.examined, { sessions: 0, messages: 0, memories: 1 }, `${c.name}: examined`);
  }

  // Only the two valid parse cases persisted rows.
  assert.equal(listDreamProposals(store).length, 2);
  assert.equal(countMemories(store), 1, 'parse handling never creates memories');
});

test('applyDreamProposal merge creates a dream memory, supersedes olds, links refines and audits', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'User likes green tea');
  const idB = await seedMemory(store, 'User drinks green tea daily');
  const raw = JSON.stringify({
    proposals: [{
      type: 'merge',
      title: 'Tea habit',
      content: 'User drinks green tea every morning',
      kind: 'preference',
      memoryIds: [idA, idB],
      reason: 'duplicates',
      confidence: 0.9,
    }],
  });
  const run = await runDreaming({ memory: store, complete: fakeComplete(raw) });
  const pid = run.proposals[0].id;

  const applied = await applyDreamProposal(store, pid, { reviewedBy: 'tester', reason: 'manual merge' });
  assert.equal(applied.ok, true);
  const newId = applied.resultId;
  assert.ok(newId);
  assert.equal(applied.proposal.status, 'applied');
  assert.ok(applied.proposal.appliedAt);
  assert.equal(applied.proposal.reviewedBy, 'tester');
  assert.equal(applied.proposal.resultId, newId);
  assert.equal(applied.proposal.result.newId, newId);
  assert.deepEqual(applied.proposal.result.oldIds, [idA, idB]);
  assert.deepEqual(applied.proposal.result.linkedIds, [idA, idB]);
  assert.equal(applied.proposal.result.relation, 'refines');

  const created = store.getMemory(newId);
  assert.equal(created.content, 'User drinks green tea every morning');
  assert.equal(created.kind, 'preference');
  assert.equal(created.source, 'dream');
  assert.deepEqual(created.tags, ['dream']);
  assert.equal(created.status, 'active');

  for (const oldId of [idA, idB]) {
    const old = store.getMemory(oldId);
    assert.equal(old.supersededBy, newId);
    assert.equal(old.supersededReason, 'manual merge');
    const link = store.db.prepare(
      "SELECT relation, weight FROM memory_links WHERE fromId = ? AND toId = ? AND relation = 'refines'"
    ).get(newId, oldId);
    assert.equal(link?.relation, 'refines');
    assert.equal(Number(link?.weight), 1);
  }

  const activeIds = store.listMemories({ limit: 50 }).map((m) => m.id);
  assert.ok(activeIds.includes(newId));
  assert.ok(!activeIds.includes(idA));
  assert.ok(!activeIds.includes(idB));

  const audits = store.listAudit({ type: 'dream_applied' });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].data.proposalId, pid);
  assert.equal(audits[0].data.type, 'merge');
  assert.equal(audits[0].data.resultId, newId);
  assert.equal(audits[0].data.reviewedBy, 'tester');
  assert.equal(audits[0].data.reason, 'manual merge');

  // Applying twice is refused and does not create another memory or audit row.
  const countBefore = countMemories(store);
  const again = await applyDreamProposal(store, pid);
  assert.equal(again.ok, false);
  assert.match(again.error, /not pending/i);
  assert.equal(countMemories(store), countBefore);
  assert.equal(store.listAudit({ type: 'dream_applied' }).length, 1);
});

test('applyDreamProposal close marks memory closed via SQL and hides it from active listing', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'Temporary preference');
  const idB = await seedMemory(store, 'Still valid fact');
  const beforeRow = store.db.prepare('SELECT status, updatedAt, supersededReason FROM memories WHERE id = ?').get(idA);

  const raw = JSON.stringify({
    proposals: [{ type: 'close', title: 'Close obsolete', memoryIds: [idA], reason: 'outdated' }],
  });
  const run = await runDreaming({ memory: store, complete: fakeComplete(raw) });
  const pid = run.proposals[0].id;

  const applied = await applyDreamProposal(store, pid);
  assert.equal(applied.ok, true);
  assert.equal(applied.resultId, null);
  assert.equal(applied.proposal.status, 'applied');
  assert.equal(applied.proposal.resultId, null);
  assert.equal(applied.proposal.result.newId, null);
  assert.deepEqual(applied.proposal.result.oldIds, [idA]);

  const row = store.db.prepare('SELECT status, supersededReason, updatedAt FROM memories WHERE id = ?').get(idA);
  assert.equal(row.status, 'closed');
  assert.equal(row.supersededReason, 'outdated');
  assert.ok(row.updatedAt >= beforeRow.updatedAt);

  const activeIds = store.listMemories({ limit: 50 }).map((m) => m.id);
  assert.ok(!activeIds.includes(idA));
  assert.ok(activeIds.includes(idB));
  assert.equal(store.getMemory(idA).status, 'closed');
  assert.ok(store.listMemories({ status: 'closed', limit: 50 }).map((m) => m.id).includes(idA));

  // Closing never creates a new memory.
  assert.equal(countMemories(store), 2);

  const audits = store.listAudit({ type: 'dream_applied' });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].data.type, 'close');
  assert.equal(audits[0].data.proposalId, pid);
  assert.equal(audits[0].data.resultId, null);
});

test('applyDreamProposal insight creates a new active dream memory with default and explicit kinds', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'User studies image editing');
  const raw = JSON.stringify({
    proposals: [
      { type: 'insight', title: 'Pattern', content: 'User prefers local-first tools', memoryIds: [idA] },
      { type: 'insight', title: 'Preference', content: 'User likes concise answers', kind: 'preference', memoryIds: [] },
    ],
  });
  const run = await runDreaming({ memory: store, complete: fakeComplete(raw) });
  assert.equal(run.proposals.length, 2);

  const first = await applyDreamProposal(store, run.proposals[0].id);
  assert.equal(first.ok, true);
  const m1 = store.getMemory(first.resultId);
  assert.equal(m1.content, 'User prefers local-first tools');
  assert.equal(m1.kind, 'insight');
  assert.equal(m1.source, 'dream');
  assert.deepEqual(m1.tags, ['dream']);
  assert.equal(m1.status, 'active');
  assert.equal(first.proposal.result.newId, first.resultId);
  assert.deepEqual(first.proposal.result.oldIds, [idA]);

  const second = await applyDreamProposal(store, run.proposals[1].id);
  assert.equal(second.ok, true);
  const m2 = store.getMemory(second.resultId);
  assert.equal(m2.content, 'User likes concise answers');
  assert.equal(m2.kind, 'preference');
  assert.equal(m2.status, 'active');

  // An insight is additive: it does not supersede referenced memories.
  assert.equal(store.getMemory(idA).supersededBy, null);
  assert.equal(store.getAuditCount({ type: 'dream_applied' }), 2);
  assert.equal(countMemories(store), 3);
});

test('applyDreamProposal link and supersede apply typed links and replacements', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'User lives in Paris');
  const idB = await seedMemory(store, 'User lives in Berlin');
  const idC = await seedMemory(store, 'User prefers window seats');
  const idD = await seedMemory(store, 'User books aisle seats');

  const raw = JSON.stringify({
    proposals: [
      { type: 'link', title: 'Conflict', memoryIds: [idA, idB], relation: 'contradicts', reason: 'conflicting city' },
      { type: 'link', title: 'Default relation', memoryIds: [idC, idD] },
      { type: 'supersede', title: 'Update', content: 'User lives in Berlin now', memoryIds: [idA], reason: 'moved' },
    ],
  });
  const run = await runDreaming({ memory: store, complete: fakeComplete(raw) });
  assert.equal(run.proposals.length, 3);

  const linkRes = await applyDreamProposal(store, run.proposals[0].id);
  assert.equal(linkRes.ok, true);
  assert.equal(linkRes.resultId, null);
  assert.equal(linkRes.proposal.status, 'applied');
  assert.equal(linkRes.proposal.result.fromId, idA);
  assert.equal(linkRes.proposal.result.toId, idB);
  assert.equal(linkRes.proposal.result.relation, 'contradicts');
  let link = store.db.prepare(
    "SELECT relation, weight FROM memory_links WHERE fromId = ? AND toId = ? AND relation = 'contradicts'"
  ).get(idA, idB);
  assert.equal(link?.relation, 'contradicts');
  assert.equal(Number(link?.weight), 1);

  const defaultLinkRes = await applyDreamProposal(store, run.proposals[1].id);
  assert.equal(defaultLinkRes.ok, true);
  assert.equal(defaultLinkRes.proposal.result.relation, 'supports');
  link = store.db.prepare(
    "SELECT relation FROM memory_links WHERE fromId = ? AND toId = ? AND relation = 'supports'"
  ).get(idC, idD);
  assert.equal(link?.relation, 'supports');

  const supRes = await applyDreamProposal(store, run.proposals[2].id);
  assert.equal(supRes.ok, true);
  const newId = supRes.resultId;
  const created = store.getMemory(newId);
  assert.equal(created.content, 'User lives in Berlin now');
  assert.equal(created.kind, 'fact', 'supersede without kind defaults to fact');
  assert.equal(created.source, 'dream');
  assert.deepEqual(created.tags, ['dream']);
  const old = store.getMemory(idA);
  assert.equal(old.supersededBy, newId);
  assert.equal(old.supersededReason, 'moved');
  assert.equal(supRes.proposal.result.newId, newId);
  assert.deepEqual(supRes.proposal.result.oldIds, [idA]);

  // Supersede marks the old row only; it does not add a refines link.
  const refines = store.db.prepare(
    "SELECT * FROM memory_links WHERE fromId = ? AND toId = ? AND relation = 'refines'"
  ).get(newId, idA);
  assert.equal(refines, undefined);

  assert.equal(store.getAuditCount({ type: 'dream_applied' }), 3);
});

test('rejectDreamProposal rejects pending proposals, audits, and invalid ids/statuses return ok:false', async (t) => {
  const store = await makeStore(t);
  const raw = JSON.stringify({
    proposals: [{ type: 'insight', title: 'Maybe', content: 'Something speculative', memoryIds: [] }],
  });
  const run = await runDreaming({ memory: store, complete: fakeComplete(raw) });
  const pid = run.proposals[0].id;

  const rejected = rejectDreamProposal(store, pid, { reviewedBy: 'reviewer', reason: 'not useful' });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.proposal.id, pid);
  assert.equal(rejected.proposal.status, 'rejected');
  assert.equal(rejected.proposal.appliedAt, null);
  assert.equal(rejected.proposal.reviewedBy, 'reviewer');
  assert.deepEqual(rejected.proposal.result, { reason: 'not useful' });

  const audits = store.listAudit({ type: 'dream_rejected' });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].data.proposalId, pid);
  assert.equal(audits[0].data.reason, 'not useful');
  assert.equal(audits[0].data.reviewedBy, 'reviewer');

  // Rejected proposals stay persisted under the rejected bucket only.
  assert.equal(listDreamProposals(store, { status: 'rejected' }).length, 1);
  assert.equal(listDreamProposals(store, { status: 'pending' }).length, 0);
  assert.equal(listDreamProposals(store).length, 1);

  // Rejecting or applying a non-pending proposal fails without throwing.
  const rejectAgain = rejectDreamProposal(store, pid);
  assert.equal(rejectAgain.ok, false);
  assert.match(rejectAgain.error, /not pending/i);
  const applyRejected = await applyDreamProposal(store, pid);
  assert.equal(applyRejected.ok, false);
  assert.match(applyRejected.error, /not pending/i);
  assert.equal(countMemories(store), 0);
  assert.equal(store.listAudit({ type: 'dream_applied' }).length, 0);

  // Unknown / empty ids never throw.
  const missingApply = await applyDreamProposal(store, 'missing-id');
  assert.equal(missingApply.ok, false);
  assert.match(missingApply.error, /not found/i);
  const missingReject = rejectDreamProposal(store, 'missing-id');
  assert.equal(missingReject.ok, false);
  assert.match(missingReject.error, /not found/i);
  assert.equal((await applyDreamProposal(store, '')).ok, false);
  assert.equal(rejectDreamProposal(store, null).ok, false);
  assert.equal(store.listAudit({ type: 'dream_rejected' }).length, 1);
});

test('listDreamProposals orders newest first, filters status/limit, parses JSON fields and honors injected now', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'Alpha memory');
  const idB = await seedMemory(store, 'Beta memory');
  const t1 = new Date('2026-03-01T10:00:00.000Z');
  const t2 = new Date('2026-03-01T11:00:00.000Z');

  const first = await runDreaming({
    memory: store,
    complete: fakeComplete(JSON.stringify({
      proposals: [{ type: 'link', title: 'First link', memoryIds: [idA, idB], relation: 'similar' }],
    })),
    now: () => t1,
  });
  const second = await runDreaming({
    memory: store,
    complete: fakeComplete(JSON.stringify({
      proposals: [
        { type: 'insight', title: 'Second insight', content: 'Deeper insight', memoryIds: [idA] },
        { type: 'close', title: 'Second close', memoryIds: [idB] },
      ],
    })),
    now: () => t2,
  });
  assert.equal(first.proposals[0].createdAt, t1.toISOString());
  assert.equal(second.proposals[0].createdAt, t2.toISOString());

  const all = listDreamProposals(store);
  assert.equal(all.length, 3);
  // t2 rows both come before the t1 row; within the same createdAt the later insert is first.
  assert.deepEqual(all.map((p) => p.title), ['Second close', 'Second insight', 'First link']);
  assert.deepEqual(all[0].memoryIds, [idB]);
  assert.equal(all[0].result, null);

  assert.equal(listDreamProposals(store, { status: 'all' }).length, 3);
  assert.equal(listDreamProposals(store, { status: null }).length, 3);
  assert.equal(listDreamProposals(store, { limit: 2 }).length, 2);
  assert.deepEqual(listDreamProposals(store, { limit: 2 }).map((p) => p.title), ['Second close', 'Second insight']);
  assert.deepEqual(listDreamProposals(store, { limit: 0 }), []);
  assert.deepEqual(listDreamProposals(store, { status: 'applied' }), []);

  const insightId = all.find((p) => p.title === 'Second insight').id;
  const rejected = rejectDreamProposal(store, insightId, { reason: 'too vague' });
  assert.equal(rejected.ok, true);

  const pending = listDreamProposals(store, { status: 'pending' });
  assert.deepEqual(pending.map((p) => p.title), ['Second close', 'First link']);
  const rejectedList = listDreamProposals(store, { status: 'rejected' });
  assert.equal(rejectedList.length, 1);
  assert.deepEqual(rejectedList[0].memoryIds, [idA]);
  assert.deepEqual(rejectedList[0].result, { reason: 'too vague' });
  assert.equal(rejectedList[0].status, 'rejected');
  assert.equal(rejectedList[0].reviewedBy, 'user');
});

test('applyDreamProposal refuses when proposal targets were deleted after dreaming', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'About to disappear');
  const idB = await seedMemory(store, 'Merge partner');
  const raw = JSON.stringify({
    proposals: [{ type: 'merge', title: 'Merge', content: 'Merged after delete', memoryIds: [idA, idB] }],
  });
  const run = await runDreaming({ memory: store, complete: fakeComplete(raw) });
  const pid = run.proposals[0].id;
  store.deleteMemory(idA);
  store.deleteMemory(idB);
  const beforeCount = countMemories(store);

  const res = await applyDreamProposal(store, pid);
  assert.equal(res.ok, false);
  assert.match(res.error, /no existing memories/i);
  assert.equal(countMemories(store), beforeCount);
  assert.equal(listDreamProposals(store)[0].status, 'pending');
  assert.equal(store.listAudit({ type: 'dream_applied' }).length, 0);
});

test('runDreaming requires complete, validates the store, and honors an aborted signal', async (t) => {
  const store = await makeStore(t);
  await assert.rejects(() => runDreaming({ memory: store }), /complete/i);
  await assert.rejects(() => runDreaming({ memory: {}, complete: async () => '' }), /not initialized/i);

  let called = 0;
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => runDreaming({
      memory: store,
      complete: async () => { called += 1; return '{"proposals":[]}'; },
      signal: ac.signal,
    }),
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(called, 0, 'complete is not called when the signal is already aborted');
  assert.equal(listDreamProposals(store).length, 0);
});

test('concurrent applyDreamProposal for the same proposal applies it only once', async (t) => {
  const store = await makeStore(t);
  const idA = await seedMemory(store, 'User studies image editing');
  const raw = JSON.stringify({
    proposals: [
      { type: 'insight', title: 'Pattern', content: 'User prefers local-first tools', memoryIds: [idA] },
    ],
  });
  const run = await runDreaming({ memory: store, complete: fakeComplete(raw) });
  const pid = run.proposals[0].id;
  const before = countMemories(store);

  const [first, second] = await Promise.all([
    applyDreamProposal(store, pid),
    applyDreamProposal(store, pid),
  ]);
  const okCount = [first, second].filter((r) => r && r.ok).length;
  assert.equal(okCount, 1);
  assert.equal(countMemories(store), before + 1);
});
