/**
 * Direct remote mode and generic gateway hosting.
 *
 *   startDirectRemote({config, localBaseUrl, hostKey, ...})
 *     - HTTPS/WSS server on config.remote.direct.host:port
 *     - Requires user-provided TLS cert/key (PEM content or path). Never
 *       generates a self-signed certificate; missing TLS is a hard error.
 *     - /ws performs the same E2EE handshake as relay mode (TLS + E2EE).
 *     - Origin must be an allowed HTTPS origin: config.remote.direct.allowedHosts
 *       (entries as https origin, host or hostname) or exactly matching the Host
 *       header; Host must be present and consistent.
 *     - Serves the mobile PWA statically under /m/ when present.
 *
 *   startGateway({server | host/port/cert/key, ...})
 *     - Attach E2EE host handling + gateway dispatch onto an existing HTTP(S)
 *       server's upgrade path, or create a standalone one.
 */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_PLAINTEXT_BYTES,
  ROOM_RE,
  RemoteError,
  resolveIdentity,
  loadOrCreateHostIdentity,
  generateRoom,
  generatePsk,
  decodePsk,
  createInvite,
} from './crypto.js';
import { resolveHostKeyPath, resolveDevicesPath, loadAuthorizedDevices } from './devices.js';
import {
  createWebSocketServer,
  loadTlsPem,
  DEFAULT_MAX_PAYLOAD,
  WS_READY_STATE,
} from './ws.js';
import { attachHostSession } from './session.js';
import { createGateway } from './gateway.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MOBILE_DIR = path.join(REPO_ROOT, 'src', 'mobile');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveMobile(req, res, mobileDir) {
  let url;
  try { url = new URL(req.url || '/', 'https://localhost'); } catch {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Bad Request' }));
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD' });
    res.end(JSON.stringify({ error: 'Method Not Allowed' }));
    return;
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, name: 'spa-direct' }));
    return;
  }
  let pathname = url.pathname;
  if (pathname === '/m' || pathname === '/m/') pathname = '/m/index.html';
  if (!pathname.startsWith('/m/')) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
    return;
  }
  let sub;
  try { sub = decodeURIComponent(pathname.slice('/m/'.length)); } catch {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Bad Request' }));
    return;
  }
  if (!sub || sub.includes('\0') || sub.includes('\\') || sub.split('/').some((p) => p === '..' || p === '.')) {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Bad Request' }));
    return;
  }
  const rootResolved = path.resolve(mobileDir);
  const candidate = path.resolve(rootResolved, sub);
  if (!candidate.startsWith(rootResolved + path.sep)) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }
  let real;
  let realRoot;
  try {
    realRoot = fs.realpathSync(rootResolved);
    real = fs.realpathSync(candidate);
  } catch {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
    return;
  }
  if (!real.startsWith(realRoot + path.sep)) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }
  let stat;
  try { stat = fs.statSync(real); } catch {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(real).toLowerCase()] || 'application/octet-stream',
    'content-length': stat.size,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-cache',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(real).on('error', () => { try { res.destroy(); } catch { /* ignore */ } }).pipe(res);
}

function normalizeAllowedHostEntry(entry) {
  const s = String(entry || '').trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith('https://')) {
    try {
      const u = new URL(s);
      return { origin: u.origin, host: u.host, hostname: u.hostname };
    } catch {
      return null;
    }
  }
  if (s.includes('://')) return null;
  // A bare hostname entry allows any port; an entry carrying a port must match
  // that exact host:port, so it must not also contribute a port-less hostname.
  const hasPort = /:\d+$/.test(s);
  return { origin: null, host: s, hostname: hasPort ? null : s };
}

/**
 * Check a WebSocket upgrade request's Origin and Host for direct mode.
 * Returns {ok:true} or {ok:false, reason}.
 */
