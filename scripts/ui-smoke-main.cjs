'use strict';

/**
 * Electron main process for the SPA UI end-to-end smoke test.
 * Launched by scripts/ui-smoke.cjs with the real Electron binary.
 *
 * Starts the real SPA server on a random loopback port, opens the real web UI in
 * a hidden BrowserWindow, drives the composer + approval card via executeJavaScript,
 * captures evidence screenshots and checks for console/page errors.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MARKER = process.env.SPA_UI_MARKER || 'UI_E2E_OK';
const PROOF_FILE = process.env.SPA_UI_PROOF_FILE || 'ui-smoke-proof.txt';
const PROMPT = '请在当前工作区创建 ui-smoke-proof.txt，写入验证内容后简要告诉我结果。';
const OVERALL_TIMEOUT_MS = 90000;

function log(...args) {
  console.log('[ui-smoke]', ...args);
}

function warn(...args) {
  console.warn('[ui-smoke]', ...args);
}

function parseArgs(argv) {
  let screenshots = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--screenshots' && i + 1 < argv.length) screenshots = String(argv[++i]);
    else if (arg.startsWith('--screenshots=')) screenshots = arg.slice('--screenshots='.length);
  }
  return screenshots || process.env.SPA_UI_SHOTS || path.join(os.tmpdir(), 'spa-ui-smoke-shots');
}

const shotsDir = path.resolve(parseArgs(process.argv));
const consoleLogs = [];
const pageErrors = [];
let server = null;
let win = null;
let failed = false;
let finished = false;
let lastStep = 'startup';
let overallTimer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cleanup() {
  try {
    if (win && !win.isDestroyed()) win.destroy();
  } catch (err) {
    warn('window cleanup failed:', err?.message || err);
  }
  win = null;
  if (server) {
    const closing = server;
    server = null;
    try {
      await closing.close();
    } catch (err) {
      warn('server cleanup failed:', err?.message || err);
    }
  }
}

function fail(err, extra = '') {
  if (failed || finished) return;
  failed = true;
  if (overallTimer) clearTimeout(overallTimer);
  console.error('[ui-smoke] FAIL at step:', lastStep, extra);
  console.error('[ui-smoke] error:', (err && (err.stack || err.message)) || String(err));
  if (consoleLogs.length) {
    console.error('[ui-smoke] console messages:');
    for (const entry of consoleLogs.slice(-25)) {
      console.error(`  [${entry.level}] ${entry.message} (${entry.source}:${entry.line})`);
    }
  }
  void cleanup().finally(() => app.exit(1));
}

async function waitForPage(expression, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastValue = undefined;
  let lastError = '';
  while (Date.now() < deadline) {
    if (!win || win.isDestroyed()) throw new Error(`BrowserWindow destroyed while waiting for ${label}`);
    try {
      lastValue = await win.webContents.executeJavaScript(`(() => { ${expression} })()`, false);
      if (lastValue) return lastValue;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    await sleep(120);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}; lastValue=${JSON.stringify(lastValue)}${lastError ? `; lastError=${lastError}` : ''}`);
}

async function screenshot(name) {
  if (!win || win.isDestroyed()) throw new Error(`cannot capture ${name}: window destroyed`);
  const file = path.join(shotsDir, name);
  const image = await win.webContents.capturePage();
  fs.writeFileSync(file, image.toPNG());
  log(`captured ${file}`);
  return file;
}

function normalizeLevel(level) {
  if (typeof level === 'string') {
    return ({ debug: 0, verbose: 0, info: 1, warning: 2, error: 3 })[level.toLowerCase()] ?? 1;
  }
  return Number(level ?? 0);
}

function attachConsoleCapture(wc) {
  // Electron >= 35 emits (event, {message, level:'error', lineNumber, sourceId});
  // older versions emit (event, level:number, message, line, sourceId).
  wc.on('console-message', (...args) => {
    const first = args[0];
    const details = first && typeof first === 'object' && 'message' in first
      ? first
      : { level: args[1], message: args[2], lineNumber: args[3], sourceId: args[4] };
    const entry = {
      level: normalizeLevel(details.level),
      message: String(details.message ?? ''),
      line: Number(details.lineNumber ?? details.line ?? 0),
      source: String(details.sourceId || details.sourceUrl || ''),
    };
    consoleLogs.push(entry);
    if (entry.level >= 3 || details.level === 'error') pageErrors.push(entry);
  });
  wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame) return;
    pageErrors.push({ level: 3, message: `did-fail-load ${code}: ${description} (${url})`, line: 0, source: 'electron' });
  });
  wc.on('render-process-gone', (_event, details) => {
    pageErrors.push({ level: 3, message: `render-process-gone ${JSON.stringify(details)}`, line: 0, source: 'electron' });
  });
  wc.on('crashed', () => {
    pageErrors.push({ level: 3, message: 'renderer crashed', line: 0, source: 'electron' });
  });
}

async function run() {
  fs.mkdirSync(shotsDir, { recursive: true });
  log('starting UI smoke; screenshots:', shotsDir);
  log('marker:', MARKER, 'proof file:', PROOF_FILE);

  lastStep = 'start server';
  const { startServer } = await import('../src/server/index.js');
  server = await startServer({
    home: process.env.SPA_HOME || undefined,
    host: '127.0.0.1',
    port: 0,
    silent: true,
    approvalTimeoutMs: 20000,
  });
  log('SPA server ready at', server.url);

  lastStep = 'create window';
  win = new BrowserWindow({
    width: 960,
    height: 760,
    show: false,
    skipTaskbar: true,
    backgroundColor: '#0a0e13',
    backgroundThrottling: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  attachConsoleCapture(win.webContents);

  const loaded = new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', resolve);
    win.webContents.once('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (isMainFrame) reject(new Error(`did-fail-load ${code}: ${description} ${url}`));
    });
  });

  lastStep = 'load UI';
  await win.loadURL(`${server.url}/?desktop=1`);
  await loaded;
  log('UI loaded');

  // Catch uncaught renderer errors in addition to Chromium's console-message event.
  await win.webContents.executeJavaScript(`
    window.__spaSmokeErrors = [];
    window.addEventListener('error', (e) => window.__spaSmokeErrors.push(String(e.message || e.error || 'error')));
    window.addEventListener('unhandledrejection', (e) => window.__spaSmokeErrors.push('unhandledrejection: ' + String(e.reason?.message || e.reason)));
    true;
  `, false);

  lastStep = 'wait for composer';
  await waitForPage(`return Boolean(document.querySelector('#composer-input'));`, '#composer-input', 15000);

  lastStep = 'type Chinese prompt and enable send';
  const typed = await waitForPage(`
    const input = document.querySelector('#composer-input');
    const prompt = ${JSON.stringify(PROMPT)};
    input.value = prompt;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const send = document.querySelector('#btn-send');
    return Boolean(send && !send.disabled && input.value === prompt);
  `, 'enabled #btn-send', 10000);
  if (!typed) throw new Error('composer did not enable the send button');
  log('prompt entered');

  lastStep = 'send message';
  await win.webContents.executeJavaScript(`document.querySelector('#btn-send').click(); true;`, false);
  log('clicked send');

  lastStep = 'wait for approval card';
  const approval = await waitForPage(`
    const card = document.querySelector('.approval-card');
    if (!card) return null;
    const btn = card.querySelector('[data-decision="approve"]')
      || [...card.querySelectorAll('button')].find((b) => /允许|批准|approve|allow/i.test(b.textContent || ''));
    return btn ? { approvalId: card.dataset.approvalId || '', tool: card.querySelector('code')?.textContent || '', text: btn.textContent } : null;
  `, 'approval card with approve button', 25000);
  log('approval requested:', JSON.stringify(approval));

  lastStep = 'capture approval screenshot';
  await screenshot('ui-approval.png');

  lastStep = 'click approve';
  await win.webContents.executeJavaScript(`(() => {
    const card = document.querySelector('.approval-card');
    const btn = card && (card.querySelector('[data-decision="approve"]')
      || [...card.querySelectorAll('button')].find((b) => /允许|批准|approve|allow/i.test(b.textContent || '')));
    if (!btn) return false;
    btn.click();
    return true;
  })()`, false);
  log('clicked approve');

  lastStep = 'wait for tool result';
  const toolResult = await waitForPage(`
    const card = document.querySelector('.tool-card[data-tool-name="fs_write"]');
    if (!card || !card.querySelector('.tool-result-slot')) return null;
    return {
      ok: card.classList.contains('ok'),
      failed: card.classList.contains('failed'),
      status: card.querySelector('.tool-status')?.textContent || '',
      detail: card.querySelector('.tool-result-slot')?.textContent || '',
    };
  `, 'fs_write tool result', 25000);
  log('tool result:', JSON.stringify(toolResult));
  if (!toolResult || !toolResult.ok || toolResult.failed) {
    throw new Error(`fs_write tool did not succeed: ${JSON.stringify(toolResult)}`);
  }

  lastStep = 'wait for final marker';
  const finalText = await waitForPage(`
    const box = document.querySelector('#messages');
    if (!box) return null;
    const text = box.textContent || '';
    return text.includes(${JSON.stringify(MARKER)}) ? text : null;
  `, `final marker ${MARKER}`, 25000);
  log('final marker found in #messages');

  // Give requestAnimationFrame / toast transitions a moment to settle before capture.
  await sleep(300);
  lastStep = 'capture final screenshot';
  await screenshot('ui-final.png');

  lastStep = 'check console and page errors';
  const runtimeErrors = await win.webContents.executeJavaScript(
    `JSON.stringify(window.__spaSmokeErrors || [])`, false,
  );
  const injectedErrors = JSON.parse(runtimeErrors || '[]');
  const allErrors = [...pageErrors, ...injectedErrors.map((message) => ({ level: 3, message, line: 0, source: 'window' }))];
  if (allErrors.length > 0) {
    for (const e of allErrors) console.error('[ui-smoke] page error:', e.message);
    throw new Error(`${allErrors.length} console/page error(s): ${allErrors.map((e) => e.message).join(' | ')}`);
  }
  log('zero console/page errors; messages length:', String(finalText.length));
  log('screenshots:', shotsDir);

  finished = true;
  if (overallTimer) clearTimeout(overallTimer);
  await cleanup();
  console.log('UI_SMOKE_OK');
  app.exit(0);
}

overallTimer = setTimeout(() => {
  fail(new Error(`overall timeout after ${OVERALL_TIMEOUT_MS}ms`), `step=${lastStep}`);
}, OVERALL_TIMEOUT_MS);

app.whenReady().then(() => {
  run().catch((err) => fail(err, `step=${lastStep}`));
}).catch((err) => {
  fail(err, 'step=app.whenReady');
});
