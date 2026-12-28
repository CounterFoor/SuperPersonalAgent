import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createEmbedder, cosine } from '../src/memory/embeddings.js';
import { extractMemories, summarizeMessages } from '../src/memory/consolidation.js';

function norm(v) {
  return Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
}

function createFakeMemory({ failAdd = false, failProfile = false } = {}) {
  const added = [];
  const profile = [];
  return {
    added,
    profile,
    async addMemory(args) {
      if (failAdd) throw new Error('db locked');
      const memory = { id: `m${added.length + 1}`, ...args };
      added.push(args);
      return { id: memory.id, action: 'added', memory };
    },
    async setProfile(key, value, opts = {}) {
      if (failProfile) throw new Error('profile unavailable');
      profile.push({ key, value, ...opts });
      return { key, value, ...opts, updatedAt: '2026-01-01T00:00:00.000Z' };
    },
  };
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('hashed embedder: dims, normalization, determinism, empty text', async () => {
  const embedder = createEmbedder();
  assert.equal(embedder.id, 'hashed');
  assert.equal(embedder.dims, 384);

  const [a, b, empty, punctuation] = await embedder.embed([
    '我喜欢在周末去爬山',
    'Hello SPA world 123',
    '',
    '  !!!  ',
  ]);
  assert.equal(a.length, 384);
  assert.equal(b.length, 384);
  assert.ok(Math.abs(norm(a) - 1) < 1e-9);
  assert.ok(Math.abs(norm(b) - 1) < 1e-9);
  assert.deepEqual(await embedder.embed(['我喜欢在周末去爬山']), [a]);
  assert.deepEqual(empty, new Array(384).fill(0));
  assert.deepEqual(punctuation, new Array(384).fill(0));
  assert.equal(cosine(empty, a), 0);

  const custom = createEmbedder({ provider: 'hashed', dims: 64 });
  assert.equal(custom.dims, 64);
  assert.equal((await custom.embed(['test']))[0].length, 64);
});

test('hashed embedder: similar Chinese sentences have high cosine', async () => {
  const embedder = createEmbedder({ provider: 'hashed' });
  const [a, b, unrelated, asciiA, asciiB] = await embedder.embed([
    '我喜欢在周末去爬山',
    '我喜欢周末去爬山',
    '数据库备份任务今天失败了',
    'I like climbing mountains on weekends',
    'I like climbing mountains on Sundays',
  ]);
  const similar = cosine(a, b);
  const different = cosine(a, unrelated);
  assert.ok(similar > 0.65, `expected high Chinese similarity, got ${similar}`);
  assert.ok(similar > different + 0.3, `similar=${similar}, different=${different}`);
  assert.ok(cosine(asciiA, asciiB) > 0.5);
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-9);
  assert.equal(cosine([1, 0], [0, 1]), 0);
});

test('openai-compatible embedder: env key, index ordering, 500 error', async () => {
  let seen = null;
  let fail = false;

  await withServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen = { url: req.url, method: req.method, headers: req.headers, body: JSON.parse(body) };
    if (fail) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal failure' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { index: 1, embedding: [0, 1, 0] },
        { index: 0, embedding: [1, 0, 0] },
      ],
    }));
  }, async (baseUrl) => {
    const embedder = createEmbedder({
      provider: 'openai-compatible',
      baseUrl: `${baseUrl}/v1/`,
      model: 'test-embed',
      apiKey: 'env:SPA_TEST_EMBED_KEY',
    }, { env: { SPA_TEST_EMBED_KEY: 'test-token-123' } });

    assert.equal(embedder.id, 'openai-compatible:test-embed');
    const vectors = await embedder.embed(['first', 'second']);
    assert.deepEqual(vectors, [[1, 0, 0], [0, 1, 0]]);
    assert.equal(seen.url, '/v1/embeddings');
    assert.equal(seen.method, 'POST');
    assert.equal(seen.headers.authorization, 'Bearer test-token-123');
    assert.deepEqual(seen.body, { model: 'test-embed', input: ['first', 'second'] });

    fail = true;
    await assert.rejects(() => embedder.embed(['x', 'y']), (err) => {
      assert.match(err.message, /500/);
      assert.ok(!err.message.includes('test-token-123'), 'error must not leak API key');
      return true;
    });

    assert.throws(() => createEmbedder({ provider: 'unknown-xyz' }), /unknown embedding provider/);
  });
});

