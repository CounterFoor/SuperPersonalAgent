/**
 * Zero-dependency RFC 6455 WebSocket server + client (Node built-ins only).
 *
 * - Server: createWebSocketServer({ server?, host, port, cert?, key?, path, onConnection, verifyClient, onRequest, maxPayload })
 *   Returns { server, port, host, url, clients, close() }. When `server` is given
 *   the upgrade listener is attached to it; otherwise a new http/https server is
 *   created (TLS when cert/key/tlsOptions are supplied) and listened on host:port.
 * - Client: connectWebSocket(url, { headers, timeoutMs, ca, rejectUnauthorized, servername, maxPayload })
 *   Returns a Promise<WebSocketConnection>.
 *
 * Supports masking, fragmentation, ping/pong, close handshake, payload limits and
 * strict UTF-8 validation. Client frames are masked; server frames are not.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { RemoteError } from './crypto.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const DEFAULT_MAX_PAYLOAD = 512 * 1024;

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export const WS_READY_STATE = Object.freeze({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });

/** Load a PEM value: accepts PEM text or a file path. Returns null for empty input. */
export function loadTlsPem(value, label = 'PEM') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new RemoteError('TLS_CONFIG', `${label} 必须是 PEM 字符串或文件路径`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.includes('-----BEGIN')) return value;
  try {
    return fs.readFileSync(value, 'utf8');
  } catch (err) {
    throw new RemoteError('TLS_CONFIG', `无法读取 ${label} 文件 (${value}): ${err?.code || err?.message}`);
  }
}

/** Encode one WebSocket frame (exported for tests). */
export function encodeWsFrame({ opcode = OP_TEXT, payload = Buffer.alloc(0), fin = true, mask = false, maskKey = null } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  const extLen = len < 126 ? 0 : (len < 65536 ? 2 : 8);
  const maskLen = mask ? 4 : 0;
  const headerLen = 2 + extLen + maskLen;
  const out = Buffer.alloc(headerLen + len);
  out[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let pos = 2;
  if (len < 126) {
    out[1] = len;
  } else if (len < 65536) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
    pos = 4;
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    pos = 10;
  }
  if (mask) {
    out[1] |= 0x80;
    const key = maskKey || crypto.randomBytes(4);
    key.copy(out, pos);
    pos += 4;
    for (let i = 0; i < len; i++) out[pos + i] = data[i] ^ key[i & 3];
  } else {
    data.copy(out, pos);
  }
  return out;
}

function closePayload(code, reason = '') {
  const reasonBuf = Buffer.from(String(reason || '').slice(0, 123), 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code & 0xffff, 0);
  reasonBuf.copy(payload, 2);
  return payload;
}

