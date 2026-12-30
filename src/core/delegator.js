/**
 * S1 task delegation (Router -> Worker).
 *
 * A delegated worker runs in its own session, with a restricted tool registry
 * built from the parent registry. By default only read-only tools are exposed;
 * callers may pass an explicit `allowedTools` list, but `delegated_run` is never
 * exposed so workers cannot recurse.
 */
import { Agent } from './agent.js';
import { createAgentRegistry } from '../agents/index.js';

/** Names of tools a delegated worker may call. */
export function selectAllowedTools(registry, allowedTools = null) {
  if (!registry || typeof registry.get !== 'function') return [];
  let candidates = [];
  if (Array.isArray(allowedTools)) {
    candidates = allowedTools;
  } else {
    const names = typeof registry.names === 'function'
      ? registry.names()
      : (typeof registry.list === 'function' ? registry.list().map((t) => t && t.name) : []);
    candidates = names.filter((name) => {
      const tool = registry.get(name);
      return Boolean(tool && tool.risk === 'read');
    });
  }
  const out = [];
  const seen = new Set();
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name || name === 'delegated_run' || seen.has(name)) continue;
    if (!registry.get(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * Read restricted view over a parent ToolRegistry.
 * Only `get/has/names/list/schemas/execute` are exposed, and all of them are
 * limited to the allowed set. Execution is always delegated to the original
 * registry so approval, hooks and workspace boundaries stay in force.
 */
export class RestrictedToolRegistry {
  constructor({ registry, allowedNames = [] } = {}) {
    this.registry = registry;
    this.config = registry?.config;
    this.workspace = registry?.workspace;
    this.memory = registry?.memory;
    this.onApproval = registry?.onApproval;
    this.tools = new Map();
    for (const name of allowedNames) {
      const tool = registry && typeof registry.get === 'function' ? registry.get(name) : null;
      if (tool && name !== 'delegated_run') this.tools.set(name, tool);
    }
  }

  allowedNames() {
    return [...this.tools.keys()];
  }

  get(name) {
    return this.tools.has(name) ? this.tools.get(name) : null;
  }

  has(name) {
    return this.tools.has(name);
  }

  names() {
    return [...this.tools.keys()];
  }

  list() {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      risk: t.risk,
      source: t.source,
      ...(t.parallelSafe !== undefined ? { parallelSafe: t.parallelSafe } : {}),
    }));
  }

  schemas() {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  async execute(name, args = {}, ctx = {}) {
    if (!this.tools.has(name)) {
      return {
        ok: false,
        output: '',
        error: `Tool "${name}" is not allowed for a delegated worker`,
        meta: { durationMs: 0, risk: 'unknown' },
      };
    }
    if (!this.registry || typeof this.registry.execute !== 'function') {
      return {
        ok: false,
        output: '',
        error: 'Parent tool registry is unavailable',
        meta: { durationMs: 0, risk: 'unknown' },
      };
    }
    return this.registry.execute(name, args, ctx);
  }

  async runStopHooks(text) {
    if (this.registry && typeof this.registry.runStopHooks === 'function') {
      return this.registry.runStopHooks(text);
    }
    return { blocked: false, reasons: [] };
  }
}

/**
 * Delegate a sub-task to a worker agent with an independent session.
 *
 * @param {object} opts
 * @param {Agent} opts.parentAgent
 * @param {string} [opts.parentSessionId]
 * @param {string} opts.input
 * @param {string[]|null} [opts.allowedTools]
 * @param {number|null} [opts.maxSteps]
 * @param {string} [opts.agent] Adapter id: 'spa' (default, built-in worker) or an external adapter such as 'dsh'.
 * @param {{ sessionId?: string|null, cwd?: string }|null} [opts.agentOptions] External-agent options.
 * @param {import('../agents/index.js').AgentAdapterRegistry|null} [opts.adapterRegistry]
 * @param {AbortSignal} [opts.signal]
 * @param {(event: object) => void} [opts.onEvent]
 */
