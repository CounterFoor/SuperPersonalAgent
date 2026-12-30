/**
 * Shared `delegated_run` tool registration for HTTP server and CLI.
 *
 * Tool arguments may pick an adapter id (`spa` default, or an external CLI
 * such as `dsh`) and an external session id to continue. Adapter safety
 * settings (permissionMode / approvalPolicy) are never writable via tool args.
 */
import { Agent } from '../core/agent.js';
import { normalizeBudget, startOfLocalDay, evaluateBudget, computeCostUsd } from '../core/budget.js';

export const DELEGATED_RUN_TOOL = 'delegated_run';

export function registerDelegatedRunTool({
  registry,
  config,
  memory,
  skills = null,
  workspace = null,
  delegateTaskFn,
  agentRegistry = null,
  resolveProvider = null,
  onApproval = null,
  logger = null,
  source = 'server',
} = {}) {
  if (!registry) throw new Error('registerDelegatedRunTool requires registry');
  if (typeof delegateTaskFn !== 'function') throw new Error('registerDelegatedRunTool requires delegateTaskFn');
  const defaultAgent = typeof config?.agents?.default === 'string' && config.agents.default.trim()
    ? config.agents.default.trim().toLowerCase()
    : 'spa';

  registry.register({
    name: DELEGATED_RUN_TOOL,
    description: 'Delegate a self-contained subtask to a worker agent (built-in restricted Worker "spa" by default, an OpenAI-compatible local model "local" when enabled, or an external CLI adapter such as "dsh") and return its summarized result.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Subtask instruction for the worker agent.' },
        allowed_tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional allow-list of tool names for the built-in SPA worker. Ignored by external agents.',
        },
        max_steps: { type: 'integer', description: 'Optional maximum number of steps for the built-in SPA worker. Ignored by external agents.' },
        agent: {
          type: 'string',
          description: 'Agent adapter id: "spa" (default, built-in restricted worker), "local" (local OpenAI-compatible model worker when enabled) or "dsh" (local DSH headless CLI, read-only sandbox).',
        },
        session_id: {
          type: 'string',
          description: 'Optional external-agent session id (from a previous result) to continue that external session.',
        },
      },
      required: ['input'],
    },
    risk: 'exec',
    source,
    async handler(args, ctx = {}) {
      const input = typeof args?.input === 'string' ? args.input.trim() : '';
      if (!input) throw new Error('input 不能为空');
      if (input.length > 100000) throw new Error('input 过长');
      const rawAgent = typeof args?.agent === 'string' && args.agent.trim()
        ? args.agent.trim().toLowerCase()
        : defaultAgent;
      if (rawAgent.length > 40 || !/^[a-z0-9_-]+$/.test(rawAgent)) {
        throw new Error('agent 名称非法（仅允许小写字母、数字、_ 和 -，最多 40 字符）');
      }
      let sessionId = null;
      if (args?.session_id !== undefined && args?.session_id !== null && String(args.session_id).trim() !== '') {
        if (typeof args.session_id !== 'string') throw new Error('session_id 必须是字符串');
        sessionId = args.session_id.trim();
        if (sessionId.length > 200 || /[\x00-\x1f\x7f]/.test(sessionId)) throw new Error('session_id 非法');
      }
      if (sessionId && rawAgent === 'spa') {
        throw new Error('session_id 仅适用于外部 Agent 适配器（如 dsh）；内置 spa worker 每次都会新建独立会话');
      }
      const allowedTools = Array.isArray(args.allowed_tools)
        ? args.allowed_tools.filter((name) => typeof name === 'string' && name.trim())
        : null;
      const maxStepsRaw = Number(args.max_steps);
      const maxSteps = Number.isFinite(maxStepsRaw) && maxStepsRaw > 0 ? Math.round(maxStepsRaw) : null;
      const isInternal = rawAgent === 'spa';
      if (!isInternal && agentRegistry && typeof agentRegistry.has === 'function' && !agentRegistry.has(rawAgent)) {
        const ids = typeof agentRegistry.ids === 'function' ? agentRegistry.ids() : [];
        throw new Error('未知的 agent 适配器 "' + rawAgent + '"（可用：' + ['spa', ...ids].join(', ') + '）');
      }
      // Daily token budget guard shared by every delegated worker.
      if (memory && typeof memory.usageSummary === 'function') {
        const limits = normalizeBudget(config);
        if (limits.maxTotalTokensPerDay > 0) {
          try {
            const today = memory.usageSummary({ since: startOfLocalDay().toISOString() });
            const guard = evaluateBudget({ config, runTokens: 0, dayTokens: Number(today?.totalTokens) || 0 });
            if (guard.exceeded) {
              throw new Error(`Token 预算超限，已拒绝委派：${guard.message}`);
            }
          } catch (err) {
            if (String(err?.message || '').includes('Token 预算超限')) throw err;
          }
        }
      }
      let parentAgent = ctx.parentAgent || null;
      if (!parentAgent) {
        let provider = null;
        if (isInternal) {
          try {
            provider = typeof resolveProvider === 'function' ? resolveProvider(config.provider) : null;
          } catch (err) {
            throw new Error('delegated_run 无法解析模型提供方：' + (err?.message || err));
          }
          if (!provider) throw new Error('delegated_run 无法解析模型提供方');
        } else if (typeof resolveProvider === 'function') {
          try { provider = resolveProvider(config.provider); } catch { provider = null; }
        }
        parentAgent = new Agent({
          memory,
          provider,
          registry,
          skills,
          config,
          workspace: workspace || config?.agent?.workspace,
          onApproval: ctx.onApproval || onApproval || null,
          logger: logger || undefined,
        });
      }
      const agentOptions = {};
      if (sessionId) agentOptions.sessionId = sessionId;
      if (maxSteps) agentOptions.maxSteps = maxSteps;
      const result = await delegateTaskFn({
        parentAgent,
        parentSessionId: ctx.sessionId || null,
        input,
        allowedTools,
        maxSteps,
        agent: rawAgent,
        agentOptions: Object.keys(agentOptions).length ? agentOptions : null,
        adapterRegistry: agentRegistry,
        signal: ctx.signal,
        onEvent: () => {},
      });
      // Built-in spa workers record their own Agent usage; external adapters are recorded here.
      if (!isInternal && result?.usage && memory && typeof memory.recordUsage === 'function') {
        try {
          const usage = result.usage || {};
          const provider = result.provider || rawAgent;
          const model = result.model || null;
          memory.recordUsage({
            sessionId: ctx.sessionId || null,
            runId: null,
            agent: result.adapter || rawAgent,
            provider,
            model,
            inputTokens: usage.inputTokens ?? usage.input ?? 0,
            outputTokens: usage.outputTokens ?? usage.output ?? 0,
            totalTokens: usage.totalTokens ?? 0,
            costUsd: result.costUsd !== undefined && result.costUsd !== null
              ? result.costUsd
              : computeCostUsd({ usage, provider, model, pricing: config?.pricing }),
            source: 'delegated_run',
          });
        } catch {
          /* usage ledger is best-effort */
        }
      }
      return JSON.stringify(result ?? null);
    },
  });
  return registry;
}
