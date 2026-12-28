'use strict';

/**
 * Hermetic, reproducible UI end-to-end smoke test for SPA.
 *
 * Starts a local scripted OpenAI-compatible mock LLM, writes a temporary SPA_HOME,
 * then launches the real Electron Chromium binary running scripts/ui-smoke-main.cjs.
 * The Electron renderer drives the real web UI: send a Chinese prompt -> approve the
 * fs_write tool card -> observe the final assistant marker. No network, no API keys.
 *
 * Usage: node scripts/ui-smoke.cjs [--screenshots <dir>]
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const MAIN_SCRIPT = path.join(__dirname, 'ui-smoke-main.cjs');
const MARKER = 'UI_E2E_OK';
const PROOF_FILE = 'ui-smoke-proof.txt';
const PROOF_CONTENT = 'SPA UI end-to-end smoke proof — written by fs_write with approval.\n';
const OVERALL_TIMEOUT_MS = 90000;

function log(...args) {
  console.log('[ui-smoke]', ...args);
}

function fail(...args) {
  console.error('[ui-smoke]', ...args);
}

function parseArgs(argv) {
  let screenshots = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--screenshots' && i + 1 < argv.length) screenshots = String(argv[++i]);
    else if (arg.startsWith('--screenshots=')) screenshots = arg.slice('--screenshots='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/ui-smoke.cjs [--screenshots <dir>]');
      process.exit(0);
    }
  }
  return screenshots || process.env.SPA_UI_SHOTS || path.join(os.tmpdir(), 'spa-ui-smoke-shots');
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

function toolReply(res, { id, name, args }) {
  startSse(res);
  sendChunk(res, {
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }],
  });
  sendChunk(res, {
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }],
  });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  sendChunk(res, { choices: [], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } });
  res.end('data: [DONE]\n\n');
}

function textReply(res, text) {
  startSse(res);
  sendChunk(res, { choices: [{ index: 0, delta: { role: 'assistant', content: text } }] });
  sendChunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sendChunk(res, { choices: [], usage: { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72 } });
  res.end('data: [DONE]\n\n');
}

/** Scripted OpenAI-compatible mock LLM: request 1 -> fs_write tool call, request 2 -> final text. */
function createMockLlm() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid JSON' } }));
        return;
      }
      requests.push(body);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user');
      const afterUser = messages.slice(lastUserIdx + 1);
      const toolResult = afterUser.find((m) => m.role === 'tool' && m.name === 'fs_write'
        && String(m.content || '').includes(PROOF_FILE));

      if (toolResult) {
        textReply(res, `已创建 ${PROOF_FILE}。${MARKER}`);
      } else if (requests.length === 1) {
        toolReply(res, {
          id: 'call_ui_smoke_write',
          name: 'fs_write',
          args: { path: PROOF_FILE, content: PROOF_CONTENT },
        });
      } else {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `unexpected mock LLM request #${requests.length}` } }));
      }
    });
  });
  return {
    requests,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(`http://127.0.0.1:${server.address().port}`);
      });
    }),
    close: () => new Promise((resolve) => {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      server.close(() => resolve());
    }),
  };
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

function resolveElectron() {
  let electronPath;
  try {
    electronPath = require('electron');
  } catch (err) {
    throw new Error(
      `Cannot resolve the Electron binary via require('electron'): ${err.message}. ` +
      'Install it with "npm install" (or set ELECTRON_MIRROR for restricted networks).',
    );
  }
  if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
    throw new Error(
      `Electron binary is missing at ${String(electronPath)}. ` +
      'Reinstall the electron devDependency (check ELECTRON_MIRROR / cache).',
    );
  }
  return electronPath;
}

