import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 30000;
const STDERR_TAIL_LIMIT = 4096;
const STDERR_MESSAGE_LIMIT = 1000;
const ERROR_MESSAGE_LIMIT = 2000;
const MAX_STDOUT_BUFFER = 4 * 1024 * 1024;
const MAX_LIST_TOOLS_PAGES = 100;
const CLOSE_GRACE_MS = 700;
const KILL_WAIT_MS = 1500;

const REDACTIONS = [
  { re: /\bsk-[A-Za-z0-9_-]{6,}\b/g, replacement: 'sk-[REDACTED]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: 'Bearer [REDACTED]' },
  {
    re: /\b(api[_-]?key|apikey|token|secret|password|authorization)\s*[:=]\s*["']?[^\s"'&,;)}\]]{4,}/gi,
    replacement: '$1=[REDACTED]',
  },
];

/** Redact token-like patterns from untrusted text. */
function redactSecrets(text) {
  let out = String(text ?? '');
  for (const { re, replacement } of REDACTIONS) out = out.replace(re, replacement);
  return out;
}

/** Bound and sanitize diagnostic text before surfacing it in errors/logs. */
function sanitizeText(text, limit) {
  let out = redactSecrets(String(text ?? '').trim());
  if (out.length > limit) out = out.slice(0, limit - 12) + '…[truncated]';
  return out;
}

export class McpError extends Error {
  constructor(message, { code, data, stderr } = {}) {
    super(sanitizeText(message, ERROR_MESSAGE_LIMIT));
    this.name = 'McpError';
    if (code !== undefined) this.code = code;
    if (data !== undefined) this.data = data;
    if (stderr) this.stderr = sanitizeText(stderr, STDERR_MESSAGE_LIMIT);
  }
}

function buildEnv(overrides = {}) {
  const env = { ...process.env };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined || value === null) continue;
    let str = String(value);
    const ref = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(str);
    if (ref) str = process.env[ref[1]] ?? '';
    env[key] = str;
  }
  return env;
}

