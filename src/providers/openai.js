import {
  BaseProvider,
  ProviderError,
  extractUsage,
  joinUrl,
  normalizeArguments,
  redactSecrets,
} from './common.js';

const FUNCTION_TOOL_CALL = 'tool_calls';

function mapMessages(messages) {
  const out = [];
  for (const msg of messages || []) {
    const content = typeof msg.content === 'string' ? msg.content : (msg.content == null ? '' : String(msg.content));
    if (msg.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId ?? '',
        content,
        ...(msg.name ? { name: msg.name } : {}),
      });
      continue;
    }
    if (msg.role === 'assistant') {
      const entry = { role: 'assistant', content };
      if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
        entry.tool_calls = msg.toolCalls.map((tc, i) => ({
          id: tc.id || `call_${i}`,
          type: 'function',
          function: {
            name: tc.name || '',
            arguments: normalizeArguments(tc.arguments),
          },
        }));
      }
      out.push(entry);
      continue;
    }
    out.push({ role: msg.role === 'system' ? 'system' : 'user', content });
  }
  return out;
}

function mapTools(tools) {
  return (tools || []).map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} },
    },
  }));
}

function accumulateToolCalls(map, deltaToolCalls) {
  for (let i = 0; i < deltaToolCalls.length; i++) {
    const tc = deltaToolCalls[i] || {};
    const index = Number.isInteger(tc.index) ? tc.index : i;
    const acc = map.get(index) || { id: '', name: '', arguments: '' };
    if (tc.id) {
      if (!acc.id) acc.id = tc.id;
      else if (tc.id !== acc.id && !acc.id.startsWith(tc.id)) acc.id += tc.id;
    }
    if (tc.function?.name) acc.name += tc.function.name;
    if (tc.function?.arguments != null) {
      if (typeof tc.function.arguments === 'string') acc.arguments += tc.function.arguments;
      else acc.arguments += JSON.stringify(tc.function.arguments);
    }
    map.set(index, acc);
  }
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text') return part.text || '';
      if (part?.text) return part.text;
      return '';
    }).join('');
  }
  return '';
}

function providerErrorFromBody(obj, provider, apiKey, status) {
  const err = obj?.error;
  if (!err) return null;
  const message = typeof err === 'string' ? err : (err.message || JSON.stringify(err));
  return new ProviderError(`Provider "${provider}" error: ${redactSecrets(message, apiKey)}`, {
    provider,
    status,
    retryable: false,
    code: 'PROVIDER_ERROR',
  });
}

export class OpenAICompatibleProvider extends BaseProvider {
  constructor(name, cfg = {}, opts = {}) {
    super(name, { ...cfg, type: 'openai-compatible' }, opts);
    this.type = 'openai-compatible';
    this.endpoint = joinUrl(this.baseUrl, '/chat/completions');
  }

  async *chatStream(request = {}, { signal } = {}) {
    const body = {
      model: this.model,
      messages: mapMessages(request.messages),
      stream: true,
      max_tokens: request.maxTokens ?? 2048,
      temperature: request.temperature ?? 0.4,
    };
    if (Array.isArray(request.tools) && request.tools.length) {
      body.tools = mapTools(request.tools);
    }
    if (this.cfg.streamUsage !== false) {
      body.stream_options = { include_usage: true };
    }
    const headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
    };
    const apiKey = this.getApiKey();
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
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

    const toolCalls = new Map();
    let usage = null;
    let finishReason = null;

    for await (const frame of payload.frames) {
      if (frame.data.trim() === '[DONE]') break;
      let obj;
      try {
        obj = JSON.parse(frame.data);
      } catch (err) {
        throw new ProviderError(`Invalid SSE JSON from "${this.name}": ${redactSecrets(frame.data.slice(0, 300), apiKey)}`, {
          provider: this.name,
          status: response.status,
          retryable: false,
          code: 'INVALID_SSE',
          cause: err,
        });
      }
      const err = providerErrorFromBody(obj, this.name, apiKey, response.status);
      if (err) throw err;
      if (obj.usage) usage = extractUsage(obj.usage);
      const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
      if (!choice) continue;
      const delta = choice.delta || {};
      const text = contentToText(delta.content);
      if (text) yield { type: 'text-delta', text };
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        yield { type: 'reasoning-delta', text: reasoning };
      }
      if (Array.isArray(delta.tool_calls)) accumulateToolCalls(toolCalls, delta.tool_calls);
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    for (const [index, tc] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
      yield {
        type: 'tool-call',
        id: tc.id || `call_${index}`,
        name: tc.name || '',
        arguments: normalizeArguments(tc.arguments),
      };
    }
    if (usage) yield { type: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
    yield {
      type: 'done',
      finishReason: finishReason || (toolCalls.size ? FUNCTION_TOOL_CALL : 'stop'),
    };
  }

  async *parseNonStream(body, apiKey, status) {
    const err = providerErrorFromBody(body, this.name, apiKey, status);
    if (err) throw err;
    const choice = Array.isArray(body.choices) ? body.choices[0] : null;
    const message = choice?.message || {};
    const reasoning = message.reasoning_content ?? message.reasoning;
    if (typeof reasoning === 'string' && reasoning) {
      yield { type: 'reasoning-delta', text: reasoning };
    }
    const text = contentToText(message.content);
    if (text) yield { type: 'text-delta', text };

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i] || {};
      yield {
        type: 'tool-call',
        id: tc.id || `call_${i}`,
        name: tc.function?.name || tc.name || '',
        arguments: normalizeArguments(tc.function?.arguments ?? tc.arguments),
      };
    }
    if (body.usage) {
      const usage = extractUsage(body.usage);
      if (usage) yield { type: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
    }
    yield {
      type: 'done',
      finishReason: choice?.finish_reason || (toolCalls.length ? FUNCTION_TOOL_CALL : 'stop'),
    };
  }
}
