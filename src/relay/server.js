/**
 * SPA Relay server — zero third-party dependencies.
 *
 * A blind relay: it pairs one host and one client per room and forwards raw
 * WebSocket frames (text as text, binary as binary) without parsing, decrypting
 * or storing the E2EE payload. Rooms are ephemeral; endpoints are capped at one
 * host + one client, and disconnecting one side closes the other so it can
 * reconnect and re-handshake.
 *
 * Endpoint: /ws?role=host&room=<room> | /ws?role=client&room=<room>
 *   room must match ^[A-Za-z0-9_-]{16,64}$
 *
 * Security:
 *   - Non-loopback listen addresses require TLS (cert + key); otherwise startup
 *     is refused with a clear error. Self-signed certificates are never generated.
 *   - 512 KiB max frame payload, per-connection token-bucket rate limit,
 *     30s ping heartbeat and 90s idle close (configurable for tests).
 *
 * CLI:
 *   node src/relay/server.js --host 0.0.0.0 --port 9443 --cert cert.pem --key key.pem
 */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createWebSocketServer,
  loadTlsPem,
  DEFAULT_MAX_PAYLOAD,
  WS_READY_STATE,
} from '../remote/ws.js';
import { RemoteError, ROOM_RE } from '../remote/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MOBILE_DIR = path.join(REPO_ROOT, 'src', 'mobile');

export const RELAY_PATH = '/ws';
export const RELAY_MAX_PAYLOAD = DEFAULT_MAX_PAYLOAD;

function isLoopbackHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStaticFrom(rootDir, urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return { status: 400, body: null };
  }
  if (rel.includes('\0') || rel.includes('\\')) return { status: 400, body: null };
  if (rel === '/m' || rel === '/m/') rel = '/m/index.html';
  if (!rel.startsWith('/m/')) return { status: 404, body: null };
  const sub = rel.slice('/m/'.length);
  const parts = sub.split('/');
  if (parts.some((p) => p === '..' || p === '.')) return { status: 400, body: null };
  const candidate = path.resolve(rootDir, sub);
  const rootResolved = path.resolve(rootDir);
  if (candidate !== rootResolved && !candidate.startsWith(rootResolved + path.sep)) {
    return { status: 403, body: null };
  }
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return { status: 404, body: null };
  }
  let realRoot = rootResolved;
  try { realRoot = fs.realpathSync(rootDir); } catch { /* root missing */ }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return { status: 403, body: null };
  let stat;
  try { stat = fs.statSync(real); } catch { return { status: 404, body: null }; }
  if (!stat.isFile()) return { status: 404, body: null };
  return { status: 200, file: real, size: stat.size, mime: MIME_TYPES[path.extname(real).toLowerCase()] || 'application/octet-stream' };
}

function defaultOnRequest({ mobileDir, getStats }) {
  return (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD' });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
      }
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/' || url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ name: 'spa-relay', ok: true, ...getStats() }));
        return;
      }
      if (url.pathname === '/m' || url.pathname.startsWith('/m/')) {
        const r = serveStaticFrom(mobileDir, url.pathname);
        if (r.status !== 200) {
          res.writeHead(r.status, { 'content-type': 'application/json; charset=utf-8' });
          res.end(r.status === 404 ? JSON.stringify({ error: 'Not Found' }) : '');
          return;
        }
        const headers = {
          'content-type': r.mime,
          'content-length': r.size,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-cache',
        };
        res.writeHead(200, headers);
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(r.file).on('error', () => { try { res.destroy(); } catch { /* ignore */ } }).pipe(res);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    } catch {
      try {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'internal error' }));
      } catch { /* ignore */ }
    }
  };
}

/**
 * Start the relay server.
 *
 * @param {object} opts
 * @param {string} [opts.host='127.0.0.1'] listen address
 * @param {number} [opts.port=9443] port (0 picks a free port)
 * @param {string|Buffer} [opts.cert] TLS certificate PEM text or path
 * @param {string|Buffer} [opts.key] TLS private key PEM text or path
 * @param {boolean} [opts.silent=false] suppress the "listening" log line
 * @param {string} [opts.path='/ws'] upgrade path
 * @param {string} [opts.mobileDir] directory served under /m/ (default src/mobile)
 * @param {number} [opts.pingIntervalMs=30000]
 * @param {number} [opts.idleTimeoutMs=90000]
 * @param {{capacity?:number, refillPerSec?:number}} [opts.rateLimit]
 * @param {number} [opts.maxPayload=524288]
 * @param {boolean} [opts.tlsOptions] extra https options (e.g. ca)
 */
