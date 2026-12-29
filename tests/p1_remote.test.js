import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';

import {
  PROTOCOL_VERSION,
  MAX_PLAINTEXT_BYTES,
  RemoteError,
  HandshakeError,
  b64urlEncode,
  b64urlDecode,
  generateIdentity,
  generateEphemeralKeyPair,
  loadOrCreateHostIdentity,
  generateRoom,
  generatePsk,
  decodePsk,
  createInvite,
  validateInvite,
  encodeInvite,
  encodeInviteFragment,
  decodeInvite,
  parseInvite,
  performHostHandshake,
  performClientHandshake,
  encodeFrame,
  decodeFrame,
  FrameChannel,
  createHostFrameChannel,
  createClientFrameChannel,
  deriveSessionKeys,
} from '../src/remote/crypto.js';
import {
  resolveHostKeyPath,
  resolveDevicesPath,
  readDevicesFile,
  loadAuthorizedDevices,
  saveAuthorizedDevice,
} from '../src/remote/devices.js';
import {
  attachHostSession,
  attachClientSession,
  createWsJsonTransport,
  MAX_WS_TEXT_BYTES,
} from '../src/remote/session.js';
import {
  createWebSocketServer,
  connectWebSocket,
  WS_READY_STATE,
  DEFAULT_MAX_PAYLOAD,
} from '../src/remote/ws.js';
import {
  createGateway,
  dispatchRpc,
  RPC_METHODS,
  RPC_ERRORS,
  RpcError,
  redactSecrets,
  sanitizeErrorMessage,
} from '../src/remote/gateway.js';
import { startDirectRemote, startGateway, checkDirectOrigin } from '../src/remote/direct.js';

// ---------------------------------------------------------------------------
// Offline fixtures and helpers (self-signed cert for tests only)
// ---------------------------------------------------------------------------

const TEST_CERT = "-----BEGIN CERTIFICATE-----\nMIIC7jCCAdagAwIBAgIUS/eI7gb/uBna4lmTIwVVFKP372UwDQYJKoZIhvcNAQEL\nBQAwADAeFw0yNjEyMjkxMjIyNDZaFw0zNjEyMjYxMjIyNDZaMAAwggEiMA0GCSqG\nSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDWzUUi7K6+YgC2rRLoxVeo4qVxrn8KlDkB\nWhtTAyQr4omjEX5kWJb+I/Qzzf3Je9LD5Sb4VYEBI53O3W4alfec9uJqc84ufv++\nVF6FH7AqMD4zx105Gx7CDtrc1ZF2yT2VKN4OuH3DhsYuCrI5U6PXI0gR+eBSoQ3s\nkEkCwiyK6b6PAAZkABxh38mQBVx2+dDaVdtMoPl9Im943n7iThNPJg+sNzhztZwG\nc8jOlpdZApoKiUUX0SnWCC88SFBQ9/O/M62Pw0q0E2jc18t7gmb13WcauNIQLvct\nmKpkZukF+vHJMXNrxeE3tulUW6Y9IjlfL1G+snK+J+Q4eDjqYjRzAgMBAAGjYDBe\nMB0GA1UdDgQWBBTlCLNqU2onELNCglRqhw4ntLMuhTAPBgNVHRMBAf8EBTADAQH/\nMCwGA1UdEQQlMCOCCWxvY2FsaG9zdIcEfwAAAYcQAAAAAAAAAAAAAAAAAAAAATAN\nBgkqhkiG9w0BAQsFAAOCAQEAo/0R3Xqm3bJBvIqlaL7MOKGRjcxpKU8Fq0gw/7Rg\na4U20MQikbDzSJYG1kLihmrps0Q6HZvXw8t9BGDtxh0vJyizYWj32f8qUHmVyZss\nG+XM5EBPL2KXAYjtt5T2TgVTyxDrZMno7/SpXzWGORr2P97VAah+0V/g+aBtA2DS\nJ5v7dZUv23vUxvYSFn4ee/bGn8CsgcHXi1OCQWlPNsFt/5KTgMh+cQU+wS6EbHnW\nZQJhfFG+WtQpLfuZ94NrzZhsAJva2LZykRi+P323QA7l1vo4+vmpvD3KoLIjIuPY\nZQU4PI6+3N7Ja8EF6CjwHP/KlXohAS3zvqaFjCrwyKMehg==\n-----END CERTIFICATE-----";
const TEST_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDWzUUi7K6+YgC2\nrRLoxVeo4qVxrn8KlDkBWhtTAyQr4omjEX5kWJb+I/Qzzf3Je9LD5Sb4VYEBI53O\n3W4alfec9uJqc84ufv++VF6FH7AqMD4zx105Gx7CDtrc1ZF2yT2VKN4OuH3DhsYu\nCrI5U6PXI0gR+eBSoQ3skEkCwiyK6b6PAAZkABxh38mQBVx2+dDaVdtMoPl9Im94\n3n7iThNPJg+sNzhztZwGc8jOlpdZApoKiUUX0SnWCC88SFBQ9/O/M62Pw0q0E2jc\n18t7gmb13WcauNIQLvctmKpkZukF+vHJMXNrxeE3tulUW6Y9IjlfL1G+snK+J+Q4\neDjqYjRzAgMBAAECggEABD85XPKQlU1dq/AxK0nK9ufJ01C9OOiOGsCCBkISy7RB\nUrc3mYc8G8yOVs5WOWKa+Vt9066tuDaVraNP6+mReCJ7piiOAIP1Ob5gh7zTzxQx\nkbnmEURJnrR4VLWY5xFYTOZ0fiBTO6APFfiTF4X++4drlyO0euFynqVPDXkj+RXh\nzZQp8KO1+81unt5igN7TNLMDj2T0jzTsblgHVV8cFyxy+F+qN3Mtc2Av+XdcAzvE\np8yLohT219Qq3fDdJrl1g57Foqx/7v8g+9UVtXYUGwJyCR2jND7prWV/jnuS1i4j\n/l76IFq91hYSoHVjCGHFZwpmqnYA4i/5GrHapUQ88QKBgQD/+s5Amzlo2+zdFStz\nPKQACd38P2aUBWsw80WDFRCGn6zBNonioHEuwZMvV8sDUoCGL3V0y7ymD6/nhQ0L\nhAG5MWaN8vQg/6UU84m6olYHHNwpHIK6tBTXctFAIUGSdqkLt5U7N6rH/t3SNqR2\ndPsmRdOAOVC4TGOx8SL0ie676wKBgQDW0aD5zFcuag450h0SHoUYSlp9NMqdDt1i\nn6Vyy1BhBzVI8piBLQlQPTafnIZxHxhfC/kpytCRHQdWkpU/3ehtjk6ZrlnHpPaA\nEUKyl7bwSAy481lU4vx1aYOk3f8o9J1w4xTlGXnJQc1SzDGv2a7/PizXK9vFcKPE\nsfNzRGtvmQKBgQCNy5GayiFYC5M+uC5UbD/wYYbc5wXccs/40pkrzmxUFnksohhp\nODTaEJKGhBxJ39af/gQTSZRbbI8lMVeTjHEj89B6Sx2edd4tJ+agQrJiyELQZyGn\naH+vBMQSwRlAl4h2nCAHKIPquyyG+IvLrms8vSs2eQlUvcPv2sJhMVLUNwKBgA1x\nPraC7+2qm0tI96K7oC598J2nIQqk9HuIa+z8BgKcVdxDugFTVSLdQb7JJ6yKepbw\nA952n4iFHYFwWMCPXU0Fu6toOpwAmaA39EmCruLoT0t/htaGAbBDMwatEZt5eySm\nQRd4+aL7aCLHPlC3uXilZl7skqsPOmBDlm1fGa35AoGBAMfbH6PW7DLU6inby+vF\nf4hbn0ehtEu60gB9N2Meg7augMld+TeM9FGTbC0uNAEHxds1e7B+dZ8xrNSlduE9\nP1dsPB7JV2dx7gTCVpGsKWl74ubUQ9/HD7A5tFDbnlhXqdBVdqhqQGJJ/mRYvF+x\nclbxr6lEk+3JbJ9+wXGJJuS1\n-----END PRIVATE KEY-----";

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `spa-p1-remote-${prefix}-`));
}

async function rmWithRetry(dir) {
  for (let i = 0; i < 8; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
    }
    await sleep(intervalMs);
  }
}

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
}

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected promise to reject');
}

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.peer = null;
    this.readyState = 1;
    this.closed = false;
    this._closeEmitted = false;
  }
  send(data) {
    if (this.closed || this.readyState !== 1) throw new Error('ws closed');
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    const peer = this.peer;
    queueMicrotask(() => {
      if (peer && !peer.closed && peer.readyState === 1) peer.emit('message', text, false);
    });
  }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    queueMicrotask(() => {
      if (!this._closeEmitted) {
        this._closeEmitted = true;
        this.emit('close', code, reason);
      }
      if (this.peer && !this.peer.closed) this.peer.close(code, reason);
    });
  }
  terminate() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    queueMicrotask(() => {
      if (!this._closeEmitted) {
        this._closeEmitted = true;
        this.emit('close', 1006, '');
      }
    });
  }
  ping() {}
}

function makeWsPair() {
  const a = new FakeWs();
  const b = new FakeWs();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

function makeQueueTransport() {
  const t = { queue: [], waiters: [], closed: false, peer: null, sent: [] };
  t.send = (obj) => {
    t.sent.push(obj);
    const peer = t.peer;
    if (!peer || peer.closed) return;
    const copy = JSON.parse(JSON.stringify(obj));
    queueMicrotask(() => {
      if (peer.closed) return;
      if (peer.waiters.length) {
        const w = peer.waiters.shift();
        if (w.timer) clearTimeout(w.timer);
        w.resolve(copy);
      } else {
        peer.queue.push(copy);
      }
    });
  };
  t.recv = (timeoutMs = 10000) => {
    if (t.queue.length) return Promise.resolve(t.queue.shift());
    if (t.closed) return Promise.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        w.timer = setTimeout(() => {
          const i = t.waiters.indexOf(w);
          if (i >= 0) t.waiters.splice(i, 1);
          reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
        }, timeoutMs);
      }
      t.waiters.push(w);
    });
  };
  t.close = () => {
    t.closed = true;
    while (t.waiters.length) {
      const w = t.waiters.shift();
      if (w.timer) clearTimeout(w.timer);
      w.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
    }
  };
  return t;
}

function makeTransportPair() {
  const a = makeQueueTransport();
  const b = makeQueueTransport();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

function wrapTransport(t, hook) {
  return {
    send: (obj) => t.send(obj),
    recv: async (timeoutMs) => {
      const msg = await t.recv(timeoutMs);
      return hook ? hook(msg) : msg;
    },
    close: () => t.close(),
  };
}

async function runHandshake({ hostKey, invite, hostHook = null, clientHook = null, hostOpts = {}, clientOpts = {} } = {}) {
  const [ht, ct] = makeTransportPair();
  const hostP = performHostHandshake({
    transport: wrapTransport(ht, hostHook),
    hostKey,
    room: invite.room,
    psk: invite.psk,
    devices: [],
    timeoutMs: 400,
    helloTimeoutMs: 400,
    ...hostOpts,
  });
  const clientP = performClientHandshake({
    transport: wrapTransport(ct, clientHook),
    room: invite.room,
    psk: invite.psk,
    hostPub: invite.hostPub,
    timeoutMs: 300,
    ...clientOpts,
  });
  const [hr, cr] = await Promise.allSettled([hostP, clientP]);
  return { hr, cr, ht, ct };
}

function makeInviteFixture(extra = {}) {
  const host = generateIdentity();
  const room = generateRoom();
  const psk = generatePsk();
  const invite = createInvite({
    room,
    psk,
    hostPub: host.publicKeyB64,
    relayUrl: 'wss://relay.example.test/ws',
    ...extra,
  });
  return { host, room, psk, invite };
}

// Raw RFC6455 client over net, for masking / fragmentation / control frames.
function rawFrame({ fin = true, opcode = 1, payload = Buffer.alloc(0), masked = true, maskKey = null }) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const b0 = (fin ? 0x80 : 0) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0;
  let header;
  if (data.length < 126) header = Buffer.from([b0, maskBit | data.length]);
  else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  if (!masked) return Buffer.concat([header, data]);
  const key = maskKey || crypto.randomBytes(4);
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, out]);
}

