import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server/index.js';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `spa-server-${prefix}-`));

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
  const writeNext = () => {
    if (res.destroyed || res.writableEnded) return;
    if (i < parts.length) {
      sendChunk(res, { choices: [{ index: 0, delta: { content: parts[i++] } }] });
      if (delayMs > 0) setTimeout(writeNext, delayMs);
      else writeNext();
      return;
    }
    sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sendChunk(res, { choices: [], usage });
    res.end('data: [DONE]\n\n');
  };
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

/** A scripted OpenAI-compatible model good enough to exercise SPA's real stack. */
function createMockLlm() {
  const requests = [];
  let slowWrites = 0;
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

      // Background memory extraction (agent runs this after the answer).
      if (system.includes('长期记忆整理器')) {
        const all = JSON.stringify(messages);
        if (all.includes('拉面')) {
          return textReply(res, JSON.stringify({
            memories: [{ content: '用户喜欢吃拉面', kind: 'preference', importance: 0.8 }],
            profile: [{ key: '饮食偏好', value: '喜欢吃拉面', importance: 0.7 }],
          }));
        }
        return textReply(res, '{"memories":[],"profile":[]}');
      }
      if (system.includes('对话压缩器')) {
        return textReply(res, '摘要：用户做了若干测试对话。');
      }

      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
      const lastUser = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : '';
      const afterUser = messages.slice(lastUserIdx + 1);
      const hasToolResult = afterUser.some((m) => m.role === 'tool');

      if (lastUser.includes('write-file')) {
        if (!hasToolResult) return toolReply(res, { name: 'fs_write', args: { path: 'note.txt', content: 'hello from agent' } });
        return textReply(res, '文件已写入。');
      }
      if (lastUser.includes('time')) {
        if (!hasToolResult) return toolReply(res, { name: 'time_now', args: {} });
        return textReply(res, '现在是测试时间。');
      }
      if (lastUser.includes('cancel-me')) {
        slowWrites += 1;
        startSse(res);
        sendChunk(res, { choices: [{ index: 0, delta: { content: '开始处理…' } }] });
        let n = 0;
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded || n >= 120) {
            clearInterval(timer);
            if (!res.writableEnded) {
              sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
              res.end('data: [DONE]\n\n');
            }
            return;
          }
          sendChunk(res, { choices: [{ index: 0, delta: { content: `片段${n++} ` } }] });
        }, 30);
        res.on('close', () => clearInterval(timer));
        return;
      }
      if (lastUser.includes('拉面')) {
        return textReply(res, '好的，我记住了：你喜欢吃拉面。');
      }
      return textReply(res, `你是说：${lastUser}`, { chunks: ['你是说：', lastUser] });
    });
  });
  return {
    requests,
    get slowWrites() { return slowWrites; },
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function readSse(response, { onEvent, signal } = {}) {
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emit = async (ev) => {
    events.push(ev);
    if (onEvent) await onEvent(ev);
  };
  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) {
            const data = line.slice(5).trim();
            if (data) await emit(JSON.parse(data));
          }
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return events;
}

async function setup(t, configPatch = {}, serverOpts = {}) {
  const home = tmp('home');
  const workspace = tmp('work');
  const base = tmp('base');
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
    memory: { autoExtract: true },
    tools: { approval: 'ask' },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
    ...configPatch,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  const app = await startServer({ home, port: 0, silent: true, approvalTimeoutMs: 8000, ...serverOpts });
  t.after(async () => {
    try { await app.close(); } catch { /* ignore */ }
    await llm.close();
    for (const dir of [home, workspace, base]) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { app, llm, home, workspace, base };
}

const post = (app, pathname, body, init = {}) => fetch(app.url + pathname, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  body: JSON.stringify(body),
  signal: init.signal || AbortSignal.timeout(15000),
});
const put = (app, pathname, body) => fetch(app.url + pathname, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(15000),
});
const del = (app, pathname, init = {}) => fetch(app.url + pathname, {
  method: 'DELETE',
  headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  signal: AbortSignal.timeout(15000),
});
const get = (app, pathname) => fetch(app.url + pathname, { signal: AbortSignal.timeout(15000) });

