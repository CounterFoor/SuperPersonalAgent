/**
 * SPA local HTTP server: REST API + SSE chat streaming + static web UI.
 *
 * Security posture: bind to 127.0.0.1 by default, reject non-local Host headers
 * (DNS-rebinding protection) and cross-origin browser requests. All personal data
 * stays in the user's SPA home directory.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  VERSION,
  ConfigError,
  ensureHome,
  getProviderConfig,
  listProviders,
  loadConfig,
  resolveHome,
} from '../config.js';
import { MemoryStore } from '../memory/index.js';
import { createEmbedder } from '../memory/embeddings.js';
import { createProvider } from '../providers/index.js';
import { ToolRegistry, createBuiltinTools } from '../tools/index.js';
import { McpManager } from '../mcp/client.js';
import { Agent } from '../core/agent.js';
import { SkillStore } from '../skills/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.resolve(__dirname, '..', 'web');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const JSON_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MCP_ERROR_MAX_CHARS = 300;

// Patterns covering common credential formats that may appear in MCP stderr/errors.
const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/gi,
  /\b(?:xoxb|xoxp|ghp|gho|github_pat)_[A-Za-z0-9_-]{8,}/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|pwd|secret)\s*[:=]\s*["']?[^\s"'&,;)\]}]+/gi,
];

function redactSecrets(value) {
  return String(value ?? '')
    .replace(SECRET_PATTERNS[0], '[REDACTED]')
    .replace(SECRET_PATTERNS[1], '[REDACTED]')
    .replace(SECRET_PATTERNS[2], 'Bearer [REDACTED]')
    .replace(SECRET_PATTERNS[3], '$1=[REDACTED]');
}

function sanitizeMcpError(value, maxChars = MCP_ERROR_MAX_CHARS) {
  const clean = redactSecrets(value);
  return clean.length > maxChars ? clean.slice(0, maxChars) : clean;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, '请求体过大'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (size === 0) return resolve({});
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, '请求体必须是 JSON 对象'));
        } else {
          resolve(parsed);
        }
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function parseLimit(value, fallback, max = 200) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.round(n));
}

function deriveTitle(message) {
  const clean = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '新会话';
  return clean.length > 28 ? `${clean.slice(0, 28)}…` : clean;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return '';
  }
}

function hasJsonContentType(value) {
  if (typeof value !== 'string') return false;
  return value.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

function isInvalidPercentEncoding(raw) {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '%') continue;
    if (!/^[0-9a-fA-F]{2}$/.test(raw.slice(i + 1, i + 3))) return true;
    i += 2;
  }
  return false;
}

function decodeParam(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, '请求地址编码无效');
  }
}

function isInsideDir(candidate, root) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function serveStatic(req, res, pathname) {
  let rel = pathname;
  if (rel === '/') rel = '/index.html';
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return sendText(res, 400, 'Bad request');
  }
  if (decoded.includes('\0')) return sendText(res, 400, 'Bad request');
  const filePath = path.resolve(WEB_DIR, `.${decoded}`);
  if (!isInsideDir(filePath, WEB_DIR)) {
    return sendText(res, 403, 'Forbidden');
  }
  // Symlink/junction guard: the real target must also stay inside the real web root.
  let realRoot;
  let realFile;
  try {
    realRoot = fs.realpathSync(WEB_DIR);
    realFile = fs.realpathSync(filePath);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!isInsideDir(realFile, realRoot)) {
    return sendText(res, 403, 'Forbidden');
  }
  let stat;
  try {
    stat = fs.statSync(realFile);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');
  const ext = path.extname(realFile).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const headers = {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
  if (ext === '.html') {
    headers['content-security-policy'] =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; " +
      "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(realFile);
  stream.on('error', () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

/**
 * Start the SPA server.
 * @param {object} [opts]
 * @param {string} [opts.home] SPA home directory (defaults to SPA_HOME / ~/.spa)
 * @param {number} [opts.port] port (0 = random free port)
 * @param {string} [opts.host] bind address (default 127.0.0.1)
 * @param {boolean} [opts.silent] suppress startup logging
 * @param {number} [opts.approvalTimeoutMs] how long a pending approval stays valid (default 180000)
 * @param {Function} [opts.fetchImpl] fetch implementation for providers/tools/embeddings (tests)
 * @param {object} [opts.memory] optional injected MemoryStore-like instance (tests)
 * @param {object} [opts.mcpManager] optional injected MCP manager (tests)
 */
