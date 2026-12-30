import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/memory/index.js';
import {
  TriggerEngine,
  triggersConfig,
  matchesPattern,
  renderPrompt,
} from '../src/core/triggers.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function makeEngine(t, opts = {}) {
  const store = new MemoryStore({ dbPath: ':memory:' });
  await store.init();
  t.after(() => {
    try { store.close(); } catch { /* ignore */ }
  });
  const engine = new TriggerEngine({ memory: store, ...opts });
  return { store, engine };
}

const TABLES = ['threads', 'subscriptions', 'triggers', 'thread_events', 'trigger_dispatches'];

test('triggersConfig defaults and normalization', () => {
  assert.deepEqual(triggersConfig(), {
    enabled: false,
    maxThreads: 50,
    maxEventsPerThread: 200,
    allowSlowPath: true,
  });
  assert.deepEqual(triggersConfig({ triggers: { enabled: true, maxThreads: 5, maxEventsPerThread: 10, allowSlowPath: false } }), {
    enabled: true,
    maxThreads: 5,
    maxEventsPerThread: 10,
    allowSlowPath: false,
  });
  // Accepts the section itself as well as the full config.
  assert.deepEqual(triggersConfig({ enabled: true, maxThreads: 3 }), {
    enabled: true,
    maxThreads: 3,
    maxEventsPerThread: 200,
    allowSlowPath: true,
  });
  // Clamps invalid or out-of-range numbers.
  assert.deepEqual(triggersConfig({ triggers: { maxThreads: 0, maxEventsPerThread: -4 } }), {
    enabled: false,
    maxThreads: 1,
    maxEventsPerThread: 1,
    allowSlowPath: true,
  });
});

test('matchesPattern handles null, strings, nested objects, arrays and primitives', () => {
  assert.equal(matchesPattern(null, { a: 1 }), true);
  assert.equal(matchesPattern(undefined, { a: 1 }), true);
  assert.equal(matchesPattern('', { a: 1 }), true);
  assert.equal(matchesPattern({}, null), true);

  // String pattern: substring of JSON.stringify(payload).
  assert.equal(matchesPattern('deploy', { text: 'please deploy now' }), true);
  assert.equal(matchesPattern('missing', { text: 'please deploy now' }), false);
  assert.equal(matchesPattern('deploy', 'deploy now'), true);

  // Object: recursive matching, primitive equality, string includes.
  assert.equal(matchesPattern({ level: 'error' }, { level: 'error', extra: [1, 2] }), true);
  assert.equal(matchesPattern({ level: 'error' }, { level: 'warn' }), false);
  assert.equal(matchesPattern({ text: 'deploy' }, { text: 'please deploy now' }), true);
  assert.equal(matchesPattern({ count: 2 }, { count: 2 }), true);
  assert.equal(matchesPattern({ count: 2 }, { count: 3 }), false);
  assert.equal(matchesPattern({ ok: true }, { ok: true }), true);
  assert.equal(matchesPattern({ a: { b: { c: 'x' } } }, { a: { b: { c: 'xyz' } } }), true);
  assert.equal(matchesPattern({ a: { b: { c: 'x' } } }, { a: { b: { c: 'yz' } } }), false);
  assert.equal(matchesPattern({ a: 1 }, null), false);
  assert.equal(matchesPattern({ a: 1 }, { b: 1 }), false);

  // Arrays: every pattern element must match some payload element.
  assert.equal(matchesPattern(['a', 'b'], ['a', 'b', 'c']), true);
  assert.equal(matchesPattern(['a', 'z'], ['a', 'b', 'c']), false);
  assert.equal(matchesPattern(['a'], 'a'), false);
  assert.equal(matchesPattern([{ kind: 'x' }, 'b'], [{ kind: 'xyz' }, 'b']), true);
  assert.equal(matchesPattern([], ['anything']), true);

  // Nested array of objects.
  assert.equal(
    matchesPattern({ tags: ['ops', 'urgent'] }, { tags: ['daily', 'ops', 'urgent'] }),
    true
  );
  assert.equal(matchesPattern({ tags: ['missing'] }, { tags: ['ops'] }), false);
});

