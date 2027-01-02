/**
 * SPA configuration: defaults, loading, home bootstrap and provider resolution.
 * Zero dependencies. All secrets stay in the user's local config / environment.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { defaultEmailConfig } from './email/index.js';

export const APP_NAME = 'SPA';
export const VERSION = '0.1.0';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Fresh copy of the default configuration (never mutated in place). */
export function defaultConfig() {
  return {
    server: { host: '127.0.0.1', port: 8765 },
    provider: 'ollama',
    providers: {
      ollama: {
        type: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen3:8b',
        apiKey: '',
      },
      openai: {
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4.1-mini',
        apiKey: 'env:OPENAI_API_KEY',
      },
      anthropic: {
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-5',
        apiKey: 'env:ANTHROPIC_API_KEY',
      },
    },
    context: {
      maxChars: 48000,
      keepRecentMessages: 10,
      maxSteps: 24,
      maxParallelToolCalls: 4,
      maxTokens: 2048,
      temperature: 0.4,
      requestTimeoutMs: 180000,
    },
    memory: {
      autoExtract: true,
      topK: 6,
      maxInjectChars: 4500,
      dedupeThreshold: 0.92,
      linkThreshold: 0.55,
      halfLifeDays: 30,
      governance: {
        mode: 'proposal',
        conflictThreshold: 0.78,
        defaultConfidence: 0.6,
      },
      layers: {
        enabled: true,
        blocks: { human: 1200, persona: 1200, active_task: 800 },
      },
      relations: {
        enabled: true,
        autoLink: true,
        defaultRelation: 'similar',
        allowed: ['similar', 'supports', 'contradicts', 'causes', 'refines'],
        minWeight: 0.55,
      },
      dreaming: {
        enabled: false,
        intervalMs: 21600000,
        idleAfterMs: 1800000,
        maxSessions: 10,
        maxMessagesPerSession: 20,
        maxMemories: 100,
        maxProposals: 10,
        requireConfirmation: true,
      },
    },
    task: {
      verification: true,
      reflection: true,
      stallThreshold: 3,
      maxRepairAttempts: 1,
      maxEvidence: 200,
    },
    watchdog: { enabled: false, stallMs: 120000, intervalMs: 5000 },
    audit: { maxEntries: 5000, retentionDays: 30 },
    skills: { dir: '' },
    embedding: { provider: 'hashed', dims: 384, model: '', baseUrl: '', apiKey: '' },
    tools: {
      approval: 'ask',
      allow: [],
      deny: [],
      timeoutMs: 30000,
      maxOutputChars: 12000,
      allowOutsideWorkspace: false,
      workspace: '',
      hooks: { preToolUse: [], postToolUse: [], stop: [] },
      denyRules: [],
      jobs: { maxJobs: 16, maxOutputBytes: 1048576, retentionMs: 3600000 },
    },
    agents: {
      default: 'spa',
      dsh: {
        enabled: true,
        command: 'dsh',
        profile: 'headless',
        permissionMode: 'read-only',
        approvalPolicy: 'never',
        addDirs: [],
        timeoutMs: 600000,
        maxOutputChars: 12000,
      },
      local: {
        enabled: false,
        baseUrl: 'http://127.0.0.1:8000/v1',
        model: 'glimmer_1_5',
        apiKey: '',
        maxSteps: 8,
        tokenBudget: 65536,
        maxOutputTokens: 16384,
        temperature: 0.2,
        timeoutMs: 600000,
        commandTimeoutMs: 120000,
        maxOutputChars: 12000,
        maxToolOutputChars: 16000,
        permissions: 'write',
        stream: true,
        maxConcurrent: 3,
        maxRetries: 2,
        retryBaseDelayMs: 500,
        idleTimeoutMs: 60000,
        reasoningEffort: '',
      },
    },
    budget: {
      maxTotalTokensPerRun: 0,
      maxTotalTokensPerDay: 0,
      warnAtPercent: 80,
    },
    pricing: {},
    computer: {
      enabled: false,
      helperPath: '',
      timeoutMs: 30000,
      allowedApps: [],
      blockedApps: [],
    },
    browser: {
      enabled: false,
      headless: true,
      executablePath: '',
      userDataDir: '',
      chromeArgs: [],
      timeoutMs: 30000,
    },
    voice: {
      enabled: true,
      language: 'zh',
      asr: {
        engine: 'whisper.cpp',
        binary: 'whisper-cli',
        model: '',
        ffmpeg: 'ffmpeg',
        timeoutMs: 120000,
      },
      tts: {
        engine: 'piper',
        binary: 'piper',
        model: '',
        voice: '',
        timeoutMs: 120000,
      },
    },
    mcp: { servers: {} },
    ui: {
      hotkey: 'CommandOrControl+Shift+Space',
      alwaysOnTop: true,
      hideOnBlur: true,
      width: 620,
      height: 780,
    },
    agent: {
      name: 'SPA',
      workspace: '',
      systemPrompt: '',
      proactive: {
        enabled: false,
        intervalMs: 300000,
        confidenceThreshold: 0.75,
        maxCandidates: 5,
        maxContextChars: 6000,
        requireConfirmation: true,
      },
    },
    triggers: {
      enabled: false,
      maxThreads: 50,
      maxEventsPerThread: 200,
      allowSlowPath: true,
    },
    email: defaultEmailConfig(),
    remote: {
      enabled: false,
      mode: 'relay',
      room: '',
      psk: '',
      relayUrl: '',
      hostKeyPath: '',
      devices: [],
      direct: { host: '127.0.0.1', port: 8443, cert: '', key: '', allowedHosts: [] },
      limits: { maxClients: 8, maxMessageBytes: 262144, ratePerSec: 60 },
    },
  };
}

