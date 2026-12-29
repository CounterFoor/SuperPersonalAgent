/**
 * Layered core-memory helpers (S9). Pure functions, zero dependencies.
 */

export const PROFILE_BLOCKS = ['human', 'persona', 'active_task', 'general'];

export const DEFAULT_BLOCK_LIMITS = {
  human: 1200,
  persona: 1200,
  active_task: 800,
  general: 800,
};

/** Unknown block names normalize to 'human' (API handlers validate separately). */
export function normalizeBlock(block) {
  return typeof block === 'string' && PROFILE_BLOCKS.includes(block) ? block : 'human';
}

export function isValidBlock(block) {
  return typeof block === 'string' && PROFILE_BLOCKS.includes(block);
}

/**
 * Resolve the layered-memory configuration from the passed config object.
 * Layers activate only when `config.memory.layers` is present (the shipped default config
 * has it). Legacy callers that pass no config keep flat `key: value` profile rendering so
 * the pre-S9 profile text contract stays intact.
 */
export function resolveLayersConfig(config = {}) {
  const mc = config && typeof config === 'object' ? config.memory : null;
  const layers = mc && typeof mc === 'object' ? mc.layers : null;
  const explicit = Boolean(layers && typeof layers === 'object');
  const enabled = explicit && layers.enabled !== false;
  const configuredBlocks = explicit && layers.blocks && typeof layers.blocks === 'object' ? layers.blocks : {};
  const blocks = {};
  for (const name of PROFILE_BLOCKS) {
    const configured = Number(configuredBlocks[name]);
    blocks[name] = Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : DEFAULT_BLOCK_LIMITS[name];
  }
  return { explicit, enabled, blocks };
}
