/**
 * Local OpenAI-compatible worker adapter (e.g. Muse / llama.cpp / Ollama).
 *
 * Unlike the read-only DSH CLI adapter this adapter runs a small tool loop
 * directly against a local `/chat/completions` endpoint with a bounded tool
 * set (read_file, list_files, and optionally write_file / run_command), a hard
 * step limit, a token budget and a wall-clock timeout. File and command tools
 * are confined to the delegated `cwd`.
 *
 * Transport hardening (all quality-neutral):
 * - streaming SSE responses with resettable idle timeout (falls back to JSON),
 * - retries with backoff on 429/5xx/network errors,
 * - per-endpoint concurrency semaphore (default 3, matching Muse's effective
 *   admission capacity so bursts queue instead of failing with 429),
 * - read-only tool calls in one step run concurrently; results are always
 *   appended in the original tool-call order,
 * - identical read_file/list_files calls are cached for the run and the cache
 *   is invalidated by any write_file/run_command,
 * - request/response timing header and per-step latency/token metrics.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { redactAgentText } from './dsh.js';

export const LOCAL_AGENT_DEFAULTS = Object.freeze({
  enabled: false,
  baseUrl: 'http://127.0.0.1:8000/v1',
  model: 'glimmer_1_5',
  apiKey: '',
  maxSteps: 8,
  tokenBudget: 65536,
  maxOutputTokens: 16384,
  temperature: 0.2,
  timeoutMs: 600000,
  commandTimeoutMs: 120000,
  maxOutputChars: 12000,
  maxToolOutputChars: 16000,
  permissions: 'write',
  stream: true,
  maxConcurrent: 3,
  maxRetries: 2,
  retryBaseDelayMs: 500,
  idleTimeoutMs: 60000,
  reasoningEffort: '',
});

const TOOL_SCHEMAS = Object.freeze({
  read_file: {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the working directory. Returns numbered lines.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the working directory.' },
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  list_files: {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in a directory inside the working directory.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Directory relative to the working directory (default ".").' } },
        required: [],
        additionalProperties: false,
      },
    },
  },
  write_file: {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 text file inside the working directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  run_command: {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the working directory (short build/test commands only).',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
});

const READ_ONLY_TOOLS = new Set(['read_file', 'list_files']);
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

// Per-endpoint concurrency gates shared by every adapter instance in-process.
const endpointSemaphores = new Map();

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeBaseUrl(raw) {
  return String(raw || LOCAL_AGENT_DEFAULTS.baseUrl).trim().replace(/\/+$/, '');
}

function normalizeReasoningEffort(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return REASONING_EFFORTS.has(s) ? s : '';
}

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function makeAbortError() {
  const err = new Error('local worker aborted');
  err.name = 'AbortError';
  err.code = 'ABORTED';
  return err;
}

function makeHttpError(status, bodyText, retryAfterMs) {
  const err = new Error(`HTTP ${status}: ${String(bodyText || '').slice(0, 300)}`);
  err.status = status;
  err.bodySnippet = String(bodyText || '').slice(0, 500);
  if (Number.isFinite(retryAfterMs)) err.retryAfterMs = retryAfterMs;
  return err;
}

function makeBadResponseError(message) {
  const err = new Error(message);
  err.code = 'bad_response';
  err.retryable = false;
  return err;
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.retryable === false || err.code === 'bad_response') return false;
  if (typeof err.status === 'number' && err.status > 0) return RETRYABLE_STATUS.has(err.status);
  return true;
}

function getEndpointSemaphore(key, limit) {
  let sem = endpointSemaphores.get(key);
  if (!sem) {
    sem = { limit, active: 0, queue: [] };
    endpointSemaphores.set(key, sem);
  }
  return sem;
}

function pumpSemaphore(sem) {
  while (sem.active < sem.limit && sem.queue.length > 0) {
    const waiter = sem.queue.shift();
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    sem.active += 1;
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      sem.active = Math.max(0, sem.active - 1);
      pumpSemaphore(sem);
    });
  }
}

function acquireSemaphore(sem, signal) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  if (sem.active < sem.limit) {
    sem.active += 1;
    let released = false;
    return Promise.resolve(() => {
      if (released) return;
      released = true;
      sem.active = Math.max(0, sem.active - 1);
      pumpSemaphore(sem);
    });
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal: signal || null, onAbort: null };
    if (signal) {
      waiter.onAbort = () => {
        const idx = sem.queue.indexOf(waiter);
        if (idx >= 0) sem.queue.splice(idx, 1);
        reject(makeAbortError());
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    sem.queue.push(waiter);
  });
}

function sleepAbortable(ms, signal) {
  if (!(Number(ms) > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function parseTimingsHeader(headers) {
  try {
    if (!headers || typeof headers.get !== 'function') return null;
    const raw = headers.get('x-muse-inference-timings') || headers.get('x-glimmer-timings');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const out = {};
    for (const key of ['ttft_ms', 'prefill_tok_s', 'decode_tok_s']) {
      const n = Number(parsed[key]);
      if (Number.isFinite(n)) out[key] = n;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

function localSystemPrompt({ cwd, permissions }) {
  const canWrite = permissions === 'write';
  return [
    'You are a local coding worker delegated by SPA.',
    `Working directory: ${cwd}`,
    'Use the provided tools to inspect and edit ONLY files inside the working directory.',
    canWrite
      ? 'Prefer small targeted edits. Run relevant tests when practical. Then finish with a concise report listing changed files, test results and unresolved issues.'
      : 'This run is read-only: inspect files and report findings; do not attempt writes or commands.',
    'Never reveal secrets or environment variables in your final answer.',
  ].join('\n');
}

async function runShell(command, { cwd, timeoutMs, signal, maxBytes }) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const file = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
    let child;
    try {
      child = spawn(file, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ exitCode: -1, output: String(err?.message || err) });
      return;
    }
    let output = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const append = (chunk) => {
      if (truncated) return;
      output += chunk.toString('utf8');
      if (output.length > maxBytes) {
        output = output.slice(0, maxBytes);
        truncated = true;
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const kill = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; kill(); }, timeoutMs) : null;
    timer?.unref?.();
    const onAbort = () => kill();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const finish = (exitCode, extra = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ exitCode, output: (output + extra).slice(0, maxBytes), truncated, timedOut });
    };
    child.on('error', (err) => finish(-1, '\n' + (err?.message || String(err))));
    child.on('close', (code) => finish(typeof code === 'number' ? code : -1));
  });
}

/**
 * Parse an OpenAI-compatible SSE stream into a single assistant message.
 * Handles content/reasoning content deltas and streamed tool-call fragments.
 */
