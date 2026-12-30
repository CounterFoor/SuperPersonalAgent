import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, VALID_RELATIONS } from '../src/memory/index.js';

async function makeStore(t, config = {}) {
  const store = new MemoryStore({ dbPath: ':memory:', config });
  await store.init();
  t.after(() => store.close());
  return store;
}

const NO_AUTOLINK = { memory: { relations: { autoLink: false } } };

function isIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

test('VALID_RELATIONS exports the five typed relations', () => {
  assert.deepEqual([...VALID_RELATIONS], ['similar', 'supports', 'contradicts', 'causes', 'refines']);
  assert.ok(Object.isFrozen(VALID_RELATIONS));
});

test('linkMemories validates relations, upserts and audits typed links', async (t) => {
  const store = await makeStore(t, { memory: { relations: { autoLink: false } } });
  const a = await store.addMemory({ content: 'Fuel memo alpha', dedupe: false });
  const b = await store.addMemory({ content: 'Garden note beta', dedupe: false });

  for (const rel of VALID_RELATIONS) {
    assert.equal(store.linkMemories(a.id, b.id, rel, 0.5), true, `expected ${rel} to be accepted`);
  }
  // Invalid relation, self link, and missing endpoints are refused.
  assert.equal(store.linkMemories(a.id, b.id, 'bogus', 0.5), false);
  assert.equal(store.linkMemories(a.id, b.id, '', 0.5), true); // empty falls back to default 'similar'
  assert.equal(store.linkMemories(a.id, a.id, 'supports', 0.5), false);
  assert.equal(store.linkMemories('missing', b.id, 'supports', 0.5), false);
  assert.equal(store.linkMemories(a.id, 'missing', 'supports', 0.5), false);
  assert.equal(store.linkMemories(a.id, b.id, 'bogus', 0.5), false);

  // Upsert updates weight and audits both writes.
  const before = store.listAudit({ type: 'memory_linked', limit: 100 }).length;
  assert.equal(store.linkMemories(a.id, b.id, 'supports', 0.9), true);
  const linked = store.listAudit({ type: 'memory_linked', limit: 100 });
  assert.equal(linked.length, before + 1);
  const latest = linked[0];
  assert.equal(latest.type, 'memory_linked');
  assert.deepEqual(latest.data, { fromId: a.id, toId: b.id, relation: 'supports', weight: 0.9 });
  assert.ok(isIso(latest.createdAt));

  const links = store.listMemoryLinks(a.id).filter((l) => l.relation === 'supports');
  assert.equal(links.length, 1);
  assert.equal(links[0].weight, 0.9);
  assert.equal(links[0].direction, 'out');
  assert.equal(links[0].otherId, b.id);
  assert.equal(links[0].otherContent, 'Garden note beta');
  assert.equal(links[0].fromId, a.id);
  assert.equal(links[0].toId, b.id);
  assert.ok(isIso(links[0].createdAt));
});

test('legacy related relation stays accepted without typed-link audit', async (t) => {
  const store = await makeStore(t, NO_AUTOLINK);
  const a = await store.addMemory({ content: 'Legacy A', dedupe: false });
  const b = await store.addMemory({ content: 'Legacy B', dedupe: false });
  assert.equal(store.linkMemories(a.id, b.id, 'related', 0.75), true);
  const out = store.listMemoryLinks(a.id);
  assert.equal(out.length, 1);
  assert.equal(out[0].relation, 'related');
  assert.equal(out[0].weight, 0.75);
  assert.equal(store.listAudit({ type: 'memory_linked' }).length, 0);
  assert.equal(store.getLinkedMemories(a.id, { depth: 1 })[0].linkRelation, 'related');
});