test('renderPrompt replaces payload, type, thread and source templates', () => {
  const event = { type: 'message', payload: { text: 'hello' }, source: 'api' };
  const thread = { name: 'Ops' };
  const rendered = renderPrompt(
    '[{{thread}}] {{type}} from {{source}}: {{payload}}',
    { thread, event, trigger: { name: 't' } }
  );
  assert.equal(rendered, '[Ops] message from api: {"text":"hello"}');
  assert.equal(renderPrompt('no placeholders', { thread, event }), 'no placeholders');
  assert.equal(renderPrompt('{{payload}}', { thread, event: { type: 'x', payload: 'raw', source: 's' } }), 'raw');
  assert.equal(renderPrompt('{{unknown}}', { thread, event }), '{{unknown}}');
  assert.equal(renderPrompt(null, { thread, event }), '');
});

test('constructor fails cleanly without an initialized MemoryStore', () => {
  assert.throws(() => new TriggerEngine({}), /MemoryStore/);
  assert.throws(() => new TriggerEngine({ memory: {} }), /MemoryStore/);
  const uninitialized = new MemoryStore({ dbPath: ':memory:' });
  assert.throws(() => new TriggerEngine({ memory: uninitialized }), /MemoryStore/);
});

test('ensureTables lazily creates all tables and CRUD works with validation', async (t) => {
  const { engine } = await makeEngine(t);
  const names = engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const table of TABLES) assert.ok(names.includes(table), `missing table ${table}`);

  assert.deepEqual(engine.listThreads(), []);
  assert.throws(() => engine.createThread({ name: '   ' }), (err) => err.status === 400);
  const thread = engine.createThread({ name: ' Ops ', description: 'operations' });
  assert.ok(thread.id);
  assert.equal(thread.name, 'Ops');
  assert.equal(thread.description, 'operations');
  assert.equal(thread.createdAt, thread.updatedAt);
  assert.equal(engine.getThread(thread.id).id, thread.id);
  assert.equal(engine.getThread('missing'), null);

  const updated = engine.updateThread(thread.id, { description: 'updated' });
  assert.equal(updated.name, 'Ops');
  assert.equal(updated.description, 'updated');
  assert.equal(engine.updateThread('missing', { name: 'x' }), null);

  // Subscriptions: defaults, parsed filter, validation.
  assert.throws(() => engine.createSubscription({ threadId: 'missing' }), (err) => err.status === 404);
  assert.throws(() => engine.createSubscription({ threadId: thread.id, mode: 'bogus' }), (err) => err.status === 400);
  assert.throws(() => engine.createSubscription({ threadId: thread.id, filter: '{bad json' }), (err) => err.status === 400);

  const sub = engine.createSubscription({
    threadId: thread.id,
    sessionId: 'sess-1',
    mode: 'both',
    filter: '{"level":"error"}',
  });
  assert.equal(sub.threadId, thread.id);
  assert.equal(sub.sessionId, 'sess-1');
  assert.equal(sub.mode, 'both');
  assert.deepEqual(sub.filter, { level: 'error' });
  assert.equal(sub.enabled, true);

  const subUpdated = engine.updateSubscription(sub.id, { enabled: false, filter: { level: 'warn' } });
  assert.equal(subUpdated.enabled, false);
  assert.deepEqual(subUpdated.filter, { level: 'warn' });
  assert.equal(subUpdated.mode, 'both');
  assert.equal(engine.updateSubscription('missing', { enabled: true }), null);
  assert.throws(() => engine.updateSubscription(sub.id, { mode: 'nope' }), (err) => err.status === 400);
  const subOnlyFast = engine.createSubscription({ threadId: thread.id });
  assert.equal(subOnlyFast.mode, 'fast');
  assert.equal(subOnlyFast.filter, null);
  assert.equal(subOnlyFast.sessionId, null);
  assert.deepEqual(engine.listSubscriptions({ threadId: thread.id }).map((s) => s.id), [sub.id, subOnlyFast.id]);
  assert.equal(engine.deleteSubscription(subOnlyFast.id), true);
  assert.equal(engine.deleteSubscription(subOnlyFast.id), false);

  // Triggers: defaults, parsed pattern, validation.
  assert.throws(() => engine.createTrigger({ threadId: 'missing', name: 't' }), (err) => err.status === 404);
  assert.throws(() => engine.createTrigger({ threadId: thread.id, name: '' }), (err) => err.status === 400);
  assert.throws(() => engine.createTrigger({ threadId: thread.id, name: 't', action: 'bogus' }), (err) => err.status === 400);
  assert.throws(() => engine.createTrigger({ threadId: thread.id, name: 't', pattern: '{bad' }), (err) => err.status === 400);

  const trig = engine.createTrigger({
    threadId: thread.id,
    name: 'Deploy watcher',
    eventType: 'message',
    pattern: '{"text":"deploy"}',
    action: 'run_agent',
    prompt: 'Deploy: {{payload}}',
  });
  assert.equal(trig.name, 'Deploy watcher');
  assert.equal(trig.eventType, 'message');
  assert.deepEqual(trig.pattern, { text: 'deploy' });
  assert.equal(trig.action, 'run_agent');
  assert.equal(trig.prompt, 'Deploy: {{payload}}');
  assert.equal(trig.enabled, true);
  assert.equal(trig.lastFiredAt, null);

  const trigUpdated = engine.updateTrigger(trig.id, { pattern: { text: 'ship' }, enabled: false, eventType: '*' });
  assert.deepEqual(trigUpdated.pattern, { text: 'ship' });
  assert.equal(trigUpdated.enabled, false);
  assert.equal(trigUpdated.eventType, '*');
  assert.equal(trigUpdated.name, 'Deploy watcher');
  assert.equal(engine.updateTrigger('missing', { enabled: true }), null);
  assert.throws(() => engine.updateTrigger(trig.id, { action: 'nope' }), (err) => err.status === 400);

  const defaultTrig = engine.createTrigger({ threadId: thread.id, name: 'Notify all' });
  assert.equal(defaultTrig.eventType, 'message');
  assert.equal(defaultTrig.action, 'notify');
  assert.equal(defaultTrig.pattern, null);
  assert.equal(defaultTrig.prompt, '');

  const detail = engine.getThreadDetail(thread.id);
  assert.equal(detail.id, thread.id);
  assert.equal(detail.subscriptions.length, 1);
  assert.equal(detail.triggers.length, 2);
  assert.ok(Array.isArray(detail.events));
  assert.equal(engine.getThreadDetail('missing'), null);

  assert.equal(engine.deleteTrigger(trig.id), true);
  assert.equal(engine.deleteTrigger(trig.id), false);
  assert.deepEqual(engine.listTriggers({ threadId: thread.id }).map((x) => x.id), [defaultTrig.id]);
});

