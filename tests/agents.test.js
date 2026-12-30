import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultConfig, loadConfig } from '../src/config.js';
import {
  DSH_DEFAULTS, DshAdapter, redactAgentText, normalizeSessionId,
} from '../src/agents/dsh.js';
import {
  AgentAdapterRegistry, createAgentRegistry, listAgents, BUILTIN_AGENT,
} from '../src/agents/index.js';
import { registerDelegatedRunTool, DELEGATED_RUN_TOOL } from '../src/agents/tool.js';
import { delegateTask } from '../src/core/delegator.js';
import { startServer } from '../src/server/index.js';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------------------
// Offline helpers: temp dirs + a fake DSH executable emitting NDJSON
// ---------------------------------------------------------------------------

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `spa-agents-${prefix}-`));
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

function canonicalPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function samePath(a, b) {
  const x = canonicalPath(a);
  const y = canonicalPath(b);
  return IS_WIN ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function fakeDshScript() {
  return [
    "import fs from 'node:fs';",
    '',
    'const argv = process.argv.slice(2);',
    "let stdin = '';",
    "try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }",
    'const capturePath = process.env.FAKE_DSH_CAPTURE;',
    "if (capturePath) fs.writeFileSync(capturePath, JSON.stringify({ argv, stdin, cwd: process.cwd() }), 'utf8');",
    "const mode = process.env.FAKE_DSH_MODE || 'ok';",
    "const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
    '',
    "if (mode === 'ok') {",
    "  emit({ type: 'session', sessionId: 'dsh-sess-1', cwd: process.cwd() });",
    "  emit({ type: 'status', phase: 'turn_start', turn: 1 });",
    "  emit({ type: 'status', phase: 'step_start', turn: 1, step: 1 });",
    "  emit({ type: 'thinking', text: 'let me think' });",
    "  emit({ type: 'text', text: 'working on it' });",
    "  emit({ type: 'tool_call', callId: 'c1', tool: 'fs_list', input: { path: '.', note: 'api_key=supersecretvalue' } });",
    "  emit({ type: 'tool_result', callId: 'c1', status: 'completed', result: { ok: true } });",
    "  emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 2 } });",
    "  emit({ type: 'status', phase: 'step_start', turn: 1, step: 2 });",
    "  emit({ type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } });",
    "  emit({ type: 'status', phase: 'turn_end', turn: 1, reason: 'completed' });",
    "  emit({ type: 'final', sessionId: 'dsh-sess-1', reason: 'completed', text: 'final answer from fake dsh' });",
    "} else if (mode === 'exitfail') {",
    "  process.stderr.write('dsh: E_AUTH invalid key sk-abcdefgh12345678\\n');",
    '  process.exitCode = 3;',
    "} else if (mode === 'nofinal') {",
    "  emit({ type: 'text', text: 'partial only' });",
    '  process.exitCode = 0;',
    "} else if (mode === 'errorevent') {",
    "  emit({ type: 'session', sessionId: 'dsh-sess-err' });",
    "  emit({ type: 'error', message: 'boom from fake token=supersecretvalue' });",
    '  process.exitCode = 0;',
    "} else if (mode === 'secret') {",
    "  emit({ type: 'final', sessionId: 'dsh-sess-secret', reason: 'completed', text: 'key sk-abcdefgh12345678 Authorization: Bearer abcdefgh12345678 password=hunter2secret' });",
    "} else if (mode === 'long') {",
    "  emit({ type: 'final', sessionId: 'dsh-sess-long', reason: 'completed', text: 'x'.repeat(80) });",
    "} else if (mode === 'badline') {",
    "  process.stdout.write('not json at all\\n');",
    "  emit({ type: 'session', sessionId: 'dsh-sess-bad' });",
    "  emit({ type: 'final', sessionId: 'dsh-sess-bad', reason: 'completed', text: 'ok after bad line' });",
    "} else if (mode === 'hang') {",
    '  setInterval(() => {}, 1000);',
    '} else {',
    "  process.stderr.write('unknown fake mode\\n');",
    '  process.exitCode = 1;',
    '}',
    '',
  ].join('\n');
}

function makeFakeDsh(baseDir) {
  const script = path.join(baseDir, 'fake-dsh.mjs');
  fs.writeFileSync(script, fakeDshScript(), 'utf8');
  let wrapper;
  if (IS_WIN) {
    wrapper = path.join(baseDir, 'fake-dsh.cmd');
    fs.writeFileSync(wrapper, ['@echo off', `"${process.execPath}" "${script}" %*`, ''].join('\r\n'), 'utf8');
  } else {
    wrapper = path.join(baseDir, 'fake-dsh.sh');
    fs.writeFileSync(wrapper, ['#!/bin/sh', `exec "${process.execPath}" "${script}" "$@"`, ''].join('\n'), 'utf8');
    fs.chmodSync(wrapper, 0o755);
  }
  return { script, wrapper };
}

function fakeEnv(mode, capture) {
  return {
    ...process.env,
    FAKE_DSH_MODE: mode,
    ...(capture ? { FAKE_DSH_CAPTURE: capture } : {}),
  };
}

function runCli(args, { home, env = {}, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, SPA_HOME: home, NO_COLOR: '1', ...env };
    delete childEnv.SPA_PROVIDER;
    delete childEnv.SPA_WORKSPACE;
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('cli timed out'));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

test('agents config: defaults include agents and dsh defaults', () => {
  const cfg = defaultConfig();
  assert.equal(cfg.agents.default, 'spa');
  assert.equal(cfg.agents.dsh.enabled, true);
  assert.equal(cfg.agents.dsh.command, 'dsh');
  assert.equal(cfg.agents.dsh.profile, 'headless');
  assert.equal(cfg.agents.dsh.permissionMode, 'read-only');
  assert.equal(cfg.agents.dsh.approvalPolicy, 'never');
  assert.deepEqual(cfg.agents.dsh.addDirs, []);
  assert.equal(cfg.agents.dsh.timeoutMs, 600000);
  assert.equal(cfg.agents.dsh.maxOutputChars, 12000);
  assert.deepEqual({ ...DSH_DEFAULTS }, cfg.agents.dsh);
});

test('agents config: loadConfig validates agents and agents.dsh object shape', async (t) => {
  const home = makeTmp('cfg');
  t.after(() => rmWithRetry(home));
  const cfgFile = path.join(home, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ agents: 'bad' }));
  assert.throws(() => loadConfig({ home, env: {} }), /配置项 "agents" 必须是对象/);
  fs.writeFileSync(cfgFile, JSON.stringify({ agents: { dsh: 'bad' } }));
  assert.throws(() => loadConfig({ home, env: {} }), /配置项 "agents.dsh" 必须是对象/);
  fs.writeFileSync(cfgFile, JSON.stringify({ agents: { dsh: { permissionMode: 'workspace-write' } } }));
  const loaded = loadConfig({ home, env: {} });
  assert.equal(loaded.agents.dsh.permissionMode, 'workspace-write');
  assert.equal(loaded.agents.dsh.approvalPolicy, 'never');
  assert.equal(loaded.agents.dsh.timeoutMs, 600000);
});

