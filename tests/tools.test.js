import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ToolRegistry, createBuiltinTools, RISK_LEVELS } from '../src/tools/index.js';

function makeFakeMemory() {
  const memories = new Map();
  const profile = new Map();
  return {
    memories,
    profile,
    calls: [],
    async addMemory(entry) {
      this.calls.push(['addMemory', entry]);
      const id = `m${memories.size + 1}`;
      const memory = { id, createdAt: new Date().toISOString(), ...entry };
      memories.set(id, memory);
      return { id, action: 'added', memory };
    },
    async searchMemories(query, opts = {}) {
      this.calls.push(['searchMemories', query, opts]);
      return [...memories.values()].slice(0, opts.k ?? 5).map((m) => ({ ...m, score: 0.873 }));
    },
    async deleteMemory(id) {
      this.calls.push(['deleteMemory', id]);
      return memories.delete(id);
    },
    setProfile(key, value, opts) {
      this.calls.push(['setProfile', key, value, opts]);
      if (!value) {
        profile.delete(key);
        return null;
      }
      const entry = { key, value, importance: opts?.importance ?? 0.7, updatedAt: new Date().toISOString() };
      profile.set(key, entry);
      return entry;
    },
    listProfile() {
      this.calls.push(['listProfile']);
      return [...profile.values()];
    },
  };
}