function rawConnect(port, wsPath = '/', extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('error', reject);
    socket.once('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const lines = [
        `GET ${wsPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      for (const [k, v] of Object.entries(extraHeaders)) lines.push(`${k}: ${v}`);
      lines.push('', '');
      socket.write(lines.join('\r\n'));
      let buf = Buffer.alloc(0);
      let handshakeDone = false;
      const frames = [];
      const waiters = [];
      const deliver = (f) => {
        if (waiters.length) waiters.shift().resolve(f);
        else frames.push(f);
      };
      const parse = () => {
        for (;;) {
          if (buf.length < 2) return;
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < off + 2) return;
            len = buf.readUInt16BE(off);
            off += 2;
          } else if (len === 127) {
            if (buf.length < off + 8) return;
            const big = buf.readBigUInt64BE(off);
            off += 8;
            if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('too large');
            len = Number(big);
          }
          let maskKey = null;
          if (masked) {
            if (buf.length < off + 4) return;
            maskKey = Buffer.from(buf.subarray(off, off + 4));
            off += 4;
          }
          if (buf.length < off + len) return;
          let payload = Buffer.from(buf.subarray(off, off + len));
          if (masked) {
            for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3];
          }
          buf = buf.subarray(off + len);
          deliver({ fin, opcode, payload, masked });
        }
      };
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!handshakeDone) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const head = buf.subarray(0, idx).toString('utf8');
          buf = buf.subarray(idx + 4);
          handshakeDone = true;
          const status = Number((/^HTTP\/1\.1 (\d{3})/.exec(head) || [])[1] || 0);
          if (status !== 101) {
            reject(new Error(`upgrade failed: ${status} ${head.split('\r\n')[0]}`));
            return;
          }
          const accept = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(head);
          const expected = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
          if (!accept || accept[1].trim() !== expected) {
            reject(new Error('bad Sec-WebSocket-Accept'));
            return;
          }
          resolve(api);
          parse();
        } else {
          parse();
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        for (const f of frames) f.done = true;
      });
      const api = {
        socket,
        sendFrame(opts) {
          socket.write(rawFrame(opts));
        },
        nextFrame(timeoutMs = 2000) {
          if (frames.length) return Promise.resolve(frames.shift());
          return new Promise((resolve, reject) => {
            const w = { resolve, reject, timer: null };
            w.timer = setTimeout(() => {
              const i = waiters.indexOf(w);
              if (i >= 0) waiters.splice(i, 1);
              reject(new Error('raw frame timeout'));
            }, timeoutMs);
            waiters.push(w);
          });
        },
        close() {
          try { socket.destroy(); } catch { /* ignore */ }
        },
      };
    });
  });
}

// Mock local HTTP/SSE API used by gateway tests (no real server/network).
function startMockApi() {
  const requests = [];
  const state = { chatStreams: [], sseMode: 'normal', skills404: true };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = null;
      if (rawBody) {
        try { body = JSON.parse(rawBody); } catch { body = rawBody; }
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      const rec = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        body,
        headers: { ...req.headers },
      };
      requests.push(rec);
      if (url.pathname === '/api/chat') {
        if (body && body.message === 'bad-http') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid token sk-live-SECRETSECRET123456 and Bearer abc.def.ghi' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
        const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        const runId = (body && body.message === 'run-error') ? 'run-err' : (body && body.message === 'stall' ? 'run-stall' : 'run-xyz');
        const mode = body && body.message === 'run-error' ? 'error' : (body && body.message === 'stall' ? 'stall' : state.sseMode);
        const stream = {
          runId,
          send,
          res,
          finish(extra = {}) {
            if (extra.error) {
              send({ type: 'error', runId, message: 'provider failed: api_key=abc123secret', code: 'PROVIDER_ERROR' });
            } else if (extra.cancelled) {
              send({ type: 'cancelled', runId });
            } else {
              send({ type: 'done', runId, taskId: 't-42', usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } });
            }
            res.end();
          },
        };
        if (mode === 'normal') {
          send({ type: 'run_start', runId, sessionId: body.sessionId || 's-1' });
          send({ type: 'delta', runId, text: 'Hel' });
          send({ type: 'delta', runId, text: 'lo' });
          send({ type: 'tool_start', runId, tool: 'read_file' });
          send({ type: 'done', runId, taskId: 't-42', usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } });
          res.end();
          return;
        }
        if (mode === 'error') {
          send({ type: 'run_start', runId, sessionId: 's-1' });
          send({ type: 'error', runId, message: 'provider failed: api_key=abc123secret', code: 'PROVIDER_ERROR' });
          res.end();
          return;
        }
        if (mode === 'stall') {
          send({ type: 'run_start', runId, sessionId: body.sessionId || 's-1' });
          send({ type: 'delta', runId, text: 'partial' });
          state.chatStreams.push(stream);
          return;
        }
      }
      if (url.pathname === '/api/skills' && state.skills404) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      if (url.pathname === '/api/hang') {
        // Not a real RPC path; used via a fake fetch below.
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), body }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        state,
        close: () => new Promise((r) => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          server.close(() => r());
        }),
      });
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function closeHttpServer(server) {
  await new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    try { server.close(() => resolve()); } catch { resolve(); }
  });
}

// ---------------------------------------------------------------------------
// crypto.js
// ---------------------------------------------------------------------------

test('crypto: plaintext frame roundtrip / tamper / direction / replay / limits', () => {
  const key = crypto.randomBytes(32);
  const frame = encodeFrame(key, 'c2h', 1, 'hello world');
  assert.equal(frame.t, 'enc');
  assert.equal(frame.d, 'c2h');
  assert.equal(frame.seq, 1);
  const pt = decodeFrame(key, 'c2h', 1, frame);
  assert.equal(pt.toString('utf8'), 'hello world');

  // wrong seq (expected 2) -> REPLAY, expected 0 -> OUT_OF_ORDER
  assert.throws(() => decodeFrame(key, 'c2h', 2, frame), (e) => e.code === 'REPLAY');
  assert.throws(() => decodeFrame(key, 'c2h', 0, frame), (e) => e.code === 'OUT_OF_ORDER');
  // wrong direction
  assert.throws(() => decodeFrame(key, 'h2c', 1, frame), (e) => e.code === 'BAD_DIRECTION');
  // wrong key
  assert.throws(() => decodeFrame(crypto.randomBytes(32), 'c2h', 1, frame), (e) => e.code === 'FRAME_AUTH_FAILED');
  // tampered ciphertext or tag
  const raw = Buffer.from(frame.ct, 'base64url');
  raw[15] ^= 0x01;
  const tampered = { ...frame, ct: raw.toString('base64url') };
  assert.throws(() => decodeFrame(key, 'c2h', 1, tampered), (e) => e.code === 'FRAME_AUTH_FAILED');
  const rawTag = Buffer.from(frame.ct, 'base64url');
  rawTag[rawTag.length - 1] ^= 0x01;
  assert.throws(() => decodeFrame(key, 'c2h', 1, { ...frame, ct: rawTag.toString('base64url') }), (e) => e.code === 'FRAME_AUTH_FAILED');
  // AAD binds direction: same ciphertext as h2c rejects
  assert.throws(() => decodeFrame(key, 'h2c', 1, { ...frame, d: 'h2c' }), (e) => e.code === 'FRAME_AUTH_FAILED');
  // oversized plaintext
  assert.throws(() => encodeFrame(key, 'c2h', 1, 'x'.repeat(MAX_PLAINTEXT_BYTES + 1)), (e) => e.code === 'TOO_LARGE');
  assert.throws(() => encodeFrame(key, 'c2h', 1, 'abcdef', { maxPlaintextBytes: 5 }), (e) => e.code === 'TOO_LARGE');
  // malformed frames
  assert.throws(() => decodeFrame(key, 'c2h', 1, null), (e) => e.code === 'BAD_FRAME');
  assert.throws(() => decodeFrame(key, 'c2h', 1, { t: 'enc', d: 'c2h', seq: 1, ct: '!!' }), (e) => e.code === 'BAD_FRAME');
  assert.throws(() => encodeFrame(key, 'xx', 1, 'a'), (e) => e.code === 'BAD_FRAME');
  assert.throws(() => encodeFrame(key, 'c2h', -1, 'a'), (e) => e.code === 'BAD_FRAME');
});

test('crypto: FrameChannel strict sequence, gap, replay and close', () => {
  const identities = { host: generateIdentity(), client: generateIdentity() };
  const keys = deriveSessionKeys({
    shared: crypto.randomBytes(32),
    room: generateRoom(),
    clientNonce: crypto.randomBytes(32).toString('base64url'),
    hostNonce: crypto.randomBytes(32).toString('base64url'),
  });
  const host = createHostFrameChannel(keys);
  const client = createClientFrameChannel(keys);
  const f1 = client.seal('one');
  assert.equal(f1.seq, 1);
  assert.equal(f1.d, 'c2h');
  assert.equal(host.open(f1).toString('utf8'), 'one');
  assert.equal(host.lastRecvSeq, 1);
  // replay
  assert.throws(() => host.open(f1), (e) => e.code === 'REPLAY');
  // gap: seal 2 and 3, deliver 3 first
  const f2 = client.seal('two');
  const f3 = client.seal('three');
  assert.throws(() => host.open(f3), (e) => e.code === 'OUT_OF_ORDER');
  // failed open must not advance seq; f2 still accepted
  assert.equal(host.open(f2).toString('utf8'), 'two');
  assert.equal(host.open(f3).toString('utf8'), 'three');
  // forged frame with future seq fails auth and does not advance state
  const forged = encodeFrame(keys.c2h, 'c2h', 4, 'evil');
  forged.ct = Buffer.from(forged.ct, 'base64url').map((b, i) => (i === 20 ? b ^ 1 : b)).toString('base64url');
  assert.throws(() => host.open(forged), (e) => e.code === 'FRAME_AUTH_FAILED');
  assert.equal(host.lastRecvSeq, 3);
  assert.equal(host.open(client.seal('four')).toString('utf8'), 'four');
  // wrong channel direction
  assert.throws(() => host.open(host.seal('loopback')), (e) => e.code === 'BAD_DIRECTION');
  host.close();
  assert.equal(host.closed, true);
  assert.throws(() => host.seal('x'), (e) => e.code === 'CLOSED');
  assert.throws(() => host.open(f3), (e) => e.code === 'CLOSED');
});

test('crypto: handshake completes, derives matching keys, rejects wrong PSK / wrong hostPub', async () => {
  const { host, invite } = makeInviteFixture();
  const clientKey = generateIdentity();
  const ok = await runHandshake({ hostKey: host.privateKey, invite, clientOpts: { clientKey } });
  assert.equal(ok.hr.status, 'fulfilled', ok.hr.reason?.message);
  assert.equal(ok.cr.status, 'fulfilled', ok.cr.reason?.message);
  assert.equal(ok.hr.value.sessionId, ok.cr.value.sessionId);
  assert.equal(ok.hr.value.newlyPaired, true);
  assert.equal(ok.cr.value.clientPub, clientKey.publicKeyB64);
  // keys interop: client seal -> host open
  const hfc = createHostFrameChannel(ok.hr.value.keys);
  const cfc = createClientFrameChannel(ok.cr.value.keys);
  assert.equal(hfc.open(cfc.seal('ping')).toString('utf8'), 'ping');
  assert.equal(cfc.open(hfc.seal('pong')).toString('utf8'), 'pong');

  // wrong PSK -> host BAD_PROOF
  const wrongPsk = generatePsk();
  const badPsk = await runHandshake({ hostKey: host.privateKey, invite, clientOpts: { psk: wrongPsk, clientKey } });
  assert.equal(badPsk.hr.status, 'rejected');
  assert.equal(badPsk.hr.reason.code, 'BAD_PROOF');
  assert.equal(badPsk.cr.status, 'rejected');

  // wrong hostPub (pin mismatch) -> client BAD_HOST_PUB
  const otherHost = generateIdentity();
  const badPin = await runHandshake({ hostKey: host.privateKey, invite, clientOpts: { hostPub: otherHost.publicKeyB64, clientKey } });
  assert.equal(badPin.cr.status, 'rejected');
  assert.equal(badPin.cr.reason.code, 'BAD_HOST_PUB');
  assert.equal(badPin.cr.reason.name, 'HandshakeError');

  // authorized device (already in whitelist) needs no PSK proof
  const noPsk = await runHandshake({
    hostKey: host.privateKey,
    invite,
    hostOpts: { devices: [clientKey.publicKeyB64] },
    clientOpts: { psk: '', clientKey },
  });
  assert.equal(noPsk.hr.status, 'fulfilled', noPsk.hr.reason?.message);
  assert.equal(noPsk.cr.status, 'fulfilled', noPsk.cr.reason?.message);
  assert.equal(noPsk.hr.value.newlyPaired, false);

  // unknown device without any PSK is refused
  const stranger = generateIdentity();
  const unauth = await runHandshake({
    hostKey: host.privateKey,
    invite,
    hostOpts: { psk: null },
    clientOpts: { psk: '', clientKey: stranger },
  });
  assert.equal(unauth.hr.status, 'rejected');
  assert.equal(unauth.hr.reason.code, 'UNAUTHORIZED');
});

test('crypto: handshake rejects tampered host signature, tampered client signature, tampered proof, wrong room', async () => {
  const { host, invite } = makeInviteFixture();
  const clientKey = generateIdentity();

  // tampered host signature in challenge
  const sigTamper = await runHandshake({
    hostKey: host.privateKey,
    invite,
    clientKey,
    clientHook: (msg) => {
      if (msg.t === 'challenge') {
        const sig = Buffer.from(msg.sig, 'base64url');
        sig[10] ^= 0xff;
        return { ...msg, sig: sig.toString('base64url') };
      }
      return msg;
    },
    clientOpts: { clientKey },
  });
  assert.equal(sigTamper.cr.status, 'rejected');
  assert.equal(sigTamper.cr.reason.code, 'BAD_SIG');

  // tampered client signature in auth
  const clientSigTamper = await runHandshake({
    hostKey: host.privateKey,
    invite,
    hostHook: (msg) => {
      if (msg.t === 'auth') {
        const sig = Buffer.from(msg.sig, 'base64url');
        sig[3] ^= 0x01;
        return { ...msg, sig: sig.toString('base64url') };
      }
      return msg;
    },
    clientOpts: { clientKey },
  });
  assert.equal(clientSigTamper.hr.status, 'rejected');
  assert.equal(clientSigTamper.hr.reason.code, 'BAD_SIG');

  // tampered proof
  const proofTamper = await runHandshake({
    hostKey: host.privateKey,
    invite,
    hostHook: (msg) => {
      if (msg.t === 'auth') {
        const proof = Buffer.from(msg.proof, 'base64url');
        proof[0] ^= 0x01;
        return { ...msg, proof: proof.toString('base64url') };
      }
      return msg;
    },
    clientOpts: { clientKey },
  });
  assert.equal(proofTamper.hr.status, 'rejected');
  assert.equal(proofTamper.hr.reason.code, 'BAD_PROOF');

  // tampered transcript (hostPub replaced in challenge) -> pin mismatch
  const pubTamper = await runHandshake({
    hostKey: host.privateKey,
    invite,
    clientHook: (msg) => (msg.t === 'challenge' ? { ...msg, hostPub: generateIdentity().publicKeyB64 } : msg),
    clientOpts: { clientKey },
  });
  assert.equal(pubTamper.cr.status, 'rejected');
  assert.equal(pubTamper.cr.reason.code, 'BAD_HOST_PUB');

  // wrong room -> host ROOM_MISMATCH
  const wrongRoom = generateRoom();
  const roomMismatch = await runHandshake({ hostKey: host.privateKey, invite, clientOpts: { room: wrongRoom, clientKey } });
  assert.equal(roomMismatch.hr.status, 'rejected');
  assert.equal(roomMismatch.hr.reason.code, 'ROOM_MISMATCH');
});

test('crypto: handshake timeout fires (host hello timeout, client challenge timeout)', async () => {
  const { host, invite } = makeInviteFixture();
  const silent = { send() {}, recv() { return new Promise(() => {}); }, close() {} };
  const t0 = Date.now();
  const hostErr = await rejection(performHostHandshake({
    transport: silent, hostKey: host.privateKey, room: invite.room, psk: invite.psk, devices: [], timeoutMs: 600, helloTimeoutMs: 40,
  }));
  assert.equal(hostErr.code, 'TIMEOUT');
  assert.ok(Date.now() - t0 >= 30 && Date.now() - t0 < 1000);

  const clientErr = await rejection(performClientHandshake({
    transport: silent, room: invite.room, psk: invite.psk, hostPub: invite.hostPub, clientKey: generateIdentity(), timeoutMs: 40,
  }));
  assert.equal(clientErr.code, 'TIMEOUT');
});

test('crypto: invite create/encode/decode/parse roundtrip and validation', () => {
  const { invite, room, psk, host } = makeInviteFixture();
  assert.equal(invite.v, PROTOCOL_VERSION);
  assert.equal(invite.room, room);
  assert.equal(invite.psk, psk);
  assert.equal(invite.hostPub, host.publicKeyB64);
  assert.equal(invite.relayUrl, 'wss://relay.example.test/ws');

  const encoded = encodeInvite(invite);
  assert.match(encoded, /^spa:\/\/pair\?d=[A-Za-z0-9_-]+$/);
  const decoded = decodeInvite(encoded);
  assert.deepEqual(decoded, invite);
  assert.deepEqual(parseInvite(encoded), invite);
  const token = encoded.slice('spa://pair?d='.length);

  const frag = encodeInviteFragment(invite);
  assert.match(frag, /^#pair=[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeInvite(frag), invite);
  const fullFrag = `https://relay.example.test/m/${frag}`;
  assert.deepEqual(decodeInvite(fullFrag), invite);

  // accepts object, JSON string, spa://pair, raw base64url
  assert.deepEqual(decodeInvite(invite), invite);
  assert.deepEqual(decodeInvite(JSON.stringify(invite)), invite);
  const dParam = `spa://pair?d=${token}`;
  assert.deepEqual(decodeInvite(dParam), invite);
  assert.deepEqual(decodeInvite(token), invite);
  assert.deepEqual(decodeInvite(`#pair=${token}`), invite);

  // invalid invites
  assert.equal(codeOf(() => decodeInvite('')), 'BAD_INVITE');
  assert.equal(codeOf(() => decodeInvite('not-an-invite!!')), 'BAD_INVITE');
  assert.equal(codeOf(() => decodeInvite('e30')), 'BAD_INVITE'); // {}
  assert.equal(codeOf(() => createInvite({ room: 'short', psk, hostPub: host.publicKeyB64 })), 'BAD_INVITE');
  assert.equal(codeOf(() => createInvite({ room, psk, hostPub: host.publicKeyB64, relayUrl: 'http://insecure.example/ws' })), 'BAD_INVITE');
  assert.equal(codeOf(() => createInvite({ room, psk, hostPub: host.publicKeyB64, relayUrl: 'wss://relay.example/ws', directUrl: 'ws://insecure.example/ws' })), 'BAD_INVITE');
  assert.equal(codeOf(() => createInvite({ room, psk: 'not-a-psk', hostPub: host.publicKeyB64, relayUrl: 'wss://relay.example/ws' })), 'BAD_PSK');
  assert.equal(codeOf(() => validateInvite({ v: 1, room, psk, hostPub: 'bad', relayUrl: 'wss://relay.example/ws' })), 'BAD_INVITE');
  // direct-only invite allowed
  const directInvite = createInvite({ room, psk, hostPub: host.publicKeyB64, directUrl: 'wss://192.168.1.5:8443/ws' });
  assert.equal(decodeInvite(encodeInvite(directInvite)).directUrl, 'wss://192.168.1.5:8443/ws');
  assert.equal(validateInvite(invite).room, room);
});