function quoteCmd(value) {
  const str = String(value);
  if (/[\s"&|<>^()]/.test(str)) return `"${str.replace(/"/g, '\\"')}"`;
  return str;
}

function findWindowsExecutable(command) {
  const hasSeparator = /[\\/]/.test(command);
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.toLowerCase())
    .filter(Boolean);
  const candidates = hasSeparator ? [path.resolve(command)] : [];
  const dirs = hasSeparator ? [] : (process.env.PATH || '').split(';').filter(Boolean);

  if (hasSeparator) {
    // An explicit path may include the extension already.
    if (fs.existsSync(candidates[0]) && fs.statSync(candidates[0]).isFile()) return candidates[0];
    for (const ext of exts) {
      const candidate = candidates[0] + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  }
  const commandExt = path.extname(command).toLowerCase();
  const searchExts = commandExt && exts.includes(commandExt) ? [''] : exts;
  for (const dir of dirs) {
    for (const ext of searchExts) {
      const candidate = path.join(dir, command + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Ignore inaccessible PATH entries.
      }
    }
  }
  return null;
}

function buildSpawnSpec(command, args, platform = process.platform) {
  if (platform !== 'win32') return { command, args, shell: false, shellSpawn: false };

  const ext = path.extname(command).toLowerCase();
  const hasSeparator = /[\\/]/.test(command);
  // cmd.exe / batch files cannot be spawned directly without a shell; bare
  // extensionless names (e.g. "npx") need PATHEXT resolution on Windows.
  if (ext === '.cmd' || ext === '.bat' || (ext === '' && !hasSeparator)) {
    const resolved = findWindowsExecutable(command);
    const targetExt = resolved ? path.extname(resolved).toLowerCase() : '';
    if (resolved && targetExt !== '.cmd' && targetExt !== '.bat') {
      return { command: resolved, args, shell: false, shellSpawn: false };
    }
    const base = resolved || command;
    const cmdLine = [quoteCmd(base), ...args.map(quoteCmd)].join(' ');
    return { command: cmdLine, args: [], shell: true, shellSpawn: true };
  }
  return { command, args, shell: false, shellSpawn: false };
}

function sanitizeToolName(name) {
  const clean = String(name || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return clean || 'unnamed';
}

function extractText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const parts = [];
  for (const item of content) {
    if (item == null) continue;
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item.type === 'text') {
      parts.push(typeof item.text === 'string' ? item.text : String(item.text ?? ''));
    } else if (item.type === 'image') {
      const mime = item.mimeType || 'unknown';
      const len = String(item.data || '').length;
      parts.push(`[image: ${mime}, ${len} base64 chars]`);
    } else if (item.type === 'resource') {
      parts.push(JSON.stringify(item.resource ?? item));
    } else {
      parts.push(typeof item === 'object' ? JSON.stringify(item) : String(item));
    }
  }
  return parts.join('\n');
}

/** Zero-dependency stdio MCP client (JSON-RPC 2.0, newline-delimited). */
export class McpClient {
  constructor({
    name = 'mcp',
    command,
    args = [],
    env = {},
    cwd = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    logger = null,
  } = {}) {
    if (!command || typeof command !== 'string') {
      throw new TypeError(`McpClient "${name}" requires a command string`);
    }
    this.name = name;
    this.command = command;
    this.args = Array.isArray(args) ? args.map(String) : [];
    this.env = env || {};
    this.cwd = cwd || null;
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.logger = logger;

    this.child = null;
    this.connected = false;
    this.closed = false;
    this.protocolVersion = DEFAULT_PROTOCOL_VERSION;
    this.serverInfo = null;
    this.capabilities = {};
    this.initResult = null;

    this._nextId = 0;
    this._pending = new Map();
    this._stdoutBuffer = '';
    this._stderrTail = '';
    this._shellSpawn = false;
    this._connectPromise = null;
    this._closePromise = null;
    this._protocolError = null;
  }

  get isConnected() {
    return this.connected && !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  _log(level, message) {
    try {
      if (typeof this.logger?.[level] === 'function') this.logger[level](message, { server: this.name });
      else if (typeof this.logger === 'function') this.logger(message, { server: this.name });
    } catch {
      // Logging must never affect protocol handling.
    }
  }

  _stderrSuffix() {
    const tail = sanitizeText(this._stderrTail, STDERR_MESSAGE_LIMIT);
    return tail ? ` (stderr: ${tail})` : '';
  }

  _failPending(reason) {
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer);
      const err = reason instanceof Error ? reason : new McpError(String(reason) + this._stderrSuffix());
      entry.reject(err);
    }
    this._pending.clear();
  }

  _attachChild(child) {
    this._stdoutBuffer = '';
    this._stderrTail = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    child.stdout?.on('data', (chunk) => this._onStdout(chunk));
    child.stdout?.on('end', () => {
      const rest = this._stdoutBuffer.trim();
      this._stdoutBuffer = '';
      if (rest) this._handleLine(rest.replace(/\r$/, ''));
    });
    child.stderr?.on('data', (chunk) => {
      this._stderrTail = (this._stderrTail + String(chunk)).slice(-STDERR_TAIL_LIMIT);
    });
    // EPIPE on stdin is reported via the child's exit/error listeners.
    child.stdin?.on('error', () => {});
    child.on('error', (err) => {
      this.connected = false;
      this._failPending(new McpError(
        `MCP server "${this.name}" process error: ${err.message}${this._stderrSuffix()}`,
        { stderr: this._stderrTail || undefined },
      ));
    });
    child.on('exit', (code, signal) => {
      this.connected = false;
      this._failPending(new McpError(
        `MCP server "${this.name}" exited (code=${code}, signal=${signal})${this._stderrSuffix()}`,
        { stderr: this._stderrTail || undefined },
      ));
    });
  }

  /** A single or aggregated line exceeding the cap is a protocol error. */
  _handleProtocolError(detail) {
    this._stdoutBuffer = '';
    this.connected = false;
    const reason = new McpError(`${detail}${this._stderrSuffix()}`, {
      stderr: this._stderrTail || undefined,
    });
    this._protocolError = reason;
    this._failPending(reason);
    void this.close();
  }

  _onStdout(chunk) {
    const incoming = String(chunk);
    if (this._stdoutBuffer.length + incoming.length > MAX_STDOUT_BUFFER) {
      this._handleProtocolError(
        `MCP server "${this.name}" exceeded ${MAX_STDOUT_BUFFER} char stdout buffer limit (truncated)`,
      );
      return;
    }
    this._stdoutBuffer += incoming;
    let idx;
    while ((idx = this._stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this._stdoutBuffer.slice(0, idx).replace(/\r$/, '');
      this._stdoutBuffer = this._stdoutBuffer.slice(idx + 1);
      if (line.trim()) this._handleLine(line);
    }
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Ignore non-JSON noise on stdout.
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id === undefined || msg.id === null) return; // Notifications have no id.
    if (typeof msg.method === 'string') this._handleServerRequest(msg);
    else this._handleResponse(msg);
  }

  _handleResponse(msg) {
    const entry = this._pending.get(msg.id);
    if (!entry) return;
    this._pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (Object.prototype.hasOwnProperty.call(msg, 'error')) {
      const err = msg.error || {};
      const code = err.code;
      const message = typeof err.message === 'string' ? err.message : 'MCP error';
      entry.reject(new McpError(
        `MCP "${entry.method}" failed (${code}): ${message}${this._stderrSuffix()}`,
        { code, data: err.data, stderr: this._stderrTail || undefined },
      ));
    } else {
      entry.resolve(msg.result);
    }
  }

  _handleServerRequest(msg) {
    const response = { jsonrpc: '2.0', id: msg.id };
    if (msg.method === 'ping') {
      response.result = {};
    } else {
      response.error = { code: -32601, message: `Method not found: ${msg.method}` };
    }
    try {
      this._send(response);
    } catch (err) {
      this._log('warn', `Failed to reply to server request "${msg.method}": ${err.message}`);
    }
  }

  _send(payload) {
    if (!this.child?.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new McpError(`MCP server "${this.name}" is not connected${this._stderrSuffix()}`);
    }
    this.child.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
  }

  _request(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this._protocolError) return Promise.reject(this._protocolError);
    if (this.closed) return Promise.reject(new McpError(`MCP client "${this.name}" is closed`));
    const id = ++this._nextId;
    let entry;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new McpError(
          `MCP request "${method}" timed out after ${timeoutMs}ms${this._stderrSuffix()}`,
          { stderr: this._stderrTail || undefined },
        ));
      }, timeoutMs);
      entry = { resolve, reject, timer, method };
      this._pending.set(id, entry);
    });
    try {
      this._send({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      clearTimeout(entry.timer);
      this._pending.delete(id);
      return Promise.reject(err);
    }
    return promise;
  }

  _notify(method, params = {}) {
    this._send({ jsonrpc: '2.0', method, params });
  }

  async connect() {
    if (this.initResult) return this.initResult;
    if (this.closed) throw new McpError(`MCP client "${this.name}" is closed`);
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = this._doConnect();
    try {
      return await this._connectPromise;
    } finally {
      this._connectPromise = null;
    }
  }

  async _doConnect() {
    const spec = buildSpawnSpec(this.command, this.args, process.platform);
    const child = spawn(spec.command, spec.args, {
      shell: spec.shell,
      windowsHide: true,
      windowsVerbatimArguments: spec.shellSpawn ? true : undefined,
      env: buildEnv(this.env),
      cwd: this.cwd || undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this._shellSpawn = spec.shellSpawn;
    this._attachChild(child);

    try {
      const result = await this._request('initialize', {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'spa', version: '0.1.0' },
      });
      this.initResult = result ?? {};
      // Accept whatever protocol version the server negotiated.
      this.protocolVersion = typeof result?.protocolVersion === 'string' && result.protocolVersion
        ? result.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      this.serverInfo = result?.serverInfo ?? null;
      this.capabilities = result?.capabilities ?? {};
      this._notify('notifications/initialized', {});
      this.connected = true;
      return this.initResult;
    } catch (err) {
      this._failPending(err);
      throw err;
    }
  }

  async listTools() {
    const tools = [];
    const seenCursors = new Set();
    let cursor = null;
    let pages = 0;
    do {
      const params = cursor ? { cursor } : {};
      const res = await this._request('tools/list', params);
      const page = Array.isArray(res?.tools) ? res.tools : [];
      for (const tool of page) {
        if (!tool || typeof tool !== 'object') continue;
        tools.push({
          ...tool,
          name: String(tool.name ?? ''),
          description: typeof tool.description === 'string' ? tool.description : '',
          inputSchema: tool.inputSchema || { type: 'object', properties: {} },
        });
      }
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
      if (seenCursors.has(cursor)) {
        throw new McpError(`MCP server "${this.name}" returned a repeating tools/list cursor`);
      }
      seenCursors.add(cursor);
      pages += 1;
      if (pages >= MAX_LIST_TOOLS_PAGES) {
        throw new McpError(`MCP server "${this.name}" exceeded ${MAX_LIST_TOOLS_PAGES} tools/list pages`);
      }
    } while (cursor);
    return tools;
  }

  async callTool(name, args = {}) {
    const result = await this._request('tools/call', { name, arguments: args ?? {} });
    return {
      content: Array.isArray(result?.content) ? result.content : [],
      isError: Boolean(result?.isError),
      text: extractText(result),
      raw: result ?? {},
    };
  }

  _waitForExit(child, ms) {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      const onExit = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        child.off('exit', onExit);
      };
      child.once('exit', onExit);
    });
  }

  _taskKillTree(pid) {
    if (!pid || process.platform !== 'win32') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, KILL_WAIT_MS);
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.once('error', finish);
        killer.once('close', finish);
      } catch {
        finish();
      }
    });
  }

  _detachChild(child) {
    child.removeAllListeners();
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.removeAllListeners();
      try {
        if (!stream.destroyed) stream.destroy();
      } catch {
        // Ignore stream teardown errors.
      }
    }
  }

  async close() {
    if (this._closePromise) return this._closePromise;
    if (this.closed && !this.child) return;
    this.closed = true;
    this.connected = false;
    this._closePromise = this._doClose();
    return this._closePromise;
  }

  async _doClose() {
    const child = this.child;
    if (!child) return;
    this._failPending(new McpError(`MCP client "${this.name}" closed${this._stderrSuffix()}`));
    const exited = () => child.exitCode !== null || child.signalCode !== null;

    try {
      child.stdin?.end();
    } catch {
      // Child may already be gone.
    }

    // On Windows, shell-spawned .cmd/.bat processes have child grandchildren
    // that must be killed as a tree before the shell pid disappears.
    if (process.platform === 'win32' && this._shellSpawn && child.pid) {
      await this._taskKillTree(child.pid);
      await this._waitForExit(child, 300);
    }

    if (!exited()) {
      try {
        child.kill();
      } catch {
        // Ignore kill errors for already-exited processes.
      }
      await this._waitForExit(child, CLOSE_GRACE_MS);
    }
    if (!exited() && process.platform === 'win32' && child.pid) {
      await this._taskKillTree(child.pid);
      await this._waitForExit(child, KILL_WAIT_MS);
    }
    if (!exited()) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
      await this._waitForExit(child, 300);
      if (process.platform === 'win32' && !exited()) await this._taskKillTree(child.pid);
    }
    this._detachChild(child);
  }
}

