import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class DesktopDriverError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'DesktopDriverError';
    if (typeof options === 'string') {
      this.code = options;
      this.details = null;
    } else if (options && typeof options === 'object') {
      this.code = options.code || 'helper_error';
      this.details = options.details !== undefined ? options.details : null;
    } else {
      this.code = 'helper_error';
      this.details = null;
    }
  }
}

function assertFiniteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
}

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertIndex(value, name = 'index') {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be an integer >= 0`);
  }
}

function asObject(arg) {
  if (arg && typeof arg === 'object' && !Array.isArray(arg)) return arg;
  return {};
}

function appPolicyMatcher(pattern) {
  const source = String(pattern || '').trim();
  if (!source) return null;
  const regex = new RegExp('^' + source.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return (value) => regex.test(String(value || '').trim());
}

function assertAppAllowed(config, inputQuery, resultApp) {
  const policy = asObject(asObject(config).computer);
  const candidates = [inputQuery, resultApp?.name, resultApp?.bundleId].filter(Boolean).map(String);
  const matches = (patterns) => (Array.isArray(patterns) ? patterns : [])
    .map(appPolicyMatcher).filter(Boolean).some((test) => candidates.some(test));
  if (matches(policy.blockedApps)) {
    throw new DesktopDriverError(`app is blocked by policy: ${inputQuery}`, { code: 'app_blocked' });
  }
  const allowed = Array.isArray(policy.allowedApps) ? policy.allowedApps.filter((x) => String(x || '').trim()) : [];
  if (allowed.length > 0 && !matches(allowed)) {
    throw new DesktopDriverError(`app is not in computer.allowedApps: ${inputQuery}`, { code: 'app_not_allowed' });
  }
}

function safeWorkspacePath(input, workspace) {
  if (!workspace || typeof workspace !== 'string') return input;
  let base;
  try { base = fs.realpathSync(workspace); } catch { base = path.resolve(workspace); }
  const target = path.resolve(base, input);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error('screenshot path must stay inside the workspace');
  }
  let existing = target;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const realExisting = fs.realpathSync(existing);
  if (realExisting !== base && !realExisting.startsWith(base + path.sep)) {
    throw new Error('screenshot path must stay inside the workspace');
  }
  return target;
}

function lastNonEmptyLine(text) {
  if (typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.length ? lines[lines.length - 1].trim() : '';
}

function snippet(text, max = 500) {
  if (typeof text !== 'string') return '';
  return text.length > max ? text.slice(0, max) : text;
}

function parseJsonLine(line, rawStdout, rawStderr) {
  try {
    return JSON.parse(line);
  } catch {
    throw new DesktopDriverError(
      `bad_helper_output: helper output was not valid JSON: ${snippet(rawStdout)}${rawStderr ? ` stderr: ${snippet(rawStderr)}` : ''}`,
      { code: 'bad_helper_output', details: { stdout: rawStdout, stderr: rawStderr } }
    );
  }
}

function normalizeParsed(parsed, rawStdout = '', rawStderr = '') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DesktopDriverError(
      `bad_helper_output: helper output was not a JSON object: ${snippet(rawStdout)}${rawStderr ? ` stderr: ${snippet(rawStderr)}` : ''}`,
      { code: 'bad_helper_output', details: { stdout: rawStdout, stderr: rawStderr } }
    );
  }
  if (parsed.ok === false) {
    throw new DesktopDriverError(
      parsed.error || parsed.message || 'helper reported an error',
      { code: parsed.code || 'helper_error', details: parsed }
    );
  }
  return { ...parsed, ok: true };
}

function parseRunnerResult(result) {
  if (typeof result === 'string') {
    const line = lastNonEmptyLine(result);
    if (!line) {
      throw new DesktopDriverError(
        `bad_helper_output: helper produced no output: ${snippet(result)}`,
        { code: 'bad_helper_output', details: { stdout: result, stderr: '' } }
      );
    }
    return normalizeParsed(parseJsonLine(line, result, ''), result, '');
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    // Defensive support for {stdout, stderr, code} spawn-style results.
    if (typeof result.stdout === 'string' && result.code !== undefined && !('ok' in result)) {
      if (result.code !== 0) {
        const line = lastNonEmptyLine(result.stdout);
        if (line) {
          try {
            const parsed = JSON.parse(line);
            if (parsed && parsed.ok === false) {
              throw new DesktopDriverError(
                parsed.error || parsed.message || 'helper reported an error',
                { code: parsed.code || 'helper_error', details: parsed }
              );
            }
          } catch (err) {
            if (err instanceof DesktopDriverError) throw err;
          }
        }
        throw new DesktopDriverError(
          `helper exited with code ${result.code}: ${snippet(result.stderr || '')}`,
          { code: 'helper_error', details: { code: result.code, stdout: result.stdout, stderr: result.stderr || '' } }
        );
      }
      const line = lastNonEmptyLine(result.stdout);
      if (!line) {
        throw new DesktopDriverError(
          `bad_helper_output: helper produced no output: ${snippet(result.stdout)} stderr: ${snippet(result.stderr || '')}`,
          { code: 'bad_helper_output', details: { stdout: result.stdout, stderr: result.stderr || '' } }
        );
      }
      return normalizeParsed(parseJsonLine(line, result.stdout, result.stderr || ''), result.stdout, result.stderr || '');
    }
    return normalizeParsed(result);
  }
  throw new DesktopDriverError(
    `bad_helper_output: helper returned an unexpected result: ${snippet(typeof result === 'string' ? result : JSON.stringify(result))}`,
    { code: 'bad_helper_output', details: { result } }
  );
}

function runProcess(command, args, { cwd = null, timeoutMs = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, cwd ? { cwd } : {});
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch {}
      }, timeoutMs);
    }
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

export function createDesktopDriver({
  config = {},
  env = process.env,
  platform = process.platform,
  runner = null,
  cwd = null,
  cacheDir = null,
  helperSource = null,
  compile = null,
} = {}) {
  const effectiveEnv = env || {};
  let resolvedBin = null;

  function resolveCacheDir() {
    return cacheDir || effectiveEnv.SPA_DESKTOP_CACHE || path.join(effectiveEnv.SPA_HOME || path.join(os.homedir(), '.spa'), 'bin');
  }

  function resolveHelperSource() {
    return helperSource || fileURLToPath(new URL('../../native/macos/SPAComputer.swift', import.meta.url));
  }

  function resolveHelperBin() {
    if (resolvedBin) return resolvedBin;
    const custom = effectiveEnv.SPA_DESKTOP_HELPER || config?.computer?.helperPath;
    if (custom) {
      resolvedBin = custom;
      return resolvedBin;
    }
    const dir = resolveCacheDir();
    const source = resolveHelperSource();
    let content;
    try {
      content = fs.readFileSync(source);
    } catch (err) {
      throw new Error(`failed to read desktop helper source at ${source}: ${err.message}`);
    }
    const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
    resolvedBin = path.join(dir, `spa-desktop-helper-${hash}`);
    return resolvedBin;
  }

  async function ensureHelper() {
    const bin = resolveHelperBin();
    if (fs.existsSync(bin)) return bin;
    const dir = resolveCacheDir();
    const source = resolveHelperSource();
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    try { fs.mkdirSync(path.dirname(bin), { recursive: true }); } catch {}
    if (typeof compile === 'function') {
      await compile({ bin, source, cwd });
      return bin;
    }
    const tmpBin = `${bin}.tmp-${process.pid}-${Date.now()}`;
    const result = await runProcess('swiftc', [
      '-O',
      '-framework', 'Cocoa',
      '-framework', 'ApplicationServices',
      '-framework', 'CoreGraphics',
      '-o', tmpBin,
      source,
    ], { cwd });
    if (result.timedOut || result.code !== 0) {
      try { fs.rmSync(tmpBin, { force: true }); } catch {}
      throw new Error(
        `swiftc failed to compile desktop helper (exit code ${result.code}): ${snippet(result.stderr || result.stdout)} Xcode Command Line Tools (swiftc) required`
      );
    }
    try {
      fs.renameSync(tmpBin, bin);
    } catch {
      try { fs.copyFileSync(tmpBin, bin); fs.rmSync(tmpBin, { force: true }); } catch (err) {
        throw new Error(`failed to install desktop helper at ${bin}: ${err.message} Xcode Command Line Tools (swiftc) required`);
      }
    }
    return bin;
  }

  async function defaultRunner(args, { timeoutMs = 30000 } = {}) {
    const bin = await ensureHelper();
    let result;
    try {
      result = await runProcess(bin, args, { cwd, timeoutMs });
    } catch (err) {
      throw new DesktopDriverError(`failed to spawn desktop helper: ${err.message}`, {
        code: 'helper_error',
        details: { error: err.message },
      });
    }
    if (result.timedOut) {
      throw new DesktopDriverError(`desktop helper timed out after ${timeoutMs}ms`, {
        code: 'timeout',
        details: { timeoutMs, stdout: result.stdout, stderr: result.stderr },
      });
    }
    if (result.code !== 0) {
      const line = lastNonEmptyLine(result.stdout);
      if (line) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.ok === false) {
            throw new DesktopDriverError(
              parsed.error || parsed.message || 'helper reported an error',
              { code: parsed.code || 'helper_error', details: parsed }
            );
          }
        } catch (err) {
          if (err instanceof DesktopDriverError) throw err;
        }
      }
      throw new DesktopDriverError(
        `helper exited with code ${result.code}: ${snippet(result.stderr || result.stdout)}`,
        { code: 'helper_error', details: { code: result.code, stdout: result.stdout, stderr: result.stderr } }
      );
    }
    const line = lastNonEmptyLine(result.stdout);
    if (!line) {
      throw new DesktopDriverError(
        `bad_helper_output: helper produced no output: ${snippet(result.stdout)} stderr: ${snippet(result.stderr)}`,
        { code: 'bad_helper_output', details: { stdout: result.stdout, stderr: result.stderr } }
      );
    }
    return normalizeParsed(parseJsonLine(line, result.stdout, result.stderr), result.stdout, result.stderr);
  }

  async function invoke(args, timeoutMs = 30000) {
    if (!runner && platform !== 'darwin') {
      const err = new Error('desktop driver currently supports macOS only');
      err.code = 'UNSUPPORTED_PLATFORM';
      throw err;
    }
    if (runner) {
      const result = await runner(args, { timeoutMs });
      return parseRunnerResult(result);
    }
    return defaultRunner(args, { timeoutMs });
  }

  return {
    async checkPermissions() {
      return invoke(['check-permissions']);
    },

    async requestPermissions() {
      return invoke(['request-permissions']);
    },

    async screenshot(opts = {}) {
      const { path: requestedPath = null } = asObject(opts);
      if (requestedPath !== null && requestedPath !== undefined) {
        assertNonEmptyString(requestedPath, 'path');
      }
      const finalPath = requestedPath ?? path.join(os.tmpdir(), `spa-desktop-${process.pid}-${Date.now()}.png`);
      return invoke(['screenshot', finalPath]);
    },

    async listApps() {
      return invoke(['list-apps']);
    },

    async activeApp() {
      return invoke(['active-app']);
    },

    async focusApp(arg) {
      const app = typeof arg === 'string' ? arg : asObject(arg).app;
      assertNonEmptyString(app, 'app');
      const result = await invoke(['focus-app', app]);
      assertAppAllowed(config, app, result?.app);
      return result;
    },

    async move(opts = {}) {
      const { x, y } = asObject(opts);
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      return invoke(['move', String(x), String(y)]);
    },

    async click(opts = {}) {
      const { x, y, button = 'left', count = 1 } = asObject(opts);
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      if (button !== 'left' && button !== 'right') {
        throw new TypeError("button must be 'left' or 'right'");
      }
      if (count !== 1 && count !== 2) {
        throw new TypeError('count must be 1 or 2');
      }
      return invoke(['click', String(x), String(y), button, count === 2 ? 'double' : 'single']);
    },

    async drag(opts = {}) {
      const { fromX, fromY, toX, toY, durationMs = 500 } = asObject(opts);
      assertFiniteNumber(fromX, 'fromX');
      assertFiniteNumber(fromY, 'fromY');
      assertFiniteNumber(toX, 'toX');
      assertFiniteNumber(toY, 'toY');
      assertFiniteNumber(durationMs, 'durationMs');
      if (durationMs < 0 || durationMs > 60000) {
        throw new TypeError('durationMs must be between 0 and 60000');
      }
      return invoke(['drag', String(fromX), String(fromY), String(toX), String(toY), String(Math.round(durationMs))]);
    },

    async scroll(opts = {}) {
      const { dx = 0, dy = 0 } = asObject(opts);
      assertFiniteNumber(dx, 'dx');
      assertFiniteNumber(dy, 'dy');
      return invoke(['scroll', String(dx), String(dy)]);
    },

    async type(opts = {}) {
      const { text } = asObject(opts);
      assertNonEmptyString(text, 'text');
      return invoke(['type', text]);
    },

    async key(opts = {}) {
      const { combo } = asObject(opts);
      assertNonEmptyString(combo, 'combo');
      return invoke(['key', combo]);
    },

    async axSnapshot(opts = {}) {
      const { limit = 80 } = asObject(opts);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new TypeError('limit must be an integer between 1 and 200');
      }
      return invoke(['ax-snapshot', '--limit', String(limit)]);
    },

    async axClick(opts = {}) {
      const { index } = asObject(opts);
      assertIndex(index);
      return invoke(['ax-click', String(index)]);
    },

    async axSetValue(opts = {}) {
      const { index, text } = asObject(opts);
      assertIndex(index);
      assertNonEmptyString(text, 'text');
      return invoke(['ax-set-value', String(index), text]);
    },

    async close() {
      // No-op: the helper is a short-lived process per invocation.
    },
  };
}

export function createDesktopTools({ driver, config = {} } = {}) {
  const requireDriver = () => {
    if (!driver) throw new Error('desktop driver is not available');
    return driver;
  };
  return [
    {
      name: 'desktop_check_permissions',
      description: 'Check (or, with request=true, request) macOS Accessibility and Screen Recording permissions needed for desktop automation. Read-only when checking; requesting may prompt the user.',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: { request: { type: 'boolean' } },
        required: [],
        additionalProperties: false,
      },
      handler: async (args = {}) => {
        const d = requireDriver();
        if (args?.request) return d.requestPermissions();
        return d.checkPermissions();
      },
    },
    {
      name: 'desktop_screenshot',
      description: 'Capture a screenshot of the screen and save it to a PNG file (a temporary path is used if none is given). Requires Screen Recording permission; may need user approval. Privacy-sensitive.',
      risk: 'privacy',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: [],
        additionalProperties: false,
      },
      handler: async (args = {}, ctx = {}) => {
        let target = args?.path ?? null;
        if (ctx?.workspace) {
          if (target) {
            target = safeWorkspacePath(target, ctx.workspace);
          } else {
            const dir = path.join(ctx.workspace, 'screenshots');
            fs.mkdirSync(dir, { recursive: true });
            target = path.join(dir, `desktop-${Date.now()}.png`);
          }
        }
        return requireDriver().screenshot({ path: target });
      },
    },
    {
      name: 'desktop_list_apps',
      description: 'List currently running macOS applications. Read-only; no permission prompt expected.',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      handler: async () => requireDriver().listApps(),
    },
    {
      name: 'desktop_active_app',
      description: 'Return the currently frontmost (active) macOS application name, bundleId and pid. Read-only.',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      handler: async () => requireDriver().activeApp(),
    },
    {
      name: 'desktop_focus_app',
      description: 'Bring the named macOS application to the foreground. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { app: { type: 'string' } },
        required: ['app'],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().focusApp(args.app),
    },
    {
      name: 'desktop_click',
      description: 'Click at absolute screen coordinates (x, y), optionally with the right button or as a double-click. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          button: { type: 'string', enum: ['left', 'right'] },
          count: { type: 'integer', enum: [1, 2] },
        },
        required: ['x', 'y'],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().click({ x: args.x, y: args.y, button: args.button, count: args.count }),
    },
    {
      name: 'desktop_drag',
      description: 'Drag the pointer from (fromX, fromY) to (toX, toY) over durationMs milliseconds. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          fromX: { type: 'number' },
          fromY: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          durationMs: { type: 'number' },
        },
        required: ['fromX', 'fromY', 'toX', 'toY'],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().drag({ fromX: args.fromX, fromY: args.fromY, toX: args.toX, toY: args.toY, durationMs: args.durationMs }),
    },
    {
      name: 'desktop_scroll',
      description: 'Scroll by dx (horizontal) and dy (vertical) deltas at the current pointer position. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { dx: { type: 'number' }, dy: { type: 'number' } },
        required: [],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().scroll({ dx: args.dx, dy: args.dy }),
    },
    {
      name: 'desktop_type',
      description: 'Type text into the currently focused application. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().type({ text: args.text }),
    },
    {
      name: 'desktop_key',
      description: 'Press a keyboard shortcut or key combo (e.g. "cmd+c") in the currently focused application. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { combo: { type: 'string' } },
        required: ['combo'],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().key({ combo: args.combo }),
    },
    {
      name: 'desktop_ax_snapshot',
      description: 'Take an accessibility-tree snapshot of the focused application (up to limit elements) for inspection. Requires Accessibility permission; privacy-sensitive because it may expose UI content.',
      risk: 'privacy',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } },
        required: [],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().axSnapshot({ limit: args?.limit ?? 80 }),
    },
    {
      name: 'desktop_ax_click',
      description: 'Click the accessibility element at the given index from a previous desktop_ax_snapshot. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { index: { type: 'integer', minimum: 0 } },
        required: ['index'],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().axClick({ index: args.index }),
    },
    {
      name: 'desktop_ax_set_value',
      description: 'Set the value of the accessibility element at the given index from a previous desktop_ax_snapshot. Requires Accessibility permission and may need user approval.',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: { index: { type: 'integer', minimum: 0 }, text: { type: 'string' } },
        required: ['index', 'text'],
        additionalProperties: false,
      },
      handler: async (args = {}) => requireDriver().axSetValue({ index: args.index, text: args.text }),
    },
  ];
}

export function registerComputerTools({
  registry,
  config = {},
  env = process.env,
  platform = process.platform,
  driver = null,
  runner = null,
  cwd = null,
  cacheDir = null,
  helperSource = null,
  compile = null,
} = {}) {
  if (config?.computer?.enabled !== true) {
    return { enabled: false, registered: [] };
  }
  const effectiveDriver = driver || createDesktopDriver({
    config, env, platform, runner, cwd, cacheDir, helperSource, compile,
  });
  const tools = createDesktopTools({ driver: effectiveDriver, config });
  const registered = [];
  for (const tool of tools) {
    try {
      if (registry && typeof registry.register === 'function') {
        registry.register(tool);
        registered.push(tool.name);
      }
    } catch {
      // Continue registering remaining tools.
    }
  }
  return { enabled: true, driver: effectiveDriver, registered };
}
