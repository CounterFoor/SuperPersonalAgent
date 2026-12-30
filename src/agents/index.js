/**
 * Multi-agent adapter registry.
 *
 * Built-in `spa` worker is internal (restricted tools, own session). External
 * CLI agents register an adapter with { id, label, kind, run(), describe() }.
 * Phase 1 ships the DSH (DeepSeek Harness) headless CLI adapter.
 */
import { DshAdapter } from './dsh.js';
import { LocalOpenAIAdapter } from './local.js';

export const AGENT_ID_PATTERN = /^[a-z0-9_-]+$/;

export class AgentAdapterRegistry {
  constructor() {
    this.adapters = new Map();
  }

  register(adapter) {
    if (!adapter || typeof adapter !== 'object') throw new Error('agent 适配器必须是对象');
    const id = typeof adapter.id === 'string' ? adapter.id.trim() : '';
    if (!AGENT_ID_PATTERN.test(id)) {
      throw new Error('agent 适配器 id 非法："' + adapter.id + '"（仅允许小写字母、数字、_ 和 -）');
    }
    if (typeof adapter.run !== 'function') throw new Error('agent 适配器 "' + id + '" 缺少 run() 方法');
    if (this.adapters.has(id)) throw new Error('agent 适配器 "' + id + '" 已注册');
    this.adapters.set(id, adapter);
    return this;
  }

  get(id) {
    const key = typeof id === 'string' ? id.trim().toLowerCase() : '';
    return this.adapters.get(key) || null;
  }

  has(id) {
    return Boolean(this.get(id));
  }

  ids() {
    return [...this.adapters.keys()];
  }

  list() {
    return [...this.adapters.values()];
  }
}

export const BUILTIN_AGENT = Object.freeze({
  id: 'spa',
  label: 'SPA 内置 Worker',
  kind: 'internal',
  description: '受限工具集（默认只读）与独立会话的内置 Worker（默认适配器）。',
});

export function createAgentRegistry({ config = {}, env = process.env } = {}) {
  const registry = new AgentAdapterRegistry();
  const dshConfig = config && config.agents && typeof config.agents.dsh === 'object' && config.agents.dsh
    ? config.agents.dsh
    : {};
  registry.register(new DshAdapter({ config: dshConfig, env }));
  const localConfig = config && config.agents && typeof config.agents.local === 'object' && config.agents.local
    ? config.agents.local
    : {};
  if (localConfig.enabled === true) {
    registry.register(new LocalOpenAIAdapter({ config: localConfig, env }));
  }
  return registry;
}

export async function listAgents({ config = {}, env = process.env, registry = null } = {}) {
  const reg = registry || createAgentRegistry({ config, env });
  const agents = [{ ...BUILTIN_AGENT, enabled: true, available: true }];
  for (const adapter of reg.list()) {
    if (typeof adapter.describe === 'function') {
      try {
        agents.push(await adapter.describe());
        continue;
      } catch (err) {
        agents.push({
          id: adapter.id,
          label: adapter.label || adapter.id,
          kind: adapter.kind || 'external-cli',
          enabled: adapter.enabled !== false,
          available: false,
          reason: err?.message || String(err),
        });
        continue;
      }
    }
    agents.push({
      id: adapter.id,
      label: adapter.label || adapter.id,
      kind: adapter.kind || 'external-cli',
      enabled: adapter.enabled !== false,
      available: true,
    });
  }
  return agents;
}

export { DshAdapter, LocalOpenAIAdapter };