/** Resolve the SPA home directory (all personal data lives here). */
export function resolveHome(env = process.env) {
  return path.resolve(env.SPA_HOME || path.join(os.homedir(), '.spa'));
}

/** Config file path for a given home. */
export function configPath(home = resolveHome()) {
  return path.join(home, 'config.json');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Deep-merge plain objects; arrays and primitives from `override` replace base values. */
export function deepMerge(base, override) {
  if (!isPlainObject(override)) return override === undefined ? base : override;
  const out = {};
  for (const [key, value] of Object.entries(base ?? {})) out[key] = value;
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = value;
  }
  return out;
}

/**
 * Create the SPA home (dirs + default config.json) if needed. Never overwrites an
 * existing config. Returns the config file path.
 */
export function ensureHome(home = resolveHome()) {
  const root = path.resolve(home);
  // POSIX: keep personal data private (mode is ignored on Windows).
  const dirMode = process.platform === 'win32' ? undefined : 0o700;
  const mkdirOpts = dirMode === undefined ? { recursive: true } : { recursive: true, mode: dirMode };
  fs.mkdirSync(root, mkdirOpts);
  fs.mkdirSync(path.join(root, 'data'), mkdirOpts);
  fs.mkdirSync(path.join(root, 'workspace'), mkdirOpts);
  const file = configPath(root);
  if (!fs.existsSync(file)) {
    const content = JSON.stringify(defaultConfig(), null, 2) + '\n';
    fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
    if (dirMode !== undefined) {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // Best-effort on filesystems that do not support chmod.
      }
    }
  }
  return file;
}

/**
 * Load the effective config: defaults <- config.json <- env overrides, plus
 * runtime fields (home, dataDir, dbPath, effective workspace).
 */
