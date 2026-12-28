import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigError,
  configPath,
  defaultConfig,
  ensureHome,
  getProviderConfig,
  listProviders,
  loadConfig,
  resolveHome,
  resolveSecret,
} from '../src/config.js';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'spa-config-'));
}

test('resolveHome honours SPA_HOME', () => {
  assert.equal(resolveHome({ SPA_HOME: 'C:\\tmp\\x' }), path.resolve('C:\\tmp\\x'));
});

test('ensureHome creates dirs and default config without overwriting', () => {
  const home = tmpHome();
  const file = ensureHome(home);
  assert.equal(file, configPath(home));
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(path.join(home, 'data')), true);
  assert.equal(fs.existsSync(path.join(home, 'workspace')), true);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.provider, 'ollama');

  fs.writeFileSync(file, JSON.stringify({ provider: 'openai' }));
  ensureHome(home);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).provider, 'openai');
});

test('POSIX: ensureHome creates 0700 dirs and 0600 config.json without chmod-ing existing dirs',
  { skip: process.platform === 'win32' }, () => {
    const base = tmpHome();
    const home = path.join(base, 'nested', 'home');
    const file = ensureHome(home);
    for (const dir of [home, path.join(home, 'data'), path.join(home, 'workspace')]) {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700, `expected 0700 for ${dir}`);
    }
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'expected 0600 for config.json');

    const dataDir = path.join(home, 'data');
    fs.chmodSync(dataDir, 0o755);
    assert.doesNotThrow(() => ensureHome(home));
    assert.equal(fs.statSync(dataDir).mode & 0o777, 0o755, 'existing dirs are left as-is');
  });

test('loadConfig merges defaults, file and runtime paths', () => {
  const home = tmpHome();
  ensureHome(home);
  fs.writeFileSync(configPath(home), JSON.stringify({
    provider: 'openai',
    providers: { openai: { model: 'custom-model' } },
    tools: { approval: 'allow', allow: ['fs_write'] },
    memory: { topK: 9 },
  }));
  const cfg = loadConfig({ home, env: {} });
  assert.equal(cfg.provider, 'openai');
  assert.equal(cfg.providers.openai.model, 'custom-model');
  assert.equal(cfg.providers.openai.baseUrl, 'https://api.openai.com/v1');
  assert.equal(cfg.providers.ollama.model, 'qwen3:8b');
  assert.deepEqual(cfg.tools.allow, ['fs_write']);
  assert.equal(cfg.tools.approval, 'allow');
  assert.equal(cfg.memory.topK, 9);
  assert.equal(cfg.home, path.resolve(home));
  assert.equal(cfg.dbPath, path.join(path.resolve(home), 'data', 'spa.db'));
  assert.equal(cfg.agent.workspace, path.join(path.resolve(home), 'workspace'));
  assert.equal(cfg.tools.workspace, cfg.agent.workspace);
});

test('loadConfig env overrides provider/workspace and resolves relative workspace', () => {
  const home = tmpHome();
  ensureHome(home);
  fs.writeFileSync(configPath(home), JSON.stringify({ agent: { workspace: 'my-files' } }));
  const cfg = loadConfig({ home, env: { SPA_PROVIDER: 'openai', SPA_WORKSPACE: 'elsewhere' } });
  assert.equal(cfg.provider, 'openai');
  assert.equal(cfg.agent.workspace, path.resolve(home, 'elsewhere'));
  const cfg2 = loadConfig({ home, env: {} });
  assert.equal(cfg2.agent.workspace, path.resolve(home, 'my-files'));
});

test('loadConfig rejects malformed JSON and non-object config', () => {
  const home = tmpHome();
  ensureHome(home);
  fs.writeFileSync(configPath(home), '{not json');
  assert.throws(() => loadConfig({ home, env: {} }), ConfigError);
  fs.writeFileSync(configPath(home), '[]');
  assert.throws(() => loadConfig({ home, env: {} }), ConfigError);
  fs.writeFileSync(configPath(home), JSON.stringify({ providers: [] }));
  assert.throws(() => loadConfig({ home, env: {} }), /providers/);
});

test('resolveSecret supports env placeholders and literals', () => {
  const env = { OPENAI_API_KEY: 'sk-test-123' };
  assert.equal(resolveSecret('env:OPENAI_API_KEY', env), 'sk-test-123');
  assert.equal(resolveSecret('${OPENAI_API_KEY}', env), 'sk-test-123');
  assert.equal(resolveSecret('env:MISSING', env), '');
  assert.equal(resolveSecret('literal-key', env), 'literal-key');
  assert.equal(resolveSecret('', env), '');
  assert.equal(resolveSecret(undefined, env), '');
});

test('getProviderConfig resolves secrets and validates', () => {
  const cfg = defaultConfig();
  const env = { OPENAI_API_KEY: 'sk-abc' };
  const p = getProviderConfig(cfg, 'openai', env);
  assert.equal(p.apiKey, 'sk-abc');
  assert.equal(p.name, 'openai');
  assert.equal(p.type, 'openai-compatible');
  assert.throws(() => getProviderConfig(cfg, 'nope', env), /未知的模型提供方/);
  cfg.providers.broken = { type: 'openai-compatible', model: 'm' };
  assert.throws(() => getProviderConfig(cfg, 'broken', env), /baseUrl/);
  cfg.providers.nomodel = { type: 'openai-compatible', baseUrl: 'http://x' };
  assert.throws(() => getProviderConfig(cfg, 'nomodel', env), /model/);
});

test('listProviders reports readiness without leaking keys', () => {
  const cfg = defaultConfig();
  const list = listProviders(cfg, { OPENAI_API_KEY: 'secret-value' });
  const openai = list.find((p) => p.name === 'openai');
  assert.equal(openai.ready, true);
  assert.equal(openai.active, false);
  assert.equal(JSON.stringify(list).includes('secret-value'), false);
  const anthropic = list.find((p) => p.name === 'anthropic');
  assert.equal(anthropic.ready, false);
  const ollama = list.find((p) => p.name === 'ollama');
  assert.equal(ollama.active, true);
  assert.equal(ollama.ready, true);
});
