/**
 * Host Gateway: dispatches E2EE RPC requests from a remote client to the local
 * HTTP/SSE server. Zero third-party dependencies.
 *
 * Public RPC surface (request {id, method, params} -> response {id, result} or
 * {id, error:{code, message}}; server-pushed events are {event, data}):
 *
 *   ping, state.get, sessions.list/get/create/update/delete,
 *   chat.send {sessionId?, message, provider?, access?}  (SSE streamed, concurrent runs <= 4),
 *   runs.cancel {runId}, approvals.respond {approvalId, decision, runId?},
 *   memories.list/add/delete/approve/reject, profile.get/set/delete,
 *   tasks.list/get/create/resume, tools.list, skills.list (404 -> state.get),
 *   audit.list, stats.get, jobs.list/output/kill (jobs.* need a JobManager)
 *
 * Events emitted by chat.send:
 *   {event:'chat.event', data:{runId, ...sseEvent}}
 *   {event:'run.finished', data:{runId, taskId, status, usage}}
 *   {event:'run.error', data:{runId, error:{message, code}}}
 *
 * Errors are always sanitized/redacted; unknown methods return JSON-RPC -32601.
 */
export const RPC_ERRORS = Object.freeze({
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  SERVER: -32000,
  TOO_MANY_REQUESTS: -32001,
  TOO_MANY_RUNS: -32002,
});

export class RpcError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'RpcError';
    this.code = Number.isInteger(code) ? code : RPC_ERRORS.SERVER;
    if (meta.httpStatus !== undefined) this.httpStatus = meta.httpStatus;
  }
}

