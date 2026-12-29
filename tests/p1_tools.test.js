import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToolRegistry, createBuiltinTools } from '../src/tools/index.js';
import { JobManager } from '../src/tools/jobs.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 12000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    // eslint-disable-next-line no-await-in-loop
    await sleep(intervalMs);
  }
}

function makeMemory(overrides = {}) {
  const auditEntries = [];
  const profileCalls = [];
  return {
    auditEntries,
    profileCalls,
    audit(entry) { auditEntries.push(entry); },
    async profilePatch(patch) {
      profileCalls.push(patch);
      return {
        block: patch.block || 'human',
        updated: Object.keys(patch.set || {}),
        removed: [...(patch.remove || [])],
      };
    },
    ...overrides,
  };
}

async function setup(t, toolsConfig = {}, { jobManager = null } = {}) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'spa-p1-tools-'));
  const memory = makeMemory();
  const config = {
    tools: {
      approval: 'allow',
      timeoutMs: 15000,
      maxOutputChars: 20000,
      ...toolsConfig,
    },
  };
  const registry = new ToolRegistry({ config, workspace, memory, jobManager });
  registry.registerMany(createBuiltinTools({ workspace, memory, config, jobManager }));
  t.after(async () => {
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { workspace, memory, config, registry };
}

function registerEcho(registry, name = 'echo_tool', options = {}) {
  const state = { calls: 0 };
  registry.register({
    name,
    description: 'test echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    risk: 'read',
    source: 'test',
    handler: async (args) => {
      state.calls++;
      return args.text ?? 'ok';
    },
    ...options,
  });
  return state;
}

function nodeInline(script) {
  if (process.platform === 'win32') {
    return `& "${process.execPath}" -e "${script.replace(/"/g, '\\"')}"`;
  }
  const exe = process.execPath.replace(/'/g, "'\\''");
  return `'${exe}' -e "${script.replace(/"/g, '\\"')}"`;
}

function nodeScript(scriptPath, args = []) {
  if (process.platform === 'win32') {
    return `& "${process.execPath}" "${scriptPath}" ${args.map((a) => `"${a}"`).join(' ')}`.trim();
  }
  const exe = process.execPath.replace(/'/g, "'\\''");
  return `'${exe}' '${scriptPath}' ${args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ')}`.trim();
}

const SLEEP_LONG = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30';

test('builtin tools: 21 tools with parallelSafe flags and risks', async (t) => {
  const { registry } = await setup(t);
  assert.equal(registry.names().length, 21);
  for (const name of ['profile_patch', 'job_output', 'job_list', 'job_kill']) {
    assert.equal(registry.has(name), true, `${name} should be registered`);
  }
  assert.equal(registry.get('profile_patch').risk, 'write');
  assert.equal(registry.get('job_output').risk, 'read');
  assert.equal(registry.get('job_list').risk, 'read');
  assert.equal(registry.get('job_kill').risk, 'exec');

  const expectedParallelSafe = {
    fs_read: true,
    fs_write: false,
    fs_list: true,
    fs_search: true,
    shell_exec: false,
    http_fetch: false,
    time_now: true,
    clipboard_read: false,
    clipboard_write: false,
    memory_search: true,
    memory_remember: false,
    memory_forget: false,
    skill_list: true,
    skill_load: false,
    profile_set: false,
    profile_get: true,
    ingest_path: false,
    profile_patch: false,
    job_output: true,
    job_list: true,
    job_kill: false,
  };
  for (const [name, flag] of Object.entries(expectedParallelSafe)) {
    assert.equal(registry.get(name)?.parallelSafe, flag, `${name} parallelSafe`);
  }

  const list = registry.list();
  assert.equal(list.length, 21);
  assert.ok(list.every((item) => typeof item.parallelSafe === 'boolean'));
  assert.equal(list.find((item) => item.name === 'skill_load').parallelSafe, false);
  assert.equal(list.find((item) => item.name === 'fs_read').parallelSafe, true);

  const schemas = registry.schemas();
  assert.equal(schemas.length, 21);
  assert.ok(schemas.every((item) => !('parallelSafe' in item)));
});

test('registry parallelSafe defaults and explicit overrides', async (t) => {
  const { registry } = await setup(t);
  registry.register({
    name: 'custom_read', description: 'r', parameters: { type: 'object', properties: {} },
    risk: 'read', handler: async () => 'ok',
  });
  registry.register({
    name: 'custom_write', description: 'w', parameters: { type: 'object', properties: {} },
    risk: 'write', handler: async () => 'ok',
  });
  registry.register({
    name: 'skill_load', description: 's', parameters: { type: 'object', properties: {} },
    risk: 'read', handler: async () => 'ok',
  });
  registry.register({
    name: 'read_not_parallel', description: 'r', parameters: { type: 'object', properties: {} },
    risk: 'read', parallelSafe: false, handler: async () => 'ok',
  });
  registry.register({
    name: 'write_but_parallel', description: 'w', parameters: { type: 'object', properties: {} },
    risk: 'write', parallelSafe: true, handler: async () => 'ok',
  });

  assert.equal(registry.get('custom_read').parallelSafe, true);
  assert.equal(registry.get('custom_write').parallelSafe, false);
  assert.equal(registry.get('skill_load').parallelSafe, false);
  assert.equal(registry.get('read_not_parallel').parallelSafe, false);
  assert.equal(registry.get('write_but_parallel').parallelSafe, true);

  const list = registry.list();
  assert.equal(list.find((item) => item.name === 'custom_read').parallelSafe, true);
  assert.equal(list.find((item) => item.name === 'write_but_parallel').parallelSafe, true);
});

test('denyRules: string names, shell command regex, object rules, invalid regex', async (t) => {
  // String exact tool name denies without running the handler.
  {
    const { registry } = await setup(t, { denyRules: ['echo_tool'] });
    const echo = registerEcho(registry);
    const res = await registry.execute('echo_tool', { text: 'hi' });
    assert.equal(res.ok, false);
    assert.match(res.error, /denied by policy|deny rule/);
    assert.equal(echo.calls, 0);
    assert.ok(Array.isArray(res.meta.hooks?.pre));
    assert.ok(res.meta.hooks.pre.some((h) => h.kind === 'denyRule'));
  }

  // String rule for shell_exec is a regex against the command.
  {
    const { registry } = await setup(t, { denyRules: ['curl\\s+http'] });
    const res = await registry.execute('shell_exec', { command: 'echo curl http://example.com' });
    assert.equal(res.ok, false);
    assert.match(res.error, /denied by policy|deny rule/);
    // A normal command still works.
    const ok = await registry.execute('shell_exec', { command: process.platform === 'win32' ? 'Write-Output fine' : 'echo fine' });
    assert.equal(ok.ok, true, ok.error);
  }

  // Object rule with wildcard tool matches JSON.stringify(args) with flags.
  {
    const { registry } = await setup(t, {
      denyRules: [{ id: 'no-secret', tool: '*', pattern: 'secret-token', flags: 'i' }],
    });
    const echo = registerEcho(registry);
    const denied = await registry.execute('echo_tool', { text: 'my Secret-Token here' });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /denied by policy|deny rule/);
    assert.equal(echo.calls, 0);
    const allowed = await registry.execute('echo_tool', { text: 'plain' });
    assert.equal(allowed.ok, true, allowed.error);
    assert.equal(echo.calls, 1);
  }

  // Object rule with tool only (no pattern) denies all calls to that tool.
  {
    const { registry } = await setup(t, { denyRules: [{ id: 'no-write', tool: 'fs_write' }] });
    const res = await registry.execute('fs_write', { path: 'x.txt', content: 'x' });
    assert.equal(res.ok, false);
    assert.match(res.error, /denied by policy|deny rule/);
  }

  // Object rule for shell_exec matches the command.
  {
    const { registry } = await setup(t, {
      denyRules: [{ id: 'no-rm', tool: 'shell_exec', pattern: 'rm\\s+-rf', flags: 'i' }],
    });
    const res = await registry.execute('shell_exec', { command: 'echo rm -rf /tmp/nothing' });
    assert.equal(res.ok, false);
    assert.match(res.error, /no-rm|deny rule/);
  }

  // Invalid regex in string and object rules never crashes and is reported in meta.
  {
    const { registry } = await setup(t, {
      denyRules: ['([', { id: 'bad-obj', tool: '*', pattern: '([' }],
    });
    const res = await registry.execute('shell_exec', { command: process.platform === 'win32' ? 'Write-Output ok' : 'echo ok' });
    assert.equal(res.ok, true, res.error);
    assert.ok(Array.isArray(res.meta.hooks?.warnings));
    assert.ok(res.meta.hooks.warnings.some((w) => /invalid regex/i.test(w)));
  }
});

test('preToolUse hooks: deny, ask forces approval, allow ignored, invalid regex', async (t) => {
  // Deny blocks the handler; non-matching call runs.
  {
    const { registry } = await setup(t, {
      hooks: { preToolUse: [{ id: 'no-danger', tool: 'echo_tool', match: 'danger', action: 'deny', reason: 'danger blocked' }] },
    });
    const echo = registerEcho(registry);
    const denied = await registry.execute('echo_tool', { text: 'danger zone' });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /preToolUse|danger blocked/);
    assert.equal(echo.calls, 0);
    assert.equal(denied.meta.hooks.pre[0].id, 'no-danger');

    const ok = await registry.execute('echo_tool', { text: 'safe' });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.output, 'safe');
    assert.equal(echo.calls, 1);
  }

  // ask forces approval even for a read tool in allow mode / allow list.
  {
    const { registry, memory } = await setup(t, {
      approval: 'allow',
      allow: ['echo_tool'],
      hooks: {
        preToolUse: [{ id: 'ask-secret', tool: 'echo_tool', match: 'secret', action: 'ask', reason: 'secret needs approval' }],
      },
    });
    const echo = registerEcho(registry);

    const seen = [];
    const denied = await registry.execute('echo_tool', { text: 'secret' }, {
      sessionId: 's-ask-1',
      onApproval: async (req) => { seen.push(req); return false; },
    });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /denied by user/);
    assert.equal(echo.calls, 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].tool, 'echo_tool');
    assert.equal(seen[0].risk, 'read');
    assert.equal(seen[0].forced, true);
    assert.equal(seen[0].reason, 'secret needs approval');
    const auditDeny = memory.auditEntries.at(-1);
    assert.equal(auditDeny.type, 'approval_decision');
    assert.equal(auditDeny.sessionId, 's-ask-1');
    assert.equal(auditDeny.data.decision, 'deny');
    assert.equal(auditDeny.data.mode, 'ask');
    assert.equal(auditDeny.data.tool, 'echo_tool');
    assert.equal(auditDeny.data.risk, 'read');

    const approved = await registry.execute('echo_tool', { text: 'secret' }, {
      sessionId: 's-ask-2',
      onApproval: async () => true,
    });
    assert.equal(approved.ok, true, approved.error);
    assert.equal(approved.output, 'secret');
    assert.equal(echo.calls, 1);
    const auditAllow = memory.auditEntries.at(-1);
    assert.equal(auditAllow.data.decision, 'allow');
    assert.equal(auditAllow.data.mode, 'ask');
    assert.equal(auditAllow.data.reason, 'user-approved');

    // No approver configured: forced ask is denied, never auto-allowed.
    const noApprover = await registry.execute('echo_tool', { text: 'secret' });
    assert.equal(noApprover.ok, false);
    assert.match(noApprover.error, /no approval handler configured/);
    assert.equal(echo.calls, 1);
  }

  // ask hook cannot loosen approval mode 'deny' or the deny list.
  {
    const { registry } = await setup(t, {
      approval: 'deny',
      hooks: { preToolUse: [{ id: 'ask-all', tool: '*', action: 'ask' }] },
    });
    const echo = registerEcho(registry);
    let approverCalls = 0;
    const res = await registry.execute('echo_tool', { text: 'x' }, {
      onApproval: async () => { approverCalls++; return true; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /approval mode: deny/);
    assert.equal(approverCalls, 0);

    const denyCfg = {
      approval: 'allow',
      deny: ['echo_tool'],
      hooks: { preToolUse: [{ id: 'ask-all', tool: '*', action: 'ask' }] },
    };
    const { registry: deniedRegistry } = await setup(t, denyCfg);
    registerEcho(deniedRegistry);
    const deniedByList = await deniedRegistry.execute('echo_tool', { text: 'x' }, {
      onApproval: async () => true,
    });
    assert.equal(deniedByList.ok, false);
    assert.match(deniedByList.error, /deny list/);
  }

  // 'allow' action is ignored and never loosens policy.
  {
    const { registry } = await setup(t, {
      approval: 'ask',
      hooks: { preToolUse: [{ id: 'bad-allow', tool: '*', action: 'allow' }] },
    });
    const write = await registry.execute('fs_write', { path: 'x.txt', content: 'x' });
    assert.equal(write.ok, false);
    assert.match(write.error, /denied/);
    assert.ok(write.meta.hooks?.warnings?.some((w) => /allow/.test(w)));
  }

  // Invalid regex in match is ignored with a warning; the tool still runs.
  {
    const { registry } = await setup(t, {
      hooks: { preToolUse: [{ id: 'bad-regex', tool: 'echo_tool', match: '([', action: 'deny' }] },
    });
    const echo = registerEcho(registry);
    const res = await registry.execute('echo_tool', { text: 'anything' });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.output, 'anything');
    assert.equal(echo.calls, 1);
    assert.ok(res.meta.hooks?.warnings?.some((w) => /invalid regex/i.test(w)));
  }
});

