import { ProviderError, resolveApiKey } from './common.js';
import { OpenAICompatibleProvider } from './openai.js';
import { AnthropicProvider } from './anthropic.js';

export { OpenAICompatibleProvider, AnthropicProvider, ProviderError, resolveApiKey };

const OPENAI_ALIASES = new Set([
  'openai-compatible',
  'openai',
  'ollama',
  'deepseek',
  'openrouter',
  'lmstudio',
]);

export function createProvider(name, cfg = {}, opts = {}) {
  const type = String(cfg?.type || '').trim().toLowerCase();
  if (OPENAI_ALIASES.has(type)) {
    return new OpenAICompatibleProvider(name, cfg, opts);
  }
  if (type === 'anthropic') {
    return new AnthropicProvider(name, cfg, opts);
  }
  throw new ProviderError(`Unknown provider type "${type}" for provider "${name}"`, {
    provider: name,
    retryable: false,
    code: 'UNKNOWN_TYPE',
  });
}