test('unlinkMemories removes matching links, audits and leaves the rest alone', async (t) => {
  const store = await makeStore(t, NO_AUTOLINK);
  const a = await store.addMemory({ content: 'Alpha memory', dedupe: false });
  const b = await store.addMemory({ content: 'Beta memory', dedupe: false });
  const c = await store.addMemory({ content: 'Gamma memory', dedupe: false });
  store.linkMemories(a.id, b.id, 'supports', 0.9);
  store.linkMemories(a.id, b.id, 'causes', 0.4);
  store.linkMemories(a.id, c.id, 'supports', 0.6);
  store.linkMemories(b.id, a.id, 'supports', 0.8);

  assert.equal(store.unlinkMemories(a.id, b.id, 'supports'), 1);
  assert.equal(store.listMemoryLinks(a.id).filter((l) => l.direction === 'out').length, 2);
  const audits = store.listAudit({ type: 'memory_unlinked', limit: 10 });
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].data, { fromId: a.id, toId: b.id, relation: 'supports', count: 1 });

  assert.equal(store.unlinkMemories(a.id, b.id), 1);
  assert.equal(store.unlinkMemories(a.id, b.id), 0);
  assert.equal(store.listAudit({ type: 'memory_unlinked', limit: 10 }).length, 2);

  const remaining = store.listMemoryLinks(a.id);
  assert.deepEqual(remaining.map((l) => `${l.fromId}:${l.toId}:${l.relation}`).sort(), [
    `${a.id}:${c.id}:supports`,
    `${b.id}:${a.id}:supports`,
  ].sort());
  // Incoming direction is listed with otherId = source and direction 'in'.
  const incoming = remaining.find((l) => l.fromId === b.id);
  assert.equal(incoming.direction, 'in');
  assert.equal(incoming.otherId, b.id);
  assert.equal(incoming.otherContent, 'Beta memory');
});

test('listMemoryLinks and getMemory includeLinks report both directions', async (t) => {
  const store = await makeStore(t, NO_AUTOLINK);
  const a = await store.addMemory({ content: 'Anchor memory', dedupe: false });
  const b = await store.addMemory({ content: 'Outgoing target', dedupe: false });
  const c = await store.addMemory({ content: 'Incoming source', dedupe: false });

  assert.deepEqual(store.listMemoryLinks(a.id), []);
  assert.deepEqual(store.listMemoryLinks('missing'), []);
  assert.equal(store.getMemory(a.id).links, undefined);
  store.linkMemories(a.id, b.id, 'supports', 0.8);
  store.linkMemories(c.id, a.id, 'contradicts', 0.3);

  const links = store.listMemoryLinks(a.id);
  assert.equal(links.length, 2);
  const out = links.find((l) => l.fromId === a.id);
  assert.equal(out.direction, 'out');
  assert.equal(out.otherId, b.id);
  assert.equal(out.otherContent, 'Outgoing target');
  assert.equal(out.relation, 'supports');
  assert.equal(out.weight, 0.8);
  const incoming = links.find((l) => l.toId === a.id);
  assert.equal(incoming.direction, 'in');
  assert.equal(incoming.otherId, c.id);
  assert.equal(incoming.otherContent, 'Incoming source');
  assert.equal(incoming.relation, 'contradicts');

  const withLinks = store.getMemory(a.id, { includeLinks: true });
  assert.equal(withLinks.id, a.id);
  assert.equal(withLinks.links.length, 2);
  assert.deepEqual(withLinks.links, links);
  assert.equal(store.getMemory('missing', { includeLinks: true }), null);
});

test('getLinkedMemories filters traversal by relation and keeps link metadata', async (t) => {
  const store = await makeStore(t, NO_AUTOLINK);
  const a = await store.addMemory({ content: 'Node A', dedupe: false });
  const b = await store.addMemory({ content: 'Node B', dedupe: false });
  const c = await store.addMemory({ content: 'Node C', dedupe: false });
  const d = await store.addMemory({ content: 'Node D', dedupe: false });
  store.linkMemories(a.id, b.id, 'supports', 0.9);
  store.linkMemories(b.id, c.id, 'refines', 0.8);
  store.linkMemories(a.id, d.id, 'contradicts', 0.7);

  const all = store.getLinkedMemories(a.id, { depth: 2, limit: 10 });
  assert.deepEqual(new Set(all.map((m) => m.id)), new Set([b.id, c.id, d.id]));
  const bAll = all.find((m) => m.id === b.id);
  assert.equal(bAll.linkRelation, 'supports');
  assert.equal(bAll.linkWeight, 0.9);

  // Only 'supports' edges may be traversed: a -> b is supports, b -> c is refines.
  const supports = store.getLinkedMemories(a.id, { depth: 2, limit: 10, relation: 'supports' });
  assert.deepEqual(supports.map((m) => m.id), [b.id]);
  assert.equal(supports[0].linkRelation, 'supports');
  assert.equal(supports[0].linkWeight, 0.9);

  const refinesFromA = store.getLinkedMemories(a.id, { depth: 2, relation: 'refines' });
  assert.deepEqual(refinesFromA, []);
  const refinesFromB = store.getLinkedMemories(b.id, { depth: 2, relation: 'refines' });
  assert.deepEqual(refinesFromB.map((m) => m.id), [c.id]);

  const contradicts = store.getLinkedMemories(a.id, { depth: 1, relation: 'contradicts' });
  assert.deepEqual(contradicts.map((m) => m.id), [d.id]);
  assert.equal(contradicts[0].linkRelation, 'contradicts');
  assert.equal(contradicts[0].linkWeight, 0.7);

  // Limit still applies after filtering; unknown relation yields nothing; missing id yields [].
  assert.equal(store.getLinkedMemories(a.id, { depth: 2, relation: 'supports', limit: 1 }).length, 1);
  assert.deepEqual(store.getLinkedMemories(a.id, { relation: 'bogus' }), []);
  assert.deepEqual(store.getLinkedMemories('missing', { relation: 'supports' }), []);
});