test('ingest stores events even while disabled and routes nothing', async (t) => {
  const { engine, store } = await makeEngine(t);
  const thread = engine.createThread({ name: 'Disabled thread' });
  engine.createTrigger({ threadId: thread.id, name: 'n', eventType: '*' });
  engine.createSubscription({ threadId: thread.id, mode: 'both' });

  const result = await engine.ingest(thread.id, { type: 'message', payload: { text: 'hi' }, source: 'api' });
  assert.equal(result.event.type, 'message');
  assert.deepEqual(result.event.payload, { text: 'hi' });
  assert.equal(result.event.source, 'api');
  assert.ok(result.event.id);
  assert.deepEqual(result.fast, []);
  assert.deepEqual(result.slow, []);
  assert.equal(engine.listEvents(thread.id).length, 1);
  assert.equal(engine.listDispatches().length, 0);
  assert.equal(store.listAudit({ type: 'trigger_fired' }).length, 0);

  await assert.rejects(() => engine.ingest('missing-thread', { payload: {} }), (err) => err.status === 404);
});

test('enabled engine fires notify triggers on matching eventType and pattern', async (t) => {
  const { engine, store } = await makeEngine(t, { config: { triggers: { enabled: true } } });
  const thread = engine.createThread({ name: 'Ops' });
  const notifyAll = engine.createTrigger({ threadId: thread.id, name: 'all', eventType: '*' });
  const notifyError = engine.createTrigger({
    threadId: thread.id,
    name: 'errors',
    eventType: 'alert',
    pattern: { level: 'error' },
  });
  const wrongType = engine.createTrigger({ threadId: thread.id, name: 'wrong type', eventType: 'other' });
  const disabled = engine.createTrigger({ threadId: thread.id, name: 'off', eventType: '*', enabled: false });
  engine.createSubscription({ threadId: thread.id, mode: 'fast', sessionId: 'sess-x', enabled: false });

  const result = await engine.ingest(thread.id, { type: 'alert', payload: { level: 'error', text: 'disk full' } });
  assert.equal(result.fast.length, 2);
  assert.equal(result.slow.length, 0);
  const triggerIds = result.fast.map((d) => d.triggerId).sort();
  assert.deepEqual(triggerIds, [notifyAll.id, notifyError.id].sort());
  for (const d of result.fast) {
    assert.equal(d.path, 'fast');
    assert.equal(d.status, 'done');
    assert.ok(d.finishedAt);
    assert.equal(d.threadId, thread.id);
    assert.equal(d.eventId, result.event.id);
  }
  assert.equal(result.fast.find((d) => d.triggerId === notifyAll.id).detail.action, 'notify');
  assert.ok(engine.getTrigger(notifyAll.id).lastFiredAt >= result.event.createdAt);
  assert.ok(engine.getTrigger(notifyError.id).lastFiredAt >= result.event.createdAt);
  assert.equal(engine.getTrigger(wrongType.id).lastFiredAt, null);
  assert.equal(engine.getTrigger(disabled.id).lastFiredAt, null);

  const audits = store.listAudit({ type: 'trigger_fired', limit: 20 });
  assert.equal(audits.length, 2);
  const ev = await engine.ingest(thread.id, { type: 'alert', payload: { level: 'info' } });
  assert.deepEqual(ev.fast.map((d) => d.triggerId), [notifyAll.id]);
  assert.equal(engine.listEvents(thread.id).length, 2);
  assert.equal(engine.listEvents(thread.id)[0].id, ev.event.id);

  const dispatches = engine.listDispatches({ threadId: thread.id });
  assert.equal(dispatches.length, 3);
  assert.equal(engine.listDispatches({ triggerId: notifyAll.id }).length, 2);
  assert.equal(engine.listDispatches({ triggerId: notifyError.id }).length, 1);
  assert.equal(engine.listDispatches({ threadId: thread.id, limit: 1 }).length, 1);
});

