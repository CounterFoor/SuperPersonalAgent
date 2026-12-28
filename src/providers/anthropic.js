import {
  BaseProvider,
  ProviderError,
  normalizeArguments,
  normalizeBaseUrl,
  parseJsonObject,
  redactSecrets,
} from './common.js';

const ANTHROPIC_VERSION = '2023-06-01';

function anthropicEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (base.endsWith('/v1/messages')) return base;
  if (base.endsWith('/v1')) return `${base}/messages`;
  return `${base}/v1/messages`;
}

function toBlocks(content) {
  if (Array.isArray(content)) return [...content];
  if (typeof content === 'string' && content) return [{ type: 'text', text: content }];
  return [];
}

function mergeContent(a, b) {
  const blocks = [...toBlocks(a), ...toBlocks(b)];
  if (blocks.length === 1 && blocks[0].type === 'text') return blocks[0].text;
  return blocks;
}

function mapMessages(messages) {
  const systemParts = [];
  const out = [];

  for (const msg of messages || []) {
    const content = typeof msg.content === 'string' ? msg.content : (msg.content == null ? '' : String(msg.content));
    if (msg.role === 'system') {
      if (content) systemParts.push(content);
      continue;
    }
    if (msg.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? '',
        content,
      };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) &&
          last.content.some(b => b?.type === 'tool_result')) {
        last.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks = [];
      if (content) blocks.push({ type: 'text', text: content });
      for (const tc of msg.toolCalls || []) {
        blocks.push({
          type: 'tool_use',
          id: tc.id || '',
          name: tc.name || '',
          input: parseJsonObject(tc.arguments),
        });
      }
      out.push({
        role: 'assistant',
        content: blocks.length === 1 && blocks[0].type === 'text' ? content : blocks,
      });
      continue;
    }
    out.push({ role: 'user', content });
  }

  // Anthropic requires alternating roles; merge adjacent same-role messages.
  const merged = [];
  for (const msg of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = mergeContent(prev.content, msg.content);
    } else {
      merged.push({ role: msg.role, content: Array.isArray(msg.content) ? [...msg.content] : msg.content });
    }
  }
  return { system: systemParts.join('\n\n'), messages: merged };
}

function mapTools(tools) {
  return (tools || []).map(t => ({
    name: t.name,
    description: t.description || '',
    input_schema: t.parameters || { type: 'object', properties: {} },
  }));
}

export function mapStopReason(stopReason, toolCount = 0) {
  switch (stopReason) {
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
      return 'stop';
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case null:
    case undefined:
    case '':
      return toolCount ? 'tool_calls' : 'stop';
    default:
      return stopReason;
  }
}

function eventError(data, provider, apiKey, status) {
  const detail = data?.error || data;
  const message = typeof detail === 'string' ? detail : (detail?.message || JSON.stringify(detail));
  const type = detail?.type || '';
  const inferredStatus = Number.isInteger(detail?.status) ? detail.status : (type.includes('overloaded') ? 529 : status);
  return new ProviderError(`Provider "${provider}" error: ${redactSecrets(message, apiKey)}`, {
    provider,
    status: inferredStatus,
    retryable: inferredStatus === 529 || inferredStatus === 429 || inferredStatus === 500,
    code: 'PROVIDER_ERROR',
  });
}

export class AnthropicProvider extends BaseProvider {
  constructor(name, cfg = {}, opts = {}) {
    super(name, { ...cfg, type: 'anthropic' }, opts);
    this.type = 'anthropic';
    this.endpoint = anthropicEndpoint(this.baseUrl);
  }

