import { BrowserSession, findChromeExecutable } from './cdp.js';

export function createBrowserManager({
  config = {},
  env = process.env,
  platform = process.platform,
  executablePath = null,
  connectionFactory = null,
  sessionFactory = null,
  launchImpl = null,
} = {}) {
  let session = null;

  function resolveExecutable() {
    if (executablePath) return executablePath;
    const fromConfig = config?.browser?.executablePath;
    if (fromConfig) return fromConfig;
    return findChromeExecutable({ env, platform });
  }

  async function getSession({ headless } = {}) {
    if (session && !session.closed) {
      return session;
    }
    if (session) {
      try { await session.close?.(); } catch {}
      session = null;
    }
    const resolvedHeadless = headless !== undefined ? headless : (config?.browser?.headless ?? true);
    let created;
    if (sessionFactory) {
      created = sessionFactory({
        executablePath: resolveExecutable(),
        env,
        headless: resolvedHeadless,
        userDataDir: config?.browser?.userDataDir ?? null,
        chromeArgs: config?.browser?.chromeArgs ?? [],
        connectionFactory,
      });
      if (created && typeof created.then === 'function') created = await created;
    } else {
      const exe = resolveExecutable();
      if (!exe) {
        const err = new Error('Chrome executable not found. Set SPA_CHROME_PATH, config.browser.executablePath, or install Chrome.');
        err.code = 'CHROME_NOT_FOUND';
        throw err;
      }
      created = new BrowserSession({
        executablePath: exe,
        env,
        headless: resolvedHeadless,
        userDataDir: config?.browser?.userDataDir ?? null,
        chromeArgs: config?.browser?.chromeArgs ?? [],
        connectionFactory,
        launchImpl,
      });
    }
    try {
      if (typeof created.launch === 'function') {
        await created.launch();
      }
    } catch (err) {
      session = null;
      throw err;
    }
    session = created;
    return session;
  }

  function peekSession() {
    return session;
  }

  async function close() {
    if (!session) return;
    const current = session;
    session = null;
    try {
      await current.close?.();
    } catch {}
  }

  return { getSession, peekSession, close };
}

export function createBrowserTools({ manager } = {}) {
  if (!manager) throw new Error('createBrowserTools requires a manager');
  return [
    {
      name: 'browser_navigate',
      description: 'Navigate the browser to a URL using Chrome via CDP. Returns the page URL and title.',
      risk: 'network',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to navigate to (http, https, file, data, or about:blank).' },
        },
        required: ['url'],
      },
      async handler(args) {
        const session = await manager.getSession();
        const result = await session.goto(args.url);
        return { ok: true, url: result?.url, title: result?.title };
      },
    },
    {
      name: 'browser_snapshot',
      description: 'Take a DOM snapshot of the current page: visible text and interactive elements with refs. Call before acting; use refs for click/type.',
      risk: 'read',
      parameters: {
        type: 'object',
        properties: {
          maxText: { type: 'integer', minimum: 200, maximum: 20000, description: 'Maximum characters of visible text.' },
          maxElements: { type: 'integer', minimum: 1, maximum: 300, description: 'Maximum interactive elements to return.' },
        },
        required: [],
      },
      async handler(args) {
        const session = await manager.getSession();
        return session.snapshot(args);
      },
    },
    {
      name: 'browser_click',
      description: 'Click an element by selector, visible text, or snapshot ref (call browser_snapshot first). Uses JS click via CDP.',
      risk: 'write',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector for the element.' },
          text: { type: 'string', description: 'Visible text to match (case-insensitive).' },
          ref: { type: 'integer', minimum: 1, description: 'Ref from the latest browser_snapshot.' },
        },
        required: [],
      },
      async handler(args) {
        if (!args.selector && !args.text && (args.ref === undefined || args.ref === null)) {
          throw new Error('browser_click requires selector, text, or ref');
        }
        const session = await manager.getSession();
        return session.click(args);
      },
    },
    {
      name: 'browser_type',
      description: 'Type text into an input, textarea, or contenteditable element by selector or snapshot ref. Optionally clear first and submit the form.',
      risk: 'write',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to type.' },
          selector: { type: 'string', description: 'CSS selector for the element.' },
          ref: { type: 'integer', minimum: 1, description: 'Ref from the latest browser_snapshot.' },
          clear: { type: 'boolean', description: 'Clear existing value first (default true).' },
          submit: { type: 'boolean', description: 'Submit the form after typing.' },
        },
        required: ['text'],
      },
      async handler(args) {
        const session = await manager.getSession();
        return session.type(args);
      },
    },
    {
      name: 'browser_press',
      description: 'Press a key (Enter, Tab, Escape, Backspace, arrows, PageUp/PageDown, Home, End, or a single character) in the browser page.',
      risk: 'write',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Key name or single character.' },
        },
        required: ['key'],
      },
      async handler(args) {
        const session = await manager.getSession();
        return session.press(args.key);
      },
    },
    {
      name: 'browser_screenshot',
      description: 'Capture a PNG screenshot of the current page. Writes to path if given, otherwise a temp file. May capture page content.',
      risk: 'privacy',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional output file path.' },
        },
        required: [],
      },
      async handler(args) {
        const session = await manager.getSession();
        return session.screenshot(args);
      },
    },
    {
      name: 'browser_close',
      description: 'Close the browser session and clean up the temporary profile.',
      risk: 'write',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      async handler() {
        await manager.close();
        return { ok: true, closed: true };
      },
    },
  ];
}

export function registerBrowserTools({
  registry,
  config = {},
  env = process.env,
  platform = process.platform,
  manager = null,
  executablePath = null,
  connectionFactory = null,
  sessionFactory = null,
} = {}) {
  if (config?.browser?.enabled !== true) {
    return { enabled: false, registered: [] };
  }
  const activeManager = manager || createBrowserManager({
    config,
    env,
    platform,
    executablePath,
    connectionFactory,
    sessionFactory,
  });
  const tools = createBrowserTools({ manager: activeManager });
  const registered = [];
  for (const tool of tools) {
    registry.register(tool);
    registered.push(tool.name);
  }
  return { enabled: true, manager: activeManager, registered };
}