test('slow run_agent trigger is queued, invoked asynchronously and marked done', async (t) => {
  const gate = deferred();
  const calls = [];
  const { engine, store } = await makeEngine(t, {
    config: { triggers: { enabled: true } },
    onSlowPath: async (ctx) => {
      calls.push(ctx);
      await gate.promise;
      return { ok: true };
    },
  });
  const thread = engine.createThread({ name: 'Ops' });
  const trigger = engine.createTrigger({
    threadId: thread.id,
    name: 'Run agent',
    eventType: '*',
    action: 'run_agent',
    prompt: 'Handle {{type}} on {{thread}} from {{source}}: {{payload}}',
  });

  const ingestPromise = engine.ingest(thread.id, { type: 'message', payload: { n: 1 }, source: 'web' });
  assert.equal(calls.length, 0, 'slow handler is not invoked synchronously inside ingest');
  const result = await ingestPromise;
  // ingest does not block on the deferred slow path.
  assert.equal(result.slow.length, 1);
  assert.equal(result.slow[0].status, 'queued');
  assert.equal(result.slow[0].path, 'slow');
  assert.equal(result.slow[0].triggerId, trigger.id);
  assert.equal(engine.listDispatches({ triggerId: trigger.id })[0].status, 'queued');

  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].trigger.id, trigger.id);
  assert.equal(calls[0].subscription, null);
  assert.equal(calls[0].event.id, result.event.id);
  assert.equal(calls[0].thread.id, thread.id);
  // Still queued while the handler promise is pending.
  assert.equal(engine.listDispatches({ triggerId: trigger.id })[0].status, 'queued');

  gate.resolve();
  await tick();
  const done = engine.listDispatches({ triggerId: trigger.id })[0];
  assert.equal(done.status, 'done');
  assert.ok(done.finishedAt);
  assert.equal(done.detail.prompt, 'Handle message on Ops from web: {"n":1}');
  assert.equal(done.detail.action, 'run_agent');

  const audits = store.listAudit({ type: 'trigger_fired', limit: 10 });
  const statuses = audits.map((a) => a.data.status);
  assert.deepEqual(statuses, ['done']);
  assert.equal(audits[0].data.path, 'slow');
  assert.equal(audits[0].data.triggerId, trigger.id);
  assert.equal(audits[0].data.threadId, thread.id);
  assert.equal(audits[0].data.eventId, result.event.id);
  assert.equal(audits[0].data.subscriptionId, null);
});