test('postToolUse hooks: deny rewrites result, flag appends meta.hookFlags', async (t) => {
  {
    const { registry } = await setup(t, {
      hooks: {
        postToolUse: [
          { id: 'flag-token', tool: 'echo_tool', match: 'token', action: 'flag', reason: 'contains token' },
          { id: 'deny-forbidden', tool: 'echo_tool', match: 'forbidden', action: 'deny', reason: 'leaked secret' },
        ],
      },
    });
    const echo = registerEcho(registry);

    const flagged = await registry.execute('echo_tool', { text: 'token-value' });
    assert.equal(flagged.ok, true, flagged.error);
    assert.equal(flagged.output, 'token-value');
    assert.ok(Array.isArray(flagged.meta.hookFlags));
    assert.ok(flagged.meta.hookFlags.some((f) => /flag-token/.test(f) && /contains token/.test(f)));
    assert.equal(flagged.meta.hooks.post[0].action, 'flag');

    const denied = await registry.execute('echo_tool', { text: 'forbidden-area' });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /^blocked by postToolUse hook: leaked secret$/);
    assert.equal('output' in denied, false);
    assert.equal(denied.meta.hooks.post[0].id, 'deny-forbidden');

    // Non-matching result is untouched.
    const plain = await registry.execute('echo_tool', { text: 'plain' });
    assert.equal(plain.ok, true, plain.error);
    assert.equal(plain.output, 'plain');
    assert.equal(plain.meta.hookFlags, undefined);
  }

  // Error output is matched too; flag is recorded on failures.
  {
    const { registry } = await setup(t, {
      hooks: {
        postToolUse: [{ id: 'flag-boom', tool: 'boom_tool', match: 'kaboom', action: 'flag', reason: 'saw failure' }],
      },
    });
    registry.register({
      name: 'boom_tool', description: 'boom', parameters: { type: 'object', properties: {} },
      risk: 'read', handler: async () => { throw new Error('kaboom'); },
    });
    const res = await registry.execute('boom_tool', {});
    assert.equal(res.ok, false);
    assert.equal(res.error, 'kaboom');
    assert.ok(res.meta.hookFlags.some((f) => /flag-boom/.test(f)));
  }

  // Invalid regex in a post hook is ignored and reported in meta.
  {
    const { registry } = await setup(t, {
      hooks: { postToolUse: [{ id: 'bad', tool: '*', match: '([', action: 'deny' }] },
    });
    const echo = registerEcho(registry);
    const res = await registry.execute('echo_tool', { text: 'still ok' });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.output, 'still ok');
    assert.ok(res.meta.hooks?.warnings?.some((w) => /invalid regex/i.test(w)));
  }
});