export async function startRelay({
  host = '127.0.0.1',
  port = 9443,
  cert = null,
  key = null,
  silent = false,
  path: wsPath = RELAY_PATH,
  mobileDir = DEFAULT_MOBILE_DIR,
  pingIntervalMs = 30000,
  idleTimeoutMs = 90000,
  rateLimit = null,
  maxPayload = RELAY_MAX_PAYLOAD,
  tlsOptions = null,
  logger = null,
} = {}) {
  if (typeof host !== 'string' || !host.trim()) throw new RemoteError('BAD_ARG', 'host must be a non-empty string');
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
    throw new RemoteError('BAD_ARG', `invalid port: ${port}`);
  }
  const hasCert = cert !== null && cert !== undefined && cert !== '';
  const hasKey = key !== null && key !== undefined && key !== '';
  if (hasCert !== hasKey) throw new RemoteError('TLS_CONFIG', 'TLS 需要同时提供 cert 与 key');
  const loopback = isLoopbackHost(host);
  if (!loopback && !(hasCert && hasKey)) {
    throw new RemoteError(
      'TLS_REQUIRED',
      `拒绝在非回环地址 ${host} 上以明文启动 Relay：请提供 --cert 与 --key（受信任证书或前置 TLS 反向代理），本服务不会自动生成自签名证书用于公网`,
    );
  }
  let tlsCert = null;
  let tlsKey = null;
  if (hasCert && hasKey) {
    tlsCert = loadTlsPem(cert, 'cert');
    tlsKey = loadTlsPem(key, 'key');
    if (!tlsCert || !tlsKey) throw new RemoteError('TLS_CONFIG', 'TLS 证书或私钥为空');
  }

  const log = typeof logger === 'function' ? logger : (!silent ? (...a) => console.log(...a) : () => {});
  const rooms = new Map();
  const metrics = { connections: 0, rejected: 0, forwardedMessages: 0, forwardedBytes: 0, rateLimited: 0, peerDisconnects: 0 };

  const getStats = () => ({
    rooms: rooms.size,
    activeConnections: [...rooms.values()].reduce((n, r) => n + (r.host ? 1 : 0) + (r.client ? 1 : 0), 0),
    ...metrics,
  });

  const roomEndpoint = (room, role) => {
    if (!ROOM_RE.test(room || '')) {
      throw new RemoteError('BAD_ROOM', 'room 必须匹配 ^[A-Za-z0-9_-]{16,64}$');
    }
    const r = rooms.get(room);
    return r ? r[role] : null;
  };

  const isOpen = (ws) => Boolean(ws) && ws.readyState === WS_READY_STATE.OPEN;

  const clearEndpoint = (room, role, ws) => {
    const r = rooms.get(room);
    if (!r) return;
    if (ws && r[role] !== ws) return;
    r[role] = null;
    if (!isOpen(r.host) && !isOpen(r.client)) rooms.delete(room);
  };

  const wsServer = await createWebSocketServer({
    host,
    port: portNum,
    cert: tlsCert,
    key: tlsKey,
    tlsOptions: tlsOptions || null,
    path: wsPath,
    maxPayload,
    onRequest: defaultOnRequest({ mobileDir, getStats }),
    verifyClient(req, url) {
      const role = url.searchParams.get('role');
      const room = url.searchParams.get('room');
      if (role !== 'host' && role !== 'client') {
        metrics.rejected++;
        return { status: 400, message: 'role must be host or client' };
      }
      if (typeof room !== 'string' || !ROOM_RE.test(room)) {
        metrics.rejected++;
        return { status: 400, message: 'invalid room' };
      }
      const existing = rooms.get(room);
      const mine = existing ? existing[role] : null;
      if (isOpen(mine)) {
        metrics.rejected++;
        return { status: 409, message: `${role} already connected for room` };
      }
      return true;
    },
    onConnection(ws, req, url) {
      const role = url.searchParams.get('role');
      const room = url.searchParams.get('room');
      let entry = rooms.get(room);
      if (!entry) {
        entry = { host: null, client: null };
        rooms.set(room, entry);
      }
      // Drop stale endpoints that are no longer open.
      if (entry.host && !isOpen(entry.host)) entry.host = null;
      if (entry.client && !isOpen(entry.client)) entry.client = null;
      if (entry[role] && isOpen(entry[role])) {
        // Should be prevented by verifyClient; fail closed if it ever races.
        metrics.rejected++;
        try { ws.close(4009, 'role already connected'); } catch { /* ignore */ }
        return;
      }
      entry[role] = ws;
      metrics.connections++;
      ws.room = room;
      ws.role = role;

      // Per-connection token bucket.
      const capacity = Math.max(1, Number(rateLimit?.capacity ?? 200) || 200);
      const refillPerSec = Math.max(0.001, Number(rateLimit?.refillPerSec ?? 100) || 100);
      let tokens = capacity;
      let lastRefill = Date.now();
      const takeToken = () => {
        const now = Date.now();
        tokens = Math.min(capacity, tokens + ((now - lastRefill) / 1000) * refillPerSec);
        lastRefill = now;
        if (tokens < 1) return false;
        tokens -= 1;
        return true;
      };

      ws.on('message', (data, isBinary) => {
        if (!takeToken()) {
          metrics.rateLimited++;
          try { ws.close(4029, 'rate limit exceeded'); } catch { /* ignore */ }
          return;
        }
        const peer = roomEndpoint(room, role === 'host' ? 'client' : 'host');
        if (!isOpen(peer)) return; // no peer yet: drop silently (host waits for client)
        try {
          if (isBinary) {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
            metrics.forwardedBytes += buf.length;
            peer.send(buf);
          } else {
            const text = typeof data === 'string' ? data : String(data);
            metrics.forwardedBytes += Buffer.byteLength(text, 'utf8');
            peer.send(text);
          }
          metrics.forwardedMessages++;
        } catch {
          try { ws.close(1011, 'forward failed'); } catch { /* ignore */ }
        }
      });

      ws.on('error', () => { /* close handler cleans up */ });

      ws.on('close', () => {
        const entryNow = rooms.get(room);
        if (!entryNow || entryNow[role] !== ws) return;
        const peer = entryNow[role === 'host' ? 'client' : 'host'];
        clearEndpoint(room, role, ws);
        if (isOpen(peer)) {
          metrics.peerDisconnects++;
          try { peer.close(1001, 'peer disconnected'); } catch { /* ignore */ }
        }
      });
    },
  });

  const actualPort = wsServer.port;
  const isTls = Boolean(tlsCert && tlsKey);
  const scheme = isTls ? 'wss' : 'ws';
  const url = `${scheme}://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${actualPort}${wsPath}`;
  const server = wsServer.server;

  let heartbeatTimer = null;
  if (pingIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const ws of [...wsServer.clients]) {
        const idle = now - (ws.lastActivityAt || now);
        if (idleTimeoutMs > 0 && idle > idleTimeoutMs) {
          try { ws.close(1001, 'idle timeout'); } catch { /* ignore */ }
          continue;
        }
        try {
          if (ws.readyState === WS_READY_STATE.OPEN) ws.ping(Buffer.from('spa-relay'));
        } catch { /* ignore */ }
      }
    }, pingIntervalMs);
    heartbeatTimer.unref?.();
  }
  if (!silent) log(`[relay] listening on ${url} (${isTls ? 'TLS' : 'plaintext loopback'})`);

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    rooms.clear();
    await wsServer.close();
  }

  return {
    server,
    wsServer,
    host,
    port: actualPort,
    url,
    isTls,
    rooms,
    get connectedRooms() { return rooms.size; },
    getStats,
    close,
    get closed() { return closed; },
  };
}

