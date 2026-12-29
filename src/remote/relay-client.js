/**
 * Relay client (host side): connects outbound to a relay as
 *   <relayUrl>?role=host&room=<room>
 * waits for a paired mobile client to complete the E2EE handshake, then
 * dispatches decrypted RPC messages to the local HTTP/SSE API via the gateway.
 *
 * The relay never learns the PSK or session keys and only sees opaque frames.
 * Reconnects with exponential backoff (1s..30s) plus jitter, re-handshakes each
 * time, and audits remote_connect / remote_auth_failure / remote_disconnect.
 */
import { EventEmitter } from 'node:events';
import {
  MAX_PLAINTEXT_BYTES,
  ROOM_RE,
  resolveIdentity,
  loadOrCreateHostIdentity,
  validateRelayUrl,
  decodePsk,
} from './crypto.js';
import { resolveHostKeyPath, resolveDevicesPath, loadAuthorizedDevices } from './devices.js';
import { connectWebSocket, DEFAULT_MAX_PAYLOAD } from './ws.js';
import { attachHostSession } from './session.js';
import { createGateway } from './gateway.js';

function resolveHostKey(config, hostKey) {
  if (hostKey === undefined || hostKey === null || hostKey === '') {
    return loadOrCreateHostIdentity(resolveHostKeyPath(config || {}));
  }
  if (typeof hostKey === 'string') {
    if (hostKey.includes('-----BEGIN')) return resolveIdentity(hostKey, 'hostKey');
    return loadOrCreateHostIdentity(hostKey);
  }
  return resolveIdentity(hostKey, 'hostKey');
}

function buildRelayRoomUrl(relayUrl, room) {
  const base = validateRelayUrl(relayUrl);
  const u = new URL(base.toString());
  if (!u.pathname || u.pathname === '/') u.pathname = '/ws';
  u.searchParams.set('role', 'host');
  u.searchParams.set('room', room);
  return u.toString();
}

function backoffDelay(attempt, { minMs = 1000, maxMs = 30000, jitter = 0.2 } = {}) {
  const exp = Math.min(maxMs, minMs * (2 ** Math.min(attempt, 30)));
  const lo = Math.max(0, exp * (1 - jitter));
  const hi = exp * (1 + jitter);
  return Math.round(lo + Math.random() * (hi - lo));
}

/**
 * Start a relay host client.
 *
 * Options:
 *   config, localBaseUrl, hostKey (identity | PEM | path | omitted => persisted),
 *   relayUrl, room, psk, devices (extra authorized keys), devicesPath,
 *   fetchImpl, memory, jobManager, registry, audit, limits {maxConcurrentRequests, maxConcurrentRuns, ...},
 *   reconnect {minMs, maxMs, jitter}, autoReconnect=true,
 *   handshakeTimeoutMs=10000, helloTimeoutMs=0 (wait for client hello),
 *   wsOptions {ca, rejectUnauthorized, headers, timeoutMs}, maxFrameBytes, maxPlaintextBytes,
 *   gateway: custom createGateway overrides.
 */
