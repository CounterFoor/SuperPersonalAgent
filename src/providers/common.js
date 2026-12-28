// Shared primitives for SPA LLM providers (zero third-party dependencies).

export const DEFAULT_TIMEOUT_MS = 180000;
export const DEFAULT_MAX_RETRIES = 2;
export const MAX_RETRY_AFTER_MS = 5000;
export const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 529]);

export class ProviderError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'ProviderError';
    this.status = options.status;
    this.retryable = Boolean(options.retryable);
    this.provider = options.provider;
    if (options.code) this.code = options.code;
  }
}

export function resolveApiKey(value, env = process.env) {
  if (value == null) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  if (raw.startsWith('env:')) {
    const varName = raw.slice(4).trim();
    if (!varName) return '';
    const found = env?.[varName];
    return found == null ? '' : String(found).trim();
  }
  return raw;
}

/** Strip any occurrence of the API key (and Bearer tokens) from text surfaced in errors. */
export function redactSecrets(text, apiKey = '') {
  let out = String(text ?? '');
  if (apiKey) out = out.split(apiKey).join('[REDACTED]');
  out = out.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]');
  return out.length > 400 ? out.slice(0, 400) + '…' : out;
}

export function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

export function joinUrl(baseUrl, suffix) {
  const base = normalizeBaseUrl(baseUrl);
  const path = suffix.startsWith('/') ? suffix : '/' + suffix;
  return base.endsWith(path) ? base : base + path;
}

export function normalizeArguments(value) {
  if (typeof value === 'string') return value || '{}';
  if (value && typeof value === 'object') return JSON.stringify(value);
  return '{}';
}

export function parseJsonObject(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function createSignalController({ signal, timeoutMs, provider }) {
  const controller = new AbortController();
  let reason = null;
  let timedOut = false;

  const onCallerAbort = () => {
    if (!controller.signal.aborted) {
      reason = signal.reason;
      controller.abort(reason);
    }
  };
  if (signal) {
    if (signal.aborted) onCallerAbort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let timer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      reason = new ProviderError(`Request timed out after ${timeoutMs} ms`, {
        provider,
        retryable: true,
        code: 'TIMEOUT',
      });
      controller.abort(reason);
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    get timedOut() { return timedOut; },
    get reason() { return reason; },
    clear() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    },
  };
}

export function abortError(combined, provider, apiKey = '') {
  if (combined.timedOut) {
    return new ProviderError(redactSecrets(combined.reason?.message || 'Request timed out', apiKey), {
      provider,
      retryable: true,
      code: 'TIMEOUT',
      cause: combined.reason,
    });
  }
  return new ProviderError('Request aborted', {
    provider,
    retryable: false,
    code: 'ABORTED',
    cause: combined.reason,
  });
}

export function toProviderError(err, provider, apiKey = '', status) {
  if (err instanceof ProviderError) return err;
  return new ProviderError(redactSecrets(err?.message || 'Provider request failed', apiKey), {
    provider,
    status,
    retryable: false,
    code: 'REQUEST_FAILED',
    cause: err,
  });
}

function isTransportError(err) {
  if (!err) return false;
  if (err instanceof TypeError) return true;
  const name = err.name || '';
  return name === 'NetworkError' || name === 'TimeoutError' ||
    name === 'ECONNRESET' || name === 'EPIPE' || name === 'ETIMEDOUT';
}

export function parseRetryAfterMs(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Number(s) * 1000));
  }
  const date = Date.parse(s);
  if (!Number.isNaN(date)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - Date.now()));
  }
  return null;
}

export function retryDelayMs(retryAfter, attempt) {
  const fromHeader = parseRetryAfterMs(retryAfter);
  if (fromHeader != null) return fromHeader;
  return Math.min(MAX_RETRY_AFTER_MS, 150 * 2 ** attempt);
}

export async function sleepWithSignal(ms, combined, provider, apiKey = '') {
  const { signal } = combined;
  if (signal.aborted) throw abortError(combined, provider, apiKey);
  if (ms <= 0) return;
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(combined, provider, apiKey));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readBodyExcerpt(response, combined, provider, apiKey) {
  try {
    const text = await response.text();
    return redactSecrets(text.replace(/\s+/g, ' ').trim().slice(0, 300), apiKey);
  } catch (err) {
    if (combined.signal.aborted) throw abortError(combined, provider, apiKey);
    throw toProviderError(err, provider, apiKey, response.status);
  }
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

async function* readResponseChunks(response, signal) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (text) yield text;
    return;
  }
  try {
    while (true) {
      if (signal.aborted) throw new Error('Stream aborted');
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.length) yield value;
    }
  } finally {
    try { await reader.cancel(); } catch { /* reader already closed */ }
    reader.releaseLock();
  }
}

async function* prependFirst(first, iterator) {
  if (!first.done) yield first.value;
  for await (const chunk of iterator) yield chunk;
}

/**
 * Incremental SSE frame parser. Handles arbitrary chunk boundaries (including
 * split UTF-8 sequences and CRLF), CRLF/CR/LF, comments, event/data/id fields,
 * multi-line data, and `data:` with or without a leading space.
 */