/** Manages multiple named MCP servers and exposes their tools to a ToolRegistry. */
export class McpManager {
  constructor({ servers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, logger = null } = {}) {
    this.configs = servers && typeof servers === 'object' ? servers : {};
    this.servers = {}; // name -> connected McpClient
    this.errors = {}; // name -> error message (JSON-serializable)
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.logger = logger;
    this._tools = new Map(); // name -> tool descriptors from listTools
    this._allClients = [];
  }

  _createClient(name, cfg) {
    if (cfg instanceof McpClient || (cfg && typeof cfg.connect === 'function' && typeof cfg.callTool === 'function')) {
      return cfg;
    }
    return new McpClient({
      name,
      command: cfg?.command,
      args: cfg?.args ?? [],
      env: cfg?.env ?? {},
      cwd: cfg?.cwd ?? null,
      timeoutMs: cfg?.timeoutMs ?? this.timeoutMs,
      logger: this.logger,
    });
  }

  async connectAll() {
    const entries = Object.entries(this.configs || {});
    await Promise.all(entries.map(async ([name, cfg]) => {
      let client;
      try {
        client = this._createClient(name, cfg);
        this._allClients.push(client);
        await client.connect();
        const tools = await client.listTools();
        this.servers[name] = client;
        this._tools.set(name, tools);
        delete this.errors[name];
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const safe = sanitizeText(message, STDERR_MESSAGE_LIMIT);
        this.errors[name] = safe;
        this._tools.delete(name);
        delete this.servers[name];
        try {
          if (client) await client.close();
        } catch {
          // Ignore cleanup errors on failed connections.
        }
        this._log('warn', `MCP server "${name}" failed to connect: ${safe}`);
      }
    }));
    return this.servers;
  }

