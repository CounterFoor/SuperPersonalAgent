/**
 * Session glue between a WebSocket-like connection (the `ws.js`
 * WebSocketConnection emits 'message' / 'close' / 'error') and the pure E2EE
 * primitives in `crypto.js`.
 *
 *   attachHostSession(ws, opts)   -> host runs the handshake, then a FrameChannel
 *   attachClientSession(ws, opts) -> client runs the handshake, then a FrameChannel
 *
 * After the handshake every JSON message is sent as a WebSocket text frame whose
 * body is the JSON encoding of `{t:'enc', d, seq, ct}`. The relay only ever
 * sees these opaque frames.
 */
import {
  MAX_PLAINTEXT_BYTES,
  HandshakeError,
  RemoteError,
  performHostHandshake,
  performClientHandshake,
  createHostFrameChannel,
  createClientFrameChannel,
  validateInvite,
} from './crypto.js';
import { saveAuthorizedDevice } from './devices.js';

export const MAX_WS_TEXT_BYTES = 512 * 1024;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;

function transportError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Best-effort audit helper: prefers an explicit audit callback, else memory.audit. */
export function writeRemoteAudit(memory, audit, type, data) {
  try {
    if (typeof audit === 'function') {
      audit(type, data);
      return true;
    }
    if (memory && typeof memory.audit === 'function') {
      memory.audit({ sessionId: null, type, data: data ?? null });
      return true;
    }
  } catch {
    /* audit must never break the connection */
  }
  return false;
}

/**
 * Adapt a WebSocketConnection (or any EventEmitter with 'message' / 'close'
 * events) into the `{send(obj), recv(timeoutMs)}` transport the handshake
 * routines expect, and later route decrypted-after-handshake frames to the
 * session handler.
 */
export function createWsJsonTransport(ws, { maxBytes = MAX_WS_TEXT_BYTES, label = 'transport' } = {}) {
  let closed = false;
  let closeCode = 1006;
  let closeReason = '';
  let handler = null;
  let closeHandler = null;
  const queue = [];
  const waiters = [];
  let fatal = null;

  const rejectWaiters = (code, message) => {
    while (waiters.length) {
      const w = waiters.shift();
      if (w.timer) clearTimeout(w.timer);
      w.reject(transportError(code, message));
    }
  };

  const markClosed = (code, reason) => {
    if (closed) return;
    closed = true;
    closeCode = Number.isInteger(code) ? code : 1006;
    closeReason = typeof reason === 'string' ? reason : String(reason || '');
    rejectWaiters('CLOSED', `${label} closed`);
    if (closeHandler) {
      try { closeHandler(closeCode, closeReason); } catch { /* ignore */ }
    }
  };

  const failProtocol = (code, message) => {
    if (fatal) return;
    fatal = transportError(code, message);
    rejectWaiters(code, message);
    try { ws.close(code === 'TOO_LARGE' ? 1009 : 1002, message.slice(0, 100)); } catch { /* ignore */ }
    markClosed(1002, message);
  };

  ws.on('message', (data, isBinary) => {
    if (closed || fatal) return;
    if (isBinary) {
      failProtocol('BAD_FRAME', 'binary frames are not allowed');
      return;
    }
    let text;
    if (typeof data === 'string') text = data;
    else if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else if (data instanceof Uint8Array) text = Buffer.from(data).toString('utf8');
    else text = String(data ?? '');
    if (text.length > maxBytes) {
      failProtocol('TOO_LARGE', 'message exceeds size limit');
      return;
    }
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      failProtocol('BAD_JSON', 'message is not valid JSON');
      return;
    }
    if (handler) {
      try { handler(obj); } catch { /* handler owns its error path */ }
      return;
    }
    if (waiters.length) {
      const w = waiters.shift();
      if (w.timer) clearTimeout(w.timer);
      w.resolve(obj);
      return;
    }
    if (queue.length >= 128) {
      failProtocol('TOO_MANY_MESSAGES', 'too many unread messages');
      return;
    }
    queue.push(obj);
  });

  ws.on('close', (code, reason) => markClosed(code, reason));
  ws.on('error', () => { /* close event will follow */ });

  if (ws.readyState === 3) markClosed(ws.closeCode ?? 1006, ws.closeReason ?? '');

  return {
    get closed() { return closed; },
    get fatal() { return fatal; },
    get closeCode() { return closeCode; },
    get closeReason() { return closeReason; },
    send(obj) {
      if (closed) throw transportError('CLOSED', `${label} closed`);
      ws.send(JSON.stringify(obj));
    },
    recv(timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS) {
      if (fatal) return Promise.reject(fatal);
      if (queue.length) return Promise.resolve(queue.shift());
      if (closed) return Promise.reject(transportError('CLOSED', `${label} closed`));
      return new Promise((resolve, reject) => {
        const w = { resolve, reject, timer: null };
        if (timeoutMs > 0) {
          w.timer = setTimeout(() => {
            const idx = waiters.indexOf(w);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(transportError('TIMEOUT', `${label} receive timed out`));
          }, timeoutMs);
          w.timer.unref?.();
        }
        waiters.push(w);
      });
    },
    setHandler(fn) {
      handler = typeof fn === 'function' ? fn : null;
      if (handler) {
        while (queue.length && !closed && !fatal) {
          const msg = queue.shift();
          try { handler(msg); } catch { /* ignore */ }
        }
      }
    },
    onClose(fn) {
      closeHandler = typeof fn === 'function' ? fn : null;
    },
  };
}

