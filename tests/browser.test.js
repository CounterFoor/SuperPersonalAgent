import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { CdpConnection, BrowserSession, findChromeExecutable } from '../src/browser/cdp.js';
import { createBrowserManager, createBrowserTools, registerBrowserTools } from '../src/browser/tools.js';

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.listeners = new Map();
    FakeWebSocket.instances.push(this);
  }
  addEventListener(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
  }
  on(event, handler) { this.addEventListener(event, handler); }
  emit(event, data) {
    for (const handler of [...(this.listeners.get(event) || [])]) handler(data);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.emit('close', {}); }
  open() { this.readyState = 1; this.emit('open', {}); }
  respond(id, result) { this.emit('message', { data: JSON.stringify({ id, result }) }); }
  respondError(id, error) { this.emit('message', { data: JSON.stringify({ id, error }) }); }
  pushEvent(method, params = {}, sessionId) {
    this.emit('message', { data: JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }) });
  }
}

class FakeConnection {
  constructor() {
    this.calls = [];
    this.handlers = new Map();
    this.closed = false;
  }
  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(handler);
  }
  off(event, handler) { this.handlers.get(event)?.delete(handler); }
  emit(method, params = {}, sessionId) {
    for (const handler of [...(this.handlers.get(method) || [])]) handler(params, sessionId);
  }
  async send(method, params = {}, opts = {}) {
    this.calls.push({ method, params, opts });
    if (method === 'Target.createTarget') return { targetId: 't1' };
    if (method === 'Target.attachToTarget') return { sessionId: 's1' };
    if (method === 'Page.navigate') {
      this.emit('Page.loadEventFired', {}, 's1');
      return {};
    }
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: 1, entries: [{ id: 1, url: 'a' }, { id: 2, url: 'b' }] };
    }
    if (method === 'Runtime.evaluate') {
      const expr = params.expression || '';
      if (expr === 'document.readyState') return { result: { value: 'complete' } };
      if (expr.includes('return hay.toLowerCase().includes')) return { result: { value: true } };
      if (expr.includes('return r.width > 0 && r.height > 0 && cs.visibility')) return { result: { value: true } };
      if (expr.includes("if (direction === 'top')")) return { result: { value: { x: 0, y: 600 } } };
      if (expr.includes('Input.dispatchMouseEvent') === false && expr.includes('hover')) return { result: { value: null } };
      if (expr.includes('const options = Array.from(el.options)')) return { result: { value: { value: 'blue', label: 'Blue', index: 1 } } };
      if (expr.includes('maxText')) return { result: { value: { url: 'data:text/html,hi', title: 'Hi', text: 'hello', elements: [{ ref: 1, tag: 'button', text: 'Go', selector: '#go' }] } } };
      if (expr.includes('location.href')) return { result: { value: { url: 'data:text/html,hi', title: 'Hi' } } };
      if (expr.includes('scrollIntoView')) return { result: { value: { tag: 'button', text: 'Go', selector: '#go' } } };
      if (expr.includes('HTMLInputElement')) return { result: { value: { ok: true, submitted: false } } };
      return { result: { value: null } };
    }
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('png-bytes').toString('base64') };
    return {};
  }
  async close() { this.closed = true; }
}

function makeFakeSpawn() {
  const proc = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  proc.kill = (signal) => { proc.killed = true; proc.signalCode = signal; return true; };
  setImmediate(() => {
    proc.stderr.emit('data', Buffer.from('DevTools listening on ws://127.0.0.1:1234/devtools/browser/x\n'));
  });
  return proc;
}

test('CdpConnection correlates ids, passes sessionId, dispatches events', async () => {
  FakeWebSocket.instances = [];
  const conn = new CdpConnection('ws://example', { WebSocketImpl: FakeWebSocket });
  const connectPromise = conn.connect();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  await connectPromise;
  const events = [];
  conn.on('Page.loadEventFired', (params, sessionId) => events.push([params, sessionId]));
  const p1 = conn.send('Target.createTarget', { url: 'about:blank' });
  const p2 = conn.send('Page.navigate', { url: 'data:,' }, { sessionId: 's1' });
  assert.equal(ws.sent[0].id, 1);
  assert.equal(ws.sent[1].id, 2);
  assert.equal(ws.sent[1].sessionId, 's1');
  assert.equal('sessionId' in ws.sent[0], false);
  ws.respond(2, { ok: 2 });
  ws.respond(1, { ok: 1 });
  assert.deepEqual(await p1, { ok: 1 });
  assert.deepEqual(await p2, { ok: 2 });
  ws.pushEvent('Page.loadEventFired', { x: 1 }, 's1');
  assert.deepEqual(events, [[{ x: 1 }, 's1']]);
  ws.respond(999, { nope: true });
  await conn.close();
});