function validCloseCode(code) {
  if (code === 1000 || code === 1001 || code === 1002 || code === 1003 || code === 1007
      || code === 1008 || code === 1009 || code === 1010 || code === 1011 || code === 1012
      || code === 1013 || code === 1014) return true;
  return code >= 3000 && code <= 4999;
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, { role = 'server', maxPayload = DEFAULT_MAX_PAYLOAD, head = null } = {}) {
    super();
    this.isServer = role === 'server';
    this.role = role;
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.readyState = WS_READY_STATE.OPEN;
    this.lastActivityAt = Date.now();
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = null;
    this._fragmentSize = 0;
    this._fragmentsActive = false;
    this._closeSent = false;
    this._closeReceived = false;
    this._closeCode = 1006;
    this._closeReason = '';
    this._closedEmitted = false;
    this._closeTimer = null;
    this._decoder = new TextDecoder('utf-8', { fatal: true });
    // Never let a socket error crash the process if nobody listens.
    this.on('error', () => {});

    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onSocketClose());
    socket.on('end', () => {
      try { socket.end(); } catch { /* ignore */ }
    });
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 1) this.emit('error', err);
      try { socket.destroy(); } catch { /* ignore */ }
    });
    // Pause until listeners are attached (and head bytes processed) on the next macrotask.
    try { socket.pause(); } catch { /* ignore */ }
    setImmediate(() => {
      if (this.readyState === WS_READY_STATE.CLOSED) return;
      if (head && head.length) this._onData(head);
      if (this.readyState !== WS_READY_STATE.CLOSED && !this.socket.destroyed) {
        try { socket.resume(); } catch { /* ignore */ }
      }
    });
  }

  get closeCode() { return this._closeCode; }
  get closeReason() { return this._closeReason; }

  _onData(chunk) {
    if (this.readyState === WS_READY_STATE.CLOSED || this._closeReceived) return;
    if (!chunk || !chunk.length) return;
    this.lastActivityAt = Date.now();
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : Buffer.from(chunk);
    try {
      this._drainFrames();
    } catch (err) {
      this._fail(1011, 'internal error');
      this.emit('error', err);
    }
  }

  _drainFrames() {
    while (this.readyState !== WS_READY_STATE.CLOSED) {
      const buf = this._buffer;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (rsv !== 0) return this._fail(1002, 'reserved bits set');
      if (!fin && ((opcode & 0x08) !== 0)) return this._fail(1002, 'fragmented control frame');
      if ((opcode & 0x08) !== 0 && len > 125) return this._fail(1002, 'control frame too large');
      if (this.isServer && !masked) return this._fail(1002, 'client frame must be masked');
      if (!this.isServer && masked) return this._fail(1002, 'server frame must not be masked');
      if (len === 126) {
        if (buf.length < offset + 2) return;
        len = buf.readUInt16BE(offset);
        offset += 2;
        if (len < 126) return this._fail(1002, 'non-minimal payload length');
      } else if (len === 127) {
        if (buf.length < offset + 8) return;
        const big = buf.readBigUInt64BE(offset);
        offset += 8;
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return this._fail(1009, 'payload too large');
        len = Number(big);
        if (len < 65536) return this._fail(1002, 'non-minimal payload length');
      }
      if (len > this.maxPayload) return this._fail(1009, 'message too large');
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      let maskKey = null;
      if (masked) {
        maskKey = Buffer.from(buf.subarray(offset, offset + 4));
        offset += 4;
      }
      let payload = buf.subarray(offset, offset + len);
      if (masked && len > 0) {
        payload = Buffer.from(payload);
        for (let i = 0; i < len; i++) payload[i] ^= maskKey[i & 3];
      } else if (len > 0) {
        payload = Buffer.from(payload);
      }
      this._buffer = Buffer.from(buf.subarray(offset + len));
      this.lastActivityAt = Date.now();

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (opcode === OP_CLOSE) {
          this._handleCloseFrame(payload);
          return;
        }
        if (opcode === OP_PING) {
          this._sendRaw(encodeWsFrame({ opcode: OP_PONG, payload, mask: !this.isServer }));
          this.emit('ping', payload);
        } else if (opcode === OP_PONG) {
          this.emit('pong', payload);
        } else {
          return this._fail(1002, 'unknown control opcode');
        }
        continue;
      }
      if (opcode === OP_CONT) {
        if (!this._fragmentsActive) return this._fail(1002, 'unexpected continuation frame');
        this._fragmentSize += len;
        if (this._fragmentSize > this.maxPayload) return this._fail(1009, 'message too large');
        this._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragments);
          const op = this._fragmentOpcode;
          this._fragments = [];
          this._fragmentsActive = false;
          this._fragmentOpcode = null;
          this._fragmentSize = 0;
          this._deliver(op, full);
        }
      } else if (opcode === OP_TEXT || opcode === OP_BINARY) {
        if (this._fragmentsActive) return this._fail(1002, 'new data frame during fragmentation');
        if (!fin) {
          this._fragmentsActive = true;
          this._fragmentOpcode = opcode;
          this._fragments = [payload];
          this._fragmentSize = len;
        } else {
          this._deliver(opcode, payload);
        }
      } else {
        return this._fail(1002, 'unknown opcode');
      }
      if (this.readyState === WS_READY_STATE.CLOSED) return;
    }
  }

  _deliver(opcode, payload) {
    if (this.readyState !== WS_READY_STATE.OPEN) return;
    if (opcode === OP_TEXT) {
      let text;
      try {
        text = this._decoder.decode(payload);
      } catch {
        this._fail(1007, 'invalid UTF-8');
        return;
      }
      this.emit('message', text, false);
    } else {
      this.emit('message', Buffer.from(payload), true);
    }
  }

  _handleCloseFrame(payload) {
    let code = 1005;
    let reason = '';
    if (payload.length === 1) return this._fail(1002, 'invalid close frame');
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0);
      if (!validCloseCode(code)) return this._fail(1002, 'invalid close code');
      try {
        reason = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(2));
      } catch {
        return this._fail(1007, 'invalid close reason UTF-8');
      }
    }
    this._closeReceived = true;
    this._closeCode = code;
    this._closeReason = reason;
    if (!this._closeSent) {
      this._closeSent = true;
      this.readyState = WS_READY_STATE.CLOSING;
      const echo = payload.length >= 2 ? closePayload(code, '') : Buffer.alloc(0);
      this._sendRaw(encodeWsFrame({ opcode: OP_CLOSE, payload: echo, mask: !this.isServer }));
      try { this.socket.end(); } catch { /* ignore */ }
      this._armCloseTimer(500);
    } else {
      this.readyState = WS_READY_STATE.CLOSING;
      try { this.socket.end(); } catch { /* ignore */ }
      this._armCloseTimer(200);
    }
  }

  _armCloseTimer(ms) {
    if (this._closeTimer) return;
    this._closeTimer = setTimeout(() => {
      try { this.socket.destroy(); } catch { /* ignore */ }
    }, ms);
    this._closeTimer.unref?.();
  }

  _sendRaw(buf) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return false;
    try {
      return this.socket.write(buf);
    } catch {
      return false;
    }
  }

  _fail(code, reason) {
    if (this.readyState === WS_READY_STATE.CLOSED || this._closeSent) {
      try { this.socket.destroy(); } catch { /* ignore */ }
      return;
    }
    this._closeSent = true;
    this._closeCode = code;
    this._closeReason = reason;
    this.readyState = WS_READY_STATE.CLOSING;
    this._sendRaw(encodeWsFrame({ opcode: OP_CLOSE, payload: closePayload(code, reason), mask: !this.isServer }));
    try { this.socket.end(); } catch { /* ignore */ }
    this._armCloseTimer(300);
  }

  _onSocketClose() {
    if (this._closedEmitted) return;
    this._closedEmitted = true;
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    this.readyState = WS_READY_STATE.CLOSED;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this.emit('close', this._closeCode, this._closeReason);
  }

  send(data) {
    if (this.readyState !== WS_READY_STATE.OPEN) return false;
    const isBinary = Buffer.isBuffer(data) || data instanceof Uint8Array || data instanceof ArrayBuffer;
    const payload = isBinary
      ? (Buffer.isBuffer(data) ? data : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data))
      : Buffer.from(String(data), 'utf8');
    if (payload.length > this.maxPayload) throw new RemoteError('TOO_LARGE', 'message exceeds maxPayload');
    return this._sendRaw(encodeWsFrame({ opcode: isBinary ? OP_BINARY : OP_TEXT, payload, mask: !this.isServer }));
  }

  ping(data = Buffer.alloc(0)) {
    if (this.readyState !== WS_READY_STATE.OPEN) return false;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    if (payload.length > 125) throw new RemoteError('TOO_LARGE', 'ping payload must be <= 125 bytes');
    return this._sendRaw(encodeWsFrame({ opcode: OP_PING, payload, mask: !this.isServer }));
  }

  pong(data = Buffer.alloc(0)) {
    if (this.readyState !== WS_READY_STATE.OPEN) return false;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    if (payload.length > 125) throw new RemoteError('TOO_LARGE', 'pong payload must be <= 125 bytes');
    return this._sendRaw(encodeWsFrame({ opcode: OP_PONG, payload, mask: !this.isServer }));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= WS_READY_STATE.CLOSING) return;
    this.readyState = WS_READY_STATE.CLOSING;
    this._closeSent = true;
    this._closeCode = code;
    this._closeReason = String(reason || '').slice(0, 123);
    this._sendRaw(encodeWsFrame({ opcode: OP_CLOSE, payload: closePayload(code, reason), mask: !this.isServer }));
    try { this.socket.end(); } catch { /* ignore */ }
    this._armCloseTimer(1000);
  }

  terminate() {
    try { this.socket.destroy(); } catch { /* ignore */ }
  }
}