// ---------------------------------------------------------------------------
// DshAdapter unit behavior
// ---------------------------------------------------------------------------

test('dsh adapter: buildArgs uses safe defaults and validates config', () => {
  const adapter = new DshAdapter({ config: {}, env: {} });
  assert.equal(adapter.id, 'dsh');
  assert.equal(adapter.kind, 'external-cli');
  assert.deepEqual(adapter.buildArgs(), [
    '--profile', 'headless', '--json',
    '--permission-mode', 'read-only', '--approval-policy', 'never',
    '-',
  ]);
  assert.deepEqual(adapter.buildArgs({ sessionId: 'abc-123' }), [
    '--profile', 'headless', '--json', '--session-id', 'abc-123',
    '--permission-mode', 'read-only', '--approval-policy', 'never',
    '-',
  ]);
  const withDirs = new DshAdapter({
    config: { addDirs: [path.resolve('/tmp/spa-extra')], permissionMode: 'workspace-write', approvalPolicy: 'ask' },
    env: {},
  });
  const args = withDirs.buildArgs();
  assert.equal(args[args.length - 1], '-');
  assert.ok(args.includes('--add-dir'));
  assert.equal(args[args.indexOf('--add-dir') + 1], path.resolve('/tmp/spa-extra'));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'workspace-write');
  assert.equal(args[args.indexOf('--approval-policy') + 1], 'ask');
  assert.throws(() => new DshAdapter({ config: { permissionMode: 'root' }, env: {} }).buildArgs(), /permissionMode 非法/);
  assert.throws(() => new DshAdapter({ config: { approvalPolicy: 'always' }, env: {} }).buildArgs(), /approvalPolicy 非法/);
  assert.throws(() => new DshAdapter({ config: { addDirs: ['relative/dir'] }, env: {} }).buildArgs(), /绝对路径/);
  assert.throws(() => adapter.buildArgs({ sessionId: 'bad' + String.fromCharCode(0) + 'id' }), /控制字符/);
});

