import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server/index.js';

// ---------------------------------------------------------------------------
// Local helpers (offline: temp dirs + local mock LLM only)
// ---------------------------------------------------------------------------

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `spa-p1-server-${prefix}-`));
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

function sendChunk(res, obj) {
  if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function startSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

function textReply(res, text, { chunks, delayMs = 0, usage = { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 } } = {}) {
  startSse(res);
  const parts = chunks || [text];
  let i = 0;
  let timer = null;
  const writeNext = () => {
    if (res.destroyed || res.writableEnded) return;
    if (i < parts.length) {
      sendChunk(res, { choices: [{ index: 0, delta: { content: parts[i++] } }] });
      if (delayMs > 0) timer = setTimeout(writeNext, delayMs);
      else writeNext();
      return;
    }
    sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sendChunk(res, { choices: [], usage });
    res.end('data: [DONE]\n\n');
  };
  res.on('close', () => { if (timer) clearTimeout(timer); });
  writeNext();
}

function toolReply(res, { id = 'call_mock', name, args }) {
  startSse(res);
  sendChunk(res, {
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }],
  });
  sendChunk(res, {
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }],
  });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  sendChunk(res, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } });
  res.end('data: [DONE]\n\n');
}

function createMockLlm() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad json' } }));
        return;
      }
      requests.push(body);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');
      if (system.includes('长期记忆整理器')) {
        return textReply(res, '{"memories":[],"profile":[]}');
      }
      if (system.includes('对话压缩器')) {
        return textReply(res, '摘要：测试对话。');
      }
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
      const lastUser = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : '';
      const afterUser = messages.slice(lastUserIdx + 1);
      const hasToolResult = afterUser.some((m) => m.role === 'tool');

      if (lastUser.includes('write-file')) {
        if (!hasToolResult) return toolReply(res, { name: 'fs_write', args: { path: 'p1-note.txt', content: 'hello from p1' } });
        return textReply(res, '文件已写入。');
      }
      if (lastUser.includes('RUNTOOL')) {
        if (!hasToolResult) return toolReply(res, { name: 'time_now', args: {} });
        return textReply(res, '时间已读取。');
      }
      if (lastUser.includes('SLOW')) {
        // Long enough that a concurrent cancel lands while this stream is live.
        return textReply(res, '', { chunks: Array.from({ length: 16 }, () => '片段'), delayMs: 90 });
      }
      return textReply(res, `你是说：${lastUser}`, { chunks: ['你是说：', lastUser] });
    });
  });
  return {
    requests,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function setup(t) {
  const base = makeTmp('base');
  const home = path.join(base, 'home');
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const llm = createMockLlm();
  const llmUrl = await llm.listen();
  const config = {
    provider: 'mock',
    providers: {
      mock: {
        type: 'openai-compatible',
        baseUrl: `${llmUrl}/v1`,
        model: 'mock-1',
        apiKey: '',
      },
    },
    embedding: { provider: 'hashed' },
    memory: { autoExtract: false },
    tools: { approval: 'ask' },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  const app = await startServer({ home, port: 0, silent: true, approvalTimeoutMs: 8000 });
  t.after(async () => {
    try { await app.close(); } catch { /* ignore */ }
    try { await llm.close(); } catch { /* ignore */ }
    await rmWithRetry(base);
  });
  return { app, llm, home, workspace, base };
}

const post = (app, pathname, body, init = {}) => fetch(app.url + pathname, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  body: JSON.stringify(body),
  signal: init.signal || AbortSignal.timeout(20000),
});

const getJson = async (app, pathname) => {
  const res = await fetch(app.url + pathname, { signal: AbortSignal.timeout(10000) });
  return { status: res.status, body: await res.json() };
};

/** Collect SSE events from a live fetch Response while remaining controllable. */
function sseChannel(res) {
  const events = [];
  let ended = false;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') continue;
            try { events.push(JSON.parse(raw)); } catch { /* ignore partial */ }
          }
        }
      }
    } catch { /* stream aborted */ }
    ended = true;
  })();
  return {
    events,
    get ended() { return ended; },
    async waitUntil(pred, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const hit = events.find(pred);
        if (hit) return hit;
        if (ended) throw new Error(`SSE ended before condition; seen: ${events.map((e) => e.type).join(',')}`);
        if (Date.now() > deadline) throw new Error(`timeout waiting SSE; seen: ${events.map((e) => e.type).join(',')}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    async waitEnd(timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      while (!ended) {
        if (Date.now() > deadline) throw new Error(`timeout waiting SSE end; seen: ${events.map((e) => e.type).join(',')}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      return events;
    },
  };
}

