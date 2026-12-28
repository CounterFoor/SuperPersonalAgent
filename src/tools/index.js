import { createBuiltinTools } from './builtin.js';

/** Supported tool risk levels (lowest to highest). */
export const RISK_LEVELS = Object.freeze(
  Object.assign(['read', 'write', 'exec', 'privacy', 'network'], {
    READ: 'read',
    WRITE: 'write',
    EXEC: 'exec',
    PRIVACY: 'privacy',
    NETWORK: 'network',
  })
);

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_OUTPUT_CHARS = 12000;

function normalizeRisk(risk) {
  return RISK_LEVELS.includes(risk) ? risk : 'read';
}

function inList(list, name) {
  return Array.isArray(list) && list.includes(name);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    case 'null': return value === null;
    default: return true; // unknown / composite schema keywords are left to the handler
  }
}

function validateArgs(tool, args) {
  if (!isPlainObject(args)) {
    return `Tool "${tool.name}" arguments must be a plain object`;
  }
  const schema = tool.parameters;
  if (!isPlainObject(schema)) return null;

  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) {
        return `Tool "${tool.name}" is missing required argument "${key}"`;
      }
    }
  }
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  for (const [key, prop] of Object.entries(properties)) {
    if (!isPlainObject(prop) || args[key] === undefined) continue;
    const types = Array.isArray(prop.type) ? prop.type : (prop.type ? [prop.type] : []);
    if (types.length && !types.some((t) => matchesType(args[key], t))) {
      return `Tool "${tool.name}" argument "${key}" must be of type ${types.join(' | ')}`;
    }
    if (Array.isArray(prop.enum) && !prop.enum.includes(args[key])) {
      return `Tool "${tool.name}" argument "${key}" must be one of: ${prop.enum.join(', ')}`;
    }
  }
  return null;
}

