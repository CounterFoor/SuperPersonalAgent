import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopDriver, createDesktopTools, registerComputerTools, DesktopDriverError } from '../src/computer/index.js';

function fakeDriver() {
  const calls = [];
  const methods = ['checkPermissions', 'requestPermissions', 'screenshot', 'listApps', 'activeApp', 'focusApp', 'move', 'click', 'drag', 'scroll', 'type', 'key', 'axSnapshot', 'axClick', 'axSetValue'];
  const driver = { calls };
  for (const name of methods) {
    driver[name] = async (arg) => { calls.push([name, arg]); return { ok: true, method: name, arg }; };
  }
  return driver;
}

function captureRegistry() {
  const tools = [];
  return {
    tools,
    register(tool) { tools.push(tool); },
    get(name) { return tools.find((t) => t.name === name); },
  };
}

test('desktop: disabled by default leaves the registry untouched', () => {
  const registry = captureRegistry();
  const result = registerComputerTools({ registry, config: {} });
  assert.equal(result.enabled, false);
  assert.deepEqual(result.registered, []);
  assert.equal(registry.tools.length, 0);
});

test('desktop: enabled registers 13 tools with safe schemas and expected risks', () => {
  const registry = captureRegistry();
  const driver = fakeDriver();
  const result = registerComputerTools({ registry, config: { computer: { enabled: true } }, driver });
  assert.equal(result.enabled, true);
  assert.equal(registry.tools.length, 13);
  assert.deepEqual(result.registered, [
    'desktop_check_permissions', 'desktop_screenshot', 'desktop_list_apps', 'desktop_active_app', 'desktop_focus_app',
    'desktop_click', 'desktop_drag', 'desktop_scroll', 'desktop_type', 'desktop_key',
    'desktop_ax_snapshot', 'desktop_ax_click', 'desktop_ax_set_value',
  ]);
  for (const tool of registry.tools) {
    assert.equal(typeof tool.handler, 'function');
    assert.equal(tool.parameters.type, 'object');
    assert.ok(['read', 'write', 'exec', 'privacy', 'network'].includes(tool.risk));
  }
  assert.equal(registry.get('desktop_screenshot').risk, 'privacy');
  assert.equal(registry.get('desktop_ax_snapshot').risk, 'privacy');
  assert.equal(registry.get('desktop_ax_click').risk, 'exec');
  assert.equal(registry.get('desktop_list_apps').risk, 'read');
  assert.equal(registry.get('desktop_active_app').risk, 'read');
});

test('desktop: tool handlers dispatch arguments to the driver', async () => {
  const registry = captureRegistry();
  const driver = fakeDriver();
  registerComputerTools({ registry, config: { computer: { enabled: true } }, driver });
  const call = (name, args, ctx) => registry.get(name).handler(args, ctx);

  await call('desktop_check_permissions', {});
  await call('desktop_check_permissions', { request: true });
  const ws = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'spa-desktop-ws-'));
  await call('desktop_screenshot', { path: 'shot.png' }, { workspace: ws });
  await assert.rejects(() => call('desktop_screenshot', { path: '/tmp/a.png' }, { workspace: ws }), /inside the workspace/);
  await call('desktop_list_apps', {});
  await call('desktop_active_app', {});
  await call('desktop_focus_app', { app: 'Finder' });
  await call('desktop_click', { x: 10, y: 20, button: 'right', count: 2 });
  await call('desktop_drag', { fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 250 });
  await call('desktop_scroll', { dx: 1, dy: -2 });
  await call('desktop_type', { text: 'hello' });
  await call('desktop_key', { combo: 'cmd+c' });
  await call('desktop_ax_snapshot', {});
  await call('desktop_ax_click', { index: 3 });
  await call('desktop_ax_set_value', { index: 4, text: 'x' });

  const methods = driver.calls.map(([name]) => name);
  assert.ok(methods.includes('checkPermissions'));
  assert.ok(methods.includes('requestPermissions'));
  assert.ok(methods.includes('screenshot'));
  assert.ok(methods.includes('listApps'));
  assert.ok(methods.includes('activeApp'));
  assert.ok(methods.includes('focusApp'));
  assert.ok(methods.includes('axSetValue'));
  const click = driver.calls.find(([name]) => name === 'click')[1];
  assert.deepEqual(click, { x: 10, y: 20, button: 'right', count: 2 });
});

test('desktop: tools fail closed when no driver is available', async () => {
  const tools = createDesktopTools({ driver: null });
  assert.equal(tools.length, 13);
  await assert.rejects(() => tools[0].handler({}), /driver is not available/);
});