test('slow path handler failure marks dispatch error without breaking ingest', async (t) => {
  const gate = deferred();
  const { engine, store } = await makeEngine(t, {
    config: { triggers: { enabled: true } },
    onSlowPath: () => gate.promise,
  });
  const thread = engine.createThread({ name: 'Ops' });
  const trigger = engine.createTrigger({ threadId: thread.id, name: 'Run', action: 'run_agent', eventType: '*' });

  const result = await engine.ingest(thread.id, { payload: { x: 1 } });
  assert.equal(result.slow.length, 1);
  gate.reject(new Error('agent exploded'));
  await tick();
  const dispatch = engine.listDispatches({ triggerId: trigger.id })[0];
  assert.equal(dispatch.status, 'error');
  assert.equal(dispatch.detail.error, 'agent exploded');
  assert.ok(dispatch.finishedAt);
  const audits = store.listAudit({ type: 'trigger_fired', limit: 10 });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].data.status, 'error');

  // A synchronous throw from the handler is also recorded as error.
  const engine2Store = new MemoryStore({ dbPath: ':memory:' });
  await engine2Store.init();
  t.after(() => { try { engine2Store.close(); } catch { /* ignore */ } });
  const engine2 = new TriggerEngine({
    memory: engine2Store,
    config: { triggers: { enabled: true } },
    onSlowPath: () => { throw new Error('sync boom'); },
  });
  const th2 = engine2.createThread({ name: 't2' });
  const tg2 = engine2.createTrigger({ threadId: th2.id, name: 'r', action: 'run_agent', eventType: '*' });
  await engine2.ingest(th2.id, { payload: {} });
  await tick();
  const d2 = engine2.listDispatches({ triggerId: tg2.id })[0];
  assert.equal(d2.status, 'error');
  assert.equal(d2.detail.error, 'sync boom');
});

test('subscriptions support fast/slow/both modes and filter; allowSlowPath gates slow dispatches', async (t) => {
  const calls = [];
  const { engine, store } = await makeEngine(t, {
    config: { triggers: { enabled: true } },
    onSlowPath: async (ctx) => { calls.push(ctx); return 'ok'; },
  });
  const thread = engine.createThread({ name: 'Subs' });
  const fast = engine.createSubscription({ threadId: thread.id, sessionId: 'sess-fast', mode: 'fast' });
  const slow = engine.createSubscription({ threadId: thread.id, sessionId: 'sess-slow', mode: 'slow', filter: { kind: 'x' } });
  const both = engine.createSubscription({ threadId: thread.id, sessionId: 'sess-both', mode: 'both' });
  const disabledSub = engine.createSubscription({ threadId: thread.id, mode: 'both', enabled: false });
  void disabledSub;

  const result = await engine.ingest(thread.id, { type: 'message', payload: { kind: 'x' } });
  // fast: fast + both = 2; slow: slow + both = 2
  assert.equal(result.fast.length, 2);
  assert.equal(result.slow.length, 2);
  const fastDetails = result.fast.map((d) => d.detail);
  assert.ok(fastDetails.some((d) => d.sessionId === 'sess-fast' && d.subscriptionId === fast.id));
  assert.ok(fastDetails.some((d) => d.sessionId === 'sess-both' && d.subscriptionId === both.id));
  for (const d of result.fast) {
    assert.equal(d.triggerId, null);
    assert.equal(d.status, 'done');
    assert.equal(d.path, 'fast');
  }
  const slowSubIds = result.slow.map((d) => d.detail.subscriptionId).sort();
  assert.deepEqual(slowSubIds, [slow.id, both.id].sort());
  for (const d of result.slow) {
    assert.equal(d.status, 'queued');
    assert.equal(d.path, 'slow');
  }
  await tick();
  await tick();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.trigger === null && c.subscription && c.event && c.thread.id === thread.id));
  for (const sub of [slow, both]) {
    const subDispatches = engine.listDispatches({ threadId: thread.id }).filter((d) => d.detail.subscriptionId === sub.id && d.path === 'slow');
    assert.equal(subDispatches.length, 1);
    assert.equal(subDispatches[0].status, 'done');
  }

  // filter mismatch: only subscriptions without a filter fire.
  const mismatch = await engine.ingest(thread.id, { type: 'message', payload: { kind: 'y' } });
  assert.equal(mismatch.fast.length, 2); // fast + both
  assert.equal(mismatch.slow.length, 1); // both only
  await tick();
  await tick();
  assert.equal(calls.length, 3);

  // audit entries include subscription details and null triggerId.
  const audits = store.listAudit({ type: 'trigger_fired', limit: 50 }).map((a) => a.data);
  const fastAudit = audits.find((a) => a.subscriptionId === fast.id && a.path === 'fast');
  assert.ok(fastAudit);
  assert.equal(fastAudit.triggerId, null);
  assert.equal(fastAudit.status, 'done');
});

