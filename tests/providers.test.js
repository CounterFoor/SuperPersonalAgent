import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createProvider,
  OpenAICompatibleProvider,
  AnthropicProvider,
  ProviderError,
  resolveApiKey,
} from '../src/providers/index.js';
import { parseSSEFrames } from '../src/providers/common.js';

async function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* non-JSON body */ }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body, requests.length);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

async function collect(gen) {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

function sse(obj, { event = null, crlf = false, space = true } = {}) {
  const nl = crlf ? '\r\n' : '\n';
  const lines = [];
  if (event) lines.push(`event:${space ? ' ' : ''}${event}`);
  lines.push(`data:${space ? ' ' : ''}${JSON.stringify(obj)}`);
  return lines.join(nl) + nl + nl;
}

/** Write in tiny byte slices to split UTF-8 characters, CRLF, and JSON tokens. */
function sendChunked(res, text, chunkSize = 7) {
  const bytes = Buffer.from(text, 'utf8');
  for (let i = 0; i < bytes.length; i += chunkSize) {
    res.write(bytes.subarray(i, i + chunkSize));
  }
  res.end();
}

function makeProvider(server, type = 'openai-compatible', extra = {}) {
  return createProvider('test', {
    type,
    baseUrl: server.baseUrl,
    model: type === 'anthropic' ? 'claude-test' : 'gpt-test',
    apiKey: 'env:SPA_TEST_KEY',
    ...extra,
  }, { env: { SPA_TEST_KEY: 'sk-secret-12345' } });
}

test('resolveApiKey handles env:, plain strings and missing values', () => {
  const env = { MY_KEY: '  abc  ' };
  assert.equal(resolveApiKey('env:MY_KEY', env), 'abc');
  assert.equal(resolveApiKey('env:MISSING', env), '');
  assert.equal(resolveApiKey('plain-key', env), 'plain-key');
  assert.equal(resolveApiKey('', env), '');
  assert.equal(resolveApiKey(null, env), '');
  assert.equal(resolveApiKey('env:MY_KEY', { MY_KEY: 'changed' }), 'changed');
});

test('createProvider dispatches types and aliases, rejects unknown types', () => {
  const aliases = ['openai-compatible', 'openai', 'ollama', 'deepseek', 'openrouter', 'lmstudio'];
  for (const type of aliases) {
    const p = createProvider('p', { type, baseUrl: 'http://127.0.0.1:1/v1/', model: 'm' });
    assert.ok(p instanceof OpenAICompatibleProvider);
    assert.equal(p.type, 'openai-compatible');
    assert.equal(p.baseUrl, 'http://127.0.0.1:1/v1');
    assert.equal(p.endpoint, 'http://127.0.0.1:1/v1/chat/completions');
    assert.equal(p.supportsTools, true);
  }
  const a = createProvider('a', { type: 'anthropic', baseUrl: 'https://api.anthropic.com/' });
  assert.ok(a instanceof AnthropicProvider);
  assert.equal(a.endpoint, 'https://api.anthropic.com/v1/messages');
  assert.throws(() => createProvider('x', { type: 'bogus' }), err =>
    err instanceof ProviderError && err.code === 'UNKNOWN_TYPE');
});

test('OpenAI SSE text stream: arbitrary chunks, comments, CRLF, [DONE], usage', async t => {
  const stream =
    ': keepalive\r\n' +
    sse({ choices: [{ delta: { content: '你好' } }] }, { crlf: true, space: false }) +
    sse({ choices: [{ delta: { content: ', world' } }] }, { crlf: true }) +
    sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
    sse({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } }) +
    'data: [DONE]\n\n';
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    sendChunked(res, stream, 5);
  });
  t.after(() => server.close());

  const provider = makeProvider(server, 'openai-compatible');
  const events = await collect(provider.chatStream({
    messages: [
      { role: 'system', content: 'be helpful' },
      { role: 'user', content: 'hi' },
    ],
    tools: [{ name: 'now', description: 'time', parameters: { type: 'object', properties: {} } }],
    maxTokens: 123,
    temperature: 0.2,
  }));

  assert.deepEqual(events, [
    { type: 'text-delta', text: '你好' },
    { type: 'text-delta', text: ', world' },
    { type: 'usage', inputTokens: 11, outputTokens: 7 },
    { type: 'done', finishReason: 'stop' },
  ]);
  assert.equal(server.requests.length, 1);
  const req = server.requests[0];
  assert.equal(req.url, '/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-secret-12345');
  assert.equal(req.body.stream, true);
  assert.equal(req.body.max_tokens, 123);
  assert.equal(req.body.temperature, 0.2);
  assert.deepEqual(req.body.stream_options, { include_usage: true });
  assert.deepEqual(req.body.tools, [{
    type: 'function',
    function: { name: 'now', description: 'time', parameters: { type: 'object', properties: {} } },
  }]);
  assert.deepEqual(req.body.messages, [
    { role: 'system', content: 'be helpful' },
    { role: 'user', content: 'hi' },
  ]);
});