test('stop hooks: deny blocks with reasons, warn does not, invalid regex ignored', async (t) => {
  const { registry } = await setup(t, {
    hooks: {
      stop: [
        { id: 'no-badword', match: 'badword', action: 'deny', reason: 'do not mention badword' },
        { id: 'warn-word', match: 'warnword', action: 'warn', reason: 'careful with warnword' },
        { id: 'bad-regex', match: '([', action: 'deny', reason: 'should never fire' },
      ],
    },
  });

  const clean = registry.runStopHooks('all good here');
  assert.equal(clean.blocked, false);
  assert.deepEqual(clean.reasons, []);

  const blocked = registry.runStopHooks('this contains badword');
  assert.equal(blocked.blocked, true);
  assert.deepEqual(blocked.reasons, ['do not mention badword']);
  assert.ok(blocked.hits.some((h) => h.id === 'no-badword' && h.action === 'deny'));
  assert.ok(blocked.warnings.some((w) => /invalid regex/i.test(w)));

  const warned = registry.runStopHooks('only warnword here');
  assert.equal(warned.blocked, false);
  assert.deepEqual(warned.reasons, []);
  assert.ok(warned.hits.some((h) => h.id === 'warn-word' && h.action === 'warn'));

  // Registry without hooks config still answers safely.
  const { registry: plain } = await setup(t);
  const none = plain.runStopHooks('anything');
  assert.equal(none.blocked, false);
  assert.deepEqual(none.reasons, []);
});