async function consumeSSE(body, { idleTimeoutMs, onIdleTimeout, onChunk } = {}) {
  let buffer = '';
  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage = null;
  const toolCalls = new Map();

  let idleTimer = null;
  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const resetIdle = () => {
    clearIdle();
    if (!(Number(idleTimeoutMs) > 0)) return;
    idleTimer = setTimeout(() => {
      try { onIdleTimeout?.(); } catch { /* ignore */ }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const applyPayload = (payload) => {
    if (!payload || payload === '[DONE]') return;
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      return;
    }
    if (data.error) {
      throw makeBadResponseError('Muse error: ' + (data.error.message || JSON.stringify(data.error)));
    }
    if (data.usage) usage = data.usage;
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};
    if (typeof delta.content === 'string') content += delta.content;
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        const index = Number.isInteger(part?.index) ? part.index : 0;
        let cur = toolCalls.get(index);
        if (!cur) {
          cur = {
            id: typeof part?.id === 'string' && part.id ? part.id : `call_${index}`,
            type: part?.type || 'function',
            function: { name: '', arguments: '' },
          };
          toolCalls.set(index, cur);
        }
        if (typeof part?.id === 'string' && part.id) cur.id = part.id;
        if (typeof part?.type === 'string' && part.type) cur.type = part.type;
        if (part?.function && typeof part.function === 'object') {
          if (typeof part.function.name === 'string' && part.function.name) {
            cur.function.name = cur.function.name ? cur.function.name : part.function.name;
          }
          if (typeof part.function.arguments === 'string') cur.function.arguments += part.function.arguments;
        }
      }
    }
  };

  const drainBuffer = () => {
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      applyPayload(line.slice(5).trim());
    }
  };

  const decoder = new TextDecoder();
  resetIdle();
  try {
    for await (const chunk of body) {
      resetIdle();
      try { onChunk?.(); } catch { /* ignore */ }
      buffer += decoder.decode(chunk, { stream: true });
      drainBuffer();
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const rest = buffer.split('\n');
      for (const raw of rest) {
        const line = raw.replace(/\r$/, '');
        if (!line.startsWith('data:')) continue;
        applyPayload(line.slice(5).trim());
      }
    }
  } finally {
    clearIdle();
  }

  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size > 0) {
    message.tool_calls = [...toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, value]) => value);
  }
  return {
    message,
    finishReason: finishReason || (toolCalls.size > 0 ? 'tool_calls' : 'stop'),
    usage,
  };
}