  async *chatStream(request = {}, { signal } = {}) {
    const { system, messages } = mapMessages(request.messages);
    const body = {
      model: this.model,
      max_tokens: request.maxTokens ?? 2048,
      temperature: request.temperature ?? 0.4,
      stream: true,
      messages,
    };
    if (system) body.system = system;
    if (Array.isArray(request.tools) && request.tools.length) {
      body.tools = mapTools(request.tools);
    }
    const apiKey = this.getApiKey();
    const headers = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      accept: 'application/json, text/event-stream',
    };
    yield* this.executeRequest({ url: this.endpoint, headers, body }, signal);
  }

  async *parseResponse(response, signal, apiKey) {
    const payload = await this.readEvents(response, signal, apiKey);
    if (!payload) {
      yield { type: 'done', finishReason: 'stop' };
      return;
    }
    if (payload.kind === 'json') {
      yield* this.parseNonStream(payload.value, apiKey, response.status);
      return;
    }

    const tools = new Map();
    let usage = { inputTokens: 0, outputTokens: 0 };
    let sawUsage = false;
    let stopReason = null;

    for await (const frame of payload.frames) {
      if (frame.data.trim() === '[DONE]') break;
      let data;
      try {
        data = JSON.parse(frame.data);
      } catch (err) {
        throw new ProviderError(`Invalid SSE JSON from "${this.name}": ${redactSecrets(frame.data.slice(0, 300), apiKey)}`, {
          provider: this.name,
          status: response.status,
          retryable: false,
          code: 'INVALID_SSE',
          cause: err,
        });
      }
      const eventType = frame.event || data?.type;
      if (eventType === 'error' || data?.type === 'error') {
        throw eventError(data, this.name, apiKey, response.status);
      }
      switch (eventType) {
        case 'message_start': {
          const u = data.message?.usage;
          if (u) {
            usage = {
              inputTokens: Number(u.input_tokens ?? usage.inputTokens) || 0,
              outputTokens: Number(u.output_tokens ?? usage.outputTokens) || 0,
            };
            sawUsage = true;
          }
          break;
        }
        case 'content_block_start': {
          const block = data.content_block;
          if (block?.type === 'tool_use') {
            // Anthropic sends `input: {}` at block start; leave it empty so
            // subsequent input_json_delta fragments form the complete JSON.
            const initialInput = block.input && typeof block.input === 'object' &&
              Object.keys(block.input).length > 0 ? JSON.stringify(block.input) : '';
            tools.set(data.index ?? tools.size, {
              id: block.id || '',
              name: block.name || '',
              input: initialInput,
            });
          }
          break;
        }
        case 'content_block_delta': {
          const delta = data.delta || {};
          if (delta.type === 'text_delta' && delta.text) {
            yield { type: 'text-delta', text: delta.text };
          } else if (delta.type === 'thinking_delta' && delta.thinking) {
            yield { type: 'reasoning-delta', text: delta.thinking };
          } else if (delta.type === 'input_json_delta') {
            const acc = tools.get(data.index);
            if (acc) acc.input += delta.partial_json || '';
          }
          break;
        }
        case 'message_delta': {
          if (data.delta?.stop_reason) stopReason = data.delta.stop_reason;
          if (data.usage) {
            if (data.usage.input_tokens != null) usage.inputTokens = Number(data.usage.input_tokens) || 0;
            if (data.usage.output_tokens != null) usage.outputTokens = Number(data.usage.output_tokens) || 0;
            sawUsage = true;
          }
          break;
        }
        case 'message_stop':
        default:
          break;
      }
    }

    for (const [index, tool] of [...tools.entries()].sort((a, b) => a[0] - b[0])) {
      yield {
        type: 'tool-call',
        id: tool.id || `toolu_${index}`,
        name: tool.name || '',
        arguments: normalizeArguments(tool.input),
      };
    }
    if (sawUsage) yield { type: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
    yield { type: 'done', finishReason: mapStopReason(stopReason, tools.size) };
  }

  async *parseNonStream(body, apiKey, status) {
    if (body?.type === 'error' || body?.error) throw eventError(body, this.name, apiKey, status);
    const content = Array.isArray(body?.content)
      ? body.content
      : (typeof body?.content === 'string' ? [{ type: 'text', text: body.content }] : []);
    let toolCount = 0;
    for (const block of content) {
      if (block?.type === 'text' && block.text) {
        yield { type: 'text-delta', text: block.text };
      } else if (block?.type === 'thinking' && block.thinking) {
        yield { type: 'reasoning-delta', text: block.thinking };
      } else if (block?.type === 'tool_use') {
        toolCount++;
        yield {
          type: 'tool-call',
          id: block.id || '',
          name: block.name || '',
          arguments: normalizeArguments(block.input),
        };
      }
    }
    if (body?.usage) {
      yield {
        type: 'usage',
        inputTokens: Number(body.usage.input_tokens ?? 0) || 0,
        outputTokens: Number(body.usage.output_tokens ?? 0) || 0,
      };
    }
    yield { type: 'done', finishReason: mapStopReason(body?.stop_reason, toolCount) };
  }
}
