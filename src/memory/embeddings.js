/**
 * Embedding providers for SPA memory.
 * Zero third-party dependencies; the default 'hashed' provider is fully offline.
 */

const VALID_CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_TOKEN = /[a-z0-9_]+/g;

/** Deterministic 32-bit FNV-1a hash. */
function fnv1a(str, seed = 0x811c9dc5) {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Split text into lowercase ASCII words and CJK unigrams/bigrams. */
function tokenize(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = [];

  for (const match of lower.matchAll(ASCII_TOKEN)) {
    tokens.push({ text: match[0], weight: 1 });
  }

  let run = '';
  const flushRun = () => {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      tokens.push({ text: chars[i], weight: 1 });
      if (i + 1 < chars.length) {
        tokens.push({ text: chars[i] + chars[i + 1], weight: 1.5 });
      }
    }
    run = '';
  };

  for (const ch of lower) {
    if (VALID_CJK.test(ch)) {
      run += ch;
    } else if (run) {
      flushRun();
    }
  }
  if (run) flushRun();

  return tokens;
}

/** Feature hashing into a fixed number of dimensions, signed and L2-normalized. */
function hashedVector(text, dims) {
  const vector = new Array(dims).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) return vector;

  for (const token of tokens) {
    for (let k = 0; k < 2; k++) {
      const h = fnv1a(token.text + '\u0000' + k, 0x811c9dc5 ^ (k * 0x9e3779b9));
      const index = h % dims;
      const sign = (fnv1a('s' + token.text + '\u0000' + k) & 1) === 0 ? 1 : -1;
      vector[index] += sign * token.weight * 0.5;
    }
  }

  let normSq = 0;
  for (let i = 0; i < dims; i++) normSq += vector[i] * vector[i];
  if (normSq > 0) {
    const norm = Math.sqrt(normSq);
    for (let i = 0; i < dims; i++) vector[i] /= norm;
  }
  return vector;
}

/** Cosine similarity between two numeric vectors; 0 when undefined. */
export function cosine(a, b) {
  if (!a || !b) return 0;
  const len = Math.min(a.length, b.length);
  if (len === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, sim));
}

function resolveSecret(value, env) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  const envMatch = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(raw);
  if (envMatch) return String(env?.[envMatch[1]] ?? '');
  const tplMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw);
  if (tplMatch) return String(env?.[tplMatch[1]] ?? '');
  return raw;
}

/** Remove known secrets and common token-like patterns from error text. */
function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[REDACTED]');
  }
  return out
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, 'sk-[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(api[_-]?key|apikey|token|secret|authorization)\s*[:=]\s*["']?[^\s"'&,;)}\]]{4,}/gi, '$1=[REDACTED]');
}

function toTextArray(texts) {
  const list = Array.isArray(texts) ? texts : [texts];
  return list.map((item) => (typeof item === 'string' ? item : item == null ? '' : String(item)));
}

/** Positive integer dims with sane bounds. */
function normalizeDims(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 384;
  return Math.max(1, Math.min(8192, Math.floor(n)));
}

/**
 * Create an embedder from embedding config.
 * @param {{provider?: string, dims?: number, baseUrl?: string, model?: string, apiKey?: string, timeoutMs?: number}} config
 * @param {{fetchImpl?: typeof fetch, env?: NodeJS.ProcessEnv}} options
 */
export function createEmbedder(config = {}, { fetchImpl = fetch, env = process.env } = {}) {
  const opts = config && typeof config === 'object' && !config.provider && config.embedding
    ? config.embedding
    : (config ?? {});
  const provider = String(opts.provider || 'hashed').trim().toLowerCase();

  if (provider === 'hashed') {
    const dims = normalizeDims(opts.dims);
    return {
      id: 'hashed',
      dims,
      embed: async (texts) => toTextArray(texts).map((text) => hashedVector(text, dims)),
    };
  }

  if (provider === 'openai-compatible') {
    const baseUrl = String(opts.baseUrl || '').trim().replace(/\/+$/, '');
    const model = String(opts.model || '').trim();
    if (!baseUrl) throw new Error('createEmbedder: openai-compatible requires config.baseUrl');
    if (!model) throw new Error('createEmbedder: openai-compatible requires config.model');
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : 30000;
    const dims = Number.isInteger(opts.dims) && Number(opts.dims) > 0 ? Number(opts.dims) : 0;

    return {
      id: `openai-compatible:${model}`,
      dims,
      embed: async (texts) => {
        // Resolve at call time so env changes after createEmbedder take effect.
        const apiKey = resolveSecret(opts.apiKey, env);
        const secrets = apiKey ? [apiKey] : [];
        const makeError = (message) => new Error(redactSecrets(message, secrets).slice(0, 1000));
        const input = toTextArray(texts);
        const headers = { 'content-type': 'application/json' };
        if (apiKey) headers.authorization = `Bearer ${apiKey}`;

        let response;
        try {
          response = await fetchImpl(`${baseUrl}/embeddings`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ model, input }),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) {
          throw makeError(`Embedding request failed: ${err?.message || String(err)}`);
        }

        if (!response.ok) {
          let detail = '';
          try {
            // Redact before truncating so a key split by the slice cannot leak.
            detail = redactSecrets((await response.text()).slice(0, 4096), secrets).slice(0, 300).trim();
          } catch { /* ignore body read errors */ }
          throw makeError(`Embedding request failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }

        let payload;
        try {
          payload = await response.json();
        } catch (err) {
          throw makeError(`Invalid embedding response JSON: ${err?.message || String(err)}`);
        }
        const data = payload?.data;
        if (!Array.isArray(data)) {
          throw makeError('Invalid embedding response: missing data array');
        }

        const sorted = data
          .map((entry, position) => ({
            index: Number.isInteger(entry?.index) ? entry.index : position,
            embedding: entry?.embedding,
          }))
          .sort((a, b) => a.index - b.index);

        if (sorted.length !== input.length) {
          throw makeError(`Embedding response count mismatch: expected ${input.length}, got ${sorted.length}`);
        }

        return sorted.map((entry) => {
          if (!Array.isArray(entry.embedding)) {
            throw makeError(`Invalid embedding at index ${entry.index}: missing embedding array`);
          }
          return entry.embedding.map((v) => Number(v) || 0);
        });
      },
    };
  }

  throw new Error(`createEmbedder: unknown embedding provider "${provider}"`);
}