export async function delegateTask({
  parentAgent,
  parentSessionId = null,
  input,
  allowedTools = null,
  maxSteps = null,
  agent = 'spa',
  agentOptions = null,
  adapterRegistry = null,
  signal,
  onEvent = () => {},
} = {}) {
  if (!parentAgent) throw new Error('delegateTask requires parentAgent');
  const agentId = typeof agent === 'string' && agent.trim() ? agent.trim().toLowerCase() : 'spa';
  const text = typeof input === 'string' ? input : String(input ?? '');
  if (!text.trim()) throw new Error('delegateTask requires non-empty input');
  const safeOnEvent = (event) => {
    try {
      onEvent(event);
    } catch {
      /* a faulty listener must never break the worker */
    }
  };
  // --- External CLI agents (e.g. dsh): no SPA session or tool registry needed -----
  if (agentId !== 'spa') {
    const registry = adapterRegistry || createAgentRegistry({ config: parentAgent.config || {}, env: process.env });
    const adapter = registry.get(agentId);
    if (!adapter) {
      const available = ['spa', ...registry.ids()].join(', ');
      throw new Error(`未知的 agent 适配器 "${agentId}"（可用：${available}）`);
    }
    const cwd = (agentOptions && typeof agentOptions.cwd === 'string' && agentOptions.cwd)
      || parentAgent.workspace
      || undefined;
    const sessionId = agentOptions && typeof agentOptions.sessionId === 'string' && agentOptions.sessionId
      ? agentOptions.sessionId
      : null;
    const run = await adapter.run({
      input: text,
      cwd,
      sessionId,
      signal,
      onEvent: safeOnEvent,
      maxSteps: Number.isFinite(Number(agentOptions?.maxSteps)) ? Number(agentOptions.maxSteps) : undefined,
    });
    return {
      adapter: agentId,
      workerSessionId: null,
      workerTaskId: null,
      summary: typeof run?.summary === 'string' ? run.summary : '',
      truncated: run?.truncated === true,
      sessionId: run?.sessionId ?? null,
      steps: Number.isFinite(run?.steps) ? run.steps : 0,
      usage: run?.usage && typeof run.usage === 'object'
        ? run.usage
        : { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      verified: false,
      status: run?.status === 'completed' ? 'completed' : 'failed',
      ...(run?.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      ...(run?.reason ? { reason: run.reason } : {}),
      ...(run?.error ? { error: run.error } : {}),
      ...(run?.provider ? { provider: run.provider } : {}),
      ...(run?.model ? { model: run.model } : {}),
      ...(run?.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
    };
  }
  const memory = parentAgent.memory;
  if (!memory || typeof memory.createSession !== 'function') {
    throw new Error('delegateTask requires parentAgent.memory');
  }
  // Delegated workers inherit the parent conversation's permission mode so a
  // Full Access conversation does not fall back to per-tool approvals.
  let parentAccess = 'default';
  if (parentSessionId && typeof memory.getSession === 'function') {
    const parentSession = memory.getSession(parentSessionId);
    if (parentSession?.access === 'full') parentAccess = 'full';
  }
  const workerSession = memory.createSession({ title: 'Worker: ' + text.slice(0, 60), access: parentAccess });
  const workerSessionId = workerSession.id;

  const registry = parentAgent.registry;
  const allowed = selectAllowedTools(registry, allowedTools);
  const restrictedRegistry = new RestrictedToolRegistry({ registry, allowedNames: allowed });

  const baseConfig = parentAgent.config || {};
  const workerConfig = {
    ...baseConfig,
    context: { ...(baseConfig.context || {}) },
  };
  if (maxSteps !== null && maxSteps !== undefined) {
    const n = Number(maxSteps);
    if (Number.isFinite(n) && n > 0) workerConfig.context.maxSteps = Math.max(1, Math.floor(n));
  }

  const worker = new Agent({
    memory,
    provider: parentAgent.provider,
    registry: restrictedRegistry,
    config: workerConfig,
    workspace: parentAgent.workspace,
    agentName: parentAgent.agentName ? `${parentAgent.agentName} Worker` : 'SPA Worker',
    onApproval: parentAgent.onApproval ?? null,
    logger: parentAgent.logger,
    skills: parentAgent.skills ?? null,
  });

  const result = await worker.run({
    sessionId: workerSessionId,
    input: text,
    signal,
    onEvent: safeOnEvent,
    noExtract: true,
    noCompact: false,
  });

  const answer = typeof result?.answer === 'string' ? result.answer : '';
  return {
    adapter: 'spa',
    workerSessionId,
    workerTaskId: result?.taskId ?? null,
    summary: answer.slice(0, 4000),
    steps: result?.steps ?? 0,
    usage: result?.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    verified: result?.verification?.verified === true,
    status: 'completed',
  };
}

export default delegateTask;
