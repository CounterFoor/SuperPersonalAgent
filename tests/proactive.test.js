import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/memory/index.js';
import { ProactiveEngine, proactiveConfig } from '../src/core/proactive.js';

async function makeStore(t) {
  const store = new MemoryStore({ dbPath: ':memory:' });
  await store.init();
  t.after(() => store.close());
  return store;
}

function fenced(payload) {
  return '```json\n' + JSON.stringify(payload, null, 2) + '\n```';
}

async function seedContext(store) {
  const session = store.createSession({ title: 'Launch planning' });
  store.addMessage(session.id, { role: 'user', content: 'We need to prepare the launch checklist before Friday.' });
  store.addMessage(session.id, { role: 'assistant', content: 'I will track the checklist items.' });
  await store.addMemory({
    content: 'The user prefers launching on weekdays.',
    kind: 'preference',
    importance: 0.7,
    source: 'user',
  });
  store.createTask({ sessionId: session.id, goal: 'Prepare launch checklist' });
  return session;
}

const PROPOSAL_PAYLOAD = {
  candidates: [
    {
      content: 'Create a launch checklist with owners and due dates before Friday.',
      confidence: 0.91,
      rationale: 'The user mentioned a Friday launch deadline and a checklist.',
      tags: ['launch', 'checklist'],
    },
  ],
};

test('proactiveConfig: defaults, full config and proactive section input', () => {
  const defaults = {
    enabled: false,
    intervalMs: 300000,
    confidenceThreshold: 0.75,
    maxCandidates: 5,
    maxContextChars: 6000,
    requireConfirmation: true,
  };
  assert.deepEqual(proactiveConfig(), defaults);
  assert.deepEqual(proactiveConfig({}), defaults);
  assert.deepEqual(proactiveConfig(null), defaults);
  assert.deepEqual(proactiveConfig({ agent: {} }), defaults);

  const section = {
    enabled: true,
    intervalMs: 60000,
    confidenceThreshold: 0.9,
    maxCandidates: 3,
    maxContextChars: 4000,
    requireConfirmation: false,
  };
  const expected = { ...section };
  assert.deepEqual(proactiveConfig({ agent: { proactive: { ...section } } }), expected);
  assert.deepEqual(proactiveConfig({ ...section }), expected);
  assert.deepEqual(proactiveConfig({ proactive: { ...section } }), expected);
});

test('proactiveConfig: clamps ranges and accepts booleans and aliases', () => {
  const low = proactiveConfig({
    enabled: 'yes',
    intervalMs: 1000,
    confidenceThreshold: -2,
    maxCandidates: 0,
    maxContextChars: 10,
    requireConfirm: 'false',
  });
  assert.equal(low.enabled, true);
  assert.equal(low.intervalMs, 30000);
  assert.equal(low.confidenceThreshold, 0);
  assert.equal(low.maxCandidates, 1);
  assert.equal(low.maxContextChars, 500);
  assert.equal(low.requireConfirmation, false);

  const high = proactiveConfig({
    enabled: 'off',
    intervalMs: 9000000000,
    confidenceThreshold: 3,
    maxCandidates: 999,
    maxContextChars: 999999,
  });
  assert.equal(high.enabled, false);
  assert.equal(high.intervalMs, 9000000000);
  assert.equal(high.confidenceThreshold, 1);
  assert.equal(high.maxCandidates, 20);
  assert.equal(high.maxContextChars, 20000);

  const bad = proactiveConfig({
    intervalMs: 'abc',
    confidenceThreshold: 'nope',
    maxCandidates: null,
    maxContextChars: undefined,
  });
  assert.equal(bad.intervalMs, 300000);
  assert.equal(bad.confidenceThreshold, 0.75);
  assert.equal(bad.maxCandidates, 5);
  assert.equal(bad.maxContextChars, 6000);
});