test('openai-compatible embedder resolves env API key on every request', async () => {
  const keyVar = 'SPA_TEST_EMBED_DYNAMIC_KEY';
  const original = process.env[keyVar];
  const seenAuth = [];
  try {
    await withServer(async (req, res) => {
      seenAuth.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
    }, async (baseUrl) => {
      delete process.env[keyVar];
      const embedder = createEmbedder({
        provider: 'openai-compatible',
        baseUrl,
        model: 'test-embed',
        apiKey: `env:${keyVar}`,
      });

      await embedder.embed(['first']);
      assert.equal(seenAuth[0], undefined);

      process.env[keyVar] = 'sk-embed-dynamic-1';
      await embedder.embed(['second']);
      assert.equal(seenAuth[1], 'Bearer sk-embed-dynamic-1');

      process.env[keyVar] = 'sk-embed-dynamic-2';
      await embedder.embed(['third']);
      assert.equal(seenAuth[2], 'Bearer sk-embed-dynamic-2');
    });
  } finally {
    if (original === undefined) delete process.env[keyVar];
    else process.env[keyVar] = original;
  }
});

test('openai-compatible embedder redacts API keys echoed in HTTP errors and thrown errors', async () => {
  const key = 'sk-embed-echo-secret-987654';
  await withServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      error: `auth failed: ${req.headers.authorization} api_key=${key} token=${key}`,
    }));
  }, async (baseUrl) => {
    const embedder = createEmbedder({
      provider: 'openai-compatible',
      baseUrl,
      model: 'test-embed',
      apiKey: key,
    });
    await assert.rejects(() => embedder.embed(['x']), (err) => {
      assert.match(err.message, /500/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.ok(!err.message.includes(key), 'HTTP error must not leak API key');
      assert.ok(err.message.length <= 1000, 'error detail is bounded');
      return true;
    });

    const thrower = createEmbedder({
      provider: 'openai-compatible',
      baseUrl,
      model: 'test-embed',
      apiKey: key,
    }, {
      fetchImpl: async () => { throw new Error(`socket error: Authorization: Bearer ${key}`); },
    });
    await assert.rejects(() => thrower.embed(['x']), (err) => {
      assert.match(err.message, /\[REDACTED\]/);
      assert.ok(!err.message.includes(key), 'thrown error must not leak API key');
      return true;
    });
  });
});

test('extractMemories: strict JSON saves memories and profile with normalized fields', async () => {
  const memory = createFakeMemory();
  const payload = {
    memories: [
      { content: '用户习惯用 VS Code 写 Python', kind: 'preference', importance: 0.8 },
      { content: '非法类型回退为 fact', kind: 'unknown-kind', importance: '不是一个数' },
      { content: '   ', kind: 'fact', importance: 0.9 },
    ],
    profile: [{ key: '语言', value: '中文', importance: 2.5 }],
  };
  let promptSeen = null;
  let systemSeen = null;
  const complete = async (prompt, opts) => {
    promptSeen = prompt;
    systemSeen = opts.system;
    return JSON.stringify(payload);
  };

  const res = await extractMemories({
    complete,
    memory,
    sessionId: 's1',
    userText: '我平时用 VS Code 写 Python，请记住',
    assistantText: '好的，已了解',
    existingProfile: [{ key: '城市', value: '上海' }],
    config: {},
  });

  assert.deepEqual(res.errors, []);
  assert.equal(memory.added.length, 2);
  assert.deepEqual(memory.added[0], {
    content: '用户习惯用 VS Code 写 Python',
    kind: 'preference',
    importance: 0.8,
    source: 'reflection',
    sessionId: 's1',
  });
  assert.equal(memory.added[1].kind, 'fact');
  assert.equal(memory.added[1].importance, 0.5);
  assert.equal(res.memories.length, 2);
  assert.equal(res.memories[0].action, 'added');
  assert.deepEqual(memory.profile, [{ key: '语言', value: '中文', importance: 1 }]);
  assert.equal(res.profile.length, 1);
  assert.equal(res.profile[0].key, '语言');
  assert.match(promptSeen, /VS Code/);
  assert.match(promptSeen, /城市: 上海/);
  assert.match(systemSeen, /JSON/);
  assert.match(systemSeen, /密码/);
});