export async function* parseSSEFrames(byteChunks) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines = [];
  let eventType = '';

  const dispatch = function* () {
    if (!dataLines.length) {
      eventType = '';
      return null;
    }
    const frame = { event: eventType || null, data: dataLines.join('\n') };
    dataLines = [];
    eventType = '';
    return frame;
  };

  const processLine = function* (line) {
    if (line === '') {
      const frame = yield* dispatch();
      if (frame) yield frame;
      return;
    }
    if (line.startsWith(':')) return; // comment / keepalive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventType = value;
  };

  for await (const chunk of byteChunks) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, '\n');
    const trailingCR = buffer.endsWith('\r');
    if (trailingCR) buffer = buffer.slice(0, -1);
    buffer = buffer.replace(/\r/g, '\n');
    const lines = buffer.split('\n');
    buffer = (lines.pop() ?? '') + (trailingCR ? '\r' : '');
    for (const line of lines) yield* processLine(line);
  }
  buffer += decoder.decode();
  buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (buffer) yield* processLine(buffer);
  const final = yield* dispatch();
  if (final) yield final;
}

async function readEvents(response, signal, provider, apiKey) {
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  const iterator = readResponseChunks(response, signal);
  const first = await iterator.next();
  const chunks = prependFirst(first, iterator);
  let head = '';
  if (!first.done && first.value?.length) {
    head = new TextDecoder().decode(
      typeof first.value === 'string' ? first.value.slice(0, 64) : first.value.subarray(0, 64),
    ).trimStart();
  }
  const looksSse = /^(?::|event:|data:|id:|retry:)/.test(head);
  const looksJson = !looksSse && (
    contentType.includes('application/json') || contentType.includes('+json') ||
    head.startsWith('{') || (first.done && head === '')
  );
  if (looksJson) {
    const parts = [];
    for await (const chunk of chunks) parts.push(chunk);
    const text = parts.map(p => typeof p === 'string' ? p : new TextDecoder().decode(p)).join('');
    if (!text.trim()) return null;
    try {
      return { kind: 'json', value: JSON.parse(text) };
    } catch (err) {
      throw new ProviderError(`Invalid JSON response from "${provider}": ${redactSecrets(text.slice(0, 300), apiKey)}`, {
        provider,
        status: response.status,
        retryable: false,
        code: 'INVALID_JSON',
        cause: err,
      });
    }
  }
  return { kind: 'sse', frames: parseSSEFrames(chunks) };
}

export class BaseProvider {
  #apiKeyConfig;

  constructor(name, cfg = {}, opts = {}) {
    this.name = name || cfg.name || 'provider';
    this.cfg = cfg;
    this.type = cfg.type || 'unknown';
    this.model = cfg.model || '';
    this.baseUrl = normalizeBaseUrl(cfg.baseUrl);
    this.supportsTools = true;
    this.#apiKeyConfig = cfg.apiKey ?? '';
    this.fetchImpl = opts.fetchImpl ?? cfg.fetchImpl ?? fetch;
    this.env = opts.env ?? process.env;
    this.timeoutMs = opts.timeoutMs ?? cfg.timeoutMs ?? cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? cfg.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  /** Always resolve at call time so env changes are observed. */
  getApiKey() {
    return resolveApiKey(this.#apiKeyConfig, this.env);
  }

  /** Shared retry / timeout / response-dispatch generator. */
  async *executeRequest({ url, headers, body }, signal) {
    const apiKey = this.getApiKey();
    const combined = createSignalController({
      signal,
      timeoutMs: this.timeoutMs,
      provider: this.name,
    });
    try {
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        let response;
        try {
          response = await this.fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: combined.signal,
          });
        } catch (err) {
          if (combined.signal.aborted) throw abortError(combined, this.name, apiKey);
          if (attempt < this.maxRetries && isTransportError(err)) {
            await sleepWithSignal(retryDelayMs(null, attempt), combined, this.name, apiKey);
            continue;
          }
          throw new ProviderError(redactSecrets(err?.message || 'Network request failed', apiKey), {
            provider: this.name,
            retryable: false,
            code: 'NETWORK_ERROR',
            cause: err,
          });
        }

        if (!response.ok) {
          const status = response.status;
          const excerpt = await readBodyExcerpt(response, combined, this.name, apiKey);
          const retryable = RETRYABLE_STATUSES.has(status);
          if (retryable && attempt < this.maxRetries) {
            await sleepWithSignal(retryDelayMs(response.headers?.get?.('retry-after'), attempt), combined, this.name, apiKey);
            continue;
          }
          throw new ProviderError(`HTTP ${status} from provider "${this.name}": ${excerpt || 'no response body'}`.trim(), {
            status,
            retryable,
            provider: this.name,
            code: 'HTTP_ERROR',
          });
        }

        let yielded = false;
        try {
          for await (const event of this.parseResponse(response, combined.signal, apiKey)) {
            yielded = true;
            yield event;
          }
          return;
        } catch (err) {
          if (err instanceof ProviderError) throw err;
          if (combined.signal.aborted) throw abortError(combined, this.name, apiKey);
          if (!yielded && attempt < this.maxRetries && isTransportError(err)) {
            await sleepWithSignal(retryDelayMs(null, attempt), combined, this.name, apiKey);
            continue;
          }
          throw toProviderError(err, this.name, apiKey, response.status);
        }
      }
      throw new ProviderError(`Provider "${this.name}" failed after ${this.maxRetries} retries`, {
        provider: this.name,
        retryable: false,
        code: 'RETRIES_EXHAUSTED',
      });
    } finally {
      combined.clear();
    }
  }

  /** Subclasses override to yield normalized events. */
  async *parseResponse() {
    throw new ProviderError('parseResponse not implemented', { provider: this.name });
  }

  /** Convenience helper for subclasses. */
  readEvents(response, signal, apiKey) {
    return readEvents(response, signal, this.name, apiKey);
  }
}

export function extractUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  return { inputTokens, outputTokens };
}