export async function startServer(opts = {}) {
  const home = path.resolve(opts.home || resolveHome());
  ensureHome(home);
  const config = loadConfig({ home, env: process.env });
  const host = opts.host ?? config.server?.host ?? '127.0.0.1';
  const desiredPort = opts.port !== undefined ? opts.port : (config.server?.port ?? 8765);
  const silent = opts.silent === true;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const approvalTimeoutMs = Number(opts.approvalTimeoutMs) > 0 ? Number(opts.approvalTimeoutMs) : 180000;

  // --- Memory ---------------------------------------------------------------------
  let memory = opts.memory;
  if (!memory) {
    const embedder = createEmbedder(config.embedding || {}, { fetchImpl, env: process.env });
    memory = new MemoryStore({ dbPath: config.dbPath, embedder, config });
    await memory.init();
  }

  // --- Tools ----------------------------------------------------------------------
  const registry = new ToolRegistry({
    config,
    workspace: config.agent.workspace,
    memory,
    fetchImpl,
  });
  try {
    registry.registerMany(createBuiltinTools({ workspace: config.agent.workspace, memory, config, fetchImpl }));
  } catch (err) {
    try { memory.close(); } catch { /* ignore */ }
    throw err;
  }
  let skills = opts.skills || null;
  if (!skills) {
    skills = new SkillStore({ dir: config.skills?.dir || path.join(home, 'skills') });
    try { await skills.init(); } catch { /* skill store is optional */ }
  }

  // --- MCP servers (failures are isolated and reported in /api/state) -------------
  let mcpManager = opts.mcpManager || null;
  const mcpServers = config.mcp?.servers || {};
  if (!opts.mcpManager && Object.keys(mcpServers).length > 0) {
    try {
      mcpManager = new McpManager({
        servers: mcpServers,
        timeoutMs: Number(config.mcp?.timeoutMs) > 0 ? Number(config.mcp.timeoutMs) : (Number(config.tools?.timeoutMs) || 30000),
        logger: silent ? null : console,
      });
      await mcpManager.connectAll();
      mcpManager.attach(registry);
    } catch (err) {
      if (!silent) console.warn(`[spa] MCP 初始化失败：${err?.message || err}`);
    }
  }

  // --- Providers -------------------------------------------------------------------
  const providerCache = new Map();
  function resolveProvider(name) {
    const key = name || config.provider;
    if (providerCache.has(key)) return providerCache.get(key);
    const pcfg = getProviderConfig(config, key, process.env);
    const provider = createProvider(key, pcfg, {
      fetchImpl,
      env: process.env,
      timeoutMs: Number(config.context?.requestTimeoutMs) || 180000,
    });
    providerCache.set(key, provider);
    return provider;
  }

  const activeRuns = new Map(); // runId -> { sessionId, controller, approvals, startedAt, provider }
  let closing = false;

  function abortRun(run) {
    if (!run) return;
    try { run.controller.abort(); } catch { /* ignore */ }
    for (const pending of run.approvals.values()) {
      try { pending.resolve('deny'); } catch { /* ignore */ }
    }
    run.approvals.clear();
  }

  function findApproval(approvalId) {
    for (const [runId, run] of activeRuns) {
      const pending = run.approvals.get(approvalId);
      if (pending) return { runId, run, pending };
    }
    return null;
  }

  function buildState() {
    let providerInfo = { name: config.provider, model: '', type: '', baseUrl: '', error: null };
    try {
      const p = getProviderConfig(config, config.provider, process.env);
      providerInfo = { name: config.provider, model: p.model, type: p.type, baseUrl: p.baseUrl };
    } catch (err) {
      providerInfo.error = sanitizeMcpError(err.message);
    }
    let stats;
    try { stats = memory.memoryStats(); } catch { stats = { total: 0, byKind: {}, profileEntries: 0 }; }
    let profile = [];
    try { profile = memory.listProfile(); } catch { profile = []; }
    let mcpErrors = {};
    try {
      const rawErrors = mcpManager?.errors ? { ...mcpManager.errors } : {};
      for (const [name, message] of Object.entries(rawErrors)) {
        mcpErrors[name] = sanitizeMcpError(message);
      }
    } catch { /* ignore */ }
    return {
      app: 'spa',
      version: VERSION,
      workspace: config.agent.workspace,
      provider: providerInfo,
      providers: listProviders(config, process.env),
      tools: registry.list().map((t) => ({ name: t.name, risk: t.risk, source: t.source || 'builtin' })),
      memory: stats,
      profile,
      ui: { hotkey: config.ui?.hotkey || 'CommandOrControl+Shift+Space', desktop: false },
      mcp: {
        servers: Object.keys(mcpManager?.servers || {}),
        errors: mcpErrors,
      },
    };
  }

  // --- HTTP handler ----------------------------------------------------------------
  async function handleApi(req, res, url) {
    const method = req.method || 'GET';
    const pathname = url.pathname;

    if (pathname === '/healthz' && method === 'GET') {
      return sendJson(res, 200, { ok: true, app: 'spa', version: VERSION });
    }

    if (pathname === '/api/state' && method === 'GET') {
      return sendJson(res, 200, buildState());
    }

    // --- Sessions ---
    if (pathname === '/api/sessions' && method === 'GET') {
      return sendJson(res, 200, { sessions: memory.listSessions({ limit: 100 }) });
    }
    if (pathname === '/api/sessions' && method === 'POST') {
      const body = await readJsonBody(req);
      let model = '';
      try { model = getProviderConfig(config, config.provider, process.env).model; } catch { model = ''; }
      const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : '新会话';
      const session = memory.createSession({ title, model });
      return sendJson(res, 200, { session });
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionMatch) {
      const id = decodeParam(sessionMatch[1]);
      if (method === 'GET') {
        const session = memory.getSession(id);
        if (!session) throw new HttpError(404, '会话不存在');
        const messages = memory.getMessages(id);
        const summary = memory.getSessionSummary(id);
        return sendJson(res, 200, { session, messages, summary });
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'title 不能为空');
        const session = memory.updateSession(id, { title: body.title.trim().slice(0, 120) });
        if (!session) throw new HttpError(404, '会话不存在');
        return sendJson(res, 200, { session });
      }
      if (method === 'DELETE') {
        for (const run of activeRuns.values()) {
          if (run.sessionId === id) abortRun(run);
        }
        const deleted = memory.deleteSession(id);
        if (!deleted) throw new HttpError(404, '会话不存在');
        return sendJson(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed');
    }

    // --- Chat (SSE) ---
    if (pathname === '/api/chat' && method === 'POST') {
      const body = await readJsonBody(req);
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message) throw new HttpError(400, '消息不能为空');
      if (message.length > 100000) throw new HttpError(400, '消息过长');
      if (closing) throw new HttpError(503, '服务正在关闭');

      let providerName = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : config.provider;
      let provider;
      try {
        provider = resolveProvider(providerName);
      } catch (err) {
        if (err instanceof ConfigError) throw new HttpError(400, err.message);
        throw err;
      }
      providerName = provider.name || providerName;

      let session;
      let created = false;
      if (body.sessionId) {
        session = memory.getSession(String(body.sessionId));
        if (!session) throw new HttpError(404, '会话不存在');
      } else {
        session = memory.createSession({ title: deriveTitle(message), model: provider.model || '' });
        created = true;
      }

      const runId = crypto.randomUUID();
      const controller = new AbortController();
      const run = {
        runId,
        sessionId: session.id,
        controller,
        approvals: new Map(),
        startedAt: Date.now(),
        provider: providerName,
      };
      activeRuns.set(runId, run);

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      res.flushHeaders?.();

      let closed = false;
      const emit = (event) => {
        if (closed || res.writableEnded || res.destroyed) return;
        try {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        } catch {
          /* client went away */
        }
      };
      const onClose = () => {
        if (!res.writableEnded) {
          abortRun(run);
        }
      };
      res.on('close', onClose);
      const cleanup = () => {
        closed = true;
        res.removeListener('close', onClose);
        for (const pending of run.approvals.values()) {
          try { pending.resolve('deny'); } catch { /* ignore */ }
        }
        run.approvals.clear();
        activeRuns.delete(runId);
      };

      emit({ type: 'run_start', runId, sessionId: session.id, provider: providerName });
      if (created) emit({ type: 'session', session });

      const requestApproval = ({ tool, args, risk }) => {
        if (controller.signal.aborted) return Promise.resolve(false);
        const approvalId = crypto.randomUUID();
        return new Promise((resolve) => {
          let settled = false;
          const finish = (decision) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', onAbort);
            run.approvals.delete(approvalId);
            resolve(decision === 'approve');
          };
          const onAbort = () => finish('deny');
          const timer = setTimeout(() => finish('deny'), approvalTimeoutMs);
          timer.unref?.();
          run.approvals.set(approvalId, {
            tool,
            args,
            risk,
            resolve: finish,
          });
          controller.signal.addEventListener('abort', onAbort, { once: true });
          emit({ type: 'approval_request', approvalId, tool, args, risk });
        });
      };

      try {
        const agent = new Agent({
          memory,
          provider,
          registry,
          skills,
          config,
          workspace: config.agent.workspace,
          onApproval: requestApproval,
          logger: silent ? { debug() {} } : console,
        });
        const result = await agent.run({
          sessionId: session.id,
          input: message,
          signal: controller.signal,
          onEvent: emit,
        });
        try {
          memory.audit({
            sessionId: session.id,
            type: 'chat',
            data: {
              runId,
              provider: providerName,
              steps: result.steps,
              usage: result.usage,
              inputChars: message.length,
              answerChars: result.answer.length,
            },
          });
        } catch { /* best effort */ }
        emit({
          type: 'done',
          sessionId: session.id,
          answer: result.answer,
          usage: result.usage,
          taskId: result.taskId ?? null,
          task: result.task ?? null,
          verification: result.verification ?? null,
        });
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORTED') {
          emit({ type: 'cancelled', runId });
        } else {
          try {
            memory.audit({ sessionId: session.id, type: 'run_error', data: { runId, message: redactSecrets(String(err?.message || err).slice(0, 500)) } });
          } catch { /* ignore */ }
          emit({ type: 'error', message: redactSecrets(err?.message || String(err)).slice(0, 1000), code: err?.code || 'RUN_ERROR' });
        }
      } finally {
        cleanup();
        if (!res.writableEnded) {
          try { res.end(); } catch { /* ignore */ }
        }
      }
      return;
    }

    if (pathname === '/api/cancel' && method === 'POST') {
      const body = await readJsonBody(req);
      const runId = String(body.runId || '');
      const run = activeRuns.get(runId);
      if (!run) return sendJson(res, 200, { ok: false });
      abortRun(run);
      return sendJson(res, 200, { ok: true });
    }

    const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(pathname);
    if (approvalMatch && method === 'POST') {
      const approvalId = decodeParam(approvalMatch[1]);
      const body = await readJsonBody(req);
      const decision = body.decision === 'approve' || body.decision === 'approved' || body.decision === true
        ? 'approve'
        : (body.decision === 'deny' || body.decision === 'denied' || body.decision === false ? 'deny' : null);
      if (!decision) throw new HttpError(400, "decision 必须是 'approve' 或 'deny'");
      const found = findApproval(approvalId);
      if (!found) throw new HttpError(404, '审批请求不存在或已过期');
      if (body.runId && String(body.runId) !== found.runId) {
        throw new HttpError(404, '审批请求不属于该运行');
      }
      found.pending.resolve(decision);
      return sendJson(res, 200, { ok: true });
    }

    // --- Memories ---
    if (pathname === '/api/memories' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim();
      const limit = parseLimit(url.searchParams.get('limit'), 50);
      const kind = url.searchParams.get('kind') || null;
      const status = url.searchParams.get('status') || null;
      const memories = q
        ? await memory.searchMemories(q, { k: limit, ...(kind ? { kind } : {}), ...(status ? { status } : {}) })
        : memory.listMemories({ limit, ...(kind ? { kind } : {}), ...(status ? { status } : {}) });
      return sendJson(res, 200, { memories });
    }
    if (pathname === '/api/memories' && method === 'POST') {
      const body = await readJsonBody(req);
      const content = typeof body.content === 'string' ? body.content.trim() : '';
      if (!content) throw new HttpError(400, '记忆内容不能为空');
      let importance;
      if (body.importance !== undefined && body.importance !== null) {
        importance = Number(body.importance);
        if (!Number.isFinite(importance)) throw new HttpError(400, 'importance 必须是数字');
        importance = Math.min(1, Math.max(0, importance));
      }
      const kind = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : 'fact';
      const result = await memory.addMemory({
        content,
        kind,
        ...(importance !== undefined ? { importance } : {}),
        source: 'user',
      });
      if (!result || result.action === 'skipped') throw new HttpError(400, '记忆内容无效');
      return sendJson(res, 200, {
        id: result.id ?? result.memory?.id ?? null,
        action: result.action,
        memory: result.memory ?? null,
      });
    }
    const memMatch = /^\/api\/memories\/([^/]+)$/.exec(pathname);
    if (memMatch && method === 'DELETE') {
      const id = decodeParam(memMatch[1]);
      const ok = memory.deleteMemory(id);
      return sendJson(res, 200, { ok: Boolean(ok) });
    }
    const memDecision = /^\/api\/memories\/([^/]+)\/(approve|reject)$/.exec(pathname);
    if (memDecision && method === 'POST') {
      const id = decodeParam(memDecision[1]);
      const body = await readJsonBody(req);
      const updated = memDecision[2] === 'approve'
        ? memory.approveMemory(id, {
          replaceIds: Array.isArray(body.replaceIds) ? body.replaceIds : [],
        })
        : memory.rejectMemory(id, { reason: typeof body.reason === 'string' ? body.reason : '' });
      if (!updated) throw new HttpError(404, '待确认记忆不存在');
      return sendJson(res, 200, { ok: true, memory: updated });
    }

    // --- Profile ---
    if (pathname === '/api/profile' && method === 'GET') {
      return sendJson(res, 200, { profile: memory.listProfile() });
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const body = await readJsonBody(req);
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if (!key) throw new HttpError(400, 'key 不能为空');
      const value = body.value === undefined || body.value === null ? '' : String(body.value);
      let importance;
      if (body.importance !== undefined && body.importance !== null) {
        importance = Number(body.importance);
        if (!Number.isFinite(importance)) throw new HttpError(400, 'importance 必须是数字');
        importance = Math.min(1, Math.max(0, importance));
      }
      const entry = memory.setProfile(key, value, importance !== undefined ? { importance } : undefined);
      return sendJson(res, 200, { entry: entry ?? null });
    }
    const profMatch = /^\/api\/profile\/([^/]+)$/.exec(pathname);
    if (profMatch && method === 'DELETE') {
      const key = decodeParam(profMatch[1]);
      const ok = memory.deleteProfile(key);
      return sendJson(res, 200, { ok: Boolean(ok) });
    }

    // --- Tools / audit ---
    if (pathname === '/api/tools' && method === 'GET') {
      return sendJson(res, 200, { tools: registry.list() });
    }
    if (pathname === '/api/audit' && method === 'GET') {
      const limit = parseLimit(url.searchParams.get('limit'), 100, 500);
      const sessionId = url.searchParams.get('sessionId') || null;
      const entries = memory.listAudit({ limit, ...(sessionId ? { sessionId } : {}) });
      return sendJson(res, 200, { entries });
    }

    throw new HttpError(404, '接口不存在');
  }

  const server = http.createServer((req, res) => {
    (async () => {
      const method = req.method || 'GET';
      const rawUrl = req.url || '/';
      if (isInvalidPercentEncoding(rawUrl)) {
        return sendJson(res, 400, { error: '请求地址编码无效' });
      }
      let url;
      try {
        url = new URL(rawUrl, 'http://localhost');
      } catch {
        return sendJson(res, 400, { error: '请求地址无效' });
      }
      const pathname = url.pathname;

      // DNS-rebinding guard when bound to loopback.
      if (isLoopbackHost(host)) {
        const hh = hostnameOf(req.headers.host);
        if (req.headers.host && !isLoopbackHost(hh)) {
          return sendJson(res, 403, { error: '仅允许本机访问' });
        }
      }
      // Exact-origin check for browser requests: http only, loopback host, and the
      // exact host:port from the Host header. Reject `Origin: null` and any mismatch.
      const origin = req.headers.origin;
      let originMatchesHost = false;
      if (origin !== undefined) {
        if (origin !== 'null') {
          try {
            const u = new URL(origin);
            let expectedHost = '';
            try { expectedHost = new URL(`http://${req.headers.host || ''}`).host; } catch { /* invalid */ }
            originMatchesHost = u.protocol === 'http:'
              && u.origin === origin
              && !u.username && !u.password
              && u.pathname === '/' && !u.search && !u.hash
              && isLoopbackHost(u.hostname)
              && Boolean(expectedHost)
              && u.host.toLowerCase() === expectedHost.toLowerCase();
          } catch {
            originMatchesHost = false;
          }
        }
        if (!originMatchesHost) {
          return sendJson(res, 403, { error: '不允许跨源访问' });
        }
      }
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite === 'cross-site' || (fetchSite === 'same-site' && !originMatchesHost)) {
        return sendJson(res, 403, { error: '不允许跨站访问' });
      }
      // State-changing API calls must declare JSON, even with an empty body. This
      // prevents CORS simple requests (text/plain, form, etc.) from mutating state.
      if (pathname.startsWith('/api/') && JSON_MUTATING_METHODS.has(method)
          && !hasJsonContentType(req.headers['content-type'])) {
        return sendJson(res, 415, { error: '请求必须使用 application/json' });
      }

      if (pathname.startsWith('/api/') || pathname === '/healthz') {
        try {
          await handleApi(req, res, url);
        } catch (err) {
          const isHttp = err instanceof HttpError;
          const status = isHttp ? err.status : 500;
          const message = isHttp ? err.message : '服务器内部错误';
          if (!isHttp) {
            console.error('[spa] API unexpected error:', silent ? (err?.message || String(err)) : err);
          }
          if (!res.headersSent) {
            sendJson(res, status, { error: message });
          } else if (!res.writableEnded) {
            try { res.end(); } catch { /* ignore */ }
          }
        }
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/favicon.ico') {
          res.writeHead(204);
          return res.end();
        }
        return serveStatic(req, res, pathname);
      }
      return sendText(res, 405, 'Method not allowed');
    })().catch((err) => {
      console.error('[spa] request error:', silent ? (err?.message || String(err)) : err);
      if (!res.headersSent) sendJson(res, 500, { error: '服务器内部错误' });
      else if (!res.writableEnded) {
        try { res.end(); } catch { /* ignore */ }
      }
    });
  });
  // Malformed HTTP syntax must yield 400 (not a generic 500 or dangling socket).
  server.on('clientError', (_err, socket) => {
    if (!socket.writable) return;
    const payload = JSON.stringify({ error: '请求格式无效' });
    try {
      socket.end(
        'HTTP/1.1 400 Bad Request\r\n'
        + 'Content-Type: application/json; charset=utf-8\r\n'
        + `Content-Length: ${Buffer.byteLength(payload)}\r\n`
        + 'Connection: close\r\n\r\n'
        + payload,
      );
    } catch {
      socket.destroy();
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(desiredPort, host);
  }).catch(async (err) => {
    try { await mcpManager?.closeAll(); } catch { /* ignore */ }
    try { memory.close(); } catch { /* ignore */ }
    if (err?.code === 'EADDRINUSE') {
      throw new Error(`端口 ${desiredPort} 已被占用。请换一个端口，例如 spa serve --port 0`);
    }
    throw err;
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : desiredPort;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const urlHost = displayHost.includes(':') && !displayHost.startsWith('[') ? `[${displayHost}]` : displayHost;
  const url = `http://${urlHost}:${actualPort}`;
  if (!silent) {
    console.log(`[spa] SPA v${VERSION} 已启动：${url}`);
    console.log(`[spa] 数据目录：${config.home}`);
    if (mcpManager && Object.keys(mcpManager.errors || {}).length > 0) {
      console.warn(`[spa] 部分 MCP 服务器连接失败：${Object.keys(mcpManager.errors).join(', ')}`);
    }
  }

  let closePromise = null;
  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closing = true;
      for (const run of activeRuns.values()) abortRun(run);
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          resolve();
        }, 1500);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        try { server.closeIdleConnections?.(); } catch { /* ignore */ }
      });
      try { await mcpManager?.closeAll(); } catch { /* ignore */ }
      try { memory.close(); } catch { /* ignore */ }
    })();
    return closePromise;
  }

  return { url, port: actualPort, host, close, config, memory, registry, server };
}

export default startServer;