test('dsh adapter: normalizeSessionId and redactAgentText', () => {
  assert.equal(normalizeSessionId(null), null);
  assert.equal(normalizeSessionId(undefined), null);
  assert.equal(normalizeSessionId('   '), null);
  assert.equal(normalizeSessionId('  sess-1  '), 'sess-1');
  assert.throws(() => normalizeSessionId(42), /必须是字符串/);
  assert.throws(() => normalizeSessionId('x'.repeat(201)), /过长/);
  assert.throws(() => normalizeSessionId('a' + String.fromCharCode(10) + 'b'), /控制字符/);
  const redacted = redactAgentText('key sk-abcdefgh12345678 Authorization: Bearer abcdefgh12345678 password=hunter2secret token: tok_123456789');
  assert.doesNotMatch(redacted, /sk-abcdefgh12345678/);
  assert.doesNotMatch(redacted, /abcdefgh12345678/);
  assert.doesNotMatch(redacted, /hunter2secret/);
  assert.doesNotMatch(redacted, /tok_123456789/);
  assert.match(redacted, /\[REDACTED\]/);
});

test('dsh adapter: describe reports availability and reasons', async (t) => {
  const base = makeTmp('desc');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  assert.equal(BUILTIN_AGENT.id, 'spa');
  const disabled = await new DshAdapter({ config: { enabled: false, command: wrapper }, env: { PATH: '' } }).describe();
  assert.equal(disabled.id, 'dsh');
  assert.equal(disabled.kind, 'external-cli');
  assert.equal(disabled.available, false);
  assert.match(disabled.reason, /禁用/);
  const missing = await new DshAdapter({ config: { command: 'dsh-missing-cmd-xyz' }, env: { PATH: '' } }).describe();
  assert.equal(missing.available, false);
  assert.match(missing.reason, /未找到命令/);
  const ok = await new DshAdapter({ config: { command: wrapper }, env: { PATH: '' } }).describe();
  assert.equal(ok.available, true);
  assert.equal(ok.profile, 'headless');
  assert.equal(ok.permissionMode, 'read-only');
  assert.equal(ok.approvalPolicy, 'never');
  assert.ok(samePath(ok.resolvedPath, wrapper));
  const badMode = await new DshAdapter({ config: { command: wrapper, permissionMode: 'root' }, env: { PATH: '' } }).describe();
  assert.equal(badMode.available, false);
  assert.match(badMode.reason, /permissionMode 非法/);
  const relDir = await new DshAdapter({ config: { command: wrapper, addDirs: ['relative/dir'] }, env: { PATH: '' } }).describe();
  assert.equal(relDir.available, false);
  assert.match(relDir.reason, /绝对路径/);
  const envOverride = new DshAdapter({ config: { command: 'dsh' }, env: { SPA_DSH_BIN: wrapper, PATH: '' } });
  assert.ok(samePath(envOverride.command, wrapper));
  assert.equal((await envOverride.describe()).available, true);
});

// ---------------------------------------------------------------------------
// DshAdapter run() against a fake executable
// ---------------------------------------------------------------------------

