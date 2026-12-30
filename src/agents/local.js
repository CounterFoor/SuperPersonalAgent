/**
 * Local OpenAI-compatible worker adapter (e.g. Muse / llama.cpp / Ollama).
 *
 * Unlike the read-only DSH CLI adapter this adapter runs a small tool loop
 * directly against a local `/chat/completions` endpoint with a bounded tool
 * set (read_file, list_files, and optionally write_file / run_command), a hard
 * step limit, a token budget and a wall-clock timeout. File and command tools
 * are confined to the delegated `cwd`.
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
  tokenBudget: 16384,
  maxOutputTokens: 2048,
  temperature: 0.2,
  timeoutMs: 300000,
  commandTimeoutMs: 120000,
  maxOutputChars: 12000,
  maxToolOutputChars: 16000,
  permissions: 'write',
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

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeBaseUrl(raw) {
  return String(raw || LOCAL_AGENT_DEFAULTS.baseUrl).trim().replace(/\/+$/, '');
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

  async run({ input, cwd = undefined, sessionId = null, signal = undefined, onEvent = () => {}, maxSteps: maxStepsOverride = undefined } = {}) {
    const text = typeof input === 'string' ? input : String(input ?? '');
    if (!text.trim()) throw new Error('local worker requires non-empty input');
    if (!this.enabled) throw new Error('本地 Worker 适配器未启用（config.agents.local.enabled=true）');
    if (typeof this.fetchImpl !== 'function') throw new Error('当前运行环境缺少 fetch');
    const root = path.resolve(cwd || process.cwd());
    const rootReal = await fsp.realpath(root).catch(() => null);
    if (!rootReal) throw new Error(`工作目录不存在：${root}`);
    const permissions = this.config.permissions === 'read' ? 'read' : 'write';
    const configuredMaxSteps = clampInt(this.config.maxSteps, LOCAL_AGENT_DEFAULTS.maxSteps, 1, 50);
    const maxSteps = clampInt(maxStepsOverride, configuredMaxSteps, 1, 50);
    const tokenBudget = clampInt(this.config.tokenBudget, LOCAL_AGENT_DEFAULTS.tokenBudget, 0, 100000000);
    const timeoutMs = clampInt(this.config.timeoutMs, LOCAL_AGENT_DEFAULTS.timeoutMs, 1000, 3600000);
    const maxOutputChars = clampInt(this.config.maxOutputChars, LOCAL_AGENT_DEFAULTS.maxOutputChars, 500, 100000);
    const maxOutputTokens = clampInt(this.config.maxOutputTokens, LOCAL_AGENT_DEFAULTS.maxOutputTokens, 64, 32768);
    const temperature = Number.isFinite(Number(this.config.temperature))
      ? Math.min(2, Math.max(0, Number(this.config.temperature)))
      : LOCAL_AGENT_DEFAULTS.temperature;
    const model = String(this.config.model || LOCAL_AGENT_DEFAULTS.model).trim();
    const baseUrl = normalizeBaseUrl(this.config.baseUrl);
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
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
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
      costUsd: 0,
      ...extra,
    });

    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (controller.signal.aborted) {
          if (abortKind === 'timeout') return finish('failed', { reason: 'timeout', error: `local worker timed out after ${timeoutMs}ms` });
          throw makeAbortError();
        }
        if (tokenBudget > 0 && usage.totalTokens >= tokenBudget) {
          return finish('failed', { reason: 'budget_exceeded', error: `token budget exceeded (${usage.totalTokens}/${tokenBudget})` });
        }
        steps = step;
        const remaining = tokenBudget > 0 ? Math.max(1, tokenBudget - usage.totalTokens) : maxOutputTokens;
        const body = {
          model,
          messages,
          tools,
          tool_choice: 'auto',
          temperature,
          max_tokens: Math.min(maxOutputTokens, remaining),
          stream: false,
        };
        let response;
        try {
          response = await this.fetchImpl(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } catch (err) {
          if (abortKind === 'timeout') return finish('failed', { reason: 'timeout', error: `local worker timed out after ${timeoutMs}ms` });
          if (abortKind === 'aborted' || signal?.aborted) throw makeAbortError();
          return finish('failed', { reason: 'request_failed', error: redactAgentText(err?.message || String(err)) });
        }
        if (!response.ok) {
          const detail = redactAgentText((await response.text().catch(() => '')).slice(0, 500));
          return finish('failed', { reason: 'http_error', error: `local worker HTTP ${response.status}: ${detail}` });
        }
        let data;
        try {
          data = await response.json();
        } catch (err) {
          return finish('failed', { reason: 'bad_response', error: `local worker returned invalid JSON: ${redactAgentText(err?.message || String(err))}` });
        }
        const u = data?.usage || {};
        const inTok = clampInt(u.prompt_tokens ?? u.input_tokens ?? u.inputTokens, 0, 0, 1e9);
        const outTok = clampInt(u.completion_tokens ?? u.output_tokens ?? u.outputTokens, 0, 0, 1e9);
        usage.inputTokens += inTok;
        usage.outputTokens += outTok;
        usage.totalTokens = usage.inputTokens + usage.outputTokens;
        const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
        const message = choice?.message && typeof choice.message === 'object' ? choice.message : {};
        const content = typeof message.content === 'string' ? message.content : '';
        const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (content.trim()) lastAssistant = content;
        emit({
          type: 'local_step',
          step,
          tools: toolCalls.map((call) => call?.function?.name || 'unknown'),
          usage: { ...usage },
        });
        if (tokenBudget > 0 && usage.totalTokens > tokenBudget) {
          return finish('failed', { reason: 'budget_exceeded', error: `token budget exceeded (${usage.totalTokens}/${tokenBudget})` });
        }
        if (toolCalls.length === 0) {
          let summary = lastAssistant.trim() || '(local worker returned no text)';
          let truncated = false;
          if (summary.length > maxOutputChars) {
            summary = summary.slice(0, maxOutputChars) + '\n…[truncated]';
            truncated = true;
          }
          return finish('completed', { summary, truncated, reason: choice?.finish_reason || 'stop' });
        }
        const assistantMessage = { role: 'assistant', content: content || null, tool_calls: toolCalls };
        messages.push(assistantMessage);
        for (const call of toolCalls) {
          const name = String(call?.function?.name || '');
          const callId = String(call?.id || `call_${step}_${messages.length}`);
          let rawArgs = call?.function?.arguments;
          let args = {};
          try {
            args = typeof rawArgs === 'string' && rawArgs.trim() ? JSON.parse(rawArgs) : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
          } catch {
            messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify({ error: 'tool arguments was not valid JSON' }) });
            continue;
          }
          let result;
          try {
            result = await this._executeTool(name, args && typeof args === 'object' ? args : {}, { rootReal, permissions, signal: controller.signal });
          } catch (err) {
            result = { error: redactAgentText(err?.message || String(err)) };
          }
          const encoded = JSON.stringify(result ?? null);
          const limit = clampInt(this.config.maxToolOutputChars, 16000, 500, 100000);
          messages.push({ role: 'tool', tool_call_id: callId, content: encoded.length > limit ? encoded.slice(0, limit) + '…[truncated]' : encoded });
          emit({
            type: 'agent_tool_result',
            callId,
            tool: name,
            status: result && result.error ? 'error' : 'ok',
            ...(result && result.error ? { error: redactAgentText(result.error) } : {}),
          });
        }
      }
      return finish('failed', { reason: 'max_steps', error: `已达到最大步数（${maxSteps}），本地 Worker 已停止` });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      emit({ type: 'agent_status', phase: 'worker_end', adapter: 'local', model });
    }
  }
}

export default LocalOpenAIAdapter;