test('crypto: ephemeral ECDH keys are P-256 and ECDSA signatures are raw 64-byte r||s', () => {
  const a = generateEphemeralKeyPair();
  const b = generateEphemeralKeyPair();
  const pub = crypto.createPublicKey({ key: Buffer.from(b.publicKeyB64, 'base64url'), format: 'der', type: 'spki' });
  assert.equal(pub.asymmetricKeyType, 'ec');
  assert.equal(pub.asymmetricKeyDetails.namedCurve, 'prime256v1');
  const s1 = crypto.createECDH('prime256v1');
  const idA = generateIdentity();
  const data = crypto.randomBytes(32);
  const sig = crypto.sign('sha256', data, { key: idA.privateKey, dsaEncoding: 'ieee-p1363' });
  assert.equal(sig.length, 64);
  const rawPub = idA.publicKey;
  assert.equal(crypto.verify('sha256', data, { key: rawPub, dsaEncoding: 'ieee-p1363' }, sig), true);
  assert.equal(rawPub.export({ type: 'spki', format: 'der' }).toString('base64url'), idA.publicKeyB64);
  void a; void b; void s1;
});

// ---------------------------------------------------------------------------
// devices.js / host key persistence
// ---------------------------------------------------------------------------

test('devices: host key generated as PKCS8 PEM, persisted with 0600, reloaded stably', async () => {
  const dir = makeTmp('hostkey');
  try {
    const keyPath = path.join(dir, 'nested', 'host-key.pem');
    assert.equal(resolveHostKeyPath({ home: dir }), path.join(dir, 'data', 'remote-host-key.pem'));
    assert.equal(resolveHostKeyPath({ home: dir, remote: { hostKeyPath: keyPath } }), keyPath);
    const first = loadOrCreateHostIdentity(keyPath);
    assert.ok(typeof first.publicKeyB64 === 'string' && first.publicKeyB64.length > 40);
    const pem = fs.readFileSync(keyPath, 'utf8');
    assert.match(pem, /^-----BEGIN PRIVATE KEY-----/);
    assert.match(pem, /-----END PRIVATE KEY-----/);
    const priv = crypto.createPrivateKey(pem);
    assert.equal(priv.asymmetricKeyType, 'ec');
    assert.equal(priv.asymmetricKeyDetails.namedCurve, 'prime256v1');
    const spki = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).toString('base64url');
    assert.equal(spki, first.publicKeyB64);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(keyPath)).mode & 0o777, 0o700);
    }
    const second = loadOrCreateHostIdentity(keyPath);
    assert.equal(second.publicKeyB64, first.publicKeyB64);
    // corrupted key file must not be silently replaced
    fs.writeFileSync(keyPath, 'not a pem');
    assert.throws(() => loadOrCreateHostIdentity(keyPath), (e) => e.code === 'BAD_HOST_KEY');
    assert.equal(fs.readFileSync(keyPath, 'utf8'), 'not a pem');
  } finally {
    await rmWithRetry(dir);
  }
});