async function setupWorkspace(t, toolsConfig = {}) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'spa-tools-'));
  const memory = makeFakeMemory();
  const config = { tools: { approval: 'allow', timeoutMs: 10000, maxOutputChars: 12000, ...toolsConfig } };
  const registry = new ToolRegistry({ config, workspace, memory });
  registry.registerMany(createBuiltinTools({ workspace, memory, config }));
  t.after(async () => {
    // A timed-out shell child and its descendants can hold the workspace as cwd
    // briefly after they are killed (notably on Windows CI); retry EBUSY/EPERM.
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { workspace, memory, config, registry };
}

test('RISK_LEVELS and registry metadata', async (t) => {
  assert.deepEqual([...RISK_LEVELS], ['read', 'write', 'exec', 'privacy', 'network']);
  assert.equal(RISK_LEVELS.PRIVACY, 'privacy');
  const { registry } = await setupWorkspace(t);
  assert.equal(registry.has('fs_read'), true);
  assert.equal(registry.names().length, 21);
  assert.equal(registry.get('fs_read').risk, 'read');
  assert.equal(registry.get('shell_exec').risk, 'exec');
  assert.equal(registry.get('clipboard_read').risk, 'privacy');
  assert.equal(registry.get('http_fetch').risk, 'network');
  assert.equal(registry.get('fs_write').source, 'builtin');

  const list = registry.list();
  assert.equal(list.length, 21);
  assert.ok(list.every((x) => x.risk && x.source && x.description && x.parameters));
  assert.ok(list.every((x) => !('handler' in x)));
  const schemas = registry.schemas();
  assert.equal(schemas.length, 21);
  assert.ok(schemas.every((x) => !('risk' in x) && !('source' in x)));

  // MCP-style tool registration preserves source; collision is non-destructive by default.
  registry.register({ name: 'mcp__demo__echo', description: '回声', parameters: { type: 'object', properties: {} }, risk: 'network', source: 'mcp', handler: async () => 'hi' });
  assert.equal(registry.get('mcp__demo__echo').source, 'mcp');
  assert.equal(registry.register({ name: 'fs_read', description: 'other', parameters: {}, risk: 'read', source: 'mcp', handler: async () => 'bad' }), false);
  assert.equal(registry.get('fs_read').source, 'builtin');
  assert.equal(await (await registry.execute('mcp__demo__echo', {})).output, 'hi');
});

test('fs_write / fs_read / fs_list / fs_search', async (t) => {
  const { workspace, registry } = await setupWorkspace(t);
  const w = await registry.execute('fs_write', { path: 'notes/a.txt', content: '第一行 hello\n第二行 world\n第三行 hello\n' });
  assert.equal(w.ok, true);
  assert.deepEqual(JSON.parse(w.output), { ok: true, path: 'notes/a.txt', bytes: Buffer.byteLength('第一行 hello\n第二行 world\n第三行 hello\n', 'utf8') });
  assert.equal(await fs.readFile(path.join(workspace, 'notes/a.txt'), 'utf8'), '第一行 hello\n第二行 world\n第三行 hello\n');

  const r = await registry.execute('fs_read', { path: 'notes/a.txt', start_line: 2, end_line: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.output, '2| 第二行 world\n3| 第三行 hello');

  await registry.execute('fs_write', { path: 'notes/b.md', content: '# Title\nhello md\n' });
  await fs.mkdir(path.join(workspace, 'node_modules/pkg'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'node_modules/pkg/secret.txt'), 'hello ignored');
  await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
  await fs.writeFile(path.join(workspace, '.git/config'), 'hello ignored');

  const list = await registry.execute('fs_list', { path: '.', depth: 3 });
  assert.equal(list.ok, true);
  assert.match(list.output, /notes\/a\.txt/);
  assert.match(list.output, /notes\/b\.md/);
  assert.doesNotMatch(list.output, /node_modules/);
  assert.doesNotMatch(list.output, /\.git/);

  const s = await registry.execute('fs_search', { query: 'HELLO' });
  assert.equal(s.ok, true);
  assert.match(s.output, /notes\/a\.txt:1:/);
  assert.match(s.output, /notes\/a\.txt:3:/);
  assert.match(s.output, /notes\/b\.md:2:/);
  assert.doesNotMatch(s.output, /node_modules/);

  const sr = await registry.execute('fs_search', { query: '^# ', regex: true });
  assert.equal(sr.ok, true);
  assert.match(sr.output, /notes\/b\.md:1:/);

  const badRegex = await registry.execute('fs_search', { query: '[', regex: true });
  assert.equal(badRegex.ok, false);
  assert.match(badRegex.error, /正则/i);
});

test('path traversal and outside-workspace policy', async (t) => {
  const { workspace, registry, config } = await setupWorkspace(t);
  const outside = path.join(os.tmpdir(), `spa-outside-${process.pid}-${Date.now()}.txt`);
  await fs.writeFile(outside, 'secret', 'utf8');
  t.after(async () => { await fs.rm(outside, { force: true }); });

  for (const args of [
    { path: '../escape.txt' },
    { path: 'notes/../../escape.txt' },
    { path: outside },
  ]) {
    const r = await registry.execute('fs_read', args);
    assert.equal(r.ok, false, `expected rejection for ${args.path}`);
    assert.match(r.error, /越界/);
  }
  const w = await registry.execute('fs_write', { path: '../escape.txt', content: 'no' });
  assert.equal(w.ok, false);
  assert.match(w.error, /越界/);

  // allowOutsideWorkspace permits absolute paths outside the workspace.
  const allowedConfig = { tools: { ...config.tools, allowOutsideWorkspace: true } };
  const allowed = new ToolRegistry({ config: allowedConfig, workspace });
  allowed.registerMany(createBuiltinTools({ workspace, config: allowedConfig }));
  const ok = await allowed.execute('fs_read', { path: outside });
  assert.equal(ok.ok, true);
  assert.match(ok.output, /secret/);
});

test('approval policy: ask / allow / deny / allow list / deny list', async (t) => {
  const { workspace, memory } = await setupWorkspace(t);
  const baseConfig = { tools: { approval: 'ask', allow: [], deny: [], timeoutMs: 10000 } };

  // ask + approve via ctx.onApproval
  const askReg = new ToolRegistry({ config: baseConfig, workspace, memory, onApproval: () => false });
  askReg.registerMany(createBuiltinTools({ workspace, memory, config: baseConfig }));
  const approved = await askReg.execute('fs_write', { path: 'ok.txt', content: 'yes' }, { onApproval: async ({ tool, args, risk }) => tool === 'fs_write' && args.path === 'ok.txt' && risk === 'write' });
  assert.equal(approved.ok, true);
  const deniedByCtx = await askReg.execute('fs_write', { path: 'no.txt', content: 'no' }, { onApproval: () => false });
  assert.equal(deniedByCtx.ok, false);
  assert.match(deniedByCtx.error, /Tool "fs_write" was denied/);
  const deniedByRegistry = await askReg.execute('fs_write', { path: 'no.txt', content: 'no' });
  assert.equal(deniedByRegistry.ok, false);

  // ask without any approver -> denied; read tools still auto-allowed
  const noApprover = new ToolRegistry({ config: baseConfig, workspace, memory });
  noApprover.registerMany(createBuiltinTools({ workspace, memory, config: baseConfig }));
  assert.equal((await noApprover.execute('fs_write', { path: 'a.txt', content: 'x' })).ok, false);
  assert.equal((await noApprover.execute('time_now', {})).ok, true);

  // allow mode allows everything not denied
  const allowReg = new ToolRegistry({ config: { tools: { ...baseConfig.tools, approval: 'allow' } }, workspace, memory });
  allowReg.registerMany(createBuiltinTools({ workspace, memory, config: { tools: { ...baseConfig.tools, approval: 'allow' } } }));
  assert.equal((await allowReg.execute('fs_write', { path: 'allow.txt', content: 'ok' })).ok, true);

  // deny mode denies non-read tools, allow list overrides both deny and ask
  const denyCfg = { tools: { ...baseConfig.tools, approval: 'deny', allow: ['fs_write'] } };
  const denyReg = new ToolRegistry({ config: denyCfg, workspace, memory });
  denyReg.registerMany(createBuiltinTools({ workspace, memory, config: denyCfg }));
  assert.equal((await denyReg.execute('shell_exec', { command: 'echo hi' })).ok, false);
  assert.equal((await denyReg.execute('time_now', {})).ok, true);
  assert.equal((await denyReg.execute('fs_write', { path: 'override.txt', content: 'ok' })).ok, true);

  const allowOverrideCfg = { tools: { ...baseConfig.tools, approval: 'ask', allow: ['fs_write'] } };
  const overrideReg = new ToolRegistry({ config: allowOverrideCfg, workspace, memory });
  overrideReg.registerMany(createBuiltinTools({ workspace, memory, config: allowOverrideCfg }));
  assert.equal((await overrideReg.execute('fs_write', { path: 'override2.txt', content: 'ok' })).ok, true);

  // deny list wins over everything, including read tools and allow list
  const denyListCfg = { tools: { ...baseConfig.tools, approval: 'allow', allow: ['time_now'], deny: ['time_now', 'fs_write'] } };
  const denyListReg = new ToolRegistry({ config: denyListCfg, workspace, memory });
  denyListReg.registerMany(createBuiltinTools({ workspace, memory, config: denyListCfg }));
  assert.equal((await denyListReg.execute('time_now', {})).ok, false);
  assert.equal((await denyListReg.execute('fs_write', { path: 'x.txt', content: 'x' })).ok, false);
});

test('argument validation never runs handler', async (t) => {
  const { workspace, registry } = await setupWorkspace(t);
  let called = 0;
  registry.register({
    name: 'strict_tool',
    description: '校验测试',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' }, count: { type: 'integer' }, flag: { type: 'boolean' } },
      required: ['text'],
    },
    risk: 'read',
    handler: async () => { called++; return 'ran'; },
  });

  assert.equal((await registry.execute('missing_tool', {})).ok, false);
  assert.equal((await registry.execute('strict_tool', null)).ok, false);
  assert.equal((await registry.execute('strict_tool', [])).ok, false);
  assert.match((await registry.execute('strict_tool', {})).error, /required argument "text"/);
  assert.match((await registry.execute('strict_tool', { text: 123 })).error, /must be of type string/);
  assert.match((await registry.execute('strict_tool', { text: 'ok', count: 1.5 })).error, /must be of type integer/);
  assert.equal(called, 0);
  assert.equal((await registry.execute('strict_tool', { text: 'ok', flag: true })).ok, true);
  assert.equal(called, 1);
});

test('output normalization, truncation and handler exceptions', async (t) => {
  const { registry } = await setupWorkspace(t, { maxOutputChars: 40 });
  registry.register({ name: 'big', description: '长输出', parameters: { type: 'object', properties: {} }, risk: 'read', handler: async () => 'x'.repeat(100) });
  registry.register({ name: 'obj', description: '对象', parameters: { type: 'object', properties: {} }, risk: 'read', handler: async () => ({ a: 1 }) });
  registry.register({ name: 'undef', description: '空', parameters: { type: 'object', properties: {} }, risk: 'read', handler: async () => undefined });
  registry.register({ name: 'boom', description: '异常', parameters: { type: 'object', properties: {} }, risk: 'read', handler: async () => { throw new Error('kaboom'); } });

  const big = await registry.execute('big', {});
  assert.equal(big.ok, true);
  assert.equal(big.output.slice(0, 40), 'x'.repeat(40));
  assert.match(big.output, /\[truncated 60 chars\]/);
  assert.equal(big.meta.truncated, true);
  assert.equal(big.meta.risk, 'read');
  assert.ok(big.meta.durationMs >= 0);

  assert.equal((await registry.execute('obj', {})).output, '{"a":1}');
  assert.equal((await registry.execute('undef', {})).output, '');
  const boom = await registry.execute('boom', {});
  assert.equal(boom.ok, false);
  assert.equal(boom.error, 'kaboom');
});

test('registry timeout and caller signal abort', async (t) => {
  const { registry } = await setupWorkspace(t, { timeoutMs: 120 });
  registry.register({ name: 'slow', description: '慢工具', parameters: { type: 'object', properties: {} }, risk: 'read', handler: async () => new Promise((resolve) => setTimeout(() => resolve('late'), 2000)) });

  const timedOut = await registry.execute('slow', {});
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /timed out/i);

  const longReg = new ToolRegistry({ config: { tools: { approval: 'allow', timeoutMs: 10000 } } });
  longReg.register({ name: 'slow', description: '慢工具', parameters: { type: 'object', properties: {} }, risk: 'read', handler: async () => new Promise((resolve) => setTimeout(() => resolve('late'), 2000)) });
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('user cancelled')), 50);
  const aborted = await longReg.execute('slow', {}, { signal: ac.signal });
  assert.equal(aborted.ok, false);
  assert.match(aborted.error, /aborted|user cancelled/i);
});