export function checkDirectOrigin(req, { allowedHosts = [] } = {}) {
  const hostHeader = typeof req?.headers?.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (!hostHeader) return { ok: false, reason: 'missing Host header' };
  const originHeader = typeof req?.headers?.origin === 'string' ? req.headers.origin.trim() : '';
  if (!originHeader || originHeader === 'null') return { ok: false, reason: 'missing or null Origin' };
  let originUrl;
  try { originUrl = new URL(originHeader); } catch { return { ok: false, reason: 'invalid Origin' }; }
  if (originUrl.protocol !== 'https:') return { ok: false, reason: 'Origin must use https' };
  if (originUrl.username || originUrl.password) return { ok: false, reason: 'invalid Origin' };
  const hostLower = hostHeader;
  const allowed = (Array.isArray(allowedHosts) ? allowedHosts : []).map(normalizeAllowedHostEntry).filter(Boolean);
  if (allowed.length === 0) {
    // Same-origin only: Origin's host must exactly equal the Host header.
    if (originUrl.host.toLowerCase() !== hostLower) {
      return { ok: false, reason: 'Origin does not match Host' };
    }
    return { ok: true };
  }
  const originHost = originUrl.host.toLowerCase();
  const originHostname = originUrl.hostname.toLowerCase();
  // Origin and Host are validated independently: an allowed Origin must never
  // make an unlisted Host pass (or vice versa).
  const originAllowed = allowed.some((entry) => {
    if (entry.origin) return entry.origin === originUrl.origin || entry.origin === `https://${originHost}`;
    return entry.host === originHost || entry.host === originHostname
      || (entry.hostname && entry.hostname === originHostname);
  });
  if (!originAllowed) return { ok: false, reason: 'Origin not in allowedHosts' };
  const hostNoPort = hostLower.replace(/:\d+$/, '');
  const hostAllowed = allowed.some((entry) => entry.host === hostLower || entry.host === hostNoPort
    || (entry.hostname && entry.hostname === hostNoPort)
    || (entry.origin && entry.origin === `https://${hostLower}`));
  if (!hostAllowed) return { ok: false, reason: 'Host not in allowedHosts' };
  return { ok: true };
}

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

async function attachGatewayToServer(server, {
  path: wsPath = '/ws',
  verifyClient = null,
  localBaseUrl,
  fetchImpl = null,
  hostKey,
  room,
  psk,
  devices = [],
  devicesPath = null,
  config = null,
  memory = null,
  jobManager = null,
  registry = null,
  audit = null,
  limits = null,
  timeoutMs = 10000,
  helloTimeoutMs = 10000,
  maxFrameBytes = DEFAULT_MAX_PAYLOAD,
  maxPlaintextBytes = MAX_PLAINTEXT_BYTES,
  transportLabel = 'direct',
  maxPayload = null,
} = {}) {
  if (typeof room !== 'string' || !ROOM_RE.test(room)) throw new RemoteError('BAD_ROOM', 'room 必须匹配 ^[A-Za-z0-9_-]{16,64}$');
  decodePsk(psk);
  const identity = resolveIdentity(hostKey, 'hostKey');
  const effectiveDevicesPath = resolveDevicesPath(config || {}, devicesPath);
  const connections = new Set();
  const gatewayLimits = {
    ...(limits || {}),
    ...(config?.remote?.limits || {}),
  };

  const wsServer = await createWebSocketServer({
    server,
    path: wsPath,
    maxPayload: maxPayload ?? maxFrameBytes,
    verifyClient,
    onConnection(ws) {
      const rec = { ws, session: null, gateway: null, closed: false };
      connections.add(rec);
      const cleanupGateway = () => {
        if (rec.gateway) {
          try { rec.gateway.close(); } catch { /* ignore */ }
          rec.gateway = null;
        }
        connections.delete(rec);
      };
      ws.on('close', cleanupGateway);
      ws.on('error', () => { /* close handler cleans up */ });
      (async () => {
        let session;
        try {
          const stored = loadAuthorizedDevices({ config: config || {}, devicesPath: effectiveDevicesPath });
          const merged = new Set([...stored, ...(Array.isArray(devices) ? devices : [])]);
          session = await attachHostSession(ws, {
            hostKey: identity,
            room,
            psk,
            devices: [...merged],
            config: config || {},
            devicesPath: effectiveDevicesPath,
            timeoutMs,
            helloTimeoutMs,
            memory,
            audit,
            transportLabel,
            maxPlaintextBytes,
            maxFrameBytes,
          });
        } catch {
          cleanupGateway();
          return;
        }
        if (rec.closed || ws.readyState !== WS_READY_STATE.OPEN) {
          try { session.close(1000, 'closed'); } catch { /* ignore */ }
          cleanupGateway();
          return;
        }
        rec.session = session;
        const gateway = createGateway({
          localBaseUrl,
          fetchImpl,
          memory,
          jobManager,
          registry,
          limits: gatewayLimits,
          emit: (event) => {
            try { session.send(event); } catch { /* closed */ }
          },
        });
        rec.gateway = gateway;
        session.onMessage((msg) => {
          Promise.resolve(gateway.handle(msg, (resp) => {
            try { session.send(resp); } catch { /* closed */ }
          })).catch(() => { /* never throws */ });
        });
        session.onClose(() => {
          rec.closed = true;
          cleanupGateway();
        });
        session.onError(() => { /* protocol failure closes the session */ });
      })().catch(() => { cleanupGateway(); });
    },
  });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const rec of [...connections]) {
      rec.closed = true;
      if (rec.session) { try { rec.session.close(1000, 'server closing'); } catch { /* ignore */ } }
      if (rec.gateway) { try { rec.gateway.close(); } catch { /* ignore */ } }
      try { rec.ws.terminate?.(); } catch { /* ignore */ }
    }
    connections.clear();
    await wsServer.close();
  }
  return { wsServer, connections, close };
}