test('devices: whitelist save/load dedupe, rejects invalid keys, ignores corrupt file', async () => {
  const dir = makeTmp('devices');
  try {
    const config = { home: dir, remote: { devicesPath: path.join(dir, 'devices.json') } };
    assert.equal(resolveDevicesPath(config), path.join(dir, 'devices.json'));
    const c1 = generateIdentity().publicKeyB64;
    const c2 = generateIdentity().publicKeyB64;
    assert.deepEqual(loadAuthorizedDevices({ config }), []);
    const r1 = saveAuthorizedDevice(c1, { config });
    assert.equal(r1.added, true);
    assert.deepEqual(loadAuthorizedDevices({ config }), [c1]);
    const r1b = saveAuthorizedDevice(c1, { config });
    assert.equal(r1b.added, false);
    const r2 = saveAuthorizedDevice(c2, { config });
    assert.equal(r2.added, true);
    assert.deepEqual(loadAuthorizedDevices({ config }).sort(), [c1, c2].sort());
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, 'devices.json')).mode & 0o777, 0o600);
    }
    assert.throws(() => saveAuthorizedDevice('not-a-key', { config }), (e) => e.code === 'BAD_KEY');
    assert.throws(() => saveAuthorizedDevice('', { config }), (e) => e.code === 'BAD_KEY');
    // extra static devices from config are merged
    const c3 = generateIdentity().publicKeyB64;
    assert.deepEqual(loadAuthorizedDevices({ config: { home: dir, remote: { devicesPath: config.remote.devicesPath, devices: [c3] } } }).sort(), [c1, c2, c3].sort());
    // corrupt file -> [] and no throw
    fs.writeFileSync(path.join(dir, 'devices.json'), '{broken');
    assert.deepEqual(readDevicesFile(path.join(dir, 'devices.json')), []);
    assert.deepEqual(loadAuthorizedDevices({ config }), []);
  } finally {
    await rmWithRetry(dir);
  }
});

test('session: attachHostSession/attachClientSession E2EE over fake ws, audits events, device persisted, replay rejected', async () => {
  const dir = makeTmp('session');
  try {
    const { host, room, psk, invite } = makeInviteFixture();
    const clientKey = generateIdentity();
    const audits = [];
    const memory = { audit(ev) { audits.push(ev); return true; } };
    const devicesPath = path.join(dir, 'devices.json');
    const [hws, cws] = makeWsPair();
    const hostP = attachHostSession(hws, {
      hostKey: host.privateKey, room, psk, devices: [], config: { home: dir, remote: { devicesPath } },
      memory, timeoutMs: 1000, transportLabel: 'test-direct',
    });
    const clientP = attachClientSession(cws, { invite, clientKey, timeoutMs: 1000 });
    const [hs, cs] = await Promise.all([hostP, clientP]);
    assert.ok(hs && cs);
    assert.equal(hs.newlyPaired, true);
    assert.deepEqual(loadAuthorizedDevices({ config: { home: dir, remote: { devicesPath } } }), [clientKey.publicKeyB64]);
    assert.equal(audits.filter((a) => a.type === 'remote_connect').length, 1);
    assert.equal(audits[0].data.transport, 'test-direct');
    assert.equal(audits[0].data.newlyPaired, true);

    // encrypted messaging both ways
    const gotByHost = [];
    const gotByClient = [];
    hs.onMessage((m) => gotByHost.push(m));
    cs.onMessage((m) => gotByClient.push(m));
    cs.send({ id: 1, method: 'ping', params: {} });
    await waitFor(() => gotByHost.length === 1);
    assert.deepEqual(gotByHost[0], { id: 1, method: 'ping', params: {} });
    hs.send({ event: 'hello', data: { x: 1 } });
    await waitFor(() => gotByClient.length === 1);
    assert.deepEqual(gotByClient[0], { event: 'hello', data: { x: 1 } });

    // second connection with the same device needs no PSK and is not newly paired
    const [hws2, cws2] = makeWsPair();
    const hostP2 = attachHostSession(hws2, {
      hostKey: host.privateKey, room, psk: '', devices: loadAuthorizedDevices({ config: { home: dir, remote: { devicesPath } } }), memory, timeoutMs: 1000,
    });
    const clientP2 = attachClientSession(cws2, { invite: { ...invite, psk: '' }, psk: '', clientKey, timeoutMs: 1000 });
    const [hs2, cs2] = await Promise.all([hostP2, clientP2]);
    assert.equal(hs2.newlyPaired, false);
    assert.equal(cs2.sessionId, hs2.sessionId);
    hs2.close(); cs2.close(); hs.close(); cs.close();

    // wrong PSK at session level -> host rejects BAD_PROOF and audits remote_auth_failure
    const [hws3, cws3] = makeWsPair();
    const errs = [];
    const hostP3 = attachHostSession(hws3, { hostKey: host.privateKey, room, psk, devices: [], memory, timeoutMs: 300, transportLabel: 'test-direct' });
    const clientP3 = attachClientSession(cws3, { invite: { ...invite, psk: generatePsk() }, clientKey, timeoutMs: 300 });
    const [r3h, r3c] = await Promise.allSettled([hostP3, clientP3]);
    assert.equal(r3h.status, 'rejected');
    assert.equal(r3h.reason.code, 'BAD_PROOF');
    assert.equal(r3c.status, 'rejected');
    errs.push(...audits.filter((a) => a.type === 'remote_auth_failure'));
    assert.ok(errs.length >= 1);
    assert.equal(errs[0].data.reason, 'BAD_PROOF');
    assert.ok(audits.some((a) => a.type === 'remote_disconnect' && a.data.transport === 'test-direct'));
  } finally {
    await rmWithRetry(dir);
  }
});

test('session: frame replay and tampering at the wire close the session; binary frames rejected', async () => {
  const { host, room, psk, invite } = makeInviteFixture();
  const clientKey = generateIdentity();

  // Replay: capture a real client frame and send it twice.
  {
    const [hws, cws] = makeWsPair();
    const hostP = attachHostSession(hws, { hostKey: host.privateKey, room, psk, devices: [], timeoutMs: 1000 });
    const clientP = attachClientSession(cws, { invite, clientKey, timeoutMs: 1000 });
    const [hs, cs] = await Promise.all([hostP, clientP]);
    const captured = [];
    const origSend = cws.send.bind(cws);
    cws.send = (data) => { captured.push(data); return origSend(data); };
    const msgs = [];
    const errors = [];
    hs.onMessage((m) => msgs.push(m));
    hs.onError((e) => errors.push(e));
    cs.send({ n: 1 });
    await waitFor(() => msgs.length === 1);
    // resend the exact same ciphertext frame
    origSend(captured[0]);
    await waitFor(() => errors.length === 1);
    assert.equal(errors[0].code, 'REPLAY');
    await waitFor(() => hs.closed);
    assert.equal(hs.failure.code, 'REPLAY');
    assert.equal(hs.stats.closed, true);
  }

  // Tampered ciphertext -> FRAME_AUTH_FAILED and stop
  {
    const [hws, cws] = makeWsPair();
    const hostP = attachHostSession(hws, { hostKey: host.privateKey, room, psk, devices: [], timeoutMs: 1000 });
    const clientP = attachClientSession(cws, { invite, clientKey, timeoutMs: 1000 });
    const [hs, cs] = await Promise.all([hostP, clientP]);
    const errors = [];
    hs.onError((e) => errors.push(e));
    const origSend = cws.send.bind(cws);
    cws.send = (data) => {
      const frame = JSON.parse(data);
      const raw = Buffer.from(frame.ct, 'base64url');
      raw[14] ^= 0xff;
      frame.ct = raw.toString('base64url');
      return origSend(JSON.stringify(frame));
    };
    cs.send({ n: 2 });
    await waitFor(() => errors.length === 1);
    assert.equal(errors[0].code, 'FRAME_AUTH_FAILED');
    assert.equal(hs.closed, true);
    assert.throws(() => hs.send({ after: true }), (e) => e.code === 'CLOSED');
  }

  // Plaintext (non-enc) JSON after handshake -> BAD_FRAME
  {
    const [hws, cws] = makeWsPair();
    const hostP = attachHostSession(hws, { hostKey: host.privateKey, room, psk, devices: [], timeoutMs: 1000 });
    const clientP = attachClientSession(cws, { invite, clientKey, timeoutMs: 1000 });
    const [hs] = await Promise.all([hostP, clientP]);
    const errors = [];
    hs.onError((e) => errors.push(e));
    const origSend = cws.send.bind(cws);
    origSend(JSON.stringify({ t: 'plain', method: 'state.get' }));
    await waitFor(() => errors.length === 1);
    assert.equal(errors[0].code, 'BAD_FRAME');
  }

  // Binary frame during handshake -> transport rejects and closes
  {
    const [hws, cws] = makeWsPair();
    const hostP = attachHostSession(hws, { hostKey: host.privateKey, room, psk, devices: [], timeoutMs: 300 });
    const clientP = attachClientSession(cws, { invite, clientKey, timeoutMs: 300 });
    queueMicrotask(() => cws.emit('message', Buffer.from([1, 2, 3]), true));
    const [rh, rc] = await Promise.allSettled([hostP, clientP]);
    assert.equal(rh.status, 'rejected');
    assert.equal(rc.status, 'rejected');
  }
});

function httpsGet(url, { ca = TEST_CERT, headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      host: u.hostname,
      port: Number(u.port || 443),
      path: `${u.pathname}${u.search}`,
      method,
      headers,
      ca,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// ws.js
// ---------------------------------------------------------------------------

test('ws: standalone server echoes text/binary, auto-pongs, pings client, close handshake', async () => {
  const serverConnections = [];
  const pings = [];
  const server = await createWebSocketServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    onConnection(ws) {
      serverConnections.push(ws);
      ws.on('ping', (payload) => pings.push(payload.toString('utf8')));
      ws.on('message', (data, isBinary) => {
        if (isBinary) ws.send(data);
        else if (data === 'bye') ws.close(1000, 'bye');
        else ws.send(`echo:${data}`);
      });
    },
  });
  try {
    assert.equal(server.url, `ws://127.0.0.1:${server.port}/ws`);
    assert.equal(server.isTls, false);
    const ws = await connectWebSocket(server.url, { timeoutMs: 2000 });
    assert.equal(ws.readyState, WS_READY_STATE.OPEN);
    const messages = [];
    const pongs = [];
    const closed = [];
    ws.on('message', (data, isBinary) => messages.push({ data, isBinary }));
    ws.on('pong', (payload) => pongs.push(payload));
    ws.on('close', (code, reason) => closed.push({ code, reason }));

    ws.send('hi');
    ws.send(Buffer.from([1, 2, 3]));
    await waitFor(() => messages.length === 2);
    assert.deepEqual(messages[0], { data: 'echo:hi', isBinary: false });
    assert.equal(messages[1].isBinary, true);
    assert.deepEqual([...messages[1].data], [1, 2, 3]);

    // client ping -> server auto pong + ping event
    ws.ping(Buffer.from('cp'));
    await waitFor(() => pongs.length === 1);
    assert.equal(pongs[0].toString('utf8'), 'cp');
    await waitFor(() => pings.length === 1);
    assert.equal(pings[0], 'cp');

    // server ping -> client auto pong (server connection emits pong)
    await waitFor(() => serverConnections.length === 1);
    const serverPongs = [];
    serverConnections[0].on('pong', (p) => serverPongs.push(p));
    serverConnections[0].ping(Buffer.from('sp'));
    await waitFor(() => serverPongs.length === 1);
    assert.equal(serverPongs[0].toString('utf8'), 'sp');

    // close handshake initiated by server
    ws.send('bye');
    await waitFor(() => closed.length === 1);
    assert.equal(closed[0].code, 1000);
    assert.equal(closed[0].reason, 'bye');
    await waitFor(() => serverConnections[0].readyState === WS_READY_STATE.CLOSED);

    // wrong path upgrade fails
    const wrong = await rejection(connectWebSocket(`ws://127.0.0.1:${server.port}/nope`, { timeoutMs: 1000 }));
    assert.equal(wrong.code, 'UPGRADE_FAILED');
    assert.equal(wrong.status, 404);
    // non-ws URL
    const badUrl = await rejection(connectWebSocket('http://127.0.0.1:1/ws'));
    assert.equal(badUrl.code, 'BAD_URL');
  } finally {
    await server.close();
  }
});