function closeWs(ws, code = 1000, reason = '') {
  try { ws.close(code, reason.slice(0, 100)); } catch { /* ignore */ }
}

function makeFrameSession({ role, ws, transport, hs, channel, options = {}, auditLabel = 'direct' }) {
  const { memory = null, audit = null, onMessage = null } = options;
  const pendingMessages = [];
  let messageHandler = typeof onMessage === 'function' ? onMessage : null;
  let closeHandler = null;
  let errorHandler = null;
  let closed = false;
  let closeCode = null;
  let closeReason = '';
  let failure = null;
  let auditedDisconnect = false;

  const auditDisconnect = (reason) => {
    if (auditedDisconnect) return;
    auditedDisconnect = true;
    writeRemoteAudit(memory, audit, 'remote_disconnect', {
      transport: auditLabel,
      room: hs.room,
      sessionId: hs.sessionId,
      code: reason,
    });
  };

  const deliver = (msg) => {
    if (messageHandler) {
      try { messageHandler(msg); } catch { /* handler owns its errors */ }
    } else if (pendingMessages.length < 256) {
      pendingMessages.push(msg);
    }
  };

  const fail = (code, reason) => {
    if (closed) return;
    failure = { code, reason };
    closed = true;
    try { channel.close(); } catch { /* ignore */ }
    auditDisconnect(code);
    closeWs(ws, 1008, 'protocol error');
    if (errorHandler) {
      try { errorHandler(new RemoteError(code, reason)); } catch { /* ignore */ }
    }
    if (closeHandler) {
      try { closeHandler(1008, reason); } catch { /* ignore */ }
    }
  };

  transport.setHandler((msg) => {
    if (closed) return;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.t !== 'enc') {
      fail('BAD_FRAME', 'expected encrypted frame');
      return;
    }
    let plaintext;
    try {
      plaintext = channel.open(msg);
    } catch (err) {
      fail(err?.code || 'FRAME_ERROR', err?.message || 'frame rejected');
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(plaintext.toString('utf8'));
    } catch {
      fail('BAD_JSON', 'decrypted payload is not valid JSON');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('BAD_MESSAGE', 'decrypted payload must be a JSON object');
      return;
    }
    deliver(parsed);
  });

  transport.onClose((code, reason) => {
    if (closed) {
      closeCode = code;
      closeReason = reason;
      return;
    }
    closed = true;
    closeCode = code;
    closeReason = reason;
    try { channel.close(); } catch { /* ignore */ }
    auditDisconnect('closed');
    if (closeHandler) {
      try { closeHandler(code, reason); } catch { /* ignore */ }
    }
  });

  const session = {
    role,
    sessionId: hs.sessionId,
    room: hs.room,
    clientPub: hs.clientPub,
    hostPub: hs.hostPub,
    newlyPaired: Boolean(hs.newlyPaired),
    get closed() { return closed; },
    get closeCode() { return closeCode; },
    get closeReason() { return closeReason; },
    get failure() { return failure; },
    get stats() {
      return {
        sendSeq: channel.sendSeq,
        lastRecvSeq: channel.lastRecvSeq,
        closed: channel.closed || closed,
      };
    },
    send(obj) {
      if (closed) throw new RemoteError('CLOSED', 'session is closed');
      if (!obj || typeof obj !== 'object') throw new RemoteError('BAD_ARG', 'send expects an object');
      const frame = channel.seal(JSON.stringify(obj));
      ws.send(JSON.stringify(frame));
    },
    onMessage(fn) {
      messageHandler = typeof fn === 'function' ? fn : null;
      if (messageHandler) {
        while (pendingMessages.length && !closed) deliver(pendingMessages.shift());
      }
    },
    onClose(fn) { closeHandler = typeof fn === 'function' ? fn : null; },
    onError(fn) { errorHandler = typeof fn === 'function' ? fn : null; },
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      try { channel.close(); } catch { /* ignore */ }
      auditDisconnect('local_close');
      closeWs(ws, code, reason);
    },
    /** Internal handle for callers that need to inspect the frame channel (tests). */
    _channel: channel,
  };
  return session;
}