test('evolveMemory creates a new active memory, supersedes the old one and links typed relation', async (t) => {
  const store = await makeStore(t, NO_AUTOLINK);
  const old = await store.addMemory({
    content: 'Old coffee preference',
    kind: 'preference',
    importance: 0.4,
    tags: ['coffee', 'old'],
    dedupe: false,
  });

  const res = await store.evolveMemory(old.id, {
    content: 'New coffee preference',
    kind: 'preference',
    importance: 0.9,
    tags: ['new', 'coffee'],
    relation: 'refines',
    reason: 'user refined preference',
  });
  assert.ok(res);
  assert.equal(res.link.fromId, res.newMemory.id);
  assert.equal(res.link.toId, old.id);
  assert.equal(res.link.relation, 'refines');

  const newId = res.newMemory.id;
  assert.notEqual(newId, old.id);
  assert.equal(res.newMemory.content, 'New coffee preference');
  assert.equal(res.newMemory.kind, 'preference');
  assert.equal(res.newMemory.importance, 0.9);
  assert.deepEqual(res.newMemory.tags, ['coffee', 'old', 'new']);
  assert.equal(res.newMemory.status, 'active');
  assert.equal(res.newMemory.source, 'evolve');
  assert.equal(res.newMemory.reviewedBy, 'user');
  assert.ok(isIso(res.newMemory.reviewedAt));

  assert.equal(res.oldMemory.id, old.id);
  assert.equal(res.oldMemory.supersededBy, newId);
  assert.equal(res.oldMemory.supersededReason, 'user refined preference');
  assert.equal(res.oldMemory.content, 'Old coffee preference');

  const storedOld = store.getMemory(old.id);
  assert.equal(storedOld.supersededBy, newId);
  assert.equal(storedOld.supersededReason, 'user refined preference');
  const active = store.listMemories({ limit: 20 });
  assert.ok(active.some((m) => m.id === newId));
  assert.ok(!active.some((m) => m.id === old.id));
  const withSuperseded = store.listMemories({ limit: 20, includeSuperseded: true });
  assert.ok(withSuperseded.some((m) => m.id === old.id));

  // Typed link new -> old is present in both directions of listMemoryLinks.
  const newLinks = store.listMemoryLinks(newId);
  assert.equal(newLinks.length, 1);
  assert.equal(newLinks[0].relation, 'refines');
  assert.equal(newLinks[0].direction, 'out');
  assert.equal(newLinks[0].otherId, old.id);
  assert.equal(newLinks[0].otherContent, 'Old coffee preference');
  const oldLinks = store.getMemory(old.id, { includeLinks: true }).links;
  assert.equal(oldLinks.length, 1);
  assert.equal(oldLinks[0].direction, 'in');
  assert.equal(oldLinks[0].otherId, newId);
  assert.equal(oldLinks[0].relation, 'refines');

  const evolvedAudits = store.listAudit({ type: 'memory_evolved', limit: 10 });
  assert.equal(evolvedAudits.length, 1);
  assert.deepEqual(evolvedAudits[0].data, {
    oldId: old.id,
    newId,
    relation: 'refines',
    reason: 'user refined preference',
  });
  const typedAudits = store.listAudit({ type: 'memory_linked', limit: 10 });
  assert.equal(typedAudits.length, 1);
  assert.deepEqual(typedAudits[0].data, { fromId: newId, toId: old.id, relation: 'refines', weight: 1 });
});