test('allowSlowPath=false skips slow dispatches for run_agent and slow subscriptions', async (t) => {
  const calls = [];
  const { engine, store } = await makeEngine(t, {
    config: { triggers: { enabled: true, allowSlowPath: false } },
    onSlowPath: async (ctx) => { calls.push(ctx); },
  });
  const thread = engine.createThread({ name: 'No slow' });
  const trig = engine.createTrigger({ threadId: thread.id, name: 'agent', action: 'run_agent', eventType: '*' });
  const sub = engine.createSubscription({ threadId: thread.id, mode: 'both', sessionId: 's1' });
  const fastTrig = engine.createTrigger({ threadId: thread.id, name: 'notify', action: 'notify', eventType: '*' });

  const result = await engine.ingest(thread.id, { payload: { a: 1 } });
  // fast: notify trigger + subscription fast = 2; slow: run_agent trigger + subscription slow = 2 skipped.
  assert.equal(result.fast.length, 2);
  assert.equal(result.slow.length, 2);
  for (const d of result.slow) {
    assert.equal(d.status, 'skipped');
    assert.equal(d.path, 'slow');
    assert.equal(d.detail.reason, 'slow path disabled');
    assert.ok(d.finishedAt);
  }
  assert.deepEqual(result.slow.map((d) => d.triggerId).sort(), [null, trig.id].sort());
  assert.ok(result.slow.some((d) => d.detail.subscriptionId === sub.id));
  await tick();
  assert.equal(calls.length, 0, 'onSlowPath must not be called when slow path is disabled');
  const audits = store.listAudit({ type: 'trigger_fired', limit: 20 }).map((a) => a.data);
  assert.equal(audits.filter((a) => a.status === 'skipped').length, 2);
  assert.equal(audits.filter((a) => a.status === 'done').length, 2);
  assert.ok(fastTrig);
});

test('deleteThread cascades subscriptions, triggers, events and dispatches', async (t) => {
  const { engine } = await makeEngine(t, {
    config: { triggers: { enabled: true } },
    onSlowPath: async () => 'ok',
  });
  const keep = engine.createThread({ name: 'Keep' });
  const thread = engine.createThread({ name: 'Delete me' });
  engine.createSubscription({ threadId: thread.id, mode: 'fast' });
  engine.createTrigger({ threadId: thread.id, name: 'n', eventType: '*' });
  const res = await engine.ingest(thread.id, { payload: { a: 1 } });
  assert.equal(res.fast.length, 2);
  assert.ok(engine.listEvents(thread.id).length === 1);

  const keepTrig = engine.createTrigger({ threadId: keep.id, name: 'keep-n', eventType: '*' });
  await engine.ingest(keep.id, { payload: {} });

  assert.equal(engine.deleteThread(thread.id), true);
  assert.equal(engine.deleteThread(thread.id), false);
  assert.equal(engine.getThread(thread.id), null);
  assert.deepEqual(engine.listSubscriptions({ threadId: thread.id }), []);
  assert.deepEqual(engine.listTriggers({ threadId: thread.id }), []);
  assert.deepEqual(engine.listEvents(thread.id), []);
  assert.equal(engine.listDispatches({ threadId: thread.id }).length, 0);
  // Other threads and their dispatches survive.
  assert.equal(engine.listTriggers({ threadId: keep.id }).length, 1);
  assert.equal(engine.listDispatches({ threadId: keep.id }).length, 1);
  assert.equal(engine.listDispatches({ triggerId: keepTrig.id }).length, 1);
});

test('deleteTrigger removes its dispatches', async (t) => {
  const { engine } = await makeEngine(t, { config: { triggers: { enabled: true } } });
  const thread = engine.createThread({ name: 'T' });
  const trig = engine.createTrigger({ threadId: thread.id, name: 'n', eventType: '*' });
  await engine.ingest(thread.id, { payload: {} });
  assert.equal(engine.listDispatches({ triggerId: trig.id }).length, 1);
  assert.equal(engine.deleteTrigger(trig.id), true);
  assert.equal(engine.listDispatches({ triggerId: trig.id }).length, 0);
});