test('scan creates pending proactive insight proposals and audits them', async (t) => {
  const store = await makeStore(t);
  const session = await seedContext(store);
  const prompts = [];
  const audited = [];
  const complete = async (prompt, options) => {
    prompts.push({ prompt, options });
    return fenced(PROPOSAL_PAYLOAD);
  };
  const fixedNow = () => new Date('2026-12-30T02:00:00.000Z');
  const engine = new ProactiveEngine({
    memory: store,
    complete,
    config: { agent: { proactive: { enabled: true } } },
    audit: (entry) => audited.push(entry),
    now: fixedNow,
  });

  const result = await engine.scan();

  assert.equal(result.scannedAt, '2026-12-30T02:00:00.000Z');
  assert.deepEqual(result.examined, { sessions: 1, messages: 2, memories: 1 });
  assert.equal(result.produced.length, 1);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].id, result.produced[0]);
  assert.equal(result.candidates[0].status, 'pending');
  assert.equal(result.candidates[0].confidence, 0.91);
  assert.equal(
    result.candidates[0].content,
    'Create a launch checklist with owners and due dates before Friday.',
  );

  // The suggestion lands as a pending insight memory with proactive provenance.
  const pending = store.listMemories({ limit: 50, status: 'pending' });
  assert.equal(pending.length, 1);
  const saved = pending[0];
  assert.equal(saved.id, result.produced[0]);
  assert.equal(saved.kind, 'insight');
  assert.equal(saved.source, 'proactive');
  assert.equal(saved.status, 'pending');
  assert.equal(saved.confidence, 0.91);
  assert.equal(saved.importance, 0.91);
  assert.ok(saved.tags.includes('proactive'));
  assert.ok(saved.tags.includes('launch'));
  assert.ok(saved.tags.includes('checklist'));
  assert.equal(saved.conflictReason, 'The user mentioned a Friday launch deadline and a checklist.');
  assert.equal(saved.reviewedAt, null);

  // Audit through MemoryStore and through the optional callback.
  const rows = store.listAudit({ type: 'proactive_suggestion', limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].data.id, saved.id);
  assert.equal(rows[0].data.confidence, 0.91);
  assert.equal(rows[0].data.rationale, 'The user mentioned a Friday launch deadline and a checklist.');
  assert.equal(audited.length, 1);
  assert.equal(audited[0].type, 'proactive_suggestion');
  assert.deepEqual(audited[0].data, rows[0].data);

  // The model received a prompt with the bounded context and JSON instructions.
  assert.equal(prompts.length, 1);
  const { prompt, options } = prompts[0];
  assert.equal(options.system.includes('JSON'), true);
  assert.equal(options.maxTokens, 900);
  assert.ok(prompt.includes('Launch planning'));
  assert.ok(prompt.includes('We need to prepare the launch checklist before Friday.'));
  assert.ok(prompt.includes('The user prefers launching on weekdays.'));
  assert.ok(prompt.includes('Prepare launch checklist'));
  assert.ok(prompt.includes('"candidates"'));
  assert.ok(prompt.includes(session.id));
});

test('scan filters candidates below the confidence threshold and keeps the boundary value', async (t) => {
  const store = await makeStore(t);
  await seedContext(store);
  const engine = new ProactiveEngine({
    memory: store,
    config: { confidenceThreshold: 0.75 },
    complete: async () =>
      JSON.stringify({
        candidates: [
          { content: 'Low confidence suggestion: archive old notes.', confidence: 0.4, rationale: 'weak signal' },
          { content: 'Just under the boundary suggestion.', confidence: 0.74, rationale: 'below threshold' },
          { content: 'Boundary confidence suggestion.', confidence: 0.75, rationale: 'meets threshold' },
          { content: 'High confidence suggestion: schedule the launch review.', confidence: 0.95, rationale: 'strong signal' },
          { content: 'Missing confidence suggestion.', rationale: 'no number' },
        ],
      }),
  });

  const result = await engine.scan();

  assert.equal(result.candidates.length, 2);
  assert.deepEqual(result.produced.length, 2);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(
    result.candidates.map((c) => c.content),
    ['High confidence suggestion: schedule the launch review.', 'Boundary confidence suggestion.'],
  );
  assert.deepEqual(result.candidates.map((c) => c.confidence), [0.95, 0.75]);

  const pending = store.listMemories({ limit: 50, status: 'pending' });
  assert.equal(pending.length, 2);
  assert.deepEqual(
    pending.map((m) => m.content).sort(),
    ['Boundary confidence suggestion.', 'High confidence suggestion: schedule the launch review.'],
  );
});