test('dsh adapter: run streams normalized events, usage and steps', async (t) => {
  const base = makeTmp('run');
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => rmWithRetry(base));
  const capture = path.join(base, 'capture.json');
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('ok', capture) });
  const events = [];
  const result = await adapter.run({ input: 'hello dsh', cwd: workspace, onEvent: (e) => events.push(e) });
  assert.equal(result.status, 'completed');
  assert.equal(result.adapter, 'dsh');
  assert.equal(result.summary, 'final answer from fake dsh');
  assert.equal(result.truncated, false);
  assert.equal(result.sessionId, 'dsh-sess-1');
  assert.equal(result.reason, 'completed');
  assert.equal(result.steps, 2);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verified, false);
  assert.deepEqual({ ...result.usage }, {
    inputTokens: 13, outputTokens: 9, totalTokens: 22,
    cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 0,
  });
  const types = events.map((e) => e.type);
  for (const expected of ['agent_session', 'agent_status', 'agent_thinking', 'agent_text', 'agent_tool_call', 'agent_tool_result']) {
    assert.ok(types.includes(expected), `missing event ${expected}`);
  }
  assert.ok(events.every((e) => e.agent === 'dsh'));
  const toolCall = events.find((e) => e.type === 'agent_tool_call');
  assert.equal(toolCall.tool, 'fs_list');
  assert.match(JSON.stringify(toolCall.input), /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(toolCall.input), /supersecretvalue/);
  const textEvent = events.find((e) => e.type === 'agent_text');
  assert.equal(textEvent.text, 'working on it');
  const cap = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(cap.stdin, 'hello dsh');
  assert.deepEqual(cap.argv, adapter.buildArgs({ sessionId: null }));
  assert.ok(cap.argv.includes('--profile') && cap.argv.includes('headless'));
  assert.ok(cap.argv.includes('--approval-policy') && cap.argv.includes('never'));
  assert.equal(cap.argv[cap.argv.length - 1], '-');
  assert.ok(samePath(cap.cwd, workspace), `cwd mismatch: ${cap.cwd} vs ${workspace}`);
});

test('dsh adapter: session id is forwarded for continuation', async (t) => {
  const base = makeTmp('sess');
  t.after(() => rmWithRetry(base));
  const capture = path.join(base, 'capture.json');
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('ok', capture) });
  const result = await adapter.run({ input: 'continue', sessionId: 'prev-session-42' });
  assert.equal(result.status, 'completed');
  const cap = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(cap.argv[cap.argv.indexOf('--session-id') + 1], 'prev-session-42');
});

test('dsh adapter: error event fails the run and redacts secrets', async (t) => {
  const base = makeTmp('err');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('errorevent') });
  const events = [];
  const result = await adapter.run({ input: 'trigger error', onEvent: (e) => events.push(e) });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /boom from fake/);
  assert.match(result.error, /\[REDACTED\]/);
  assert.doesNotMatch(result.error, /supersecretvalue/);
  assert.ok(events.some((e) => e.type === 'agent_error'));
});

test('dsh adapter: non-zero exit surfaces the dsh stderr line', async (t) => {
  const base = makeTmp('exit');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('exitfail') });
  const result = await adapter.run({ input: 'fail please' });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 3);
  assert.match(result.error, /^dsh: E_AUTH/);
  assert.doesNotMatch(result.error, /sk-abcdefgh12345678/);
  assert.match(result.error, /\[REDACTED\]/);
});

test('dsh adapter: exit 0 without final is a failure', async (t) => {
  const base = makeTmp('nofinal');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('nofinal') });
  const result = await adapter.run({ input: 'no final' });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.error, 'dsh 没有返回 final 事件');
  assert.equal(result.summary, 'partial only');
});

test('dsh adapter: final text is redacted and truncated', async (t) => {
  const base = makeTmp('secret');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const secretAdapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('secret') });
  const secretResult = await secretAdapter.run({ input: 'secrets' });
  assert.equal(secretResult.status, 'completed');
  assert.match(secretResult.summary, /\[REDACTED\]/);
  assert.doesNotMatch(secretResult.summary, /sk-abcdefgh12345678/);
  assert.doesNotMatch(secretResult.summary, /abcdefgh12345678/);
  assert.doesNotMatch(secretResult.summary, /hunter2secret/);
  const longAdapter = new DshAdapter({ config: { command: wrapper, maxOutputChars: 40 }, env: fakeEnv('long') });
  const longResult = await longAdapter.run({ input: 'long text' });
  assert.equal(longResult.status, 'completed');
  assert.equal(longResult.truncated, true);
  assert.ok(longResult.summary.startsWith('x'.repeat(40)));
  assert.ok(longResult.summary.endsWith('…[truncated]'));
  assert.equal(longResult.summary.length, 40 + '\n…[truncated]'.length);
});

test('dsh adapter: malformed NDJSON lines are ignored', async (t) => {
  const base = makeTmp('badline');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('badline') });
  const result = await adapter.run({ input: 'bad line' });
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, 'ok after bad line');
  assert.equal(result.sessionId, 'dsh-sess-bad');
});