function normalizeOutput(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/**
 * Registry for built-in and MCP tools with approval policy, schema validation,
 * timeout/signal composition and normalized results.
 */
export class ToolRegistry {
  constructor({ config = {}, workspace = '', memory = null, onApproval = null, fetchImpl = fetch } = {}) {
    this.config = config || {};
    this.workspace = workspace || this.config?.agent?.workspace || this.config?.tools?.workspace || process.cwd();
    this.memory = memory;
    this.onApproval = onApproval;
    this.fetchImpl = fetchImpl || fetch;
    this.tools = new Map();
  }

  /** Register one tool. Returns false when a name collision is left untouched. */
  register(tool, { override = false } = {}) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || !tool.name.trim()) {
      throw new Error('Invalid tool: "name" must be a non-empty string');
    }
    if (typeof tool.handler !== 'function') {
      throw new Error(`Invalid tool "${tool.name}": "handler" must be a function`);
    }
    if (this.tools.has(tool.name) && !override) return false;

    this.tools.set(tool.name, {
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: isPlainObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} },
      risk: normalizeRisk(tool.risk),
      handler: tool.handler,
      source: typeof tool.source === 'string' && tool.source ? tool.source : 'builtin',
    });
    return true;
  }

  registerMany(list, options = {}) {
    if (!Array.isArray(list)) return 0;
    let count = 0;
    for (const tool of list) {
      if (this.register(tool, options)) count++;
    }
    return count;
  }

  get(name) {
    return this.tools.get(name);
  }

  has(name) {
    return this.tools.has(name);
  }

  names() {
    return [...this.tools.keys()];
  }

  list() {
    return [...this.tools.values()].map(({ name, description, parameters, risk, source }) => ({
      name, description, parameters, risk, source,
    }));
  }

  schemas() {
    return [...this.tools.values()].map(({ name, description, parameters }) => ({
      name, description, parameters,
    }));
  }

  /** Async approval decision. Returns null when allowed, or a denial reason string. */
  async _checkApproval(name, args, risk, ctx) {
    const toolConfig = isPlainObject(this.config?.tools) ? this.config.tools : {};
    const denyList = toolConfig.deny || [];
    const allowList = toolConfig.allow || [];
    const mode = ['allow', 'deny', 'ask'].includes(toolConfig.approval) ? toolConfig.approval : 'ask';

    if (inList(denyList, name)) {
      return `Tool "${name}" was denied by policy (deny list)`;
    }
    // 'read' tools are auto-allowed unless explicitly denied above.
    if (risk === 'read') return null;
    // Explicit allow list overrides ask / deny modes for non-read tools.
    if (inList(allowList, name)) return null;
    if (mode === 'allow') return null;
    if (mode === 'deny') {
      return `Tool "${name}" was denied by policy (approval mode: deny)`;
    }

    const approver = typeof ctx.onApproval === 'function' ? ctx.onApproval
      : (typeof this.onApproval === 'function' ? this.onApproval : null);
    if (!approver) {
      return `Tool "${name}" was denied: no approval handler configured`;
    }

    let decision;
    try {
      decision = await approver({ tool: name, args, risk });
    } catch (err) {
      return `Tool "${name}" was denied: approval handler error: ${err?.message || String(err)}`;
    }
    if (decision === false || decision === null || decision === undefined) {
      return `Tool "${name}" was denied by user`;
    }
    if (isPlainObject(decision)) {
      const verdict = decision.decision ?? decision.allow ?? decision.approved;
      if (verdict === false || verdict === 'deny' || verdict === 'denied' || verdict === 'reject') {
        return `Tool "${name}" was denied by user`;
      }
    }
    return null;
  }

  async execute(name, args = {}, ctx = {}) {
    const startedAt = Date.now();
    const tool = this.tools.get(name);
    const risk = tool ? tool.risk : 'read';
    const meta = () => ({ durationMs: Date.now() - startedAt, risk });

    const fail = (message) => ({
      ok: false,
      error: typeof message === 'string' ? message : String(message),
      meta: meta(),
    });

    if (!tool) return fail(`Unknown tool: "${name}"`);

    const validationError = validateArgs(tool, args);
    if (validationError) return fail(validationError);

    const denial = await this._checkApproval(name, args, risk, ctx || {});
    if (denial) return fail(denial);

    const toolConfig = isPlainObject(this.config?.tools) ? this.config.tools : {};
    const timeoutMsRaw = Number(toolConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : DEFAULT_TIMEOUT_MS;
    const maxOutputCharsRaw = Number(toolConfig.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS);
    const maxOutputChars = Number.isFinite(maxOutputCharsRaw) && maxOutputCharsRaw > 0
      ? Math.floor(maxOutputCharsRaw) : DEFAULT_MAX_OUTPUT_CHARS;

    const execCtx = {
      workspace: this.workspace,
      sessionId: undefined,
      memory: this.memory,
      config: this.config,
      fetchImpl: this.fetchImpl,
      signal: undefined,
      ...ctx,
    };

    const callerSignal = execCtx.signal;
    const controller = new AbortController();
    let timer = null;
    let timedOut = false;
    let callerAborted = false;

    const onCallerAbort = () => {
      callerAborted = true;
      controller.abort(callerSignal?.reason ?? new Error(`Tool "${name}" was aborted`));
    };
    if (callerSignal?.aborted) {
      onCallerAbort();
    } else if (callerSignal && typeof callerSignal.addEventListener === 'function') {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (!controller.signal.aborted) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Tool "${name}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    execCtx.signal = controller.signal;

    const abortPromise = new Promise((_, reject) => {
      if (controller.signal.aborted) {
        reject(controller.signal.reason || new Error(`Tool "${name}" was aborted`));
      } else {
        controller.signal.addEventListener('abort', () => {
          reject(controller.signal.reason || new Error(`Tool "${name}" was aborted`));
        }, { once: true });
      }
    });

    try {
      const result = await Promise.race([
        Promise.resolve().then(() => tool.handler(args, execCtx)),
        abortPromise,
      ]);
      let output = normalizeOutput(result);
      const resultMeta = meta();
      if (output.length > maxOutputChars) {
        const dropped = output.length - maxOutputChars;
        output = output.slice(0, maxOutputChars) + `\n…[truncated ${dropped} chars]`;
        resultMeta.truncated = true;
      }
      return { ok: true, output, meta: resultMeta };
    } catch (err) {
      const reason = controller.signal.aborted
        ? (err?.message || (timedOut
          ? `Tool "${name}" timed out after ${timeoutMs}ms`
          : (callerAborted ? `Tool "${name}" was aborted` : err?.message || String(err))))
        : (err?.message || String(err));
      const message = String(reason);
      return fail(message.length > maxOutputChars ? message.slice(0, maxOutputChars) : message);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (callerSignal && typeof callerSignal.removeEventListener === 'function') {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  }
}

export { createBuiltinTools };
