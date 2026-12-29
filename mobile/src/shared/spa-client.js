/**
 * 移动端远程客户端：E2EE 握手 + 加密帧 RPC + 断线指数退避重连。
 *
 * 协议（与 src/remote 主机端逐字节一致）：
 *  - P-256 ECDH / ECDSA(SHA-256, r||s 64B) / HKDF-SHA256 / AES-256-GCM
 *  - 握手明文 JSON 帧：hello -> challenge -> auth -> ready
 *  - 握手完成后所有消息都是加密帧 {t:'enc', d:'h2c'|'c2h', seq, ct}
 *  - RPC 请求 {id, method, params}，响应 {id, result} / {id, error:{code,message}}
 *  - 主机推送事件 {event, data}
 *  - seq 严格递增；重放/乱序/篡改/解密失败一律终止连接（不重连）
 *
 * 主机身份固定：握手 challenge 中的 hostPub 必须等于邀请里（配对时已固定）的 hostPub，
 * 且 host 对 transcript 的签名必须通过验证，否则拒绝握手。
 */
import * as P from './protocol.js';

export class ClientError extends Error {
  constructor(code, message) {
    super(message || String(code || 'CLIENT_ERROR'));
    this.name = 'ClientError';
    this.code = code || 'CLIENT_ERROR';
  }
}

/** 握手失败里属于“安全判定，不应自动重试”的错误码。 */
const FATAL_HANDSHAKE_CODES = new Set([
  'BAD_HOST_PUB', 'BAD_SIG', 'BAD_NONCE', 'BAD_READY', 'BAD_CLIENT_KEY', 'BAD_PSK',
  'BAD_ROOM', 'BAD_KEY', 'BAD_MESSAGE', 'UNAUTHORIZED', 'RELAY_REJECTED', 'ROOM_FULL',
  'BAD_PROOF', 'PROOF_MISMATCH', 'ROOM_MISMATCH', 'UNKNOWN_CLIENT', 'REVOKED',
  'FRAME_AUTH_FAILED', 'REPLAY', 'OUT_OF_ORDER', 'TAMPER', 'PROTOCOL', 'TOO_LARGE', 'BAD_FRAME',
]);

const MAX_HANDSHAKE_FRAME_BYTES = 32 * 1024;

export class SpaClient {
  /**
   * @param {object} opts
   * @param {(url:string)=>object} opts.socketFactory
   * @param {number} [opts.rpcTimeoutMs]
   * @param {number} [opts.reconnectBaseMs]
   * @param {number} [opts.reconnectMaxMs]
   * @param {number} [opts.handshakeTimeoutMs]
   * @param {()=>number} [opts.random]
   */
  constructor({
    socketFactory,
    rpcTimeoutMs = 20000,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30000,
    handshakeTimeoutMs = P.HANDSHAKE_TIMEOUT_MS,
    random = Math.random,
  } = {}) {
    if (typeof socketFactory !== 'function') throw new ClientError('BAD_ARG', 'socketFactory is required');
    this._socketFactory = socketFactory;
    this._rpcTimeoutMs = rpcTimeoutMs;
    this._reconnectBaseMs = reconnectBaseMs;
    this._reconnectMaxMs = reconnectMaxMs;
    this._handshakeTimeoutMs = handshakeTimeoutMs;
    this._random = typeof random === 'function' ? random : Math.random;

    this._listeners = new Map();
    this._invite = null;
    this._identity = null;
    this._hostPubPinned = null;
    this._preferredUrl = null;

    this._state = 'idle'; // idle | connecting | handshaking | ready | reconnecting | error | closed
    this._socket = null;
    this._channel = null;
    this._mode = 'idle'; // idle | handshake | frames
    this._inbox = [];
    this._inboxWaiters = [];
    this._pending = new Map();
    this._nextId = 1;
    this._manual = true;
    this._attempts = 0;
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._connectDeferred = null;
    this._readyWaiters = [];
    this._sessionId = null;
    this._lastError = null;
    this._readyResolve = null;

    this._boundOnOpen = () => {};
  }

