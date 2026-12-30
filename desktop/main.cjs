'use strict';

// Electron main process for SPA (CommonJS because root package.json has "type": "module").
// Loads the ESM server/config modules via dynamic import().

const { app, BrowserWindow, Menu, Tray, globalShortcut, ipcMain, nativeImage, session, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IS_SMOKE = Boolean(process.env.SPA_SMOKE);
const ROOT_DIR = path.resolve(__dirname, '..');
const MIN_WIDTH = 420;
const MIN_HEIGHT = 560;

// Embedded 32x32 PNG tray icon (teal rounded badge with a white four-point spark).
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAoklEQVR42mNgQAMiO5b9pyVmwAdobTleR9DLcqyOoLflKI4YKMvhjhh1ACWada/sB+MBccDXv79RMF0dAPI1ugPIDQkGcoMdmwPIcQQDOZbjcwCpjmAgx3JCDiDFEQzUsJwSRzCQmtpJxRQ5AJ9vicWEQmJwO2DAo2BQJMJBkQ0HRUE0KIriQVEZDYrqeFA0SEbbhMOibzB4umaDonM6UN1zAAlbIisoIPXnAAAAAElFTkSuQmCC';

const DEFAULT_UI = {
  hotkey: 'CommandOrControl+Shift+Space',
  alwaysOnTop: true,
  hideOnBlur: true,
  showInDock: false,
  width: 620,
  height: 780
};

let server = null;
let serverUrl = '';

function syncDockVisibility() {
  if (process.platform !== 'darwin') return;
  if (ui?.showInDock) app.dock?.show?.();
  else app.dock?.hide?.();
}
let localOrigin = '';
let win = null;
let tray = null;
let pinned = false;
let isQuitting = false;
let ui = { ...DEFAULT_UI };
let hotkey = DEFAULT_UI.hotkey;
let version = '';
let cleanupPromise = null;
let smokeReady = false;
let smokeTimer = null;
let smokeBackstop = null;
let booted = false;

function log(...args) {
  console.log('[spa:desktop]', ...args);
}

function warn(...args) {
  console.warn('[spa:desktop]', ...args);
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      warn(`${label} timed out after ${ms}ms`);
      resolve(undefined);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function sanitizeUI(config) {
  const src = config && typeof config === 'object'
    ? (config.ui && typeof config.ui === 'object' ? config.ui : config)
    : {};
  const result = { ...DEFAULT_UI };
  if (typeof src.hotkey === 'string' && src.hotkey.trim()) result.hotkey = src.hotkey.trim();
  if (typeof src.alwaysOnTop === 'boolean') result.alwaysOnTop = src.alwaysOnTop;
  if (typeof src.hideOnBlur === 'boolean') result.hideOnBlur = src.hideOnBlur;
  if (typeof src.showInDock === 'boolean') result.showInDock = src.showInDock;
  for (const [key, min] of [['width', MIN_WIDTH], ['height', MIN_HEIGHT]]) {
    const value = Number(src[key]);
    if (Number.isFinite(value) && value >= min && value <= 4096) result[key] = Math.round(value);
  }
  return result;
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string') return pkg.version;
  } catch (error) {
    warn('could not read package version:', error?.message || error);
  }
  return app.getVersion?.() || '0.1.0';
}

async function loadConfigAndHome() {
  let home = process.env.SPA_HOME || path.join(os.homedir(), '.spa');
  let config = null;
  try {
    const mod = await import('../src/config.js');
    if (typeof mod.resolveHome === 'function') {
      try {
        const resolved = mod.resolveHome(process.env);
        if (typeof resolved === 'string' && resolved.trim()) home = resolved.trim();
      } catch (error) {
        warn('resolveHome failed:', error?.message || error);
      }
    }
    if (typeof mod.ensureHome === 'function') {
      try {
        await mod.ensureHome(home);
      } catch (error) {
        warn('ensureHome failed:', error?.message || error);
      }
    }
    if (typeof mod.loadConfig === 'function') {
      try {
        config = await mod.loadConfig({ home });
      } catch (error) {
        warn('loadConfig failed:', error?.message || error);
      }
    }
  } catch (error) {
    warn('config module unavailable, using defaults:', error?.message || error);
  }
  const effectiveHome = (config && typeof config.home === 'string' && config.home) || home;
  return { home: effectiveHome, ui: sanitizeUI(config), version: config?.version };
}

async function startLocalServer(home) {
  const mod = await import('../src/server/index.js');
  const startServer = mod.startServer || mod.default?.startServer;
  if (typeof startServer !== 'function') {
    throw new Error('src/server/index.js does not export startServer');
  }
  const result = await startServer({ home, host: '127.0.0.1', port: 0, silent: true });
  if (!result || typeof result.url !== 'string' || !result.url) {
    throw new Error('startServer did not return a url');
  }
  server = result;
  serverUrl = result.url.replace(/\/+$/, '');
  localOrigin = new URL(serverUrl).origin;
  return serverUrl;
}

function isLocalUrl(target) {
  try {
    const parsed = new URL(target);
    return parsed.origin === localOrigin && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
  } catch {
    return false;
  }
}

function openExternalSafe(target) {
  if (typeof target !== 'string' || !/^https?:\/\//i.test(target)) return;
  shell.openExternal(target).catch((error) => warn('openExternal failed:', error?.message || error));
}

function hideWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) win.hide();
}