test('evolveMemory defaults content/kind/importance/tags, reason and supports custom relation', async (t) => {
  const store = await makeStore(t, NO_AUTOLINK);
  const old = await store.addMemory({
    content: 'Keep this content',
    kind: 'procedure',
    importance: 0.7,
    tags: ['base'],
    dedupe: false,
  });

  const keep = await store.evolveMemory(old.id, { tags: ['extra'] });
  assert.ok(keep);
  assert.equal(keep.newMemory.content, 'Keep this content');
  assert.equal(keep.newMemory.kind, 'procedure');
  assert.equal(keep.newMemory.importance, 0.7);
  assert.deepEqual(keep.newMemory.tags, ['base', 'extra']);
  assert.equal(keep.link.relation, 'refines');
  assert.equal(keep.oldMemory.supersededReason, `evolved into ${keep.newMemory.id}`);
  const audit = store.listAudit({ type: 'memory_evolved', limit: 1 })[0];
  assert.equal(audit.data.reason, `evolved into ${keep.newMemory.id}`);

  const custom = await store.evolveMemory(keep.newMemory.id, {
    relation: 'supports',
    reason: 'supports previous step',
    reviewedBy: 'alice',
  });
  assert.ok(custom);
  assert.equal(custom.link.relation, 'supports');
  assert.equal(custom.newMemory.reviewedBy, 'alice');
  assert.equal(custom.link.fromId, custom.newMemory.id);
  assert.equal(custom.link.toId, keep.newMemory.id);
  const links = store.listMemoryLinks(custom.newMemory.id);
  assert.ok(links.some((l) => l.toId === keep.newMemory.id && l.relation === 'supports'));
});

test('evolveMemory returns null for missing memory or empty content and changes nothing', async (t) => {
  const store = await makeStore(t, NO_AUTOLINK);
  assert.equal(await store.evolveMemory('missing', { content: 'x' }), null);

  const old = await store.addMemory({ content: 'Stays put', dedupe: false });
  assert.equal(await store.evolveMemory(old.id, { content: '   ' }), null);
  assert.equal(await store.evolveMemory(old.id, { content: null }), null);
  const after = store.getMemory(old.id);
  assert.equal(after.content, 'Stays put');
  assert.equal(after.supersededBy, null);
  assert.equal(store.listMemories({ limit: 10 }).length, 1);
  assert.equal(store.listAudit({ type: 'memory_evolved' }).length, 0);
});

test('relations config: autoLink false or enabled false suppresses automatic links', async (t) => {
  for (const relations of [{ autoLink: false }, { enabled: false }]) {
    const store = await makeStore(t, {
      memory: { linkThreshold: 0.01, dedupeThreshold: 0.99, relations },
    });
    const a = await store.addMemory({ content: '手冲咖啡滤杯参数', dedupe: false });
    const b = await store.addMemory({ content: '手冲咖啡滤杯参数 细研磨', dedupe: false });
    assert.equal(a.action, 'added');
    assert.equal(b.action, 'added');
    assert.deepEqual(store.listMemoryLinks(a.id), []);
    assert.deepEqual(store.listMemoryLinks(b.id), []);
    assert.equal(store.listAudit({ type: 'memory_linked' }).length, 0);
  }
});

