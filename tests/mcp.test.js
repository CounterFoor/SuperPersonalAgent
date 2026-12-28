import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient, McpManager } from '../src/mcp/client.js';

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-mcp-server.mjs');
const FLOOD_FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/mcp-flood-server.mjs');
const MAX_STDOUT_BUFFER = 4 * 1024 * 1024;

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClient(overrides = {}) {
  return new McpClient({
    name: 'fake',
    command: process.execPath,
    args: [FIXTURE],
    ...overrides,
  });
}

class StubRegistry {
  constructor() {
    this.tools = new Map();
  }
  has(name) {
    return this.tools.has(name);
  }
  get(name) {
    return this.tools.get(name);
  }
  register(def) {
    this.tools.set(def.name, def);
  }
  registerMany(defs) {
    for (const def of defs) this.register(def);
  }
  async execute(name, args = {}) {
    const def = this.tools.get(name);
    if (!def) throw new Error(`Unknown tool: ${name}`);
    return def.handler(args, {});
  }
}

test('McpClient connect, listTools and callTool', async (t) => {
  const dir = createTempDir(t);
  const logPath = path.join(dir, 'stdin.log');
  const client = makeClient({ env: { FAKE_MCP_LOG: logPath } });
  t.after(() => client.close());

  const init = await client.connect();
  assert.equal(init.protocolVersion, '2024-11-05');
  assert.equal(client.protocolVersion, '2024-11-05');
  assert.equal(client.isConnected, true);

  // Handshake tolerates server-negotiated protocol versions.
  const negotiated = makeClient({ env: { FAKE_MCP_PROTOCOL_VERSION: '2025-03-26' } });
  t.after(() => negotiated.close());
  assert.equal((await negotiated.connect()).protocolVersion, '2025-03-26');
  assert.equal(negotiated.protocolVersion, '2025-03-26');

  const tools = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name), ['echo', 'fail']);
  assert.equal(tools[0].inputSchema.type, 'object');

  const res = await client.callTool('echo', { text: 'hello spa' });
  assert.equal(res.isError, false);
  assert.equal(res.text, 'hello spa');
  assert.deepEqual(res.content, [{ type: 'text', text: 'hello spa' }]);
  assert.equal(res.raw.isError, false);

  // Wait briefly for the notification to be flushed to the log file.
  await new Promise((r) => setTimeout(r, 50));
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].method, 'initialize');
  assert.equal(lines[1].method, 'notifications/initialized');
  assert.equal(lines[1].id, undefined);
});

test('callTool isError and text extraction of text/image/resource', async (t) => {
  const client = makeClient();
  t.after(() => client.close());
  await client.connect();

  const failed = await client.callTool('fail', {});
  assert.equal(failed.isError, true);
  assert.equal(failed.text, 'intentional failure');

  const mixed = await client.callTool('echo', { text: 'ignored', mode: 'mixed' });
  assert.equal(mixed.isError, false);
  assert.match(mixed.text, /first text/);
  assert.match(mixed.text, /\[image: image\/png, 8 base64 chars\]/);
  assert.match(mixed.text, /"uri":"file:\/\/\/demo.txt"/);
  assert.match(mixed.text, /second text/);
});

test('listTools follows nextCursor pagination', async (t) => {
  const client = makeClient({ env: { FAKE_MCP_PAGED: '1' } });
  t.after(() => client.close());
  await client.connect();
  const tools = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name), ['echo', 'fail']);
});

test('server ping and unknown request are answered with JSON-RPC semantics', async (t) => {
  const client = makeClient();
  t.after(() => client.close());
  await client.connect();

  const ping = await client.callTool('probe_ping', {});
  assert.equal(ping.isError, false);
  assert.match(ping.text, /ping reply: \{\}/);

  const unknown = await client.callTool('probe_unknown', {});
  assert.equal(unknown.isError, false);
  assert.match(unknown.text, /unknown error code: -32601/);
});

test('pending requests reject on child exit with stderr tail, and on timeout', async (t) => {
  const crashed = makeClient({ env: { FAKE_MCP_CRASH_ON_ECHO: '1' } });
  t.after(() => crashed.close());
  await crashed.connect();
  await assert.rejects(
    () => crashed.callTool('echo', { text: 'boom' }),
    /fatal crash marker/,
  );

  const slow = makeClient({ timeoutMs: 200, env: { FAKE_MCP_SLOW_CALL: '1' } });
  t.after(() => slow.close());
  await slow.connect();
  await assert.rejects(
    () => slow.callTool('echo', { text: 'slow' }),
    /timed out after 200ms/,
  );
});

test('McpManager names tools, isolates bad commands, and attaches to a registry', async (t) => {
  const dir = createTempDir(t);
  const manager = new McpManager({
    servers: {
      'my server/v1!': {
        command: process.execPath,
        args: [FIXTURE],
        env: { FAKE_MCP_LOG: path.join(dir, 'manager.log') },
      },
      'broken-server': { command: 'spa-nonexistent-mcp-binary-xyz', args: [] },
    },
    timeoutMs: 5000,
  });
  t.after(() => manager.closeAll());

  await manager.connectAll();
  assert.ok(manager.errors['broken-server']);
  assert.equal(typeof manager.errors['broken-server'], 'string');
  assert.ok(JSON.stringify(manager.errors).includes('broken-server'));
  assert.equal(manager.servers['broken-server'], undefined);
  assert.ok(manager.servers['my server/v1!']?.isConnected);

  const defs = manager.getToolDefs();
  assert.equal(defs.length, 2);
  for (const def of defs) {
    assert.match(def.name, /^mcp__my_server_v1_/);
    assert.match(def.name, /^[A-Za-z0-9_-]+$/);
    assert.ok(def.name.length <= 64);
    assert.equal(def.risk, 'network');
    assert.equal(def.source, 'mcp');
    assert.equal(def.parameters.type, 'object');
  }
  const echoName = defs.find((d) => d.name.endsWith('__echo')).name;
  const failName = defs.find((d) => d.name.endsWith('__fail')).name;

  const registry = new StubRegistry();
  // Collision is skipped unless override is true.
  registry.register({ name: echoName, description: 'pre-existing', parameters: {}, handler: async () => 'original' });
  const registered = manager.attach(registry, { override: false });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, failName);
  assert.equal(await registry.execute(echoName, {}), 'original');
  await assert.rejects(() => registry.execute(failName, {}), /intentional failure/);

  manager.attach(registry, { override: true });
  assert.equal(await registry.execute(echoName, { text: 'via manager' }), 'via manager');
});