test('scan takes at most maxCandidates highest-confidence candidates', async (t) => {
  const store = await makeStore(t);
  await seedContext(store);
  const engine = new ProactiveEngine({
    memory: store,
    config: { confidenceThreshold: 0.5, maxCandidates: 2 },
    complete: async () =>
      JSON.stringify({
        candidates: [
          { content: 'Suggestion alpha.', confidence: 0.8, rationale: 'a' },
          { content: 'Suggestion beta.', confidence: 0.95, rationale: 'b' },
          { content: 'Suggestion gamma.', confidence: 0.85, rationale: 'c' },
          { content: 'Suggestion delta.', confidence: 0.9, rationale: 'd' },
        ],
      }),
  });

  const result = await engine.scan();

  assert.equal(result.candidates.length, 2);
  assert.deepEqual(
    result.candidates.map((c) => c.content),
    ['Suggestion beta.', 'Suggestion delta.'],
  );
  assert.deepEqual(result.candidates.map((c) => c.confidence), [0.95, 0.9]);
  assert.equal(result.produced.length, 2);
  assert.equal(store.listMemories({ limit: 50, status: 'pending' }).length, 2);
});

test('scan handles malformed model output, missing complete and complete errors gracefully', async (t) => {
  const store = await makeStore(t);
  await seedContext(store);
  const malformed = [
    'not json at all',
    '```json\n{ "candidates": [ broken\n```',
    '',
    null,
    undefined,
    '{"candidates": "not-an-array"}',
    '{"candidates": [null, 42, {"content": ""}, {"content": "x", "confidence": {"bad": 1}}]}',
  ];
  for (const raw of malformed) {
    const engine = new ProactiveEngine({
      memory: store,
      config: { confidenceThreshold: 0.5 },
      complete: async () => raw,
    });
    const result = await engine.scan();
    assert.equal(typeof result.scannedAt, 'string');
    assert.deepEqual(result.examined, { sessions: 1, messages: 2, memories: 1 });
    assert.deepEqual(result.produced, []);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.candidates, []);
  }
  // None of the malformed payloads stored anything or produced a suggestion audit.
  assert.equal(store.listMemories({ limit: 50, status: 'pending' }).length, 0);

  const noComplete = new ProactiveEngine({ memory: store });
  const noCompleteResult = await noComplete.scan();
  assert.deepEqual(noCompleteResult.examined, { sessions: 0, messages: 0, memories: 0 });
  assert.deepEqual(noCompleteResult.produced, []);
  assert.deepEqual(noCompleteResult.skipped, []);
  assert.deepEqual(noCompleteResult.candidates, []);

  const notFunction = new ProactiveEngine({ memory: store, complete: 'nope' });
  assert.deepEqual((await notFunction.scan()).produced, []);

  const throwing = new ProactiveEngine({
    memory: store,
    complete: async () => {
      throw new Error('provider offline');
    },
  });
  const thrownResult = await throwing.scan();
  assert.deepEqual(thrownResult.examined, { sessions: 1, messages: 2, memories: 1 });
  assert.deepEqual(thrownResult.produced, []);
  assert.deepEqual(thrownResult.skipped, []);
  assert.deepEqual(thrownResult.candidates, []);
  assert.equal(store.listAudit({ type: 'proactive_suggestion', limit: 10 }).length, 0);
});