test('ws: raw RFC6455 client — masking, fragmentation with interleaved ping, close echo, violations', async () => {
  const server = await createWebSocketServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    maxPayload: 128,
    onConnection(ws) {
      ws.on('message', (data, isBinary) => {
        if (isBinary) ws.send(data);
        else ws.send(`echo:${data}`);
      });
    },
  });
  try {
    // fragmented text + interleaved ping + continuation finish
    const raw = await rawConnect(server.port, '/ws');
    raw.sendFrame({ fin: false, opcode: 1, payload: 'Hel' });
    raw.sendFrame({ fin: false, opcode: 0, payload: 'lo ' });
    raw.sendFrame({ fin: true, opcode: 9, payload: 'pp' });
    const pong = await raw.nextFrame();
    assert.equal(pong.opcode, 10);
    assert.equal(pong.payload.toString('utf8'), 'pp');
    raw.sendFrame({ fin: true, opcode: 0, payload: 'World' });
    const echo = await raw.nextFrame();
    assert.equal(echo.opcode, 1);
    assert.equal(echo.fin, true);
    assert.equal(echo.payload.toString('utf8'), 'echo:Hello World');
    // fragmented binary
    raw.sendFrame({ fin: false, opcode: 2, payload: Buffer.from([1, 2]) });
    raw.sendFrame({ fin: true, opcode: 0, payload: Buffer.from([3, 4]) });
    const bin = await raw.nextFrame();
    assert.equal(bin.opcode, 2);
    assert.deepEqual([...bin.payload], [1, 2, 3, 4]);
    // close from raw client -> server echoes close code 1000
    const closePayload = Buffer.alloc(2);
    closePayload.writeUInt16BE(1000, 0);
    raw.sendFrame({ opcode: 8, payload: closePayload });
    const closeEcho = await raw.nextFrame();
    assert.equal(closeEcho.opcode, 8);
    assert.equal(closeEcho.payload.readUInt16BE(0), 1000);
    raw.close();

    // unmasked client frame -> 1002
    const unmasked = await rawConnect(server.port, '/ws');
    unmasked.sendFrame({ opcode: 1, payload: 'no mask', masked: false });
    const c1 = await unmasked.nextFrame();
    assert.equal(c1.opcode, 8);
    assert.equal(c1.payload.readUInt16BE(0), 1002);
    unmasked.close();

    // oversized payload (> maxPayload 128) -> 1009
    const big = await rawConnect(server.port, '/ws');
    big.sendFrame({ opcode: 1, payload: 'x'.repeat(200) });
    const c2 = await big.nextFrame();
    assert.equal(c2.opcode, 8);
    assert.equal(c2.payload.readUInt16BE(0), 1009);
    big.close();

    // invalid UTF-8 in text frame -> 1007
    const badUtf8 = await rawConnect(server.port, '/ws');
    badUtf8.sendFrame({ opcode: 1, payload: Buffer.from([0xff, 0xfe]) });
    const c3 = await badUtf8.nextFrame();
    assert.equal(c3.opcode, 8);
    assert.equal(c3.payload.readUInt16BE(0), 1007);
    badUtf8.close();

    // continuation without start -> 1002
    const stray = await rawConnect(server.port, '/ws');
    stray.sendFrame({ opcode: 0, payload: 'x' });
    const c4 = await stray.nextFrame();
    assert.equal(c4.opcode, 8);
    assert.equal(c4.payload.readUInt16BE(0), 1002);
    stray.close();

    // normal client hitting maxPayload gets close 1009
    const ws = await connectWebSocket(server.url, { timeoutMs: 1000 });
    const closes = [];
    ws.on('close', (code) => closes.push(code));
    ws.send('y'.repeat(300));
    await waitFor(() => closes.length === 1);
    assert.equal(closes[0], 1009);
  } finally {
    await server.close();
  }
});