test('approval_decision audit is written for allow and deny outcomes', async (t) => {
  const { registry, memory } = await setup(t, { approval: 'ask', deny: ['fs_list'] });

  // Read auto-allow.
  const read = await registry.execute('time_now', {}, { sessionId: 's-read' });
  assert.equal(read.ok, true, read.error);
  const readAudit = memory.auditEntries.at(-1);
  assert.deepEqual(readAudit, {
    sessionId: 's-read',
    type: 'approval_decision',
    data: { tool: 'time_now', risk: 'read', decision: 'allow', reason: 'auto:read', mode: 'ask' },
  });

  // Deny list wins over read and is audited.
  const listed = await registry.execute('fs_list', {}, { sessionId: 's-list' });
  assert.equal(listed.ok, false);
  const listAudit = memory.auditEntries.at(-1);
  assert.equal(listAudit.sessionId, 's-list');
  assert.equal(listAudit.type, 'approval_decision');
  assert.equal(listAudit.data.decision, 'deny');
  assert.match(listAudit.data.reason, /deny list/);
  assert.equal(listAudit.data.tool, 'fs_list');
  assert.equal(listAudit.data.risk, 'read');

  // User approves a write.
  const approved = await registry.execute('fs_write', { path: 'a.txt', content: 'a' }, {
    sessionId: 's-allow',
    onApproval: async () => true,
  });
  assert.equal(approved.ok, true, approved.error);
  const allowAudit = memory.auditEntries.at(-1);
  assert.equal(allowAudit.sessionId, 's-allow');
  assert.equal(allowAudit.data.tool, 'fs_write');
  assert.equal(allowAudit.data.risk, 'write');
  assert.equal(allowAudit.data.decision, 'allow');
  assert.equal(allowAudit.data.reason, 'user-approved');
  assert.equal(allowAudit.data.mode, 'ask');

  // User denies a write.
  const denied = await registry.execute('fs_write', { path: 'b.txt', content: 'b' }, {
    sessionId: 's-deny',
    onApproval: async () => false,
  });
  assert.equal(denied.ok, false);
  const denyAudit = memory.auditEntries.at(-1);
  assert.equal(denyAudit.sessionId, 's-deny');
  assert.equal(denyAudit.data.decision, 'deny');
  assert.match(denyAudit.data.reason, /denied by user/);

  // No approver configured is a deny with its own reason.
  const noHandler = await registry.execute('fs_write', { path: 'c.txt', content: 'c' }, { sessionId: 's-none' });
  assert.equal(noHandler.ok, false);
  const noneAudit = memory.auditEntries.at(-1);
  assert.equal(noneAudit.data.decision, 'deny');
  assert.match(noneAudit.data.reason, /no approval handler configured/);
});

