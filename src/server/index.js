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
  configPath,
  ensureHome,
  getProviderConfig,
  listProviders,
  loadConfig,
  resolveHome,
} from '../config.js';
import { MemoryStore, VALID_RELATIONS } from '../memory/index.js';
import { createEmbedder } from '../memory/embeddings.js';
import { createProvider } from '../providers/index.js';
import { ToolRegistry, createBuiltinTools } from '../tools/index.js';
import { createEmailTools } from '../tools/email.js';
import {
  getEmailConfig,
  listAccounts as listEmailAccounts,
  listAllMessages as listAllEmailMessages,
  searchAllMessages as searchAllEmailMessages,
  listMessages as listSingleAccountMessages,
  searchMessages as searchSingleAccountMessages,
  getMessage as getEmailMessage,
  testAccount as testEmailAccount,
  closeAll as closeEmailClients,
} from '../email/index.js';
import { McpManager } from '../mcp/client.js';
import { Agent, buildSystemPrompt, makeCompleter } from '../core/agent.js';
import { createAgentRegistry, listAgents } from '../agents/index.js';
import { registerDelegatedRunTool } from '../agents/tool.js';
import { createVoiceService } from '../voice/index.js';
import { registerBrowserTools } from '../browser/tools.js';
import { registerComputerTools } from '../computer/index.js';
import { TriggerEngine, triggersConfig, renderPrompt } from '../core/triggers.js';
import { SkillStore } from '../skills/index.js';
import {
  writeAudit,
  queryAudit,
  fetchAllAudit,
  summarizeAudit,
} from './audit.js';
import { StatsTracker, buildStats, normalizeUsage } from './stats.js';
import { buildUsageReport } from '../core/budget.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const DEFAULT_MOBILE_DIR = path.resolve(__dirname, '..', 'mobile');
const PROFILE_BLOCKS = new Set(['human', 'persona', 'active_task', 'general']);
const WEB_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const MOBILE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src * wss: https:; " +
  "img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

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
  '.webmanifest': 'application/manifest+json; charset=utf-8',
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

function voiceErrorToHttp(err) {
  const code = String(err?.code || '');
  const message = redactSecrets(err?.message || '语音处理失败');
  if (code === 'BAD_REQUEST' || code === 'UNSUPPORTED_AUDIO_MIME') return new HttpError(400, message);
  if (['VOICE_MODEL_NOT_CONFIGURED', 'UNSUPPORTED_VOICE_ENGINE', 'FFMPEG_NOT_FOUND'].includes(code)) {
    return new HttpError(503, message);
  }
  return new HttpError(500, message);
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

// --- SYSTEM PROMPT CONFIG (delimited) ---------------------------------------------
const MAX_SYSTEM_PROMPT_CHARS = 20000;

function writeSystemPromptConfig(home, systemPrompt) {
  const file = configPath(home);
  let parsed = {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim()) parsed = JSON.parse(text);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  if (!parsed.agent || typeof parsed.agent !== 'object' || Array.isArray(parsed.agent)) parsed.agent = {};
  parsed.agent.systemPrompt = systemPrompt;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    }
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err.code)) throw err;
      fs.copyFileSync(tmp, file);
      fs.unlinkSync(tmp);
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

// --- EMAIL ACCOUNTS CONFIG (delimited) ----------------------------------------------
function writeEmailAccountsConfig(home, accounts) {
  const file = configPath(home);
  let parsed = {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim()) parsed = JSON.parse(text);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  if (!parsed.email || typeof parsed.email !== 'object' || Array.isArray(parsed.email)) parsed.email = {};
  parsed.email.accounts = accounts;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    }
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err.code)) throw err;
      fs.copyFileSync(tmp, file);
      fs.unlinkSync(tmp);
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}


// --- P2 feature config (dreaming / proactive / relations / triggers) -------------
const FEATURE_PATHS = {
  dreaming: ['memory', 'dreaming'],
  proactive: ['agent', 'proactive'],
  relations: ['memory', 'relations'],
  triggers: ['triggers'],
};

function readRawConfigFile(home) {
  const file = configPath(home);
  let parsed = {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim()) parsed = JSON.parse(text);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  return parsed;
}

function writeConfigSection(home, sectionPath, value) {
  const file = configPath(home);
  const parsed = readRawConfigFile(home);
  let node = parsed;
  for (let i = 0; i < sectionPath.length - 1; i += 1) {
    const key = sectionPath[i];
    if (!node[key] || typeof node[key] !== 'object' || Array.isArray(node[key])) node[key] = {};
    node = node[key];
  }
  node[sectionPath[sectionPath.length - 1]] = value;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    }
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err.code)) throw err;
      fs.copyFileSync(tmp, file);
      fs.unlinkSync(tmp);
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function featureBool(value, field) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1) return true;
  if (value === 'false' || value === 0) return false;
  throw new HttpError(400, `${field} 必须是布尔值`);
}