test('desktop: driver uses the Swift helper positional CLI protocol', async () => {
  const calls = [];
  const runner = async (args) => { calls.push(args); return { ok: true }; };
  const driver = createDesktopDriver({ runner, platform: 'darwin' });
  await driver.checkPermissions();
  await driver.listApps();
  await driver.focusApp('Finder');
  await driver.click({ x: 12, y: 34 });
  await driver.type({ text: 'hello world' });
  await driver.key({ combo: 'cmd+shift+p' });
  await driver.axSnapshot({ limit: 5 });
  await driver.axClick({ index: 2 });
  await driver.axSetValue({ index: 2, text: 'new value' });
  await driver.screenshot({ path: '/tmp/shot.png' });
  assert.deepEqual(calls[0], ['check-permissions']);
  assert.deepEqual(calls[1], ['list-apps']);
  assert.deepEqual(calls[2], ['focus-app', 'Finder']);
  assert.deepEqual(calls[3], ['click', '12', '34', 'left', 'single']);
  assert.deepEqual(calls[4], ['type', 'hello world']);
  assert.deepEqual(calls[5], ['key', 'cmd+shift+p']);
  assert.deepEqual(calls[6], ['ax-snapshot', '--limit', '5']);
  assert.deepEqual(calls[7], ['ax-click', '2']);
  assert.deepEqual(calls[8], ['ax-set-value', '2', 'new value']);
  assert.deepEqual(calls[9], ['screenshot', '/tmp/shot.png']);
});

test('desktop: driver validates input before spawning the helper', async () => {
  let called = 0;
  const driver = createDesktopDriver({ runner: async () => { called += 1; return { ok: true }; }, platform: 'darwin' });
  await assert.rejects(() => driver.click({ x: 'a', y: 2 }), TypeError);
  await assert.rejects(() => driver.click({ x: 1, y: 2, button: 'middle' }), TypeError);
  await assert.rejects(() => driver.type({ text: '' }), TypeError);
  await assert.rejects(() => driver.axClick({ index: -1 }), TypeError);
  await assert.rejects(() => driver.axSnapshot({ limit: 0 }), TypeError);
  await assert.rejects(() => driver.scroll({ dx: Number.NaN, dy: 0 }), TypeError);
  assert.equal(called, 0);
});

test('desktop: activeApp and application allow/block policy', async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[0] === 'active-app') return { ok: true, app: { name: 'Finder', bundleId: 'com.apple.finder', pid: 1 } };
    if (args[0] === 'focus-app') {
      if (args[1] === 'bad') return { ok: true, app: { name: 'Bad App', bundleId: 'com.bad.app', pid: 2 } };
      if (args[1] === 'Safari') return { ok: true, app: { name: 'Safari', bundleId: 'com.apple.Safari', pid: 3 } };
      return { ok: true, app: { name: 'Finder', bundleId: 'com.apple.finder', pid: 2 } };
    }
    return { ok: true };
  };
  const driver = createDesktopDriver({ runner, platform: 'darwin' });
  const active = await driver.activeApp();
  assert.equal(active.app.name, 'Finder');

  const blocked = createDesktopDriver({
    runner,
    platform: 'darwin',
    config: { computer: { blockedApps: ['com.bad.*', 'Bad App'] } },
  });
  await assert.rejects(() => blocked.focusApp('bad'), (err) => err.code === 'app_blocked');

  const allowlist = createDesktopDriver({
    runner,
    platform: 'darwin',
    config: { computer: { allowedApps: ['Finder', 'com.example.*'] } },
  });
  const ok = await allowlist.focusApp('Finder');
  assert.equal(ok.ok, true);
  await assert.rejects(() => allowlist.focusApp('Safari'), (err) => err.code === 'app_not_allowed');
});

test('desktop: helper error results become DesktopDriverError', async () => {
  const driver = createDesktopDriver({
    platform: 'darwin',
    runner: async () => ({ ok: false, error: 'screen recording permission not granted', code: 'permission' }),
  });
  await assert.rejects(() => driver.screenshot({}), (err) => err instanceof DesktopDriverError && err.code === 'permission');
});

test('desktop: non-macOS default driver rejects with UNSUPPORTED_PLATFORM', async () => {
  const driver = createDesktopDriver({ platform: 'linux', config: { computer: { enabled: true } }, env: {} });
  await assert.rejects(() => driver.listApps(), (err) => err.code === 'UNSUPPORTED_PLATFORM');
});