test('ws: attach mode on an existing HTTP server and listener cleanup on close', async () => {
  const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const wsServer = await createWebSocketServer({
    server: httpServer,
    path: '/attached',
    onConnection(ws) { ws.on('message', (d) => ws.send(`pong:${d}`)); },
  });
  try {
    assert.equal(wsServer.port, port);
    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/attached`, { timeoutMs: 1000 });
    const got = [];
    ws.on('message', (d) => got.push(d));
    ws.send('x');
    await waitFor(() => got.length === 1);
    assert.equal(got[0], 'pong:x');
    ws.close();
    await waitFor(() => ws.readyState === WS_READY_STATE.CLOSED);
    await wsServer.close();
    assert.equal(httpServer.listenerCount('upgrade'), 0);
  } finally {
    await closeHttpServer(httpServer);
  }
});

// ---------------------------------------------------------------------------
// gateway.js
// ---------------------------------------------------------------------------

test('gateway: dispatchRpc maps every RPC method to the right local HTTP request', async () => {
  const api = await startMockApi();
  try {
    const calls = [];
    const jobManager = {
      getOutput: () => ({ jobId: 'j1', status: 'done', stdout: 'x', stderr: '' }),
      kill: () => ({ jobId: 'j1', status: 'killed', stdout: '', stderr: '' }),
    };
    const call = async (method, params, expectNone = false) => {
      const before = api.requests.length;
      const result = await dispatchRpc({ method, params, baseUrl: api.baseUrl, jobManager });
      const delta = api.requests.slice(before);
      if (expectNone) assert.equal(delta.length, 0, `${method} should not call HTTP`);
      calls.push({ method, delta, result });
      return { delta, result };
    };

    // ping is local
    const ping = await call('ping', {}, true);
    assert.equal(ping.result.ok, true);
    assert.equal(typeof ping.result.ts, 'number');

    await call('state.get', {});
    await call('sessions.list', { limit: 5 });
    await call('sessions.get', { id: 's/1' });
    await call('sessions.create', { title: 'T' });
    await call('sessions.update', { id: 's-1', access: 'full' });
    await call('sessions.delete', { id: 's-1' });
    await call('runs.cancel', { runId: 'r1' });
    await call('approvals.respond', { approvalId: 'a1', decision: 'approve', runId: 'r1' });
    await call('memories.list', { q: 'x', kind: 'fact', status: 'proposal', limit: 3, asOf: '2026-01-01', cursor: 'c' });
    await call('memories.add', { content: 'hello', kind: 'fact', importance: 0.8 });
    await call('memories.delete', { id: 'm1' });
    await call('memories.approve', { id: 'm1', replaceIds: ['m0'] });
    await call('memories.reject', { id: 'm1', reason: 'no' });
    await call('profile.get', { block: 'identity' });
    await call('profile.set', { key: 'name', value: 'A', importance: 0.5, block: 'identity' });
    await call('profile.delete', { key: 'name' });
    await call('tasks.list', { limit: 2, status: 'todo' });
    await call('tasks.get', { id: 't1' });
    await call('tasks.create', { input: 'do it', sessionId: 's1', provider: 'p' });
    await call('tasks.resume', { id: 't1' });
    await call('tools.list', {});
    const skills = await call('skills.list', {});
    await call('audit.list', { type: 'tool', since: 123, limit: 10, offset: 5 });
    await call('stats.get', {});
    await call('jobs.list', {});
    await call('jobs.output', { jobId: 'j1' }, true);
    await call('jobs.kill', { jobId: 'j1' }, true);

    const by = (m) => calls.find((c) => c.method === m);
    const eq = { method: 'GET', path: '/api/state', body: null, query: {} };
    assert.deepEqual(by('state.get').delta[0].method, eq.method);
    assert.deepEqual(by('state.get').delta[0].path, eq.path);
    assert.deepEqual(by('sessions.list').delta[0].method, 'GET');
    assert.equal(by('sessions.list').delta[0].path, '/api/sessions');
    assert.deepEqual(by('sessions.list').delta[0].query, { limit: '5' });
    assert.equal(by('sessions.get').delta[0].path, '/api/sessions/s%2F1');
    assert.equal(by('sessions.create').delta[0].method, 'POST');
    assert.deepEqual(by('sessions.create').delta[0].body, { title: 'T' });
    assert.equal(by('sessions.update').delta[0].method, 'PATCH');
    assert.equal(by('sessions.update').delta[0].path, '/api/sessions/s-1');
    assert.deepEqual(by('sessions.update').delta[0].body, { access: 'full' });
    assert.equal(by('sessions.delete').delta[0].method, 'DELETE');
    assert.equal(by('sessions.delete').delta[0].path, '/api/sessions/s-1');
    assert.equal(by('runs.cancel').delta[0].path, '/api/cancel');
    assert.deepEqual(by('runs.cancel').delta[0].body, { runId: 'r1' });
    assert.equal(by('approvals.respond').delta[0].path, '/api/approvals/a1');
    assert.deepEqual(by('approvals.respond').delta[0].body, { decision: 'approve', runId: 'r1' });
    assert.deepEqual(by('memories.list').delta[0].query, { q: 'x', kind: 'fact', status: 'proposal', limit: '3', asOf: '2026-01-01', cursor: 'c' });
    assert.equal(by('memories.add').delta[0].method, 'POST');
    assert.equal(by('memories.add').delta[0].path, '/api/memories');
    assert.deepEqual(by('memories.add').delta[0].body, { content: 'hello', kind: 'fact', importance: 0.8 });
    assert.equal(by('memories.delete').delta[0].method, 'DELETE');
    assert.equal(by('memories.delete').delta[0].path, '/api/memories/m1');
    assert.equal(by('memories.approve').delta[0].path, '/api/memories/m1/approve');
    assert.deepEqual(by('memories.approve').delta[0].body, { replaceIds: ['m0'] });
    assert.equal(by('memories.reject').delta[0].path, '/api/memories/m1/reject');
    assert.deepEqual(by('memories.reject').delta[0].body, { reason: 'no' });
    assert.equal(by('profile.get').delta[0].path, '/api/profile');
    assert.deepEqual(by('profile.get').delta[0].query, { block: 'identity' });
    assert.equal(by('profile.set').delta[0].method, 'PUT');
    assert.equal(by('profile.set').delta[0].path, '/api/profile');
    assert.deepEqual(by('profile.set').delta[0].body, { key: 'name', value: 'A', importance: 0.5, block: 'identity' });
    assert.equal(by('profile.delete').delta[0].method, 'DELETE');
    assert.equal(by('profile.delete').delta[0].path, '/api/profile/name');
    assert.equal(by('tasks.list').delta[0].path, '/api/tasks');
    assert.deepEqual(by('tasks.list').delta[0].query, { limit: '2', status: 'todo' });
    assert.equal(by('tasks.get').delta[0].path, '/api/tasks/t1');
    assert.equal(by('tasks.create').delta[0].method, 'POST');
    assert.deepEqual(by('tasks.create').delta[0].body, { input: 'do it', sessionId: 's1', provider: 'p' });
    assert.equal(by('tasks.resume').delta[0].path, '/api/tasks/t1/resume');
    assert.equal(by('tasks.resume').delta[0].method, 'POST');
    assert.equal(by('tools.list').delta[0].path, '/api/tools');
    // skills.list falls back to state when /api/skills is 404
    assert.equal(skills.delta.length, 2);
    assert.equal(skills.delta[0].path, '/api/skills');
    assert.equal(skills.delta[1].path, '/api/state');
    assert.equal(skills.result.path, '/api/state');
    assert.equal(by('audit.list').delta[0].path, '/api/audit');
    assert.deepEqual(by('audit.list').delta[0].query, { type: 'tool', since: '123', limit: '10', offset: '5' });
    assert.equal(by('stats.get').delta[0].path, '/api/stats');
    assert.equal(by('jobs.list').delta[0].path, '/api/jobs');
    assert.equal(by('jobs.output').result.jobId, 'j1');
    assert.equal(by('jobs.kill').result.status, 'killed');
    // chat.send is covered separately; every declared RPC method is in the table.
    const covered = new Set(calls.map((c) => c.method).concat(['chat.send']));
    assert.deepEqual([...covered].sort(), [...RPC_METHODS].sort());
  } finally {
    await api.close();
  }
});

test('gateway: chat.send streams SSE → chat.event / run.finished / run.error with redaction', async () => {
  const api = await startMockApi();
  const events = [];
  try {
    // normal stream
    const result = await dispatchRpc({
      method: 'chat.send',
      params: { message: 'hello there', sessionId: 's-9' },
      baseUrl: api.baseUrl,
      emit: (ev) => events.push(ev),
    });
    assert.deepEqual(result, { runId: 'run-xyz' });
    await waitFor(() => events.some((e) => e.event === 'run.finished'));
    const chatEvents = events.filter((e) => e.event === 'chat.event');
    assert.ok(chatEvents.some((e) => e.data.type === 'run_start' && e.data.runId === 'run-xyz'));
    assert.equal(chatEvents.filter((e) => e.data.type === 'delta').length, 2);
    assert.ok(chatEvents.some((e) => e.data.type === 'tool_start'));
    const finished = events.find((e) => e.event === 'run.finished');
    assert.deepEqual(finished.data, {
      runId: 'run-xyz',
      taskId: 't-42',
      status: 'completed',
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    });
    const chatReq = api.requests.find((r) => r.path === '/api/chat');
    assert.equal(chatReq.method, 'POST');
    assert.deepEqual(chatReq.body, { message: 'hello there', sessionId: 's-9' });

    // SSE error event after run_start: start resolved, error event + run.finished status error
    events.length = 0;
    const errRes = await dispatchRpc({ method: 'chat.send', params: { message: 'run-error' }, baseUrl: api.baseUrl, emit: (ev) => events.push(ev) });
    assert.deepEqual(errRes, { runId: 'run-err' });
    await waitFor(() => events.some((e) => e.event === 'run.finished'));
    const runError = events.find((e) => e.event === 'run.error');
    assert.ok(runError);
    assert.equal(runError.data.runId, 'run-err');
    assert.equal(runError.data.error.code, 'PROVIDER_ERROR');
    assert.match(runError.data.error.message, /api_key=\[REDACTED\]/);
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('abc123secret'));
    assert.equal(events.find((e) => e.event === 'run.finished').data.status, 'error');

    // cancelled stream
    events.length = 0;
    api.state.sseMode = 'stall';
    const stallRes = await dispatchRpc({ method: 'chat.send', params: { message: 'stall' }, baseUrl: api.baseUrl, emit: (ev) => events.push(ev) });
    assert.deepEqual(stallRes, { runId: 'run-stall' });
    await waitFor(() => api.state.chatStreams.length === 1);
    api.state.chatStreams[0].finish({ cancelled: true });
    await waitFor(() => events.some((e) => e.event === 'run.finished'));
    assert.equal(events.find((e) => e.event === 'run.finished').data.status, 'cancelled');

    // HTTP non-200 on /api/chat -> RpcError with sanitized message
    const bad = await rejection(dispatchRpc({ method: 'chat.send', params: { message: 'bad-http' }, baseUrl: api.baseUrl }));
    assert.ok(bad instanceof RpcError);
    assert.equal(bad.code, RPC_ERRORS.SERVER);
    assert.match(bad.message, /\[REDACTED\]/);
    assert.ok(!bad.message.includes('SECRETSECRET'));
    assert.ok(!bad.message.includes('abc.def.ghi'));
  } finally {
    await api.close();
  }
});

test('gateway: envelope errors, method not found, invalid params, redaction helpers', async () => {
  const api = await startMockApi();
  try {
    const responses = [];
    const send = (obj) => { responses.push(obj); return Promise.resolve(); };
    const gw = createGateway({ localBaseUrl: api.baseUrl, send });
    const next = async (msg, sender = send) => {
      const before = responses.length;
      await gw.handle(msg, sender);
      await waitFor(() => responses.length === before + 1);
      return responses[responses.length - 1];
    };
    let r = await next('{bad json');
    assert.equal(r.id, null);
    assert.equal(r.error.code, RPC_ERRORS.PARSE);
    r = await next('[]');
    assert.equal(r.error.code, RPC_ERRORS.INVALID_REQUEST);
    r = await next({ method: 'ping' });
    assert.equal(r.error.code, RPC_ERRORS.INVALID_REQUEST);
    r = await next({ id: 1 });
    assert.equal(r.error.code, RPC_ERRORS.INVALID_REQUEST);
    r = await next({ id: 2, method: 'nope.unknown' });
    assert.equal(r.error.code, RPC_ERRORS.METHOD_NOT_FOUND);
    assert.match(r.error.message, /Method not found/);
    r = await next({ id: 3, method: 'sessions.get', params: {} });
    assert.equal(r.error.code, RPC_ERRORS.INVALID_PARAMS);
    r = await next({ id: 4, method: 'sessions.get', params: 'not-object' });
    assert.equal(r.error.code, RPC_ERRORS.INVALID_PARAMS);
    r = await next({ id: 5, method: 'ping', params: {} });
    assert.equal(r.id, 5);
    assert.equal(r.result.ok, true);
    // JSON string input works too
    r = await next(JSON.stringify({ id: 's', method: 'ping' }));
    assert.equal(r.id, 's');
    assert.equal(r.result.ok, true);
    // chat.send without message -> invalid params
    r = await next({ id: 6, method: 'chat.send', params: {} });
    assert.equal(r.error.code, RPC_ERRORS.INVALID_PARAMS);
    // memories.add empty content -> invalid params
    r = await next({ id: 7, method: 'memories.add', params: { content: '   ' } });
    assert.equal(r.error.code, RPC_ERRORS.INVALID_PARAMS);
    // profile.set missing value -> invalid params
    r = await next({ id: 8, method: 'profile.set', params: { key: 'k' } });
    assert.equal(r.error.code, RPC_ERRORS.INVALID_PARAMS);
    // params size limit
    const smallGw = createGateway({ localBaseUrl: api.baseUrl, limits: { maxParamsBytes: 64 } });
    const smallRes = [];
    await smallGw.handle({ id: 9, method: 'memories.add', params: { content: 'x'.repeat(200) } }, (o) => smallRes.push(o));
    assert.equal(smallRes[0].error.code, RPC_ERRORS.INVALID_PARAMS);
    assert.match(smallRes[0].error.message, /上限/);
    await smallGw.close();
    await gw.close();

    // dispatchRpc rejections
    const e1 = await rejection(dispatchRpc({ method: 'memories.add', params: { content: '' }, baseUrl: api.baseUrl }));
    assert.ok(e1 instanceof RpcError);
    assert.equal(e1.code, RPC_ERRORS.INVALID_PARAMS);
    const e2 = await rejection(dispatchRpc({ method: 'no.such' }));
    assert.equal(e2.code, RPC_ERRORS.METHOD_NOT_FOUND);
    const e3 = await rejection(dispatchRpc({ method: 'ping' }));
    assert.equal(e3.code, RPC_ERRORS.INTERNAL);
    const e4 = await rejection(dispatchRpc({ method: 'runs.cancel', params: {}, baseUrl: api.baseUrl }));
    assert.equal(e4.code, RPC_ERRORS.INVALID_PARAMS);

    // redaction helpers
    assert.match(redactSecrets('sk-abcdefgh12345678'), /\[REDACTED\]/);
    assert.ok(!redactSecrets('Bearer abc.def.ghi').includes('abc.def.ghi'));
    assert.match(redactSecrets('password: hunter2'), /password=\[REDACTED\]/);
    assert.equal(sanitizeErrorMessage('a\nb\tc   d', 100), 'a b c   d');
    assert.equal(sanitizeErrorMessage('abcdefgh', 3), 'abc…');
  } finally {
    await api.close();
  }
});

test('gateway: concurrency limits for requests and chat runs, runs.cancel, close aborts streams', async () => {
  const api = await startMockApi();
  try {
    api.state.sseMode = 'stall';
    const events = [];
    const gw = createGateway({
      localBaseUrl: api.baseUrl,
      emit: (ev) => events.push(ev),
      limits: { maxConcurrentRuns: 1, chatStartTimeoutMs: 800, requestTimeoutMs: 2000 },
    });
    const responses = [];
    const send = (obj) => responses.push(obj);
    // first run holds the single slot
    const p1 = gw.handle({ id: 'c1', method: 'chat.send', params: { message: 'stall' } }, send);
    await waitFor(() => responses.length === 1 && responses[0].id === 'c1');
    assert.equal(responses[0].result.runId, 'run-stall');
    assert.equal(gw.activeRuns, 1);
    // second concurrent run rejected with TOO_MANY_RUNS
    await gw.handle({ id: 'c2', method: 'chat.send', params: { message: 'hi' } }, send);
    const r2 = responses.find((r) => r.id === 'c2');
    assert.equal(r2.error.code, RPC_ERRORS.TOO_MANY_RUNS);
    // cancel via RPC then finish stream as cancelled
    await gw.handle({ id: 'c3', method: 'runs.cancel', params: { runId: 'run-stall' } }, send);
    assert.equal(responses.find((r) => r.id === 'c3').result.path, '/api/cancel');
    assert.ok(api.requests.some((r) => r.path === '/api/cancel' && r.body.runId === 'run-stall'));
    await waitFor(() => api.state.chatStreams.length === 1);
    api.state.chatStreams[0].finish({ cancelled: true });
    await waitFor(() => events.some((e) => e.event === 'run.finished'));
    assert.equal(events.find((e) => e.event === 'run.finished').data.status, 'cancelled');
    await waitFor(() => gw.activeRuns === 0);
    await p1;
    // slot is free again
    api.state.sseMode = 'normal';
    responses.length = 0;
    await gw.handle({ id: 'c4', method: 'chat.send', params: { message: 'hi' } }, send);
    assert.equal(responses.find((r) => r.id === 'c4').result.runId, 'run-xyz');
    await waitFor(() => gw.activeRuns === 0);
    await gw.close();

    // request concurrency limit (maxConcurrentRequests: 1)
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetchImpl = async () => {
      await gate;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const gw2 = createGateway({ localBaseUrl: 'http://127.0.0.1:9', fetchImpl, limits: { maxConcurrentRequests: 1 } });
    const res2 = [];
    const pA = gw2.handle({ id: 'a', method: 'state.get' }, (o) => res2.push(o));
    await waitFor(() => gw2.activeRequests === 1);
    await gw2.handle({ id: 'b', method: 'state.get' }, (o) => res2.push(o));
    assert.equal(res2.find((r) => r.id === 'b').error.code, RPC_ERRORS.TOO_MANY_REQUESTS);
    release();
    await pA;
    assert.equal(res2.find((r) => r.id === 'a').result.ok, true);
    await gw2.close();

    // close() aborts in-flight streams and suppresses run.finished
    api.state.sseMode = 'stall';
    const gw3Events = [];
    const gw3 = createGateway({ localBaseUrl: api.baseUrl, emit: (ev) => gw3Events.push(ev), limits: { chatStartTimeoutMs: 800 } });
    const r3 = [];
    await gw3.handle({ id: 'x', method: 'chat.send', params: { message: 'stall' } }, (o) => r3.push(o));
    assert.equal(r3[0].result.runId, 'run-stall');
    await waitFor(() => gw3.activeRuns === 1);
    await gw3.close();
    await waitFor(() => gw3.activeRuns === 0);
    assert.equal(gw3.closed, true);
    const afterClose = await new Promise((resolve) => gw3.handle({ id: 'y', method: 'ping' }, resolve));
    assert.equal(afterClose.error.code, RPC_ERRORS.SERVER);
    await sleep(30);
    assert.ok(!gw3Events.some((e) => e.event === 'run.finished'));
    const stalled = api.state.chatStreams[api.state.chatStreams.length - 1];
    if (stalled) stalled.finish({ cancelled: true });
  } finally {
    await api.close();
  }
});


// ---------------------------------------------------------------------------
// direct.js
// ---------------------------------------------------------------------------

test('direct: checkDirectOrigin enforces same-origin HTTPS and allowedHosts', () => {
  const req = (origin, host) => {
    const headers = {};
    if (origin !== undefined) headers.origin = origin;
    if (host !== undefined) headers.host = host;
    return { headers };
  };
  assert.equal(checkDirectOrigin(req('https://127.0.0.1:8443', '127.0.0.1:8443')).ok, true);
  const mismatch = checkDirectOrigin(req('https://127.0.0.1:8444', '127.0.0.1:8443'));
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reason, /Origin/);
  assert.equal(checkDirectOrigin(req('http://127.0.0.1:8443', '127.0.0.1:8443')).ok, false);
  assert.equal(checkDirectOrigin(req(undefined, '127.0.0.1:8443')).ok, false);
  assert.equal(checkDirectOrigin(req('null', '127.0.0.1:8443')).ok, false);
  assert.equal(checkDirectOrigin(req('not a url', '127.0.0.1:8443')).ok, false);
  assert.equal(checkDirectOrigin(req('https://127.0.0.1:8443', undefined)).ok, false);
  assert.equal(checkDirectOrigin(req('https://user:pass@127.0.0.1:8443', '127.0.0.1:8443')).ok, false);

  const allowed = ['https://app.example.com'];
  assert.equal(checkDirectOrigin(req('https://app.example.com', 'app.example.com'), { allowedHosts: allowed }).ok, true);
  assert.equal(checkDirectOrigin(req('https://evil.com', 'app.example.com'), { allowedHosts: allowed }).ok, false);
  const badHost = checkDirectOrigin(req('https://app.example.com', 'evil.com'), { allowedHosts: allowed });
  assert.equal(badHost.ok, false);
  assert.match(badHost.reason, /Host/);

  const allowedPort = ['localhost:8443'];
  assert.equal(checkDirectOrigin(req('https://localhost:8443', 'localhost:8443'), { allowedHosts: allowedPort }).ok, true);
  assert.equal(checkDirectOrigin(req('https://localhost:8444', 'localhost:8443'), { allowedHosts: allowedPort }).ok, false);

  const allowedBare = ['my-host'];
  assert.equal(checkDirectOrigin(req('https://my-host:8443', 'my-host:8443'), { allowedHosts: allowedBare }).ok, true);
  assert.equal(checkDirectOrigin(req('https://other:8443', 'my-host:8443'), { allowedHosts: allowedBare }).ok, false);
});

test('direct: refuses to start without user-provided TLS cert/key (clear TLS_CONFIG error)', async () => {
  const dir = makeTmp('notls');
  try {
    const err = await rejection(startDirectRemote({
      config: { home: dir, remote: { direct: { host: '127.0.0.1', port: 0 } } },
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: path.join(dir, 'host.pem'),
      mobileDir: dir,
    }));
    assert.ok(err instanceof RemoteError);
    assert.equal(err.code, 'TLS_CONFIG');
    assert.match(err.message, /证书/);
    // cert without key also rejected
    const err2 = await rejection(startDirectRemote({
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: path.join(dir, 'host.pem'),
      cert: TEST_CERT,
      mobileDir: dir,
      port: 0,
    }));
    assert.equal(err2.code, 'TLS_CONFIG');
  } finally {
    await rmWithRetry(dir);
  }
});

test('direct: HTTPS health/mobile static with path checks, Origin/Host guard, E2EE gateway RPC, device pairing, wrong PSK/hostPub rejection', async () => {
  const dir = makeTmp('direct');
  const home = path.join(dir, 'home');
  const mobile = path.join(dir, 'mobile');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(mobile, { recursive: true });
  fs.writeFileSync(path.join(mobile, 'index.html'), '<h1>SPA</h1>', 'utf8');
  fs.writeFileSync(path.join(mobile, 'app.js'), 'console.log("mobile");', 'utf8');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'TOPSECRET', 'utf8');
  const hostKeyPath = path.join(dir, 'host.pem');
  const api = await startMockApi();
  let controller = null;
  const auditEvents = [];
  try {
    const room = generateRoom();
    const psk = generatePsk();
    controller = await startDirectRemote({
      config: { home, remote: { direct: { host: '127.0.0.1', port: 0, cert: TEST_CERT, key: TEST_KEY } } },
      localBaseUrl: api.baseUrl,
      hostKey: hostKeyPath,
      room,
      psk,
      mobileDir: mobile,
      audit: (type, data) => auditEvents.push({ type, data }),
    });
    assert.ok(controller.port > 0);
    assert.equal(controller.url, `wss://127.0.0.1:${controller.port}/ws`);
    assert.equal(controller.hostPub.length > 20, true);
    assert.equal(fs.existsSync(hostKeyPath), true);
    const savedKey = fs.readFileSync(hostKeyPath, 'utf8');
    assert.match(savedKey, /-----BEGIN PRIVATE KEY-----/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(hostKeyPath).mode & 0o777, 0o600);
    }
    const parsedInvite = parseInvite(controller.invite);
    assert.equal(parsedInvite.hostPub, controller.hostPub);
    assert.equal(decodePsk(parsedInvite.psk).equals(decodePsk(psk)), true);
    assert.equal(parsedInvite.directUrl, controller.url);

    // HTTPS static + guardrails (verify certificate against TEST_CERT)
    const health = await httpsGet(`https://127.0.0.1:${controller.port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true, name: 'spa-direct' });
    const index = await httpsGet(`https://127.0.0.1:${controller.port}/m/`);
    assert.equal(index.status, 200);
    assert.match(index.body, /<h1>SPA<\/h1>/);
    const js = await httpsGet(`https://127.0.0.1:${controller.port}/m/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.body, /console\.log/);
    const traversal = await httpsGet(`https://127.0.0.1:${controller.port}/m/..%2fsecret.txt`);
    assert.equal(traversal.status, 400);
    assert.ok(!traversal.body.includes('TOPSECRET'));
    const other = await httpsGet(`https://127.0.0.1:${controller.port}/other`);
    assert.equal(other.status, 404);
    const postHealth = await httpsGet(`https://127.0.0.1:${controller.port}/health`, { method: 'POST' });
    assert.equal(postHealth.status, 405);

    // TLS not trusted by a strict client without the CA -> connection rejected
    const untrusted = await rejection(connectWebSocket(controller.url, {
      timeoutMs: 2000,
      headers: { Origin: `https://127.0.0.1:${controller.port}` },
    }));
    assert.ok(untrusted instanceof Error);

    // upgrade with bad Origin rejected 403
    const badOrigin = await rejection(connectWebSocket(controller.url, {
      ca: TEST_CERT,
      timeoutMs: 2000,
      headers: { Origin: 'https://evil.example' },
    }));
    assert.equal(badOrigin.code, 'UPGRADE_FAILED');
    assert.equal(badOrigin.status, 403);
    // upgrade with missing Origin rejected 403
    const noOrigin = await rejection(connectWebSocket(controller.url, { ca: TEST_CERT, timeoutMs: 2000 }));
    assert.equal(noOrigin.code, 'UPGRADE_FAILED');
    assert.equal(noOrigin.status, 403);

    // valid paired client: E2EE handshake, device saved, RPC works
    const clientKey = generateIdentity();
    const ws = await connectWebSocket(controller.url, {
      ca: TEST_CERT,
      timeoutMs: 2000,
      headers: { Origin: `https://127.0.0.1:${controller.port}` },
    });
    const session = await attachClientSession(ws, { invite: controller.invite, clientKey, timeoutMs: 2000 });
    await waitFor(() => controller.connectedCount === 1);
    const devicesFile = path.join(home, 'data', 'remote-devices.json');
    await waitFor(() => readDevicesFile(devicesFile).includes(clientKey.publicKeyB64), { label: 'device persisted' });
    assert.ok(auditEvents.some((e) => e.type === 'remote_connect' && e.data.transport === 'direct' && e.data.newlyPaired === true));

    const replies = [];
    session.onMessage((m) => replies.push(m));
    session.send({ id: 'r1', method: 'state.get', params: {} });
    await waitFor(() => replies.some((r) => r.id === 'r1'));
    const r1 = replies.find((r) => r.id === 'r1');
    assert.equal(r1.result.path, '/api/state');
    assert.equal(r1.result.method, 'GET');
    session.send({ id: 'r2', method: 'memories.add', params: { content: 'remote note' } });
    await waitFor(() => replies.some((r) => r.id === 'r2'));
    assert.equal(api.requests.some((r) => r.path === '/api/memories' && r.body.content === 'remote note'), true);
    session.send({ id: 'r3', method: 'no.such.method', params: {} });
    await waitFor(() => replies.some((r) => r.id === 'r3'));
    assert.equal(replies.find((r) => r.id === 'r3').error.code, RPC_ERRORS.METHOD_NOT_FOUND);

    // wrong PSK rejected: handshake fails, audit failure logged, existing connection unaffected
    const wsBadPsk = await connectWebSocket(controller.url, {
      ca: TEST_CERT,
      timeoutMs: 2000,
      headers: { Origin: `https://127.0.0.1:${controller.port}` },
    });
    const badPskErr = await rejection(attachClientSession(wsBadPsk, {
      invite: { ...controller.invite, psk: generatePsk() },
      clientKey: generateIdentity(),
      timeoutMs: 2000,
    }));
    assert.ok(badPskErr instanceof Error);
    assert.equal(controller.connectedCount, 1);
    await waitFor(() => auditEvents.some((e) => e.type === 'remote_auth_failure' && e.data.transport === 'direct'), { label: 'auth failure audit' });

    // wrong hostPub (MITM substitute) rejected client-side before auth; host sees failure/close
    const wsBadHost = await connectWebSocket(controller.url, {
      ca: TEST_CERT,
      timeoutMs: 2000,
      headers: { Origin: `https://127.0.0.1:${controller.port}` },
    });
    const badHostErr = await rejection(attachClientSession(wsBadHost, {
      invite: { ...controller.invite, hostPub: generateIdentity().publicKeyB64 },
      clientKey: generateIdentity(),
      timeoutMs: 2000,
    }));
    assert.equal(badHostErr.code, 'BAD_HOST_PUB');
    assert.equal(controller.connectedCount, 1);

    // already-paired device can reconnect with its stored key without PSK proof
    const ws2 = await connectWebSocket(controller.url, {
      ca: TEST_CERT,
      timeoutMs: 2000,
      headers: { Origin: `https://127.0.0.1:${controller.port}` },
    });
    const session2 = await attachClientSession(ws2, { invite: controller.invite, clientKey, timeoutMs: 2000 });
    assert.equal(session2.newlyPaired, false);
    await waitFor(() => controller.connectedCount === 2);
    session2.close();
    await waitFor(() => controller.connectedCount === 1);

    const closedPort = controller.port;
    await controller.close();
    controller = null;
    const afterClose = await rejection(connectWebSocket(`wss://127.0.0.1:${closedPort}/ws`, {
      ca: TEST_CERT,
      timeoutMs: 500,
      headers: { Origin: `https://127.0.0.1:${closedPort}` },
    }));
    assert.ok(afterClose instanceof Error);
  } finally {
    if (controller) { try { await controller.close(); } catch { /* ignore */ } }
    await api.close();
    await rmWithRetry(dir);
  }
});

test('direct: startGateway attach mode + standalone plain and TLS modes serve encrypted RPC', async () => {
  const dir = makeTmp('gw');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const api = await startMockApi();
  const hk = generateIdentity();
  const room = generateRoom();
  const psk = generatePsk();
  const httpSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('http-ok');
  });
  await new Promise((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
  const httpPort = httpSrv.address().port;
  let attached = null;
  let standalone = null;
  let standaloneTls = null;
  try {
    // attach to existing HTTP server
    attached = await startGateway({
      server: httpSrv,
      path: '/gw',
      localBaseUrl: api.baseUrl,
      hostKey: hk,
      room,
      psk,
      config: { home },
    });
    assert.equal(attached.ownsServer, false);
    assert.equal(attached.isTls, false);
    assert.equal(attached.port, httpPort);
    const plain = await httpsGetPlain(`http://127.0.0.1:${httpPort}/ok`);
    assert.equal(plain.body, 'http-ok');
    const wsA = await connectWebSocket(`ws://127.0.0.1:${httpPort}/gw`, { timeoutMs: 2000 });
    const sessA = await attachClientSession(wsA, { room, psk, hostPub: hk.publicKeyB64, clientKey: generateIdentity(), timeoutMs: 2000 });
    const repliesA = [];
    sessA.onMessage((m) => repliesA.push(m));
    sessA.send({ id: 'p', method: 'ping', params: {} });
    await waitFor(() => repliesA.some((r) => r.id === 'p'));
    assert.equal(repliesA.find((r) => r.id === 'p').result.ok, true);
    sessA.close();
    await attached.close();
    attached = null;
    assert.equal(httpSrv.listenerCount('upgrade'), 0);

    // standalone plain ws
    standalone = await startGateway({
      host: '127.0.0.1',
      port: 0,
      path: '/ws',
      localBaseUrl: api.baseUrl,
      hostKey: hk,
      room,
      psk,
      config: { home: path.join(dir, 'home-plain') },
    });
    assert.equal(standalone.ownsServer, true);
    assert.equal(standalone.isTls, false);
    assert.ok(standalone.port > 0);
    const health = await httpsGetPlain(`http://127.0.0.1:${standalone.port}/health`);
    assert.deepEqual(JSON.parse(health.body), { ok: true, name: 'spa-gateway' });
    const wsB = await connectWebSocket(`ws://127.0.0.1:${standalone.port}/ws`, { timeoutMs: 2000 });
    const sessB = await attachClientSession(wsB, { room, psk, hostPub: hk.publicKeyB64, clientKey: generateIdentity(), timeoutMs: 2000 });
    const repliesB = [];
    sessB.onMessage((m) => repliesB.push(m));
    sessB.send({ id: 's', method: 'state.get', params: {} });
    await waitFor(() => repliesB.some((r) => r.id === 's'));
    assert.equal(repliesB.find((r) => r.id === 's').result.path, '/api/state');
    sessB.close();
    await standalone.close();
    standalone = null;

    // standalone TLS wss
    standaloneTls = await startGateway({
      host: '127.0.0.1',
      port: 0,
      path: '/ws',
      cert: TEST_CERT,
      key: TEST_KEY,
      localBaseUrl: api.baseUrl,
      hostKey: hk,
      room,
      psk,
      config: { home: path.join(dir, 'home-tls') },
    });
    assert.equal(standaloneTls.isTls, true);
    const healthTls = await httpsGet(`https://127.0.0.1:${standaloneTls.port}/health`);
    assert.equal(healthTls.status, 200);
    // strict TLS client without CA must fail
    const untrusted = await rejection(connectWebSocket(`wss://127.0.0.1:${standaloneTls.port}/ws`, { timeoutMs: 1500 }));
    assert.ok(untrusted instanceof Error);
    const wsT = await connectWebSocket(`wss://127.0.0.1:${standaloneTls.port}/ws`, { ca: TEST_CERT, timeoutMs: 2000 });
    const sessT = await attachClientSession(wsT, { room, psk, hostPub: hk.publicKeyB64, clientKey: generateIdentity(), timeoutMs: 2000 });
    const repliesT = [];
    sessT.onMessage((m) => repliesT.push(m));
    sessT.send({ id: 't', method: 'ping', params: {} });
    await waitFor(() => repliesT.some((r) => r.id === 't'));
    assert.equal(repliesT.find((r) => r.id === 't').result.ok, true);
    sessT.close();
    await standaloneTls.close();
    standaloneTls = null;

    // bad params on startDirectRemote: invalid room rejected
    const badRoom = await rejection(startDirectRemote({
      config: { home, remote: { direct: { host: '127.0.0.1', port: 0, cert: TEST_CERT, key: TEST_KEY } } },
      localBaseUrl: api.baseUrl,
      hostKey: path.join(dir, 'hk.pem'),
      room: 'short',
      psk,
      mobileDir: dir,
    }));
    assert.equal(badRoom.code, 'BAD_ROOM');
  } finally {
    if (attached) { try { await attached.close(); } catch { /* ignore */ } }
    if (standalone) { try { await standalone.close(); } catch { /* ignore */ } }
    if (standaloneTls) { try { await standaloneTls.close(); } catch { /* ignore */ } }
    await closeHttpServer(httpSrv);
    await api.close();
    await rmWithRetry(dir);
  }
});

test('gateway: jobs.output / jobs.kill use an injected JobManager and validate params', async () => {
  const store = {
    j1: {
      jobId: 'j1',
      status: 'done',
      exitCode: 0,
      stdout: 'l1\nl2\nl3\nl4',
      stderr: 'e1\ne2\ne3',
      truncated: false,
      startedAt: 1,
      endedAt: 2,
    },
  };
  const killed = [];
  const jobManager = {
    getOutput(id) { return store[id] ? { ...store[id] } : null; },
    kill(id) {
      if (!store[id]) return null;
      killed.push(id);
      store[id].status = 'killed';
      return { ...store[id] };
    },
    list() { return Object.values(store).map((j) => ({ ...j })); },
  };
  const api = await startMockApi();
  try {
    // dispatchRpc with explicit jobManager
    const full = await dispatchRpc({ method: 'jobs.output', params: { jobId: 'j1' }, baseUrl: api.baseUrl, jobManager });
    assert.equal(full.status, 'done');
    assert.equal(full.stdout, 'l1\nl2\nl3\nl4');
    assert.equal(full.stderr, 'e1\ne2\ne3');
    const limited = await dispatchRpc({ method: 'jobs.output', params: { jobId: 'j1', lines: 2 }, baseUrl: api.baseUrl, jobManager });
    assert.equal(limited.stdout, 'l3\nl4');
    assert.equal(limited.stderr, 'e2\ne3');
    assert.equal(limited.lines, 2);
    assert.equal(api.requests.length, 0, 'jobs.output must not call the local HTTP API');

    // registry fallback
    const killRes = await dispatchRpc({ method: 'jobs.kill', params: { jobId: 'j1' }, baseUrl: api.baseUrl, registry: { jobManager } });
    assert.equal(killRes.status, 'killed');
    assert.deepEqual(killed, ['j1']);
    assert.equal(api.requests.length, 0, 'jobs.kill must not call the local HTTP API');

    // unknown job -> INVALID_PARAMS
    const unknown = await rejection(dispatchRpc({ method: 'jobs.output', params: { jobId: 'nope' }, baseUrl: api.baseUrl, jobManager }));
    assert.equal(unknown.code, RPC_ERRORS.INVALID_PARAMS);
    const unknownKill = await rejection(dispatchRpc({ method: 'jobs.kill', params: { jobId: 'nope' }, baseUrl: api.baseUrl, jobManager }));
    assert.equal(unknownKill.code, RPC_ERRORS.INVALID_PARAMS);

    // missing jobId / bad lines -> INVALID_PARAMS
    const noId = await rejection(dispatchRpc({ method: 'jobs.kill', params: {}, baseUrl: api.baseUrl, jobManager }));
    assert.equal(noId.code, RPC_ERRORS.INVALID_PARAMS);
    const badLines = await rejection(dispatchRpc({ method: 'jobs.output', params: { jobId: 'j1', lines: 0 }, baseUrl: api.baseUrl, jobManager }));
    assert.equal(badLines.code, RPC_ERRORS.INVALID_PARAMS);

    // no JobManager -> INTERNAL (not METHOD_NOT_FOUND)
    assert.ok(RPC_METHODS.includes('jobs.output'));
    assert.ok(RPC_METHODS.includes('jobs.kill'));
    const noJm = await rejection(dispatchRpc({ method: 'jobs.output', params: { jobId: 'j1' }, baseUrl: api.baseUrl }));
    assert.equal(noJm.code, RPC_ERRORS.INTERNAL);

    // envelope via createGateway (default send + callback send)
    const sent = [];
    const gw = createGateway({ localBaseUrl: api.baseUrl, jobManager, send: (m) => sent.push(m) });
    await gw.handle({ jsonrpc: '2.0', id: 9, method: 'jobs.output', params: { jobId: 'j1', lines: 1 } });
    assert.equal(sent.at(-1).id, 9);
    assert.equal(sent.at(-1).result.stdout, 'l4');
    assert.equal(sent.at(-1).result.stderr, 'e3');
    await gw.handle({ jsonrpc: '2.0', id: 10, method: 'jobs.kill', params: { jobId: 'j1' } }, (m) => sent.push(m));
    assert.equal(sent.at(-1).id, 10);
    assert.equal(sent.at(-1).result.status, 'killed');
    assert.equal(sent.at(-1).result.jobId, 'j1');

    // gateway built without a JobManager answers with a clear error, not -32601
    const sent2 = [];
    const gw2 = createGateway({ localBaseUrl: api.baseUrl, send: (m) => sent2.push(m) });
    await gw2.handle({ jsonrpc: '2.0', id: 11, method: 'jobs.output', params: { jobId: 'j1' } }, (m) => sent2.push(m));
    assert.equal(sent2.at(-1).id, 11);
    assert.equal(sent2.at(-1).error.code, RPC_ERRORS.INTERNAL);
    assert.match(sent2.at(-1).error.message, /job manager unavailable/);

    // createGateway with registry fallback
    const sent3 = [];
    const gw3 = createGateway({ localBaseUrl: api.baseUrl, registry: { jobManager }, send: (m) => sent3.push(m) });
    await gw3.handle({ jsonrpc: '2.0', id: 12, method: 'jobs.output', params: { jobId: 'j1' } }, (m) => sent3.push(m));
    assert.equal(sent3.at(-1).id, 12);
    assert.equal(sent3.at(-1).result.stdout, 'l1\nl2\nl3\nl4');
  } finally {
    await api.close();
  }
});

function httpsGetPlain(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}
