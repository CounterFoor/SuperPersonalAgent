import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeError(message, code) {
  const err = new Error(message);
  if (code !== undefined) err.code = code;
  return err;
}

export class CdpConnection {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, connectTimeoutMs = 10000 } = {}) {
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this._nextId = 1;
    this._pending = new Map();
    this._handlers = new Map();
    this._socket = null;
    this._closed = false;
    this._connected = false;
    this._connectPromise = null;
  }

  get closed() {
    return this._closed;
  }

  get connected() {
    return this._connected;
  }

  _addListener(socket, event, handler) {
    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener(event, handler);
    } else if (typeof socket.on === 'function') {
      socket.on(event, handler);
    }
  }

  async connect() {
    if (this._connected && this._socket) return this;
    if (this._connectPromise) return this._connectPromise;
    if (!this.WebSocketImpl) {
      throw makeError('WebSocket implementation is not available');
    }
    this._closed = false;
    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { this._socket?.close?.(); } catch {}
        reject(makeError(`WebSocket connection timed out after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      let socket;
      try {
        socket = new this.WebSocketImpl(this.url);
      } catch (err) {
        clearTimeout(timer);
        settled = true;
        reject(err);
        return;
      }
      this._socket = socket;

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._connected = true;
        resolve(this);
      };
      const onError = (event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._connected = false;
        const message = event?.message || event?.error?.message || 'WebSocket connection error';
        reject(makeError(message));
      };
      const onMessage = async (event) => {
        const data = event?.data !== undefined ? event.data : event;
        let text;
        try {
          if (typeof data === 'string') {
            text = data;
          } else if (data instanceof Blob) {
            text = await data.text();
          } else if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
            text = Buffer.from(data).toString('utf8');
          } else if (data && typeof data.text === 'function') {
            text = await data.text();
          } else {
            text = String(data);
          }
        } catch {
          return;
        }
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (msg && typeof msg.id === 'number' && this._pending.has(msg.id)) {
          const pending = this._pending.get(msg.id);
          this._pending.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.error) {
            const code = msg.error.code;
            const message = msg.error.message || (code !== undefined ? `CDP error ${code}` : 'CDP error');
            const err = makeError(message, code);
            pending.reject(err);
          } else {
            pending.resolve(msg.result);
          }
          return;
        }
        if (msg && typeof msg.method === 'string') {
          const handlers = this._handlers.get(msg.method);
          if (handlers) {
            const params = msg.params ?? {};
            const sessionId = msg.sessionId;
            for (const handler of [...handlers]) {
              try {
                handler(params, sessionId);
              } catch {}
            }
          }
        }
        // Unknown ids are ignored gracefully.
      };
      const onClose = () => {
        this._connected = false;
        this._closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeError('WebSocket connection closed'));
        }
        this._rejectPending(makeError('WebSocket connection closed'));
      };

      this._addListener(socket, 'open', onOpen);
      this._addListener(socket, 'error', onError);
      this._addListener(socket, 'message', onMessage);
      this._addListener(socket, 'close', onClose);

      if (socket.readyState === 1) {
        onOpen();
      }
    });
    try {
      await this._connectPromise;
    } finally {
      this._connectPromise = null;
    }
    return this;
  }

  _rejectPending(err) {
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pending.clear();
  }

  send(method, params = {}, { sessionId, timeoutMs = 30000 } = {}) {
    if (!this._socket) {
      return Promise.reject(makeError('WebSocket is not connected'));
    }
    const id = this._nextId++;
    const payload = { id, method, params, ...(sessionId ? { sessionId } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(makeError(`CDP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._socket.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  on(event, handler) {
    if (!this._handlers.has(event)) this._handlers.set(event, new Set());
    this._handlers.get(event).add(handler);
    return this;
  }

  off(event, handler) {
    const handlers = this._handlers.get(event);
    if (handlers) handlers.delete(handler);
    return this;
  }

  async close() {
    if (this._closed && this._pending.size === 0 && !this._socket) return;
    this._closed = true;
    this._connected = false;
    this._rejectPending(makeError('Connection closed'));
    const socket = this._socket;
    this._socket = null;
    if (socket) {
      try {
        if (typeof socket.close === 'function') socket.close();
      } catch {}
    }
  }
}

export function findChromeExecutable({ env = process.env, platform = process.platform, candidatePaths = null } = {}) {
  if (Array.isArray(candidatePaths)) {
    for (const candidate of candidatePaths) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  const envCandidates = [env?.SPA_CHROME_PATH, env?.CHROME_PATH].filter(Boolean);
  for (const candidate of envCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  if (platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  if (platform === 'linux') {
    const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
    const pathEnv = env?.PATH || '';
    const dirs = pathEnv.split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
  if (platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ];
    if (env?.LOCALAPPDATA) {
      candidates.push(path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  return null;
}

export class BrowserSession {
  constructor({
    executablePath,
    env = process.env,
    headless = true,
    userDataDir = null,
    chromeArgs = [],
    spawnImpl = spawn,
    connectionFactory = null,
    launchTimeoutMs = 20000,
  } = {}) {
    this.executablePath = executablePath;
    this.env = env;
    this.headless = headless;
    this.userDataDir = userDataDir;
    this.chromeArgs = chromeArgs;
    this.spawnImpl = spawnImpl;
    this.connectionFactory = connectionFactory;
    this.launchTimeoutMs = launchTimeoutMs;
    this.connection = null;
    this.sessionId = null;
    this.targetId = null;
    this.proc = null;
    this.launched = false;
    this.closed = false;
    this.ownedProfile = false;
    this._pageEnabled = false;
    this._lastSnapshot = null;
    this._stderr = '';
    this._procExited = false;
  }

  async launch({ url = 'about:blank' } = {}) {
    if (this.launched && this.connection) return this;
    if (!this.executablePath) {
      const err = makeError('Chrome executable not found. Set SPA_CHROME_PATH or install Chrome.', 'CHROME_NOT_FOUND');
      throw err;
    }
    if (!this.userDataDir) {
      this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-browser-'));
      this.ownedProfile = true;
    }
    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${this.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--disable-features=Translate,MediaRouter',
      '--metrics-recording-only',
      '--mute-audio',
      '--window-size=1280,900',
    ];
    if (this.headless) args.push('--headless=new');
    args.push(...this.chromeArgs);

    let proc;
    try {
      proc = this.spawnImpl(this.executablePath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: this.env,
      });
    } catch (err) {
      await this._cleanupOwnedProfile();
      throw err;
    }
    this.proc = proc;
    this._procExited = false;
    this._stderr = '';

    const wsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(makeError(`Timed out waiting for Chrome DevTools after ${this.launchTimeoutMs}ms. stderr: ${this._stderr}`));
      }, this.launchTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };

      if (proc.stderr && typeof proc.stderr.on === 'function') {
        proc.stderr.on('data', (chunk) => {
          this._stderr += chunk.toString();
          const match = this._stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (match) {
            finish(resolve, match[1].replace(/[\r\n]+$/, ''));
          }
        });
      }
      if (typeof proc.on === 'function') {
        proc.on('error', (err) => {
          finish(reject, makeError(`Failed to spawn Chrome: ${err.message}. stderr: ${this._stderr}`));
        });
        proc.on('exit', () => {
          this._procExited = true;
          finish(reject, makeError(`Chrome exited early. stderr: ${this._stderr}`));
        });
      }
    }).catch(async (err) => {
      await this._killProc();
      await this._cleanupOwnedProfile();
      throw err;
    });

    try {
      if (this.connectionFactory) {
        this.connection = await this.connectionFactory(wsUrl);
      } else {
        this.connection = new CdpConnection(wsUrl);
        await this.connection.connect();
      }
      const targetResult = await this.connection.send('Target.createTarget', { url: 'about:blank' });
      this.targetId = targetResult?.targetId;
      const attachResult = await this.connection.send('Target.attachToTarget', {
        targetId: this.targetId,
        flatten: true,
      });
      this.sessionId = attachResult?.sessionId;
      this.launched = true;
      this.closed = false;
      return this;
    } catch (err) {
      try { await this.connection?.close?.(); } catch {}
      this.connection = null;
      await this._killProc();
      await this._cleanupOwnedProfile();
      throw err;
    }
  }

  async _killProc() {
    const proc = this.proc;
    if (!proc) return;
    if (this._procExited || (proc.exitCode !== null && proc.exitCode !== undefined) || proc.signalCode) {
      return;
    }
    try { proc.kill('SIGTERM'); } catch {}
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (this._procExited || (proc.exitCode !== null && proc.exitCode !== undefined) || proc.signalCode) return;
      await delay(50);
    }
    if (!this._procExited && proc.exitCode === null && !proc.signalCode) {
      try { proc.kill('SIGKILL'); } catch {}
    }
  }

  async _cleanupOwnedProfile() {
    if (!this.ownedProfile || !this.userDataDir) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true });
        return;
      } catch (err) {
        if (err && (err.code === 'EBUSY' || err.code === 'ENOTEMPTY') && attempt < 2) {
          await delay(100);
          continue;
        }
        return;
      }
    }
  }

  sendPage(method, params = {}) {
    if (!this.connection) {
      return Promise.reject(makeError('Browser session is not launched'));
    }
    return this.connection.send(method, params, { sessionId: this.sessionId });
  }

  async goto(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw makeError(`Invalid URL: ${url}`);
    }
    const allowed = ['http:', 'https:', 'file:', 'data:'];
    if (allowed.includes(parsed.protocol)) {
      // ok
    } else if (parsed.protocol === 'about:' && url === 'about:blank') {
      // ok
    } else {
      throw makeError(`Unsupported URL protocol: ${parsed.protocol}`);
    }

    if (!this._pageEnabled) {
      await this.sendPage('Page.enable', {});
      this._pageEnabled = true;
    }

    const loadPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connection?.off?.('Page.loadEventFired', handler);
        reject(makeError('Timed out waiting for page load'));
      }, 15000);
      if (typeof timer.unref === 'function') timer.unref();
      const handler = (params, sessionId) => {
        if (sessionId && this.sessionId && sessionId !== this.sessionId) return;
        clearTimeout(timer);
        this.connection?.off?.('Page.loadEventFired', handler);
        resolve(params);
      };
      this.connection?.on?.('Page.loadEventFired', handler);
    });

    await this.sendPage('Page.navigate', { url });
    await loadPromise;

    for (let i = 0; i < 10; i++) {
      try {
        const state = await this.evaluate('document.readyState');
        if (state === 'complete') break;
      } catch {
        break;
      }
      await delay(100);
    }
    return this.info();
  }

  async info() {
    const result = await this.sendPage('Runtime.evaluate', {
      expression: '({url: location.href, title: document.title})',
      returnByValue: true,
    });
    return result?.result?.value;
  }

  async evaluate(expression) {
    const result = await this.sendPage('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      const details = result.exceptionDetails;
      const text = details.text || details.exception?.description || 'Evaluation failed';
      throw makeError(text);
    }
    if (result?.result?.type === 'exception') {
      const desc = result.result.description || 'Evaluation failed';
      throw makeError(desc);
    }
    return result?.result?.value;
  }

  async snapshot({ maxText = 4000, maxElements = 80 } = {}) {
    const expression = `(() => {
      const maxText = ${JSON.stringify(maxText)};
      const maxElements = ${JSON.stringify(maxElements)};
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = getComputedStyle(el);
        return cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const escapeCss = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
      const selectorFor = (el) => {
        if (el.id && document.querySelectorAll('#' + escapeCss(el.id)).length === 1) return '#' + escapeCss(el.id);
        const testid = el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test-id'));
        if (testid) {
          const attr = el.getAttribute('data-testid') ? 'data-testid' : 'data-test-id';
          if (document.querySelectorAll('[' + attr + '="' + testid + '"]').length === 1) return '[' + attr + '="' + testid + '"]';
        }
        const parts = [];
        let node = el;
        let depth = 0;
        while (node && node.nodeType === 1 && depth < 5) {
          let part = node.tagName.toLowerCase();
          const parent = node.parentNode;
          let idx = 1;
          let count = 0;
          if (parent) {
            let sib = parent.firstElementChild;
            while (sib) {
              if (sib.tagName === node.tagName) {
                count++;
                if (sib === node) idx = count;
              }
              sib = sib.nextElementSibling;
            }
          }
          if (count > 1) part += ':nth-of-type(' + idx + ')';
          parts.unshift(part);
          if (!node.parentElement || node.tagName === 'BODY' || node.tagName === 'HTML') break;
          node = node.parentElement;
          depth++;
        }
        return parts.join(' > ');
      };
      const textOf = (el) => {
        const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
        return t.slice(0, 120);
      };
      const bodyText = (document.body ? (document.body.innerText || '') : '').replace(/\\s+/g, ' ').trim().slice(0, maxText);
      const selectors = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"], [onclick]';
      const elements = [];
      const nodes = document.querySelectorAll(selectors);
      for (const el of nodes) {
        if (elements.length >= maxElements) break;
        if (!isVisible(el)) continue;
        const item = { ref: elements.length + 1, tag: el.tagName.toLowerCase(), text: textOf(el), selector: selectorFor(el) };
        if (el.type) item.type = el.type;
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && el.value !== undefined) item.value = String(el.value).slice(0, 80);
        if (el.href) item.href = String(el.href).slice(0, 200);
        elements.push(item);
      }
      return { url: location.href, title: document.title, text: bodyText, elements };
    })()`;
    const result = await this.evaluate(expression);
    this._lastSnapshot = result;
    return result;
  }

  _resolveRef(ref) {
    if (!this._lastSnapshot) {
      throw makeError('call snapshot first before using ref');
    }
    const found = this._lastSnapshot.elements?.find((el) => el.ref === ref);
    if (!found) throw makeError(`ref ${ref} not found in last snapshot`);
    return found.selector;
  }

  async click({ selector, text, ref } = {}) {
    if (!selector && !text && (ref === undefined || ref === null)) {
      throw makeError('click requires selector, text, or ref');
    }
    let effectiveSelector = selector;
    if (ref !== undefined && ref !== null) {
      effectiveSelector = this._resolveRef(ref);
    }
    const expression = `(() => {
      const selector = ${JSON.stringify(effectiveSelector || null)};
      const text = ${JSON.stringify(text || null)};
      let el = null;
      if (selector) el = document.querySelector(selector);
      else if (text) {
        const needle = text.toLowerCase();
        const nodes = document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"], [onclick]');
        for (const n of nodes) {
          const hay = ((n.innerText || n.textContent || '') + ' ' + (n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('placeholder') || '')).toLowerCase();
          if (hay.includes(needle)) { el = n; break; }
        }
      }
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return { tag: el.tagName.toLowerCase(), text: ((el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()).slice(0, 120), selector: selector || '' };
    })()`;
    const clicked = await this.evaluate(expression);
    if (!clicked) throw makeError('element not found');
    return { ok: true, clicked };
  }

  async type({ selector, text, ref, clear = true, submit = false } = {}) {
    if (typeof text !== 'string') throw makeError('type requires text');
    if (!selector && (ref === undefined || ref === null)) {
      throw makeError('type requires selector or ref');
    }
    let effectiveSelector = selector;
    if (ref !== undefined && ref !== null) {
      effectiveSelector = this._resolveRef(ref);
    }
    const expression = `(() => {
      const selector = ${JSON.stringify(effectiveSelector || null)};
      const text = ${JSON.stringify(text)};
      const clear = ${JSON.stringify(!!clear)};
      const submit = ${JSON.stringify(!!submit)};
      const el = selector ? document.querySelector(selector) : null;
      if (!el) return { error: 'not found' };
      const isContentEditable = el.isContentEditable || el.getAttribute('contenteditable') === 'true';
      const isInput = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
      if (!isInput && !isContentEditable) return { error: 'not editable' };
      el.focus();
      if (isContentEditable) {
        if (clear) el.textContent = '';
        el.textContent += text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        if (clear) {
          setter.call(el, '');
          el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        }
        setter.call(el, (el.value || '') + text);
        el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      let submitted = false;
      if (submit) {
        submitted = true;
        if (el.form && typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
        else {
          const btn = (el.form && el.form.querySelector('button[type="submit"], input[type="submit"]')) || document.querySelector('button[type="submit"], input[type="submit"]');
          if (btn) btn.click();
        }
      }
      return { ok: true, submitted };
    })()`;
    const result = await this.evaluate(expression);
    if (result?.error) throw makeError(result.error);
    return { ok: true, typed: text.length, submitted: !!result?.submitted };
  }

  async press(key) {
    if (!key || typeof key !== 'string') throw makeError('press requires a key');
    const map = {
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' },
      Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, text: '\t', unmodifiedText: '\t' },
      Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
      PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
      PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
      Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
      End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
      Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
      Insert: { key: 'Insert', code: 'Insert', windowsVirtualKeyCode: 45 },
      ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' },
      Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' },
    };
    let params;
    if (map[key]) {
      params = { ...map[key] };
    } else if (key.length === 1) {
      const code = /[a-zA-Z]/.test(key) ? `Key${key.toUpperCase()}` : /[0-9]/.test(key) ? `Digit${key}` : 'Unidentified';
      params = { key, code, windowsVirtualKeyCode: key.charCodeAt(0), text: key, unmodifiedText: key };
    } else {
      params = { key, code: 'Unidentified', windowsVirtualKeyCode: 0 };
    }
    await this.sendPage('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
    const upParams = { ...params };
    delete upParams.text;
    delete upParams.unmodifiedText;
    await this.sendPage('Input.dispatchKeyEvent', { type: 'keyUp', ...upParams });
    return { ok: true, key };
  }

  async waitFor({ selector, text, timeoutMs = 5000 } = {}) {
    const hasSelector = typeof selector === 'string' && selector.trim();
    const hasText = typeof text === 'string' && text.trim();
    if (!hasSelector && !hasText) throw makeError('wait requires selector or text');
    const limit = Math.min(60000, Math.max(100, Number.isFinite(Number(timeoutMs)) ? Math.round(Number(timeoutMs)) : 5000));
    const started = Date.now();
    const expression = hasSelector
      ? `(() => {
          const el = document.querySelector(${JSON.stringify(selector.trim())});
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
        })()`
      : `(() => {
          const hay = document.body ? (document.body.innerText || '') : '';
          return hay.toLowerCase().includes(${JSON.stringify(text.trim().toLowerCase())});
        })()`;
    while (Date.now() - started <= limit) {
      try {
        const found = await this.evaluate(expression);
        if (found) {
          return {
            ok: true,
            found: true,
            waitedMs: Date.now() - started,
            ...(hasSelector ? { selector: selector.trim() } : { text: text.trim() }),
          };
        }
      } catch {
        /* page may be navigating; retry until timeout */
      }
      await delay(100);
    }
    throw makeError(`wait timed out after ${limit}ms`);
  }

  async scroll({ direction = 'down', amount = 600, selector, ref } = {}) {
    const dir = String(direction || 'down').toLowerCase();
    if (!['up', 'down', 'left', 'right', 'top', 'bottom'].includes(dir)) {
      throw makeError(`scroll direction must be one of up, down, left, right, top, bottom`);
    }
    const amountNum = Math.min(50000, Math.max(1, Number.isFinite(Number(amount)) ? Math.round(Number(amount)) : 600));
    let effectiveSelector = selector || null;
    if (ref !== undefined && ref !== null) effectiveSelector = this._resolveRef(ref);
    const expression = `(() => {
      const selector = ${JSON.stringify(effectiveSelector)};
      const direction = ${JSON.stringify(dir)};
      const amount = ${amountNum};
      if (selector) {
        const el = document.querySelector(selector);
        if (!el) return { error: 'not found' };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        return { x: window.scrollX, y: window.scrollY, element: true };
      }
      if (direction === 'top') window.scrollTo(0, 0);
      else if (direction === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
      else if (direction === 'up') window.scrollBy(0, -amount);
      else if (direction === 'down') window.scrollBy(0, amount);
      else if (direction === 'left') window.scrollBy(-amount, 0);
      else window.scrollBy(amount, 0);
      return { x: window.scrollX, y: window.scrollY };
    })()`;
    const result = await this.evaluate(expression);
    if (result?.error) throw makeError(result.error);
    return { ok: true, direction: dir, x: Number(result?.x) || 0, y: Number(result?.y) || 0, ...(effectiveSelector ? { selector: effectiveSelector } : {}) };
  }

  async hover({ selector, text, ref } = {}) {
    if (!selector && !text && (ref === undefined || ref === null)) {
      throw makeError('hover requires selector, text, or ref');
    }
    let effectiveSelector = selector || null;
    if (ref !== undefined && ref !== null) effectiveSelector = this._resolveRef(ref);
    const expression = `(() => {
      const selector = ${JSON.stringify(effectiveSelector)};
      const text = ${JSON.stringify(text || null)};
      let el = null;
      if (selector) el = document.querySelector(selector);
      else if (text) {
        const needle = text.toLowerCase();
        const nodes = document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"], [onclick]');
        for (const n of nodes) {
          const hay = ((n.innerText || n.textContent || '') + ' ' + (n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('placeholder') || '')).toLowerCase();
          if (hay.includes(needle)) { el = n; break; }
        }
      }
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        tag: el.tagName.toLowerCase(),
        text: ((el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()).slice(0, 120),
        selector: selector || '',
      };
    })()`;
    const target = await this.evaluate(expression);
    if (!target) throw makeError('element not found');
    await this.sendPage('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Number(target.x) || 0,
      y: Number(target.y) || 0,
    });
    return { ok: true, hovered: { tag: target.tag, text: target.text, selector: target.selector } };
  }

  async select({ selector, ref, value, label, index } = {}) {
    if (!selector && (ref === undefined || ref === null)) {
      throw makeError('select requires selector or ref');
    }
    if (value === undefined && label === undefined && index === undefined) {
      throw makeError('select requires value, label, or index');
    }
    let effectiveSelector = selector || null;
    if (ref !== undefined && ref !== null) effectiveSelector = this._resolveRef(ref);
    const expression = `(() => {
      const selector = ${JSON.stringify(effectiveSelector)};
      const el = selector ? document.querySelector(selector) : null;
      if (!el) return { error: 'not found' };
      if (el.tagName !== 'SELECT') return { error: 'not a select element' };
      const options = Array.from(el.options);
      let idx = -1;
      const value = ${JSON.stringify(value ?? null)};
      const label = ${JSON.stringify(label ?? null)};
      const index = ${JSON.stringify(index ?? null)};
      if (index !== null) idx = Number(index);
      else if (value !== null) idx = options.findIndex((o) => o.value === String(value));
      else if (label !== null) {
        const needle = String(label).toLowerCase();
        idx = options.findIndex((o) => (o.textContent || '').toLowerCase().includes(needle));
      }
      if (!Number.isInteger(idx) || idx < 0 || idx >= options.length) return { error: 'option not found' };
      el.selectedIndex = idx;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { value: el.value, label: (options[idx].textContent || '').trim().slice(0, 120), index: idx };
    })()`;
    const result = await this.evaluate(expression);
    if (result?.error) throw makeError(result.error);
    return { ok: true, ...result };
  }

  async history(action = 'back') {
    const act = String(action || 'back').toLowerCase();
    if (!['back', 'forward', 'reload'].includes(act)) {
      throw makeError('history action must be back, forward, or reload');
    }
    if (act === 'reload') {
      await this.sendPage('Page.reload', { ignoreCache: false });
    } else {
      const history = await this.sendPage('Page.getNavigationHistory', {});
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const currentIndex = Number(history?.currentIndex);
      const targetIndex = act === 'back' ? currentIndex - 1 : currentIndex + 1;
      if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= entries.length) {
        return { ok: false, action: act, reason: 'no history entry in that direction' };
      }
      await this.sendPage('Page.navigateToHistoryEntry', { entryId: entries[targetIndex].id });
    }
    await delay(250);
    let info = { url: '', title: '' };
    try { info = await this.info(); } catch { /* navigation may still be settling */ }
    return { ok: true, action: act, url: info?.url || '', title: info?.title || '' };
  }

  async screenshot({ path: outPath = null } = {}) {
    if (outPath !== null && (typeof outPath !== 'string' || !outPath)) {
      throw makeError('screenshot path must be a non-empty string');
    }
    const result = await this.sendPage('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const data = result?.data;
    if (!data) throw makeError('screenshot returned no data');
    const finalPath = outPath || path.join(os.tmpdir(), `spa-browser-${process.pid}-${Date.now()}.png`);
    fs.writeFileSync(finalPath, Buffer.from(data, 'base64'));
    return { ok: true, path: finalPath };
  }

  async close() {
    if (this.closed && !this.launched && !this.connection && !this.proc) return;
    try {
      if (this.connection && typeof this.connection.close === 'function') {
        await this.connection.close();
      }
    } catch {}
    this.connection = null;
    await this._killProc();
    await this._cleanupOwnedProfile();
    this.launched = false;
    this.closed = true;
  }
}