test('audit failures do not break tool execution', async (t) => {
  const { workspace } = await setup(t);
  const memory = makeMemory({
    audit() { throw new Error('audit storage down'); },
  });
  const config = { tools: { approval: 'allow', timeoutMs: 10000 } };
  const registry = new ToolRegistry({ config, workspace, memory });
  registry.registerMany(createBuiltinTools({ workspace, memory, config }));
  const res = await registry.execute('time_now', {}, { sessionId: 's-' });
  assert.equal(res.ok, true, res.error);
});

test('profile_patch tool calls memory.profilePatch and validates args', async (t) => {
  const { registry, memory } = await setup(t);
  const res = await registry.execute('profile_patch', {
    block: 'persona',
    set: { tone: 'calm', language: 'zh' },
    remove: ['old_key'],
  });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(memory.profileCalls, [{
    block: 'persona',
    set: { tone: 'calm', language: 'zh' },
    remove: ['old_key'],
  }]);
  assert.deepEqual(JSON.parse(res.output), {
    block: 'persona',
    updated: ['tone', 'language'],
    removed: ['old_key'],
  });

  const badBlock = await registry.execute('profile_patch', { block: 'nope', set: { a: 'b' } });
  assert.equal(badBlock.ok, false);
  assert.match(badBlock.error, /must be one of/);

  const { workspace } = await setup(t);
  const noPatchMemory = makeMemory();
  delete noPatchMemory.profilePatch;
  const config = { tools: { approval: 'allow' } };
  const noPatchRegistry = new ToolRegistry({ config, workspace, memory: noPatchMemory });
  noPatchRegistry.registerMany(createBuiltinTools({ workspace, memory: noPatchMemory, config }));
  const err = await noPatchRegistry.execute('profile_patch', { set: { a: 'b' } });
  assert.equal(err.ok, false);
  assert.match(err.error, /profilePatch/);
});