function rejectUpgrade(socket, status, message, extraHeaders = '') {
  if (!socket || socket.destroyed) return;
  const statusText = http.STATUS_CODES[status] || 'Error';
  const body = JSON.stringify({ error: String(message || statusText) });
  const res = `HTTP/1.1 ${status} ${statusText}\r\n`
    + 'Connection: close\r\n'
    + 'Content-Type: application/json; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + `${extraHeaders}`
    + '\r\n'
    + body;
  try {
    socket.end(res);
  } catch {
    try { socket.destroy(); } catch { /* ignore */ }
  }
}

/**
 * Create (or attach to) a WebSocket server. Resolves once listening (standalone
 * mode). `onRequest(req, res)` handles non-upgrade HTTP requests in standalone mode.
 */
export async function createWebSocketServer({
  server: existingServer = null,
  host = '127.0.0.1',
  port = 0,
  cert = null,
  key = null,
  tlsOptions = null,
  path: wsPath = '/ws',
  onConnection = null,
  verifyClient = null,
  onRequest = null,
  maxPayload = DEFAULT_MAX_PAYLOAD,
} = {}) {
  if (typeof wsPath !== 'string' || !wsPath.startsWith('/')) throw new RemoteError('BAD_ARG', 'ws path must start with /');
  const clients = new Set();
  let server = existingServer;
  let ownsServer = false;
  let clientErrorHandler = null;

  if (!server) {
    ownsServer = true;
    const requestListener = (req, res) => {
      try {
        if (typeof onRequest === 'function') {
          onRequest(req, res);
          return;
        }
      } catch {
        try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: 'internal error' })); } catch { /* ignore */ }
        return;
      }
      try {
        res.writeHead(426, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'WebSocket upgrade required' }));
      } catch { /* ignore */ }
    };
    const hasTls = Boolean(cert || key || tlsOptions);
    if (hasTls) {
      if (!cert || !key) throw new RemoteError('TLS_CONFIG', 'TLS requires both cert and key');
      server = https.createServer({ cert, key, ...(tlsOptions || {}) }, requestListener);
    } else {
      server = http.createServer(requestListener);
    }
    server.on('clientError', (err, socket) => {
      if (socket && socket.writable) {
        try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
      } else {
        try { socket?.destroy(); } catch { /* ignore */ }
      }
    });
  }

  const upgradeHandler = (req, socket, head) => {
    socket.on('error', () => { /* handled by close */ });
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (url.pathname !== wsPath) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (req.method !== 'GET') {
      rejectUpgrade(socket, 405, 'Method Not Allowed');
      return;
    }
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!upgrade.includes('websocket')) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (String(req.headers['sec-websocket-version'] || '') !== '13') {
      rejectUpgrade(socket, 426, 'Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
      return;
    }
    const keyHeader = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
    if (!/^[A-Za-z0-9+/]{22}==$/.test(keyHeader)) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (typeof verifyClient === 'function') {
      let verdict;
      try {
        verdict = verifyClient(req, url);
      } catch {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
      if (verdict === false) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
      if (verdict && typeof verdict === 'object') {
        rejectUpgrade(socket, Number(verdict.status) || 403, verdict.message || 'Forbidden');
        return;
      }
    }
    const accept = crypto.createHash('sha1').update(keyHeader + WS_GUID).digest('base64');
    const response = 'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n';
    try {
      socket.write(response);
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    const ws = new WebSocketConnection(socket, { role: 'server', maxPayload, head });
    clients.add(ws);
    ws.once('close', () => clients.delete(ws));
    if (typeof onConnection === 'function') {
      try {
        onConnection(ws, req, url);
      } catch (err) {
        try { ws.close(1011, 'internal error'); } catch { /* ignore */ }
        ws.emit('error', err);
      }
    } else {
      try { ws.close(1011, 'no handler'); } catch { /* ignore */ }
    }
  };

  server.on('upgrade', upgradeHandler);

  if (ownsServer) {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(port, host);
      } catch (err) {
        server.removeListener('error', onError);
        server.removeListener('listening', onListening);
        reject(err);
      }
    });
  }

  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  const isTls = typeof server.setSecureContext === 'function';
  let urlHost = host;
  if (urlHost === '0.0.0.0' || urlHost === '::') urlHost = '127.0.0.1';
  const urlBracketHost = urlHost.includes(':') ? `[${urlHost}]` : urlHost;
  const url = ownsServer ? `${isTls ? 'wss' : 'ws'}://${urlBracketHost}:${actualPort}${wsPath}` : null;

  async function close() {
    for (const ws of [...clients]) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    clients.clear();
    if (ownsServer) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          finish();
        }, 1500);
        timer.unref?.();
        try {
          server.close(() => finish());
        } catch {
          finish();
        }
      });
    } else {
      server.removeListener('upgrade', upgradeHandler);
    }
  }

  return {
    server,
    clients,
    host,
    port: actualPort,
    url,
    isTls,
    close,
  };
}