// --- CLI ---------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--silent') { opts.silent = true; continue; }
    if (!arg.startsWith('--')) throw new RemoteError('BAD_ARG', `unknown argument: ${arg}`);
    const eq = arg.indexOf('=');
    let key;
    let value;
    if (eq > 0) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      value = argv[++i];
      if (value === undefined) throw new RemoteError('BAD_ARG', `missing value for --${key}`);
    }
    if (key === 'host') opts.host = value;
    else if (key === 'port') opts.port = Number(value);
    else if (key === 'cert') opts.cert = value;
    else if (key === 'key') opts.key = value;
    else if (key === 'path') opts.path = value;
    else if (key === 'mobile-dir') opts.mobileDir = value;
    else if (key === 'ping-interval-ms') opts.pingIntervalMs = Number(value);
    else if (key === 'idle-timeout-ms') opts.idleTimeoutMs = Number(value);
    else throw new RemoteError('BAD_ARG', `unknown option: --${key}`);
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node src/relay/server.js [--host 127.0.0.1] [--port 9443] [--cert cert.pem --key key.pem] [--silent]');
      console.log('Non-loopback hosts require --cert and --key; plaintext is only allowed on loopback.');
    } else {
      const relay = await startRelay({
        host: opts.host || '127.0.0.1',
        port: opts.port === undefined ? 9443 : opts.port,
        cert: opts.cert ?? process.env.SPA_RELAY_CERT ?? null,
        key: opts.key ?? process.env.SPA_RELAY_KEY ?? null,
        path: opts.path,
        mobileDir: opts.mobileDir,
        pingIntervalMs: opts.pingIntervalMs,
        idleTimeoutMs: opts.idleTimeoutMs,
        silent: Boolean(opts.silent),
      });
      const shutdown = () => { relay.close().finally(() => process.exit(0)); };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    }
  } catch (err) {
    console.error(`[relay] ${err?.message || err}`);
    process.exitCode = 1;
  }
}

export default { startRelay, RELAY_PATH, RELAY_MAX_PAYLOAD };