/**
 * Attach E2EE gateway handling to an existing HTTP(S) server, or create a
 * standalone HTTP(S) server when `server` is omitted.
 */
export async function startGateway({
  server = null,
  host = '127.0.0.1',
  port = 0,
  cert = null,
  key = null,
  path: wsPath = '/ws',
  onRequest = null,
  verifyClient = null,
  tlsOptions = null,
  ...rest
} = {}) {
  let targetServer = server;
  let ownsServer = false;
  if (!targetServer) {
    ownsServer = true;
    const reqHandler = typeof onRequest === 'function'
      ? onRequest
      : (req, res) => {
        if (req.url === '/health' || req.url === '/') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, name: 'spa-gateway' }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Not Found' }));
      };
    const resolvedCert = cert ? loadTlsPem(cert, 'cert') : null;
    const resolvedKey = key ? loadTlsPem(key, 'key') : null;
    if (Boolean(resolvedCert) !== Boolean(resolvedKey)) {
      throw new RemoteError('TLS_CONFIG', 'TLS 需要同时提供 cert 与 key');
    }
    if (resolvedCert && resolvedKey) {
      targetServer = https.createServer({ cert: resolvedCert, key: resolvedKey, ...(tlsOptions || {}) }, reqHandler);
    } else {
      targetServer = http.createServer(reqHandler);
    }
    await new Promise((resolve, reject) => {
      const onError = (err) => { targetServer.removeListener('listening', onListening); reject(err); };
      const onListening = () => { targetServer.removeListener('error', onError); resolve(); };
      targetServer.once('error', onError);
      targetServer.once('listening', onListening);
      targetServer.listen(port, host);
    });
  }
  let attached;
  try {
    attached = await attachGatewayToServer(targetServer, {
      path: wsPath, verifyClient, tlsOptions, ...rest,
    });
  } catch (err) {
    if (ownsServer) { try { targetServer.close(); } catch { /* ignore */ } }
    throw err;
  }
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await attached.close();
    if (ownsServer) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
        const t = setTimeout(() => { try { targetServer.closeAllConnections?.(); } catch { /* ignore */ } finish(); }, 1000);
        t.unref?.();
        try { targetServer.close(() => finish()); } catch { finish(); }
      });
    }
  }
  const addr = typeof targetServer.address === 'function' ? targetServer.address() : null;
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  const isTls = typeof targetServer.setSecureContext === 'function';
  return {
    server: targetServer,
    ownsServer,
    wsServer: attached.wsServer,
    host,
    port: actualPort,
    isTls,
    connections: attached.connections,
    close,
    get closed() { return closed; },
  };
}

/**
 * Start direct HTTPS/WSS remote access.
 * Options: config, localBaseUrl, hostKey, room?, psk?, host?, port?, cert?, key?,
 *   allowedHosts?, publicHost?, mobileDir?, fetchImpl?, memory?, jobManager?, registry?, audit?,
 *   devices?, devicesPath?, limits?, timeoutMs?, maxFrameBytes?, maxPlaintextBytes?, tlsOptions?
 */