test('extractMemories: tolerates code fences, reasoning text and caps at 6', async () => {
  const memory = createFakeMemory();
  const items = Array.from({ length: 9 }, (_, i) => ({
    content: `记忆条目 ${i}`,
    kind: 'insight',
    importance: 0.6,
  }));
  const profileItems = Array.from({ length: 8 }, (_, i) => ({
    key: `k${i}`,
    value: `v${i}`,
    importance: 0.7,
  }));
  const text = `<think>先分析一下用户的话，注意只输出 JSON</think>\n` +
    '下面是结果：\n```json\n' + JSON.stringify({ memories: items, profile: profileItems }) +
    '\n```\n以上。';

  const res = await extractMemories({
    complete: async () => text,
    memory,
    sessionId: 's2',
    userText: '很多信息',
    assistantText: '收到',
  });

  assert.deepEqual(res.errors, []);
  assert.equal(memory.added.length, 6);
  assert.equal(memory.profile.length, 6);
  assert.equal(res.memories.length, 6);
  assert.equal(res.profile.length, 6);
});

test('extractMemories: bad JSON and storage errors never throw', async () => {
  const memory = createFakeMemory();
  const bad = await extractMemories({
    complete: async () => '抱歉，我无法输出 JSON 格式',
    memory,
    sessionId: 's3',
    userText: '你好',
    assistantText: '你好！',
  });
  assert.equal(bad.memories.length, 0);
  assert.equal(bad.profile.length, 0);
  assert.equal(memory.added.length, 0);
  assert.ok(bad.errors.length > 0);

  const thrown = await extractMemories({
    complete: async () => { throw new Error('LLM 超时'); },
    memory,
    sessionId: 's3',
    userText: '你好',
    assistantText: '你好！',
  });
  assert.ok(thrown.errors.some((e) => e.includes('LLM 超时')));

  const failMemory = createFakeMemory({ failAdd: true });
  const partial = await extractMemories({
    complete: async () => JSON.stringify({
      memories: [{ content: '测试', kind: 'fact', importance: 0.5 }],
      profile: [{ key: '偏好', value: '简洁', importance: 0.7 }],
    }),
    memory: failMemory,
    sessionId: 's4',
    userText: '测试',
    assistantText: '好',
  });
  assert.equal(partial.memories.length, 0);
  assert.equal(partial.profile.length, 1);
  assert.ok(partial.errors.some((e) => e.includes('db locked')));
});

test('summarizeMessages: compresses with previousSummary and length bound', async () => {
  const previous = '用户住在上海。';
  let seenPrompt = null;
  let seenSystem = null;
  const summary = await summarizeMessages({
    complete: async (prompt, opts) => {
      seenPrompt = prompt;
      seenSystem = opts.system;
      return '用户偏好中文回复；已决定使用 SQLite 存储记忆；待办：完成配置页面。';
    },
    messages: [
      { role: 'user', content: '请记住我喜欢中文回复' },
      { role: 'assistant', content: '已记录，并决定用 SQLite 保存' },
      { role: 'tool', content: 'fs_read returned package.json' },
    ],
    previousSummary: previous,
  });
  assert.equal(summary, '用户偏好中文回复；已决定使用 SQLite 存储记忆；待办：完成配置页面。');
  assert.ok(summary.length <= 1200);
  assert.match(seenPrompt, /用户住在上海/);
  assert.match(seenPrompt, /SQLite/);
  assert.match(seenPrompt, /package.json/);
  assert.match(seenSystem, /1200/);

  const long = await summarizeMessages({
    complete: async () => '甲'.repeat(2000),
    messages: [{ role: 'user', content: '长文' }],
  });
  assert.equal(long.length, 1200);
});

test('summarizeMessages: falls back to previousSummary on failure or empty output', async () => {
  const previous = '上一次的摘要内容';
  const failed = await summarizeMessages({
    complete: async () => { throw new Error('网络错误'); },
    messages: [{ role: 'user', content: '新消息' }],
    previousSummary: previous,
  });
  assert.equal(failed, previous);

  const empty = await summarizeMessages({
    complete: async () => '   \n  ',
    messages: [{ role: 'user', content: '新消息' }],
    previousSummary: previous,
  });
  assert.equal(empty, previous);

  assert.equal(await summarizeMessages({ complete: null, messages: [], previousSummary: previous }), previous);
});