test('JobManager: background lifecycle, output snapshot, list and truncation', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'spa-p1-jobs-'));
  const jm = new JobManager();
  t.after(async () => {
    jm.close();
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const created = jm.create({ command: nodeInline("console.log('hello-job')"), cwd: workspace, timeoutMs: 15000 });
  assert.equal(typeof created.jobId, 'string');
  assert.ok(created.jobId.length > 0);
  assert.equal(created.status, 'running');
  assert.equal(typeof created.pid, 'number');

  const done = await waitFor(() => {
    const out = jm.getOutput(created.jobId);
    return out && out.status !== 'running' ? out : null;
  });
  assert.equal(done.status, 'completed');
  assert.equal(done.exitCode, 0);
  assert.match(done.stdout, /hello-job/);
  assert.equal(done.stderr, '');
  assert.equal(done.truncated, false);
  assert.match(done.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(done.endedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(Object.keys(done).sort(), [
    'endedAt', 'exitCode', 'jobId', 'startedAt', 'status', 'stderr', 'stdout', 'truncated',
  ]);
  assert.equal(done.jobId, created.jobId);

  const listed = jm.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].jobId, created.jobId);
  assert.equal(listed[0].status, 'completed');
  assert.match(listed[0].command, /hello-job/);
  assert.equal(listed[0].cwd, workspace);

  assert.equal(jm.getOutput('missing-job'), null);
  assert.equal(jm.kill('missing-job'), null);

  // Output truncation at maxOutputBytes.
  const truncatedManager = new JobManager({ maxOutputBytes: 32 });
  t.after(() => truncatedManager.close());
  const big = truncatedManager.create({
    command: nodeInline("process.stdout.write('x'.repeat(500))"),
    cwd: workspace,
    timeoutMs: 15000,
  });
  const bigDone = await waitFor(() => {
    const out = truncatedManager.getOutput(big.jobId);
    return out && out.status !== 'running' ? out : null;
  });
  assert.equal(bigDone.status, 'completed');
  assert.equal(bigDone.truncated, true);
  assert.ok(bigDone.stdout.length <= 32);
  assert.equal(bigDone.stdout, 'x'.repeat(bigDone.stdout.length));
});