test('manager tool name sanitization stays within 64 characters', async (t) => {
  const longName = 'x'.repeat(80);
  const manager = new McpManager({
    servers: { [longName]: { command: process.execPath, args: [FIXTURE] } },
  });
  t.after(() => manager.closeAll());
  await manager.connectAll();
  const defs = manager.getToolDefs();
  assert.ok(defs.length > 0);
  for (const def of defs) {
    assert.match(def.name, /^[A-Za-z0-9_-]+$/);
    assert.ok(def.name.length <= 64);
  }
});

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

test('close and closeAll are idempotent and terminate child processes', async (t) => {
  const client = makeClient();
  await client.connect();
  const child = client.child;
  assert.equal(hasExited(child), false);
  await client.close();
  await client.close();
  assert.equal(hasExited(child), true);
  assert.equal(client.isConnected, false);

  const manager = new McpManager({ servers: { a: { command: process.execPath, args: [FIXTURE] } } });
  await manager.connectAll();
  const managerChild = manager.servers.a.child;
  await manager.closeAll();
  await manager.closeAll();
  assert.equal(hasExited(managerChild), true);
});

test('Windows .cmd server spawns and closes cleanly', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = createTempDir(t);
  const cmdPath = path.join(dir, 'run-mcp.cmd');
  const logPath = path.join(dir, 'cmd.log');
  fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${FIXTURE}"\r\n`, 'utf8');
  const client = makeClient({
    name: 'cmd-server',
    command: cmdPath,
    env: { FAKE_MCP_LOG: logPath },
    timeoutMs: 10000,
  });
  t.after(() => client.close());
  await client.connect();
  const res = await client.callTool('echo', { text: 'windows cmd' });
  assert.equal(res.text, 'windows cmd');
  await client.close();
  assert.ok(fs.existsSync(logPath));
});

test('stdout flood without newlines is bounded, rejects promptly and kills child', async (t) => {
  const client = new McpClient({
    name: 'flood',
    command: process.execPath,
    args: [FLOOD_FIXTURE],
    env: { MCP_FLOOD_ON_CALL: '1' },
    timeoutMs: 10000,
  });
  t.after(() => client.close());
  await client.connect();
  const child = client.child;

  await assert.rejects(() => client.callTool('flood', {}), (err) => {
    assert.match(err.message, /stdout buffer limit/);
    assert.match(err.message, /truncated/);
    return true;
  });
  assert.ok(client._stdoutBuffer.length <= MAX_STDOUT_BUFFER, 'stdout buffer stayed bounded');
  await client._waitForExit(child, 2000);
  assert.equal(hasExited(child), true, 'flooding child was terminated');
  await assert.rejects(() => client.listTools(), /stdout buffer limit/);
});

test('stderr secrets are redacted and truncated in McpError and manager.errors', async (t) => {
  const client = new McpClient({
    name: 'secret',
    command: process.execPath,
    args: [FLOOD_FIXTURE],
    env: { MCP_SECRET_STDERR_ON_CALL: '1' },
    timeoutMs: 10000,
  });
  t.after(() => client.close());
  await client.connect();
  await assert.rejects(() => client.callTool('flood', {}), (err) => {
    assert.match(err.message, /\[REDACTED\]/);
    assert.ok(!err.message.includes('sk-live-secret-ABCDEF123456'));
    assert.ok(!err.message.includes('super-secret-9988'));
    assert.ok(!err.message.includes('tok-777888'));
    assert.ok(!err.stderr.includes('sk-live-secret-ABCDEF123456'));
    assert.ok(err.stderr.length <= 1000);
    return true;
  });

  const longClient = new McpClient({
    name: 'long-secret',
    command: process.execPath,
    args: [FLOOD_FIXTURE],
    env: { MCP_SECRET_STDERR_ON_CALL: '1', MCP_LONG_STDERR: '1' },
    timeoutMs: 10000,
  });
  t.after(() => longClient.close());
  await longClient.connect();
  await assert.rejects(() => longClient.callTool('flood', {}), (err) => {
    assert.match(err.message, /truncated/);
    assert.ok(!err.message.includes('sk-live-secret-ABCDEF123456'));
    assert.ok(err.stderr.length <= 1000);
    assert.ok(err.message.length <= 2000);
    return true;
  });

  const manager = new McpManager({
    servers: {
      secret: {
        command: process.execPath,
        args: [FLOOD_FIXTURE],
        env: { MCP_SECRET_STDERR_ON_INIT: '1' },
      },
    },
    timeoutMs: 10000,
  });
  t.after(() => manager.closeAll());
  await manager.connectAll();
  const msg = manager.errors.secret;
  assert.ok(msg);
  assert.match(msg, /\[REDACTED\]/);
  assert.ok(!msg.includes('sk-live-secret-ABCDEF123456'));
  assert.ok(!msg.includes('super-secret-9988'));
  assert.ok(msg.length <= 1000);
});