test('OpenAI reasoning_content and reasoning deltas, streamUsage:false', async t => {
  const stream =
    sse({ choices: [{ delta: { reasoning_content: 'think ' } }] }) +
    sse({ choices: [{ delta: { reasoning: 'hard' } }] }) +
    sse({ choices: [{ delta: { content: 'done' } }] }) +
    'data: [DONE]\n\n';
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sendChunked(res, stream, 11);
  });
  t.after(() => server.close());

  const provider = makeProvider(server, 'openai-compatible', { streamUsage: false });
  const events = await collect(provider.chatStream({ messages: [{ role: 'user', content: 'q' }] }));
  assert.deepEqual(events, [
    { type: 'reasoning-delta', text: 'think ' },
    { type: 'reasoning-delta', text: 'hard' },
    { type: 'text-delta', text: 'done' },
    { type: 'done', finishReason: 'stop' },
  ]);
  assert.equal(server.requests[0].body.stream_options, undefined);
});

test('OpenAI tool call fragments across chunks and multiple parallel tool calls', async t => {
  const stream =
    sse({ choices: [{ delta: { content: 'calling tools' } }] }) +
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_', function: { name: 'get_', arguments: '{"city":' } }] } }] }) +
    sse({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_2', function: { name: 'time', arguments: '{}' } }] } }] }) +
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: '1', function: { name: 'weather', arguments: '"Bei' } }] } }] }) +
    sse({ choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '' } }] } }] }) +
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'jing"}' } }] } }] }) +
    sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
    sse({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 9 } }) +
    'data: [DONE]\n\n';
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sendChunked(res, stream, 3);
  });
  t.after(() => server.close());

  const provider = makeProvider(server);
  const events = await collect(provider.chatStream({ messages: [{ role: 'user', content: 'weather?' }] }));
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'calling tools' },
    { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"Beijing"}' },
    { type: 'tool-call', id: 'call_2', name: 'time', arguments: '{}' },
    { type: 'usage', inputTokens: 20, outputTokens: 9 },
    { type: 'done', finishReason: 'tool_calls' },
  ]);
});

test('OpenAI non-stream JSON fallback (content, tool_calls, usage)', async t => {
  const payload = {
    id: 'chatcmpl-1',
    choices: [{
      message: {
        role: 'assistant',
        content: 'using tool',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fs_read', arguments: '{"path":"a.txt"}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 5, completion_tokens: 6 },
  };
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    sendChunked(res, JSON.stringify(payload), 13);
  });
  t.after(() => server.close());

  const provider = makeProvider(server);
  const events = await collect(provider.chatStream({ messages: [{ role: 'user', content: 'read' }] }));
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'using tool' },
    { type: 'tool-call', id: 'c1', name: 'fs_read', arguments: '{"path":"a.txt"}' },
    { type: 'usage', inputTokens: 5, outputTokens: 6 },
    { type: 'done', finishReason: 'tool_calls' },
  ]);
});

test('OpenAI maps assistant toolCalls and tool results on follow-up requests', async t => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  });
  t.after(() => server.close());

  await collect(makeProvider(server).chatStream({
    messages: [
      { role: 'user', content: 'read a.txt' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', toolCallId: 'c1', name: 'fs_read', content: 'file body' },
    ],
  }));
  assert.deepEqual(server.requests[0].body.messages, [
    { role: 'user', content: 'read a.txt' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fs_read', arguments: '{"path":"a.txt"}' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'fs_read', content: 'file body' },
  ]);
});

test('OpenAI 429 with Retry-After retries up to success without emitting events early', async t => {
  const server = await startServer((req, res, body, count) => {
    if (count === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sendChunked(res, sse({ choices: [{ delta: { content: 'recovered' } }] }) + 'data: [DONE]\n\n');
  });
  t.after(() => server.close());

  const events = await collect(makeProvider(server).chatStream({ messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(server.requests.length, 2);
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'recovered' },
    { type: 'done', finishReason: 'stop' },
  ]);
});

test('OpenAI retryable 503 exhausts retries and throws redacted ProviderError', async t => {
  const server = await startServer((req, res) => {
    res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '0' });
    res.end('unavailable sk-secret-12345');
  });
  t.after(() => server.close());

  await assert.rejects(
    () => collect(makeProvider(server).chatStream({ messages: [{ role: 'user', content: 'hi' }] })),
    err => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.status, 503);
      assert.equal(err.retryable, true);
      assert.equal(err.provider, 'test');
      assert.match(err.message, /HTTP 503/);
      assert.ok(!err.message.includes('sk-secret-12345'), 'API key leaked in error');
      assert.ok(err.message.includes('[REDACTED]'));
      return true;
    },
  );
  assert.equal(server.requests.length, 3);
});