test('JobManager: failure status, timeout kill, maxJobs and retention cleanup', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'spa-p1-jobs2-'));
  const jm = new JobManager({ maxJobs: 2, retentionMs: 40 });
  t.after(async () => {
    jm.close();
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // Non-zero exit becomes failed with its exit code.
  const failing = jm.create({
    command: process.platform === 'win32' ? 'exit 3' : 'exit 3',
    cwd: workspace,
    timeoutMs: 15000,
  });
  const failed = await waitFor(() => {
    const out = jm.getOutput(failing.jobId);
    return out && out.status !== 'running' ? out : null;
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 3);

  // Timeout kills the job and marks it killed.
  const slow = jm.create({ command: SLEEP_LONG, cwd: workspace, timeoutMs: 250 });
  const timedOut = await waitFor(() => {
    const out = jm.getOutput(slow.jobId);
    return out && out.status === 'killed' && out.endedAt ? out : null;
  });
  assert.equal(timedOut.status, 'killed');
  assert.ok(timedOut.endedAt);

  // maxJobs limits concurrently running jobs (failed/timed-out ones do not count).
  const first = jm.create({ command: SLEEP_LONG, cwd: workspace, timeoutMs: 20000 });
  const second = jm.create({ command: SLEEP_LONG, cwd: workspace, timeoutMs: 20000 });
  assert.throws(() => jm.create({ command: SLEEP_LONG, cwd: workspace, timeoutMs: 20000 }), /上限/);
  assert.equal(jm.kill(first.jobId).status, 'killed');
  assert.equal(jm.kill(second.jobId).status, 'killed');

  // Retention cleanup removes expired finished jobs.
  const fresh = new JobManager({ retentionMs: 500 });
  t.after(() => fresh.close());
  const quick = fresh.create({ command: nodeInline("console.log('quick')"), cwd: workspace, timeoutMs: 15000 });
  await waitFor(() => {
    const out = fresh.getOutput(quick.jobId);
    return out && out.status !== 'running' ? out : null;
  });
  assert.equal(fresh.list().length, 1);
  await sleep(650);
  fresh.cleanup();
  assert.equal(fresh.list().length, 0);
  assert.equal(fresh.getOutput(quick.jobId), null);
});

test('JobManager: kill terminates the whole process tree', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'spa-p1-tree-'));
  const jm = new JobManager();
  const marker = path.join(workspace, 'grandchild-survived.txt');
  const grandchildPath = path.join(workspace, 'grandchild.mjs');
  const parentPath = path.join(workspace, 'parent.mjs');
  await fs.writeFile(grandchildPath, [
    "import fs from 'node:fs';",
    'const marker = process.argv[2];',
    'setTimeout(() => { try { fs.writeFileSync(marker, "SURVIVED"); } catch {} }, 800);',
    'setTimeout(() => {}, 30000);',
  ].join('\n'), 'utf8');
  await fs.writeFile(parentPath, [
    "import { spawn } from 'node:child_process';",
    'const grandchild = process.argv[2];',
    'const marker = process.argv[3];',
    "spawn(process.execPath, [grandchild, marker], { stdio: 'ignore' });",
    "console.log('READY');",
    'setTimeout(() => {}, 30000);',
  ].join('\n'), 'utf8');

  let jobId = null;
  t.after(async () => {
    if (jobId) { try { jm.kill(jobId); } catch { /* ignore */ } }
    jm.close();
    await sleep(200);
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  });

  const created = jm.create({ command: nodeScript(parentPath, [grandchildPath, marker]), cwd: workspace, timeoutMs: 30000 });
  jobId = created.jobId;
  await waitFor(() => {
    const out = jm.getOutput(jobId);
    return out && /READY/.test(out.stdout);
  }, { timeoutMs: 15000 });

  const killed = jm.kill(jobId);
  assert.equal(killed.status, 'killed');
  // The grandchild would write the marker ~800ms after spawn if it survived.
  await sleep(1500);
  assert.equal(fsSync.existsSync(marker), false, 'grandchild should be killed with the job tree');
});