export async function startDirectRemote({
  config = null,
  localBaseUrl,
  hostKey,
  room = null,
  psk = null,
  host = null,
  port = null,
  cert = null,
  key = null,
  allowedHosts = null,
  publicHost = null,
  mobileDir = DEFAULT_MOBILE_DIR,
  fetchImpl = null,
  memory = null,
  jobManager = null,
  registry = null,
  audit = null,
  devices = [],
  devicesPath = null,
  limits = null,
  timeoutMs = 10000,
  maxFrameBytes = DEFAULT_MAX_PAYLOAD,
  maxPlaintextBytes = MAX_PLAINTEXT_BYTES,
  tlsOptions = null,
  path: wsPath = '/ws',
} = {}) {
  const direct = config?.remote?.direct || {};
  const useCert = cert ?? direct.cert;
  const useKey = key ?? direct.key;
  if (!useCert || !useKey) {
    throw new RemoteError(
      'TLS_CONFIG',
      '直连模式需要用户提供的 TLS 证书与私钥：请在 config.remote.direct.cert / key（或参数 cert/key）提供受信任 PEM 文件路径或 PEM 内容；缺失时拒绝启动，本服务不会自动生成自签名证书',
    );
  }
  const resolvedCert = loadTlsPem(useCert, 'cert');
  const resolvedKey = loadTlsPem(useKey, 'key');
  if (!resolvedCert || !resolvedKey) {
    throw new RemoteError('TLS_CONFIG', 'TLS 证书或私钥为空');
  }
  const listenHost = host ?? direct.host ?? '127.0.0.1';
  const listenPort = port ?? direct.port ?? 8443;
  const identity = resolveHostKey(config, hostKey);
  const targetRoom = room ?? (config?.remote?.room || generateRoom());
  if (!ROOM_RE.test(targetRoom)) throw new RemoteError('BAD_ROOM', 'room 必须匹配 ^[A-Za-z0-9_-]{16,64}$');
  const targetPsk = psk ?? (config?.remote?.psk || generatePsk());
  decodePsk(targetPsk);
  const hosts = allowedHosts ?? direct.allowedHosts ?? [];
  const allowedList = Array.isArray(hosts) ? hosts.filter((h) => typeof h === 'string' && h.trim()) : [];

  const server = https.createServer({ cert: resolvedCert, key: resolvedKey, ...(tlsOptions || {}) }, (req, res) => {
    serveMobile(req, res, mobileDir);
  });
  server.on('clientError', (err, socket) => {
    try { socket.destroy(); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, listenHost);
  });
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : listenPort;

  let attached;
  try {
    attached = await attachGatewayToServer(server, {
      path: wsPath,
      verifyClient(req) {
        const verdict = checkDirectOrigin(req, { allowedHosts: allowedList });
        if (!verdict.ok) return { status: 403, message: `Forbidden: ${verdict.reason}` };
        return true;
      },
      localBaseUrl,
      fetchImpl,
      hostKey: identity,
      room: targetRoom,
      psk: targetPsk,
      devices,
      devicesPath,
      config: config || {},
      memory,
      jobManager,
      registry,
      audit,
      limits,
      timeoutMs,
      helloTimeoutMs: timeoutMs,
      maxFrameBytes,
      maxPlaintextBytes,
      transportLabel: 'direct',
    });
  } catch (err) {
    try { server.close(); } catch { /* ignore */ }
    throw err;
  }

  const urlHostRaw = publicHost || (listenHost === '0.0.0.0' || listenHost === '::' ? '127.0.0.1' : listenHost);
  const urlHost = urlHostRaw.includes(':') && !urlHostRaw.startsWith('[') ? `[${urlHostRaw}]` : urlHostRaw;
  const directUrl = `wss://${urlHost}:${actualPort}${wsPath}`;
  const pskNorm = decodePsk(targetPsk).toString('base64url');
  let directClosed = false;
  async function closeDirect() {
    if (directClosed) return;
    directClosed = true;
    await attached.close();
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
      const t = setTimeout(() => { try { server.closeAllConnections?.(); } catch { /* ignore */ } finish(); }, 1000);
      t.unref?.();
      try { server.close(() => finish()); } catch { finish(); }
    });
  }
  const controller = {
    server,
    host: listenHost,
    port: actualPort,
    url: directUrl,
    directUrl,
    room: targetRoom,
    psk: pskNorm,
    hostPub: identity.publicKeyB64,
    connections: attached.connections,
    get connectedCount() { return [...attached.connections].filter((r) => r.session && !r.closed).length; },
    makeInvite(extra = {}) {
      return createInvite({
        room: targetRoom,
        psk: pskNorm,
        hostPub: identity.publicKeyB64,
        directUrl,
        ...extra,
      });
    },
    get invite() { return controller.makeInvite(); },
    close: closeDirect,
  };
  return controller;
}

export default { startDirectRemote, startGateway, checkDirectOrigin };