test('OpenAI 400 is not retried and maps to ProviderError', async t => {
  const server = await startServer((req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad request with sk-secret-12345' } }));
  });
  t.after(() => server.close());

  await assert.rejects(
    () => collect(makeProvider(server).chatStream({ messages: [{ role: 'user', content: 'hi' }] })),
    err => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.status, 400);
      assert.equal(err.retryable, false);
      assert.match(err.message, /bad request/);
      assert.ok(!err.message.includes('sk-secret-12345'));
      return true;
    },
  );
  assert.equal(server.requests.length, 1);
});

test('OpenAI caller abort stops the generator with a clear ProviderError', async t => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ choices: [{ delta: { content: 'first' } }] }));
    // Leave the stream open until the client aborts.
  });
  t.after(() => server.close());

  const ac = new AbortController();
  const gen = makeProvider(server).chatStream({ messages: [{ role: 'user', content: 'hi' }] }, { signal: ac.signal });
  const first = await gen.next();
  assert.deepEqual(first.value, { type: 'text-delta', text: 'first' });
  ac.abort();
  await assert.rejects(() => gen.next(), err =>
    err instanceof ProviderError && err.code === 'ABORTED' && err.retryable === false);
});

test('OpenAI timeout aborts with TIMEOUT ProviderError and clears timers', async t => {
  const server = await startServer((req, res) => {
    setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse({ choices: [{ delta: { content: 'too late' } }] }));
      }
    }, 400);
  });
  t.after(() => server.close());

  const provider = makeProvider(server, 'openai-compatible', { timeoutMs: 80, maxRetries: 0 });
  await assert.rejects(
    () => collect(provider.chatStream({ messages: [{ role: 'user', content: 'hi' }] })),
    err => err instanceof ProviderError && err.code === 'TIMEOUT' && err.retryable === true,
  );
});

test('Anthropic SSE text + thinking + tool_use with input_json_delta fragments + usage', async t => {
  const frames = [
    sse({ type: 'message_start', message: { id: 'm1', usage: { input_tokens: 30, output_tokens: 1 } } }, { event: 'message_start' }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { event: 'content_block_start', crlf: true }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '查一下' } }, { event: 'content_block_delta', space: false }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '天气' } }, { event: 'content_block_delta' }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'weather', input: {} } }, { event: 'content_block_start' }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } }, { event: 'content_block_delta' }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"上海"}' } }, { event: 'content_block_delta' }),
    sse({ type: 'content_block_stop', index: 1 }, { event: 'content_block_stop' }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 18 } }, { event: 'message_delta' }),
    sse({ type: 'message_stop' }, { event: 'message_stop' }),
  ].join('');
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sendChunked(res, frames, 4);
  });
  t.after(() => server.close());

  const provider = makeProvider(server, 'anthropic');
  const events = await collect(provider.chatStream({
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '上海天气?' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_0', name: 'time', arguments: '{"tz":"Asia/Shanghai"}' }] },
      { role: 'tool', toolCallId: 'toolu_0', content: '12:00' },
      { role: 'tool', toolCallId: 'toolu_1', content: '晴' },
    ],
    tools: [{ name: 'weather', description: '天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    maxTokens: 256,
    temperature: 0.1,
  }));

  assert.deepEqual(events, [
    { type: 'text-delta', text: '查一下' },
    { type: 'text-delta', text: '天气' },
    { type: 'tool-call', id: 'toolu_1', name: 'weather', arguments: '{"city":"上海"}' },
    { type: 'usage', inputTokens: 30, outputTokens: 18 },
    { type: 'done', finishReason: 'tool_calls' },
  ]);
  assert.equal(server.requests.length, 1);
  const req = server.requests[0];
  assert.equal(req.url, '/v1/messages');
  assert.equal(req.headers['x-api-key'], 'sk-secret-12345');
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.body.model, 'claude-test');
  assert.equal(req.body.max_tokens, 256);
  assert.equal(req.body.temperature, 0.1);
  assert.equal(req.body.stream, true);
  assert.equal(req.body.system, '你是助手');
  assert.deepEqual(req.body.tools, [{
    name: 'weather',
    description: '天气',
    input_schema: { type: 'object', properties: { city: { type: 'string' } } },
  }]);
  assert.deepEqual(req.body.messages, [
    { role: 'user', content: '上海天气?' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_0', name: 'time', input: { tz: 'Asia/Shanghai' } }] },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_0', content: '12:00' },
        { type: 'tool_result', tool_use_id: 'toolu_1', content: '晴' },
      ],
    },
  ]);
});