test('relations config: autoLink uses defaultRelation when allowed and respects minWeight', async (t) => {
  const enabled = await makeStore(t, {
    memory: {
      linkThreshold: 0.01,
      dedupeThreshold: 0.999,
      relations: {
        enabled: true,
        autoLink: true,
        defaultRelation: 'supports',
        allowed: ['similar', 'supports'],
        minWeight: 0.2,
      },
    },
  });
  const a = await enabled.addMemory({ content: '手冲咖啡滤杯参数', dedupe: false });
  const b = await enabled.addMemory({ content: '手冲咖啡滤杯参数 细研磨', dedupe: false });
  const links = enabled.listMemoryLinks(a.id);
  assert.equal(links.length, 1);
  assert.equal(links[0].relation, 'supports');
  assert.equal(links[0].direction, 'in');
  assert.equal(links[0].fromId, b.id);
  assert.equal(links[0].otherId, b.id);
  assert.ok(links[0].weight >= 0.2 && links[0].weight <= 1);
  const audits = enabled.listAudit({ type: 'memory_linked', limit: 10 });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].data.relation, 'supports');
  assert.equal(audits[0].data.weight, links[0].weight);

  // defaultRelation not in allowed -> no automatic link.
  const notAllowed = await makeStore(t, {
    memory: {
      linkThreshold: 0.01,
      dedupeThreshold: 0.999,
      relations: { defaultRelation: 'supports', allowed: ['similar'], minWeight: 0.01 },
    },
  });
  const c = await notAllowed.addMemory({ content: '手冲咖啡滤杯参数', dedupe: false });
  await notAllowed.addMemory({ content: '手冲咖啡滤杯参数 细研磨', dedupe: false });
  assert.deepEqual(notAllowed.listMemoryLinks(c.id), []);
  assert.equal(notAllowed.listAudit({ type: 'memory_linked' }).length, 0);

  // minWeight above the pair similarity -> no link.
  const strict = await makeStore(t, {
    memory: {
      linkThreshold: 0.01,
      dedupeThreshold: 0.999,
      relations: { defaultRelation: 'similar', minWeight: 1 },
    },
  });
  const d = await strict.addMemory({ content: 'alpha beta gamma delta', dedupe: false });
  await strict.addMemory({ content: 'alpha beta gamma epsilon', dedupe: false });
  assert.deepEqual(strict.listMemoryLinks(d.id), []);
  assert.equal(strict.listAudit({ type: 'memory_linked' }).length, 0);

  // Same pair with a low minWeight links as similar with weight = cosine similarity.
  const loose = await makeStore(t, {
    memory: {
      linkThreshold: 0.01,
      dedupeThreshold: 0.999,
      relations: { defaultRelation: 'similar', minWeight: 0.01 },
    },
  });
  const e = await loose.addMemory({ content: 'alpha beta gamma delta', dedupe: false });
  await loose.addMemory({ content: 'alpha beta gamma epsilon', dedupe: false });
  const looseLinks = loose.listMemoryLinks(e.id);
  assert.equal(looseLinks.length, 1);
  assert.equal(looseLinks[0].relation, 'similar');
  assert.ok(looseLinks[0].weight >= 0.01);
});

test('relations config absent: legacy linkThreshold auto-links as similar', async (t) => {
  const store = await makeStore(t, { memory: { linkThreshold: 0.1, dedupeThreshold: 0.99 } });
  assert.equal(store.relations.enabled, true);
  assert.equal(store.relations.autoLink, true);
  assert.equal(store.relations.defaultRelation, 'similar');
  assert.equal(store.relations.minWeight, 0.1);
  assert.deepEqual([...store.relations.allowed], [...VALID_RELATIONS]);

  const a = await store.addMemory({ content: '手冲咖啡滤杯参数', dedupe: false });
  await store.addMemory({ content: '手冲咖啡滤杯参数 细研磨', dedupe: false });
  const links = store.listMemoryLinks(a.id);
  assert.ok(links.length >= 1);
  assert.ok(links.every((l) => l.relation === 'similar' && l.weight >= 0.1));
});

test('relations config invalid values fall back to safe defaults', async (t) => {
  const store = await makeStore(t, {
    memory: {
      relations: {
        defaultRelation: 'bogus',
        allowed: ['not-a-relation', 'supports', 42],
        minWeight: 'nope',
      },
    },
  });
  assert.equal(store.relations.defaultRelation, 'similar');
  assert.deepEqual([...store.relations.allowed], ['supports']);
  assert.ok(Number.isFinite(store.relations.minWeight));
  assert.equal(store.relations.enabled, true);
  assert.equal(store.relations.autoLink, true);
});

test('pending proposal memories do not create automatic relation links', async (t) => {
  const store = await makeStore(t, {
    memory: {
      relations: { autoLink: true, minWeight: 0.1 },
      dedupeThreshold: 0.99,
      linkThreshold: 0.1,
    },
  });
  await store.addMemory({ content: '手冲咖啡滤杯参数', dedupe: false });
  const proposed = await store.proposeMemory({
    content: '手冲咖啡滤杯参数 细研磨',
    kind: 'fact',
    confidence: 0.9,
  });
  assert.equal(proposed.action, 'proposed');
  assert.equal(store.getMemory(proposed.memory.id).status, 'pending');
  assert.equal(store.listMemoryLinks(proposed.memory.id).length, 0);
});