test('CdpConnection rejects on error response and close rejects pending', async () => {
  FakeWebSocket.instances = [];
  const conn = new CdpConnection('ws://example', { WebSocketImpl: FakeWebSocket });
  const cp = conn.connect();
  FakeWebSocket.instances[0].open();
  await cp;
  const ws = FakeWebSocket.instances[0];
  const bad = conn.send('Bad.method', {});
  ws.respondError(1, { code: -32601, message: 'not found' });
  await assert.rejects(bad, /not found/);
  const pending = conn.send('Slow.method', {});
  await conn.close();
  await assert.rejects(pending, /closed/);
});

test('findChromeExecutable checks candidatePaths and env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-test-'));
  const fake = path.join(dir, 'chrome');
  fs.writeFileSync(fake, '');
  assert.equal(findChromeExecutable({ candidatePaths: [fake] }), fake);
  assert.equal(findChromeExecutable({ candidatePaths: [path.join(dir, 'missing')] }), null);
  assert.equal(findChromeExecutable({ env: { SPA_CHROME_PATH: fake }, platform: 'darwin' }), fake);
  assert.equal(findChromeExecutable({ env: {}, platform: 'freebsd' }), null);
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const gc = path.join(binDir, 'google-chrome');
  fs.writeFileSync(gc, '');
  assert.equal(findChromeExecutable({ env: { PATH: binDir }, platform: 'linux' }), gc);
});

test('BrowserSession launch with fake spawn/connection and page methods', async () => {
  const fakeConn = new FakeConnection();
  const session = new BrowserSession({
    executablePath: '/fake/chrome',
    spawnImpl: () => makeFakeSpawn(),
    connectionFactory: async (wsUrl) => {
      assert.match(wsUrl, /^ws:\/\/127\.0\.0\.1:1234/);
      return fakeConn;
    },
  });
  await session.launch();
  assert.equal(session.targetId, 't1');
  assert.equal(session.sessionId, 's1');
  assert.equal(session.launched, true);
  const info = await session.goto('data:text/html,hi');
  assert.deepEqual(info, { url: 'data:text/html,hi', title: 'Hi' });
  const snap = await session.snapshot();
  assert.equal(snap.elements[0].ref, 1);
  const clicked = await session.click({ ref: 1 });
  assert.equal(clicked.ok, true);
  const typed = await session.type({ selector: '#name', text: 'hello' });
  assert.equal(typed.typed, 5);
  const pressed = await session.press('Enter');
  assert.deepEqual(pressed, { ok: true, key: 'Enter' });
  const waited = await session.waitFor({ text: 'hello' });
  assert.equal(waited.ok, true);
  const scrolled = await session.scroll({ direction: 'down', amount: 300 });
  assert.equal(scrolled.ok, true);
  assert.equal(scrolled.y, 600);
  const selected = await session.select({ selector: '#color', label: 'Blue' });
  assert.equal(selected.value, 'blue');
  const wentBack = await session.history('back');
  assert.equal(wentBack.ok, true);
  assert.ok(fakeConn.calls.some((c) => c.method === 'Page.navigateToHistoryEntry' && c.params.entryId === 1));
  const shot = await session.screenshot();
  assert.equal(shot.ok, true);
  assert.ok(fs.existsSync(shot.path));
  fs.rmSync(shot.path, { force: true });
  await assert.rejects(session.goto('javascript:alert(1)'), /Unsupported URL protocol/);
  await session.close();
  assert.equal(session.closed, true);
  assert.equal(fakeConn.closed, true);
});

test('BrowserSession launch throws CHROME_NOT_FOUND without executable', async () => {
  const session = new BrowserSession({ executablePath: null });
  await assert.rejects(session.launch(), (err) => err.code === 'CHROME_NOT_FOUND');
});