test('dsh adapter: missing command and disabled adapter reject with hints', async () => {
  const missing = new DshAdapter({ config: { command: 'dsh-missing-cmd-xyz' }, env: { PATH: '' } });
  await assert.rejects(() => missing.run({ input: 'hello' }), /无法启动 dsh 适配器：未找到命令 "dsh-missing-cmd-xyz"/);
  const disabled = new DshAdapter({ config: { enabled: false }, env: {} });
  await assert.rejects(() => disabled.run({ input: 'hello' }), /dsh 适配器已禁用/);
  await assert.rejects(() => new DshAdapter({ config: {}, env: {} }).run({ input: '   ' }), /需要非空的 input/);
});

test('dsh adapter: timeout kills the child and returns failed', async (t) => {
  const base = makeTmp('timeout');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper, timeoutMs: 400 }, env: fakeEnv('hang') });
  const started = Date.now();
  const result = await adapter.run({ input: 'hang forever' });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'dsh 运行超时（400ms）');
  assert.ok(result.exitCode === null || result.exitCode !== 0, `unexpected exitCode ${result.exitCode}`);
  assert.ok(elapsed < 8000, `timeout took too long: ${elapsed}ms`);
});

test('dsh adapter: AbortSignal cancels a running child', async (t) => {
  const base = makeTmp('abort');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper, timeoutMs: 30000 }, env: fakeEnv('hang') });
  const controller = new AbortController();
  const running = adapter.run({ input: 'cancel me', signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  const result = await running;
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'dsh 运行已取消');
});

test('dsh adapter: pre-aborted signal fails without spawning', async (t) => {
  const base = makeTmp('preabort');
  const capture = path.join(base, 'capture.json');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const adapter = new DshAdapter({ config: { command: wrapper }, env: fakeEnv('ok', capture) });
  const controller = new AbortController();
  controller.abort();
  const result = await adapter.run({ input: 'never runs', sessionId: 'sess-pre', signal: controller.signal });
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'dsh 运行已取消');
  assert.equal(result.sessionId, 'sess-pre');
  assert.equal(fs.existsSync(capture), false);
});

// ---------------------------------------------------------------------------
// Registry + listAgents
// ---------------------------------------------------------------------------

test('AgentAdapterRegistry validates registrations', () => {
  const registry = new AgentAdapterRegistry();
  const adapter = { id: 'custom', run() {}, describe() { return { id: 'custom' }; } };
  registry.register(adapter);
  assert.equal(registry.has('CUSTOM'), true);
  assert.equal(registry.get('custom'), adapter);
  assert.deepEqual(registry.ids(), ['custom']);
  assert.equal(registry.list().length, 1);
  assert.throws(() => registry.register(adapter), /已注册/);
  assert.throws(() => registry.register({ id: 'Bad Id', run() {} }), /id 非法/);
  assert.throws(() => registry.register({ id: 'no-run' }), /缺少 run\(\)/);
  assert.throws(() => registry.register(null), /必须是对象/);
});

test('listAgents includes internal spa and external dsh', async (t) => {
  const base = makeTmp('list');
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const config = { agents: { dsh: { command: wrapper } } };
  const agents = await listAgents({ config, env: { PATH: '' } });
  assert.equal(agents.length, 2);
  const spa = agents.find((a) => a.id === 'spa');
  assert.equal(spa.kind, 'internal');
  assert.equal(spa.available, true);
  const dsh = agents.find((a) => a.id === 'dsh');
  assert.equal(dsh.kind, 'external-cli');
  assert.equal(dsh.available, true);
  assert.ok(samePath(dsh.resolvedPath, wrapper));
  const registry = createAgentRegistry({ config, env: { PATH: '' } });
  assert.equal(registry.has('dsh'), true);
  assert.equal(registry.get('dsh').id, 'dsh');
});

// ---------------------------------------------------------------------------
// delegateTask with an external adapter
// ---------------------------------------------------------------------------