function featureNumber(value, field, { min, max, integer = false } = {}) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean' || typeof value === 'object') {
    throw new HttpError(400, `${field} 必须是数字`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} 必须是数字`);
  let out = integer ? Math.round(n) : n;
  if (min !== undefined) out = Math.max(min, out);
  if (max !== undefined) out = Math.min(max, out);
  return out;
}

/** Validate and merge a partial feature update over the current section. */
function normalizeFeatureSection(feature, current, body) {
  if (!Object.prototype.hasOwnProperty.call(FEATURE_PATHS, feature)) {
    throw new HttpError(404, `未知的功能配置 "${feature}"`);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  const cur = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const out = { ...cur };
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
  if (feature === 'dreaming') {
    if (has('enabled')) out.enabled = featureBool(body.enabled, 'enabled');
    if (has('intervalMs')) out.intervalMs = featureNumber(body.intervalMs, 'intervalMs', { min: 1000, max: 7 * 24 * 60 * 60 * 1000, integer: true });
    if (has('idleAfterMs')) out.idleAfterMs = featureNumber(body.idleAfterMs, 'idleAfterMs', { min: 0, max: 7 * 24 * 60 * 60 * 1000, integer: true });
    if (has('maxSessions')) out.maxSessions = featureNumber(body.maxSessions, 'maxSessions', { min: 1, max: 100, integer: true });
    if (has('maxMessagesPerSession')) out.maxMessagesPerSession = featureNumber(body.maxMessagesPerSession, 'maxMessagesPerSession', { min: 1, max: 200, integer: true });
    if (has('maxMemories')) out.maxMemories = featureNumber(body.maxMemories, 'maxMemories', { min: 1, max: 1000, integer: true });
    if (has('maxProposals')) out.maxProposals = featureNumber(body.maxProposals, 'maxProposals', { min: 1, max: 50, integer: true });
    if (has('requireConfirmation')) out.requireConfirmation = featureBool(body.requireConfirmation, 'requireConfirmation');
    return out;
  }
  if (feature === 'proactive') {
    if (has('enabled')) out.enabled = featureBool(body.enabled, 'enabled');
    if (has('intervalMs')) out.intervalMs = featureNumber(body.intervalMs, 'intervalMs', { min: 30000, max: 24 * 60 * 60 * 1000, integer: true });
    if (has('confidenceThreshold')) out.confidenceThreshold = featureNumber(body.confidenceThreshold, 'confidenceThreshold', { min: 0, max: 1 });
    if (has('maxCandidates')) out.maxCandidates = featureNumber(body.maxCandidates, 'maxCandidates', { min: 1, max: 20, integer: true });
    if (has('maxContextChars')) out.maxContextChars = featureNumber(body.maxContextChars, 'maxContextChars', { min: 500, max: 20000, integer: true });
    if (has('requireConfirmation')) out.requireConfirmation = featureBool(body.requireConfirmation, 'requireConfirmation');
    return out;
  }
  if (feature === 'relations') {
    if (has('enabled')) out.enabled = featureBool(body.enabled, 'enabled');
    if (has('autoLink')) out.autoLink = featureBool(body.autoLink, 'autoLink');
    if (has('allowed')) {
      if (!Array.isArray(body.allowed)) throw new HttpError(400, 'allowed 必须是关系类型数组');
      const allowed = [];
      for (const rel of body.allowed) {
        if (typeof rel !== 'string' || !VALID_RELATIONS.includes(rel)) {
          throw new HttpError(400, `allowed 包含不支持的关系类型：${String(rel)}`);
        }
        if (!allowed.includes(rel)) allowed.push(rel);
      }
      if (!allowed.length) throw new HttpError(400, 'allowed 至少需要一个关系类型');
      out.allowed = allowed;
    }
    const allowedList = Array.isArray(out.allowed) ? out.allowed : VALID_RELATIONS;
    if (has('defaultRelation') || !allowedList.includes(out.defaultRelation)) {
      const candidate = has('defaultRelation') ? body.defaultRelation : null;
      if (has('defaultRelation') && (typeof candidate !== 'string' || !VALID_RELATIONS.includes(candidate))) {
        throw new HttpError(400, 'defaultRelation 不是支持的关系类型');
      }
      if (has('defaultRelation') && !allowedList.includes(candidate)) {
        throw new HttpError(400, 'defaultRelation 必须在 allowed 之中');
      }
      out.defaultRelation = has('defaultRelation') ? candidate : allowedList[0];
    }
    if (has('minWeight')) out.minWeight = featureNumber(body.minWeight, 'minWeight', { min: 0, max: 1 });
    return out;
  }
  // triggers
  if (has('enabled')) out.enabled = featureBool(body.enabled, 'enabled');
  if (has('maxThreads')) out.maxThreads = featureNumber(body.maxThreads, 'maxThreads', { min: 1, max: 1000, integer: true });
  if (has('maxEventsPerThread')) out.maxEventsPerThread = featureNumber(body.maxEventsPerThread, 'maxEventsPerThread', { min: 1, max: 100000, integer: true });
  if (has('allowSlowPath')) out.allowSlowPath = featureBool(body.allowSlowPath, 'allowSlowPath');
  return out;
}

async function runEngineRoute(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 400;
    throw new HttpError(status, err?.message || String(err));
  }
}

function normalizeEmailAccountInput(body) {
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const rawId = str(body.id) || str(body.name) || str(body.user);
  const id = rawId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  const host = str(body.host);
  const user = str(body.user);
  if (!id) throw new HttpError(400, '账号 id 不能为空');
  if (!host) throw new HttpError(400, 'IMAP 服务器 host 不能为空');
  if (!user) throw new HttpError(400, '邮箱账号 user 不能为空');
  const port = Number(body.port) || (body.secure === false ? 143 : 993);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'port 无效');
  const account = {
    id,
    name: str(body.name) || str(body.user),
    host,
    port,
    secure: body.secure !== false,
    user,
    password: typeof body.password === 'string' ? body.password : '',
    mailbox: str(body.mailbox) || 'INBOX',
    rejectUnauthorized: body.rejectUnauthorized !== false,
  };
  if (body.accessToken) account.accessToken = String(body.accessToken);
  if (Number.isFinite(Number(body.limit)) && Number(body.limit) > 0) account.limit = Math.min(200, Math.round(Number(body.limit)));
  return account;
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

/** Validate an optional conversation access field ('default' | 'full'). */
function parseAccessField(body, field = 'access') {
  if (!body || body[field] === undefined) return undefined;
  const value = body[field];
  if (value !== 'default' && value !== 'full') {
    throw new HttpError(400, `${field} 必须是 'default' 或 'full'`);
  }
  return value;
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

function encodeOffsetCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function parseCursorOffset(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    const offset = Number(parsed?.offset);
    return Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : null;
  } catch {
    return null;
  }
}

function serveStaticFrom(req, res, relPath, rootDir, { mobile = false } = {}) {
  let rel = relPath || '/';
  if (rel === '/') rel = '/index.html';
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return sendText(res, 400, 'Bad request');
  }
  if (decoded.includes('\0')) return sendText(res, 400, 'Bad request');
  const filePath = path.resolve(rootDir, `.${decoded}`);
  if (!isInsideDir(filePath, rootDir)) {
    return sendText(res, 403, 'Forbidden');
  }
  // Symlink/junction guard: the real target must also stay inside the real root.
  let realRoot;
  let realFile;
  try {
    realRoot = fs.realpathSync(rootDir);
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
    headers['content-security-policy'] = mobile ? MOBILE_CSP : WEB_CSP;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(realFile);
  stream.on('error', () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

function serveStatic(req, res, pathname) {
  return serveStaticFrom(req, res, pathname, WEB_DIR);
}

/** Map `/m` and `/m/...` onto the mobile web app directory (traversal-safe). */
function serveMobile(req, res, pathname, mobileDir) {
  let rel;
  if (pathname === '/m' || pathname === '/m/') rel = '/';
  else rel = pathname.slice(2); // keep the leading '/'
  if (!rel.startsWith('/')) rel = `/${rel}`;
  return serveStaticFrom(req, res, rel, mobileDir, { mobile: true });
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
 * @param {object} [opts.jobManager] optional injected JobManager (tests)
 * @param {string} [opts.mobileDir] directory served under `/m/` (defaults to src/mobile)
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
  const mobileDir = path.resolve(opts.mobileDir || DEFAULT_MOBILE_DIR);

  // --- Memory ---------------------------------------------------------------------
  let memory = opts.memory;
  if (!memory) {
    const embedder = createEmbedder(config.embedding || {}, { fetchImpl, env: process.env });
    memory = new MemoryStore({ dbPath: config.dbPath, embedder, config });
    await memory.init();
  }

  // --- Tools ----------------------------------------------------------------------
  // JobManager is optional: another workflow may or may not provide tools/jobs.js.
  let jobManager = opts.jobManager || null;
  if (!jobManager) {
    try {
      const jobsModule = await import('../tools/jobs.js');
      const JobManagerCtor = jobsModule.JobManager || jobsModule.default || null;
      if (typeof JobManagerCtor === 'function') {
        jobManager = new JobManagerCtor(config.tools?.jobs || {});
      }
    } catch {
      /* tools/jobs.js is optional; /api/jobs and background tools degrade gracefully */
    }
  }
  const closeJobs = () => {
    try {
      if (typeof jobManager?.close === 'function') jobManager.close();
      else if (typeof jobManager?.cleanup === 'function') jobManager.cleanup();
    } catch { /* ignore */ }
  };
  const registry = new ToolRegistry({
    config,
    workspace: config.agent.workspace,
    memory,
    fetchImpl,
    ...(jobManager ? { jobManager } : {}),
  });
  try {
    registry.registerMany(createBuiltinTools({
      workspace: config.agent.workspace,
      memory,
      config,
      fetchImpl,
      ...(jobManager ? { jobManager } : {}),
    }));
  } catch (err) {
    closeJobs();
    try { memory.close(); } catch { /* ignore */ }
    throw err;
  }
  if (jobManager && !registry.jobManager) {
    try { registry.jobManager = jobManager; } catch { /* ignore */ }
  }
  // --- Email tools (read-only, multi-account IMAP) --------------------------------
  try {
    registry.registerMany(createEmailTools({ config, env: process.env }));
  } catch { /* email tools are optional; server still boots */ }
  let browserManager = null;
  try {
    const browserState = registerBrowserTools({
      registry,
      config,
      env: process.env,
      manager: opts.browserManager || null,
    });
    browserManager = browserState.manager || null;
  } catch (err) {
    if (!silent) console.warn(`[spa] Browser tools init failed: ${err?.message || err}`);
  }
  let computerDriver = null;
  try {
    const computerState = registerComputerTools({
      registry,
      config,
      env: process.env,
      driver: opts.computerDriver || null,
    });
    computerDriver = computerState.driver || null;
  } catch (err) {
    if (!silent) console.warn(`[spa] Desktop tools init failed: ${err?.message || err}`);
  }
  let skills = opts.skills || null;
  if (!skills) {
    skills = new SkillStore({ dir: config.skills?.dir || path.join(home, 'skills') });
    try { await skills.init(); } catch { /* skill store is optional */ }
  }

  // --- Multi-agent adapters + delegated_run tool (optional; depends on delegator) --
  const agentRegistry = createAgentRegistry({ config, env: process.env });
  let delegateTaskFn = null;
  try {
    const delegator = await import('../core/delegator.js');
    if (typeof delegator.delegateTask === 'function') delegateTaskFn = delegator.delegateTask;
  } catch {
    /* delegator is optional; skip registering delegated_run when unavailable */
  }
  if (delegateTaskFn) {
    try {
      registerDelegatedRunTool({
        registry,
        config,
        memory,
        skills,
        workspace: config.agent.workspace,
        delegateTaskFn,
        agentRegistry,
        resolveProvider,
        onApproval: null,
        logger: silent ? { debug() {} } : console,
        source: 'server',
      });
    } catch {
      /* registering the optional tool must never break server startup */
    }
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
  const voiceService = opts.voiceService || createVoiceService({ config, env: process.env });

  const activeRuns = new Map(); // runId -> { sessionId, controller, approvals, startedAt, provider, ... }
  const statsTracker = new StatsTracker();
  const runSummaries = new Map(); // runId -> bounded summary for GET /api/tasks/:id
  const RUN_SUMMARY_LIMIT = 200;
  const TASK_EVENT_LIMIT = 100;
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

  function resolveTaskIdWaiters(run, taskId) {
    if (!run || !taskId) return;
    if (!Array.isArray(run.taskIdWaiters)) return;
    const waiters = run.taskIdWaiters.splice(0);
    for (const fn of waiters) {
      try { fn(taskId); } catch { /* ignore */ }
    }
  }

  function setRunTaskId(run, taskId) {
    if (!run || !taskId || run.taskId) return;
    run.taskId = String(taskId);
    resolveTaskIdWaiters(run, run.taskId);
  }

  /** Capture agent events for audit/stats without changing the SSE event order. */
  function captureRunEvent(run, ev) {
    if (!run || !ev || typeof ev !== 'object') return;
    if (run.captureEvents && Array.isArray(run.events)) {
      run.events.push(ev);
      if (run.events.length > TASK_EVENT_LIMIT) run.events.splice(0, run.events.length - TASK_EVENT_LIMIT);
    }
    if (ev.taskId && !run.taskId) setRunTaskId(run, ev.taskId);
    if (ev.type === 'usage') {
      const usage = normalizeUsage(ev);
      if (usage) {
        run.lastUsage = usage;
        statsTracker.noteUsage(run.runId, usage);
      }
    }
    if (ev.type === 'task_started' && ev.taskId) {
      if (!run.auditedTaskStarts) run.auditedTaskStarts = new Set();
      const key = String(ev.taskId);
      if (!run.auditedTaskStarts.has(key)) {
        run.auditedTaskStarts.add(key);
        writeAudit(memory, {
          type: 'task_started',
          sessionId: run.sessionId,
          data: {
            runId: run.runId,
            taskId: ev.taskId,
            ...(typeof ev.goal === 'string' ? { goal: ev.goal.slice(0, 500) } : {}),
            ...(ev.resumedFrom ? { resumedFrom: ev.resumedFrom } : {}),
          },
        });
      }
    }
    if (ev.type === 'task_finished' && ev.taskId) {
      if (!run.auditedTaskFinishes) run.auditedTaskFinishes = new Set();
      const key = `${ev.taskId}:${ev.status || ''}`;
      if (!run.auditedTaskFinishes.has(key)) {
        run.auditedTaskFinishes.add(key);
        writeAudit(memory, {
          type: 'task_finished',
          sessionId: run.sessionId,
          data: {
            runId: run.runId,
            taskId: ev.taskId,
            status: ev.status ?? null,
            verified: ev.verified ?? null,
          },
        });
      }
    }
  }

  function createRun({
    sessionId,
    providerName,
    kind = 'chat',
    inputChars = 0,
    captureEvents = false,
    resumedFrom = null,
  }) {
    const runId = crypto.randomUUID();
    const controller = new AbortController();
    const run = {
      runId,
      sessionId,
      controller,
      approvals: new Map(),
      startedAt: Date.now(),
      provider: providerName,
      kind,
      resumedFrom,
      captureEvents,
      events: captureEvents ? [] : null,
      taskId: null,
      taskIdWaiters: [],
      lastUsage: null,
      usage: null,
      answer: null,
      error: null,
      steps: null,
      status: 'running',
      endedAt: null,
      auditedTaskStarts: new Set(),
      auditedTaskFinishes: new Set(),
    };
    run.emit = (ev) => captureRunEvent(run, ev);
    activeRuns.set(runId, run);
    statsTracker.startRun(runId, { kind });
    writeAudit(memory, {
      type: 'run_start',
      sessionId,
      data: {
        runId,
        sessionId: sessionId ?? null,
        provider: providerName,
        kind,
        inputChars,
      },
    });
    return run;
  }

  /** Build an approval requester bound to one run (ownership by runId). */
  function makeApprovalRequester(run) {
    return ({ tool, args, risk }) => {
      if (run.controller.signal.aborted) return Promise.resolve(false);
      const approvalId = crypto.randomUUID();
      return new Promise((resolve) => {
        let settled = false;
        const finish = (decision) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          run.controller.signal.removeEventListener('abort', onAbort);
          run.approvals.delete(approvalId);
          const approved = decision === 'approve' || decision === true || decision === 'allow';
          statsTracker.recordApproval(approved ? 'approve' : 'deny');
          resolve(approved);
        };
        const onAbort = () => finish('deny');
        const timer = setTimeout(() => finish('deny'), approvalTimeoutMs);
        timer.unref?.();
        run.approvals.set(approvalId, { tool, args, risk, resolve: finish });
        run.controller.signal.addEventListener('abort', onAbort, { once: true });
        run.emit({ type: 'approval_request', approvalId, runId: run.runId, tool, args, risk });
      });
    };
  }

  function recordRunSummary(run) {
    const summary = {
      runId: run.runId,
      taskId: run.taskId ?? null,
      sessionId: run.sessionId ?? null,
      kind: run.kind || 'chat',
      status: run.status,
      provider: run.provider ?? null,
      startedAt: run.startedAt,
      endedAt: run.endedAt ?? null,
      steps: run.steps ?? null,
      usage: run.usage ?? run.lastUsage ?? null,
      answer: run.answer ?? null,
      error: run.error ?? null,
      resumedFrom: run.resumedFrom ?? null,
      ...(run.captureEvents ? { events: Array.isArray(run.events) ? run.events.slice() : [] } : {}),
    };
    runSummaries.set(run.runId, summary);
    while (runSummaries.size > RUN_SUMMARY_LIMIT) {
      const oldest = runSummaries.keys().next().value;
      runSummaries.delete(oldest);
    }
    return summary;
  }

  /** Finalize a run exactly once: tracker, audit run_end, summary, active-run cleanup. */
  function completeRun(run, status, { result = null, error = null } = {}) {
    if (!run || run._finalized) return null;
    run._finalized = true;
    run.status = status;
    run.endedAt = Date.now();
    if (result && typeof result === 'object') {
      if (result.taskId && !run.taskId) setRunTaskId(run, result.taskId);
      if (result.answer !== undefined) run.answer = result.answer;
      if (result.steps !== undefined) run.steps = result.steps;
      const usage = normalizeUsage(result.usage);
      if (usage) {
        run.usage = usage;
        statsTracker.noteUsage(run.runId, usage);
      }
    }
    const usage = normalizeUsage(run.usage) || normalizeUsage(run.lastUsage) || null;
    run.usage = usage;
    const durationMs = Math.max(0, run.endedAt - run.startedAt);
    let errorText = null;
    if (error) {
      errorText = redactSecrets(String(error?.message || error)).slice(0, 500);
      run.error = errorText;
    }
    statsTracker.finishRun(run.runId, status, { usage });
    writeAudit(memory, {
      type: 'run_end',
      sessionId: run.sessionId,
      data: {
        runId: run.runId,
        sessionId: run.sessionId ?? null,
        kind: run.kind || 'chat',
        status,
        taskId: run.taskId ?? null,
        steps: run.steps ?? null,
        usage,
        durationMs,
        provider: run.provider ?? null,
        ...(errorText ? { error: errorText } : {}),
        ...(error?.code ? { code: error.code } : {}),
        ...(run.resumedFrom ? { resumedFrom: run.resumedFrom } : {}),
      },
    });
    for (const pending of run.approvals.values()) {
      try { pending.resolve('deny'); } catch { /* ignore */ }
    }
    run.approvals.clear();
    activeRuns.delete(run.runId);
    recordRunSummary(run);
    return run;
  }

  function waitForTaskId(run, timeoutMs = 2000) {
    if (run.taskId) return Promise.resolve(run.taskId);
    return new Promise((resolve) => {
      let done = false;
      const settle = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => settle(null), timeoutMs);
      timer.unref?.();
      run.taskIdWaiters.push(settle);
    });
  }

  function startBackgroundRun({ input, sessionId, providerName, provider, resumedFrom = null }) {
    const run = createRun({
      sessionId,
      providerName,
      kind: 'task',
      inputChars: input.length,
      captureEvents: true,
      resumedFrom,
    });
    run.emit({
      type: 'run_start',
      runId: run.runId,
      sessionId,
      provider: providerName,
      ...(resumedFrom ? { resumedFrom } : {}),
    });
    let agent;
    try {
      agent = new Agent({
        memory,
        provider,
        registry,
        skills,
        config,
        workspace: config.agent.workspace,
        onApproval: makeApprovalRequester(run),
        logger: silent ? { debug() {} } : console,
      });
    } catch (err) {
      completeRun(run, 'failed', { error: err });
      run.emit({ type: 'error', runId: run.runId, message: redactSecrets(String(err?.message || err)).slice(0, 1000), code: err?.code || 'RUN_ERROR' });
      return { run };
    }
    const onEvent = (ev) => run.emit(ev);
    let promise;
    try {
      if (resumedFrom) {
        promise = Promise.resolve(agent.resumeTask(resumedFrom, {
          runId: run.runId,
          signal: run.controller.signal,
          onEvent,
        }));
      } else if (typeof agent.start === 'function') {
        const started = agent.start({ runId: run.runId, sessionId, input, signal: run.controller.signal, onEvent });
        promise = started && typeof started.then === 'function'
          ? started
          : (started && started.promise ? started.promise : null);
        if (!promise) throw new Error('Agent.start 未返回 promise');
      } else {
        promise = Promise.resolve(agent.run({ sessionId, input, signal: run.controller.signal, onEvent }));
      }
    } catch (err) {
      promise = Promise.reject(err);
    }
    Promise.resolve(promise).then(
      (result) => {
        const res = result && typeof result === 'object' ? result : {};
        run.emit({
          type: 'done',
          runId: run.runId,
          sessionId,
          taskId: res.taskId ?? run.taskId ?? null,
          answer: res.answer ?? null,
          usage: res.usage ?? run.lastUsage ?? null,
        });
        completeRun(run, 'completed', { result: res });
      },
      (err) => {
        const aborted = run.controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORTED';
        if (aborted) {
          run.emit({ type: 'cancelled', runId: run.runId });
          completeRun(run, 'cancelled');
        } else {
          const message = redactSecrets(String(err?.message || err)).slice(0, 1000);
          run.emit({ type: 'error', runId: run.runId, message, code: err?.code || 'RUN_ERROR' });
          completeRun(run, 'failed', { error: err });
        }
      },
    );
    return { run };
  }


  // --- P2 features: dreaming / proactive engines, triggers, schedulers ----------
  let dreamingModulePromise = null;
  function loadDreamingModule() {
    if (!dreamingModulePromise) {
      dreamingModulePromise = import('../memory/dreaming.js').catch((err) => {
        dreamingModulePromise = null;
        throw err;
      });
    }
    return dreamingModulePromise;
  }
  let proactiveModulePromise = null;
  function loadProactiveModule() {
    if (!proactiveModulePromise) {
      proactiveModulePromise = import('../core/proactive.js').catch((err) => {
        proactiveModulePromise = null;
        throw err;
      });
    }
    return proactiveModulePromise;
  }

  let triggerEngine = null;
  function getTriggerEngine() {
    if (!triggerEngine) {
      triggerEngine = new TriggerEngine({
        memory,
        config,
        onSlowPath: handleSlowPath,
      });
    }
    return triggerEngine;
  }

  function resolveProviderOrHttpError() {
    try {
      return resolveProvider(config.provider);
    } catch (err) {
      if (err instanceof ConfigError) throw new HttpError(400, err.message);
      throw err;
    }
  }

  async function handleSlowPath({ trigger = null, subscription = null, event = null, thread = null } = {}) {
    const fail = (message, extra = {}) => {
      const text = redactSecrets(String(message || 'trigger failed')).slice(0, 500);
      try {
        writeAudit(memory, {
          type: 'trigger_run_failed',
          data: {
            threadId: thread?.id ?? null,
            triggerId: trigger?.id ?? null,
            subscriptionId: subscription?.id ?? null,
            eventId: event?.id ?? null,
            error: text,
            ...extra,
          },
        });
      } catch { /* audit is best effort */ }
      return new Error(text);
    };
    if (closing) throw fail('服务正在关闭');
    if (!config.triggers?.enabled) throw fail('触发器未启用');
    if (!triggersConfig(config).allowSlowPath) throw fail('慢路径已禁用');
    let provider;
    try {
      provider = resolveProvider(config.provider);
    } catch (err) {
      throw fail(`模型提供方不可用：${err?.message || err}`);
    }
    const template = typeof trigger?.prompt === 'string' && trigger.prompt.trim()
      ? trigger.prompt
      : '请处理以下触发事件并给出结论。\n线程：{{thread}}\n事件类型：{{type}}\n来源：{{source}}\n事件数据：{{payload}}';
    const input = renderPrompt(template, { thread, event, trigger });
    const label = trigger?.name || thread?.name || '事件';
    const title = `触发：${String(label).slice(0, 100)}`;
    const session = memory.createSession({ title, model: provider.model || '' });
    try {
      writeAudit(memory, {
        type: 'session_created',
        sessionId: session.id,
        data: { sessionId: session.id, title: session.title ?? title, model: session.model ?? provider.model ?? null, access: session.access, source: 'trigger' },
      });
    } catch { /* ignore */ }
    const run = createRun({
      sessionId: session.id,
      providerName: provider.name || config.provider,
      kind: 'trigger',
      inputChars: input.length,
    });
    try {
      const agent = new Agent({
        memory,
        provider,
        registry,
        skills,
        config,
        workspace: config.agent.workspace,
        onApproval: async () => false,
        logger: silent ? { debug() {} } : console,
      });
      const result = await agent.run({
        sessionId: session.id,
        input,
        signal: run.controller.signal,
        onEvent: (ev) => captureRunEvent(run, ev),
      });
      completeRun(run, 'completed', { result });
      const answer = typeof result?.answer === 'string' ? result.answer.slice(0, 2000) : null;
      return { runId: run.runId, sessionId: session.id, answer };
    } catch (err) {
      completeRun(run, 'failed', { error: err });
      throw fail(err?.message || String(err), { runId: run.runId, sessionId: session.id });
    }
  }

  function writeFeatureAudit(type, data) {
    try { writeAudit(memory, { type, data }); } catch { /* ignore */ }
  }

  let dreamInFlight = false;
  let proactiveInFlight = false;

  async function runScheduledDreaming() {
    if (closing || dreamInFlight) return;
    if (!config.memory?.dreaming?.enabled) return;
    let provider;
    try { provider = resolveProvider(config.provider); } catch { return; }
    dreamInFlight = true;
    try {
      const mod = await loadDreamingModule();
      const complete = makeCompleter(provider, { maxTokens: 1800, temperature: 0.2 });
      const result = await mod.runDreaming({ memory, complete, config: config.memory?.dreaming || {} });
      writeFeatureAudit('dream_run', {
        trigger: 'schedule',
        sessions: result?.examined?.sessions ?? null,
        proposals: Array.isArray(result?.proposals) ? result.proposals.length : 0,
        parseError: result?.parseError ?? null,
      });
    } catch (err) {
      writeFeatureAudit('dream_run_failed', { trigger: 'schedule', error: redactSecrets(String(err?.message || err)).slice(0, 500) });
    } finally {
      dreamInFlight = false;
    }
  }

  async function runScheduledProactive() {
    if (closing || proactiveInFlight) return;
    if (!config.agent?.proactive?.enabled) return;
    let provider;
    try { provider = resolveProvider(config.provider); } catch { return; }
    proactiveInFlight = true;
    try {
      const mod = await loadProactiveModule();
      const ProactiveEngine = mod.ProactiveEngine || mod.default;
      const complete = makeCompleter(provider, { maxTokens: 900, temperature: 0.2 });
      const engine = new ProactiveEngine({ memory, complete, config: config.agent?.proactive || {} });
      const result = await engine.scan();
      writeFeatureAudit('proactive_run', {
        trigger: 'schedule',
        produced: Array.isArray(result?.produced) ? result.produced.length : 0,
        skipped: Array.isArray(result?.skipped) ? result.skipped.length : 0,
      });
    } catch (err) {
      writeFeatureAudit('proactive_run_failed', { trigger: 'schedule', error: redactSecrets(String(err?.message || err)).slice(0, 500) });
    } finally {
      proactiveInFlight = false;
    }
  }

  let dreamingTimer = null;
  let proactiveTimer = null;
  function clearFeatureTimers() {
    if (dreamingTimer) { clearInterval(dreamingTimer); dreamingTimer = null; }
    if (proactiveTimer) { clearInterval(proactiveTimer); proactiveTimer = null; }
  }
  function armFeatureTimers() {
    clearFeatureTimers();
    if (closing) return;
    const dreaming = config.memory?.dreaming;
    if (dreaming?.enabled) {
      const ms = Math.max(1000, Number(dreaming.intervalMs) || 21600000);
      dreamingTimer = setInterval(() => { runScheduledDreaming().catch(() => {}); }, ms);
      dreamingTimer.unref?.();
    }
    const proactive = config.agent?.proactive;
    if (proactive?.enabled) {
      const ms = Math.max(30000, Number(proactive.intervalMs) || 300000);
      proactiveTimer = setInterval(() => { runScheduledProactive().catch(() => {}); }, ms);
      proactiveTimer.unref?.();
    }
  }

  function jobList() {
    try {
      if (jobManager && typeof jobManager.list === 'function') {
        const list = jobManager.list();
        return Array.isArray(list) ? list : [];
      }
    } catch { /* ignore */ }
    return [];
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
    let jobsSummary = { total: 0, running: 0, completed: 0, failed: 0, killed: 0 };
    try {
      const items = jobList();
      jobsSummary = { total: items.length, running: 0, completed: 0, failed: 0, killed: 0 };
      for (const job of items) {
        const st = String(job?.status || '');
        if (st === 'running') jobsSummary.running += 1;
        else if (st === 'completed') jobsSummary.completed += 1;
        else if (st === 'failed') jobsSummary.failed += 1;
        else if (st === 'killed') jobsSummary.killed += 1;
      }
    } catch { /* ignore */ }
    let auditInfo = { total: 0, byType: {} };
    try { auditInfo = summarizeAudit(fetchAllAudit(memory)); } catch { /* ignore */ }
    let skillsInfo = [];
    try {
      if (skills && typeof skills.list === 'function') {
        skillsInfo = (skills.list() || []).map((s) => ({
          name: s?.name || String(s?.name ?? ''),
          description: s?.description || '',
        })).filter((s) => s.name);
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
      ui: { hotkey: config.ui?.hotkey || 'CommandOrControl+Shift+Space', desktop: false, systemPromptConfigured: Boolean(config.agent?.systemPrompt) },
      mcp: {
        servers: Object.keys(mcpManager?.servers || {}),
        errors: mcpErrors,
      },
      jobs: jobsSummary,
      audit: auditInfo,
      skills: skillsInfo,
      email: (() => {
        try {
          const accounts = listEmailAccounts(config, process.env);
          return { accounts, configured: accounts.filter((a) => a.configured).length };
        } catch { return { accounts: [], configured: 0 }; }
      })(),
      activeRuns: activeRuns.size,
      features: {
        dreaming: { ...(config.memory?.dreaming || {}) },
        proactive: { ...(config.agent?.proactive || {}) },
        relations: { ...(config.memory?.relations || {}), allowed: [...(config.memory?.relations?.allowed || [])] },
        triggers: triggersConfig(config),
        computer: { enabled: config.computer?.enabled === true },
        browser: { enabled: config.browser?.enabled === true },
        voice: { enabled: config.voice?.enabled !== false },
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

    if (pathname === '/api/stats' && method === 'GET') {
      return sendJson(res, 200, {
        ...buildStats({ tracker: statsTracker, memory, version: VERSION }),
        usage: buildUsageReport({ memory, config, limit: 10 }),
      });
    }

    if (pathname === '/api/usage' && method === 'GET') {
      const limit = parseLimit(url.searchParams.get('limit'), 50, 200);
      const sessionId = url.searchParams.get('sessionId') || null;
      const agent = url.searchParams.get('agent') || null;
      const provider = url.searchParams.get('provider') || null;
      return sendJson(res, 200, buildUsageReport({ memory, config, sessionId, agent, provider, limit }));
    }

    if (pathname === '/api/usage/ledger' && method === 'GET') {
      const limit = parseLimit(url.searchParams.get('limit'), 50, 200);
      const offsetRaw = Number(url.searchParams.get('offset'));
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
      const sessionId = url.searchParams.get('sessionId') || null;
      const agent = url.searchParams.get('agent') || null;
      const provider = url.searchParams.get('provider') || null;
      const since = url.searchParams.get('since') || null;
      if (since && Number.isNaN(Date.parse(since))) {
        throw new HttpError(400, 'since 必须是可解析的时间');
      }
      const entries = memory.listUsage({ limit, offset, sessionId, agent, provider, since });
      const summary = memory.usageSummary({ sessionId, agent, provider, since });
      return sendJson(res, 200, {
        entries,
        total: Number(summary.entries) || 0,
        limit,
        offset,
      });
    }

    if (pathname === '/api/budget' && method === 'GET') {
      const report = buildUsageReport({ memory, config, limit: 1 });
      return sendJson(res, 200, {
        budget: report.budget,
        pricing: config.pricing && typeof config.pricing === 'object' ? config.pricing : {},
        today: { ...report.summary, since: report.since },
      });
    }

    // --- P2 feature config (GET / PUT) ------------------------------------------
    if (pathname === '/api/features/config' && method === 'GET') {
      return sendJson(res, 200, {
        dreaming: { ...(config.memory?.dreaming || {}) },
        proactive: { ...(config.agent?.proactive || {}) },
        relations: { ...(config.memory?.relations || {}), allowed: [...(config.memory?.relations?.allowed || [])] },
        triggers: triggersConfig(config),
      });
    }
    const featureMatch = /^\/api\/features\/config\/([^/]+)$/.exec(pathname);
    if (featureMatch) {
      const feature = decodeParam(featureMatch[1]);
      if (!Object.prototype.hasOwnProperty.call(FEATURE_PATHS, feature)) {
        throw new HttpError(404, `未知的功能配置 "${feature}"`);
      }
      const sectionPath = FEATURE_PATHS[feature];
      const current = sectionPath.length === 2
        ? config[sectionPath[0]]?.[sectionPath[1]]
        : config[sectionPath[0]];
      if (method === 'GET') {
        const view = feature === 'triggers' ? triggersConfig(config) : { ...(current || {}) };
        if (feature === 'relations' && Array.isArray(view.allowed)) view.allowed = [...view.allowed];
        return sendJson(res, 200, { feature, config: view });
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const next = normalizeFeatureSection(feature, current, body);
        writeConfigSection(config.home, sectionPath, next);
        if (sectionPath.length === 2) {
          if (!config[sectionPath[0]] || typeof config[sectionPath[0]] !== 'object') config[sectionPath[0]] = {};
          config[sectionPath[0]][sectionPath[1]] = next;
        } else {
          config[sectionPath[0]] = next;
        }
        if (feature === 'relations' && memory && memory.relations && typeof memory.relations === 'object') {
          memory.relations = {
            enabled: next.enabled !== false,
            autoLink: next.autoLink !== false,
            defaultRelation: next.defaultRelation,
            allowed: [...next.allowed],
            minWeight: next.minWeight,
          };
        }
        if (feature === 'triggers' && triggerEngine) triggerEngine.config = triggersConfig(config);
        armFeatureTimers();
        const view = feature === 'triggers' ? triggersConfig(config) : (feature === 'relations' ? { ...next, allowed: [...next.allowed] } : { ...next });
        return sendJson(res, 200, { ok: true, feature, config: view });
      }
      throw new HttpError(405, 'Method not allowed');
    }

    // --- S10 dreaming ------------------------------------------------------------
    if (pathname === '/api/dream' && method === 'POST') {
      if (closing) throw new HttpError(503, '服务正在关闭');
      if (dreamInFlight) throw new HttpError(409, '整理任务正在进行中');
      dreamInFlight = true;
      try {
        await readJsonBody(req);
        const provider = resolveProviderOrHttpError();
        let mod;
        try { mod = await loadDreamingModule(); } catch (err) { throw new HttpError(500, `整理模块不可用：${err?.message || err}`); }
        const complete = makeCompleter(provider, { maxTokens: 1800, temperature: 0.2 });
        const result = await mod.runDreaming({ memory, complete, config: config.memory?.dreaming || {} });
        writeFeatureAudit('dream_run', {
          trigger: 'api',
          sessions: result?.examined?.sessions ?? null,
          proposals: Array.isArray(result?.proposals) ? result.proposals.length : 0,
          parseError: result?.parseError ?? null,
        });
        return sendJson(res, 200, { ok: true, ...result });
      } finally {
        dreamInFlight = false;
      }
    }
    if (pathname === '/api/dream/proposals' && method === 'GET') {
      const rawStatus = (url.searchParams.get('status') || 'pending').trim();
      if (!['pending', 'applied', 'rejected', 'all'].includes(rawStatus)) throw new HttpError(400, 'status 无效');
      const limit = parseLimit(url.searchParams.get('limit'), 50, 200);
      let mod;
      try { mod = await loadDreamingModule(); } catch (err) { throw new HttpError(500, `整理模块不可用：${err?.message || err}`); }
      const proposals = mod.listDreamProposals(memory, { status: rawStatus === 'all' ? null : rawStatus, limit });
      return sendJson(res, 200, { proposals });
    }
    const dreamDecision = /^\/api\/dream\/proposals\/([^/]+)\/(apply|reject)$/.exec(pathname);
    if (dreamDecision && method === 'POST') {
      const id = decodeParam(dreamDecision[1]);
      const action = dreamDecision[2];
      const body = await readJsonBody(req);
      const reviewedBy = typeof body.reviewedBy === 'string' && body.reviewedBy.trim() ? body.reviewedBy.trim().slice(0, 80) : 'user';
      const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
      let mod;
      try { mod = await loadDreamingModule(); } catch (err) { throw new HttpError(500, `整理模块不可用：${err?.message || err}`); }
      const result = action === 'apply'
        ? await mod.applyDreamProposal(memory, id, { reviewedBy, ...(reason ? { reason } : {}) })
        : mod.rejectDreamProposal(memory, id, { reviewedBy, ...(reason ? { reason } : {}) });
      if (!result || result.ok === false || result.ok === undefined) {
        const message = String(result?.error || '操作失败');
        throw new HttpError(/not found|不存在|unknown/i.test(message) ? 404 : 400, message);
      }
      return sendJson(res, 200, { ok: true, ...result });
    }

    // --- S4 proactive -------------------------------------------------------------
    if (pathname === '/api/proactive/suggestions' && method === 'GET') {
      const rawStatus = (url.searchParams.get('status') || 'pending').trim();
      if (!['pending', 'active', 'all'].includes(rawStatus)) throw new HttpError(400, 'status 无效');
      const limit = parseLimit(url.searchParams.get('limit'), 100, 200);
      let rows = [];
      try {
        rows = memory.listMemories({ status: rawStatus === 'all' ? 'all' : rawStatus, limit }) || [];
      } catch { rows = []; }
      const suggestions = rows.filter((m) => m && m.source === 'proactive');
      return sendJson(res, 200, { suggestions });
    }
    if (pathname === '/api/proactive/run' && method === 'POST') {
      if (closing) throw new HttpError(503, '服务正在关闭');
      if (proactiveInFlight) throw new HttpError(409, '主动扫描正在进行中');
      proactiveInFlight = true;
      try {
        await readJsonBody(req);
        const provider = resolveProviderOrHttpError();
        let mod;
        try { mod = await loadProactiveModule(); } catch (err) { throw new HttpError(500, `主动扫描模块不可用：${err?.message || err}`); }
        const ProactiveEngine = mod.ProactiveEngine || mod.default;
        const complete = makeCompleter(provider, { maxTokens: 900, temperature: 0.2 });
        const engine = new ProactiveEngine({ memory, complete, config: config.agent?.proactive || {} });
        const result = await engine.scan();
        writeFeatureAudit('proactive_run', {
          trigger: 'api',
          produced: Array.isArray(result?.produced) ? result.produced.length : 0,
          skipped: Array.isArray(result?.skipped) ? result.skipped.length : 0,
        });
        return sendJson(res, 200, { ok: true, ...result });
      } finally {
        proactiveInFlight = false;
      }
    }
    const proactiveDecision = /^\/api\/proactive\/suggestions\/([^/]+)\/(confirm|reject)$/.exec(pathname);
    if (proactiveDecision && method === 'POST') {
      const id = decodeParam(proactiveDecision[1]);
      const action = proactiveDecision[2];
      const body = await readJsonBody(req);
      const suggestion = memory.getMemory(id);
      if (!suggestion || suggestion.source !== 'proactive') throw new HttpError(404, '主动建议不存在');
      if (suggestion.status !== 'pending') throw new HttpError(400, '建议不是待确认状态');
      if (action === 'confirm') {
        const updated = memory.approveMemory(id, { reviewedBy: 'user' });
        if (!updated) throw new HttpError(404, '主动建议不存在');
        return sendJson(res, 200, { ok: true, memory: typeof updated === 'object' && updated.id ? updated : (memory.getMemory(id) || updated) });
      }
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : '';
      const updated = memory.rejectMemory(id, { reason });
      if (!updated) throw new HttpError(404, '主动建议不存在');
      return sendJson(res, 200, { ok: true, memory: typeof updated === 'object' && updated.id ? updated : (memory.getMemory(id) || updated) });
    }

    // --- S2 threads / subscriptions / triggers -----------------------------------
    if (pathname === '/api/threads' && method === 'GET') {
      return runEngineRoute(() => sendJson(res, 200, { threads: getTriggerEngine().listThreads() }));
    }
    if (pathname === '/api/threads' && method === 'POST') {
      return runEngineRoute(async () => {
        const body = await readJsonBody(req);
        const thread = getTriggerEngine().createThread({ name: body.name, description: body.description });
        return sendJson(res, 200, { ok: true, thread });
      });
    }
    const threadEventsMatch = /^\/api\/threads\/([^/]+)\/events$/.exec(pathname);
    if (threadEventsMatch) {
      const id = decodeParam(threadEventsMatch[1]);
      if (method === 'GET') {
        return runEngineRoute(() => {
          const engine = getTriggerEngine();
          if (!engine.getThread(id)) throw new HttpError(404, '线程不存在');
          const limit = parseLimit(url.searchParams.get('limit'), 50, 200);
          return sendJson(res, 200, { events: engine.listEvents(id, { limit }) });
        });
      }
      if (method === 'POST') {
        return runEngineRoute(async () => {
          const body = await readJsonBody(req);
          const result = await getTriggerEngine().ingest(id, { type: body.type, payload: body.payload, source: body.source });
          return sendJson(res, 200, result);
        });
      }
      throw new HttpError(405, 'Method not allowed');
    }
    const threadMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
    if (threadMatch) {
      const id = decodeParam(threadMatch[1]);
      if (method === 'GET') {
        return runEngineRoute(() => {
          const detail = getTriggerEngine().getThreadDetail(id);
          if (!detail) throw new HttpError(404, '线程不存在');
          return sendJson(res, 200, { thread: detail, ...detail });
        });
      }
      if (method === 'PATCH') {
        return runEngineRoute(async () => {
          const body = await readJsonBody(req);
          const thread = getTriggerEngine().updateThread(id, body);
          if (!thread) throw new HttpError(404, '线程不存在');
          return sendJson(res, 200, { ok: true, thread });
        });
      }
      if (method === 'DELETE') {
        return runEngineRoute(() => {
          const ok = getTriggerEngine().deleteThread(id);
          if (!ok) throw new HttpError(404, '线程不存在');
          return sendJson(res, 200, { ok: true });
        });
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (pathname === '/api/subscriptions' && method === 'GET') {
      return runEngineRoute(() => {
        const threadId = (url.searchParams.get('threadId') || '').trim() || null;
        return sendJson(res, 200, { subscriptions: getTriggerEngine().listSubscriptions({ threadId }) });
      });
    }
    if (pathname === '/api/subscriptions' && method === 'POST') {
      return runEngineRoute(async () => {
        const body = await readJsonBody(req);
        const subscription = getTriggerEngine().createSubscription({
          threadId: body.threadId,
          sessionId: body.sessionId,
          mode: body.mode,
          filter: body.filter,
          enabled: body.enabled,
        });
        return sendJson(res, 200, { ok: true, subscription });
      });
    }
    const subscriptionMatch = /^\/api\/subscriptions\/([^/]+)$/.exec(pathname);
    if (subscriptionMatch) {
      const id = decodeParam(subscriptionMatch[1]);
      if (method === 'GET') {
        return runEngineRoute(() => {
          const subscription = getTriggerEngine().getSubscription(id);
          if (!subscription) throw new HttpError(404, '订阅不存在');
          return sendJson(res, 200, { subscription });
        });
      }
      if (method === 'PATCH') {
        return runEngineRoute(async () => {
          const body = await readJsonBody(req);
          const subscription = getTriggerEngine().updateSubscription(id, body);
          if (!subscription) throw new HttpError(404, '订阅不存在');
          return sendJson(res, 200, { ok: true, subscription });
        });
      }
      if (method === 'DELETE') {
        return runEngineRoute(() => {
          const ok = getTriggerEngine().deleteSubscription(id);
          if (!ok) throw new HttpError(404, '订阅不存在');
          return sendJson(res, 200, { ok: true });
        });
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (pathname === '/api/triggers' && method === 'GET') {
      return runEngineRoute(() => {
        const engine = getTriggerEngine();
        const threadId = (url.searchParams.get('threadId') || '').trim() || null;
        if (threadId) return sendJson(res, 200, { triggers: engine.listTriggers({ threadId }) });
        return sendJson(res, 200, {
          threads: engine.listThreads(),
          subscriptions: engine.listSubscriptions({}),
          triggers: engine.listTriggers({}),
        });
      });
    }
    if (pathname === '/api/triggers' && method === 'POST') {
      return runEngineRoute(async () => {
        const body = await readJsonBody(req);
        const trigger = getTriggerEngine().createTrigger({
          threadId: body.threadId,
          name: body.name,
          eventType: body.eventType,
          pattern: body.pattern,
          action: body.action,
          prompt: body.prompt,
          enabled: body.enabled,
        });
        return sendJson(res, 200, { ok: true, trigger });
      });
    }
    if (pathname === '/api/triggers/dispatches' && method === 'GET') {
      return runEngineRoute(() => {
        const triggerId = (url.searchParams.get('triggerId') || '').trim() || null;
        const threadId = (url.searchParams.get('threadId') || '').trim() || null;
        const limit = parseLimit(url.searchParams.get('limit'), 50, 200);
        const dispatches = getTriggerEngine().listDispatches({ triggerId, threadId, limit });
        return sendJson(res, 200, { dispatches });
      });
    }
    const triggerMatch = /^\/api\/triggers\/([^/]+)$/.exec(pathname);
    if (triggerMatch) {
      const id = decodeParam(triggerMatch[1]);
      if (id === 'dispatches') throw new HttpError(405, 'Method not allowed');
      if (method === 'GET') {
        return runEngineRoute(() => {
          const trigger = getTriggerEngine().getTrigger(id);
          if (!trigger) throw new HttpError(404, '触发器不存在');
          return sendJson(res, 200, { trigger });
        });
      }
      if (method === 'PATCH') {
        return runEngineRoute(async () => {
          const body = await readJsonBody(req);
          const trigger = getTriggerEngine().updateTrigger(id, body);
          if (!trigger) throw new HttpError(404, '触发器不存在');
          return sendJson(res, 200, { ok: true, trigger });
        });
      }
      if (method === 'DELETE') {
        return runEngineRoute(() => {
          const ok = getTriggerEngine().deleteTrigger(id);
          if (!ok) throw new HttpError(404, '触发器不存在');
          return sendJson(res, 200, { ok: true });
        });
      }
      throw new HttpError(405, 'Method not allowed');
    }


    if (pathname === '/api/jobs' && method === 'GET') {
      return sendJson(res, 200, { jobs: jobList() });
    }

    if (pathname === '/api/skills' && method === 'GET') {
      let list = [];
      try {
        if (skills && typeof skills.list === 'function') list = skills.list() || [];
      } catch { list = []; }
      return sendJson(res, 200, { skills: list });
    }

    if (pathname === '/api/agents' && method === 'GET') {
      const agents = await listAgents({ config, env: process.env, registry: agentRegistry });
      return sendJson(res, 200, { agents });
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
      const access = parseAccessField(body);
      const session = memory.createSession({ title, model, ...(access !== undefined ? { access } : {}) });
      writeAudit(memory, {
        type: 'session_created',
        sessionId: session.id,
        data: {
          sessionId: session.id,
          title: session.title ?? title,
          model: session.model ?? model ?? null,
          access: session.access,
          source: 'api',
        },
      });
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
        const patch = {};
        if (body.title !== undefined) {
          if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'title 不能为空');
          patch.title = body.title.trim().slice(0, 120);
        }
        const access = parseAccessField(body);
        if (access !== undefined) patch.access = access;
        if (patch.title === undefined && patch.access === undefined) {
          throw new HttpError(400, 'title 或 access 不能为空');
        }
        const before = memory.getSession(id);
        if (!before) throw new HttpError(404, '会话不存在');
        const session = memory.updateSession(id, patch);
        if (!session) throw new HttpError(404, '会话不存在');
        if (access !== undefined && access !== before.access) {
          writeAudit(memory, {
            type: 'session_access_changed',
            sessionId: id,
            data: { sessionId: id, from: before.access, to: session.access, source: 'api' },
          });
        }
        return sendJson(res, 200, { session });
      }
      if (method === 'DELETE') {
        for (const run of activeRuns.values()) {
          if (run.sessionId === id) abortRun(run);
        }
        const deleted = memory.deleteSession(id);
        if (!deleted) throw new HttpError(404, '会话不存在');
        writeAudit(memory, {
          type: 'session_deleted',
          sessionId: id,
          data: { sessionId: id },
        });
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
      const requestedAccess = parseAccessField(body);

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
      let accessChanged = false;
      if (body.sessionId) {
        session = memory.getSession(String(body.sessionId));
        if (!session) throw new HttpError(404, '会话不存在');
        if (requestedAccess !== undefined && requestedAccess !== session.access) {
          const previousAccess = session.access;
          session = memory.updateSession(session.id, { access: requestedAccess }) || session;
          accessChanged = true;
          writeAudit(memory, {
            type: 'session_access_changed',
            sessionId: session.id,
            data: { sessionId: session.id, from: previousAccess, to: session.access, source: 'chat' },
          });
        }
      } else {
        session = memory.createSession({
          title: deriveTitle(message),
          model: provider.model || '',
          ...(requestedAccess !== undefined ? { access: requestedAccess } : {}),
        });
        created = true;
      }

      const run = createRun({
        sessionId: session.id,
        providerName,
        kind: 'chat',
        inputChars: message.length,
      });
      const runId = run.runId;
      const controller = run.controller;

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      res.flushHeaders?.();

      let closed = false;
      const emitRaw = (event) => {
        if (closed || res.writableEnded || res.destroyed) return;
        try {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        } catch {
          /* client went away */
        }
      };
      run.emit = (event) => {
        captureRunEvent(run, event);
        emitRaw(event);
      };
      const emit = (event) => run.emit(event);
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
      if (created) {
        writeAudit(memory, {
          type: 'session_created',
          sessionId: session.id,
          data: {
            sessionId: session.id,
            title: session.title ?? '',
            model: session.model ?? provider.model ?? null,
            access: session.access,
            source: 'chat',
          },
        });
        emit({ type: 'session', session });
      } else if (accessChanged) {
        emit({ type: 'session', session });
      }

      const requestApproval = makeApprovalRequester(run);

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
        completeRun(run, 'completed', { result });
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
          completeRun(run, 'cancelled');
          emit({ type: 'cancelled', runId });
        } else {
          try {
            memory.audit({ sessionId: session.id, type: 'run_error', data: { runId, message: redactSecrets(String(err?.message || err).slice(0, 500)) } });
          } catch { /* ignore */ }
          completeRun(run, 'failed', { error: err });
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

    // --- Tasks (background runs) ---
    if (pathname === '/api/tasks' && method === 'POST') {
      const body = await readJsonBody(req);
      const rawInput = typeof body.input === 'string'
        ? body.input
        : (typeof body.message === 'string' ? body.message : '');
      const input = rawInput.trim();
      if (!input) throw new HttpError(400, 'input 不能为空');
      if (input.length > 100000) throw new HttpError(400, '输入过长');
      if (closing) throw new HttpError(503, '服务正在关闭');
      const requestedAccess = parseAccessField(body);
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
      if (body.sessionId) {
        session = memory.getSession(String(body.sessionId));
        if (!session) throw new HttpError(404, '会话不存在');
        if (requestedAccess !== undefined && requestedAccess !== session.access) {
          const previousAccess = session.access;
          session = memory.updateSession(session.id, { access: requestedAccess }) || session;
          writeAudit(memory, {
            type: 'session_access_changed',
            sessionId: session.id,
            data: { sessionId: session.id, from: previousAccess, to: session.access, source: 'task' },
          });
        }
      } else {
        session = memory.createSession({
          title: deriveTitle(input),
          model: provider.model || '',
          ...(requestedAccess !== undefined ? { access: requestedAccess } : {}),
        });
        writeAudit(memory, {
          type: 'session_created',
          sessionId: session.id,
          data: {
            sessionId: session.id,
            title: session.title ?? '',
            model: session.model ?? provider.model ?? null,
            access: session.access,
            source: 'task',
          },
        });
      }
      const { run } = startBackgroundRun({ input, sessionId: session.id, providerName, provider });
      const taskId = await waitForTaskId(run, 2000);
      return sendJson(res, 202, {
        taskId: taskId ?? run.taskId ?? null,
        sessionId: session.id,
        runId: run.runId,
        status: 'running',
      });
    }
    if (pathname === '/api/tasks' && method === 'GET') {
      const limit = parseLimit(url.searchParams.get('limit'), 50, 200);
      const sessionId = url.searchParams.get('sessionId') || null;
      const status = url.searchParams.get('status') || null;
      let tasks = [];
      if (typeof memory.listTasks === 'function') {
        tasks = memory.listTasks({
          limit,
          ...(sessionId ? { sessionId } : {}),
          ...(status ? { status } : {}),
        }) || [];
      }
      return sendJson(res, 200, { tasks: Array.isArray(tasks) ? tasks : [] });
    }
    const taskResumeMatch = /^\/api\/tasks\/([^/]+)\/resume$/.exec(pathname);
    if (taskResumeMatch && method === 'POST') {
      const originalId = decodeParam(taskResumeMatch[1]);
      const task = typeof memory.getTask === 'function' ? memory.getTask(originalId) : null;
      if (!task) throw new HttpError(404, '任务不存在');
      if (!task.sessionId || !memory.getSession(task.sessionId)) {
        throw new HttpError(409, '任务所属会话已不存在，无法恢复');
      }
      if (closing) throw new HttpError(503, '服务正在关闭');
      const body = await readJsonBody(req);
      let providerName = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : config.provider;
      let provider;
      try {
        provider = resolveProvider(providerName);
      } catch (err) {
        if (err instanceof ConfigError) throw new HttpError(400, err.message);
        throw err;
      }
      providerName = provider.name || providerName;
      const { run } = startBackgroundRun({
        input: typeof task.goal === 'string' && task.goal ? task.goal : originalId,
        sessionId: task.sessionId,
        providerName,
        provider,
        resumedFrom: originalId,
      });
      const newTaskId = await waitForTaskId(run, 2000);
      return sendJson(res, 202, {
        taskId: newTaskId ?? run.taskId ?? originalId,
        resumedFrom: originalId,
        sessionId: task.sessionId,
        runId: run.runId,
        status: 'running',
      });
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (taskMatch && method === 'GET') {
      const id = decodeParam(taskMatch[1]);
      const task = typeof memory.getTask === 'function' ? memory.getTask(id) : null;
      if (!task) throw new HttpError(404, '任务不存在');
      const runs = [];
      for (const run of activeRuns.values()) {
        if ((run.taskId === id || run.resumedFrom === id) && !runs.some((r) => r.runId === run.runId)) {
          runs.push({
            runId: run.runId,
            taskId: run.taskId ?? null,
            sessionId: run.sessionId ?? null,
            kind: run.kind || 'task',
            status: run.status,
            provider: run.provider ?? null,
            startedAt: run.startedAt,
            endedAt: run.endedAt ?? null,
            steps: run.steps ?? null,
            usage: run.usage ?? run.lastUsage ?? null,
            answer: run.answer ?? null,
            error: run.error ?? null,
            resumedFrom: run.resumedFrom ?? null,
            events: run.captureEvents && Array.isArray(run.events) ? run.events.slice() : [],
          });
        }
      }
      for (const summary of runSummaries.values()) {
        if ((summary.taskId === id || summary.resumedFrom === id) && !runs.some((r) => r.runId === summary.runId)) {
          runs.push(summary);
        }
      }
      runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      return sendJson(res, 200, { task, runs, run: runs[0] || null });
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
      const asOf = url.searchParams.get('asOf') || null;
      const cursor = url.searchParams.get('cursor') || null;
      if (q) {
        if (typeof memory.searchMemoriesPage === 'function') {
          const page = await memory.searchMemoriesPage(q, {
            k: limit,
            ...(kind ? { kind } : {}),
            ...(status ? { status } : {}),
            ...(asOf ? { asOf } : {}),
            ...(cursor ? { cursor } : {}),
          });
          const items = Array.isArray(page) ? page : (Array.isArray(page?.items) ? page.items : []);
          return sendJson(res, 200, {
            memories: items,
            nextCursor: (!Array.isArray(page) && page?.nextCursor) ? page.nextCursor : null,
            linkedIds: (!Array.isArray(page) && Array.isArray(page?.linkedIds)) ? page.linkedIds : [],
          });
        }
        const memories = await memory.searchMemories(q, {
          k: limit,
          ...(kind ? { kind } : {}),
          ...(status ? { status } : {}),
          ...(asOf ? { asOf } : {}),
        });
        return sendJson(res, 200, {
          memories: Array.isArray(memories) ? memories : [],
          nextCursor: null,
          linkedIds: [],
        });
      }
      const offset = cursor ? (parseCursorOffset(cursor) ?? 0) : 0;
      const fetchLimit = Math.min(limit + 1, 201);
      const rows = memory.listMemories({
        limit: fetchLimit,
        ...(kind ? { kind } : {}),
        ...(status ? { status } : {}),
        ...(asOf ? { asOf } : {}),
        ...(offset ? { offset } : {}),
      });
      const list = Array.isArray(rows) ? rows : [];
      const hasMore = list.length > limit;
      const memories = hasMore ? list.slice(0, limit) : list;
      const nextCursor = hasMore
        ? encodeOffsetCursor({ offset: offset + limit, query: null, kind, asOf })
        : null;
      return sendJson(res, 200, { memories, nextCursor, linkedIds: [] });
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

    // --- S13 memory relations (links / evolve) -----------------------------------
    const memLinksMatch = /^\/api\/memories\/([^/]+)\/links$/.exec(pathname);
    if (memLinksMatch) {
      const id = decodeParam(memLinksMatch[1]);
      if (!memory.getMemory(id)) throw new HttpError(404, '记忆不存在');
      if (method === 'GET') {
        return sendJson(res, 200, { links: memory.listMemoryLinks(id) });
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const toId = typeof body.toId === 'string' ? body.toId.trim() : '';
        if (!toId) throw new HttpError(400, 'toId 不能为空');
        if (toId === id) throw new HttpError(400, '不能给记忆链接它自己');
        if (!memory.getMemory(toId)) throw new HttpError(404, '目标记忆不存在');
        const relation = typeof body.relation === 'string' && body.relation.trim() ? body.relation.trim() : 'similar';
        if (!VALID_RELATIONS.includes(relation)) throw new HttpError(400, `不支持的关系类型：${relation}`);
        const weight = body.weight === undefined || body.weight === null
          ? 1
          : featureNumber(body.weight, 'weight', { min: 0, max: 1 });
        const ok = memory.linkMemories(id, toId, relation, weight);
        if (!ok) throw new HttpError(400, '创建链接失败');
        return sendJson(res, 200, { ok: true, link: { fromId: id, toId, relation, weight } });
      }
      throw new HttpError(405, 'Method not allowed');
    }
    const memEvolveMatch = /^\/api\/memories\/([^/]+)\/evolve$/.exec(pathname);
    if (memEvolveMatch && method === 'POST') {
      const id = decodeParam(memEvolveMatch[1]);
      if (!memory.getMemory(id)) throw new HttpError(404, '记忆不存在');
      const body = await readJsonBody(req);
      if (body.content !== undefined && typeof body.content !== 'string') throw new HttpError(400, 'content 必须是字符串');
      if (body.kind !== undefined && typeof body.kind !== 'string') throw new HttpError(400, 'kind 必须是字符串');
      let importance;
      if (body.importance !== undefined && body.importance !== null) {
        importance = featureNumber(body.importance, 'importance', { min: 0, max: 1 });
      }
      if (body.relation !== undefined && (typeof body.relation !== 'string' || !VALID_RELATIONS.includes(body.relation.trim()))) {
        throw new HttpError(400, 'relation 不是支持的关系类型');
      }
      const result = await memory.evolveMemory(id, {
        ...(body.content !== undefined ? { content: body.content } : {}),
        ...(body.kind !== undefined ? { kind: body.kind.trim() } : {}),
        ...(importance !== undefined ? { importance } : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags } : {}),
        ...(body.relation !== undefined ? { relation: body.relation.trim() } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
      });
      if (!result) throw new HttpError(400, '演化失败：内容为空或记忆不存在');
      return sendJson(res, 200, { ok: true, ...result });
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

    // --- System prompt (delimited) ---
    if (pathname === '/api/system-prompt' && method === 'GET') {
      const custom = config.agent?.systemPrompt || '';
      return sendJson(res, 200, {
        custom,
        basePreview: buildSystemPrompt({ customSystemPrompt: '' }),
        effective: buildSystemPrompt({ customSystemPrompt: custom }),
      });
    }
    if (pathname === '/api/system-prompt' && method === 'PUT') {
      const body = await readJsonBody(req);
      if (typeof body.systemPrompt !== 'string') throw new HttpError(400, 'systemPrompt 必须是字符串');
      if (body.systemPrompt.length > MAX_SYSTEM_PROMPT_CHARS) {
        throw new HttpError(400, `systemPrompt 不能超过 ${MAX_SYSTEM_PROMPT_CHARS} 字符`);
      }
      const custom = body.systemPrompt;
      writeSystemPromptConfig(config.home, custom);
      config.agent.systemPrompt = custom;
      return sendJson(res, 200, {
        ok: true,
        custom,
        effective: buildSystemPrompt({ customSystemPrompt: custom }),
      });
    }

    // --- Email (delimited) ---
    if (pathname === '/api/email/accounts' && method === 'GET') {
      const accounts = listEmailAccounts(config, process.env);
      return sendJson(res, 200, { accounts, maxMessages: getEmailConfig(config).maxMessages });
    }
    if (pathname === '/api/email/accounts' && method === 'POST') {
      const body = await readJsonBody(req);
      const account = normalizeEmailAccountInput(body);
      const accounts = Array.isArray(config.email?.accounts) ? [...config.email.accounts] : [];
      const idx = accounts.findIndex((a) => a && a.id === account.id);
      if (idx >= 0) accounts[idx] = { ...accounts[idx], ...account };
      else accounts.push(account);
      writeEmailAccountsConfig(config.home, accounts);
      config.email = { ...(config.email || {}), accounts };
      return sendJson(res, 200, { ok: true, accounts: listEmailAccounts(config, process.env) });
    }
    if (pathname.startsWith('/api/email/accounts/') && method === 'DELETE') {
      const id = decodeParam(pathname.slice('/api/email/accounts/'.length));
      const accounts = Array.isArray(config.email?.accounts) ? config.email.accounts.filter((a) => a && a.id !== id) : [];
      if (accounts.length === (config.email?.accounts?.length || 0)) throw new HttpError(404, '邮件账号不存在');
      writeEmailAccountsConfig(config.home, accounts);
      config.email = { ...(config.email || {}), accounts };
      return sendJson(res, 200, { ok: true, accounts: listEmailAccounts(config, process.env) });
    }
    if (pathname === '/api/email/test' && method === 'POST') {
      const body = await readJsonBody(req);
      let account = Array.isArray(config.email?.accounts) ? config.email.accounts.find((a) => a && a.id === body.id) : null;
      if (!account && body.account && typeof body.account === 'object') account = normalizeEmailAccountInput(body.account);
      if (!account) throw new HttpError(404, '邮件账号不存在');
      const result = await testEmailAccount(account, process.env);
      return sendJson(res, 200, result);
    }
    if (pathname === '/api/email/messages' && method === 'GET') {
      const accountId = (url.searchParams.get('account') || '').trim();
      const mailbox = (url.searchParams.get('mailbox') || '').trim() || undefined;
      const limit = parseLimit(url.searchParams.get('limit'), getEmailConfig(config).maxMessages, 200);
      const unseenOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('unseenOnly') || '').toLowerCase());
      const accounts = Array.isArray(config.email?.accounts) ? config.email.accounts : [];
      if (!accounts.length) return sendJson(res, 200, { messages: [], errors: [], accounts: [] });
      if (accountId) {
        const account = accounts.find((a) => a && a.id === accountId);
        if (!account) throw new HttpError(404, '邮件账号不存在');
        try {
          const messages = await listSingleAccountMessages(account, { limit, mailbox, unseenOnly, env: process.env, config });
          return sendJson(res, 200, { messages, errors: [] });
        } catch (err) {
          return sendJson(res, 200, { messages: [], errors: [{ accountId, error: err?.message || String(err) }] });
        }
      }
      const result = await listAllEmailMessages(accounts, { limit, mailbox, unseenOnly, env: process.env, config });
      return sendJson(res, 200, result);
    }
    if (pathname === '/api/email/message' && method === 'GET') {
      const accountId = (url.searchParams.get('account') || '').trim();
      const uid = Number(url.searchParams.get('uid'));
      const mailbox = (url.searchParams.get('mailbox') || '').trim() || undefined;
      if (!accountId) throw new HttpError(400, '缺少 account 参数');
      if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'uid 无效');
      const account = (config.email?.accounts || []).find((a) => a && a.id === accountId);
      if (!account) throw new HttpError(404, '邮件账号不存在');
      const message = await getEmailMessage(account, uid, { mailbox, env: process.env, config });
      return sendJson(res, 200, { message });
    }
    if (pathname === '/api/email/search' && method === 'GET') {
      const query = (url.searchParams.get('q') || '').trim();
      if (!query) throw new HttpError(400, '缺少搜索关键词 q');
      const accountId = (url.searchParams.get('account') || '').trim();
      const limit = parseLimit(url.searchParams.get('limit'), 20, 100);
      const accounts = Array.isArray(config.email?.accounts) ? config.email.accounts : [];
      if (accountId) {
        const account = accounts.find((a) => a && a.id === accountId);
        if (!account) throw new HttpError(404, '邮件账号不存在');
        const messages = await searchSingleAccountMessages(account, { query, limit, env: process.env, config });
        return sendJson(res, 200, { query, messages, errors: [] });
      }
      const result = await searchAllEmailMessages(accounts, { query, limit, env: process.env, config });
      return sendJson(res, 200, { query, ...result });
    }

    // --- Profile ---
    if (pathname === '/api/profile' && method === 'GET') {
      const blockRaw = url.searchParams.get('block');
      const block = typeof blockRaw === 'string' && blockRaw.trim() ? blockRaw.trim() : null;
      if (block && !PROFILE_BLOCKS.has(block)) throw new HttpError(400, 'block 无效');
      let profile;
      if (typeof memory.listProfile !== 'function') {
        profile = [];
      } else if (block) {
        try {
          profile = memory.listProfile({ block });
        } catch {
          profile = memory.listProfile();
        }
        if (!Array.isArray(profile)) profile = [];
        const hasBlockField = profile.some((p) => p && typeof p === 'object'
          && Object.prototype.hasOwnProperty.call(p, 'block'));
        if (!hasBlockField) {
          // Legacy store without block support: every entry is treated as 'human'.
          profile = block === 'human' ? profile : [];
        } else {
          profile = profile.filter((p) => (p.block || 'human') === block);
        }
      } else {
        profile = memory.listProfile() || [];
      }
      return sendJson(res, 200, { profile: Array.isArray(profile) ? profile : [] });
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
      let block;
      if (body.block !== undefined && body.block !== null && String(body.block).trim() !== '') {
        block = String(body.block).trim();
        if (!PROFILE_BLOCKS.has(block)) throw new HttpError(400, 'block 无效');
      }
      const setOpts = {};
      if (importance !== undefined) setOpts.importance = importance;
      if (block) setOpts.block = block;
      const entry = memory.setProfile(key, value, Object.keys(setOpts).length ? setOpts : undefined);
      return sendJson(res, 200, { entry: entry ?? null });
    }
    const profMatch = /^\/api\/profile\/([^/]+)$/.exec(pathname);
    if (profMatch && method === 'DELETE') {
      const key = decodeParam(profMatch[1]);
      const ok = memory.deleteProfile(key);
      return sendJson(res, 200, { ok: Boolean(ok) });
    }

    // --- Tools / audit ---
    if (pathname === '/api/voice/status' && method === 'GET') {
      const st = voiceService.status();
      const enabled = Boolean(st.enabled);
      const sttAvailable = enabled && Boolean(st.asr?.modelConfigured) && Boolean(st.asr?.binaryAvailable);
      const ttsAvailable = enabled && Boolean(st.tts?.modelConfigured) && Boolean(st.tts?.binaryAvailable);
      return sendJson(res, 200, {
        ...st,
        stt: {
          ...(st.asr || {}),
          available: sttAvailable,
          reason: enabled
            ? (!st.asr?.modelConfigured
              ? '未配置 whisper.cpp 模型（voice.asr.model）'
              : (!st.asr?.binaryAvailable ? `未找到 whisper.cpp 可执行文件（${st.asr?.binary || 'whisper-cli'}）` : ''))
            : '语音功能未启用',
        },
        tts: {
          ...(st.tts || {}),
          available: ttsAvailable,
          reason: enabled
            ? (!st.tts?.modelConfigured
              ? '未配置 Piper 模型（voice.tts.model）'
              : (!st.tts?.binaryAvailable ? `未找到 Piper 可执行文件（${st.tts?.binary || 'piper'}）` : ''))
            : '语音功能未启用',
        },
      });
    }
    if (pathname === '/api/voice/transcribe' && method === 'POST') {
      const body = await readJsonBody(req, 36 * 1024 * 1024);
      const audioB64 = typeof body.audio === 'string' ? body.audio.trim() : '';
      if (!audioB64) throw new HttpError(400, 'audio 不能为空');
      if (audioB64.length > 36 * 1024 * 1024 || !/^[A-Za-z0-9+/=\r\n]+$/.test(audioB64)) {
        throw new HttpError(400, 'audio 必须是有效的 base64 音频');
      }
      const audio = Buffer.from(audioB64, 'base64');
      if (audio.length === 0) throw new HttpError(400, 'audio 不能为空');
      if (audio.length > 25 * 1024 * 1024) throw new HttpError(400, '音频过大（最大 25MB）');
      const mimeType = typeof body.mimeType === 'string' && body.mimeType.trim() ? body.mimeType.trim() : 'audio/webm';
      try {
        const result = await voiceService.transcribe({ audio, mimeType });
        return sendJson(res, 200, { text: String(result?.text ?? '') });
      } catch (err) {
        throw voiceErrorToHttp(err);
      }
    }
    if (pathname === '/api/voice/speak' && method === 'POST') {
      const body = await readJsonBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) throw new HttpError(400, 'text 不能为空');
      if (text.length > 20000) throw new HttpError(400, 'text 过长（最多 20000 字符）');
      try {
        const result = await voiceService.synthesize({ text });
        const audio = Buffer.isBuffer(result?.audio) ? result.audio : Buffer.from(result?.audio || []);
        if (audio.length === 0) throw new HttpError(500, '语音合成返回空音频');
        res.writeHead(200, {
          'content-type': result?.mimeType || 'audio/wav',
          'content-length': audio.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(audio);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw voiceErrorToHttp(err);
      }
      return undefined;
    }
    if (pathname === '/api/tools' && method === 'GET') {
      return sendJson(res, 200, { tools: registry.list() });
    }
    if (pathname === '/api/audit' && method === 'GET') {
      const limit = parseLimit(url.searchParams.get('limit'), 100, 500);
      const offsetRaw = Number(url.searchParams.get('offset'));
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
      const sessionId = url.searchParams.get('sessionId') || null;
      const types = url.searchParams.getAll('type').filter((t) => t && t.trim());
      const since = url.searchParams.get('since') || null;
      const { entries, total } = queryAudit(memory, {
        limit,
        offset,
        sessionId,
        since,
        type: types.length ? types : null,
      });
      return sendJson(res, 200, { entries, total });
    }

    throw new HttpError(404, '接口不存在');
  }

  // --- Audit retention: prune once at startup and hourly (timer unref'd) -----------
  function runAuditPrune() {
    if (!memory || typeof memory.pruneAudit !== 'function') return null;
    try {
      const maxEntries = Number(config.audit?.maxEntries) > 0 ? Math.floor(Number(config.audit.maxEntries)) : 5000;
      const retentionDays = Number(config.audit?.retentionDays) > 0 ? Number(config.audit.retentionDays) : 30;
      const result = memory.pruneAudit({ maxEntries, retentionDays });
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return result;
    } catch {
      return null;
    }
  }
  runAuditPrune();
  const auditPruneTimer = setInterval(runAuditPrune, 60 * 60 * 1000);
  auditPruneTimer.unref?.();
  armFeatureTimers();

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
        if (pathname === '/m' || pathname.startsWith('/m/')) {
          return serveMobile(req, res, pathname, mobileDir);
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
    clearFeatureTimers();
    clearInterval(auditPruneTimer);
    closeJobs();
    try { await closeEmailClients(); } catch { /* ignore */ }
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
      clearFeatureTimers();
      clearInterval(auditPruneTimer);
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
      closeJobs();
      try { await closeEmailClients(); } catch { /* ignore */ }
      try { await browserManager?.close?.(); } catch { /* ignore */ }
      try { await computerDriver?.close?.(); } catch { /* ignore */ }
    try { await mcpManager?.closeAll(); } catch { /* ignore */ }
      try { memory.close(); } catch { /* ignore */ }
    })();
    return closePromise;
  }

  return { url, port: actualPort, host, close, config, memory, registry, server };
}

export default startServer;