test('Anthropic thinking_delta and stop_reason mapping', async t => {
  const stream =
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'let me think' } }) +
    sse({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 4 } }) +
    sse({ type: 'message_stop' });
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sendChunked(res, stream, 9);
  });
  t.after(() => server.close());

  const events = await collect(makeProvider(server, 'anthropic').chatStream({
    messages: [{ role: 'user', content: 'q' }],
  }));
  assert.deepEqual(events, [
    { type: 'reasoning-delta', text: 'let me think' },
    { type: 'usage', inputTokens: 0, outputTokens: 4 },
    { type: 'done', finishReason: 'length' },
  ]);
});

test('Anthropic non-stream JSON fallback and /v1 URL normalization', async t => {
  const payload = {
    type: 'message',
    content: [
      { type: 'text', text: 'result: ' },
      { type: 'tool_use', id: 'toolu_9', name: 'calc', input: { expr: '1+1' } },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 12, output_tokens: 8 },
  };
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    sendChunked(res, JSON.stringify(payload), 17);
  });
  t.after(() => server.close());

  const provider = makeProvider(server, 'anthropic', { baseUrl: `${server.baseUrl}/v1/` });
  assert.equal(provider.endpoint, `${server.baseUrl}/v1/messages`);
  const events = await collect(provider.chatStream({ messages: [{ role: 'user', content: '1+1?' }] }));
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'result: ' },
    { type: 'tool-call', id: 'toolu_9', name: 'calc', arguments: '{"expr":"1+1"}' },
    { type: 'usage', inputTokens: 12, outputTokens: 8 },
    { type: 'done', finishReason: 'tool_calls' },
  ]);
  assert.equal(server.requests[0].url, '/v1/messages');
});

test('Anthropic 429 retry then success, and non-retryable 400 redaction', async t => {
  const server = await startServer((req, res, body, count) => {
    if (count === 1) {
      res.writeHead(429, { 'retry-after': '0' });
      res.end('sk-secret-12345 overloaded');
      return;
    }
    if (count === 2) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
      return;
    }
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('bad key sk-secret-12345');
  });
  t.after(() => server.close());

  const provider = makeProvider(server, 'anthropic');
  const events = await collect(provider.chatStream({ messages: [{ role: 'user', content: 'hi' }] }));
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'ok' },
    { type: 'done', finishReason: 'stop' },
  ]);
  assert.equal(server.requests.length, 2);

  await assert.rejects(
    () => collect(provider.chatStream({ messages: [{ role: 'user', content: 'again' }] })),
    err => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.status, 400);
      assert.equal(err.retryable, false);
      assert.ok(!err.message.includes('sk-secret-12345'));
      return true;
    },
  );
});

test('apiKey is resolved from env on every call, not cached', async t => {
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  });
  t.after(() => server.close());

  const env = { SPA_KEY: 'first-key' };
  const provider = createProvider('p', {
    type: 'openai-compatible',
    baseUrl: server.baseUrl,
    model: 'm',
    apiKey: 'env:SPA_KEY',
  }, { env });
  await collect(provider.chatStream({ messages: [{ role: 'user', content: '1' }] }));
  env.SPA_KEY = 'second-key';
  await collect(provider.chatStream({ messages: [{ role: 'user', content: '2' }] }));
  assert.equal(server.requests[0].headers.authorization, 'Bearer first-key');
  assert.equal(server.requests[1].headers.authorization, 'Bearer second-key');
});

test('SSE parser handles multi-line data, comments, CRLF and final frame without blank line', async t => {
  const raw = ': comment\r\nevent: message\r\ndata: line1\r\ndata: line2\r\n\r\ndata: tail';
  const chunks = [Buffer.from(raw, 'utf8')].flatMap(buf => {
    const out = [];
    for (let i = 0; i < buf.length; i += 3) out.push(buf.subarray(i, i + 3));
    return out;
  });
  async function* source() {
    for (const c of chunks) yield c;
  }
  const frames = [];
  for await (const frame of parseSSEFrames(source())) frames.push(frame);
  assert.deepEqual(frames, [
    { event: 'message', data: 'line1\nline2' },
    { event: null, data: 'tail' },
  ]);
});