  // ---- events -----------------------------------------------------------

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this._listeners.get(event)?.delete(fn);
  }

  off(event, fn) {
    const set = this._listeners.get(event);
    if (set) set.delete(fn);
    return this;
  }

  _emit(event, ...args) {
    const set = this._listeners.get(event);
    if (set) {
      for (const fn of set) {
        try { fn(...args); } catch { /* listener error must not break client */ }
      }
    }
  }

  _setState(state, detail = {}) {
    this._state = state;
    this._emit('status', { state, ...detail });
  }

  get state() { return this._state; }
  get sessionId() { return this._sessionId; }
  get manual() { return this._manual; }
  get lastError() { return this._lastError; }

  // ---- configuration ----------------------------------------------------

  /**
   * 配置目标主机与设备身份。
   * @param {{invite:object, identity:object, pinnedHostPub?:string, url?:string}} cfg
   */
  configure(cfg) {
    const invite = P.validateInvite(cfg.invite);
    const identity = P.resolveIdentity(cfg.identity);
    const pinned = cfg.pinnedHostPub || invite.hostPub;
    if (pinned !== invite.hostPub) throw new ClientError('PIN_MISMATCH', 'hostPub 与本机固定值不一致');
    const url = cfg.url || invite.directUrl || invite.relayUrl;
    if (!url) throw new ClientError('BAD_INVITE', '邀请里没有可用的连接地址');
    this._invite = invite;
    this._identity = identity;
    this._hostPubPinned = invite.hostPub;
    this._preferredUrl = cfg.url || null;
  }

  // ---- connection lifecycle --------------------------------------------

  /**
   * 建立连接（手动首次连接或重新连接）。返回 Promise：在首次就绪时 resolve，
   * 在安全拒绝或就绪前断开时 reject。断线后的重连由客户端自动管理。
   */
  connect() {
    if (this._state === 'ready' && this._channel) return Promise.resolve({ sessionId: this._sessionId });
    if (!this._invite || !this._identity) return Promise.reject(new ClientError('NOT_CONFIGURED', '尚未配对或未配置主机'));
    if (this._connectDeferred) return this._connectDeferred.promise;

    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    this._connectDeferred = { promise, resolve, reject };
    this._manual = false;
    this._attempts = 0;
    this._lastError = null;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    // 若旧 socket 还挂着，先静默关掉，避免旧回调干扰
    this._detachSocket();
    this._open();
    return promise;
  }

  /** 主动断开（退出配对、切换主机、手动停止重连）。 */
  disconnect() {
    this._manual = true;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    clearTimeout(this._connectTimer);
    this._connectTimer = null;
    this._detachSocket();
    this._rejectConnect(new ClientError('CLOSED', '已断开连接'));
    this._rejectReadyWaiters(new ClientError('CLOSED', '已断开连接'));
    this._rejectPending('CLOSED', '连接已断开');
    if (this._state !== 'idle') this._setState('closed');
  }

  _detachSocket() {
    const sock = this._socket;
    this._socket = null;
    this._mode = 'idle';
    if (this._channel) { try { this._channel.close(); } catch { /* ignore */ } this._channel = null; }
    if (sock) { try { sock.close(); } catch { /* ignore */ } }
    this._flushInboxWaiters(new ClientError('CLOSED', '连接已断开'));
  }

  _rejectInbox() {
    this._inbox = [];
    this._flushInboxWaiters(new ClientError('CLOSED', '连接已断开'));
  }

  _flushInboxWaiters(err) {
    const waiters = this._inboxWaiters.splice(0);
    for (const w of waiters) {
      clearTimeout(w.timer);
      try { w.reject(err); } catch { /* ignore */ }
    }
  }

  _rejectConnect(err) {
    const d = this._connectDeferred;
    this._connectDeferred = null;
    if (d) { try { d.reject(err); } catch { /* ignore */ } }
  }

  _resolveConnect(value) {
    const d = this._connectDeferred;
    this._connectDeferred = null;
    if (d) { try { d.resolve(value); } catch { /* ignore */ } }
  }

  _rejectReadyWaiters(err) {
    const ws = this._readyWaiters.splice(0);
    for (const w of ws) {
      clearTimeout(w.timer);
      try { w.reject(err); } catch { /* ignore */ }
    }
  }

  _rejectPending(code, message) {
    const pending = Array.from(this._pending.values());
    this._pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      try { p.reject(new ClientError(code, message)); } catch { /* ignore */ }
    }
  }

  _open() {
    if (this._manual) return;
    if (!this._invite || !this._identity) {
      this._fatal('NOT_CONFIGURED', '尚未配对或未配置主机');
      return;
    }
    const invite = this._invite;
    const url = this._preferredUrl || invite.directUrl || invite.relayUrl;
    try {
      if (invite.directUrl && url === invite.directUrl) P.validateDirectUrl(url);
      else P.validateRelayUrl(url);
    } catch (err) {
      this._fatal(err && err.code ? err.code : 'BAD_URL', err && err.message ? err.message : '连接地址非法');
      return;
    }

    this._detachSocket();
    this._inbox = [];
    this._mode = 'handshake';
    this._sessionId = null;
    this._setState('connecting', { url });

    let sock;
    try {
      sock = this._socketFactory(url);
    } catch (err) {
      this._emit('error', err);
      this._scheduleOrFail('CONNECT_FAILED', err && err.message ? err.message : '无法建立连接');
      return;
    }
    this._socket = sock;

    let attemptDone = false;
    const failBeforeOpen = (code, detail) => {
      if (attemptDone || this._socket !== sock) return;
      attemptDone = true;
      this._handleDisconnect(sock, code, detail);
    };

    sock.onOpen(() => {
      if (this._socket !== sock) return;
      this._setState('handshaking');
      this._emit('status', { state: 'handshaking' });
      this._handshake(sock, url).then((hs) => {
        if (attemptDone || this._socket !== sock) return;
        attemptDone = true;
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
        this._channel = P.createClientFrameChannel(hs.keys);
        this._mode = 'frames';
        this._sessionId = hs.sessionId;
        this._attempts = 0;
        this._lastError = null;
        // 把握手期间缓冲的帧（理论上没有）按加密帧处理
        const buffered = this._inbox.splice(0);
        this._setState('ready', { sessionId: hs.sessionId, room: hs.room, url });
        this._emit('ready', { sessionId: hs.sessionId, room: hs.room, url });
        this._resolveConnect({ sessionId: hs.sessionId });
        const ws = this._readyWaiters.splice(0);
        for (const w of ws) { clearTimeout(w.timer); try { w.resolve(); } catch { /* ignore */ } }
        for (const item of buffered) this._handleFrameObject(item);
      }).catch((err) => {
        if (attemptDone || this._socket !== sock) return;
        attemptDone = true;
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
        const code = err && err.code ? String(err.code) : 'HANDSHAKE_FAILED';
        const message = err && err.message ? err.message : '握手失败';
        if (FATAL_HANDSHAKE_CODES.has(code)) {
          this._fatal(code, message);
        } else {
          this._handleDisconnect(sock, code, message);
        }
      });
    });

    sock.onMessage((data) => {
      if (this._socket !== sock) return;
      this._onSocketMessage(data);
    });

    sock.onClose((res) => {
      // 握手成功（attemptDone=true）之后 socket 才关闭：同样必须进入断线处理并触发重连。
      if (this._socket !== sock) return;
      attemptDone = true;
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
      const detail = res && res.reason ? String(res.reason) : `socket closed (${res && res.code ? res.code : 1006})`;
      this._handleDisconnect(sock, 'SOCKET_CLOSED', detail);
    });

    sock.onError((err) => {
      if (this._socket !== sock) return;
      this._emit('error', err);
      // 部分平台连接被拒时只触发 onError（不保证随后有 onClose）。
      if (this._mode === 'handshake' && !attemptDone) {
        attemptDone = true;
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
        const detail = err && (err.errMsg || err.message) ? String(err.errMsg || err.message) : 'socket error';
        this._handleDisconnect(sock, 'SOCKET_ERROR', detail);
      }
    });

    // 连接 + 握手整体超时保护（防止某些平台既不 onOpen 也不 onError）
    this._connectTimer = setTimeout(() => {
      if (attemptDone || this._socket !== sock) return;
      if (this._mode === 'handshake') {
        attemptDone = true;
        this._handleDisconnect(sock, 'TIMEOUT', '连接或握手超时');
      }
    }, this._handshakeTimeoutMs + 5000);
  }

  async _handshake(sock, url) {
    const transport = {
      send: (obj) => {
        if (this._socket !== sock) throw new P.RemoteError('CLOSED', 'socket closed');
        sock.send(JSON.stringify(obj));
      },
      recv: (timeoutMs) => this._recv(timeoutMs),
    };
    const invite = this._invite;
    const hs = await P.performClientHandshake({
      transport,
      room: invite.room,
      psk: invite.psk || undefined,
      hostPub: this._hostPubPinned,
      clientKey: this._identity,
      timeoutMs: this._handshakeTimeoutMs,
    });
    return hs;
  }

  _recv(timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this._inbox.length) { resolve(this._inbox.shift()); return; }
      const waiter = {
        timer: null,
        resolve: (obj) => { clearTimeout(waiter.timer); resolve(obj); },
        reject: (err) => { clearTimeout(waiter.timer); reject(err); },
      };
      waiter.timer = setTimeout(() => {
        const idx = this._inboxWaiters.indexOf(waiter);
        if (idx >= 0) this._inboxWaiters.splice(idx, 1);
        const e = new P.HandshakeError('TIMEOUT', '等待主机握手消息超时');
        reject(e);
      }, Math.max(1, timeoutMs || this._handshakeTimeoutMs));
      this._inboxWaiters.push(waiter);
    });
  }

  _deliverHandshake(obj) {
    const w = this._inboxWaiters.shift();
    if (w) { w.resolve(obj); return; }
    this._inbox.push(obj);
  }

  _onSocketMessage(data) {
    let text;
    if (typeof data === 'string') text = data;
    else if (data && typeof data === 'object' && typeof data.data === 'string') text = data.data;
    else return;
    if (!text) return;
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      if (this._mode === 'frames') this._fatal('PROTOCOL', '收到无法解析的消息');
      return;
    }
    if (this._mode === 'frames') {
      this._handleFrameObject(obj);
      return;
    }
    // 握手阶段：只接受明确类型的握手消息，其它一律忽略（防止绕过握手下发指令）
    if (obj && typeof obj === 'object' && typeof obj.t === 'string') {
      this._deliverHandshake(obj);
    }
  }

  _handleFrameObject(frame) {
    if (!this._channel) return;
    let payload;
    try {
      payload = JSON.parse(P.utf8Decode(this._channel.open(frame)));
    } catch (err) {
      const code = err && err.code ? String(err.code) : 'FRAME_ERROR';
      this._fatal(code, err && err.message ? err.message : '加密帧校验失败');
      return;
    }
    this._handleMessage(payload);
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      this._fatal('PROTOCOL', '收到非法消息');
      return;
    }
    // 主机推送事件
    if (typeof msg.event === 'string') {
      const data = msg.data;
      this._emit('event', msg.event, data);
      this._emit(msg.event, data);
      return;
    }
    // RPC 响应
    if (msg.id !== undefined && (Object.prototype.hasOwnProperty.call(msg, 'result') || Object.prototype.hasOwnProperty.call(msg, 'error'))) {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const e = msg.error;
        const err = new ClientError(
          typeof e.code === 'number' ? `RPC_${e.code}` : String(e.code || 'RPC_ERROR'),
          typeof e.message === 'string' && e.message ? e.message : '远程调用失败',
        );
        err.rpcCode = e.code;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    this._emit('notice', msg);
  }

  /** 处理握手阶段结束后的断开：手动则关闭，否则指数退避重连。 */
  _handleDisconnect(sock, code, detail) {
    if (sock && this._socket !== sock) return;
    if (this._socket === sock) {
      this._socket = null;
      this._mode = 'idle';
      if (this._channel) { try { this._channel.close(); } catch { /* ignore */ } this._channel = null; }
      try { sock.close(); } catch { /* ignore */ }
    }
    this._flushInboxWaiters(new ClientError('CLOSED', '连接已断开'));
    const err = new ClientError(code, detail);
    this._emit('disconnected', { code, detail: String(detail ?? '') });
    this._rejectConnect(err);
    this._rejectReadyWaiters(new ClientError('DISCONNECTED', '连接已断开，请重试'));
    this._rejectPending('DISCONNECTED', '连接已断开');
    this._sessionId = null;
    if (this._manual) {
      this._setState('closed');
      return;
    }
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this._manual || this._reconnectTimer) return;
    const attempt = this._attempts++;
    const base = Math.min(this._reconnectMaxMs, this._reconnectBaseMs * (2 ** attempt));
    const jitter = base * 0.2 * (this._random() * 2 - 1);
    const delay = Math.max(50, Math.round(base + jitter));
    this._setState('reconnecting', { attempt, retryInMs: delay });
    this._emit('reconnecting', { attempt, delay });
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._manual) return;
      this._open();
    }, delay);
  }

  _scheduleOrFail(code, detail) {
    if (this._manual) { this._setState('closed'); return; }
    this._emit('disconnected', { code, detail });
    this._scheduleReconnect();
  }

  /** 致命错误（篡改/重放/主机身份不符/协议破坏）：立刻断开且不再重连。 */
  _fatal(code, message) {
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    clearTimeout(this._connectTimer);
    this._connectTimer = null;
    this._manual = true;
    this._lastError = { code, message };
    this._detachSocket();
    this._rejectConnect(new ClientError(code, message));
    this._rejectReadyWaiters(new ClientError(code, message));
    this._rejectPending(code, message);
    this._sessionId = null;
    this._emit('fatal', { code, message });
    this._setState('error', { code, message });
  }

  // ---- RPC ---------------------------------------------------------------

  _whenReady() {
    if (this._state === 'ready' && this._channel) return Promise.resolve();
    if (this._state === 'idle' || this._state === 'closed' || this._state === 'reconnecting' || this._state === 'error') {
      return Promise.reject(new ClientError('NOT_CONNECTED', '尚未连接主机'));
    }
    return new Promise((resolve, reject) => {
      const waiter = { timer: null, resolve, reject };
      waiter.timer = setTimeout(() => {
        const idx = this._readyWaiters.indexOf(waiter);
        if (idx >= 0) this._readyWaiters.splice(idx, 1);
        reject(new ClientError('NOT_READY', '连接尚未就绪'));
      }, this._rpcTimeoutMs);
      this._readyWaiters.push(waiter);
    });
  }

  /**
   * 发起一次加密 RPC 调用。
   * @param {string} method
   * @param {object} [params]
   * @returns {Promise<any>}
   */
  async request(method, params) {
    if (typeof method !== 'string' || !method) throw new ClientError('BAD_ARG', 'method 必须是非空字符串');
    await this._whenReady();
    const channel = this._channel;
    const sock = this._socket;
    if (!channel || !sock) throw new ClientError('NOT_CONNECTED', '连接已断开');
    const id = this._nextId++;
    const msg = params === undefined ? { id, method } : { id, method, params };
    const text = JSON.stringify(msg);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) reject(new ClientError('RPC_TIMEOUT', `调用 ${method} 超时`));
      }, this._rpcTimeoutMs);
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        const frame = channel.seal(P.utf8Encode(text));
        if (this._socket !== sock) throw new ClientError('NOT_CONNECTED', '连接已断开');
        sock.send(JSON.stringify(frame));
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof ClientError ? err : new ClientError(err && err.code ? String(err.code) : 'SEND_FAILED', err && err.message ? err.message : '发送失败'));
      }
    });
  }
}

/** 创建默认移动端客户端。socketFactory 可注入（测试用假 socket）。 */
export function createSpaClient(options) {
  return new SpaClient(options);
}