const SECRET_PATTERNS = [
  [/\b(?:sk|pk|rk)-(?:proj-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\b(?:xoxb|xoxp|ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|pwd|secret|psk|private[_-]?key)\s*[:=]\s*["']?[^\s"'&,;)\]}]+/gi, '$1=[REDACTED]'],
];

/** Redact common secret shapes from arbitrary text. */
export function redactSecrets(value) {
  let s = String(value ?? '');
  for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
  return s;
}

/** Redact, collapse whitespace and truncate an error message for remote display. */
export function sanitizeErrorMessage(value, maxChars = 500) {
  const s = redactSecrets(value).replace(/[\r\n\t]+/g, ' ').trim();
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function toRpcError(err) {
  if (err instanceof RpcError) {
    return { code: err.code, message: sanitizeErrorMessage(err.message) };
  }
  const rawCode = err && Number.isInteger(err.code) ? err.code : null;
  const code = rawCode !== null && rawCode >= -32768 && rawCode <= -32000 ? rawCode : RPC_ERRORS.INTERNAL;
  return { code, message: sanitizeErrorMessage(err?.message || 'internal error') };
}

function requireString(params, key) {
  const v = params?.[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `${key} 必须是非空字符串`);
  }
  return v;
}

function optionalString(params, key) {
  const v = params?.[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `${key} 必须是字符串`);
  return v;
}

function buildQuery(params, keys) {
  const q = new URLSearchParams();
  for (const key of keys) {
    const v = params?.[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'object') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `${key} 必须是标量`);
    q.set(key, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

function limitJobOutput(snapshot, linesParam) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  if (linesParam === undefined || linesParam === null) return snapshot;
  const n = Number(linesParam);
  if (!Number.isInteger(n) || n <= 0) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'lines 必须是正整数');
  }
  const cut = (text) => {
    if (typeof text !== 'string') return text;
    const parts = text.split(/\r?\n/);
    return parts.length <= n ? text : parts.slice(-n).join('\n');
  };
  return { ...snapshot, stdout: cut(snapshot.stdout), stderr: cut(snapshot.stderr), lines: n };
}

function resolveJobManager(ctx) {
  const jm = ctx.jobManager;
  if (!jm || typeof jm.getOutput !== 'function' || typeof jm.kill !== 'function') {
    throw new RpcError(RPC_ERRORS.INTERNAL, 'job manager unavailable');
  }
  return jm;
}

function normalizeBaseUrl(base) {
  if (typeof base !== 'string' || !base.trim()) {
    throw new RpcError(RPC_ERRORS.INTERNAL, 'localBaseUrl 未配置');
  }
  let u;
  try { u = new URL(base.trim()); } catch { throw new RpcError(RPC_ERRORS.INTERNAL, 'localBaseUrl 不是合法 URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new RpcError(RPC_ERRORS.INTERNAL, 'localBaseUrl 必须以 http:// 或 https:// 开头');
  }
  return u.toString().replace(/\/+$/, '');
}

function makeAbortSignal(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  return list[0];
}

function makeRequestSignal(ctx, timeoutMs) {
  const signals = [];
  if (ctx.signal) signals.push(ctx.signal);
  if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  return makeAbortSignal(signals);
}

async function apiRequest(ctx, method, path, { query = '', body, timeoutMs } = {}) {
  const mutating = method !== 'GET' && method !== 'HEAD';
  const url = `${ctx.baseUrl}${path}${query || ''}`;
  const headers = { accept: 'application/json' };
  let payload;
  if (mutating) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body === undefined ? {} : body);
  }
  const effectiveTimeout = timeoutMs !== undefined ? timeoutMs : ctx.cfg.requestTimeoutMs;
  const signal = makeRequestSignal(ctx, effectiveTimeout);
  let res;
  try {
    res = await ctx.fetchImpl(url, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (ctx.closed) throw new RpcError(RPC_ERRORS.SERVER, 'gateway is closed');
    const reason = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      ? '请求超时或被中止'
      : sanitizeErrorMessage(err?.message || err);
    throw new RpcError(RPC_ERRORS.SERVER, `本机 API 请求失败: ${reason}`);
  }
  if (!res || typeof res !== 'object') {
    throw new RpcError(RPC_ERRORS.SERVER, '本机 API 返回了无效响应');
  }
  let text = '';
  try {
    text = typeof res.text === 'function' ? await res.text() : '';
  } catch (err) {
    throw new RpcError(RPC_ERRORS.SERVER, `读取本机 API 响应失败: ${sanitizeErrorMessage(err?.message || err)}`);
  }
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  const status = Number(res.status) || 0;
  const ok = res.ok !== undefined ? Boolean(res.ok) : (status >= 200 && status < 300);
  if (!ok) {
    let detail = '';
    if (data && typeof data === 'object') {
      if (typeof data.error === 'string') detail = data.error;
      else if (typeof data.message === 'string') detail = data.message;
    }
    if (!detail) detail = text || res.statusText || 'request failed';
    const err = new RpcError(
      RPC_ERRORS.SERVER,
      `本机 API ${method} ${path} 返回 ${status || '错误'}: ${sanitizeErrorMessage(detail)}`,
      { httpStatus: status },
    );
    throw err;
  }
  if (data === null) {
    if (text) return { raw: sanitizeErrorMessage(text, 4000) };
    return {};
  }
  return data;
}

// --- chat.send SSE -----------------------------------------------------------

async function startChatRun(ctx, params) {
  const message = params?.message;
  if (typeof message !== 'string' || !message.trim()) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'message 必须是非空字符串');
  }
  if (message.length > 200000) throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'message 过长');
  const sessionId = optionalString(params, 'sessionId');
  const provider = optionalString(params, 'provider');
  const access = optionalString(params, 'access');
  if (ctx.runs.size >= ctx.cfg.maxConcurrentRuns) {
    throw new RpcError(RPC_ERRORS.TOO_MANY_RUNS, `chat.send 并发 run 已达上限 (${ctx.cfg.maxConcurrentRuns})`);
  }
  const body = { message };
  if (sessionId) body.sessionId = sessionId;
  if (provider) body.provider = provider;
  if (access) body.access = access;

  const controller = new AbortController();
  const runKey = typeof ctx.nextRunId === 'function' ? ctx.nextRunId() : `run-${++ctx.runCounter}`;
  const entry = {
    key: runKey,
    runId: null,
    sessionId: sessionId || null,
    startedAt: Date.now(),
    controller,
    finished: false,
  };
  ctx.runs.set(runKey, entry);
  ctx.controllers.add(controller);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    entry.finished = true;
    ctx.runs.delete(runKey);
    ctx.controllers.delete(controller);
  };

  const signals = [controller.signal];
  if (ctx.signal) signals.push(ctx.signal);
  const fetchSignal = makeAbortSignal(signals);
  let res;
  try {
    res = await ctx.fetchImpl(`${ctx.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      ...(fetchSignal ? { signal: fetchSignal } : {}),
    });
  } catch (err) {
    cleanup();
    if (ctx.closed) throw new RpcError(RPC_ERRORS.SERVER, 'gateway is closed');
    throw new RpcError(RPC_ERRORS.SERVER, `chat.send 请求失败: ${sanitizeErrorMessage(err?.message || err)}`);
  }
  if (!res || typeof res !== 'object') {
    cleanup();
    throw new RpcError(RPC_ERRORS.SERVER, 'chat.send 返回了无效响应');
  }
  const status = Number(res.status) || 0;
  const ok = res.ok !== undefined ? Boolean(res.ok) : (status >= 200 && status < 300);
  if (!ok) {
    let text = '';
    try { text = await res.text(); } catch { /* ignore */ }
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.error === 'string') detail = parsed.error;
        else if (typeof parsed.message === 'string') detail = parsed.message;
      }
    } catch { /* keep text */ }
    cleanup();
    throw new RpcError(RPC_ERRORS.SERVER, `chat.send 失败: HTTP ${status || '错误'}: ${sanitizeErrorMessage(detail || 'request failed')}`);
  }

  let resolveStart;
  let rejectStart;
  let startSettled = false;
  const startPromise = new Promise((resolve, reject) => {
    resolveStart = resolve;
    rejectStart = reject;
  });
  // Suppress unhandled rejection if the 5s timeout resolves first and the stream errors later.
  startPromise.catch(() => {});
  const settleStart = (ok, value) => {
    if (startSettled) return;
    startSettled = true;
    try {
      if (ok) resolveStart(value);
      else rejectStart(value);
    } catch { /* ignore */ }
  };
  const emitEvent = (event) => {
    if (ctx.closed) return;
    try { ctx.emit(event); } catch { /* sender is best-effort */ }
  };

  // Background SSE pump.
  (async () => {
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let taskId = null;
    let usage = null;
    let eventStatus = 'completed';
    let sawDone = false;
    let sawTerminal = false;

    const handleSseEvent = (ev) => {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
      if (typeof ev.runId === 'string' && ev.runId) entry.runId = ev.runId;
      if (ev.type === 'run_start') {
        const runId = typeof ev.runId === 'string' ? ev.runId : null;
        const sid = typeof ev.sessionId === 'string' ? ev.sessionId : null;
        if (sid) entry.sessionId = sid;
        settleStart(true, { runId });
      } else if (ev.type === 'done') {
        sawDone = true;
        sawTerminal = true;
        eventStatus = 'completed';
        if (ev.taskId !== undefined && ev.taskId !== null) taskId = ev.taskId;
        if (ev.usage !== undefined) usage = ev.usage;
      } else if (ev.type === 'cancelled') {
        sawTerminal = true;
        eventStatus = 'cancelled';
      } else if (ev.type === 'error') {
        sawTerminal = true;
        eventStatus = 'error';
        const message = sanitizeErrorMessage(typeof ev.message === 'string' ? ev.message : 'run error');
        const errPayload = { message, code: typeof ev.code === 'string' ? ev.code : 'RUN_ERROR' };
        if (!startSettled) {
          settleStart(false, new RpcError(RPC_ERRORS.SERVER, `chat run error: ${message}`));
        }
        // Never forward the raw error event: its message/detail/error/stack fields
        // may contain provider secrets. Sanitize every error-bearing field before
        // emitting to the remote client.
        const sanitizedEv = { ...ev, runId: entry.runId, message };
        if (sanitizedEv.stack !== undefined) sanitizedEv.stack = sanitizeErrorMessage(sanitizedEv.stack);
        if (sanitizedEv.detail !== undefined) sanitizedEv.detail = sanitizeErrorMessage(sanitizedEv.detail);
        if (sanitizedEv.error !== undefined) {
          if (typeof sanitizedEv.error === 'string') {
            sanitizedEv.error = sanitizeErrorMessage(sanitizedEv.error);
          } else if (sanitizedEv.error && typeof sanitizedEv.error === 'object') {
            const nested = { ...sanitizedEv.error };
            if (typeof nested.message === 'string') nested.message = sanitizeErrorMessage(nested.message);
            if (typeof nested.stack === 'string') nested.stack = sanitizeErrorMessage(nested.stack);
            if (typeof nested.detail === 'string') nested.detail = sanitizeErrorMessage(nested.detail);
            sanitizedEv.error = nested;
          }
        }
        emitEvent({ event: 'chat.event', data: sanitizedEv });
        emitEvent({ event: 'run.error', data: { runId: entry.runId, error: errPayload } });
        return;
      }
      emitEvent({ event: 'chat.event', data: { runId: entry.runId, ...ev } });
    };

    const parseBlocks = () => {
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
        }
        if (!dataLines.length) continue;
        const data = dataLines.join('\n');
        if (data === '[DONE]') continue;
        let ev;
        try { ev = JSON.parse(data); } catch { continue; }
        handleSseEvent(ev);
      }
    };

    let failure = null;
    try {
      const stream = res.body;
      if (stream && typeof stream.getReader === 'function') {
        const reader = stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          buffer += decoder.decode(value, { stream: true });
          buffer = buffer.replace(/\r\n/g, '\n');
          parseBlocks();
        }
        buffer += decoder.decode();
      } else if (stream && typeof stream.on === 'function') {
        await new Promise((resolve, reject) => {
          stream.on('data', (chunk) => {
            buffer += decoder.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), { stream: true });
            buffer = buffer.replace(/\r\n/g, '\n');
            parseBlocks();
          });
          stream.on('end', resolve);
          stream.on('error', reject);
        });
        buffer += decoder.decode();
      } else if (typeof res.text === 'function') {
        const text = await res.text();
        buffer += String(text || '').replace(/\r\n/g, '\n');
      }
      if (buffer.trim()) {
        buffer += '\n\n';
        buffer = buffer.replace(/\r\n/g, '\n');
        parseBlocks();
      }
    } catch (err) {
      failure = err;
    } finally {
      const wasClosed = ctx.closed;
      let status;
      if (failure) {
        status = wasClosed ? 'cancelled' : 'error';
      } else if (sawTerminal) {
        status = eventStatus;
      } else if (sawDone) {
        status = 'completed';
      } else {
        status = wasClosed ? 'cancelled' : 'interrupted';
      }
      if (failure && !wasClosed) {
        const message = sanitizeErrorMessage(failure?.message || failure);
        if (!startSettled) {
          settleStart(false, new RpcError(RPC_ERRORS.SERVER, `chat stream error: ${message}`));
        }
        emitEvent({ event: 'run.error', data: { runId: entry.runId, error: { message, code: 'STREAM_ERROR' } } });
      }
      if (!startSettled) settleStart(true, { runId: entry.runId });
      cleanup();
      if (!wasClosed) {
        emitEvent({ event: 'run.finished', data: { runId: entry.runId, taskId, status, usage } });
      }
    }
  })();

  const timeoutMs = ctx.cfg.chatStartTimeoutMs;
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ runId: entry.runId }), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([startPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// --- method implementations --------------------------------------------------

function makeMethods() {
  return {
    async ping() {
      return { ok: true, ts: Date.now() };
    },
    async 'state.get'(ctx) {
      return apiRequest(ctx, 'GET', '/api/state');
    },
    async 'sessions.list'(ctx, params) {
      return apiRequest(ctx, 'GET', '/api/sessions', { query: buildQuery(params, ['limit']) });
    },
    async 'sessions.get'(ctx, params) {
      const id = requireString(params, 'id');
      return apiRequest(ctx, 'GET', `/api/sessions/${encodeURIComponent(id)}`);
    },
    async 'sessions.create'(ctx, params) {
      const title = optionalString(params, 'title');
      const access = optionalString(params, 'access');
      const body = {};
      if (title !== undefined) body.title = title;
      if (access !== undefined) body.access = access;
      return apiRequest(ctx, 'POST', '/api/sessions', { body });
    },
    async 'sessions.update'(ctx, params) {
      const id = requireString(params, 'id');
      const title = optionalString(params, 'title');
      const access = optionalString(params, 'access');
      const body = {};
      if (title !== undefined) body.title = title;
      if (access !== undefined) body.access = access;
      return apiRequest(ctx, 'PATCH', `/api/sessions/${encodeURIComponent(id)}`, { body });
    },
    async 'sessions.delete'(ctx, params) {
      const id = requireString(params, 'id');
      return apiRequest(ctx, 'DELETE', `/api/sessions/${encodeURIComponent(id)}`, { body: {} });
    },
    async 'chat.send'(ctx, params) {
      return startChatRun(ctx, params);
    },
    async 'runs.cancel'(ctx, params) {
      const runId = requireString(params, 'runId');
      return apiRequest(ctx, 'POST', '/api/cancel', { body: { runId } });
    },
    async 'approvals.respond'(ctx, params) {
      const approvalId = requireString(params, 'approvalId');
      const decision = requireString(params, 'decision');
      const runId = optionalString(params, 'runId');
      const body = { decision };
      if (runId !== undefined) body.runId = runId;
      return apiRequest(ctx, 'POST', `/api/approvals/${encodeURIComponent(approvalId)}`, { body });
    },
    async 'memories.list'(ctx, params) {
      return apiRequest(ctx, 'GET', '/api/memories', {
        query: buildQuery(params, ['q', 'kind', 'status', 'limit', 'asOf', 'cursor']),
      });
    },
    async 'memories.add'(ctx, params) {
      const content = params?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'content 必须是非空字符串');
      }
      const body = { content };
      if (params.kind !== undefined) body.kind = params.kind;
      if (params.importance !== undefined) body.importance = params.importance;
      return apiRequest(ctx, 'POST', '/api/memories', { body });
    },
    async 'memories.delete'(ctx, params) {
      const id = requireString(params, 'id');
      return apiRequest(ctx, 'DELETE', `/api/memories/${encodeURIComponent(id)}`, { body: {} });
    },
    async 'memories.approve'(ctx, params) {
      const id = requireString(params, 'id');
      const body = {};
      if (params.replaceIds !== undefined) body.replaceIds = params.replaceIds;
      return apiRequest(ctx, 'POST', `/api/memories/${encodeURIComponent(id)}/approve`, { body });
    },
    async 'memories.reject'(ctx, params) {
      const id = requireString(params, 'id');
      const reason = optionalString(params, 'reason');
      const body = {};
      if (reason !== undefined) body.reason = reason;
      return apiRequest(ctx, 'POST', `/api/memories/${encodeURIComponent(id)}/reject`, { body });
    },
    async 'profile.get'(ctx, params) {
      return apiRequest(ctx, 'GET', '/api/profile', { query: buildQuery(params, ['block']) });
    },
    async 'profile.set'(ctx, params) {
      const key = requireString(params, 'key');
      if (params.value === undefined || params.value === null) {
        throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'value 不能为空');
      }
      const body = { key, value: params.value };
      if (params.importance !== undefined) body.importance = params.importance;
      if (params.block !== undefined) body.block = params.block;
      return apiRequest(ctx, 'PUT', '/api/profile', { body });
    },
    async 'profile.delete'(ctx, params) {
      const key = requireString(params, 'key');
      return apiRequest(ctx, 'DELETE', `/api/profile/${encodeURIComponent(key)}`, { body: {} });
    },
    async 'tasks.list'(ctx, params) {
      return apiRequest(ctx, 'GET', '/api/tasks', { query: buildQuery(params, ['limit', 'status']) });
    },
    async 'tasks.get'(ctx, params) {
      const id = requireString(params, 'id');
      return apiRequest(ctx, 'GET', `/api/tasks/${encodeURIComponent(id)}`);
    },
    async 'tasks.create'(ctx, params) {
      const input = params?.input;
      if (typeof input !== 'string' || !input.trim()) {
        throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'input 必须是非空字符串');
      }
      const body = { input };
      const sessionId = optionalString(params, 'sessionId');
      const provider = optionalString(params, 'provider');
      if (sessionId !== undefined) body.sessionId = sessionId;
      if (provider !== undefined) body.provider = provider;
      return apiRequest(ctx, 'POST', '/api/tasks', { body });
    },
    async 'tasks.resume'(ctx, params) {
      const id = requireString(params, 'id');
      return apiRequest(ctx, 'POST', `/api/tasks/${encodeURIComponent(id)}/resume`, { body: {} });
    },
    async 'tools.list'(ctx) {
      return apiRequest(ctx, 'GET', '/api/tools');
    },
    async 'skills.list'(ctx) {
      try {
        return await apiRequest(ctx, 'GET', '/api/skills');
      } catch (err) {
        if (err instanceof RpcError && err.httpStatus === 404) {
          return apiRequest(ctx, 'GET', '/api/state');
        }
        throw err;
      }
    },
    async 'audit.list'(ctx, params) {
      return apiRequest(ctx, 'GET', '/api/audit', {
        query: buildQuery(params, ['type', 'since', 'limit', 'offset']),
      });
    },
    async 'stats.get'(ctx) {
      return apiRequest(ctx, 'GET', '/api/stats');
    },
    async 'jobs.list'(ctx) {
      return apiRequest(ctx, 'GET', '/api/jobs');
    },
    async 'jobs.output'(ctx, params) {
      const jobId = requireString(params, 'jobId');
      const jm = resolveJobManager(ctx);
      const snap = jm.getOutput(jobId);
      if (!snap) throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `job not found: ${sanitizeErrorMessage(jobId, 80)}`);
      return limitJobOutput(snap, params.lines);
    },
    async 'jobs.kill'(ctx, params) {
      const jobId = requireString(params, 'jobId');
      const jm = resolveJobManager(ctx);
      const snap = jm.kill(jobId);
      if (!snap) throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `job not found: ${sanitizeErrorMessage(jobId, 80)}`);
      return limitJobOutput(snap, params.lines);
    },
  };
}

const METHODS = makeMethods();
export const RPC_METHODS = Object.freeze(Object.keys(METHODS));

function validateParamsSize(params, maxParamsBytes) {
  let bytes = 0;
  try {
    bytes = Buffer.byteLength(JSON.stringify(params), 'utf8');
  } catch {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'params 无法序列化');
  }
  if (bytes > maxParamsBytes) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, `params 超过大小上限 (${maxParamsBytes} bytes)`);
  }
}

function buildConfig(limits = {}, timeoutMs) {
  const l = limits && typeof limits === 'object' ? limits : {};
  return {
    maxConcurrentRequests: positiveInt(l.maxConcurrentRequests, 16),
    maxConcurrentRuns: positiveInt(l.maxConcurrentRuns, 4),
    maxParamsBytes: positiveInt(l.maxParamsBytes, 64 * 1024),
    chatStartTimeoutMs: positiveInt(l.chatStartTimeoutMs, 5000),
    requestTimeoutMs: positiveInt(l.requestTimeoutMs ?? timeoutMs, 30000),
  };
}

/**
 * Create a per-connection gateway. `handle(msgOrText, send)` dispatches one RPC
 * request and calls `send(obj)` for its response; background chat events go to
 * the `emit` callback given at creation, or to the `send` of the request that
 * started the run. `close()` aborts in-flight requests and streaming runs.
 */
export function createGateway({
  localBaseUrl,
  baseUrl,
  memory = null,
  jobManager = null,
  registry = null,
  fetchImpl = null,
  emit = null,
  limits = {},
  timeoutMs,
  send: defaultSend = null,
} = {}) {
  const base = normalizeBaseUrl(localBaseUrl ?? baseUrl);
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new RpcError(RPC_ERRORS.INTERNAL, 'fetch implementation unavailable');
  const resolvedJobManager = jobManager || (registry && registry.jobManager) || null;
  const cfg = buildConfig(limits, timeoutMs);
  const runs = new Map();
  const controllers = new Set();
  const closeController = new AbortController();
  const configuredEmit = typeof emit === 'function' ? emit : null;
  const defaultSender = typeof defaultSend === 'function' ? defaultSend : null;
  let pendingCount = 0;
  let runCounter = 0;
  let closed = false;

  function freshCtx(eventSender, { signal = closeController.signal } = {}) {
    const ctx = {
      baseUrl: base,
      fetchImpl: fetchFn,
      memory,
      jobManager: resolvedJobManager,
      cfg,
      runs,
      controllers,
      closed: false,
      signal,
      emit: (event) => {
        if (closed) return;
        try { eventSender(event); } catch { /* ignore */ }
      },
      nextRunId() { return `run-${++runCounter}`; },
    };
    return ctx;
  }

  function catchClosed(err) {
    if (err instanceof RpcError) return err;
    return new RpcError(RPC_ERRORS.INTERNAL, sanitizeErrorMessage(err?.message || 'internal error'));
  }

  async function handle(input, send) {
    const sender = typeof send === 'function' ? send : (defaultSender || (() => {}));
    const safeSend = (obj) => {
      try { sender(obj); } catch { /* ignore */ }
    };
    let msg = input;
    if (typeof input === 'string') {
      try {
        msg = JSON.parse(input);
      } catch {
        safeSend({ id: null, error: { code: RPC_ERRORS.PARSE, message: 'Parse error' } });
        return;
      }
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      safeSend({ id: null, error: { code: RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request' } });
      return;
    }
    const id = msg.id;
    if (typeof id !== 'string' && typeof id !== 'number') {
      safeSend({ id: id === undefined ? null : id, error: { code: RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request: id required' } });
      return;
    }
    if (typeof msg.method !== 'string' || !msg.method) {
      safeSend({ id, error: { code: RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request: method required' } });
      return;
    }
    const method = msg.method;
    const params = msg.params === undefined ? {} : msg.params;
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      safeSend({ id, error: { code: RPC_ERRORS.INVALID_PARAMS, message: 'params must be an object' } });
      return;
    }
    try {
      validateParamsSize(params, cfg.maxParamsBytes);
    } catch (err) {
      const e = toRpcError(err);
      safeSend({ id, error: e });
      return;
    }
    const fn = METHODS[method];
    if (!fn) {
      safeSend({ id, error: { code: RPC_ERRORS.METHOD_NOT_FOUND, message: `Method not found: ${sanitizeErrorMessage(method, 80)}` } });
      return;
    }
    if (closed) {
      safeSend({ id, error: { code: RPC_ERRORS.SERVER, message: 'gateway is closed' } });
      return;
    }
    if (pendingCount >= cfg.maxConcurrentRequests) {
      safeSend({ id, error: { code: RPC_ERRORS.TOO_MANY_REQUESTS, message: `并发请求已达上限 (${cfg.maxConcurrentRequests})` } });
      return;
    }
    pendingCount++;
    const eventSender = configuredEmit || safeSend;
    const ctx = freshCtx(eventSender);
    try {
      const result = await fn(ctx, params);
      safeSend({ id, result: result === undefined ? null : result });
    } catch (err) {
      const e = toRpcError(catchClosed(err));
      safeSend({ id, error: e });
    } finally {
      pendingCount--;
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    try { closeController.abort(); } catch { /* ignore */ }
    for (const c of [...controllers]) {
      try { c.abort(); } catch { /* ignore */ }
    }
    controllers.clear();
    // Give in-flight pump finally blocks a tick to clean up.
    await Promise.resolve();
  }

  return {
    handle,
    close,
    get closed() { return closed; },
    get activeRequests() { return pendingCount; },
    get activeRuns() { return runs.size; },
    rpcMethods: RPC_METHODS,
    limits: cfg,
  };
}

/**
 * Execute one RPC method directly without the request/response envelope.
 * Used by tests and hosts that want to call a method in-process.
 * `activeRuns` (optional Map) is used to enforce/observe chat.send run limits.
 */
let dispatchRunCounter = 0;

export async function dispatchRpc({
  method,
  params = {},
  baseUrl,
  localBaseUrl,
  sessionId = null,
  jobManager = null,
  registry = null,
  fetchImpl = null,
  emit = null,
  activeRuns = null,
  limits = {},
  timeoutMs,
} = {}) {
  if (typeof method !== 'string' || !method) throw new RpcError(RPC_ERRORS.INVALID_REQUEST, 'method is required');
  const fn = METHODS[method];
  if (!fn) throw new RpcError(RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${sanitizeErrorMessage(method, 80)}`);
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'params must be an object');
  }
  const cfg = buildConfig(limits, timeoutMs);
  validateParamsSize(params, cfg.maxParamsBytes);
  const base = normalizeBaseUrl(baseUrl ?? localBaseUrl);
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new RpcError(RPC_ERRORS.INTERNAL, 'fetch implementation unavailable');
  const runs = activeRuns instanceof Map ? activeRuns : new Map();
  const controllers = new Set();
  const emitFn = typeof emit === 'function' ? emit : () => {};
  const runKeyPrefix = `run-${Date.now().toString(36)}-${++dispatchRunCounter}-`;
  let localRunCounter = 0;
  const ctx = {
    baseUrl: base,
    fetchImpl: fetchFn,
    memory: null,
    jobManager: jobManager || (registry && registry.jobManager) || null,
    cfg,
    runs,
    controllers,
    closed: false,
    signal: null,
    sessionId,
    emit: emitFn,
    runKeyPrefix,
    nextRunId() { return `${runKeyPrefix}${++localRunCounter}`; },
  };
  try {
    return await fn(ctx, params);
  } catch (err) {
    if (err instanceof RpcError) throw err;
    throw new RpcError(RPC_ERRORS.INTERNAL, sanitizeErrorMessage(err?.message || 'internal error'));
  }
}

export default { createGateway, dispatchRpc, RPC_ERRORS, RPC_METHODS, RpcError };
