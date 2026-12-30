import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server/index.js';

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `spa-multimodal-${name}-`));
}

async function setup(t, { configPatch = {}, serverOpts = {} } = {}) {
  const home = tmp('home');
  const workspace = tmp('work');
  const config = {
    provider: 'mock',
    providers: {
      mock: {
        type: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'mock-1',
        apiKey: '',
      },
    },
    embedding: { provider: 'hashed' },
    tools: { approval: 'ask' },
    agent: { workspace },
    server: { host: '127.0.0.1', port: 0 },
    ...configPatch,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  const app = await startServer({ home, port: 0, silent: true, approvalTimeoutMs: 5000, ...serverOpts });
  t.after(async () => {
    try { await app.close(); } catch { /* ignore */ }
    for (const dir of [home, workspace]) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { app, home, workspace };
}

const jsonPost = (app, pathname, body) => fetch(app.url + pathname, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(15000),
});

test('voice REST API exposes status and proxies transcribe/speak through injected service', async (t) => {
  const calls = [];
  const fakeVoice = {
    status: () => ({
      enabled: true,
      language: 'zh',
      asr: { engine: 'whisper.cpp', binary: 'whisper-cli', binaryAvailable: true, modelConfigured: true },
      tts: { engine: 'piper', binary: 'piper', binaryAvailable: true, modelConfigured: true },
    }),
    transcribe: async ({ audio, mimeType }) => {
      calls.push({ kind: 'transcribe', bytes: audio.length, mimeType });
      return { text: '你好 SPA', provider: 'whisper.cpp', language: 'zh' };
    },
    synthesize: async ({ text }) => {
      calls.push({ kind: 'synthesize', text });
      return { audio: Buffer.from('RIFF-fake-wav'), mimeType: 'audio/wav' };
    },
  };
  const { app } = await setup(t, { serverOpts: { voiceService: fakeVoice } });

  const statusRes = await fetch(`${app.url}/api/voice/status`, { signal: AbortSignal.timeout(15000) });
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.enabled, true);
  assert.equal(status.stt.available, true);
  assert.equal(status.tts.available, true);
  assert.equal(status.stt.reason, '');
  assert.equal(status.tts.reason, '');

  const audio = Buffer.from('fake-audio-bytes').toString('base64');
  const tr = await jsonPost(app, '/api/voice/transcribe', { audio, mimeType: 'audio/webm' });
  assert.equal(tr.status, 200);
  assert.deepEqual(await tr.json(), { text: '你好 SPA' });
  assert.deepEqual(calls[0], { kind: 'transcribe', bytes: 16, mimeType: 'audio/webm' });

  const sp = await jsonPost(app, '/api/voice/speak', { text: '  hello  ' });
  assert.equal(sp.status, 200);
  assert.match(sp.headers.get('content-type'), /audio\/wav/);
  assert.equal(Buffer.from(await sp.arrayBuffer()).toString(), 'RIFF-fake-wav');
  assert.deepEqual(calls[1], { kind: 'synthesize', text: 'hello' });

  assert.equal((await jsonPost(app, '/api/voice/transcribe', { audio: '' })).status, 400);
  assert.equal((await jsonPost(app, '/api/voice/transcribe', { audio: 'not base64!' })).status, 400);
  assert.equal((await jsonPost(app, '/api/voice/speak', { text: '   ' })).status, 400);
});

test('voice REST API reports unavailable engines and maps service errors to HTTP statuses', async (t) => {
  const fakeVoice = {
    status: () => ({
      enabled: true,
      language: 'zh',
      asr: { engine: 'whisper.cpp', binary: 'whisper-cli', binaryAvailable: false, modelConfigured: false },
      tts: { engine: 'piper', binary: 'piper', binaryAvailable: true, modelConfigured: false },
    }),
    transcribe: async () => {
      const err = new Error('voice.asr.model is not configured');
      err.code = 'VOICE_MODEL_NOT_CONFIGURED';
      throw err;
    },
    synthesize: async () => {
      const err = new Error('piper failed');
      err.code = 'VOICE_SYNTHESIZE_FAILED';
      throw err;
    },
  };
  const { app } = await setup(t, { serverOpts: { voiceService: fakeVoice } });
  const status = await (await fetch(`${app.url}/api/voice/status`, { signal: AbortSignal.timeout(15000) })).json();
  assert.equal(status.stt.available, false);
  assert.match(status.stt.reason, /模型/);
  assert.equal(status.tts.available, false);
  assert.match(status.tts.reason, /Piper/);

  const tr = await jsonPost(app, '/api/voice/transcribe', { audio: Buffer.from('abc').toString('base64') });
  assert.equal(tr.status, 503);
  const sp = await jsonPost(app, '/api/voice/speak', { text: 'hello' });
  assert.equal(sp.status, 500);
});

test('desktop and browser tools stay disabled by default and are absent from /api/tools', async (t) => {
  const { app } = await setup(t);
  const tools = await (await fetch(`${app.url}/api/tools`, { signal: AbortSignal.timeout(15000) })).json();
  assert.ok(tools.tools.some((x) => x.name === 'fs_write'));
  assert.ok(!tools.tools.some((x) => String(x.name).startsWith('desktop_')));
  assert.ok(!tools.tools.some((x) => String(x.name).startsWith('browser_')));
});

test('opt-in desktop and browser tools register with injected drivers and appear in /api/tools', async (t) => {
  let browserClosed = 0;
  let driverClosed = 0;
  const fakeBrowserManager = {
    getSession: async () => { throw new Error('not used'); },
    peekSession: () => null,
    close: async () => { browserClosed += 1; },
  };
  const fakeDriver = {
    checkPermissions: async () => ({ ok: true }),
    requestPermissions: async () => ({ ok: true }),
    screenshot: async () => ({ ok: true }),
    listApps: async () => ({ ok: true, apps: [] }),
    focusApp: async () => ({ ok: true }),
    move: async () => ({ ok: true }),
    click: async () => ({ ok: true }),
    drag: async () => ({ ok: true }),
    scroll: async () => ({ ok: true }),
    type: async () => ({ ok: true }),
    key: async () => ({ ok: true }),
    axSnapshot: async () => ({ ok: true, elements: [] }),
    axClick: async () => ({ ok: true }),
    axSetValue: async () => ({ ok: true }),
    close: async () => { driverClosed += 1; },
  };
  const { app } = await setup(t, {
    configPatch: {
      browser: { enabled: true, headless: true },
      computer: { enabled: true },
    },
    serverOpts: { browserManager: fakeBrowserManager, computerDriver: fakeDriver },
  });
  const tools = await (await fetch(`${app.url}/api/tools`, { signal: AbortSignal.timeout(15000) })).json();
  const names = tools.tools.map((x) => x.name);
  for (const expected of [
    'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type',
    'browser_press', 'browser_screenshot', 'browser_close',
  ]) assert.ok(names.includes(expected), expected);
  assert.equal(names.filter((n) => n.startsWith('desktop_')).length, 13);
  assert.ok(names.includes('desktop_active_app'));
  assert.ok(names.includes('browser_wait'));
  assert.ok(names.includes('browser_history'));
  const screenshot = tools.tools.find((x) => x.name === 'desktop_screenshot');
  assert.equal(screenshot.risk, 'privacy');
  const navigate = tools.tools.find((x) => x.name === 'browser_navigate');
  assert.equal(navigate.risk, 'network');
  await app.close();
  assert.equal(browserClosed, 1);
  assert.equal(driverClosed, 1);
});