test('scan parses fenced JSON embedded in prose and never auto-approves', async (t) => {
  const store = await makeStore(t);
  await seedContext(store);
  const activeBefore = store.listMemories({ limit: 50, status: 'active' });
  let approveCalls = 0;
  let rejectCalls = 0;
  const realApprove = store.approveMemory.bind(store);
  const realReject = store.rejectMemory.bind(store);
  store.approveMemory = (...args) => {
    approveCalls += 1;
    return realApprove(...args);
  };
  store.rejectMemory = (...args) => {
    rejectCalls += 1;
    return realReject(...args);
  };

  const engine = new ProactiveEngine({
    memory: store,
    // Even when confirmation is not requested, the engine keeps suggestions pending.
    config: { requireConfirmation: false, enabled: true },
    complete: async () =>
      'Here are my suggestions:\n\n' + fenced(PROPOSAL_PAYLOAD) + '\n\nHope that helps.',
  });

  const result = await engine.scan();

  assert.equal(result.produced.length, 1);
  assert.equal(approveCalls, 0);
  assert.equal(rejectCalls, 0);
  const activeAfter = store.listMemories({ limit: 50, status: 'active' });
  assert.deepEqual(activeAfter.map((m) => m.id), activeBefore.map((m) => m.id));
  const saved = store.getMemory(result.produced[0]);
  assert.equal(saved.status, 'pending');
  assert.equal(saved.reviewedAt, null);
});

test('scan dedupes repeated suggestions through memory.proposeMemory', async (t) => {
  const store = await makeStore(t);
  await seedContext(store);
  const engine = new ProactiveEngine({
    memory: store,
    audit: () => {},
    complete: async () => JSON.stringify(PROPOSAL_PAYLOAD),
  });

  const first = await engine.scan();
  assert.equal(first.produced.length, 1);
  const existingId = first.produced[0];

  const second = await engine.scan();
  assert.deepEqual(second.produced, []);
  assert.deepEqual(second.skipped, [existingId]);
  assert.equal(second.candidates.length, 1);
  assert.equal(second.candidates[0].id, existingId);
  assert.equal(second.candidates[0].status, 'duplicate');
  assert.equal(store.listMemories({ limit: 50, status: 'pending' }).length, 1);
  assert.equal(store.listAudit({ type: 'proactive_suggestion', limit: 10 }).length, 1);
});

test('scan bounds context to maxContextChars and limits examined sessions and messages', async (t) => {
  const store = await makeStore(t);
  for (let s = 0; s < 5; s++) {
    const session = store.createSession({ title: `Session ${s}` });
    for (let m = 0; m < 20; m++) {
      store.addMessage(session.id, {
        role: m % 2 === 0 ? 'user' : 'assistant',
        content: `session-${s}-message-${m} ` + 'x'.repeat(1200),
      });
    }
  }
  for (let i = 0; i < 3; i++) {
    await store.addMemory({ content: `Background fact number ${i}.`, kind: 'fact', importance: 0.6 });
  }
  const captured = [];
  const engine = new ProactiveEngine({
    memory: store,
    config: { maxContextChars: 600, confidenceThreshold: 0.7 },
    complete: async (prompt) => {
      captured.push(prompt);
      return '{"candidates":[]}';
    },
  });

  const result = await engine.scan();

  assert.deepEqual(result.examined, { sessions: 3, messages: 36, memories: 3 });
  assert.equal(captured.length, 1);
  const match = captured[0].match(/<context>\n([\s\S]*?)\n<\/context>/);
  assert.ok(match, 'prompt carries a <context> block');
  assert.ok(match[1].length <= 600, `context was ${match[1].length} chars`);
  assert.ok(match[1].includes('[Recent sessions]'));
  // Only the three newest sessions and the last 12 messages of each are examined.
  assert.equal(result.examined.sessions, 3);
  assert.equal(result.examined.messages, 36);
});

test('scan respects an aborted signal without calling the model', async (t) => {
  const store = await makeStore(t);
  await seedContext(store);
  let calls = 0;
  const engine = new ProactiveEngine({
    memory: store,
    complete: async () => {
      calls += 1;
      return JSON.stringify(PROPOSAL_PAYLOAD);
    },
  });
  const controller = new AbortController();
  controller.abort();
  const result = await engine.scan({ signal: controller.signal });
  assert.equal(calls, 0);
  assert.deepEqual(result.produced, []);
  assert.deepEqual(result.examined, { sessions: 0, messages: 0, memories: 0 });
});