test('shell_exec runs command cross-platform and enforces timeout', async (t) => {
  const { registry } = await setupWorkspace(t, { timeoutMs: 10000 });
  const quoted = process.platform === 'win32' ? `"${process.execPath}"` : `'${process.execPath}'`;
  const cmd = process.platform === 'win32'
    ? `& ${quoted} -e "console.log(40+2)"`
    : `${quoted} -e 'console.log(40+2)'`;
  const res = await registry.execute('shell_exec', { command: cmd });
  assert.equal(res.ok, true, res.error);
  const payload = JSON.parse(res.output);
  assert.match(payload.stdout, /42/);
  assert.equal(payload.exitCode, 0);

  const sleepCmd = process.platform === 'win32' ? 'Start-Sleep -Seconds 10' : 'sleep 10';
  const started = Date.now();
  const timedOut = await registry.execute('shell_exec', { command: sleepCmd, timeout_ms: 300 });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /超时/);
  assert.ok(Date.now() - started < 5000, 'shell_exec should not hang after timeout');
});

test('http_fetch against local server', async (t) => {
  const payload = JSON.stringify({ message: 'pong' });
  const server = http.createServer((req, res) => {
    if (req.url === '/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
    } else if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('z'.repeat(50000));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { registry } = await setupWorkspace(t, { maxOutputChars: 30000 });
  const ok = await registry.execute('http_fetch', { url: `${base}/hello` });
  assert.equal(ok.ok, true, ok.error);
  const body = JSON.parse(ok.output);
  assert.equal(body.status, 200);
  assert.match(body.contentType, /json/);
  assert.equal(body.body, payload);

  const big = await registry.execute('http_fetch', { url: `${base}/big` });
  assert.equal(big.ok, true);
  assert.equal(JSON.parse(big.output).body.length, 20000);
  assert.equal(JSON.parse(big.output).truncated, true);

  const missing = await registry.execute('http_fetch', { url: `${base}/missing` });
  assert.equal(JSON.parse(missing.output).status, 404);

  const badScheme = await registry.execute('http_fetch', { url: 'file:///etc/passwd' });
  assert.equal(badScheme.ok, false);
  assert.match(badScheme.error, /http\/https/);

  const netErr = await registry.execute('http_fetch', { url: 'http://127.0.0.1:1/nope', timeout_ms: 500 });
  assert.equal(netErr.ok, false);
  assert.match(netErr.error, /HTTP 请求失败/);
});

test('time_now', async (t) => {
  const { registry } = await setupWorkspace(t);
  const res = await registry.execute('time_now', {});
  assert.equal(res.ok, true, res.error);
  const v = JSON.parse(res.output);
  assert.match(v.utc, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(v.local);
  assert.ok(v.weekday);

  const tz = await registry.execute('time_now', { timezone: 'Asia/Shanghai' });
  assert.equal(tz.ok, true, tz.error);
  assert.match(JSON.parse(tz.output).local, /\+08:00/);

  const bad = await registry.execute('time_now', { timezone: 'Not/A_Zone' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /时区/);
});

test('memory and profile wrappers use injected memory methods', async (t) => {
  const { registry, memory } = await setupWorkspace(t);
  const save = await registry.execute('memory_remember', { content: '用户喜欢茶', kind: 'preference', importance: 0.8 });
  assert.equal(save.ok, true, save.error);
  const saved = JSON.parse(save.output);
  assert.equal(saved.action, 'added');
  assert.equal(saved.id, 'm1');
  assert.equal(memory.memories.get('m1').source, 'agent');
  assert.equal(memory.memories.get('m1').kind, 'preference');
  assert.equal(memory.memories.get('m1').importance, 0.8);

  const search = await registry.execute('memory_search', { query: '茶', k: 3 });
  assert.equal(search.ok, true);
  assert.match(search.output, /\[m1\] \(preference, 0\.80, 0\.873\) 用户喜欢茶/);
  assert.ok(memory.calls.some(([name, , opts]) => name === 'searchMemories' && opts.k === 3));

  const pset = await registry.execute('profile_set', { key: '称呼', value: '老板', importance: 0.9 });
  assert.equal(pset.ok, true, pset.error);
  assert.equal(JSON.parse(pset.output).entry.importance, 0.9);
  const pget = await registry.execute('profile_get', {});
  assert.equal(pget.ok, true);
  assert.equal(pget.output, '称呼: 老板');

  const del = await registry.execute('memory_forget', { id: 'm1' });
  assert.equal(JSON.parse(del.output).found, true);
  const delAgain = await registry.execute('memory_forget', { id: 'm1' });
  assert.equal(JSON.parse(delAgain.output).found, false);
});

test('clipboard_read requires privacy approval under default ask policy', async (t) => {
  const { workspace, memory, registry } = await setupWorkspace(t, { approval: 'ask', allow: [], deny: [] });
  assert.equal(RISK_LEVELS.PRIVACY, 'privacy');
  assert.equal(registry.get('clipboard_read').risk, 'privacy');
  assert.match(registry.get('clipboard_read').description, /密码|令牌/);

  // No approval handler -> denied (never auto-allowed like a 'read' tool).
  const noHandler = await registry.execute('clipboard_read', {});
  assert.equal(noHandler.ok, false);
  assert.match(noHandler.error, /no approval handler configured/);
  assert.equal(noHandler.meta.risk, 'privacy');

  // onApproval is consulted, not silently skipped.
  let calls = 0;
  const denied = await registry.execute('clipboard_read', {}, {
    onApproval: ({ tool, risk }) => { calls++; assert.equal(tool, 'clipboard_read'); assert.equal(risk, 'privacy'); return false; },
  });
  assert.equal(calls, 1);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /denied by user/);

  // Explicit approval executes the handler (clipboard may be headless).
  const approved = await registry.execute('clipboard_read', {}, {
    onApproval: () => { calls++; return true; },
  });
  assert.equal(calls, 2);
  assert.ok(approved.ok || /剪贴板不可用/.test(approved.error), `unexpected error: ${approved.error}`);
  assert.equal(approved.meta.risk, 'privacy');

  // tools.allow allows clipboard_read without asking.
  const allowCfg = { tools: { approval: 'ask', allow: ['clipboard_read'], deny: [], timeoutMs: 10000 } };
  const allowReg = new ToolRegistry({ config: allowCfg, workspace, memory, onApproval: () => { calls++; return false; } });
  allowReg.registerMany(createBuiltinTools({ workspace, memory, config: allowCfg }));
  const allowed = await allowReg.execute('clipboard_read', {});
  assert.equal(calls, 2, 'approval handler must not be called for an allowed tool');
  assert.ok(allowed.ok || /剪贴板不可用/.test(allowed.error), `unexpected error: ${allowed.error}`);
});

test('clipboard tools (skip when system clipboard is unavailable)', async (t) => {
  const { workspace, registry } = await setupWorkspace(t, { approval: 'ask' });
  const approve = () => true;
  const probe = await registry.execute('clipboard_read', {}, { onApproval: approve });
  if (!probe.ok && /剪贴板不可用/.test(probe.error)) {
    t.skip(`系统剪贴板不可用: ${probe.error}`);
    return;
  }
  assert.equal(probe.ok, true, probe.error);
  const tricky = `spa-test "'; $(echo pwned) \`id\`\n第二行`;
  const write = await registry.execute('clipboard_write', { text: tricky }, { onApproval: approve });
  assert.equal(write.ok, true, write.error);
  const read = await registry.execute('clipboard_read', {}, { onApproval: approve });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.output.replace(/\r\n/g, '\n').replace(/\n$/, ''), tricky.replace(/\n$/, ''));
});

test('ingest_path chunks files with metadata and tags', async (t) => {
  const { workspace, registry, memory } = await setupWorkspace(t);
  const longText = '内容片段ABCDEFGHIJ'.repeat(180); // ~2700+ chars
  await fs.mkdir(path.join(workspace, 'docs'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'node_modules'), { recursive: true });
  await fs.mkdir(path.join(workspace, '.hidden'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'docs/a.md'), longText, 'utf8');
  await fs.writeFile(path.join(workspace, 'docs/b.txt'), '短文档', 'utf8');
  await fs.writeFile(path.join(workspace, 'node_modules/skip.js'), 'should not ingest', 'utf8');
  await fs.writeFile(path.join(workspace, '.hidden/skip.txt'), 'should not ingest', 'utf8');

  const res = await registry.execute('ingest_path', { path: 'docs', max_files: 5 });
  assert.equal(res.ok, true, res.error);
  const summary = JSON.parse(res.output);
  assert.equal(summary.files, 2);
  assert.ok(summary.chunks >= 4);

  const docs = [...memory.memories.values()].filter((m) => m.tags?.[1] === 'docs/a.md');
  assert.ok(docs.length >= 3);
  for (const m of docs) {
    assert.equal(m.kind, 'document');
    assert.equal(m.source, 'ingest');
    assert.equal(m.importance, 0.35);
    assert.equal(m.dedupe, true);
    assert.deepEqual(m.tags, ['ingest', 'docs/a.md']);
    assert.ok(m.content.length <= 1200);
  }
  assert.equal(docs[0].content.slice(-150), docs[1].content.slice(0, 150));
  assert.ok([...memory.memories.values()].some((m) => m.content === '短文档' && m.tags[1] === 'docs/b.txt'));
  assert.equal([...memory.memories.values()].some((m) => /should not ingest/.test(m.content)), false);
});

test('ingest_path handles a single file with correct metadata', async (t) => {
  const { workspace, registry, memory } = await setupWorkspace(t);
  const text = '单文件导入测试内容'.repeat(300);
  await fs.writeFile(path.join(workspace, 'note.md'), text, 'utf8');
  const res = await registry.execute('ingest_path', { path: 'note.md' });
  assert.equal(res.ok, true, res.error);
  const summary = JSON.parse(res.output);
  assert.equal(summary.files, 1);
  assert.ok(summary.chunks >= 2);
  assert.equal(summary.path, 'note.md');

  const docs = [...memory.memories.values()];
  assert.equal(docs.length, summary.chunks);
  for (const m of docs) {
    assert.equal(m.kind, 'document');
    assert.equal(m.source, 'ingest');
    assert.equal(m.importance, 0.35);
    assert.equal(m.dedupe, true);
    assert.deepEqual(m.tags, ['ingest', 'note.md']);
  }
  assert.equal(docs[0].content.slice(-150), docs[1].content.slice(0, 150));

  // Non-ingestible single file is skipped cleanly instead of crashing.
  await fs.writeFile(path.join(workspace, 'image.png'), 'binary-ish', 'utf8');
  const skipped = await registry.execute('ingest_path', { path: 'image.png' });
  assert.equal(skipped.ok, true, skipped.error);
  assert.deepEqual(JSON.parse(skipped.output), { files: 0, chunks: 0, path: 'image.png' });
});

test('ingest_path stops writing memories after timeout / abort', async (t) => {
  const { workspace } = await setupWorkspace(t);
  await fs.writeFile(path.join(workspace, 'big.txt'), 'x'.repeat(20000), 'utf8');
  let totalCalls = 0;
  let callsAfterReturn = 0;
  let returned = false;
  const memory = {
    async addMemory() {
      totalCalls++;
      if (returned) callsAfterReturn++;
      await new Promise((r) => setTimeout(r, 10));
      return { id: 'x', action: 'added' };
    },
  };
  const config = { tools: { approval: 'allow', timeoutMs: 120 } };
  const registry = new ToolRegistry({ config, workspace, memory });
  registry.registerMany(createBuiltinTools({ workspace, memory, config }));

  const res = await registry.execute('ingest_path', { path: 'big.txt' }, {});
  returned = true;
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/i);
  assert.ok(totalCalls >= 1, 'handler should have started writing before timeout');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(callsAfterReturn, 0, 'no memory.addMemory calls may happen after execute returns');

  // Direct handler invocation verifies the abort error name.
  const ac = new AbortController();
  let directCalls = 0;
  const directMemory = {
    async addMemory() {
      directCalls++;
      ac.abort(new Error('user cancelled'));
      return { id: 'y', action: 'added' };
    },
  };
  await assert.rejects(
    () => registry.get('ingest_path').handler({ path: 'big.txt' }, { workspace, memory: directMemory, signal: ac.signal }),
    (err) => err.name === 'AbortError'
  );
  assert.equal(directCalls, 1);
});

test('Windows ADS / colon-containing paths are rejected', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows only');
    return;
  }
  const { workspace, registry } = await setupWorkspace(t);
  const w = await registry.execute('fs_write', { path: 'inside.txt:hidden', content: 'ADS-DATA' });
  assert.equal(w.ok, false);
  assert.match(w.error, /路径非法/);
  const r = await registry.execute('fs_read', { path: 'inside.txt:hidden' });
  assert.equal(r.ok, false);
  assert.match(r.error, /路径非法/);
  assert.equal(fsSync.existsSync(path.join(workspace, 'inside.txt')), false);

  // Absolute paths inside the workspace (drive prefix in raw input) still work.
  await fs.writeFile(path.join(workspace, 'inside.txt'), 'plain', 'utf8');
  const ok = await registry.execute('fs_read', { path: path.join(workspace, 'inside.txt') });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.output, '1| plain');
});

test('shell_exec kills descendant processes on timeout', async (t) => {
  const { workspace, registry } = await setupWorkspace(t, { timeoutMs: 10000 });
  const marker = path.join(workspace, 'grandchild-survived.txt');
  const cmd = process.platform === 'win32'
    ? `Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Milliseconds 1500; Set-Content -Path "${marker}" -Value SURVIVED'; Start-Sleep -Seconds 5`
    : `(sleep 1.5; echo SURVIVED > "${marker.replace(/\\/g, '/')}") & sleep 5`;
  const res = await registry.execute('shell_exec', { command: cmd, timeout_ms: 250 });
  assert.equal(res.ok, false);
  assert.match(res.error, /超时|取消/);
  // Give the grandchild enough time to run its write if it were still alive;
  // 1.7s was too tight on slow CI runners (PowerShell startup eats the margin).
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(fsSync.existsSync(marker), false, 'grandchild should be killed with the process tree');
});