test('delegateTask with agent=dsh returns normalized result without SPA session', async (t) => {
  const base = makeTmp('deleg');
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => rmWithRetry(base));
  const capture = path.join(base, 'capture.json');
  const { wrapper } = makeFakeDsh(base);
  const env = fakeEnv('ok', capture);
  const config = { agents: { dsh: { command: wrapper } } };
  const adapterRegistry = createAgentRegistry({ config, env });
  const parentAgent = { config, workspace };
  const events = [];
  const result = await delegateTask({
    parentAgent, input: 'normalize me', agent: 'DSH', adapterRegistry,
    onEvent: (e) => events.push(e),
  });
  assert.equal(result.adapter, 'dsh');
  assert.equal(result.workerSessionId, null);
  assert.equal(result.workerTaskId, null);
  assert.equal(result.summary, 'final answer from fake dsh');
  assert.equal(result.truncated, false);
  assert.equal(result.status, 'completed');
  assert.equal(result.sessionId, 'dsh-sess-1');
  assert.equal(result.steps, 2);
  assert.equal(result.usage.totalTokens, 22);
  assert.equal(result.verified, false);
  assert.equal(result.exitCode, 0);
  assert.ok(events.some((e) => e.type === 'agent_text'));
  const cap1 = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(cap1.stdin, 'normalize me');
  assert.ok(samePath(cap1.cwd, workspace));
  const result2 = await delegateTask({
    parentAgent, input: 'again', agent: 'dsh',
    agentOptions: { sessionId: 'prev-session-42' }, adapterRegistry,
  });
  assert.equal(result2.status, 'completed');
  const cap2 = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(cap2.argv[cap2.argv.indexOf('--session-id') + 1], 'prev-session-42');
});

test('delegateTask rejects unknown adapters and empty input', async () => {
  const base = makeTmp('unknown');
  const adapterRegistry = new AgentAdapterRegistry();
  const parentAgent = { config: {}, workspace: base };
  await assert.rejects(
    () => delegateTask({ parentAgent, input: 'hello', agent: 'nope', adapterRegistry }),
    /未知的 agent 适配器 "nope"（可用：spa）/,
  );
  await assert.rejects(
    () => delegateTask({ parentAgent, input: '   ', agent: 'dsh', adapterRegistry }),
    /requires non-empty input/,
  );
});

// ---------------------------------------------------------------------------
// delegated_run shared tool registration
// ---------------------------------------------------------------------------

test('delegated_run tool exposes agent/session_id and forwards options', async () => {
  const calls = [];
  const holder = { registered: null };
  const capturingRegistry = { register(tool) { holder.registered = tool; } };
  const config = { provider: 'mock', agents: { default: 'spa' } };
  const agentRegistry = new AgentAdapterRegistry();
  agentRegistry.register({ id: 'dsh', run: async () => ({}), describe: async () => ({ id: 'dsh' }) });
  registerDelegatedRunTool({
    registry: capturingRegistry,
    config,
    memory: null,
    delegateTaskFn: async (opts) => { calls.push(opts); return { adapter: opts.agent, summary: 'ok' }; },
    agentRegistry,
  });
  const tool = holder.registered;
  assert.equal(tool.name, DELEGATED_RUN_TOOL);
  assert.equal(tool.risk, 'exec');
  assert.deepEqual(tool.parameters.required, ['input']);
  for (const key of ['input', 'allowed_tools', 'max_steps', 'agent', 'session_id']) {
    assert.ok(tool.parameters.properties[key], `missing parameter ${key}`);
  }
  const parentAgent = { config, workspace: os.tmpdir(), provider: null };
  const out = await tool.handler(
    { input: 'hi', agent: 'DSH', session_id: 'sess-9', allowed_tools: ['read_file', 42], max_steps: 2.6 },
    { parentAgent, sessionId: 'parent-sess' },
  );
  assert.equal(JSON.parse(out).adapter, 'dsh');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, 'dsh');
  assert.equal(calls[0].parentSessionId, 'parent-sess');
  assert.deepEqual(calls[0].agentOptions, { sessionId: 'sess-9', maxSteps: 3 });
  assert.deepEqual(calls[0].allowedTools, ['read_file']);
  assert.equal(calls[0].maxSteps, 3);
  assert.equal(calls[0].adapterRegistry, agentRegistry);
  await tool.handler({ input: 'again' }, { parentAgent });
  assert.equal(calls[1].agent, 'spa');
  assert.equal(calls[1].agentOptions, null);
  await assert.rejects(() => tool.handler({ input: '   ' }, { parentAgent }), /input 不能为空/);
  await assert.rejects(() => tool.handler({ input: 'x', agent: 'BAD AGENT' }, { parentAgent }), /agent 名称非法/);
  await assert.rejects(() => tool.handler({ input: 'x', agent: 'spa', session_id: 's1' }, { parentAgent }), /session_id 仅适用于外部 Agent 适配器/);
  await assert.rejects(() => tool.handler({ input: 'x', agent: 'nope' }, { parentAgent }), /未知的 agent 适配器 "nope"/);
  await assert.rejects(() => tool.handler({ input: 'x', agent: 'dsh', session_id: 123 }, { parentAgent }), /session_id 必须是字符串/);
  await assert.rejects(
    () => tool.handler({ input: 'x', agent: 'dsh', session_id: 'bad' + String.fromCharCode(0) + 'id' }, { parentAgent }),
    /session_id 非法/,
  );
});