function rawHttpGet(baseUrl, rawPath) {
  const u = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function pollTask(app, taskId, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { status, body } = await getJson(app, `/api/tasks/${encodeURIComponent(taskId)}`);
    assert.equal(status, 200);
    const run = body.run || (body.runs && body.runs[0]);
    if (run && run.status !== 'running' && run.status !== 'queued') return body;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`task ${taskId} did not finish in ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('p1 server: static /m and /m/ serve the mobile files and reject traversal', async (t) => {
  const { app } = await setup(t);
  const index = await rawHttpGet(app.url, '/m');
  assert.equal(index.status, 200);
  assert.match(String(index.headers['content-type']), /text\/html/);
  assert.match(index.body, /<html/i);

  const slash = await rawHttpGet(app.url, '/m/');
  assert.equal(slash.status, 200);
  assert.match(slash.body, /<html/i);

  const css = await rawHttpGet(app.url, '/m/styles.css');
  assert.equal(css.status, 200);
  assert.match(String(css.headers['content-type']), /text\/css/);

  const js = await rawHttpGet(app.url, '/m/protocol.js');
  assert.equal(js.status, 200);
  assert.match(String(js.headers['content-type']), /javascript/);

  const missing = await rawHttpGet(app.url, '/m/no-such-file.js');
  assert.equal(missing.status, 404);

  for (const rawPath of ['/m/%2e%2e/package.json', '/m/%2e%2e/%2e%2e/package.json', '/m/..%2fpackage.json']) {
    const res = await rawHttpGet(app.url, rawPath);
    assert.ok(res.status === 403 || res.status === 404, `${rawPath} should be rejected, got ${res.status}`);
    assert.equal(res.body.includes('super-personal-agent'), false, `${rawPath} leaked repository content`);
  }

  // Security checks stay in place on the mobile path too.
  const wrongOrigin = await fetch(app.url + '/m/', { headers: { origin: 'http://evil.example' } });
  assert.equal(wrongOrigin.status, 403);
});

test('p1 server: two runs drive /api/audit filtering and /api/stats counters', async (t) => {
  const { app } = await setup(t);

  // Run 1: plain chat answer.
  const r1 = await post(app, '/api/chat', { message: 'hello stats' });
  assert.equal(r1.status, 200);
  const ch1 = sseChannel(r1);
  const ev1 = await ch1.waitEnd();
  const runStart1 = ev1.find((e) => e.type === 'run_start');
  assert.ok(runStart1 && runStart1.runId, 'expected run_start with runId');
  assert.ok(ev1.some((e) => e.type === 'done'), 'run 1 should finish with done');
  const sessionId = runStart1.sessionId;
  assert.ok(sessionId);

  // Run 2: one read tool call (time_now) then a final answer.
  const r2 = await post(app, '/api/chat', { message: 'RUNTOOL please' });
  assert.equal(r2.status, 200);
  const ch2 = sseChannel(r2);
  const ev2 = await ch2.waitEnd();
  const runStart2 = ev2.find((e) => e.type === 'run_start');
  assert.ok(runStart2 && runStart2.runId && runStart2.runId !== runStart1.runId);
  assert.ok(ev2.some((e) => e.type === 'done'));

  // --- Audit: type filter (repeated param), session filter ---
  const auditRunEnds = await getJson(app, '/api/audit?type=run_start&type=run_end&limit=50');
  assert.equal(auditRunEnds.status, 200);
  assert.ok(Array.isArray(auditRunEnds.body.entries));
  assert.ok(auditRunEnds.body.total >= 4);
  for (const entry of auditRunEnds.body.entries) {
    assert.ok(entry.type === 'run_start' || entry.type === 'run_end', `unexpected type ${entry.type}`);
  }
  const types = new Set(auditRunEnds.body.entries.map((e) => e.type));
  assert.ok(types.has('run_start') && types.has('run_end'));

  const toolCallAudit = await getJson(app, '/api/audit?type=tool_call&limit=50');
  assert.equal(toolCallAudit.status, 200);
  assert.ok(toolCallAudit.body.entries.length >= 1);
  assert.ok(toolCallAudit.body.entries.every((e) => e.type === 'tool_call'));
  assert.ok(toolCallAudit.body.entries.some((e) => e.data && e.data.name === 'time_now' && e.data.ok !== false));

  const bySession = await getJson(app, `/api/audit?sessionId=${encodeURIComponent(sessionId)}&limit=100`);
  assert.equal(bySession.status, 200);
  assert.ok(bySession.body.entries.length >= 2);
  assert.ok(bySession.body.entries.every((e) => e.sessionId === sessionId));

  const badLimit = await getJson(app, '/api/audit?limit=0&offset=-3');
  assert.equal(badLimit.status, 200);

  // --- Stats: two completed runs, exact token arithmetic, one tool call ---
  const statsRes = await getJson(app, '/api/stats');
  assert.equal(statsRes.status, 200);
  const stats = statsRes.body;
  assert.equal(stats.runs.total, 2);
  assert.equal(stats.runs.completed, 2);
  assert.equal(stats.runs.failed, 0);
  assert.equal(stats.runs.cancelled, 0);
  assert.equal(stats.runs.successRate, 1);
  // Run 1: 21/7/28. Run 2: tool turn 50/12/62 + final turn 21/7/28.
  assert.equal(stats.tokens.input, 21 + 50 + 21);
  assert.equal(stats.tokens.output, 7 + 12 + 7);
  assert.equal(stats.tokens.total, 28 + 62 + 28);
  assert.equal(stats.tools.calls, 1);
  assert.equal(stats.tools.failures, 0);
  assert.equal(stats.tools.byName.time_now, 1);
  assert.equal(stats.approvals.total, 0);
  assert.ok(stats.audit.total >= 9);
  assert.equal(stats.audit.byType.tool_call, 1);
  assert.equal(stats.audit.byType.run_start, 2);
  assert.equal(stats.audit.byType.run_end, 2);
  // approval_decision is written by tools (not duplicated by the server): one
  // auto-allow decision for the single read tool call above.
  assert.equal(stats.audit.byType.approval_decision, 1);
  const approvalAudit = await getJson(app, '/api/audit?type=approval_decision&limit=50');
  assert.equal(approvalAudit.status, 200);
  assert.equal(approvalAudit.body.entries.length, 1);
  assert.equal(stats.memory.total, 0);
  assert.ok(stats.sessions.total >= 1);
  assert.ok(stats.tasks.total >= 2);
  assert.equal(typeof stats.uptimeSec, 'number');
  assert.ok(stats.version);
});

test('p1 server: concurrent runs, approval bound to its own run, cancel by runId only', async (t) => {
  const { app } = await setup(t);

  // Start two runs at the same time: A waits on a write approval, B streams slowly.
  const [resA, resB] = await Promise.all([
    post(app, '/api/chat', { message: 'write-file concurrent' }),
    post(app, '/api/chat', { message: 'SLOW concurrent' }),
  ]);
  assert.equal(resA.status, 200, 'first /api/chat must not be rejected');
  assert.equal(resB.status, 200, 'second concurrent /api/chat must also be accepted');
  assert.match(resA.headers.get('content-type'), /text\/event-stream/);
  assert.match(resB.headers.get('content-type'), /text\/event-stream/);

  const chA = sseChannel(resA);
  const chB = sseChannel(resB);

  const startA = await chA.waitUntil((e) => e.type === 'run_start');
  const startB = await chB.waitUntil((e) => e.type === 'run_start');
  assert.ok(startA.runId && startB.runId);
  assert.notEqual(startA.runId, startB.runId);

  const approval = await chA.waitUntil((e) => e.type === 'approval_request');
  assert.equal(approval.runId, startA.runId, 'approval_request must carry its own runId');
  assert.notEqual(approval.runId, startB.runId);

  // While both runs are active, state reports two live runs.
  const stateMid = await getJson(app, '/api/state');
  assert.equal(stateMid.status, 200);
  assert.ok(stateMid.body.activeRuns >= 2, `expected >=2 active runs, got ${stateMid.body.activeRuns}`);

  // Cancel B by its own runId while A is still waiting for approval.
  const cancelB = await post(app, '/api/cancel', { runId: startB.runId });
  assert.equal(cancelB.status, 200);
  assert.deepEqual(await cancelB.json(), { ok: true });

  // An approval decision that names the wrong run is rejected.
  const wrongRun = await post(app, `/api/approvals/${approval.approvalId}`, { decision: 'approve', runId: startB.runId });
  assert.equal(wrongRun.status, 404);

  // With the right runId, A completes normally.
  const okApproval = await post(app, `/api/approvals/${approval.approvalId}`, { decision: 'approve', runId: startA.runId });
  assert.equal(okApproval.status, 200);
  assert.equal((await okApproval.json()).ok, true);

  const [eventsA, eventsB] = await Promise.all([chA.waitEnd(), chB.waitEnd()]);
  assert.ok(eventsA.some((e) => e.type === 'approval_request'));
  assert.ok(eventsA.some((e) => e.type === 'tool_result' && e.name === 'fs_write'));
  assert.ok(eventsA.some((e) => e.type === 'done'), 'A should finish after approval');
  assert.equal(eventsA.some((e) => e.type === 'cancelled'), false, 'A must not be cancelled by cancelling B');

  assert.ok(eventsB.some((e) => e.type === 'cancelled'), `B should be cancelled; saw ${eventsB.map((e) => e.type).join(',')}`);
  assert.equal(eventsB.some((e) => e.type === 'done'), false, 'B must not finish as done');
  // A cancelled run never asked for an approval and no approval from A leaked to B.
  assert.equal(eventsB.some((e) => e.type === 'approval_request'), false);

  const stats = (await getJson(app, '/api/stats')).body;
  assert.equal(stats.approvals.total, 1);
  assert.equal(stats.approvals.allowed, 1);
  assert.equal(stats.approvals.denied, 0);
  assert.equal(stats.runs.completed, 1);
  assert.equal(stats.runs.cancelled, 1);
  assert.equal(stats.runs.failed, 0);

  const audit = (await getJson(app, '/api/audit?type=approval_decision&limit=50')).body;
  assert.ok(audit.entries.length >= 1, 'approval_decision is recorded by tools');
  assert.ok(audit.entries.every((e) => e.type === 'approval_decision'));

  const runEndAudit = (await getJson(app, '/api/audit?type=run_end&limit=50')).body;
  assert.ok(runEndAudit.entries.some((e) => e.data && e.data.runId === startA.runId && e.data.status === 'completed'));
  assert.ok(runEndAudit.entries.some((e) => e.data && e.data.runId === startB.runId && e.data.status === 'cancelled'));
});

test('p1 server: /api/tasks creates background runs, lists/gets tasks and resumes them', async (t) => {
  const { app } = await setup(t);

  // Jobs endpoint and state shape exist even with no jobs.
  const jobs = await getJson(app, '/api/jobs');
  assert.equal(jobs.status, 200);
  assert.ok(Array.isArray(jobs.body.jobs));
  const state = await getJson(app, '/api/state');
  assert.equal(state.status, 200);
  assert.ok(state.body.jobs && typeof state.body.jobs === 'object' && !Array.isArray(state.body.jobs));
  assert.equal(typeof state.body.jobs.total, 'number');
  assert.ok(state.body.audit && typeof state.body.audit === 'object');
  assert.equal(typeof state.body.audit.total, 'number');
  assert.ok(state.body.audit.byType && typeof state.body.audit.byType === 'object');
  assert.ok(Array.isArray(state.body.skills));
  // Old fields are still present.
  assert.equal(typeof state.body.provider, 'object');
  assert.ok(Array.isArray(state.body.providers));
  assert.ok(Array.isArray(state.body.tools));
  assert.ok(state.body.memory && typeof state.body.memory.total === 'number');
  assert.ok(Array.isArray(state.body.profile));
  assert.equal(typeof state.body.ui, 'object');
  assert.equal(typeof state.body.mcp, 'object');
  assert.ok('activeRuns' in state.body);
  assert.ok(state.body.tools.some((x) => x.name === 'delegated_run' && x.risk === 'exec'), 'delegated_run tool should be registered when delegator.js exists');

  const created = await post(app, '/api/tasks', { input: 'do task alpha' });
  assert.equal(created.status, 202);
  const cr = await created.json();
  assert.equal(cr.status, 'running');
  assert.ok(typeof cr.taskId === 'string' && cr.taskId.length > 0);
  assert.ok(typeof cr.sessionId === 'string' && cr.sessionId.length > 0);
  assert.ok(typeof cr.runId === 'string' && cr.runId.length > 0);

  const done1 = await pollTask(app, cr.taskId);
  assert.equal(done1.task.id, cr.taskId);
  assert.equal(done1.run.status, 'completed');
  assert.equal(done1.run.runId, cr.runId);
  assert.ok(done1.run.answer && done1.run.answer.length > 0);

  const list = await getJson(app, `/api/tasks?sessionId=${encodeURIComponent(cr.sessionId)}`);
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.tasks));
  assert.ok(list.body.tasks.some((x) => x.id === cr.taskId));

  const missing = await getJson(app, '/api/tasks/does-not-exist');
  assert.equal(missing.status, 404);

  // Resume the finished task: creates a new task linked to the old one, same session.
  const resumed = await post(app, `/api/tasks/${encodeURIComponent(cr.taskId)}/resume`, {});
  assert.equal(resumed.status, 202);
  const rr = await resumed.json();
  assert.equal(rr.status, 'running');
  assert.equal(rr.resumedFrom, cr.taskId);
  assert.equal(rr.sessionId, cr.sessionId);
  assert.ok(rr.runId && rr.runId !== cr.runId);
  assert.ok(rr.taskId && rr.taskId !== cr.taskId, 'resume creates a new task linked through resumedFrom');

  const done2 = await pollTask(app, rr.taskId);
  assert.equal(done2.task.id, rr.taskId);
  assert.equal(done2.task.resumedFrom, cr.taskId);
  assert.equal(done2.run.status, 'completed');
  assert.equal(done2.run.resumedFrom, cr.taskId);

  const oldTask = await getJson(app, `/api/tasks/${encodeURIComponent(cr.taskId)}`);
  assert.equal(oldTask.status, 200);
  assert.equal(oldTask.body.task.id, cr.taskId);
  assert.equal(oldTask.body.runs.length >= 1, true);

  // Audit knows both task starts and finishes, including the resumed link.
  const audit = (await getJson(app, '/api/audit?type=task_started&type=task_finished&limit=100')).body;
  const started = audit.entries.filter((e) => e.type === 'task_started');
  const finished = audit.entries.filter((e) => e.type === 'task_finished');
  assert.ok(started.some((e) => e.data && e.data.taskId === cr.taskId));
  assert.ok(started.some((e) => e.data && e.data.taskId === rr.taskId && e.data.resumedFrom === cr.taskId));
  assert.ok(finished.some((e) => e.data && e.data.taskId === cr.taskId));
  assert.ok(finished.some((e) => e.data && e.data.taskId === rr.taskId));

  // Resume of an unknown task / task without a live session fails cleanly.
  const resumeMissing = await post(app, '/api/tasks/does-not-exist/resume', {});
  assert.equal(resumeMissing.status, 404);

  // Validation: empty input.
  const empty = await post(app, '/api/tasks', { input: '   ' });
  assert.equal(empty.status, 400);
});

test('p1 server: memories paginate with cursor, accept asOf, and profile blocks filter', async (t) => {
  const { app } = await setup(t);

  // Seed a few memories through the public route.
  for (const content of ['alpha memory one', 'alpha memory two', 'beta memory three']) {
    const res = await post(app, '/api/memories', { content, kind: 'fact' });
    assert.equal(res.status, 200);
  }

  // Cursor pagination over the plain listing (limit=1 → 3 pages).
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const qs = `/api/memories?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { status, body } = await getJson(app, qs);
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.memories));
    assert.ok(Array.isArray(body.linkedIds));
    if (body.memories.length === 0) break;
    seen.push(...body.memories.map((m) => m.id));
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen).size, 3, 'cursor pages must not repeat items');

  // asOf: seed one memory with an explicit validity window via app.memory.
  const seasonal = await app.memory.addMemory({
    content: 'seasonal memory window',
    kind: 'fact',
    dedupe: false,
    validFrom: '2020-01-01T00:00:00.000Z',
    validTo: '2020-06-01T00:00:00.000Z',
  });
  assert.ok(seasonal.id);

  const current = await getJson(app, '/api/memories?limit=10');
  assert.equal(current.status, 200);
  assert.equal(current.body.memories.length, 3, 'expired memory is not listed now');
  assert.ok('nextCursor' in current.body && 'linkedIds' in current.body);

  const inside = await getJson(app, '/api/memories?asOf=2020-03-01T00:00:00.000Z&limit=10');
  assert.equal(inside.status, 200);
  assert.equal(inside.body.memories.length, 4);
  assert.ok(inside.body.memories.some((m) => m.id === seasonal.id));

  const before = await getJson(app, '/api/memories?asOf=2019-01-01T00:00:00.000Z&limit=10');
  assert.equal(before.status, 200);
  assert.equal(before.body.memories.length, 3, 'asOf before validFrom hides the windowed memory');
  assert.equal(before.body.memories.some((m) => m.id === seasonal.id), false);

  const after = await getJson(app, '/api/memories?asOf=2021-01-01T00:00:00.000Z&limit=10');
  assert.equal(after.status, 200);
  assert.equal(after.body.memories.length, 3, 'asOf after validTo hides the windowed memory');
  assert.equal(after.body.memories.some((m) => m.id === seasonal.id), false);

  // Search path returns the new page shape too.
  const search = await getJson(app, '/api/memories?q=alpha&limit=5');
  assert.equal(search.status, 200);
  assert.ok(Array.isArray(search.body.memories));
  assert.ok(search.body.memories.length >= 1);
  assert.ok('nextCursor' in search.body && Array.isArray(search.body.linkedIds));

  // Profile blocks: write into persona and human, then filter.
  const putPersona = await fetch(app.url + '/api/profile', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'style', value: 'brief and direct', block: 'persona', importance: 0.9 }),
  });
  assert.equal(putPersona.status, 200);
  const personaEntry = (await putPersona.json()).entry;
  assert.equal(personaEntry.block, 'persona');

  const putHuman = await fetch(app.url + '/api/profile', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'name', value: 'Bob', block: 'human' }),
  });
  assert.equal(putHuman.status, 200);

  const onlyPersona = await getJson(app, '/api/profile?block=persona');
  assert.equal(onlyPersona.status, 200);
  assert.equal(onlyPersona.body.profile.length, 1);
  assert.equal(onlyPersona.body.profile[0].key, 'style');
  assert.ok(onlyPersona.body.profile.every((p) => p.block === 'persona'));

  const onlyHuman = await getJson(app, '/api/profile?block=human');
  assert.equal(onlyHuman.status, 200);
  assert.equal(onlyHuman.body.profile.length, 1);
  assert.equal(onlyHuman.body.profile[0].key, 'name');

  const activeTask = await getJson(app, '/api/profile?block=active_task');
  assert.equal(activeTask.status, 200);
  assert.equal(activeTask.body.profile.length, 0);

  const all = await getJson(app, '/api/profile');
  assert.equal(all.status, 200);
  assert.ok(all.body.profile.length >= 2);

  const badBlock = await getJson(app, '/api/profile?block=not-a-block');
  assert.equal(badBlock.status, 400);
  const badPut = await fetch(app.url + '/api/profile', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'x', value: 'y', block: 'not-a-block' }),
  });
  assert.equal(badPut.status, 400);
});
