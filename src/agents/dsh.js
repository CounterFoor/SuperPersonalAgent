/**
 * DSH (DeepSeek Harness) headless CLI adapter.
 *
 * Runs `dsh --profile headless --json ... -` as an external agent, feeds the
 * task through stdin and translates the NDJSON event stream into normalized
 * `agent_*` events. The adapter is read-only by default: callers cannot
 * override permissionMode / approvalPolicy through tool arguments.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import readline from 'node:readline';

export const DSH_DEFAULTS = Object.freeze({
  enabled: true,
  command: 'dsh',
  profile: 'headless',
  permissionMode: 'read-only',
  approvalPolicy: 'never',
  addDirs: [],
  timeoutMs: 600000,
  maxOutputChars: 12000,
});

export const DSH_PERMISSION_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access']);
export const DSH_APPROVAL_POLICIES = Object.freeze(['ask', 'never']);

/** Redact common secret shapes from text that leaves the adapter. */
export function redactAgentText(text) {
  let s = typeof text === 'string' ? text : String(text ?? '');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  s = s.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  s = s.replace(/\b(api[_-]?key|access[_-]?token|token|secret|password)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"',;]+)/gi, '$1$2[REDACTED]');
  return s;
}

function redactValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactAgentText(value);
  if (typeof value !== 'object') return value;
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value).slice(0, 50)) out[key] = redactValue(item, depth + 1);
  return out;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function windowsExts(env) {
  const raw = String(env?.PATHEXT || '.COM;.EXE;.BAT;.CMD');
  const exts = raw.split(';').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return exts.includes('') ? exts : ['', ...exts];
}

/** Resolve a command name (or explicit path) into an existing file path. */
export function locateCommand(command, env = process.env) {
  const cmd = String(command || '').trim();
  if (!cmd) return null;
  const hasSep = cmd.includes('/') || cmd.includes('\\');
  if (hasSep || path.isAbsolute(cmd)) {
    const resolved = path.resolve(cmd);
    if (isFile(resolved)) return resolved;
    if (process.platform === 'win32' && !path.extname(resolved)) {
      for (const ext of windowsExts(env)) {
        const candidate = resolved + ext;
        if (isFile(candidate)) return candidate;
      }
    }
    return null;
  }
  const pathVar = env?.PATH ?? env?.Path ?? env?.path ?? '';
  const dirs = String(pathVar).split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? windowsExts(env) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

export function normalizeSessionId(sessionId) {
  if (sessionId === null || sessionId === undefined) return null;
  if (typeof sessionId !== 'string') throw new Error('session_id 必须是字符串');
  const value = sessionId.trim();
  if (!value) return null;
  if (value.length > 200) throw new Error('session_id 过长（最多 200 字符）');
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error('session_id 不能包含控制字符');
  return value;
}

function quoteCmdArg(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[\s"&|<>^()%!;,]/.test(s)) return s;
  return '"' + s.replace(/"/g, '\\"') + '"';
}

/**
 * Build the spawn invocation. On Windows, .cmd/.bat files must run through
 * cmd.exe with verbatim arguments (Node refuses to spawn them directly).
 */
export function buildInvocation(file, args, env = process.env) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const comspec = env?.ComSpec || env?.COMSPEC || env?.comspec || 'cmd.exe';
    const line = [file, ...args].map(quoteCmdArg).join(' ');
    return { file: comspec, args: ['/d', '/s', '/c', '"' + line + '"'], options: { windowsVerbatimArguments: true } };
  }
  return { file, args: [...args], options: {} };
}

function killTree(child, env = process.env) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        env: env && typeof env === 'object' ? env : process.env,
      });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }, 1500);
  if (typeof timer.unref === 'function') timer.unref();
}

export class DshAdapter {
  constructor({ config = {}, env = process.env } = {}) {
    this.id = 'dsh';
    this.label = 'DSH (DeepSeek Harness) CLI';
    this.kind = 'external-cli';
    this.env = env && typeof env === 'object' ? env : process.env;
    const userCfg = config && typeof config === 'object' ? config : {};
    this.config = { ...DSH_DEFAULTS, ...userCfg };
    this.enabled = this.config.enabled !== false;
    const envBin = typeof this.env.SPA_DSH_BIN === 'string' ? this.env.SPA_DSH_BIN.trim() : '';
    this.command = envBin || String(this.config.command || 'dsh').trim() || 'dsh';
    this.profile = typeof this.config.profile === 'string' && this.config.profile.trim() ? this.config.profile.trim() : 'headless';
    this.permissionMode = String(this.config.permissionMode ?? DSH_DEFAULTS.permissionMode);
    this.approvalPolicy = String(this.config.approvalPolicy ?? DSH_DEFAULTS.approvalPolicy);
    this.addDirs = Array.isArray(this.config.addDirs) ? this.config.addDirs.map((d) => String(d)) : [];
    const t = Number(this.config.timeoutMs);
    this.timeoutMs = Number.isFinite(t) && t > 0 ? Math.floor(t) : DSH_DEFAULTS.timeoutMs;
    const m = Number(this.config.maxOutputChars);
    this.maxOutputChars = Number.isFinite(m) && m > 0 ? Math.floor(m) : DSH_DEFAULTS.maxOutputChars;
  }