function showWindow() {
  if (!win || win.isDestroyed()) {
    if (serverUrl) createWindow();
    return;
  }
  if (!win.isVisible()) win.show();
  win.focus();
}

function toggleWindow() {
  if (!win || win.isDestroyed()) {
    showWindow();
    return;
  }
  if (win.isVisible()) hideWindow();
  else showWindow();
}

function togglePin() {
  pinned = !pinned;
  if (win && !win.isDestroyed()) {
    win.setAlwaysOnTop(pinned || ui.alwaysOnTop);
    if (process.platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(pinned, { visibleOnFullScreen: pinned });
    }
  }
  return pinned;
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: '显示 / 隐藏 SPA', click: () => toggleWindow() },
    { label: `新会话 / 呼出 (${hotkey})`, click: () => showWindow() },
    { type: 'separator' },
    { label: '退出 SPA', click: () => quitApp() }
  ]);
}

function createTray() {
  try {
    const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
    if (icon.isEmpty()) throw new Error('tray icon is empty');
    tray = new Tray(icon);
    tray.setToolTip('SPA · 超级个人智能体');
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', () => toggleWindow());
    if (process.platform === 'darwin' && typeof tray.setIgnoreDoubleClickEvents === 'function') {
      tray.setIgnoreDoubleClickEvents(true);
    }
  } catch (error) {
    warn('tray unavailable:', error?.message || error);
    tray = null;
  }
}

function registerGlobalShortcut() {
  // Avoid grabbing a system-wide key during automated smoke runs.
  if (IS_SMOKE) return;
  try {
    const ok = globalShortcut.register(hotkey, () => toggleWindow());
    if (!ok) warn(`could not register global shortcut "${hotkey}" (already in use or unsupported)`);
  } catch (error) {
    warn(`global shortcut "${hotkey}" failed:`, error?.message || error);
  }
}

function setupSmokeHooks(browserWindow) {
  const wc = browserWindow.webContents;
  wc.once('did-finish-load', () => {
    if (smokeReady) return;
    smokeReady = true;
    if (smokeBackstop) clearTimeout(smokeBackstop);
    console.log('SPA_DESKTOP_READY ' + serverUrl);
    smokeTimer = setTimeout(() => {
      log('smoke run complete, quitting');
      app.quit();
    }, 1200);
  });
  wc.on('did-fail-load', (_event, code, description, validatedURL, isMainFrame) => {
    if (!isMainFrame || smokeReady) return;
    console.error(`[spa:desktop] smoke load failed (${code}): ${description} ${validatedURL}`);
    app.exit(1);
  });
  smokeBackstop = setTimeout(() => {
    if (smokeReady) return;
    console.error('[spa:desktop] smoke timed out waiting for did-finish-load');
    app.exit(1);
  }, 20000);
}