// ---------------------------------------------------------------------------
// HTTP server: GET /api/agents + delegated_run schema
// ---------------------------------------------------------------------------

test('server: GET /api/agents lists spa and dsh; /api/tools exposes delegated_run agent params', async (t) => {
  const base = makeTmp('srv');
  const home = path.join(base, 'home');
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const { wrapper } = makeFakeDsh(base);
  const llm = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => llm.listen(0, '127.0.0.1', resolve));
  const llmUrl = `http://127.0.0.1:${llm.address().port}`;
  const config = {
    provider: 'mock',
    providers: { mock: { type: 'openai-compatible', baseUrl: `${llmUrl}/v1`, model: 'mock-1', apiKey: '' } },
    embedding: { provider: 'hashed' },
    memory: { autoExtract: false },
    tools: { approval: 'ask' },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
    agents: { dsh: { command: wrapper } },
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  const app = await startServer({ home, port: 0, silent: true, approvalTimeoutMs: 8000 });
  t.after(async () => {
    try { await app.close(); } catch { /* ignore */ }
    try { llm.closeAllConnections?.(); llm.close(); } catch { /* ignore */ }
    await rmWithRetry(base);
  });
  const res = await fetch(app.url + '/api/agents', { signal: AbortSignal.timeout(10000) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.agents));
  const spa = body.agents.find((a) => a.id === 'spa');
  assert.ok(spa, 'spa agent should be listed');
  assert.equal(spa.kind, 'internal');
  assert.equal(spa.available, true);
  const dsh = body.agents.find((a) => a.id === 'dsh');
  assert.ok(dsh, 'dsh agent should be listed');
  assert.equal(dsh.kind, 'external-cli');
  assert.equal(dsh.available, true);
  assert.equal(dsh.profile, 'headless');
  assert.equal(dsh.permissionMode, 'read-only');
  assert.equal(dsh.approvalPolicy, 'never');
  assert.ok(dsh.resolvedPath);
  const toolsRes = await fetch(app.url + '/api/tools', { signal: AbortSignal.timeout(10000) });
  assert.equal(toolsRes.status, 200);
  const toolsBody = await toolsRes.json();
  const dr = toolsBody.tools.find((x) => x.name === 'delegated_run');
  assert.ok(dr, 'delegated_run should be registered');
  assert.equal(dr.risk, 'exec');
  for (const key of ['input', 'allowed_tools', 'max_steps', 'agent', 'session_id']) {
    assert.ok(dr.parameters.properties[key], `delegated_run should expose ${key}`);
  }
});

// ---------------------------------------------------------------------------
// CLI: spa agents
// ---------------------------------------------------------------------------

test('cli: spa agents lists built-in spa and external dsh', async (t) => {
  const base = makeTmp('cli');
  const home = path.join(base, 'home');
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => rmWithRetry(base));
  const { wrapper } = makeFakeDsh(base);
  const writeConfig = (dsh) => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      provider: 'mock',
      providers: { mock: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: '' } },
      embedding: { provider: 'hashed' },
      memory: { autoExtract: false },
      tools: { approval: 'ask' },
      agent: { workspace },
      agents: { dsh },
    }, null, 2));
  };
  writeConfig({ command: wrapper });
  const ok = await runCli(['agents'], { home });
  assert.equal(ok.code, 0, `stdout:\n${ok.stdout}\nstderr:\n${ok.stderr}`);
  assert.match(ok.stdout, /SPA 内置 Worker/);
  assert.match(ok.stdout, /DSH \(DeepSeek Harness\) CLI/);
  assert.match(ok.stdout, /read-only/);
  assert.match(ok.stdout, /可用/);
  writeConfig({ command: 'dsh-missing-cmd-xyz' });
  const missing = await runCli(['agents'], { home });
  assert.equal(missing.code, 0, `stdout:\n${missing.stdout}\nstderr:\n${missing.stderr}`);
  assert.match(missing.stdout, /不可用/);
  assert.match(missing.stdout, /未找到命令/);
  const help = await runCli(['--help'], { home });
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /spa agents/);
});