export function loadConfig({ home = resolveHome(), env = process.env } = {}) {
  const root = path.resolve(home);
  const file = configPath(root);
  let fileConfig = {};
  if (fs.existsSync(file)) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new ConfigError(`无法读取配置文件 ${file}: ${err.message}`);
    }
    try {
      fileConfig = text.trim() ? JSON.parse(text) : {};
    } catch (err) {
      throw new ConfigError(`配置文件不是合法 JSON（${file}）: ${err.message}`);
    }
    if (!isPlainObject(fileConfig)) {
      throw new ConfigError(`配置文件顶层必须是 JSON 对象: ${file}`);
    }
  }
  const config = deepMerge(defaultConfig(), fileConfig);

  // Light shape validation — helpful errors instead of cryptic crashes later.
  for (const key of ['providers', 'context', 'memory', 'embedding', 'tools', 'agents', 'mcp', 'ui', 'agent', 'server', 'task', 'skills', 'watchdog', 'audit', 'remote', 'email', 'triggers']) {
    if (!isPlainObject(config[key])) throw new ConfigError(`配置项 "${key}" 必须是对象`);
  }
  for (const [sectionPath, section] of [
    ['memory.relations', config.memory.relations],
    ['memory.dreaming', config.memory.dreaming],
    ['agent.proactive', config.agent.proactive],
    ['agents.dsh', config.agents.dsh],
  ]) {
    if (!isPlainObject(section)) throw new ConfigError(`配置项 "${sectionPath}" 必须是对象`);
  }
  if (!Array.isArray(config.memory.relations.allowed)) {
    throw new ConfigError('配置项 "memory.relations.allowed" 必须是数组');
  }
  if (!isPlainObject(config.mcp.servers)) throw new ConfigError('配置项 "mcp.servers" 必须是对象');
  if (!Array.isArray(config.email.accounts)) config.email.accounts = [];

  if (env.SPA_PROVIDER) config.provider = env.SPA_PROVIDER;

  config.home = root;
  config.dataDir = path.join(root, 'data');
  config.dbPath = path.join(root, 'data', 'spa.db');

  let workspace = config.agent.workspace || config.tools.workspace || path.join(root, 'workspace');
  if (env.SPA_WORKSPACE) workspace = env.SPA_WORKSPACE;
  workspace = path.resolve(root, workspace);
  config.agent.workspace = workspace;
  config.tools.workspace = workspace;
  config.skills.dir = path.resolve(root, config.skills.dir || 'skills');

  return config;
}

/**
 * Resolve a secret value. Supports "env:VAR_NAME" and "${VAR_NAME}" placeholders;
 * anything else is treated as a literal (e.g. a key typed into the local config).
 */
export function resolveSecret(value, env = process.env) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const envMatch = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (envMatch) return env[envMatch[1]] ?? '';
  const tplMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (tplMatch) return env[tplMatch[1]] ?? '';
  return trimmed;
}

/** True when a URL points at this machine (where an API key is optional). */
export function isLocalUrl(url) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0' || host.endsWith('.local');
  } catch {
    return false;
  }
}

/** Return a copy of one provider config with apiKey resolved. */
export function getProviderConfig(config, name = config.provider, env = process.env) {
  const providers = config.providers ?? {};
  if (!name) throw new ConfigError('未指定模型提供方（provider）');
  const raw = providers[name];
  if (!raw || !isPlainObject(raw)) {
    throw new ConfigError(`未知的模型提供方 "${name}"。可用提供方：${Object.keys(providers).join(', ') || '（无）'}`);
  }
  const type = raw.type || 'openai-compatible';
  let baseUrl = raw.baseUrl || '';
  if (!baseUrl) {
    if (type === 'anthropic') baseUrl = 'https://api.anthropic.com';
    else throw new ConfigError(`提供方 "${name}" 缺少 baseUrl（例如 Ollama: http://127.0.0.1:11434/v1）`);
  }
  const model = raw.model || '';
  if (!model) throw new ConfigError(`提供方 "${name}" 缺少 model`);
  return {
    ...raw,
    name,
    type,
    baseUrl,
    model,
    apiKey: resolveSecret(raw.apiKey, env),
  };
}

/** Lightweight summary list for UI/CLI (never includes API key values). */
export function listProviders(config, env = process.env) {
  const active = config.provider;
  return Object.entries(config.providers ?? {}).map(([name, raw]) => {
    const type = raw?.type || 'openai-compatible';
    const baseUrl = raw?.baseUrl || (type === 'anthropic' ? 'https://api.anthropic.com' : '');
    const apiKey = resolveSecret(raw?.apiKey, env);
    const ready = Boolean(raw?.model && baseUrl && (type === 'anthropic' ? apiKey : apiKey || isLocalUrl(baseUrl)));
    return {
      name,
      type,
      model: raw?.model || '',
      baseUrl,
      active: name === active,
      ready,
    };
  });
}