  /** Configuration problems that would make a run unsafe or fail fast. */
  configError() {
    if (!DSH_PERMISSION_MODES.includes(this.permissionMode)) {
      return 'agents.dsh.permissionMode 非法："' + this.permissionMode + '"（可用：' + DSH_PERMISSION_MODES.join(' | ') + '）';
    }
    if (!DSH_APPROVAL_POLICIES.includes(this.approvalPolicy)) {
      return 'agents.dsh.approvalPolicy 非法："' + this.approvalPolicy + '"（可用：' + DSH_APPROVAL_POLICIES.join(' | ') + '）';
    }
    if (!this.profile) return 'agents.dsh.profile 不能为空';
    for (const dir of this.addDirs) {
      if (!path.isAbsolute(dir)) return 'agents.dsh.addDirs 必须是绝对路径："' + dir + '"';
    }
    return null;
  }

  buildArgs({ sessionId = null } = {}) {
    const cfgErr = this.configError();
    if (cfgErr) throw new Error(cfgErr);
    const sid = normalizeSessionId(sessionId);
    const args = ['--profile', this.profile, '--json'];
    if (sid) args.push('--session-id', sid);
    args.push('--permission-mode', this.permissionMode, '--approval-policy', this.approvalPolicy);
    for (const dir of this.addDirs) args.push('--add-dir', dir);
    args.push('-');
    return args;
  }

  async describe() {
    const located = this.enabled ? locateCommand(this.command, this.env) : null;
    const info = {
      id: this.id,
      label: this.label,
      kind: this.kind,
      enabled: this.enabled,
      available: false,
      command: this.command,
      profile: this.profile,
      permissionMode: this.permissionMode,
      approvalPolicy: this.approvalPolicy,
      ...(located ? { resolvedPath: located } : {}),
    };
    if (!this.enabled) {
      info.reason = '已在 config.json 中禁用（agents.dsh.enabled=false）';
      return info;
    }
    if (!located) {
      info.reason = '未找到命令 "' + this.command + '"。请安装 DSH，或在 config.json 的 agents.dsh.command 配置可执行文件路径（也可用环境变量 SPA_DSH_BIN）。';
      return info;
    }
    const cfgErr = this.configError();
    if (cfgErr) {
      info.reason = cfgErr;
      return info;
    }
    info.available = true;
    return info;
  }