test('maxThreads is enforced and maxEventsPerThread trims oldest events', async (t) => {
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++));
  const { engine } = await makeEngine(t, {
    now,
    config: { triggers: { enabled: false, maxThreads: 2, maxEventsPerThread: 3 } },
  });
  const t1 = engine.createThread({ name: 'one' });
  const t2 = engine.createThread({ name: 'two' });
  assert.throws(() => engine.createThread({ name: 'three' }), (err) => err.status === 400 && err.code === 'THREAD_LIMIT');
  assert.equal(engine.listThreads().length, 2);
  // Deleting frees a slot.
  engine.deleteThread(t2.id);
  const t3 = engine.createThread({ name: 'three' });
  assert.ok(t3.id);

  const events = [];
  for (let i = 0; i < 5; i++) {
    const r = await engine.ingest(t1.id, { type: 'message', payload: { i }, source: 'test' });
    events.push(r.event);
  }
  const listed = engine.listEvents(t1.id, { limit: 50 });
  assert.equal(listed.length, 3);
  assert.deepEqual(listed.map((e) => e.payload.i), [4, 3, 2]);
  assert.equal(listed[0].id, events[4].id);
  assert.ok(listed[0].createdAt.endsWith('Z'));
  assert.equal(engine.listEvents(t1.id, { limit: 2 }).length, 2);
  assert.equal(engine.listEvents(t1.id, { limit: 2 })[0].payload.i, 4);
  assert.deepEqual(engine.listEvents(t1.id, { limit: 0 }), []);
});

test('custom audit callback, now() timestamps and dispatch detail serialization', async (t) => {
  const audited = [];
  const fixed = new Date('2026-05-01T12:00:00.000Z');
  const { engine, store } = await makeEngine(t, {
    config: { enabled: true },
    now: () => fixed,
    audit: (entry) => audited.push(entry),
    onSlowPath: async () => ({ evaluated: true }),
  });
  const thread = engine.createThread({ name: 'Fixed clock' });
  assert.equal(thread.createdAt, '2026-05-01T12:00:00.000Z');
  const trig = engine.createTrigger({ threadId: thread.id, name: 'Run', action: 'run_agent', eventType: '*', prompt: 'p' });

  const result = await engine.ingest(thread.id, { payload: { hello: 'world' } });
  assert.equal(result.event.createdAt, '2026-05-01T12:00:00.000Z');
  await tick();
  await tick();
  const d = engine.listDispatches({ triggerId: trig.id })[0];
  assert.equal(d.status, 'done');
  assert.equal(d.finishedAt, '2026-05-01T12:00:00.000Z');
  assert.deepEqual(d.detail.result, { evaluated: true });
  assert.equal(d.detail.prompt, 'p');

  // Callback receives the audit instead of memory.audit being used.
  assert.equal(audited.length, 1);
  assert.equal(audited[0].type, 'trigger_fired');
  assert.equal(audited[0].data.triggerId, trig.id);
  assert.equal(audited[0].data.path, 'slow');
  assert.equal(audited[0].data.status, 'done');
  assert.equal(store.listAudit({ type: 'trigger_fired' }).length, 0);
});

test('event payload that is not JSON serializable is rejected before insert', async (t) => {
  const { engine } = await makeEngine(t, { config: { triggers: { enabled: true } } });
  const thread = engine.createThread({ name: 'Circular' });
  const circular = {};
  circular.self = circular;
  await assert.rejects(() => engine.ingest(thread.id, { payload: circular }), (err) => err.status === 400);
  assert.equal(engine.listEvents(thread.id).length, 0);
});

test('null slow path handler still completes queued dispatches', async (t) => {
  const { engine } = await makeEngine(t, { config: { triggers: { enabled: true } } });
  const thread = engine.createThread({ name: 'No handler' });
  const trig = engine.createTrigger({ threadId: thread.id, name: 'r', action: 'run_agent', eventType: '*' });
  const res = await engine.ingest(thread.id, { payload: {} });
  assert.equal(res.slow.length, 1);
  await tick();
  await tick();
  const d = engine.listDispatches({ triggerId: trig.id })[0];
  assert.equal(d.status, 'done');
});