export async function startRelayClient({
  config = null,
  localBaseUrl,
  hostKey,
  relayUrl,
  room,
  psk,
  devices = null,
  devicesPath = null,
  fetchImpl = null,
  memory = null,
  jobManager = null,
  registry = null,
  audit = null,
  limits = null,
  reconnect = null,
  autoReconnect = true,
  handshakeTimeoutMs = 10000,
  helloTimeoutMs = 0,
  wsOptions = null,
  maxFrameBytes = DEFAULT_MAX_PAYLOAD,
  maxPlaintextBytes = MAX_PLAINTEXT_BYTES,
  gateway: gatewayOverrides = null,
} = {}) {
  const remoteCfg = config?.remote || {};
  const targetRelay = relayUrl ?? remoteCfg.relayUrl;
  const targetRoom = room ?? remoteCfg.room;
  const targetPsk = psk ?? remoteCfg.psk;
  if (typeof targetRelay !== 'string' || !targetRelay.trim()) {
    throw new Error('relay-client: relayUrl 未配置（请在 config.remote.relayUrl 或参数中提供）');
  }
  if (typeof targetRoom !== 'string' || !ROOM_RE.test(targetRoom)) {
    throw new Error('relay-client: room 无效（必须匹配 ^[A-Za-z0-9_-]{16,64}$）');
  }
  decodePsk(targetPsk); // throws with a clear message when missing/invalid

  const identity = resolveHostKey(config, hostKey);
  const effectiveDevicesPath = resolveDevicesPath(config || {}, devicesPath);
  const connectUrl = buildRelayRoomUrl(targetRelay, targetRoom);
  const backoffCfg = {
    minMs: reconnect?.minMs ?? 1000,
    maxMs: reconnect?.maxMs ?? 30000,
    jitter: reconnect?.jitter ?? 0.2,
  };
  const gatewayLimits = {
    ...(config?.remote?.limits || {}),
    ...(limits || {}),
  };

  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);
  let stopped = false;
  let currentWs = null;
  let currentSession = null;
  let currentGateway = null;
  let attempt = 0;
  let reconnectTimer = null;
  let state = 'idle';
  let lastError = null;
  const stats = { attempts: 0, sessions: 0, reconnects: 0 };

  const setState = (next, extra) => {
    state = next;
    emitter.emit('state', next, extra);
  };
  // EventEmitter throws on an unhandled 'error' event; record the error and
  // keep control flow (and reconnect scheduling) intact when nobody listens.
  const emitError = (err) => {
    if (emitter.listenerCount('error') > 0) emitter.emit('error', err);
  };

  const cleanupCurrent = () => {
    const gw = currentGateway;
    const session = currentSession;
    currentGateway = null;
    currentSession = null;
    if (gw) {
      try { gw.close(); } catch { /* ignore */ }
    }
    if (session) {
      try { session.close(1000, 'host closing'); } catch { /* ignore */ }
    }
    const ws = currentWs;
    currentWs = null;
    if (ws) {
      try { ws.terminate?.(); } catch { /* ignore */ }
    }
  };

  const scheduleReconnect = (reason) => {
    if (stopped || !autoReconnect) {
      setState('stopped', { reason });
      return;
    }
    const delay = backoffDelay(attempt, backoffCfg);
    attempt += 1;
    stats.reconnects += 1;
    setState('reconnecting', { delay, attempt, reason });
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) run().catch(() => { /* handled inside run */ });
    }, delay);
    reconnectTimer.unref?.();
  };

  let running = null;

  const run = async () => {
    if (stopped) return;
    if (running) return running;
    running = (async () => {
      stats.attempts += 1;
      setState('connecting', { attempt });
      let ws;
      try {
        ws = await connectWebSocket(connectUrl, {
          timeoutMs: wsOptions?.timeoutMs ?? 10000,
          headers: wsOptions?.headers,
          ca: wsOptions?.ca,
          rejectUnauthorized: wsOptions?.rejectUnauthorized,
          servername: wsOptions?.servername,
          maxPayload: maxFrameBytes,
        });
      } catch (err) {
        lastError = err;
        if (stopped) return;
        emitError(err);
        scheduleReconnect(`connect_failed:${err?.code || err?.message || 'error'}`);
        return;
      }
      if (stopped) {
        try { ws.terminate?.(); } catch { /* ignore */ }
        return;
      }
      currentWs = ws;
      ws.on('error', () => { /* close handler below drives reconnect */ });
      let disconnected = false;
      ws.on('close', () => {
        if (disconnected) return;
        disconnected = true;
        if (currentWs === ws) currentWs = null;
        const gw = currentGateway;
        currentGateway = null;
        currentSession = null;
        if (gw) {
          try { gw.close(); } catch { /* ignore */ }
        }
        if (!stopped) {
          setState('disconnected');
          emitter.emit('disconnected');
          scheduleReconnect('connection_closed');
        }
      });

      let session;
      try {
        const freshDevices = loadAuthorizedDevices({ config: config || {}, devicesPath: effectiveDevicesPath });
        const mergedDevices = new Set([...freshDevices, ...(Array.isArray(devices) ? devices : [])]);
        setState('handshaking');
        session = await attachHostSession(ws, {
          hostKey: identity,
          room: targetRoom,
          psk: targetPsk,
          devices: [...mergedDevices],
          config: config || { home: undefined, remote: {} },
          devicesPath: effectiveDevicesPath,
          timeoutMs: handshakeTimeoutMs,
          helloTimeoutMs,
          memory,
          audit,
          transportLabel: 'relay',
          maxPlaintextBytes,
          maxFrameBytes,
        });
      } catch (err) {
        lastError = err;
        if (stopped) return;
        emitError(err);
        // attachHostSession already closed the socket; the close handler schedules reconnect.
        // If the socket was already closed before listeners were attached, schedule here.
        if ((!ws || ws.readyState === 3) && !reconnectTimer) {
          scheduleReconnect(`handshake_failed:${err?.code || 'error'}`);
        }
        return;
      }
      if (stopped) {
        try { session.close(1000, 'host stopping'); } catch { /* ignore */ }
        return;
      }
      currentSession = session;
      // Handshake succeeded: reset backoff.
      attempt = 0;
      stats.sessions += 1;
      const gateway = createGateway({
        localBaseUrl,
        fetchImpl,
        memory,
        jobManager,
        registry,
        limits: gatewayLimits,
        ...(gatewayOverrides || {}),
        emit: (event) => {
          try { session.send(event); } catch { /* connection closed */ }
        },
      });
      currentGateway = gateway;
      session.onMessage((msg) => {
        Promise.resolve(gateway.handle(msg, (resp) => {
          try { session.send(resp); } catch { /* connection closed */ }
        })).catch(() => { /* handle() resolves; never throw */ });
      });
      session.onClose(() => {
        try { gateway.close(); } catch { /* ignore */ }
        if (currentGateway === gateway) currentGateway = null;
      });
      session.onError(() => { /* protocol errors close the session; close handler reconnects */ });
      setState('connected', { sessionId: session.sessionId, clientPub: session.clientPub });
      emitter.emit('connected', session);
      emitter.emit('session', session);
    })().finally(() => {
      running = null;
    });
    return running;
  };

  // Expose a controller with EventEmitter methods.
  const controller = {
    on: (...a) => emitter.on(...a),
    once: (...a) => emitter.once(...a),
    off: (...a) => emitter.off(...a),
    removeListener: (...a) => emitter.removeListener(...a),
    emit: (...a) => emitter.emit(...a),
    get state() { return state; },
    get connected() { return state === 'connected'; },
    get session() { return currentSession; },
    get gateway() { return currentGateway; },
    get stats() { return { ...stats, state, attempt, lastError: lastError?.code || null }; },
    get url() { return connectUrl; },
    get hostPub() { return identity.publicKeyB64; },
    /** Force an immediate reconnect attempt (e.g. after network change). */
    reconnectNow() {
      if (stopped) return;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      cleanupCurrent();
      run().catch(() => {});
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      cleanupCurrent();
      setState('stopped');
      emitter.emit('stopped');
    },
    async close() { await controller.stop(); },
    start() { return run(); },
  };

  // Start connecting in the background: a host handshake does not complete until
  // a client says hello, so startRelayClient must not block on it.
  run().catch(() => { /* failures surface via events and reconnect */ });
  return controller;
}

export default { startRelayClient };