test('background job tools via registry: shell_exec run_in_background and job_* tools', async (t) => {
  const jobManager = new JobManager();
  const { registry, memory } = await setup(t, { approval: 'allow' }, { jobManager });
  t.after(() => jobManager.close());

  const started = await registry.execute('shell_exec', {
    command: nodeInline("console.log('bg-tool')"),
    run_in_background: true,
  }, { sessionId: 's-bg' });
  assert.equal(started.ok, true, started.error);
  const job = JSON.parse(started.output);
  assert.equal(job.status, 'running');
  assert.equal(typeof job.jobId, 'string');

  const finished = await waitFor(async () => {
    const res = await registry.execute('job_output', { job_id: job.jobId });
    if (!res.ok) return null;
    const out = JSON.parse(res.output);
    return out.status !== 'running' ? out : null;
  });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.exitCode, 0);
  assert.match(finished.stdout, /bg-tool/);

  const listed = await registry.execute('job_list', {});
  assert.equal(listed.ok, true, listed.error);
  const listPayload = JSON.parse(listed.output);
  assert.ok(listPayload.jobs.some((item) => item.jobId === job.jobId && item.status === 'completed'));

  // Foreground shell_exec still returns stdout/stderr/exitCode (no jobId).
  const foreground = await registry.execute('shell_exec', { command: nodeInline("console.log('fg-tool')") });
  assert.equal(foreground.ok, true, foreground.error);
  const fgPayload = JSON.parse(foreground.output);
  assert.match(fgPayload.stdout, /fg-tool/);
  assert.equal(fgPayload.exitCode, 0);
  assert.equal(fgPayload.jobId, undefined);

  // Kill a running job through job_kill; job_kill is exec risk and audited.
  const sleeping = await registry.execute('shell_exec', {
    command: SLEEP_LONG,
    run_in_background: true,
    timeout_ms: 20000,
  });
  const sleepJob = JSON.parse(sleeping.output);
  const killed = await registry.execute('job_kill', { job_id: sleepJob.jobId }, { sessionId: 's-kill' });
  assert.equal(killed.ok, true, killed.error);
  assert.equal(JSON.parse(killed.output).status, 'killed');
  const audit = memory.auditEntries.at(-1);
  assert.equal(audit.type, 'approval_decision');
  assert.equal(audit.sessionId, 's-kill');
  assert.equal(audit.data.tool, 'job_kill');
  assert.equal(audit.data.risk, 'exec');
  assert.equal(audit.data.decision, 'allow');

  const unknownOutput = await registry.execute('job_output', { job_id: 'nope' });
  assert.equal(unknownOutput.ok, false);
  assert.match(unknownOutput.error, /不存在/);
  const unknownKill = await registry.execute('job_kill', { job_id: 'nope' });
  assert.equal(unknownKill.ok, false);
  assert.match(unknownKill.error, /不存在/);
});

test('job_kill follows exec approval policy; missing JobManager degrades gracefully', async (t) => {
  const jobManager = new JobManager();
  t.after(() => jobManager.close());
  const ask = await setup(t, { approval: 'ask', timeoutMs: 15000 }, { jobManager });

  const sleeping = await ask.registry.execute('shell_exec', {
    command: SLEEP_LONG,
    run_in_background: true,
    timeout_ms: 20000,
  }, { onApproval: async () => true, sessionId: 's-start' });
  assert.equal(sleeping.ok, true, sleeping.error);
  const sleepJob = JSON.parse(sleeping.output);

  const noApprover = await ask.registry.execute('job_kill', { job_id: sleepJob.jobId }, { sessionId: 's-no' });
  assert.equal(noApprover.ok, false);
  assert.match(noApprover.error, /no approval handler configured/);
  const stillRunning = jobManager.getOutput(sleepJob.jobId);
  assert.equal(stillRunning.status, 'running');

  const approved = await ask.registry.execute('job_kill', { job_id: sleepJob.jobId }, {
    sessionId: 's-yes',
    onApproval: async () => true,
  });
  assert.equal(approved.ok, true, approved.error);
  assert.equal(JSON.parse(approved.output).status, 'killed');

  // Without a jobManager: job_list is empty, others fail gracefully.
  const plain = await setup(t);
  const started = await plain.registry.execute('shell_exec', { command: 'echo hi', run_in_background: true });
  assert.equal(started.ok, false);
  assert.match(started.error, /后台作业不可用|JobManager/);

  const listed = await plain.registry.execute('job_list', {});
  assert.equal(listed.ok, true, listed.error);
  assert.deepEqual(JSON.parse(listed.output), { jobs: [] });

  const output = await plain.registry.execute('job_output', { job_id: 'x' });
  assert.equal(output.ok, false);
  assert.match(output.error, /后台作业不可用|JobManager/);

  const kill = await plain.registry.execute('job_kill', { job_id: 'x' });
  assert.equal(kill.ok, false);
  assert.match(kill.error, /后台作业不可用|JobManager/);
});