  _log(level, message) {
    try {
      if (typeof this.logger?.[level] === 'function') this.logger[level](message, { server: 'mcp' });
      else if (typeof this.logger === 'function') this.logger(message, { server: 'mcp' });
    } catch {
      // Ignore logging failures.
    }
  }

  getToolDefs() {
    const defs = [];
    const seen = new Set();
    for (const [server, client] of Object.entries(this.servers)) {
      const tools = this._tools.get(server) || [];
      for (const tool of tools) {
        let base = sanitizeToolName(`mcp__${server}__${tool.name}`);
        let name = base;
        let suffix = 2;
        while (seen.has(name)) {
          const tail = `_${suffix++}`;
          name = base.slice(0, 64 - tail.length) + tail;
        }
        seen.add(name);
        defs.push({
          name,
          description: typeof tool.description === 'string' ? tool.description : '',
          parameters: tool.inputSchema || { type: 'object', properties: {} },
          risk: 'network',
          source: 'mcp',
          handler: async (args = {}) => {
            const res = await client.callTool(tool.name, args ?? {});
            if (res.isError) {
              throw new Error(res.text || `MCP tool "${tool.name}" returned an error`);
            }
            return res.text;
          },
        });
      }
    }
    return defs;
  }

  attach(registry, { override = false } = {}) {
    if (!registry || typeof registry.register !== 'function') {
      if (!registry || typeof registry.registerMany !== 'function') {
        throw new TypeError('McpManager.attach requires a registry with register or registerMany');
      }
    }
    const defs = this.getToolDefs();
    const toRegister = [];
    const registered = [];
    const hasTool = (name) => typeof registry.has === 'function'
      ? Boolean(registry.has(name))
      : Boolean(typeof registry.get === 'function' && registry.get(name));
    for (const def of defs) {
      if (!override && hasTool(def.name)) continue;
      if (typeof registry.register === 'function') registry.register(def);
      else toRegister.push(def);
      registered.push(def);
    }
    if (toRegister.length && typeof registry.registerMany === 'function') registry.registerMany(toRegister);
    return registered;
  }

  async closeAll() {
    const clients = [...this._allClients];
    await Promise.all(clients.map(async (client) => {
      try {
        await client.close();
      } catch (err) {
        this._log('warn', `Failed to close MCP client: ${err.message || err}`);
      }
    }));
  }
}