async function main() {
  const shotsDir = path.resolve(parseArgs(process.argv));

  // Electron needs a display server on Linux; skip with a distinct exit code there.
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    log('SKIP: headless Linux without DISPLAY/WAYLAND_DISPLAY; cannot run real Electron Chromium (exit code 2).');
    process.exit(2);
  }

  const electronExe = resolveElectron();
  log('Electron binary:', electronExe);
  fs.mkdirSync(shotsDir, { recursive: true });

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-ui-smoke-'));
  const home = path.join(tempRoot, 'home');
  const workspace = path.join(tempRoot, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const mock = createMockLlm();
  let child = null;
  let timedOut = false;
  let timer = null;
  let success = false;

  try {
    const llmUrl = await mock.listen();
    log('mock LLM:', `${llmUrl}/v1`);

    const config = {
      provider: 'mock',
      providers: {
        mock: {
          type: 'openai-compatible',
          baseUrl: `${llmUrl}/v1`,
          model: 'mock-model',
          apiKey: '',
        },
      },
      agent: { workspace },
      tools: { approval: 'ask', allow: [], deny: [] },
      memory: { autoExtract: false },
      embedding: { provider: 'hashed', dims: 384 },
      context: { requestTimeoutMs: 30000 },
      server: { host: '127.0.0.1', port: 0 },
      ui: { hotkey: 'CommandOrControl+Shift+Space', alwaysOnTop: false, hideOnBlur: false },
    };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8');
    log('SPA_HOME:', home);
    log('workspace:', workspace);

    const childEnv = {
      ...process.env,
      SPA_HOME: home,
      SPA_UI_SHOTS: shotsDir,
      SPA_UI_MARKER: MARKER,
      SPA_UI_PROOF_FILE: PROOF_FILE,
    };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    delete childEnv.SPA_SMOKE;

    child = spawn(electronExe, [MAIN_SCRIPT], {
      cwd: ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    log('spawned Electron pid:', child.pid);

    let sawMainOk = false;
    let stdoutRemainder = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutRemainder += chunk;
      let idx;
      while ((idx = stdoutRemainder.indexOf('\n')) >= 0) {
        const line = stdoutRemainder.slice(0, idx).replace(/\r$/, '');
        stdoutRemainder = stdoutRemainder.slice(idx + 1);
        if (line.trim() === 'UI_SMOKE_OK') {
          sawMainOk = true;
          continue;
        }
        process.stdout.write(line + '\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));

    const exitResult = await new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        log(`overall timeout (${OVERALL_TIMEOUT_MS}ms), killing Electron`);
        killChild(child);
      }, OVERALL_TIMEOUT_MS);
      child.once('error', (err) => {
        clearTimeout(timer);
        resolve({ code: -1, error: err });
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    if (exitResult.error) throw exitResult.error;
    if (timedOut) throw new Error(`Electron did not finish within ${OVERALL_TIMEOUT_MS}ms`);
    if (exitResult.code !== 0 || !sawMainOk) {
      throw new Error(`Electron exited with code=${exitResult.code} signal=${exitResult.signal || '-'} mainOk=${sawMainOk}`);
    }

    // Verify the mock LLM really saw the tool result and the tool wrote the expected file.
    const reqs = mock.requests;
    if (reqs.length < 2) throw new Error(`expected >=2 mock LLM requests, got ${reqs.length}`);
    const firstBody = JSON.stringify(reqs[0]);
    if (!firstBody.includes('fs_write') || !firstBody.includes(PROOF_FILE)) {
      throw new Error('first mock LLM request did not contain the fs_write tool definition');
    }
    const assistantCall = reqs[1]?.messages?.find((m) =>
      m.role === 'assistant' && (Array.isArray(m.tool_calls) || Array.isArray(m.toolCalls)));
    const toolArgs = assistantCall?.tool_calls?.[0]?.function?.arguments
      ?? assistantCall?.toolCalls?.[0]?.arguments;
    if (!toolArgs || !String(toolArgs).includes(PROOF_FILE) || !String(toolArgs).includes('SPA UI end-to-end smoke proof')) {
      throw new Error(`unexpected fs_write tool arguments: ${toolArgs}`);
    }
    const sawToolResult = reqs.slice(1).some((r) => (r.messages || []).some((m) =>
      m.role === 'tool' && m.name === 'fs_write' && String(m.content || '').includes(PROOF_FILE)));
    if (!sawToolResult) throw new Error('mock LLM never received the fs_write tool result');
    const proofPath = path.join(workspace, PROOF_FILE);
    const actual = fs.readFileSync(proofPath, 'utf8');
    if (actual !== PROOF_CONTENT) {
      throw new Error(`proof file content mismatch at ${proofPath}: ${JSON.stringify(actual)}`);
    }
    log('verified: approval -> fs_write tool result -> proof file content');
    log('screenshots:', shotsDir);
    log('PASS: mock LLM calls=' + reqs.length + ', proof=' + proofPath);
    success = true;
    console.log('UI_SMOKE_OK');
  } catch (err) {
    fail('FAILED:', (err && (err.stack || err.message)) || String(err));
    fail('mock LLM requests:', mock.requests.length);
    fail('temp SPA_HOME kept for debugging:', home);
    fail('screenshots:', shotsDir);
    process.exitCode = 1;
  } finally {
    if (timer) clearTimeout(timer);
    killChild(child);
    await mock.close();
    if (success) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

main();