  async run({ input, cwd = undefined, sessionId = null, signal = undefined, onEvent = () => {} } = {}) {
    if (!this.enabled) throw new Error('dsh 适配器已禁用（agents.dsh.enabled=false）');
    const text = typeof input === 'string' ? input : String(input ?? '');
    if (!text.trim()) throw new Error('delegateTask 需要非空的 input');
    const args = this.buildArgs({ sessionId });
    if (signal?.aborted) {
      return {
        adapter: 'dsh', summary: '', truncated: false, sessionId: normalizeSessionId(sessionId),
        steps: 0, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, verified: false,
        status: 'failed', exitCode: null, error: 'dsh 运行已取消',
      };
    }
    const located = locateCommand(this.command, this.env);
    if (!located) {
      throw new Error('无法启动 dsh 适配器：未找到命令 "' + this.command + '"。请安装 DSH，或在 config.json 的 agents.dsh.command 配置可执行文件路径（也可用环境变量 SPA_DSH_BIN）。');
    }
    const inv = buildInvocation(located, args, this.env);
    let effectiveCwd;
    if (typeof cwd === 'string' && cwd.trim()) {
      try {
        if (fs.statSync(cwd).isDirectory()) effectiveCwd = cwd;
      } catch { /* fall back to process cwd */ }
    }
    const emit = (event) => {
      try { onEvent(event); } catch { /* faulty listener must not break the run */ }
    };
    const emitEvent = (event) => emit({ ...event, agent: 'dsh' });

    return await new Promise((resolve, reject) => {
      const child = spawn(inv.file, inv.args, {
        cwd: effectiveCwd,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...inv.options,
      });

      let settled = false;
      let spawned = false;
      let finalText = null;
      let finalSessionId = null;
      let finalReason = null;
      let errorEvent = null;
      let steps = 0;
      let hasUsage = false;
      const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
      let stderrTail = '';
      let rawOut = '';
      let textAccum = '';
      let timedOut = false;
      let cancelled = false;
      let spawnFailure = null;
      let rl = null;
      let timer = null;
      let forceTimer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        try { rl?.close(); } catch { /* ignore */ }
        try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      };

      const finalize = (code, sig) => {
        if (settled) return;
        settled = true;
        cleanup();
        const exitCode = typeof code === 'number' ? code : null;
        let error = null;
        if (errorEvent) error = errorEvent;
        else if (spawnFailure) error = spawnFailure.message;
        else if (timedOut) error = 'dsh 运行超时（' + this.timeoutMs + 'ms）';
        else if (cancelled) error = 'dsh 运行已取消';
        else if (exitCode !== 0) {
          const firstLine = stderrTail.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).find((l) => /^dsh:/i.test(l));
          error = redactAgentText(firstLine || ('dsh 退出码 ' + (exitCode ?? sig ?? 'null')));
        } else if (finalText === null) error = 'dsh 没有返回 final 事件';
        const failed = Boolean(error);
        const source = finalText !== null ? finalText : (textAccum || rawOut);
        let summary = redactAgentText(source);
        const truncated = summary.length > this.maxOutputChars;
        if (truncated) summary = summary.slice(0, this.maxOutputChars) + '\n…[truncated]';
        resolve({
          adapter: 'dsh',
          summary,
          truncated,
          sessionId: finalSessionId ?? normalizeSessionId(sessionId) ?? null,
          steps,
          usage: hasUsage ? usage : { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          verified: false,
          status: failed ? 'failed' : 'completed',
          exitCode,
          ...(finalReason ? { reason: finalReason } : {}),
          ...(error ? { error } : {}),
        });
      };

      const terminate = () => {
        killTree(child, this.env);
        if (!forceTimer) {
          forceTimer = setTimeout(() => finalize(null, 'SIGKILL'), 5000);
          if (typeof forceTimer.unref === 'function') forceTimer.unref();
        }
      };

      const onAbort = () => {
        cancelled = true;
        terminate();
      };

      child.on('spawn', () => { spawned = true; });
      child.on('error', (err) => {
        if (!spawned) {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('无法启动 dsh 适配器（命令 "' + located + '"）：' + (err?.message || err) + '。请安装 DSH，或在 config.json 的 agents.dsh.command 配置可执行文件路径（也可用环境变量 SPA_DSH_BIN）。'));
          return;
        }
        spawnFailure = err;
      });

      child.stdin.on('error', () => { /* ignore EPIPE when the child exits early */ });
      try { child.stdin.end(text, 'utf8'); } catch { /* ignore */ }

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-8000);
      });

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev;
        try { ev = JSON.parse(trimmed); } catch {
          if (rawOut.length < 65536) rawOut += trimmed + '\n';
          return;
        }
        if (!ev || typeof ev !== 'object') return;
        switch (ev.type) {
          case 'session':
            if (ev.sessionId) finalSessionId = String(ev.sessionId);
            emitEvent({ type: 'agent_session', sessionId: ev.sessionId ?? null, cwd: ev.cwd ?? null });
            break;
          case 'status': {
            if (ev.phase === 'step_start') steps += 1;
            if (ev.phase === 'step_end' && ev.usage && typeof ev.usage === 'object') {
              hasUsage = true;
              for (const key of Object.keys(usage)) {
                const n = Number(ev.usage[key]);
                if (Number.isFinite(n)) usage[key] += n;
              }
            }
            emitEvent({
              type: 'agent_status',
              phase: ev.phase ?? null,
              turn: ev.turn ?? null,
              ...(ev.step !== undefined ? { step: ev.step } : {}),
              ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
              ...(ev.usage && typeof ev.usage === 'object' ? { usage: ev.usage } : {}),
            });
            break;
          }
          case 'text':
            if (textAccum.length < 65536) textAccum += String(ev.text ?? '');
            emitEvent({ type: 'agent_text', text: redactAgentText(ev.text ?? '') });
            break;
          case 'thinking':
            emitEvent({ type: 'agent_thinking', text: redactAgentText(ev.text ?? '') });
            break;
          case 'tool_call':
            emitEvent({ type: 'agent_tool_call', callId: ev.callId ?? null, tool: ev.tool ?? null, input: redactValue(ev.input ?? null) });
            break;
          case 'tool_result':
            emitEvent({
              type: 'agent_tool_result',
              callId: ev.callId ?? null,
              status: ev.status ?? null,
              result: redactValue(ev.result ?? null),
              ...(ev.error ? { error: redactValue(ev.error) } : {}),
            });
            break;
          case 'final':
            finalText = typeof ev.text === 'string' ? ev.text : String(ev.text ?? '');
            if (ev.sessionId) finalSessionId = String(ev.sessionId);
            finalReason = ev.reason ?? null;
            break;
          case 'error':
            errorEvent = redactAgentText(ev.message ?? 'dsh reported an error');
            emitEvent({ type: 'agent_error', message: errorEvent });
            break;
          default:
            emitEvent({ type: 'agent_event', event: redactValue(ev) });
        }
      };

      rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', handleLine);

      child.on('close', (code, sig) => finalize(code, sig));

      if (signal?.addEventListener) signal.addEventListener('abort', onAbort, { once: true });
      if (this.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, this.timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
    });
  }
}

export default DshAdapter;