test('server: health, state, tools, sessions CRUD and static UI', async (t) => {
  const { app, workspace, base } = await setup(t);
  const health = await (await get(app, '/healthz')).json();
  assert.equal(health.ok, true);
  assert.equal(health.app, 'spa');

  const state = await (await get(app, '/api/state')).json();
  assert.equal(state.provider.name, 'mock');
  assert.equal(state.provider.model, 'mock-1');
  assert.equal(path.resolve(state.workspace), path.resolve(workspace));
  assert.ok(state.tools.some((x) => x.name === 'fs_write' && x.risk === 'write'));
  assert.ok(state.tools.some((x) => x.name === 'time_now' && x.risk === 'read'));
  assert.ok(state.providers.some((p) => p.name === 'mock'));
  assert.ok(state.memory && typeof state.memory.total === 'number');
  assert.equal(state.ui.desktop, false);

  const ui = await get(app, '/');
  assert.equal(ui.status, 200);
  assert.match(ui.headers.get('content-type'), /text\/html/);
  const html = await ui.text();
  assert.match(html, /SPA/i);
  assert.equal((await get(app, '/styles.css')).status, 200);
  assert.equal((await get(app, '/app.js')).status, 200);
  const traversal = await get(app, '/..%2f..%2fpackage.json');
  assert.ok([400, 403, 404].includes(traversal.status), `unexpected traversal status ${traversal.status}`);
  assert.doesNotMatch(await traversal.text(), /"devDependencies"|"electron"/);

  const created = await (await post(app, '/api/sessions', { title: '  我的会话  ' })).json();
  assert.ok(created.session.id);
  assert.equal(created.session.title, '我的会话');
  const list = await (await get(app, '/api/sessions')).json();
  assert.equal(list.sessions.length, 1);
  const renamed = await (await fetch(`${app.url}/api/sessions/${created.session.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '改名后' }),
    signal: AbortSignal.timeout(15000),
  })).json();
  assert.equal(renamed.session.title, '改名后');
  const full = await (await get(app, `/api/sessions/${created.session.id}`)).json();
  assert.equal(full.session.title, '改名后');
  assert.deepEqual(full.messages, []);
  assert.equal(full.summary, null);
  const deleted = await (await del(app, `/api/sessions/${created.session.id}`)).json();
  assert.equal(deleted.ok, true);
  assert.equal((await get(app, `/api/sessions/${created.session.id}`)).status, 404);

  // Bad requests are rejected with JSON error envelopes.
  assert.equal((await post(app, '/api/chat', { message: '  ' })).status, 400);
  assert.equal((await post(app, '/api/sessions', { title: 'x' }, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.ok(base);
});

test('server: chat streams a complete tool-calling run (ask → approve) and persists the session', async (t) => {
  const { app, llm, workspace } = await setup(t);
  const events = [];
  let chatSessionId = null;
  let approval = null;
  const res = await post(app, '/api/chat', { message: '请 write-file 到 note.txt' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  await readSse(res, {
    onEvent: async (ev) => {
      events.push(ev);
      if (ev.type === 'session') chatSessionId = ev.session.id;
      if (ev.type === 'approval_request') {
        approval = ev;
        assert.equal(ev.tool, 'fs_write');
        assert.match(ev.approvalId, /^[0-9a-f-]{36}$/);
        const r = await post(app, `/api/approvals/${ev.approvalId}`, { decision: 'approve', runId: ev.runId });
        assert.equal(r.status, 200);
        assert.equal((await r.json()).ok, true);
      }
    },
  });
  assert.ok(approval, 'expected an approval request for write tool');
  assert.deepEqual(events.map((e) => e.type).filter((x) => ['approval_request', 'tool_result', 'done'].includes(x)),
    ['approval_request', 'tool_result', 'done']);
  const toolResult = events.find((e) => e.type === 'tool_result');
  assert.equal(toolResult.name, 'fs_write');
  assert.equal(toolResult.ok, true);
  const done = events.find((e) => e.type === 'done');
  assert.equal(done.answer, '文件已写入。');
  assert.ok(done.usage && done.usage.totalTokens >= 0);
  assert.equal(fs.readFileSync(path.join(workspace, 'note.txt'), 'utf8'), 'hello from agent');
  assert.ok(chatSessionId);
  assert.ok(events[0].runId);

  // History persists across requests and the second message reuses the session.
  const second = await readSse(await post(app, '/api/chat', { sessionId: chatSessionId, message: '第二轮' }));
  const secondDone = second.find((e) => e.type === 'done');
  assert.equal(secondDone.answer, '你是说：第二轮');
  assert.equal(second.some((e) => e.type === 'session'), false);
  const history = await (await get(app, `/api/sessions/${chatSessionId}`)).json();
  const roles = history.messages.map((m) => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
  assert.equal(history.messages[1].toolCalls[0].name, 'fs_write');
  assert.equal(history.messages[2].toolCallId, 'call_mock');
  assert.equal(history.messages.at(-1).content, '你是说：第二轮');
  const audit = await (await get(app, `/api/audit?sessionId=${chatSessionId}`)).json();
  assert.ok(audit.entries.some((e) => e.type === 'tool_call' && e.data?.name === 'fs_write' && e.data?.ok === true));
  assert.ok(audit.entries.some((e) => e.type === 'chat'));
  assert.ok(llm.requests.length >= 3);
  // Headers are forwarded before the first approval pause, so the first request had no approval.
  assert.equal(JSON.stringify(events).includes('approval_request'), true);
});

test('server: read-only tools run without approval; denied writes never touch disk', async (t) => {
  const { app, workspace } = await setup(t);
  const timeEvents = await readSse(await post(app, '/api/chat', { message: 'time please' }));
  assert.equal(timeEvents.some((e) => e.type === 'approval_request'), false);
  assert.ok(timeEvents.some((e) => e.type === 'tool_result' && e.name === 'time_now' && e.ok === true));
  assert.equal(timeEvents.find((e) => e.type === 'done').answer, '现在是测试时间。');

  let sawApproval = false;
  const denyEvents = await readSse(await post(app, '/api/chat', { message: 'write-file please' }), {
    onEvent: async (ev) => {
      if (ev.type === 'approval_request') {
        sawApproval = true;
        const r = await post(app, `/api/approvals/${ev.approvalId}`, { decision: 'deny' });
        assert.equal(r.status, 200);
      }
    },
  });
  assert.equal(sawApproval, true);
  const denied = denyEvents.find((e) => e.type === 'tool_result');
  assert.equal(denied.ok, false);
  assert.match(JSON.stringify(denied), /denied|拒绝/i);
  assert.equal(fs.existsSync(path.join(workspace, 'note.txt')), false);
  assert.equal(denyEvents.some((e) => e.type === 'done'), false);
  const denyError = denyEvents.find((e) => e.type === 'error');
  assert.ok(denyError);
  assert.equal(denyError.code, 'TASK_UNVERIFIED');
});

test('server: cancel stops an in-flight stream and records the cancellation', async (t) => {
  const { app } = await setup(t);
  let runId = null;
  let cancelled = false;
  const res = await post(app, '/api/chat', { message: 'cancel-me please' });
  assert.equal(res.status, 200);
  const events = await readSse(res, {
    onEvent: async (ev) => {
      if (ev.type === 'run_start') runId = ev.runId;
      if (ev.type === 'text_delta' && ev.delta === '开始处理…' && !cancelled) {
        cancelled = true;
        const r = await post(app, '/api/cancel', { runId });
        assert.equal(r.status, 200);
        assert.equal((await r.json()).ok, true);
      }
    },
  });
  assert.ok(cancelled);
  assert.ok(events.some((e) => e.type === 'cancelled' && e.runId === runId));
  assert.equal(events.some((e) => e.type === 'done'), false);
  // Cancelling again is a harmless no-op.
  assert.equal((await (await post(app, '/api/cancel', { runId })).json()).ok, false);
});

test('server: memory CRUD, profile management and validation', async (t) => {
  const { app } = await setup(t);
  const added = await (await post(app, '/api/memories', { content: '用户在上海工作', kind: 'fact', importance: 0.9 })).json();
  assert.equal(added.action, 'added');
  assert.ok(added.id);
  const listed = await (await get(app, '/api/memories?limit=10')).json();
  assert.equal(listed.memories.length, 1);
  assert.equal(listed.memories[0].content, '用户在上海工作');
  const found = await (await get(app, `/api/memories?q=${encodeURIComponent('上海')}`)).json();
  assert.equal(found.memories[0].id, added.id);
  assert.ok(found.memories[0].score > 0);
  const dup = await (await post(app, '/api/memories', { content: '用户在上海工作' })).json();
  assert.equal(dup.action, 'merged');
  const bad = await post(app, '/api/memories', { content: 'x', importance: 'abc' });
  assert.equal(bad.status, 400);
  const removed = await (await del(app, `/api/memories/${added.id}`)).json();
  assert.equal(removed.ok, true);
  assert.equal((await (await get(app, '/api/memories')).json()).memories.length, 0);

  const profilePut = await (await put(app, '/api/profile', { key: '昵称', value: '小王', importance: 0.8 })).json();
  assert.equal(profilePut.entry.value, '小王');
  const profile = await (await get(app, '/api/profile')).json();
  assert.equal(profile.profile.length, 1);
  assert.equal(profile.profile[0].key, '昵称');
  const delProfile = await (await del(app, `/api/profile/${encodeURIComponent('昵称')}`)).json();
  assert.equal(delProfile.ok, true);
  assert.equal((await put(app, '/api/profile', { key: '', value: 'x' })).status, 400);
});

test('server: automatic memory extraction after a chat saves memories and profile', async (t) => {
  const { app } = await setup(t);
  const events = await readSse(await post(app, '/api/chat', { message: '记住：我喜欢吃拉面' }));
  assert.equal(events.find((e) => e.type === 'done').answer, '好的，我记住了：你喜欢吃拉面。');
  assert.ok(events.some((e) => e.type === 'memory_saved' && e.memories.some((m) => m.kind === 'preference')), `events: ${events.map((e) => e.type).join(',')}`);
  const memories = (await (await get(app, '/api/memories')).json()).memories;
  assert.ok(memories.some((m) => m.content === '用户喜欢吃拉面'));
  const profile = (await (await get(app, '/api/profile')).json()).profile;
  assert.ok(profile.some((p) => p.key === '饮食偏好' && p.value === '喜欢吃拉面'));
  const state = await (await get(app, '/api/state')).json();
  assert.ok(state.memory.total >= 1);
  assert.ok(state.profile.length >= 1);
});

test('server: /api/chat surfaces provider errors as SSE error events', async (t) => {
  const { app } = await setup(t, {
    providers: {
      broken: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'none', apiKey: '' },
    },
    provider: 'broken',
  });
  const res = await post(app, '/api/chat', { message: 'hello' });
  assert.equal(res.status, 200);
  const events = await readSse(res);
  assert.ok(events.some((e) => e.type === 'error'));
  assert.equal(events.some((e) => e.type === 'done'), false);
});

test('server: strict Origin enforcement blocks null, cross-port and cross-site requests (W13-01)', async (t) => {
  const { app } = await setup(t);
  const u = new URL(app.url);
  const originHeaders = [
    'null',
    `http://127.0.0.1:${Number(u.port) + 1}`,
    'http://localhost:8765',
    'https://evil.example',
    'https://127.0.0.1:' + u.port,
  ];
  for (const Origin of originHeaders) {
    const res = await post(app, '/api/memories', { content: `blocked ${Origin}` }, { headers: { Origin } });
    assert.equal(res.status, 403, `Origin ${Origin} should be 403`);
    assert.deepEqual(await res.json(), { error: '不允许跨源访问' });
  }
  const crossSite = await post(app, '/api/memories', { content: 'blocked cross-site' }, {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  // Same origin (exact host:port match) and no Origin both work.
  const sameOrigin = await post(app, '/api/memories', { content: '允许的同源记忆' }, { headers: { Origin: app.url } });
  assert.equal(sameOrigin.status, 200);
  assert.equal((await sameOrigin.json()).action, 'added');
  const noOrigin = await post(app, '/api/memories', { content: '无 Origin 的本地请求' });
  assert.equal(noOrigin.status, 200);
  const memories = (await (await get(app, '/api/memories')).json()).memories;
  assert.equal(memories.length, 2);
  assert.equal(memories.some((m) => /blocked/.test(m.content)), false);

  // DNS-rebinding guard on Host is preserved.
  const badHost = await new Promise((resolve, reject) => {
    const r = http.request({
      host: u.hostname, port: u.port, path: '/api/state', method: 'GET', headers: { Host: 'attacker.com' },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    r.on('error', reject);
    r.end();
  });
  assert.equal(badHost.status, 403);
  assert.deepEqual(JSON.parse(badHost.body), { error: '仅允许本机访问' });
});

test('server: state-changing API requires application/json content-type (W13-01)', async (t) => {
  const { app } = await setup(t);
  const textPlain = await fetch(app.url + '/api/memories', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ content: 'should-not-persist' }),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(textPlain.status, 415);
  assert.match((await textPlain.json()).error, /application\/json/);

  const missingCt = await fetch(app.url + '/api/memories', {
    method: 'POST',
    body: JSON.stringify({ content: 'should-not-persist' }),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(missingCt.status, 415);

  // Content-type is required even when the body is empty, and on DELETE too.
  assert.equal((await fetch(app.url + '/api/sessions', { method: 'POST' })).status, 415);
  const created = await (await fetch(app.url + '/api/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: '{}',
  })).json();
  assert.ok(created.session.id);
  assert.equal((await fetch(`${app.url}/api/sessions/${created.session.id}`, { method: 'DELETE' })).status, 415);
  assert.equal((await del(app, `/api/sessions/${created.session.id}`)).status, 200);

  // GET /api/* and static files are unaffected.
  assert.equal((await get(app, '/api/memories')).status, 200);
  assert.equal((await get(app, '/')).status, 200);
  assert.deepEqual((await (await get(app, '/api/memories')).json()).memories, []);
});

test('server: malformed percent-encoding returns 400 not 500 (W13-06)', async (t) => {
  const { app } = await setup(t);
  for (const pathname of ['/api/sessions/%E0%A4%A', '/api/memories?q=%', '/api/memories/%', '/api/profile/%E0%A4%A']) {
    const res = await fetch(app.url + pathname);
    assert.equal(res.status, 400, `${pathname} returned ${res.status}`);
    assert.notEqual((await res.json()).error, 'URI malformed');
  }
  const staticBad = await fetch(app.url + '/%E0%A4%A');
  assert.equal(staticBad.status, 400);
});

test('server: unexpected API exceptions return generic 500 without internal details (W13-06)', async (t) => {
  const fakeMemory = {
    listSessions() { throw new Error('SQLITE_IOERR at C:\\secret\\spa.db SECRET_INTERNAL_MARKER'); },
    close() {},
  };
  const { app } = await setup(t, {}, { memory: fakeMemory });
  const res = await get(app, '/api/sessions');
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.deepEqual(body, { error: '服务器内部错误' });
  assert.equal(JSON.stringify(body).includes('SECRET_INTERNAL_MARKER'), false);
});

test('server: /api/state sanitizes and truncates MCP errors (W13-11)', async (t) => {
  const fakeMcp = {
    servers: {},
    errors: {
      broken: `failed: Bearer sk-${'A'.repeat(400)} api_key=super-secret token=abc123 password=hunter2 ${'x'.repeat(600)}`,
    },
  };
  const { app } = await setup(t, {}, { mcpManager: fakeMcp });
  const state = await (await get(app, '/api/state')).json();
  const msg = state.mcp.errors.broken;
  assert.ok(msg.length <= 300, `sanitized error length ${msg.length} > 300`);
  assert.equal(msg.includes('A'.repeat(20)), false);
  assert.equal(msg.includes('super-secret'), false);
  assert.equal(msg.includes('hunter2'), false);
  assert.match(msg, /\[REDACTED\]/);
});