/**
 * Host side: run the E2EE handshake over `ws`, persist newly paired devices when
 * config/devicesPath is supplied, audit success/failure, then return an
 * encrypted session whose `send()`/`onMessage()` carry JSON objects.
 */
export async function attachHostSession(ws, {
  hostKey,
  room,
  psk,
  devices = [],
  config = null,
  devicesPath = null,
  timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  helloTimeoutMs,
  onDevicePaired,
  memory = null,
  audit = null,
  transportLabel = 'direct',
  maxPlaintextBytes = MAX_PLAINTEXT_BYTES,
  maxFrameBytes = MAX_WS_TEXT_BYTES,
  onMessage = null,
} = {}) {
  const transport = createWsJsonTransport(ws, { maxBytes: maxFrameBytes, label: 'host-ws' });
  let pairedHandler = onDevicePaired;
  if (!pairedHandler && (config || devicesPath)) {
    pairedHandler = async (clientPub) => {
      saveAuthorizedDevice(clientPub, { config: config || undefined, devicesPath: devicesPath || undefined });
    };
  }
  let hs;
  try {
    hs = await performHostHandshake({
      transport,
      hostKey,
      room,
      psk,
      devices,
      timeoutMs,
      helloTimeoutMs,
      onDevicePaired: pairedHandler,
    });
  } catch (err) {
    const code = err?.code || 'HANDSHAKE_FAILED';
    writeRemoteAudit(memory, audit, 'remote_auth_failure', {
      transport: transportLabel,
      room,
      reason: code,
    });
    try {
      if (!transport.closed) ws.send(JSON.stringify({ t: 'error', v: 1, code, message: String(err?.message || 'handshake failed').replace(/[\r\n]+/g, ' ').slice(0, 200) }));
    } catch { /* ignore */ }
    closeWs(ws, 1008, 'auth failed');
    if (err instanceof RemoteError) throw err;
    throw new HandshakeError(code, err?.message || 'handshake failed');
  }
  writeRemoteAudit(memory, audit, 'remote_connect', {
    transport: transportLabel,
    room: hs.room,
    sessionId: hs.sessionId,
    newlyPaired: hs.newlyPaired,
    clientPub: hs.clientPub,
  });
  const channel = createHostFrameChannel(hs.keys, { maxPlaintextBytes });
  return makeFrameSession({
    role: 'host', ws, transport, hs, channel, options: { memory, audit, onMessage }, auditLabel: transportLabel,
  });
}

/**
 * Client side: run the E2EE handshake over `ws` using a validated invite
 * ({room, psk, hostPub}) and a persistent device identity (`clientKey`), then
 * return an encrypted session. A hostPub mismatch or bad signature rejects
 * before any application payload is sent.
 */
export async function attachClientSession(ws, {
  invite,
  clientKey,
  room,
  psk,
  hostPub,
  timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  maxPlaintextBytes = MAX_PLAINTEXT_BYTES,
  maxFrameBytes = MAX_WS_TEXT_BYTES,
  onMessage = null,
} = {}) {
  let target;
  if (invite) {
    if (invite && typeof invite === 'object' && (invite.psk === '' || invite.psk === undefined || invite.psk === null)) {
      // An already-paired device proves itself with its long-term key signature
      // and needs no pairing PSK. Validate every other field strictly using a
      // throwaway well-formed PSK, then restore the empty PSK for the handshake.
      const validated = validateInvite({ ...invite, psk: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
      target = { ...validated, psk: '' };
    } else {
      target = validateInvite(invite);
    }
  } else {
    target = validateInvite({ v: 1, room, psk, hostPub, relayUrl: 'wss://localhost/' });
  }
  const transport = createWsJsonTransport(ws, { maxBytes: maxFrameBytes, label: 'client-ws' });
  let hs;
  try {
    hs = await performClientHandshake({
      transport,
      room: target.room,
      psk: target.psk,
      hostPub: target.hostPub,
      clientKey,
      timeoutMs,
    });
  } catch (err) {
    closeWs(ws, 1008, 'auth failed');
    if (err instanceof RemoteError) throw err;
    throw new HandshakeError(err?.code || 'HANDSHAKE_FAILED', err?.message || 'handshake failed');
  }
  const channel = createClientFrameChannel(hs.keys, { maxPlaintextBytes });
  return makeFrameSession({
    role: 'client', ws, transport, hs, channel, options: { onMessage }, auditLabel: 'client',
  });
}

export default {
  attachHostSession,
  attachClientSession,
  createWsJsonTransport,
  writeRemoteAudit,
};