function createWindow() {
  win = new BrowserWindow({
    width: ui.width,
    height: ui.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    frame: false,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: ui.alwaysOnTop,
    backgroundColor: '#0b0f14',
    title: 'SPA',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    win.show();
    win.focus();
    syncDockVisibility();
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    openExternalSafe(target);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, target) => {
    if (isLocalUrl(target)) return;
    event.preventDefault();
    openExternalSafe(target);
  });

  win.on('blur', () => {
    if (isQuitting || IS_SMOKE) return;
    if (ui.hideOnBlur && !pinned) hideWindow();
  });

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      hideWindow();
    }
  });

  win.on('closed', () => {
    win = null;
  });

  if (IS_SMOKE) setupSmokeHooks(win);

  win.loadURL(`${serverUrl}/?desktop=1`).catch((error) => {
    console.error('[spa:desktop] loadURL failed:', error?.message || error);
    if (IS_SMOKE) app.exit(1);
  });
}

function isLocalServerUrl(target) {
  if (!serverUrl || !target) return false;
  try {
    return new URL(target).origin === new URL(serverUrl).origin;
  } catch {
    return false;
  }
}

// Only the bundled local SPA UI may request microphone access (voice input).
// Every other permission request is denied; no remote content can reach this handler.
function configurePermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl = details?.requestingUrl || webContents?.getURL?.() || '';
    callback(permission === 'media' && isLocalServerUrl(requestingUrl));
  });
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const origin = requestingOrigin || webContents?.getURL?.() || '';
    return permission === 'media' && isLocalServerUrl(origin);
  });
}

function registerIPC() {
  ipcMain.handle('spa:get-info', () => ({
    version,
    platform: process.platform,
    hotkey,
    alwaysOnTop: win && !win.isDestroyed() ? win.isAlwaysOnTop() : ui.alwaysOnTop
  }));
  ipcMain.on('spa:hide', () => hideWindow());
  ipcMain.handle('spa:toggle-pin', () => togglePin());
  ipcMain.on('spa:quit', () => quitApp());
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    try {
      globalShortcut.unregisterAll();
    } catch (error) {
      warn('globalShortcut.unregisterAll failed:', error?.message || error);
    }
    try {
      if (tray) {
        tray.destroy();
        tray = null;
      }
    } catch (error) {
      warn('tray.destroy failed:', error?.message || error);
    }
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch (error) {
      warn('window.destroy failed:', error?.message || error);
    }
    if (server) {
      const closing = server;
      server = null;
      try {
        await withTimeout(closing.close?.(), 3000, 'server.close');
      } catch (error) {
        console.error('[spa:desktop] server.close failed:', error?.message || error);
      }
    }
  })();
  return cleanupPromise;
}

function quitApp() {
  if (isQuitting) return;
  isQuitting = true;
  app.quit();
}

async function boot() {
  if (booted) return;
  booted = true;
  const loaded = await loadConfigAndHome();
  ui = loaded.ui;
  hotkey = ui.hotkey;
  version = loaded.version || readPackageVersion();
  registerIPC();
  await startLocalServer(loaded.home);
  configurePermissions();
  createWindow();
  createTray();
  registerGlobalShortcut();
  syncDockVisibility();
  log(`ready at ${serverUrl} (home: ${loaded.home})`);
}

// Single-instance lock is skipped in smoke mode so repeated smoke runs never block each other.
if (!IS_SMOKE) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    app.on('second-instance', () => showWindow());
  }
}

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('will-quit', (event) => {
  event.preventDefault();
  void cleanup().finally(() => app.exit(0));
});

app.on('window-all-closed', () => {
  // Tray application: closing the panel only hides it; exit goes through quitApp().
  if (isQuitting) app.quit();
});

app.on('activate', () => {
  if (IS_SMOKE) return;
  if (!win || win.isDestroyed()) {
    if (serverUrl) createWindow();
  } else {
    showWindow();
  }
});

app.whenReady().then(() => {
  if (isQuitting) return;
  boot().catch((error) => {
    console.error('[spa:desktop] startup failed:', error?.stack || error?.message || error);
    if (IS_SMOKE) app.exit(1);
    else app.quit();
  });
});
