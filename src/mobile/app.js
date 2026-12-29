/*
 * SPA mobile PWA — client application (ES module, strict CSP: no inline script/style).
 * Runs in HarmonyOS / Android / iOS browsers. Talks E2EE over WebSocket (direct or relay).
 */

import {
  parseInvite, resolveWsUrl, ClientHandshake, SeqGuard, encryptFrame, decryptFrame,
  importAesGcmKey, generateSigningKeyPair, exportSpkiB64, exportSigningPrivateJwk,
  importSigningPrivateJwk, importSigningPublicKey, sha256, utf8Encode, bytesToBase64Url,
  HANDSHAKE_TIMEOUT_MS, MAX_HANDSHAKE_CHARS,
} from './protocol.js';
import { createMessageQueue } from './message-queue.js';

const LS_INVITE = 'spa.mobile.invite.v1';
const LS_DEVICE = 'spa.mobile.device.v1';
const LS_PINNED = 'spa.mobile.pinned.v1';
const LS_THEME = 'spa.mobile.theme.v1';
const MAX_FRAME_CHARS = 640000;
const HOST_TIMEOUT_MS = 60000;

const LABELS = {
  app: '应用', name: '名称', version: '版本', node: 'Node', platform: '平台', workspace: '工作区',
  host: '主机', hostname: '主机名', provider: '模型提供商', model: '模型', startedAt: '启动时间',
  uptimeMs: '运行时长(ms)', uptime: '运行时长', tools: '工具', skills: '技能', memory: '记忆', profile: '档案',
  mcp: 'MCP', sessions: '会话', tasks: '任务', pendingApprovals: '待审批', pid: '进程', cwd: '目录',
  total: '总数', pending: '待审批', rejected: '已拒绝', byKind: '按类型', profileEntries: '档案条目',
  runs: '运行次数', tokens: 'Tokens', inputTokens: '输入 Tokens', outputTokens: '输出 Tokens',
  toolCalls: '工具调用', approvals: '审批', errors: '错误', config: '配置', status: '状态',
};

const state = {
  view: 'home',
  moreSection: 'profile',
  theme: 'auto',
  device: { keyPair: null, pub: null, fingerprint: '' },
  invite: null,
  pinned: null,
  securityWarning: '',
  awaitingTabs: [],
  conn: {
    ws: null,
    client: null,
    state: 'idle',
    sessionId: null,
    endpoint: null,
    mode: null,
    hostPub: null,
    keys: null,
    manualClose: true,
    isReconnect: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    handshakeTimer: null,
    c2hSeq: 0,
    seqGuard: null,
    pending: new Map(),
    nextId: 1,
    waiter: null,
    recvChain: Promise.resolve(),
    sendChain: Promise.resolve(),
  },
  tabs: [],
  activeTabId: null,
  tabSeq: 0,
  sessions: [],
  sessionsLoaded: false,
  home: null,
  tasks: [],
  selectedTaskId: null,
  selectedTask: null,
  memories: { items: [], nextCursor: null, loading: false },
  profile: [],
  audit: [],
  stats: null,
  tools: [],
  skills: [],
  jobs: [],
};

/* --------------------------------------------------------------- tiny helpers */

function $(id) {
  return document.getElementById(id);
}

function clear(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === '') continue;
    if (Array.isArray(child)) { appendChildren(node, child); continue; }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'selected' || key === 'open') node[key] = Boolean(value);
    else if (key === 'value') node.value = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  appendChildren(node, children);
  return node;
}

function protoErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function removeKey(key) {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

let toastTimer = null;
function toast(message, kind = '') {
  const node = $('toast');
  if (!node) return;
  node.textContent = message;
  node.className = 'toast' + (kind ? ' ' + kind : '');
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, kind === 'error' ? 3600 : 2300);
}

function pad2(n) { return String(n).padStart(2, '0'); }