test('createBrowserTools shape and handlers with fake manager', async () => {
  const calls = [];
  const fakeSession = {
    goto: async (url) => { calls.push(['goto', url]); return { url, title: 'T' }; },
    snapshot: async (args) => { calls.push(['snapshot', args]); return { ok: 'snap' }; },
    click: async (args) => { calls.push(['click', args]); return { ok: true }; },
    type: async (args) => { calls.push(['type', args]); return { ok: true }; },
    press: async (key) => { calls.push(['press', key]); return { ok: true }; },
    waitFor: async (args) => { calls.push(['waitFor', args]); return { ok: true }; },
    scroll: async (args) => { calls.push(['scroll', args]); return { ok: true }; },
    hover: async (args) => { calls.push(['hover', args]); return { ok: true }; },
    select: async (args) => { calls.push(['select', args]); return { ok: true }; },
    history: async (action) => { calls.push(['history', action]); return { ok: true }; },
    screenshot: async (args) => { calls.push(['screenshot', args]); return { ok: true }; },
  };
  const manager = { getSession: async () => fakeSession, close: async () => { calls.push(['close']); } };
  const tools = createBrowserTools({ manager });
  assert.deepEqual(tools.map((t) => t.name), [
    'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type',
    'browser_press', 'browser_wait', 'browser_scroll', 'browser_hover',
    'browser_select', 'browser_history', 'browser_screenshot', 'browser_close',
  ]);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(byName.browser_navigate.risk, 'network');
  assert.equal(byName.browser_snapshot.risk, 'read');
  assert.equal(byName.browser_click.risk, 'write');
  assert.equal(byName.browser_type.risk, 'write');
  assert.equal(byName.browser_press.risk, 'write');
  assert.equal(byName.browser_wait.risk, 'read');
  assert.equal(byName.browser_scroll.risk, 'write');
  assert.equal(byName.browser_hover.risk, 'write');
  assert.equal(byName.browser_select.risk, 'write');
  assert.equal(byName.browser_history.risk, 'network');
  assert.equal(byName.browser_screenshot.risk, 'privacy');
  assert.deepEqual(await byName.browser_navigate.handler({ url: 'data:,' }), { ok: true, url: 'data:,', title: 'T' });
  assert.deepEqual(await byName.browser_snapshot.handler({}), { ok: 'snap' });
  await assert.rejects(byName.browser_click.handler({}), /requires selector/);
  await byName.browser_click.handler({ selector: '#x' });
  await byName.browser_type.handler({ text: 'hi', selector: '#i' });
  await byName.browser_press.handler({ key: 'Enter' });
  await byName.browser_wait.handler({ text: 'hello' });
  await byName.browser_scroll.handler({ direction: 'bottom' });
  await byName.browser_hover.handler({ selector: '#go' });
  await byName.browser_select.handler({ selector: '#color', value: 'blue' });
  await byName.browser_history.handler({ action: 'reload' });
  await assert.rejects(byName.browser_hover.handler({}), /requires selector/);
  await byName.browser_screenshot.handler({});
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-shot-ws-'));
  await assert.rejects(
    byName.browser_screenshot.handler({ path: path.join(os.tmpdir(), 'outside.png') }, { workspace }),
    /inside the workspace/,
  );
  await byName.browser_screenshot.handler({ path: 'shots/ok.png' }, { workspace });
  fs.rmSync(workspace, { recursive: true, force: true });
  assert.deepEqual(await byName.browser_close.handler({}), { ok: true, closed: true });
});

test('registerBrowserTools disabled and enabled', () => {
  const registered = [];
  const registry = { register: (tool) => registered.push(tool.name) };
  assert.deepEqual(registerBrowserTools({ registry, config: {} }), { enabled: false, registered: [] });
  assert.equal(registered.length, 0);
  const manager = { getSession: async () => ({}), close: async () => {} };
  const result = registerBrowserTools({ registry, config: { browser: { enabled: true } }, manager });
  assert.equal(result.enabled, true);
  assert.equal(result.registered.length, 12);
  assert.equal(registered.length, 12);
});

test('createBrowserManager reuses session via sessionFactory', async () => {
  let launches = 0;
  const fakeSession = { closed: false, launch: async () => { launches++; }, close: async () => { fakeSession.closed = true; } };
  const manager = createBrowserManager({
    config: { browser: { enabled: true } },
    sessionFactory: () => fakeSession,
  });
  assert.equal(await manager.getSession(), fakeSession);
  assert.equal(await manager.getSession(), fakeSession);
  assert.equal(launches, 1);
  await manager.close();
  assert.equal(fakeSession.closed, true);
});

const chromeExe = findChromeExecutable();
test('real Chrome integration', { skip: !chromeExe, timeout: 60000 }, async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><title>Test Page</title></head><body>
      <input id="name" type="text">
      <button id="go">Go</button>
      <div id="result"></div>
      <script>document.getElementById('go').addEventListener('click', () => {
        document.getElementById('result').textContent = 'clicked:' + document.getElementById('name').value;
      });</script>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const session = new BrowserSession({ executablePath: chromeExe, headless: true });
  try {
    await session.launch();
    const profileDir = session.userDataDir;
    assert.ok(fs.existsSync(profileDir));
    const info = await session.goto(`http://127.0.0.1:${port}/`);
    assert.equal(info.title, 'Test Page');
    const snap = await session.snapshot();
    assert.ok(snap.elements.some((el) => el.selector === '#go'));
    await session.type({ selector: '#name', text: 'hello' });
    await session.click({ selector: '#go' });
    const result = await session.evaluate("document.getElementById('result').textContent");
    assert.equal(result, 'clicked:hello');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-shot-'));
    const shotPath = path.join(tmp, 'shot.png');
    const shot = await session.screenshot({ path: shotPath });
    assert.equal(shot.path, shotPath);
    assert.ok(fs.statSync(shotPath).size > 0);
    await session.close();
    assert.equal(fs.existsSync(profileDir), false);
  } finally {
    try { await session.close(); } catch {}
    server.close();
  }
});