export class LocalOpenAIAdapter {
  constructor({ config = {}, env = process.env, fetchImpl = globalThis.fetch } = {}) {
    this.config = { ...LOCAL_AGENT_DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
    this.env = env || {};
    this.fetchImpl = fetchImpl;
    this.id = 'local';
    this.label = '本地 OpenAI 兼容 Worker（Muse）';
    this.kind = 'local-openai';
    this.enabled = this.config.enabled === true;
  }

  describe() {
    const baseUrl = normalizeBaseUrl(this.config.baseUrl);
    let host = baseUrl;
    try { host = new URL(baseUrl).host; } catch { /* keep raw */ }
    return {
      id: this.id,
      label: this.label,
      kind: this.kind,
      enabled: this.enabled,
      available: this.enabled && typeof this.fetchImpl === 'function',
      baseUrl,
      host,
      model: String(this.config.model || ''),
      permissions: this.config.permissions === 'read' ? 'read' : 'write',
      maxSteps: clampInt(this.config.maxSteps, LOCAL_AGENT_DEFAULTS.maxSteps, 1, 50),
      tokenBudget: clampInt(this.config.tokenBudget, LOCAL_AGENT_DEFAULTS.tokenBudget, 0, 100000000),
      maxOutputTokens: clampInt(this.config.maxOutputTokens, LOCAL_AGENT_DEFAULTS.maxOutputTokens, 64, 32768),
      maxConcurrent: clampInt(this.config.maxConcurrent, LOCAL_AGENT_DEFAULTS.maxConcurrent, 1, 32),
      stream: this.config.stream !== false,
      ...(!this.enabled ? { reason: '本地 Worker 未启用（config.agents.local.enabled=false）' } : {}),
    };
  }

  _resolveInside(rootReal, rawPath, { mustBeRelative = true } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error('path 不能为空');
    const input = rawPath.trim();
    if (path.isAbsolute(input)) throw new Error('path 必须是工作目录内的相对路径');
    const candidate = path.resolve(rootReal, input);
    if (!isInside(rootReal, candidate)) throw new Error('path 超出工作目录边界');
    return candidate;
  }

  async _executeTool(name, args, ctx) {
    const { rootReal, permissions, signal } = ctx;
    if (permissions !== 'write' && (name === 'write_file' || name === 'run_command')) {
      return { error: '当前本地 Worker 为只读模式，禁止该工具' };
    }
    if (name === 'list_files') {
      const dir = this._resolveInside(rootReal, typeof args.path === 'string' && args.path ? args.path : '.');
      const real = await fsp.realpath(dir).catch(() => null);
      if (!real || !isInside(rootReal, real)) return { error: '目录不存在或超出工作目录边界' };
      const entries = await fsp.readdir(real, { withFileTypes: true });
      return { entries: entries.slice(0, 300).map((e) => (e.isDirectory() ? e.name + '/' : e.name)) };
    }
    if (name === 'read_file') {
      const target = this._resolveInside(rootReal, args.path);
      const real = await fsp.realpath(target).catch(() => null);
      if (!real || !isInside(rootReal, real)) return { error: '文件不存在或超出工作目录边界' };
      const stat = await fsp.stat(real);
      if (!stat.isFile()) return { error: '不是普通文件' };
      if (stat.size > 1024 * 1024) return { error: '文件过大（最大 1MB）' };
      const raw = await fsp.readFile(real, 'utf8');
      const lines = raw.split(/\r?\n/);
      const start = clampInt(args.start_line, 1, 1, Math.max(1, lines.length));
      const end = clampInt(args.end_line, lines.length, start, lines.length);
      const maxChars = clampInt(this.config.maxToolOutputChars, 16000, 500, 100000);
      let out = '';
      for (let i = start; i <= end; i++) {
        const line = `${i}: ${lines[i - 1]}\n`;
        if (out.length + line.length > maxChars) {
          out += `…[truncated at line ${i}]`;
          break;
        }
        out += line;
      }
      return { path: args.path, content: out };
    }
    if (name === 'write_file') {
      if (typeof args.content !== 'string') return { error: 'content 必须是字符串' };
      const target = this._resolveInside(rootReal, args.path);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const parentReal = await fsp.realpath(path.dirname(target));
      if (!isInside(rootReal, parentReal)) return { error: '写入路径超出工作目录边界' };
      const finalPath = path.join(parentReal, path.basename(target));
      try {
        const existing = await fsp.lstat(finalPath);
        if (existing.isSymbolicLink()) return { error: '拒绝写入符号链接' };
      } catch { /* file may not exist */ }
      await fsp.writeFile(finalPath, args.content, 'utf8');
      return { ok: true, path: args.path, bytes: Buffer.byteLength(args.content, 'utf8') };
    }
    if (name === 'run_command') {
      if (typeof args.command !== 'string' || !args.command.trim()) return { error: 'command 不能为空' };
      const result = await runShell(args.command, {
        cwd: rootReal,
        timeoutMs: clampInt(this.config.commandTimeoutMs, 120000, 100, 600000),
        signal,
        maxBytes: clampInt(this.config.maxToolOutputChars, 16000, 500, 100000),
      });
      return result;
    }
    return { error: `未知工具：${name}` };
  }

  /**
   * Executes exactly one tool call, with read caching for read-only tools.
   * Non-read tools clear the read cache before and after they run.
   */
  async _executeToolCall(parsed, step, ctx) {
    const { name, args, callId } = parsed;
    const isReadOnly = READ_ONLY_TOOLS.has(name);
    const cacheKey = isReadOnly
      ? `${name}:${name === 'read_file'
        ? `${String(args.path ?? '')}:${args.start_line ?? ''}:${args.end_line ?? ''}`
        : String(args.path ?? '.')}`
      : null;
    if (cacheKey && ctx.readCache.has(cacheKey)) {
      return { result: ctx.readCache.get(cacheKey), cached: true };
    }
    if (!isReadOnly) ctx.readCache.clear();
    let result;
    try {
      result = await this._executeTool(name, args, ctx);
    } catch (err) {
      result = { error: redactAgentText(err?.message || String(err)) };
    }
    if (!isReadOnly) ctx.readCache.clear();
    if (cacheKey && result && !result.error) ctx.readCache.set(cacheKey, result);
    return { result, cached: false };
  }

  async _requestCompletion({ baseUrl, apiKey, body, signal, idleTimeoutMs, onIdleTimeout }) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    headers['x-muse-inference-timings'] = '1';
    const response = await this.fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let retryAfterMs;
      const raRaw = response.headers?.get?.('retry-after');
      if (raRaw !== null && raRaw !== undefined) {
        const ra = Number(raRaw);
        if (Number.isFinite(ra) && ra >= 0) retryAfterMs = Math.min(10000, Math.round(ra * 1000));
      }
      throw makeHttpError(response.status, text, retryAfterMs);
    }
    const timings = parseTimingsHeader(response.headers);
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    const streamRequested = body.stream === true;
    if (streamRequested && response.body && contentType.includes('text/event-stream')) {
      const streamed = await consumeSSE(response.body, { idleTimeoutMs, onIdleTimeout });
      return { ...streamed, timings };
    }
    // Non-streaming response (or a server that ignored stream:true).
    let data;
    try {
      data = await response.json();
    } catch (err) {
      throw makeBadResponseError('local worker returned invalid JSON: ' + redactAgentText(err?.message || String(err)));
    }
    if (data?.error) {
      throw makeBadResponseError('local worker error: ' + (data.error.message || JSON.stringify(data.error)));
    }
    const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
    if (!choice) throw makeBadResponseError('local worker returned no choices');
    return {
      message: choice.message && typeof choice.message === 'object' ? choice.message : {},
      finishReason: choice.finish_reason || (Array.isArray(choice.message?.tool_calls) && choice.message.tool_calls.length ? 'tool_calls' : 'stop'),
      usage: data.usage || null,
      timings,
    };
  }

  async run({ input, cwd = undefined, sessionId = null, signal = undefined, onEvent = () => {}, maxSteps: maxStepsOverride = undefined } = {}) {
    const text = typeof input === 'string' ? input : String(input ?? '');
    if (!text.trim()) throw new Error('local worker requires non-empty input');
    if (!this.enabled) throw new Error('本地 Worker 适配器未启用（config.agents.local.enabled=true）');
    if (typeof this.fetchImpl !== 'function') throw new Error('当前运行环境缺少 fetch');
    const root = path.resolve(cwd || process.cwd());
    const rootReal = await fsp.realpath(root).catch(() => null);
    if (!rootReal) throw new Error(`工作目录不存在：${root}`);
    const startedAt = Date.now();
    const permissions = this.config.permissions === 'read' ? 'read' : 'write';
    const configuredMaxSteps = clampInt(this.config.maxSteps, LOCAL_AGENT_DEFAULTS.maxSteps, 1, 50);
    const maxSteps = clampInt(maxStepsOverride, configuredMaxSteps, 1, 50);
    const tokenBudget = clampInt(this.config.tokenBudget, LOCAL_AGENT_DEFAULTS.tokenBudget, 0, 100000000);
    const timeoutMs = clampInt(this.config.timeoutMs, LOCAL_AGENT_DEFAULTS.timeoutMs, 1000, 3600000);
    const maxOutputChars = clampInt(this.config.maxOutputChars, LOCAL_AGENT_DEFAULTS.maxOutputChars, 500, 100000);
    const maxOutputTokens = clampInt(this.config.maxOutputTokens, LOCAL_AGENT_DEFAULTS.maxOutputTokens, 64, 32768);
    const maxToolOutputChars = clampInt(this.config.maxToolOutputChars, LOCAL_AGENT_DEFAULTS.maxToolOutputChars, 500, 100000);
    const maxConcurrent = clampInt(this.config.maxConcurrent, LOCAL_AGENT_DEFAULTS.maxConcurrent, 1, 32);
    const maxRetries = clampInt(this.config.maxRetries, LOCAL_AGENT_DEFAULTS.maxRetries, 0, 5);
    const retryBaseDelayMs = clampInt(this.config.retryBaseDelayMs, LOCAL_AGENT_DEFAULTS.retryBaseDelayMs, 0, 30000);
    const idleTimeoutMs = clampInt(this.config.idleTimeoutMs, LOCAL_AGENT_DEFAULTS.idleTimeoutMs, 1000, 600000);
    const stream = this.config.stream !== false;
    const reasoningEffort = normalizeReasoningEffort(this.config.reasoningEffort);
    const temperature = Number.isFinite(Number(this.config.temperature))
      ? Math.min(2, Math.max(0, Number(this.config.temperature)))
      : LOCAL_AGENT_DEFAULTS.temperature;
    const model = String(this.config.model || LOCAL_AGENT_DEFAULTS.model).trim();
    const baseUrl = normalizeBaseUrl(this.config.baseUrl);
    const apiKey = this.config.apiKey ? String(this.config.apiKey) : '';
    const controller = new AbortController();
    let abortKind = null;
    const onAbort = () => { abortKind = 'aborted'; controller.abort(); };
    if (signal) {
      if (signal.aborted) throw makeAbortError();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => { abortKind = 'timeout'; controller.abort(); }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const toolNames = ['read_file', 'list_files'];
    if (permissions === 'write') toolNames.push('write_file', 'run_command');
    const tools = toolNames.map((name) => TOOL_SCHEMAS[name]);
    const messages = [
      { role: 'system', content: localSystemPrompt({ cwd: rootReal, permissions }) },
      { role: 'user', content: text },
    ];
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0 };
    const readCache = new Map();
    let steps = 0;
    let lastAssistant = '';
    const emit = (event) => {
      try { onEvent(event); } catch { /* listener errors never break the worker */ }
    };
    emit({ type: 'agent_status', phase: 'worker_start', adapter: 'local', model });

    const finish = (status, extra = {}) => ({
      adapter: 'local',
      provider: 'local',
      model,
      summary: extra.summary ?? lastAssistant,
      truncated: false,
      sessionId: sessionId ?? null,
      steps,
      usage: { ...usage },
      verified: false,
      status,
      costUsd: null,
      durationMs: Date.now() - startedAt,
      ...extra,
    });

    const timeoutOutcome = () => {
      if (abortKind === 'timeout') {
        return finish('failed', { reason: 'timeout', error: `local worker timed out after ${timeoutMs}ms` });
      }
      if (abortKind === 'idle_timeout') {
        return finish('failed', { reason: 'timeout', error: `local worker stream idle timeout after ${idleTimeoutMs}ms` });
      }
      return null;
    };

    let releaseSlot = null;
    try {
      const sem = getEndpointSemaphore(baseUrl, maxConcurrent);
      try {
        releaseSlot = await acquireSemaphore(sem, controller.signal);
      } catch (err) {
        if (signal?.aborted || abortKind === 'aborted') throw makeAbortError();
        const outcome = timeoutOutcome();
        if (outcome) return outcome;
        throw err;
      }

      for (let step = 1; step <= maxSteps; step += 1) {
        if (controller.signal.aborted) {
          const outcome = timeoutOutcome();
          if (outcome) return outcome;
          throw makeAbortError();
        }
        if (tokenBudget > 0 && usage.totalTokens >= tokenBudget) {
          return finish('failed', { reason: 'budget_exceeded', error: `token budget exceeded (${usage.totalTokens}/${tokenBudget})` });
        }
        steps = step;
        const stepStart = Date.now();
        const body = {
          model,
          messages,
          tools,
          tool_choice: 'auto',
          temperature,
          max_tokens: maxOutputTokens,
          stream,
          ...(stream ? { stream_options: { include_usage: true } } : {}),
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        };

        let completion = null;
        let lastErr = null;
        let attempts = 0;
        const maxAttempts = 1 + maxRetries;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          attempts = attempt;
          if (controller.signal.aborted) break;
          try {
            completion = await this._requestCompletion({
              baseUrl,
              apiKey,
              body,
              signal: controller.signal,
              idleTimeoutMs,
              onIdleTimeout: () => { abortKind = 'idle_timeout'; controller.abort(); },
            });
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            if (controller.signal.aborted) break;
            if (!isRetryableError(err) || attempt >= maxAttempts) break;
            const delayMs = Number.isFinite(err?.retryAfterMs)
              ? err.retryAfterMs
              : Math.min(5000, retryBaseDelayMs * (2 ** (attempt - 1)));
            emit({
              type: 'local_retry',
              step,
              attempt,
              status: typeof err?.status === 'number' ? err.status : null,
              error: redactAgentText(err?.message || String(err)),
              delayMs,
            });
            try {
              await sleepAbortable(delayMs, controller.signal);
            } catch {
              break;
            }
          }
        }

        if (controller.signal.aborted) {
          const outcome = timeoutOutcome();
          if (outcome) return outcome;
          if (signal?.aborted || abortKind === 'aborted') throw makeAbortError();
        }
        if (!completion) {
          if (signal?.aborted || abortKind === 'aborted') throw makeAbortError();
          const outcome = timeoutOutcome();
          if (outcome) return outcome;
          const err = lastErr || new Error('local worker request failed');
          if (err?.code === 'bad_response') {
            return finish('failed', { reason: 'bad_response', error: redactAgentText(err.message) });
          }
          if (typeof err?.status === 'number' && err.status > 0) {
            return finish('failed', {
              reason: 'http_error',
              error: `local worker HTTP ${err.status}: ${redactAgentText(err.bodySnippet ?? '')}`,
            });
          }
          return finish('failed', { reason: 'request_failed', error: redactAgentText(err?.message || String(err)) });
        }

        const message = completion.message && typeof completion.message === 'object' ? completion.message : {};
        const content = typeof message.content === 'string' ? message.content : '';
        const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
        const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        const finishReason = completion.finishReason || (toolCalls.length ? 'tool_calls' : 'stop');

        const u = completion.usage && typeof completion.usage === 'object' ? completion.usage : {};
        const inTok = clampInt(u.prompt_tokens ?? u.input_tokens ?? u.inputTokens, 0, 0, 1e9);
        const outTok = clampInt(u.completion_tokens ?? u.output_tokens ?? u.outputTokens, 0, 0, 1e9);
        const reasoningTok = clampInt(
          u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens,
          0, 0, 1e9,
        );
        const cachedTok = clampInt(
          u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens,
          0, 0, 1e9,
        );
        usage.inputTokens += inTok;
        usage.outputTokens += outTok;
        usage.reasoningTokens += reasoningTok;
        usage.cachedTokens += cachedTok;
        usage.totalTokens = usage.inputTokens + usage.outputTokens;
        if (content.trim()) lastAssistant = content;

        emit({
          type: 'local_step',
          step,
          tools: toolCalls.map((call) => call?.function?.name || 'unknown'),
          usage: { ...usage },
          durationMs: Date.now() - stepStart,
          attempts,
          finishReason,
          timings: completion.timings || null,
          stepUsage: {
            inputTokens: inTok,
            outputTokens: outTok,
            reasoningTokens: reasoningTok,
            cachedTokens: cachedTok,
          },
          ...(reasoning ? { reasoningChars: reasoning.length } : {}),
        });

        if (toolCalls.length === 0) {
          const hitLength = finishReason === 'length';
          let summary = lastAssistant.trim();
          if (!summary) {
            summary = hitLength ? '(输出因 max_tokens 截断，未返回正文)' : '(local worker returned no text)';
          }
          let truncated = hitLength;
          if (summary.length > maxOutputChars) {
            summary = summary.slice(0, maxOutputChars) + '\n…[truncated]';
            truncated = true;
          }
          return finish(hitLength ? 'truncated' : 'completed', {
            summary,
            truncated,
            reason: finishReason,
            finishReason,
          });
        }

        // Budget is a loop guard: once the budget is exhausted we stop before
        // issuing more tool steps, but a completed final answer is never failed.
        if (tokenBudget > 0 && usage.totalTokens > tokenBudget) {
          return finish('failed', { reason: 'budget_exceeded', error: `token budget exceeded (${usage.totalTokens}/${tokenBudget})` });
        }

        messages.push({ role: 'assistant', content: content || null, tool_calls: toolCalls });

        const parsedCalls = toolCalls.map((call, index) => {
          const name = String(call?.function?.name || '');
          const callId = String(call?.id || `call_${step}_${index}`);
          let args = {};
          let parseError = false;
          try {
            const rawArgs = call?.function?.arguments;
            args = typeof rawArgs === 'string' && rawArgs.trim()
              ? JSON.parse(rawArgs)
              : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
            if (!args || typeof args !== 'object') args = {};
          } catch {
            parseError = true;
          }
          return { name, callId, args, parseError };
        });

        const ctx = { rootReal, permissions, signal: controller.signal, readCache };
        const runOne = async (p) => {
          if (p.parseError) return { result: { error: 'tool arguments was not valid JSON' }, cached: false };
          return this._executeToolCall(p, step, ctx);
        };
        let outcomes;
        if (parsedCalls.length > 1 && parsedCalls.every((p) => READ_ONLY_TOOLS.has(p.name))) {
          outcomes = await Promise.all(parsedCalls.map((p) => runOne(p)));
        } else {
          outcomes = [];
          for (const p of parsedCalls) outcomes.push(await runOne(p));
        }

        for (let i = 0; i < parsedCalls.length; i += 1) {
          const p = parsedCalls[i];
          const { result, cached } = outcomes[i];
          const encoded = JSON.stringify(result ?? null);
          messages.push({
            role: 'tool',
            tool_call_id: p.callId,
            content: encoded.length > maxToolOutputChars ? encoded.slice(0, maxToolOutputChars) + '…[truncated]' : encoded,
          });
          emit({
            type: 'agent_tool_result',
            callId: p.callId,
            tool: p.name,
            status: result && result.error ? 'error' : 'ok',
            ...(cached ? { cached: true } : {}),
            ...(result && result.error ? { error: redactAgentText(result.error) } : {}),
          });
        }
      }
      return finish('failed', { reason: 'max_steps', error: `已达到最大步数（${maxSteps}），本地 Worker 已停止` });
    } finally {
      if (releaseSlot) releaseSlot();
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      emit({ type: 'agent_status', phase: 'worker_end', adapter: 'local', model });
    }
  }
}

export default LocalOpenAIAdapter;