function fmtTime(value) {
  if (value === null || value === undefined || value === '') return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const date = `${sameYear ? '' : d.getFullYear() + '-'}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

function pretty(value, maxLen = 4000) {
  if (value === null || value === undefined) return '';
  let text;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length < 200000) {
      try { text = JSON.stringify(JSON.parse(trimmed), null, 2); } catch { text = value; }
    } else {
      text = value;
    }
  } else {
    try { text = JSON.stringify(value, null, 2); } catch { text = String(value); }
  }
  if (text.length > maxLen) text = text.slice(0, maxLen) + '\n…（已截断）';
  return text;
}

function truncate(text, max = 80) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function labelOf(key) {
  return LABELS[key] ? `${LABELS[key]}` : String(key);
}

function statusClass(status) {
  const s = String(status || '').toLowerCase();
  if (['done', 'completed', 'finished', 'success', 'ready', 'ok', 'active', 'running_ok'].includes(s)) return 'ok';
  if (['failed', 'error', 'cancelled', 'canceled', 'aborted', 'rejected'].includes(s)) return 'danger';
  if (['running', 'in_progress', 'active_run', 'pending', 'queued', 'planning', 'paused', 'starting', 'waiting'].includes(s)) return 'warn';
  return 'neutral';
}

function isMethodNotFound(err) {
  const code = err && err.code;
  return code === -32601 || code === '-32601' || /method not found|-32601/i.test(String(err && err.message));
}

/* ------------------------------------------------------------------ theme */

function applyTheme(theme) {
  const t = ['auto', 'light', 'dark'].includes(theme) ? theme : 'auto';
  state.theme = t;
  document.documentElement.dataset.theme = t;
  saveJSON(LS_THEME, t);
  const effectiveDark = t === 'dark' || (t === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', effectiveDark ? '#0b1220' : '#f3f6fb');
  const btn = $('btn-theme');
  if (btn) btn.title = '主题：' + ({ auto: '跟随系统', light: '浅色', dark: '深色' }[t]);
}

function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(state.theme) + 1) % order.length];
  applyTheme(next);
  toast('主题：' + ({ auto: '跟随系统', light: '浅色', dark: '深色' }[next]));
}

/* ------------------------------------------------------- device identity */

async function updateDeviceFingerprint() {
  if (!state.device.pub) { state.device.fingerprint = ''; return; }
  const digest = await sha256(utf8Encode(state.device.pub));
  state.device.fingerprint = bytesToBase64Url(digest).slice(0, 20);
  const node = $('device-fingerprint');
  if (node) node.textContent = 'P-256 指纹：' + state.device.fingerprint + '（设备公钥已保存在本机浏览器）';
  renderConnDetail();
}

async function ensureDeviceKey(forceNew = false) {
  if (state.device.keyPair && !forceNew && state.device.pub) return state.device;
  if (!forceNew) {
    const saved = loadJSON(LS_DEVICE, null);
    if (saved && saved.jwk && saved.jwk.kty === 'EC' && saved.jwk.crv === 'P-256' && typeof saved.jwk.d === 'string') {
      try {
        const privateKey = await importSigningPrivateJwk(saved.jwk);
        let publicKey = null;
        let pub = typeof saved.pub === 'string' ? saved.pub : null;
        if (pub) {
          try { publicKey = await importSigningPublicKey(pub); } catch { publicKey = null; pub = null; }
        }
        if (!publicKey) {
          const pubJwk = { kty: 'EC', crv: 'P-256', x: saved.jwk.x, y: saved.jwk.y };
          publicKey = await crypto.subtle.importKey('jwk', pubJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
          pub = await exportSpkiB64(publicKey);
          saveJSON(LS_DEVICE, { ...saved, pub });
        }
        state.device = { keyPair: { publicKey, privateKey }, pub };
        await updateDeviceFingerprint();
        return state.device;
      } catch {
        /* corrupted key material: fall through and generate a fresh key */
      }
    }
  }
  const pair = await generateSigningKeyPair();
  const jwk = await exportSigningPrivateJwk(pair.privateKey);
  const pub = await exportSpkiB64(pair.publicKey);
  const stored = saveJSON(LS_DEVICE, { jwk, pub, createdAt: Date.now() });
  state.device = { keyPair: pair, pub, jwk };
  await updateDeviceFingerprint();
  if (!stored) toast('浏览器禁止本地存储：设备密钥仅本次会话有效', 'error');
  return state.device;
}

async function regenerateDeviceKey() {
  if (!window.confirm('重新生成设备密钥后，主机需要重新授权本设备（凭 PSK 或主机端批准）。继续？')) return;
  const wasReady = state.conn.state === 'ready';
  if (wasReady) disconnect({ manual: true, silent: true });
  await ensureDeviceKey(true);
  toast('已生成新的设备密钥');
  renderConnDetail();
}

/* ----------------------------------------------------------- connection state */

function setConnState(next) {
  state.conn.state = next;
  const badge = $('connection-status');
  const label = $('connection-label');
  const map = { idle: '未连接', connecting: '连接中', handshaking: '握手中', ready: '已连接', error: '连接失败', closed: '已断开' };
  if (badge) {
    badge.textContent = map[next] || next;
    badge.dataset.state = next;
  }
  if (label) {
    if (next === 'ready') label.textContent = (state.conn.mode === 'relay' ? '经中转' : '直连') + ' · 端到端加密';
    else if (next === 'connecting' || next === 'handshaking') label.textContent = state.conn.endpoint || '连接中…';
    else label.textContent = state.invite ? '已配对（未连接）' : '未配对';
  }
  renderConnDetail();
  updateComposerState();
}

function securityBanner(text) {
  state.securityWarning = text;
  const node = $('security-banner');
  if (node) {
    node.textContent = text;
    node.hidden = false;
  }
}

function hideSecurityBanner() {
  state.securityWarning = '';
  const node = $('security-banner');
  if (node) { node.hidden = true; node.textContent = ''; }
}

function rejectPending(err) {
  for (const [, p] of state.conn.pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  state.conn.pending.clear();
}

function rejectWaiter(err) {
  const w = state.conn.waiter;
  state.conn.waiter = null;
  if (w) w.reject(err);
}

function isFatalProtocolError(err) {
  if (!err) return false;
  if (err.fatal === true) return true;
  return [
    'HOST_KEY_MISMATCH', 'BAD_HOST_SIGNATURE', 'BAD_CHALLENGE', 'BAD_READY', 'BAD_MESSAGE',
    'BAD_HANDSHAKE', 'BAD_JSON', 'PROTOCOL_ERROR', 'AUTH_FAILED', 'HOST_ERROR', 'REPLAY', 'DECRYPT_FAILED',
  ].includes(err.code);
}

function handleConnectError(err) {
  const message = err && err.message ? err.message : String(err);
  const note = $('pair-message');
  if (note && state.view === 'pair') {
    note.textContent = message;
    note.className = 'notice error';
  }
  if (err && (err.code === 'HOST_KEY_MISMATCH' || err.code === 'BAD_HOST_SIGNATURE')) {
    securityBanner(message);
  }
  if (!state.conn.isReconnect || (err && (err.code === 'HOST_KEY_MISMATCH' || err.code === 'BAD_HOST_SIGNATURE'))) {
    toast(message, 'error');
  }
}

function scheduleReconnect() {
  if (state.conn.manualClose || !state.invite || state.securityWarning) return;
  const attempt = state.conn.reconnectAttempts++;
  if (attempt >= 8) {
    setConnState('error');
    return;
  }
  const delay = Math.min(10000, 500 * Math.pow(2, attempt));
  clearTimeout(state.conn.reconnectTimer);
  state.conn.reconnectTimer = setTimeout(() => {
    if (state.conn.manualClose || !state.invite || state.securityWarning) return;
    connect(state.invite, { reconnect: true }).catch(() => {});
  }, delay);
}

function failHandshake(ws, err) {
  if (state.conn.ws !== ws) return;
  clearTimeout(state.conn.handshakeTimer);
  const error = err instanceof Error ? err : new Error(String(err));
  if (isFatalProtocolError(error)) {
    state.conn.manualClose = true;
    if (error.code === 'HOST_KEY_MISMATCH' || error.code === 'BAD_HOST_SIGNATURE') {
      securityBanner(error.message);
    }
    setConnState('error');
  }
  rejectWaiter(error);
  handleConnectError(error);
  try { ws.close(); } catch { /* ignore */ }
}

function handleSocketClose(ws, event) {
  if (state.conn.ws !== ws) return;
  clearTimeout(state.conn.handshakeTimer);
  const wasState = state.conn.state;
  state.conn.ws = null;
  state.conn.keys = null;
  const err = new Error('连接已断开');
  rejectPending(err);
  rejectWaiter(err);
  if (state.conn.manualClose) {
    if (wasState !== 'error') setConnState('idle');
    return;
  }
  setConnState(wasState === 'ready' ? 'closed' : 'error');
  if (wasState === 'ready') toast('连接已断开，正在重连…', 'error');
  scheduleReconnect();
}

function protocolAbort(err) {
  const message = err && err.message ? err.message : '协议错误';
  if (err && err.code === 'REPLAY') securityBanner('安全警告：' + message + '，连接已断开。');
  state.conn.manualClose = true;
  const ws = state.conn.ws;
  state.conn.ws = null;
  state.conn.keys = null;
  rejectPending(err instanceof Error ? err : new Error(message));
  rejectWaiter(err instanceof Error ? err : new Error(message));
  if (ws) { try { ws.close(); } catch { /* ignore */ } }
  setConnState('error');
  toast('连接已断开：' + message, 'error');
}

async function connect(input, opts = {}) {
  let inv;
  if (input === undefined || input === null) {
    inv = state.invite;
    if (!inv) throw protoErr('NO_INVITE', '没有可用的配对邀请');
  } else {
    inv = parseInvite(input);
  }
  // Refuse a changed host key before touching the network.
  const pinned = loadJSON(LS_PINNED, null);
  let effectivePinned = null;
  if (pinned && pinned.room === inv.room) {
    if (pinned.hostPub !== inv.hostPub) {
      const err = protoErr('HOST_KEY_MISMATCH', '安全警告：主机公钥与已固定值不一致，已拒绝连接。请核实主机身份后“忘记配对”并重新配对。');
      securityBanner(err.message);
      handleConnectError(err);
      throw err;
    }
    effectivePinned = pinned.hostPub;
  }
  if (!state.device.keyPair || !state.device.pub) await ensureDeviceKey();
  const wsUrl = resolveWsUrl(inv, opts.url || null);
  const mode = inv.directUrl && wsUrl === inv.directUrl ? 'direct' : 'relay';

  // Tear down any previous socket without scheduling a reconnect.
  clearTimeout(state.conn.reconnectTimer);
  clearTimeout(state.conn.handshakeTimer);
  if (state.conn.ws) {
    const old = state.conn.ws;
    state.conn.ws = null;
    state.conn.manualClose = true;
    try { old.close(); } catch { /* ignore */ }
  }
  rejectPending(new Error('连接已重置'));
  rejectWaiter(new Error('连接已重置'));
  state.securityWarning = '';
  hideSecurityBanner();

  state.invite = inv;
  saveJSON(LS_INVITE, inv);
  state.conn.isReconnect = Boolean(opts.reconnect);
  if (!opts.reconnect) state.conn.reconnectAttempts = 0;
  state.conn.keys = null;
  state.conn.sessionId = null;
  state.conn.hostPub = null;
  state.conn.endpoint = wsUrl;
  state.conn.mode = mode;
  state.conn.pending = new Map();
  state.conn.nextId = 1;
  state.conn.c2hSeq = 0;
  state.conn.seqGuard = new SeqGuard(-1);
  state.conn.sendChain = Promise.resolve();
  state.conn.recvChain = Promise.resolve();
  state.conn.manualClose = false;
  let client;
  try {
    client = new ClientHandshake({ invite: inv, deviceKeyPair: state.device.keyPair, pinnedHostPub: effectivePinned });
  } catch (err) {
    state.conn.manualClose = true;
    handleConnectError(err);
    throw err;
  }
  state.conn.client = client;

  return new Promise((resolve, reject) => {
    state.conn.waiter = { resolve, reject };
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      state.conn.waiter = null;
      state.conn.manualClose = true;
      handleConnectError(err);
      reject(err);
      return;
    }
    state.conn.ws = ws;
    setConnState('connecting');
    state.conn.handshakeTimer = setTimeout(() => {
      if (state.conn.ws !== ws) return;
      failHandshake(ws, protoErr('HANDSHAKE_TIMEOUT', '与主机握手超时'));
    }, HANDSHAKE_TIMEOUT_MS);
    ws.onopen = () => {
      if (state.conn.ws !== ws) return;
      setConnState('handshaking');
      client.createHello().then((hello) => {
        if (state.conn.ws !== ws) return;
        if (ws.readyState === 1) ws.send(JSON.stringify(hello));
      }).catch((err) => failHandshake(ws, err));
    };
    ws.onmessage = (event) => {
      if (state.conn.ws !== ws) return;
      const raw = event.data;
      state.conn.recvChain = state.conn.recvChain
        .then(() => handleRawMessage(ws, raw))
        .catch((err) => protocolAbort(err));
    };
    ws.onerror = () => { /* a close event always follows; handled there */ };
    ws.onclose = (event) => handleSocketClose(ws, event);
  });
}

function disconnect(opts = {}) {
  const manual = opts.manual !== false;
  clearTimeout(state.conn.reconnectTimer);
  clearTimeout(state.conn.handshakeTimer);
  state.conn.manualClose = true;
  const ws = state.conn.ws;
  state.conn.ws = null;
  state.conn.keys = null;
  state.conn.client = null;
  state.conn.sessionId = null;
  const err = new Error(manual ? '已断开连接' : '连接已关闭');
  rejectPending(err);
  rejectWaiter(err);
  if (ws) { try { ws.close(); } catch { /* ignore */ } }
  setConnState('idle');
  renderChat();
  if (manual && !opts.silent) toast('已断开连接');
  return true;
}

async function handleRawMessage(ws, raw) {
  if (state.conn.ws !== ws) return;
  if (typeof raw !== 'string') {
    protocolAbort(protoErr('BAD_FRAME', '主机发来非文本帧'));
    return;
  }
  if (state.conn.state !== 'ready') {
    if (raw.length > MAX_HANDSHAKE_CHARS) {
      failHandshake(ws, protoErr('BAD_HANDSHAKE', '握手消息过大'));
      return;
    }
  } else if (raw.length > MAX_FRAME_CHARS) {
    protocolAbort(protoErr('FRAME_TOO_LARGE', '加密帧超过上限'));
    return;
  }
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    if (state.conn.state !== 'ready') {
      failHandshake(ws, protoErr('BAD_JSON', '握手消息不是合法 JSON'));
    } else {
      protocolAbort(protoErr('BAD_JSON', '收到非法 JSON 帧'));
    }
    return;
  }
  if (state.conn.state !== 'ready') {
    await handleHandshakeMessage(ws, msg);
    return;
  }
  if (msg && msg.t === 'enc') {
    await handleEncryptedFrame(msg);
    return;
  }
  protocolAbort(protoErr('PROTOCOL_ERROR', '加密通道建立后收到非加密消息'));
}

async function handleHandshakeMessage(ws, msg) {
  if (state.conn.ws !== ws) return;
  const client = state.conn.client;
  if (!client || !msg || typeof msg !== 'object') {
    failHandshake(ws, protoErr('BAD_MESSAGE', '握手消息无效'));
    return;
  }
  try {
    if (msg.t === 'challenge' && client.state === 'hello-sent') {
      const auth = await client.acceptChallenge(msg);
      if (state.conn.ws !== ws) return;
      ws.send(JSON.stringify(auth));
      return;
    }
    if (msg.t === 'ready' && client.state === 'auth-sent') {
      const sessionId = await client.acceptReady(msg);
      if (state.conn.ws !== ws) return;
      state.conn.keys = {
        c2h: await importAesGcmKey(client.keys.k_c2h),
        h2c: await importAesGcmKey(client.keys.k_h2c),
      };
      clearTimeout(state.conn.handshakeTimer);
      state.conn.sessionId = sessionId;
      state.conn.hostPub = client.expectedHostPub;
      // Pin the verified host key for future connections.
      state.pinned = { room: state.invite.room, hostPub: state.conn.hostPub, pinnedAt: Date.now() };
      saveJSON(LS_PINNED, state.pinned);
      state.conn.reconnectAttempts = 0;
      state.conn.isReconnect = false;
      const waiter = state.conn.waiter;
      state.conn.waiter = null;
      setConnState('ready');
      onReady();
      if (waiter) waiter.resolve({ sessionId, endpoint: state.conn.endpoint, mode: state.conn.mode, hostPub: state.conn.hostPub });
      return;
    }
    if (msg.t === 'error') {
      const err = protoErr(msg.code || 'HOST_ERROR', typeof msg.message === 'string' ? msg.message : '主机拒绝连接');
      err.fatal = true;
      failHandshake(ws, err);
      return;
    }
    failHandshake(ws, protoErr('BAD_MESSAGE', '握手阶段收到意外消息'));
  } catch (err) {
    failHandshake(ws, err);
  }
}

async function handleEncryptedFrame(msg) {
  try {
    if (!state.conn.seqGuard || !state.conn.keys) throw protoErr('BAD_STATE', '加密通道尚未就绪');
    state.conn.seqGuard.check(msg.seq);
    if (msg.d !== 'h2c') throw protoErr('BAD_DIRECTION', '收到方向错误的加密帧');
    const plain = await decryptFrame(state.conn.keys.h2c, msg, 'h2c');
    let obj;
    try {
      obj = JSON.parse(plain);
    } catch {
      throw protoErr('BAD_JSON', '解密后的负载不是 JSON');
    }
    dispatchIncoming(obj);
  } catch (err) {
    if (err && err.code === 'REPLAY') {
      securityBanner('安全警告：检测到重放或乱序帧（seq=' + msg.seq + '），连接已断开。');
    }
    protocolAbort(err);
  }
}

function dispatchIncoming(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
    const pending = state.conn.pending.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    state.conn.pending.delete(msg.id);
    if (msg.error) {
      const err = new Error((msg.error && msg.error.message) || '主机返回错误');
      err.code = msg.error && msg.error.code;
      pending.reject(err);
    } else {
      pending.resolve(msg.result);
    }
    return;
  }
  if (typeof msg.event === 'string') {
    try {
      handleServerEvent(msg);
    } catch (err) {
      console.warn('event handler failed', err);
    }
  }
}

function sendEncrypted(obj) {
  const job = async () => {
    const wsNow = state.conn.ws;
    const keysNow = state.conn.keys;
    if (state.conn.state !== 'ready' || !wsNow || wsNow.readyState !== 1 || !keysNow) {
      throw protoErr('NOT_CONNECTED', '未连接到主机');
    }
    const seq = state.conn.c2hSeq++;
    const frame = await encryptFrame(keysNow.c2h, 'c2h', seq, JSON.stringify(obj));
    if (state.conn.ws !== wsNow || wsNow.readyState !== 1) throw protoErr('NOT_CONNECTED', '连接已断开');
    wsNow.send(JSON.stringify(frame));
  };
  const chain = state.conn.sendChain.then(job, job);
  state.conn.sendChain = chain.catch(() => {});
  return chain;
}

function rpc(method, params = {}, opts = {}) {
  if (state.conn.state !== 'ready') {
    return Promise.reject(protoErr('NOT_CONNECTED', '未连接到主机'));
  }
  const id = state.conn.nextId++;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : HOST_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!state.conn.pending.has(id)) return;
      state.conn.pending.delete(id);
      reject(protoErr('TIMEOUT', `请求超时：${method}`));
    }, timeoutMs);
    state.conn.pending.set(id, { resolve, reject, timer, method });
    sendEncrypted({ id, method, params: params && typeof params === 'object' ? params : {} }).catch((err) => {
      const p = state.conn.pending.get(id);
      if (p) {
        clearTimeout(p.timer);
        state.conn.pending.delete(id);
        p.reject(err);
      }
    });
  });
}

function onReady() {
  hideSecurityBanner();
  toast('已通过端到端加密连接到主机', 'ok');
  ensureActiveTab();
  renderTabs();
  renderChat();
  updateComposerState();
  renderConnDetail();
  loadViewData(state.view, true);
}

function forgetPairing() {
  clearTimeout(state.conn.reconnectTimer);
  clearTimeout(state.conn.handshakeTimer);
  state.conn.manualClose = true;
  const ws = state.conn.ws;
  state.conn.ws = null;
  state.conn.keys = null;
  state.conn.client = null;
  state.conn.sessionId = null;
  const err = new Error('已忘记配对');
  rejectPending(err);
  rejectWaiter(err);
  if (ws) { try { ws.close(); } catch { /* ignore */ } }
  state.invite = null;
  state.pinned = null;
  removeKey(LS_INVITE);
  removeKey(LS_PINNED);
  state.tabs = [];
  state.activeTabId = null;
  state.awaitingTabs = [];
  state.sessions = [];
  state.sessionsLoaded = false;
  state.home = null;
  state.tasks = [];
  state.selectedTask = null;
  state.selectedTaskId = null;
  state.memories = { items: [], nextCursor: null, loading: false };
  state.profile = [];
  state.audit = [];
  state.stats = null;
  state.tools = [];
  state.skills = [];
  state.jobs = [];
  state.securityWarning = '';
  hideSecurityBanner();
  ensureActiveTab();
  setConnState('idle');
  renderTabs();
  renderChat();
  renderMemories();
  renderTasks();
  renderHome();
  switchView('pair');
  toast('已忘记配对与固定公钥');
}

/* --------------------------------------------------------- chat tabs & runs */

function newTab(partial = {}) {
  return {
    id: 't' + (++state.tabSeq),
    title: partial.title || '新对话',
    sessionId: partial.sessionId || null,
    runId: null,
    streaming: false,
    runStatus: 'idle',
    messages: [],
    loaded: false,
    awaitingRunId: false,
    usage: null,
    doneSeen: false,
    queue: createMessageQueue(),
    createdAt: Date.now(),
  };
}

function activeTab() {
  return state.tabs.find((t) => t.id === state.activeTabId) || state.tabs[0] || null;
}

function ensureActiveTab() {
  if (!state.tabs.length) state.tabs.push(newTab());
  if (!state.activeTabId || !state.tabs.some((t) => t.id === state.activeTabId)) state.activeTabId = state.tabs[0].id;
  return activeTab();
}

function findTabForRun(runId) {
  const existing = state.tabs.find((t) => t.runId === runId);
  if (existing) return existing;
  while (state.awaitingTabs.length) {
    const id = state.awaitingTabs.shift();
    const cand = state.tabs.find((t) => t.id === id);
    if (cand && cand.awaitingRunId) {
      cand.runId = runId;
      cand.awaitingRunId = false;
      return cand;
    }
  }
  return null;
}

function closeStreamingText(tab) {
  for (const m of tab.messages) {
    if (m.streaming) m.streaming = false;
  }
  const box = $('chat-messages');
  if (box) box.querySelectorAll('[data-streaming]').forEach((n) => n.removeAttribute('data-streaming'));
}

function applyChatEvent(tab, data) {
  const type = data.type || data.event || data.name || '';
  const p = data.data && typeof data.data === 'object' && !Array.isArray(data.data)
    ? { ...data, ...data.data }
    : data;
  if (data.sessionId && !tab.sessionId) tab.sessionId = data.sessionId;
  if (data.runId && !tab.runId) tab.runId = data.runId;
  switch (type) {
    case 'run_start':
      tab.streaming = true;
      tab.runStatus = 'running';
      tab.doneSeen = false;
      if (p.sessionId) tab.sessionId = p.sessionId;
      return 'structural';
    case 'text_delta': {
      const delta = p.delta !== undefined ? p.delta : (p.text !== undefined ? p.text : '');
      if (!delta) return 'stream';
      let last = tab.messages[tab.messages.length - 1];
      const fresh = !last || last.kind !== 'assistant' || !last.streaming;
      if (fresh) {
        last = { kind: 'assistant', text: '', streaming: true };
        tab.messages.push(last);
      }
      last.text += String(delta);
      if (!tab.streaming) { tab.streaming = true; tab.runStatus = 'running'; }
      return fresh ? 'structural' : 'stream';
    }
    case 'reasoning_delta': {
      const delta = p.delta !== undefined ? p.delta : (p.text !== undefined ? p.text : '');
      if (!delta) return 'stream';
      let last = tab.messages[tab.messages.length - 1];
      const fresh = !last || last.kind !== 'reasoning' || !last.streaming;
      if (fresh) {
        last = { kind: 'reasoning', text: '', streaming: true };
        tab.messages.push(last);
      }
      last.text += String(delta);
      return fresh ? 'structural' : 'stream';
    }
    case 'tool_call':
      closeStreamingText(tab);
      tab.messages.push({
        kind: 'tool',
        name: p.name || 'tool',
        arguments: p.arguments !== undefined ? p.arguments : p.args,
        callId: p.id || p.toolCallId || null,
      });
      return 'structural';
    case 'tool_result':
      closeStreamingText(tab);
      tab.messages.push({
        kind: 'toolresult',
        name: p.name || 'tool',
        ok: p.ok !== false && !p.error,
        output: p.output !== undefined ? p.output : p.result,
        error: p.error || null,
        durationMs: p.durationMs,
        callId: p.id || p.toolCallId || null,
      });
      return 'structural';
    case 'approval_request':
      tab.messages.push({
        kind: 'approval',
        approvalId: p.approvalId || p.id,
        tool: p.tool || p.name || 'tool',
        args: p.args !== undefined ? p.args : p.arguments,
        risk: p.risk || null,
        decision: null,
      });
      return 'structural';
    case 'usage':
      tab.usage = p;
      return 'structural';
    case 'done':
      tab.doneSeen = true;
      tab.streaming = false;
      closeStreamingText(tab);
      tab.runStatus = 'done';
      if (p.sessionId) tab.sessionId = p.sessionId;
      if (p.usage) tab.usage = p.usage;
      if (p.taskId || p.answer !== undefined || p.verification) {
        tab.messages.push({ kind: 'done', taskId: p.taskId || null, usage: p.usage || tab.usage || null, status: 'done' });
      }
      flushTabQueue(tab);
      return 'structural';
    case 'error':
      tab.streaming = false;
      closeStreamingText(tab);
      tab.runStatus = 'error';
      tab.messages.push({ kind: 'error', text: String(p.message || p.error || '未知错误') });
      return 'structural';
    case 'cancelled':
      tab.streaming = false;
      closeStreamingText(tab);
      tab.runStatus = 'cancelled';
      tab.messages.push({ kind: 'info', text: '运行已取消。' });
      flushTabQueue(tab);
      return 'structural';
    case 'session':
      if (p.session && p.session.id) {
        tab.sessionId = p.session.id;
        if (p.session.title && (tab.title === '新对话' || !tab.title)) tab.title = p.session.title;
      }
      return 'structural';
    default:
      return 'none';
  }
}

function finishRun(tab, data) {
  tab.streaming = false;
  closeStreamingText(tab);
  const status = String(data.status || '').toLowerCase();
  const isFail = Boolean(data.error) || ['error', 'failed', 'failure', 'aborted'].includes(status);
  tab.runStatus = isFail ? 'error' : 'done';
  if (data.usage) tab.usage = data.usage;
  if (isFail && data.error) {
    const text = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    tab.messages.push({ kind: 'error', text });
  }
  if (!tab.doneSeen && !isFail) {
    tab.messages.push({ kind: 'done', taskId: data.taskId || null, status: data.status || 'done', usage: data.usage || tab.usage || null });
  }
  tab.doneSeen = true;
}

function failRun(tab, error) {
  tab.streaming = false;
  closeStreamingText(tab);
  tab.runStatus = 'error';
  const text = typeof error === 'string' ? error : (error && error.message ? error.message : JSON.stringify(error));
  tab.messages.push({ kind: 'error', text: text || '运行失败' });
}

function handleServerEvent(msg) {
  const ev = msg.event;
  const data = msg.data && typeof msg.data === 'object' ? msg.data : {};
  if (ev === 'chat.event') {
    const runId = data.runId || data.run_id || null;
    let tab = runId ? findTabForRun(runId) : activeTab();
    if (!tab) {
      tab = newTab({ title: data.sessionId ? '运行' : '运行', sessionId: data.sessionId || null });
      tab.runId = runId;
      state.tabs.push(tab);
      state.activeTabId = state.activeTabId || tab.id;
    }
    const mode = applyChatEvent(tab, data);
    if (state.activeTabId === tab.id) {
      if (mode === 'stream') {
        updateStreamingNodes(tab);
        scrollChatToBottom(true);
      } else if (mode === 'structural') {
        renderChat();
      }
    }
    renderTabs();
    updateComposerState();
    return;
  }
  if (ev === 'run.finished') {
    const runId = data.runId || data.run_id || null;
    const tab = runId ? findTabForRun(runId) : activeTab();
    if (!tab) return;
    // A queued message may already be starting the next run on this tab; a late
    // terminal event for the finished run must not complete the new one.
    if (tab.awaitingRunId && runId && tab.runId === runId) return;
    finishRun(tab, data);
    if (tab.runStatus !== 'error') flushTabQueue(tab);
    if (state.view === 'chat') {
      if (state.activeTabId === tab.id) renderChat();
      const panel = $('sessions-panel');
      if (panel && !panel.hidden) refreshSessions().catch(() => {});
    }
    renderTabs();
    updateComposerState();
    if (state.view === 'tasks') refreshTasks().catch(() => {});
    return;
  }
  if (ev === 'run.error') {
    const runId = data.runId || data.run_id || null;
    const tab = runId ? findTabForRun(runId) : activeTab();
    if (!tab) return;
    if (tab.awaitingRunId && runId && tab.runId === runId) return;
    failRun(tab, data.error || data.message || '运行失败');
    if (state.view === 'chat' && state.activeTabId === tab.id) renderChat();
    renderTabs();
    updateComposerState();
    return;
  }
  if (ev === 'state.changed') {
    if (state.view === 'home') refreshHome().catch(() => {});
  }
}

/* ------------------------------------------------------------ chat render */

function scrollChatToBottom(force = false) {
  const box = $('chat-messages');
  if (!box) return;
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  if (force || near) box.scrollTop = box.scrollHeight;
}

function updateStreamingNodes(tab) {
  const box = $('chat-messages');
  if (!box) return;
  const lastAssistant = [...tab.messages].reverse().find((m) => m.kind === 'assistant' && m.streaming);
  const a = box.querySelector('[data-streaming="assistant"]');
  if (a && lastAssistant) a.textContent = lastAssistant.text;
  const lastReasoning = [...tab.messages].reverse().find((m) => m.kind === 'reasoning' && m.streaming);
  const r = box.querySelector('[data-streaming="reasoning"]');
  if (r && lastReasoning) r.textContent = lastReasoning.text;
}

function renderMessage(tab, m) {
  if (m.kind === 'user') {
    return el('div', { class: 'msg user' }, el('div', { class: 'bubble', text: m.text }));
  }
  if (m.kind === 'assistant') {
    const bubble = el('div', { class: 'bubble', text: m.text });
    if (m.streaming) bubble.dataset.streaming = 'assistant';
    return el('div', { class: 'msg assistant' }, bubble);
  }
  if (m.kind === 'reasoning') {
    const pre = el('pre', { text: m.text });
    if (m.streaming) pre.dataset.streaming = 'reasoning';
    return el('div', { class: 'msg reasoning' },
      el('details', { class: 'thinking', open: Boolean(m.streaming) },
        el('summary', { text: '思考过程' }),
        pre,
      ),
    );
  }
  if (m.kind === 'tool') {
    return el('div', { class: 'msg tool' },
      el('div', { class: 'tool-card' },
        el('div', { class: 'tool-card-head' }, el('span', { class: 'pill neutral', text: '工具调用' }), el('strong', { text: m.name })),
        el('pre', { text: pretty(m.arguments) }),
      ),
    );
  }
  if (m.kind === 'toolresult') {
    const ok = m.ok !== false && !m.error;
    const head = el('div', { class: 'tool-card-head' },
      el('span', { class: 'pill ' + (ok ? 'ok' : 'danger'), text: ok ? '结果' : '失败' }),
      el('strong', { text: m.name }),
    );
    if (m.durationMs !== undefined && m.durationMs !== null) head.append(el('span', { class: 'small muted', text: `${m.durationMs}ms` }));
    const body = m.error ? (typeof m.error === 'string' ? m.error : pretty(m.error)) : pretty(m.output);
    return el('div', { class: 'msg toolresult' },
      el('div', { class: 'tool-card toolresult ' + (ok ? 'ok' : 'fail') }, head, el('pre', { text: body || '（无输出）' })),
    );
  }
  if (m.kind === 'approval') {
    const decided = Boolean(m.decision);
    const card = el('div', { class: 'approval-card' + (decided ? ' decided' : '') },
      el('div', { class: 'tool-card-head' },
        el('span', { class: 'pill warn', text: decided ? (m.decision === 'approve' ? '已批准' : '已拒绝') : '需要批准' }),
        el('strong', { text: m.tool }),
        m.risk ? el('span', { class: 'pill danger', text: '风险 ' + m.risk }) : null,
      ),
      el('pre', { text: pretty(m.args) }),
    );
    if (!decided) {
      card.append(el('div', { class: 'item-actions' },
        el('button', { class: 'btn small primary', type: 'button', text: '批准', onclick: () => respondApproval(tab, m, 'approve') }),
        el('button', { class: 'btn small danger', type: 'button', text: '拒绝', onclick: () => respondApproval(tab, m, 'deny') }),
      ));
    }
    return el('div', { class: 'msg approval' }, card);
  }
  if (m.kind === 'usage') {
    return el('div', { class: 'msg usage' }, el('span', { class: 'msg-meta', text: 'tokens：输入 ' + (m.inputTokens ?? 0) + ' · 输出 ' + (m.outputTokens ?? 0) }));
  }
  if (m.kind === 'done') {
    let text = '运行完成';
    if (m.taskId) text += ' · 任务 ' + m.taskId;
    const u = m.usage;
    if (u && (u.inputTokens !== undefined || u.outputTokens !== undefined)) {
      text += ` · tokens ${u.inputTokens ?? 0}/${u.outputTokens ?? 0}`;
    }
    return el('div', { class: 'msg done' }, el('span', { class: 'msg-meta', text }));
  }
  if (m.kind === 'error') {
    return el('div', { class: 'msg error' }, el('div', { class: 'bubble', text: '错误：' + m.text }));
  }
  return el('div', { class: 'msg info' }, el('span', { class: 'msg-meta', text: m.text || '' }));
}

function renderChat() {
  const box = $('chat-messages');
  if (!box) return;
  const tab = activeTab();
  clear(box);
  if (!tab) return;
  if (!tab.messages.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '开始新的对话，或从“会话列表”打开历史会话。' : '尚未连接主机。' }));
  } else {
    for (const m of tab.messages) box.append(renderMessage(tab, m));
  }
  renderTabs();
  updateComposerState();
  scrollChatToBottom(true);
}

function renderTabs() {
  const box = $('run-tabs');
  if (!box) return;
  clear(box);
  for (const tab of state.tabs) {
    const dotClass = tab.streaming ? 'running' : (tab.runStatus === 'error' ? 'error' : (tab.runStatus === 'done' ? 'done' : ''));
    const active = tab.id === state.activeTabId;
    const tabEl = el('button', {
      class: 'run-tab' + (active ? ' active' : ''),
      type: 'button',
      role: 'tab',
      'aria-selected': active ? 'true' : 'false',
      onclick: () => switchTab(tab.id),
    },
      el('span', { class: 'tab-dot ' + dotClass }),
      el('span', { class: 'tab-title', text: tab.title || '新对话' }),
      el('span', {
        class: 'tab-close',
        role: 'button',
        'aria-label': '关闭标签',
        text: '×',
        onclick: (e) => { e.stopPropagation(); closeTab(tab.id); },
      }),
    );
    box.append(tabEl);
  }
}

function switchTab(id) {
  if (!state.tabs.some((t) => t.id === id)) return;
  state.activeTabId = id;
  renderTabs();
  renderChat();
}

async function closeTab(id) {
  const idx = state.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const tab = state.tabs[idx];
  if (tab.streaming && tab.runId) {
    if (!window.confirm('该标签仍在运行，关闭标签将取消远端运行。继续？')) return;
    rpc('runs.cancel', { runId: tab.runId }).catch(() => {});
  }
  state.tabs.splice(idx, 1);
  state.awaitingTabs = state.awaitingTabs.filter((tid) => tid !== id);
  if (state.activeTabId === id) {
    const next = state.tabs[Math.min(idx, state.tabs.length - 1)] || null;
    state.activeTabId = next ? next.id : null;
  }
  ensureActiveTab();
  renderTabs();
  renderChat();
}

function cancelActiveRun() {
  const tab = activeTab();
  if (!tab || !tab.runId) return;
  const runId = tab.runId;
  rpc('runs.cancel', { runId }).then(() => {
    toast('已请求取消运行');
  }).catch((err) => toast('取消失败：' + err.message, 'error'));
}

function autoResize(node) {
  if (!node) return;
  node.style.height = 'auto';
  const h = Math.min(node.scrollHeight || 40, 120);
  node.style.height = h + 'px';
}

function renderQueue() {
  const box = $('composer-queue');
  if (!box) return;
  const tab = activeTab();
  const items = tab && tab.queue ? tab.queue.list('') : [];
  box.hidden = items.length === 0;
  if (!items.length) {
    clear(box);
    return;
  }
  clear(box);
  const label = tab.streaming ? '排队中' : '待发送';
  box.append(el('span', { class: 'queue-label', text: `${label} · ${items.length}` }));
  for (const it of items) {
    box.append(el('span', { class: 'queue-chip', title: it.text },
      el('span', { class: 'queue-text', text: it.text }),
      el('button', {
        type: 'button', class: 'queue-remove', 'data-queue-remove': it.id,
        title: '移除这条排队消息', 'aria-label': '移除排队消息', text: '×',
      })));
  }
}

/** Send the next queued message for a tab once its current run has finished. */
function flushTabQueue(tab) {
  if (!tab || !tab.queue || tab.streaming || state.conn.state !== 'ready') return;
  const next = tab.queue.shift('');
  if (!next) return;
  if (state.activeTabId === tab.id) renderQueue();
  sendText(tab, next.text);
}

async function sendMessage() {
  const input = $('composer-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  if (state.conn.state !== 'ready') {
    toast('尚未连接主机，无法发送', 'error');
    return;
  }
  const tab = ensureActiveTab();
  if (tab.streaming) {
    tab.queue.enqueue('', text);
    input.value = '';
    autoResize(input);
    renderQueue();
    updateComposerState();
    return;
  }
  input.value = '';
  autoResize(input);
  await sendText(tab, text);
}

async function sendText(tab, text) {
  if (!tab || !text) return;
  tab.messages.push({ kind: 'user', text });
  tab.streaming = true;
  tab.doneSeen = false;
  tab.runStatus = 'running';
  tab.awaitingRunId = true;
  state.awaitingTabs.push(tab.id);
  if (state.activeTabId === tab.id) renderChat();
  renderTabs();
  updateComposerState();
  try {
    const params = { message: text };
    if (tab.sessionId) params.sessionId = tab.sessionId;
    const res = await rpc('chat.send', params);
    const runId = res && (res.runId || res.run_id || res.id);
    state.awaitingTabs = state.awaitingTabs.filter((tid) => tid !== tab.id);
    tab.awaitingRunId = false;
    if (runId && !tab.runId) tab.runId = runId;
    if (res && res.sessionId && !tab.sessionId) tab.sessionId = res.sessionId;
    renderTabs();
    updateComposerState();
  } catch (err) {
    state.awaitingTabs = state.awaitingTabs.filter((tid) => tid !== tab.id);
    tab.awaitingRunId = false;
    tab.streaming = false;
    tab.runStatus = 'error';
    tab.messages.push({ kind: 'error', text: '发送失败：' + err.message });
    if (state.activeTabId === tab.id) renderChat();
    renderTabs();
  }
}

async function respondApproval(tab, m, decision) {
  if (m.decision) return;
  try {
    const params = { approvalId: m.approvalId, decision };
    if (tab.runId) params.runId = tab.runId;
    await rpc('approvals.respond', params, { timeoutMs: 30000 });
    m.decision = decision;
    toast(decision === 'approve' ? '已批准' : '已拒绝', 'ok');
    if (state.activeTabId === tab.id) renderChat();
  } catch (err) {
    toast('提交审批失败：' + err.message, 'error');
  }
}

function updateComposerState() {
  const status = $('composer-status');
  const btnSend = $('btn-send');
  const btnStop = $('btn-stop');
  const input = $('composer-input');
  if (!status) return;
  const tab = activeTab();
  const ready = state.conn.state === 'ready';
  if (!ready) {
    const map = { connecting: '正在连接主机…', handshaking: '正在进行加密握手…', error: '连接失败，可到“更多 → 连接”重试' };
    status.textContent = state.invite ? (map[state.conn.state] || '未连接主机') : '未配对：请先粘贴配对邀请';
  } else {
    let text = '已加密连接';
    if (tab && tab.streaming) text = '生成中…' + (tab.runId ? ' · ' + tab.runId : '');
    else if (tab && tab.runStatus === 'done') text = '已完成';
    else if (tab && tab.runStatus === 'error') text = '运行失败';
    else if (tab && tab.runStatus === 'cancelled') text = '已取消';
    const queued = tab && tab.queue ? tab.queue.size : 0;
    if (queued) text += ` · 已排队 ${queued} 条`;
    if (tab && tab.usage) {
      const u = tab.usage;
      text += ` · tokens ${u.inputTokens ?? u.input_tokens ?? 0}/${u.outputTokens ?? u.output_tokens ?? 0}`;
    }
    status.textContent = text;
  }
  if (btnSend) btnSend.disabled = !ready;
  if (btnStop) btnStop.hidden = !(ready && tab && tab.streaming && tab.runId);
  if (input) {
    input.disabled = !ready;
    input.placeholder = !ready
      ? (state.invite ? '等待主机连接…' : '请先配对主机')
      : (tab && tab.streaming ? '可继续输入，发送后排队…' : '输入消息…');
  }
  renderQueue();
}

/* ------------------------------------------------------------- sessions */

async function refreshSessions() {
  if (state.conn.state !== 'ready') { renderSessions(); return; }
  try {
    const res = await rpc('sessions.list', {});
    const list = (res && (res.sessions || res.items)) || (Array.isArray(res) ? res : []);
    state.sessions = Array.isArray(list) ? list : [];
    state.sessionsLoaded = true;
    renderSessions();
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载会话失败：' + err.message, 'error');
  }
}

function renderSessions() {
  const box = $('sessions-list');
  if (!box) return;
  clear(box);
  if (!state.sessions.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无会话' : '连接后可查看会话' }));
    return;
  }
  for (const s of state.sessions) {
    const item = el('div', { class: 'item clickable', onclick: () => openSession(s.id, s.title) },
      el('div', { class: 'item-top' },
        el('div', { class: 'item-title', text: s.title || '未命名会话' }),
        el('button', {
          class: 'btn small ghost',
          type: 'button',
          text: '删除',
          onclick: (e) => { e.stopPropagation(); deleteSession(s.id, s.title); },
        }),
      ),
      el('div', { class: 'item-sub', text: ['更新于 ' + fmtTime(s.updatedAt || s.createdAt), s.model || null, s.id].filter(Boolean).join(' · ') }),
    );
    box.append(item);
  }
}

async function createSession() {
  if (state.conn.state !== 'ready') { toast('尚未连接主机', 'error'); return; }
  try {
    const res = await rpc('sessions.create', { title: '移动端会话' });
    const session = res && (res.session || res);
    if (session && session.id) {
      await openSession(session.id, session.title || '移动端会话');
      refreshSessions().catch(() => {});
    }
  } catch (err) {
    toast('创建会话失败：' + err.message, 'error');
  }
}

async function deleteSession(id, title) {
  if (!window.confirm(`删除会话“${title || id}”？此操作不可撤销。`)) return;
  try {
    await rpc('sessions.delete', { id });
    toast('会话已删除', 'ok');
    for (const tab of state.tabs) {
      if (tab.sessionId === id) {
        tab.sessionId = null;
        tab.messages.push({ kind: 'info', text: '该会话已在主机上删除。' });
      }
    }
    renderChat();
    await refreshSessions();
  } catch (err) {
    toast('删除失败：' + err.message, 'error');
  }
}

async function openSession(sessionId, title) {
  if (state.conn.state !== 'ready') { toast('尚未连接主机', 'error'); return; }
  let tab = activeTab();
  if (!tab || tab.messages.length > 0 || tab.sessionId || tab.streaming) {
    tab = newTab({ title: title || '会话', sessionId });
    state.tabs.push(tab);
  } else {
    tab.title = title || '会话';
    tab.sessionId = sessionId;
  }
  state.activeTabId = tab.id;
  const panel = $('sessions-panel');
  if (panel) panel.hidden = true;
  renderTabs();
  renderChat();
  await loadSessionInto(tab);
}

async function loadSessionInto(tab) {
  try {
    const res = await rpc('sessions.get', { id: tab.sessionId });
    const session = res && (res.session || res);
    const rawMsgs = (res && (res.messages || (res.session && res.session.messages))) || (session && session.messages) || [];
    tab.title = (session && session.title) || tab.title || '会话';
    tab.messages = [];
    for (const m of rawMsgs) {
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'user') {
        tab.messages.push({ kind: 'user', text: String(m.content ?? '') });
      } else if (m.role === 'assistant') {
        if (m.content) tab.messages.push({ kind: 'assistant', text: String(m.content) });
        if (Array.isArray(m.toolCalls)) {
          for (const tc of m.toolCalls) {
            const fn = tc.function || tc;
            tab.messages.push({ kind: 'tool', name: fn.name || 'tool', arguments: fn.arguments !== undefined ? fn.arguments : fn.args });
          }
        }
      } else if (m.role === 'tool') {
        tab.messages.push({ kind: 'toolresult', name: m.name || 'tool', ok: true, output: String(m.content ?? '') });
      }
    }
    tab.loaded = true;
    tab.runStatus = 'idle';
    renderTabs();
    if (state.activeTabId === tab.id) renderChat();
  } catch (err) {
    tab.messages.push({ kind: 'error', text: '加载会话失败：' + err.message });
    if (state.activeTabId === tab.id) renderChat();
  }
}

/* -------------------------------------------------------------- home */

function kv(k, v) {
  return el('div', { class: 'kv' }, el('span', { class: 'k', text: String(k) }), el('span', { class: 'v', text: String(v) }));
}

function connCard() {
  const c = state.conn;
  return el('div', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h3', { text: '连接' }),
      el('span', { class: 'pill ' + (c.state === 'ready' ? 'ok' : (c.state === 'error' ? 'danger' : 'neutral')), text: c.state === 'ready' ? '已加密' : c.state }),
    ),
    kv('模式', c.mode === 'direct' ? '直连（端到端加密）' : (c.mode === 'relay' ? '经中转（端到端加密）' : '—')),
    kv('端点', c.endpoint || '—'),
    kv('会话', c.sessionId || '—'),
    el('div', { class: 'row wrap' },
      el('button', { class: 'btn small', type: 'button', text: '刷新总览', onclick: () => refreshHome().then(() => toast('已刷新', 'ok')).catch((e) => toast('刷新失败：' + e.message, 'error')) }),
      el('button', { class: 'btn small ghost', type: 'button', text: '断开', onclick: () => disconnect() }),
    ),
  );
}

function renderHome() {
  const box = $('home-content');
  if (!box) return;
  clear(box);
  if (state.conn.state !== 'ready' && !state.home) {
    box.append(el('div', { class: 'card' },
      el('h3', { text: '尚未连接主机' }),
      el('p', { class: 'muted', text: state.invite ? '已保存配对信息，正在连接。若长时间未连上，请检查网络或到“更多 → 连接”重新握手。' : '请先粘贴主机生成的配对邀请，完成端到端加密握手。' }),
      el('button', { class: 'btn primary', type: 'button', text: state.invite ? '重新连接' : '去配对', onclick: () => { if (state.invite) connect(state.invite).catch(() => {}); else switchView('pair'); } }),
    ));
    return;
  }
  box.append(connCard());
  const st = state.home && typeof state.home === 'object' ? state.home : {};
  const handled = new Set(['tools', 'skills', 'profile', 'profiles', 'mcp', 'servers', 'memory', 'memories', 'sessions', 'jobs']);
  const overview = el('div', { class: 'card' }, el('h3', { text: '主机信息' }));
  let count = 0;
  for (const [k, v] of Object.entries(st)) {
    if (handled.has(k)) continue;
    count++;
    if (v === null || typeof v !== 'object') overview.append(kv(labelOf(k), fmtValue(v)));
    else if (Array.isArray(v)) overview.append(kv(labelOf(k), v.length + ' 项'));
    else {
      const flat = Object.entries(v).filter(([, x]) => x === null || typeof x !== 'object').map(([kk, x]) => `${kk}=${fmtValue(x)}`).join(' · ');
      overview.append(kv(labelOf(k), flat || pretty(v, 300)));
    }
  }
  if (!count) overview.append(el('p', { class: 'muted small', text: '主机未返回概览字段。' }));
  box.append(overview);

  // provider / model section if nested
  for (const key of ['llm', 'agent', 'config', 'modelInfo']) {
    const v = st[key];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const card = el('div', { class: 'card' }, el('h3', { text: labelOf(key) }));
      for (const [kk, vv] of Object.entries(v)) {
        if (kk === 'apiKey' || kk === 'token' || kk === 'secret' || kk === 'password') continue;
        card.append(kv(kk, vv === null || typeof vv !== 'object' ? fmtValue(vv) : pretty(vv, 300)));
      }
      box.append(card);
    }
  }

  const tools = st.tools;
  if (tools !== undefined) {
    const arr = Array.isArray(tools) ? tools : [];
    const card = el('div', { class: 'card' }, el('h3', { text: `工具（${arr.length}）` }));
    const tags = el('div', { class: 'tag-list' });
    for (const t of arr) {
      const name = typeof t === 'string' ? t : (t.name || 'tool');
      const risk = t && typeof t === 'object' && t.risk ? ' · ' + t.risk : '';
      tags.append(el('span', { class: 'pill neutral', text: name + risk }));
    }
    if (!arr.length) card.append(el('p', { class: 'muted small', text: '未返回工具列表' }));
    else card.append(tags);
    box.append(card);
  }

  const skills = st.skills;
  if (skills !== undefined) {
    const arr = Array.isArray(skills) ? skills : [];
    const card = el('div', { class: 'card' }, el('h3', { text: `技能（${arr.length}）` }));
    const tags = el('div', { class: 'tag-list' });
    for (const s of arr) tags.append(el('span', { class: 'pill neutral', text: typeof s === 'string' ? s : (s.name || 'skill') }));
    if (!arr.length) card.append(el('p', { class: 'muted small', text: '未返回技能列表' }));
    else card.append(tags);
    box.append(card);
  }

  const mem = st.memory || st.memories;
  if (mem !== undefined) {
    const card = el('div', { class: 'card' }, el('h3', { text: '记忆' }));
    if (mem && typeof mem === 'object' && !Array.isArray(mem)) {
      for (const [k, v] of Object.entries(mem)) {
        if (v === null || typeof v !== 'object') card.append(kv(labelOf(k), fmtValue(v)));
        else if (k === 'byKind' && v && typeof v === 'object') {
          const parts = Object.entries(v).map(([kk, vv]) => `${kk}: ${vv}`).join(' · ');
          card.append(kv('按类型', parts));
        } else card.append(kv(labelOf(k), pretty(v, 240)));
      }
    } else {
      card.append(kv('数量', Array.isArray(mem) ? mem.length : fmtValue(mem)));
    }
    box.append(card);
  }

  const profile = st.profile || st.profiles;
  if (profile !== undefined) {
    const card = el('div', { class: 'card' }, el('h3', { text: '档案' }));
    let entries = [];
    if (Array.isArray(profile)) entries = profile.map((p) => (p && typeof p === 'object' ? [p.key || p.id || '?', p.value ?? ''] : [String(p), '']));
    else if (profile && typeof profile === 'object') entries = Object.entries(profile);
    if (!entries.length) card.append(el('p', { class: 'muted small', text: '暂无档案条目' }));
    for (const [k, v] of entries) card.append(kv(k, truncate(fmtValue(v), 90)));
    box.append(card);
  }

  const mcp = st.mcp || st.servers;
  if (mcp !== undefined) {
    const card = el('div', { class: 'card' }, el('h3', { text: 'MCP' }));
    if (Array.isArray(mcp)) {
      if (!mcp.length) card.append(el('p', { class: 'muted small', text: '未配置 MCP 服务器' }));
      for (const s of mcp) {
        const name = typeof s === 'string' ? s : (s.name || s.id || 'server');
        const info = s && typeof s === 'object' ? [s.status, s.error ? String(s.error).slice(0, 80) : null, s.tools ? `${(s.tools || []).length} tools` : null].filter(Boolean).join(' · ') : '';
        card.append(kv(name, info || '—'));
      }
    } else if (mcp && typeof mcp === 'object') {
      for (const [k, v] of Object.entries(mcp)) {
        if (k === 'servers' && Array.isArray(v)) {
          for (const s of v) card.append(kv(s.name || s.id || 'server', [s.status, s.error].filter(Boolean).join(' · ') || '—'));
        } else if (v === null || typeof v !== 'object') card.append(kv(k, fmtValue(v)));
        else card.append(kv(k, pretty(v, 240)));
      }
    }
    box.append(card);
  }
}

async function refreshHome(silent = false) {
  if (state.conn.state !== 'ready') { renderHome(); return; }
  try {
    const res = await rpc('state.get', {});
    state.home = res && (res.state !== undefined ? res.state : res) || {};
    renderHome();
  } catch (err) {
    if (!silent && err.code !== 'NOT_CONNECTED') toast('加载总览失败：' + err.message, 'error');
    renderHome();
  }
}

/* ---------------------------------------------------------------- tasks */

async function refreshTasks() {
  if (state.conn.state !== 'ready') { renderTasks(); return; }
  try {
    const res = await rpc('tasks.list', { limit: 50 });
    const list = (res && (res.tasks || res.items)) || (Array.isArray(res) ? res : []);
    state.tasks = Array.isArray(list) ? list : [];
    renderTasks();
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载任务失败：' + err.message, 'error');
    renderTasks();
  }
}

function renderTasks() {
  const box = $('tasks-list');
  if (!box) return;
  clear(box);
  if (!state.tasks.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无任务，可在上方创建。' : '连接后可查看任务' }));
  } else {
    for (const t of state.tasks) {
      const id = t.id || t.taskId;
      const item = el('div', {
        class: 'item clickable' + (state.selectedTaskId === id ? ' active' : ''),
        onclick: () => openTask(id),
      },
        el('div', { class: 'item-top' },
          el('div', { class: 'item-title', text: truncate(t.goal || t.title || t.input || '（无目标）', 120) }),
          el('span', { class: 'pill ' + statusClass(t.status), text: t.status || '未知' }),
        ),
        el('div', { class: 'item-sub', text: ['创建 ' + fmtTime(t.createdAt), t.updatedAt ? '更新 ' + fmtTime(t.updatedAt) : null, Array.isArray(t.steps) ? t.steps.length + ' 步' : null, id].filter(Boolean).join(' · ') }),
      );
      box.append(item);
    }
  }
  renderTaskDetail();
}

function renderTaskDetail() {
  const box = $('task-detail');
  if (!box) return;
  clear(box);
  const task = state.selectedTask;
  if (!task) { box.hidden = true; return; }
  box.hidden = false;
  const id = task.id || task.taskId;
  const head = el('div', { class: 'card-head' },
    el('div', null,
      el('h3', { text: '任务详情' }),
      el('div', { class: 'small muted', text: id || '' }),
    ),
    el('div', { class: 'row' },
      el('span', { class: 'pill ' + statusClass(task.status), text: task.status || '未知' }),
      el('button', { class: 'btn small ghost', type: 'button', text: '关闭', onclick: () => { state.selectedTask = null; state.selectedTaskId = null; renderTasks(); } }),
    ),
  );
  box.append(head);
  box.append(kv('目标', task.goal || task.input || '—'));
  box.append(kv('创建时间', fmtTime(task.createdAt)));
  box.append(kv('更新时间', fmtTime(task.updatedAt)));
  if (task.finishedAt) box.append(kv('完成时间', fmtTime(task.finishedAt)));
  if (task.sessionId) box.append(kv('会话', task.sessionId));
  if (task.answer !== undefined && task.answer !== null && task.answer !== '') {
    box.append(el('div', { class: 'field-label', text: '结果' }));
    box.append(el('pre', { class: 'json', text: typeof task.answer === 'string' ? task.answer : pretty(task.answer) }));
  }
  if (task.error) {
    box.append(el('div', { class: 'field-label', text: '错误' }));
    box.append(el('pre', { class: 'json', text: typeof task.error === 'string' ? task.error : pretty(task.error) }));
  }
  if (task.verification) {
    box.append(el('div', { class: 'field-label', text: '核验' }));
    box.append(el('pre', { class: 'json', text: pretty(task.verification) }));
  }
  if (Array.isArray(task.steps) && task.steps.length) {
    box.append(el('div', { class: 'field-label', text: `步骤（${task.steps.length}）` }));
    box.append(el('pre', { class: 'json', text: pretty(task.steps, 3000) }));
  }
  if (task.evidence) {
    box.append(el('div', { class: 'field-label', text: '证据' }));
    box.append(el('pre', { class: 'json', text: pretty(task.evidence, 2000) }));
  }
  const actions = el('div', { class: 'row wrap' },
    el('button', { class: 'btn small primary', type: 'button', text: '恢复任务', onclick: () => resumeTask(id) }),
    el('button', { class: 'btn small', type: 'button', text: '刷新', onclick: () => openTask(id) }),
  );
  box.append(actions);
}

async function openTask(id) {
  if (!id) return;
  state.selectedTaskId = id;
  renderTasks();
  try {
    const res = await rpc('tasks.get', { id });
    const task = res && (res.task || res);
    state.selectedTask = task || null;
    renderTaskDetail();
  } catch (err) {
    toast('加载任务详情失败：' + err.message, 'error');
  }
}

async function resumeTask(id) {
  try {
    await rpc('tasks.resume', { id });
    toast('已请求恢复任务', 'ok');
    refreshTasks().catch(() => {});
    openTask(id);
  } catch (err) {
    toast('恢复任务失败：' + err.message, 'error');
  }
}

async function createTask(input) {
  if (state.conn.state !== 'ready') { toast('尚未连接主机', 'error'); return; }
  const goal = String(input || '').trim();
  if (!goal) { toast('请输入任务目标', 'error'); return; }
  const btn = $('btn-task-create');
  if (btn) btn.disabled = true;
  try {
    await rpc('tasks.create', { input: goal }, { timeoutMs: 120000 });
    const field = $('task-input');
    if (field) field.value = '';
    toast('任务已创建', 'ok');
    refreshTasks().catch(() => {});
  } catch (err) {
    toast('创建任务失败：' + err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---------------------------------------------------------------- memory */

async function loadMemories({ reset = false } = {}) {
  if (state.conn.state !== 'ready') { renderMemories(); return; }
  if (state.memories.loading) return;
  state.memories.loading = true;
  try {
    const params = { limit: 30 };
    const q = $('memory-search') ? $('memory-search').value.trim() : '';
    const kind = $('memory-kind-filter') ? $('memory-kind-filter').value : '';
    const status = $('memory-status-filter') ? $('memory-status-filter').value : '';
    if (q) params.q = q;
    if (kind) params.kind = kind;
    if (status) params.status = status;
    const prevCursor = state.memories.nextCursor;
    if (!reset && prevCursor) params.cursor = prevCursor;
    const res = await rpc('memories.list', params);
    const items = (res && (res.memories || res.items)) || (Array.isArray(res) ? res : []);
    if (reset) {
      state.memories.items = items.slice();
    } else {
      const seen = new Set(state.memories.items.map((m) => m.id));
      for (const it of items) if (it && !seen.has(it.id)) state.memories.items.push(it);
    }
    let next = (res && (res.nextCursor !== undefined ? res.nextCursor : res.next_cursor)) || null;
    if (!reset && next && next === prevCursor) next = null;
    state.memories.nextCursor = next;
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载记忆失败：' + err.message, 'error');
  } finally {
    state.memories.loading = false;
    renderMemories();
  }
}

function renderMemories() {
  const box = $('memories-list');
  const more = $('btn-memory-more');
  if (!box) return;
  clear(box);
  if (more) more.hidden = !state.memories.nextCursor;
  if (!state.memories.items.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无记忆' : '连接后可查看记忆' }));
    return;
  }
  for (const m of state.memories.items) {
    const badges = el('div', { class: 'badge-row' },
      el('span', { class: 'pill neutral', text: m.kind || 'fact' }),
      m.status ? el('span', { class: 'pill ' + (m.status === 'active' ? 'ok' : (m.status === 'pending' ? 'warn' : 'neutral')), text: m.status === 'pending' ? '待审批' : m.status }) : null,
      m.importance !== undefined && m.importance !== null ? el('span', { class: 'pill neutral', text: '重要度 ' + Number(m.importance).toFixed(2) }) : null,
    );
    const actions = el('div', { class: 'item-actions' });
    if (m.status === 'pending') {
      actions.append(
        el('button', { class: 'btn small primary', type: 'button', text: '批准', onclick: () => approveMemory(m.id) }),
        el('button', { class: 'btn small', type: 'button', text: '拒绝', onclick: () => rejectMemory(m.id) }),
      );
    }
    actions.append(el('button', { class: 'btn small ghost', type: 'button', text: '删除', onclick: () => deleteMemory(m.id) }));
    const item = el('div', { class: 'item' },
      el('div', { class: 'item-top' }, badges, el('span', { class: 'item-sub', text: fmtTime(m.createdAt) })),
      el('div', { class: 'item-content', text: m.content || '' }),
      m.source || m.sessionId ? el('div', { class: 'item-sub', text: [m.source, m.sessionId].filter(Boolean).join(' · ') }) : null,
      actions,
    );
    box.append(item);
  }
}

async function approveMemory(id) {
  try {
    await rpc('memories.approve', { id });
    toast('记忆已批准', 'ok');
    state.memories.nextCursor = null;
    await loadMemories({ reset: true });
  } catch (err) { toast('批准失败：' + err.message, 'error'); }
}

async function rejectMemory(id) {
  try {
    await rpc('memories.reject', { id, reason: 'rejected from mobile' });
    toast('记忆已拒绝', 'ok');
    state.memories.nextCursor = null;
    await loadMemories({ reset: true });
  } catch (err) { toast('拒绝失败：' + err.message, 'error'); }
}

async function deleteMemory(id) {
  if (!window.confirm('删除这条记忆？此操作不可撤销。')) return;
  try {
    await rpc('memories.delete', { id });
    toast('记忆已删除', 'ok');
    state.memories.nextCursor = null;
    await loadMemories({ reset: true });
  } catch (err) { toast('删除失败：' + err.message, 'error'); }
}

async function addMemory() {
  if (state.conn.state !== 'ready') { toast('尚未连接主机', 'error'); return; }
  const contentNode = $('memory-content');
  const content = contentNode ? contentNode.value.trim() : '';
  if (!content) { toast('请输入记忆内容', 'error'); return; }
  const kind = $('memory-kind') ? $('memory-kind').value : 'fact';
  const importance = $('memory-importance') ? Number($('memory-importance').value) : 0.5;
  try {
    await rpc('memories.add', { content, kind, importance });
    if (contentNode) contentNode.value = '';
    autoResize(contentNode);
    toast('记忆已保存', 'ok');
    state.memories.nextCursor = null;
    await loadMemories({ reset: true });
  } catch (err) { toast('保存记忆失败：' + err.message, 'error'); }
}

/* --------------------------------------------------------------- profile */

async function loadProfile() {
  if (state.conn.state !== 'ready') { renderProfile(); return; }
  try {
    const res = await rpc('profile.get', {});
    const p = res && res.profile !== undefined ? res.profile : res;
    let entries = [];
    if (Array.isArray(p)) entries = p;
    else if (res && Array.isArray(res.entries)) entries = res.entries;
    else if (p && Array.isArray(p.entries)) entries = p.entries;
    else if (p && typeof p === 'object') {
      entries = Object.entries(p)
        .filter(([, v]) => v === null || typeof v !== 'object')
        .map(([key, value]) => ({ key, value }));
    }
    state.profile = entries;
    renderProfile();
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载档案失败：' + err.message, 'error');
    renderProfile();
  }
}

function renderProfile() {
  const box = $('profile-list');
  if (!box) return;
  clear(box);
  if (!state.profile.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无档案条目' : '连接后可查看档案' }));
    return;
  }
  for (const entry of state.profile) {
    if (!entry || typeof entry !== 'object') continue;
    const key = entry.key ?? entry.id ?? '';
    const item = el('div', { class: 'item' },
      el('div', { class: 'item-top' },
        el('div', { class: 'badge-row' },
          el('strong', { text: String(key) }),
          entry.block ? el('span', { class: 'pill neutral', text: String(entry.block) }) : null,
          entry.importance !== undefined && entry.importance !== null ? el('span', { class: 'pill neutral', text: '重要度 ' + Number(entry.importance).toFixed(2) }) : null,
        ),
        entry.updatedAt ? el('span', { class: 'item-sub', text: fmtTime(entry.updatedAt) }) : null,
      ),
      el('div', { class: 'item-content', text: truncate(fmtValue(entry.value), 400) }),
      el('div', { class: 'item-actions' },
        el('button', { class: 'btn small', type: 'button', text: '编辑', onclick: () => editProfileEntry(entry) }),
        el('button', { class: 'btn small ghost', type: 'button', text: '删除', onclick: () => deleteProfileEntry(key) }),
      ),
    );
    box.append(item);
  }
}

function editProfileEntry(entry) {
  if ($('profile-key')) $('profile-key').value = entry.key ?? '';
  if ($('profile-value')) $('profile-value').value = truncate(fmtValue(entry.value), 100000);
  if ($('profile-block')) $('profile-block').value = entry.block || 'identity';
  if ($('profile-importance')) {
    const imp = Number(entry.importance);
    $('profile-importance').value = Number.isFinite(imp) ? String(imp) : '0.7';
    if ($('profile-importance-value')) $('profile-importance-value').textContent = Number($('profile-importance').value).toFixed(2);
  }
  const form = $('profile-form');
  if (form && form.scrollIntoView) form.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

async function saveProfileEntry() {
  if (state.conn.state !== 'ready') { toast('尚未连接主机', 'error'); return; }
  const key = $('profile-key') ? $('profile-key').value.trim() : '';
  const value = $('profile-value') ? $('profile-value').value.trim() : '';
  const block = $('profile-block') && $('profile-block').value.trim() ? $('profile-block').value.trim() : 'identity';
  const importance = $('profile-importance') ? Number($('profile-importance').value) : 0.7;
  if (!key) { toast('请输入档案键', 'error'); return; }
  if (!value) { toast('请输入档案值', 'error'); return; }
  try {
    await rpc('profile.set', { key, value, importance, block });
    toast('档案已保存', 'ok');
    await loadProfile();
  } catch (err) { toast('保存档案失败：' + err.message, 'error'); }
}

async function deleteProfileEntry(key) {
  if (!window.confirm(`删除档案项“${key}”？`)) return;
  try {
    await rpc('profile.delete', { key });
    toast('档案项已删除', 'ok');
    await loadProfile();
  } catch (err) { toast('删除失败：' + err.message, 'error'); }
}

/* ----------------------------------------------------------------- audit */

async function loadAudit() {
  if (state.conn.state !== 'ready') { renderAudit(); return; }
  try {
    const params = { limit: 60 };
    const type = $('audit-type') ? $('audit-type').value : '';
    if (type) params.type = type;
    const sinceVal = $('audit-since') ? $('audit-since').value : '';
    if (sinceVal) {
      const d = new Date(sinceVal);
      if (!Number.isNaN(d.getTime())) params.since = d.toISOString();
    }
    const res = await rpc('audit.list', params);
    const entries = (res && (res.entries || res.items)) || (Array.isArray(res) ? res : []);
    state.audit = Array.isArray(entries) ? entries : [];
    renderAudit();
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载审计失败：' + err.message, 'error');
    renderAudit();
  }
}

function renderAudit() {
  const box = $('audit-list');
  if (!box) return;
  clear(box);
  if (!state.audit.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无审计记录' : '连接后可查看审计' }));
    return;
  }
  for (const e of state.audit) {
    if (!e || typeof e !== 'object') continue;
    const item = el('div', { class: 'item audit-item' },
      el('div', { class: 'audit-head' },
        el('span', { class: 'pill neutral', text: e.type || 'event' }),
        el('span', { class: 'audit-time', text: fmtTime(e.createdAt || e.at || e.timestamp) }),
        e.sessionId ? el('span', { class: 'audit-time', text: '会话 ' + truncate(e.sessionId, 18) }) : null,
      ),
      el('pre', { class: 'json', text: pretty(e.data !== undefined ? e.data : e, 2500) }),
    );
    box.append(item);
  }
}

/* ----------------------------------------------------------------- stats */

async function loadStats() {
  if (state.conn.state !== 'ready') { renderStats(); return; }
  try {
    const res = await rpc('stats.get', {});
    state.stats = res && (res.stats !== undefined ? res.stats : res) || {};
    renderStats();
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载统计失败：' + err.message, 'error');
    renderStats();
  }
}

function renderStats() {
  const grid = $('stats-cards');
  const extra = $('stats-extra');
  if (!grid) return;
  clear(grid);
  if (extra) clear(extra);
  if (!state.stats || typeof state.stats !== 'object') {
    grid.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无统计数据' : '连接后可查看统计' }));
    return;
  }
  let count = 0;
  for (const [k, v] of Object.entries(state.stats)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      count++;
      grid.append(el('div', { class: 'stat' }, el('div', { class: 'num', text: String(v) }), el('div', { class: 'lbl', text: labelOf(k) })));
    } else if (v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'number')) {
      for (const [kk, vv] of Object.entries(v)) {
        count++;
        grid.append(el('div', { class: 'stat' }, el('div', { class: 'num', text: String(vv) }), el('div', { class: 'lbl', text: `${labelOf(k)} · ${labelOf(kk)}` })));
      }
    } else if (v !== null && typeof v === 'object') {
      if (extra) extra.append(el('div', { class: 'card' }, el('h3', { text: labelOf(k) }), el('pre', { class: 'json', text: pretty(v, 3000) })));
    }
  }
  if (!count) grid.append(el('div', { class: 'empty', text: '主机未返回数值统计' }));
}

/* ----------------------------------------------------------- tools/skills */

async function loadTools() {
  if (state.conn.state !== 'ready') { renderTools(); return; }
  try {
    const res = await rpc('tools.list', {});
    const list = (res && (res.tools || res.items)) || (Array.isArray(res) ? res : []);
    state.tools = Array.isArray(list) ? list : [];
    renderTools();
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载工具失败：' + err.message, 'error');
    renderTools();
  }
}

function renderTools() {
  const box = $('tools-list');
  if (!box) return;
  clear(box);
  if (!state.tools.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无工具' : '连接后可查看工具' }));
    return;
  }
  for (const t of state.tools) {
    if (typeof t === 'string') {
      box.append(el('div', { class: 'item' }, el('div', { class: 'item-title', text: t })));
      continue;
    }
    if (!t || typeof t !== 'object') continue;
    const risk = t.risk || t.riskLevel || null;
    const params = t.parameters && t.parameters.properties ? Object.keys(t.parameters.properties) : (t.params ? Object.keys(t.params) : []);
    const item = el('div', { class: 'item' },
      el('div', { class: 'item-top' },
        el('div', { class: 'item-title', text: t.name || 'tool' }),
        risk ? el('span', { class: 'pill ' + (risk === 'read' ? 'ok' : (risk === 'write' ? 'warn' : 'danger')), text: risk }) : null,
      ),
      t.description ? el('div', { class: 'item-sub', text: truncate(t.description, 240) }) : null,
      params.length ? el('div', { class: 'tag-list' }, ...params.map((p) => el('span', { class: 'pill neutral', text: p }))) : null,
    );
    box.append(item);
  }
}

async function loadSkills() {
  if (state.conn.state !== 'ready') { renderSkills(); return; }
  try {
    const res = await rpc('skills.list', {});
    const list = (res && (res.skills || res.items)) || (Array.isArray(res) ? res : []);
    state.skills = Array.isArray(list) ? list : [];
    renderSkills();
  } catch (err) {
    if (err.code !== 'NOT_CONNECTED') toast('加载技能失败：' + err.message, 'error');
    renderSkills();
  }
}

function renderSkills() {
  const box = $('skills-list');
  if (!box) return;
  clear(box);
  if (!state.skills.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无技能' : '连接后可查看技能' }));
    return;
  }
  for (const s of state.skills) {
    if (typeof s === 'string') {
      box.append(el('div', { class: 'item' }, el('div', { class: 'item-title', text: s })));
      continue;
    }
    if (!s || typeof s !== 'object') continue;
    const item = el('div', { class: 'item' },
      el('div', { class: 'item-top' },
        el('div', { class: 'item-title', text: s.name || 'skill' }),
        s.enabled !== undefined ? el('span', { class: 'pill ' + (s.enabled ? 'ok' : 'neutral'), text: s.enabled ? '已启用' : '已禁用' }) : null,
      ),
      s.description ? el('div', { class: 'item-sub', text: truncate(s.description, 260) }) : null,
      Array.isArray(s.tags) && s.tags.length ? el('div', { class: 'tag-list' }, ...s.tags.map((tag) => el('span', { class: 'pill neutral', text: String(tag) }))) : null,
    );
    box.append(item);
  }
}

/* ------------------------------------------------------------------ jobs */

async function loadJobs() {
  if (state.conn.state !== 'ready') { renderJobs(); return; }
  try {
    const res = await rpc('jobs.list', {});
    const list = (res && (res.jobs || res.items)) || (Array.isArray(res) ? res : []);
    state.jobs = Array.isArray(list) ? list : [];
    renderJobs();
  } catch (err) {
    if (isMethodNotFound(err)) {
      state.jobs = [];
      renderJobs('主机未提供 jobs RPC（method not found）');
      return;
    }
    if (err.code !== 'NOT_CONNECTED') toast('加载 Jobs 失败：' + err.message, 'error');
    renderJobs();
  }
}

function renderJobs(message = '') {
  const box = $('jobs-list');
  if (!box) return;
  clear(box);
  if (message) {
    box.append(el('div', { class: 'empty', text: message }));
    return;
  }
  if (!state.jobs.length) {
    box.append(el('div', { class: 'empty', text: state.conn.state === 'ready' ? '暂无后台任务' : '连接后可查看 Jobs' }));
    return;
  }
  for (const j of state.jobs) {
    if (!j || typeof j !== 'object') continue;
    const jobId = j.jobId || j.id || j.job_id || '';
    const item = el('div', { class: 'item' },
      el('div', { class: 'item-top' },
        el('div', { class: 'item-title', text: truncate(j.command || j.name || j.label || jobId, 80) }),
        el('span', { class: 'pill ' + statusClass(j.status || j.state), text: j.status || j.state || '未知' }),
      ),
      el('div', { class: 'item-sub', text: ['ID ' + jobId, j.startedAt ? '开始 ' + fmtTime(j.startedAt) : null, j.exitCode !== undefined && j.exitCode !== null ? 'exit ' + j.exitCode : null].filter(Boolean).join(' · ') }),
      el('div', { class: 'item-actions' },
        el('button', { class: 'btn small', type: 'button', text: '查看输出', onclick: () => viewJobOutput(jobId) }),
        el('button', { class: 'btn small danger', type: 'button', text: '终止', onclick: () => killJob(jobId) }),
      ),
    );
    box.append(item);
  }
}

async function viewJobOutput(jobId) {
  try {
    const res = await rpc('jobs.output', { jobId, lines: 200 });
    let text;
    if (typeof res === 'string') text = res;
    else if (res && typeof res === 'object') {
      const out = res.output !== undefined ? res.output : (res.stdout !== undefined ? res.stdout : res.text);
      const err = res.stderr;
      if (out !== undefined || err !== undefined) {
        text = [out, err].filter((x) => x !== undefined && x !== null && x !== '').map((x) => (typeof x === 'string' ? x : pretty(x))).join('\n--- stderr ---\n');
      } else {
        text = pretty(res);
      }
    } else {
      text = String(res ?? '');
    }
    const wrap = $('job-output-wrap');
    const title = $('job-output-title');
    const pre = $('job-output');
    if (title) title.textContent = '输出 · ' + jobId;
    if (pre) pre.textContent = text || '（无输出）';
    if (wrap) {
      wrap.hidden = false;
      if (wrap.scrollIntoView) wrap.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  } catch (err) {
    toast('读取输出失败：' + (isMethodNotFound(err) ? '主机不支持 jobs.output' : err.message), 'error');
  }
}

async function killJob(jobId) {
  if (!window.confirm(`终止后台任务 ${jobId}？`)) return;
  try {
    await rpc('jobs.kill', { jobId });
    toast('已请求终止 ' + jobId, 'ok');
    if ($('job-output-wrap')) $('job-output-wrap').hidden = true;
    refreshJobsAndList();
  } catch (err) {
    toast('终止失败：' + (isMethodNotFound(err) ? '主机不支持 jobs.kill' : err.message), 'error');
  }
}

function refreshJobsAndList() {
  loadJobs();
}

/* ---------------------------------------------------- more / connection UI */

function switchMore(section, force = false) {
  state.moreSection = section || 'profile';
  const tabs = document.querySelectorAll('#more-tabs .seg-btn');
  tabs.forEach((btn) => {
    const active = btn.dataset.more === state.moreSection;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('#view-more .more-panel').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== state.moreSection;
  });
  if (state.conn.state !== 'ready' && !force) {
    // still render empty states below
  }
  if (state.moreSection === 'profile') { renderProfile(); loadProfile(); }
  else if (state.moreSection === 'audit') { renderAudit(); loadAudit(); }
  else if (state.moreSection === 'stats') { renderStats(); loadStats(); }
  else if (state.moreSection === 'tools') { renderTools(); loadTools(); }
  else if (state.moreSection === 'skills') { renderSkills(); loadSkills(); }
  else if (state.moreSection === 'jobs') { renderJobs(); loadJobs(); }
  else if (state.moreSection === 'connection') { renderConnDetail(); }
}

function renderConnDetail() {
  const box = $('connection-detail');
  if (!box) return;
  if (!state.invite) {
    clear(box);
    box.append(el('p', { class: 'muted', text: '尚未配对任何主机。请粘贴主机生成的配对邀请。' }));
    return;
  }
  const c = state.conn;
  clear(box);
  box.append(
    kv('状态', c.state),
    kv('连接模式', c.mode === 'direct' ? '直连（端到端加密）' : (c.mode === 'relay' ? '经中转（端到端加密）' : '—')),
    kv('端点', c.endpoint || '—'),
    kv('房间', truncate(state.invite.room, 26)),
    kv('主机公钥（固定）', state.pinned ? truncate(state.pinned.hostPub, 40) : (state.invite.hostPub ? truncate(state.invite.hostPub, 40) + '（还未固定）' : '—')),
    kv('本次会话', c.sessionId || '—'),
    kv('设备公钥指纹', state.device.fingerprint || '—'),
    kv('协议', 'spa-e2ee-v1 · ECDH P-256 / ECDSA P-256 / HKDF-SHA256 / AES-256-GCM'),
  );
  if (state.securityWarning) {
    box.append(el('p', { class: 'notice error', text: state.securityWarning }));
  }
}

/* --------------------------------------------------------- view switching */

function loadViewData(view, force = false) {
  if (state.conn.state !== 'ready') return;
  if (view === 'home') refreshHome(true).catch(() => {});
  else if (view === 'chat') refreshSessions().catch(() => {});
  else if (view === 'tasks') refreshTasks().catch(() => {});
  else if (view === 'memory') {
    if (force || !state.memories.items.length) loadMemories({ reset: true }).catch(() => {});
  } else if (view === 'more') switchMore(state.moreSection, force);
}

function switchView(view) {
  const allowed = ['pair', 'home', 'chat', 'tasks', 'memory', 'more'];
  const target = allowed.includes(view) ? view : 'home';
  state.view = target;
  document.querySelectorAll('#main .view').forEach((sec) => {
    sec.hidden = sec.id !== 'view-' + target;
  });
  document.querySelectorAll('#bottom-nav .nav-btn').forEach((btn) => {
    const active = btn.dataset.view === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-current', active ? 'page' : 'false');
  });
  if (target === 'home') {
    renderHome();
    loadViewData('home', true);
  } else if (target === 'chat') {
    ensureActiveTab();
    renderTabs();
    renderChat();
    renderSessions();
    loadViewData('chat', true);
  } else if (target === 'tasks') {
    renderTasks();
    loadViewData('tasks', true);
  } else if (target === 'memory') {
    renderMemories();
    loadViewData('memory', false);
  } else if (target === 'more') {
    switchMore(state.moreSection);
  } else if (target === 'pair') {
    showPairNote('', false);
    updateDeviceFingerprint();
  }
}

function showPairNote(message, isError = true) {
  const note = $('pair-message');
  if (!note) return;
  note.textContent = message || '';
  note.className = 'notice' + (message ? (isError ? ' error' : ' ok') : '');
}

/* ------------------------------------------------------------ event wiring */

async function pairAndConnect() {
  const input = $('invite-input');
  const text = input ? input.value.trim() : '';
  if (!text) {
    showPairNote('请先粘贴配对邀请。');
    return;
  }
  let inv;
  try {
    inv = parseInvite(text);
  } catch (err) {
    showPairNote('邀请解析失败：' + err.message);
    return;
  }
  showPairNote('正在连接并执行加密握手…', false);
  const btn = $('btn-pair');
  if (btn) btn.disabled = true;
  try {
    await connect(inv);
    if (input) input.value = '';
    showPairNote('已连接并完成握手。', false);
    switchView('home');
  } catch (err) {
    showPairNote('连接失败：' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindEvents() {
  const themeBtn = $('btn-theme');
  if (themeBtn) themeBtn.addEventListener('click', cycleTheme);

  document.querySelectorAll('#bottom-nav .nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  if ($('btn-pair')) $('btn-pair').addEventListener('click', pairAndConnect);
  if ($('btn-pair-forget')) $('btn-pair-forget').addEventListener('click', () => {
    if (!state.invite && !state.pinned) { showPairNote('当前没有配对记录。'); return; }
    if (window.confirm('忘记当前配对与已固定的主机公钥？设备密钥会保留。')) forgetPairing();
  });
  if ($('btn-regen-device')) $('btn-regen-device').addEventListener('click', () => regenerateDeviceKey().catch((e) => toast(e.message, 'error')));

  if ($('btn-home-refresh')) $('btn-home-refresh').addEventListener('click', () => {
    refreshHome().then(() => toast('已刷新', 'ok')).catch((e) => toast('刷新失败：' + e.message, 'error'));
  });

  // chat
  if ($('btn-new-tab')) $('btn-new-tab').addEventListener('click', () => {
    const tab = newTab();
    state.tabs.push(tab);
    state.activeTabId = tab.id;
    renderTabs();
    renderChat();
    if ($('composer-input')) $('composer-input').focus();
  });
  if ($('btn-toggle-sessions')) $('btn-toggle-sessions').addEventListener('click', () => {
    const panel = $('sessions-panel');
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden) {
      renderSessions();
      refreshSessions().catch(() => {});
    }
  });
  if ($('btn-new-session')) $('btn-new-session').addEventListener('click', () => createSession());
  if ($('composer')) $('composer').addEventListener('submit', (e) => { e.preventDefault(); sendMessage(); });
  if ($('composer-input')) {
    const input = $('composer-input');
    input.addEventListener('input', () => autoResize(input));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendMessage();
      }
    });
  }
  if ($('btn-stop')) $('btn-stop').addEventListener('click', cancelActiveRun);
  if ($('composer-queue')) {
    $('composer-queue').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-queue-remove]');
      if (!btn) return;
      const tab = activeTab();
      if (!tab || !tab.queue) return;
      tab.queue.take(btn.dataset.queueRemove);
      renderQueue();
      updateComposerState();
    });
  }

  // tasks
  if ($('task-form')) $('task-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const field = $('task-input');
    createTask(field ? field.value : '');
  });
  if ($('btn-tasks-refresh')) $('btn-tasks-refresh').addEventListener('click', () => {
    refreshTasks().then(() => toast('已刷新', 'ok'));
  });

  // memory
  if ($('memory-search-form')) $('memory-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    state.memories.nextCursor = null;
    loadMemories({ reset: true });
  });
  if ($('memory-kind-filter')) $('memory-kind-filter').addEventListener('change', () => { state.memories.nextCursor = null; loadMemories({ reset: true }); });
  if ($('memory-status-filter')) $('memory-status-filter').addEventListener('change', () => { state.memories.nextCursor = null; loadMemories({ reset: true }); });
  if ($('btn-memory-refresh')) $('btn-memory-refresh').addEventListener('click', () => { state.memories.nextCursor = null; loadMemories({ reset: true }); });
  if ($('btn-memory-more')) $('btn-memory-more').addEventListener('click', () => loadMemories({ reset: false }));
  if ($('memory-add-form')) $('memory-add-form').addEventListener('submit', (e) => { e.preventDefault(); addMemory(); });
  if ($('memory-importance')) $('memory-importance').addEventListener('input', (e) => {
    if ($('memory-importance-value')) $('memory-importance-value').textContent = Number(e.target.value).toFixed(2);
  });

  // more tabs
  document.querySelectorAll('#more-tabs .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchMore(btn.dataset.more));
  });

  // profile
  if ($('btn-profile-refresh')) $('btn-profile-refresh').addEventListener('click', () => loadProfile());
  if ($('profile-form')) $('profile-form').addEventListener('submit', (e) => { e.preventDefault(); saveProfileEntry(); });
  if ($('profile-importance')) $('profile-importance').addEventListener('input', (e) => {
    if ($('profile-importance-value')) $('profile-importance-value').textContent = Number(e.target.value).toFixed(2);
  });

  // audit
  if ($('audit-filter-form')) $('audit-filter-form').addEventListener('submit', (e) => { e.preventDefault(); loadAudit(); });
  if ($('btn-audit-refresh')) $('btn-audit-refresh').addEventListener('click', () => loadAudit());

  // stats / tools / skills / jobs
  if ($('btn-stats-refresh')) $('btn-stats-refresh').addEventListener('click', () => loadStats());
  if ($('btn-tools-refresh')) $('btn-tools-refresh').addEventListener('click', () => loadTools());
  if ($('btn-skills-refresh')) $('btn-skills-refresh').addEventListener('click', () => loadSkills());
  if ($('btn-jobs-refresh')) $('btn-jobs-refresh').addEventListener('click', () => loadJobs());
  if ($('btn-job-output-close')) $('btn-job-output-close').addEventListener('click', () => {
    if ($('job-output-wrap')) $('job-output-wrap').hidden = true;
  });

  // connection panel
  if ($('btn-reconnect')) $('btn-reconnect').addEventListener('click', () => {
    if (!state.invite) { toast('还没有配对邀请', 'error'); switchView('pair'); return; }
    connect(state.invite).catch(() => {});
  });
  if ($('btn-disconnect')) $('btn-disconnect').addEventListener('click', () => disconnect({ manual: true }));
  if ($('btn-open-pair')) $('btn-open-pair').addEventListener('click', () => switchView('pair'));
  if ($('btn-forget-pairing')) $('btn-forget-pairing').addEventListener('click', () => {
    if (window.confirm('忘记当前配对与已固定的主机公钥？设备密钥会保留。')) forgetPairing();
  });

  window.addEventListener('online', () => {
    const b = $('offline-banner');
    if (b) b.hidden = true;
    if (state.invite && !state.securityWarning && ['idle', 'closed', 'error'].includes(state.conn.state)) {
      connect(state.invite, { reconnect: true }).catch(() => {});
    }
  });
  window.addEventListener('offline', () => {
    const b = $('offline-banner');
    if (b) b.hidden = false;
  });
  window.addEventListener('beforeunload', () => {
    state.conn.manualClose = true;
    if (state.conn.ws) { try { state.conn.ws.close(); } catch { /* ignore */ } }
  });
}

function registerServiceWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('service worker registration failed', err);
    });
  });
}

/* --------------------------------------------------------------- debug API */

const api = {
  parseInvite: (input) => parseInvite(input),
  connect: (input, opts) => connect(input, opts),
  rpc: (method, params, opts) => rpc(method, params, opts),
  disconnect: (opts) => disconnect(opts),
  switchView: (view) => switchView(view),
  getState: () => ({
    connection: state.conn.state,
    sessionId: state.conn.sessionId,
    endpoint: state.conn.endpoint,
    mode: state.conn.mode,
    view: state.view,
    room: state.invite ? state.invite.room : null,
    pinnedHostPub: state.pinned ? state.pinned.hostPub : null,
    securityWarning: state.securityWarning,
    deviceFingerprint: state.device.fingerprint,
    tabs: state.tabs.map((t) => ({ id: t.id, sessionId: t.sessionId, runId: t.runId, streaming: t.streaming, messages: t.messages.length })),
  }),
};

const SpaMobile = {
  version: '1.0.0',
  parseInvite: api.parseInvite,
  connect: api.connect,
  rpc: api.rpc,
  disconnect: api.disconnect,
  switchView: api.switchView,
  getState: api.getState,
};

if (typeof window !== 'undefined') window.SpaMobile = SpaMobile;

/* ------------------------------------------------------------------- boot */

async function boot() {
  bindEvents();
  applyTheme(loadJSON(LS_THEME, 'auto'));
  try {
    await ensureDeviceKey();
  } catch (err) {
    toast('设备密钥初始化失败：' + err.message, 'error');
  }
  const savedInvite = loadJSON(LS_INVITE, null);
  if (savedInvite) {
    try { state.invite = parseInvite(savedInvite); } catch { state.invite = null; }
  }
  const pinned = loadJSON(LS_PINNED, null);
  state.pinned = pinned && pinned.room && pinned.hostPub ? pinned : null;
  ensureActiveTab();
  if (state.invite) state.tabs[0].messages.push({ kind: 'info', text: '正在连接主机并执行端到端加密握手…' });
  setConnState('idle');
  renderTabs();
  renderChat();
  renderMemories();
  renderTasks();
  renderHome();
  renderConnDetail();
  registerServiceWorker();

  if (state.invite) {
    switchView('home');
    connect(state.invite).catch(() => {
      // Stay usable: pair view shows the error and allows re-pasting an invite.
      if (state.view === 'home') {
        renderHome();
      }
    });
  } else {
    switchView('pair');
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { boot(); });
  else boot();
}

export { api, SpaMobile };
export default SpaMobile;