/**
 * Connect to a WebSocket endpoint. Resolves with an open WebSocketConnection
 * once the 101 upgrade response is validated.
 */
export function connectWebSocket(url, {
  headers = {},
  timeoutMs = 10000,
  ca,
  rejectUnauthorized,
  servername,
  maxPayload = DEFAULT_MAX_PAYLOAD,
} = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      reject(new RemoteError('BAD_URL', 'invalid WebSocket URL'));
      return;
    }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      reject(new RemoteError('BAD_URL', 'WebSocket URL must use ws:// or wss://'));
      return;
    }
    const isTls = u.protocol === 'wss:';
    const hostname = u.hostname.replace(/^\[|\]$/g, '');
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const reqHeaders = { ...headers };
    // Required handshake headers always win over caller-provided duplicates.
    for (const k of Object.keys(reqHeaders)) {
      const lower = k.toLowerCase();
      if (lower === 'connection' || lower === 'upgrade' || lower === 'sec-websocket-key'
          || lower === 'sec-websocket-version') {
        delete reqHeaders[k];
      }
    }
    reqHeaders.Connection = 'Upgrade';
    reqHeaders.Upgrade = 'websocket';
    reqHeaders['Sec-WebSocket-Version'] = '13';
    reqHeaders['Sec-WebSocket-Key'] = key;

    const tlsOpts = {};
    if (isTls) {
      if (ca !== undefined) tlsOpts.ca = ca;
      if (rejectUnauthorized !== undefined) tlsOpts.rejectUnauthorized = rejectUnauthorized;
      if (servername !== undefined) tlsOpts.servername = servername;
      else if (net.isIP(hostname) === 0) tlsOpts.servername = hostname;
    }
    const transport = isTls ? https : http;
    let settled = false;
    let req;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req?.destroy(); } catch { /* ignore */ }
      reject(new RemoteError('TIMEOUT', 'WebSocket connect timed out'));
    }, timeoutMs);
    timer.unref?.();

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    try {
      req = transport.request({
        host: hostname,
        port: u.port ? Number(u.port) : (isTls ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers: reqHeaders,
        ...(isTls ? tlsOpts : {}),
      });
    } catch (err) {
      fail(new RemoteError('CONNECT_FAILED', `WebSocket connect failed: ${err?.message || err}`));
      return;
    }

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        try { socket.destroy(); } catch { /* ignore */ }
        return;
      }
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      const upgradeHeader = String(res.headers.upgrade || '').toLowerCase();
      if (res.statusCode !== 101 || upgradeHeader !== 'websocket' || accept !== expectedAccept) {
        try { socket.destroy(); } catch { /* ignore */ }
        const err = new RemoteError('UPGRADE_FAILED', `WebSocket upgrade failed: HTTP ${res.statusCode}`);
        err.status = res.statusCode;
        fail(err);
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.setNoDelay?.(true);
      const ws = new WebSocketConnection(socket, { role: 'client', maxPayload, head });
      resolve(ws);
    });

    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 1000) body += chunk;
      });
      res.on('end', () => {
        const msg = body.trim().slice(0, 300).replace(/\s+/g, ' ');
        const err = new RemoteError('UPGRADE_FAILED', `WebSocket upgrade failed: HTTP ${res.statusCode}${msg ? ` ${msg}` : ''}`);
        err.status = res.statusCode;
        fail(err);
      });
      res.on('error', () => {
        const err = new RemoteError('UPGRADE_FAILED', `WebSocket upgrade failed: HTTP ${res.statusCode}`);
        err.status = res.statusCode;
        fail(err);
      });
    });
    req.on('error', (err) => {
      fail(new RemoteError('CONNECT_FAILED', `WebSocket connect failed: ${err?.code || err?.message || err}`));
    });
    req.end();
  });
}

export default { createWebSocketServer, connectWebSocket };
