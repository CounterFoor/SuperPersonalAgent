/**
 * P1 remote access — relay server + relay host client + end-to-end E2EE tests.
 *
 * Fully offline: loopback only, random ports, temporary directories, and a
 * throwaway self-signed certificate generated for these tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  generateIdentity,
  generateRoom,
  generatePsk,
  createInvite,
  encodeInvite,
  decodeInvite,
} from '../src/remote/crypto.js';
import { attachClientSession } from '../src/remote/session.js';
import { connectWebSocket, WS_READY_STATE } from '../src/remote/ws.js';
import { RPC_ERRORS } from '../src/remote/gateway.js';
import { startRelay, RELAY_PATH } from '../src/relay/server.js';
import { startRelayClient } from '../src/remote/relay-client.js';

// ---------------------------------------------------------------------------
// Offline fixtures and helpers (self-signed cert for tests only)
// ---------------------------------------------------------------------------

const TEST_CERT = "-----BEGIN CERTIFICATE-----\nMIIC7jCCAdagAwIBAgIUS/eI7gb/uBna4lmTIwVVFKP372UwDQYJKoZIhvcNAQEL\nBQAwADAeFw0yNjEyMjkxMjIyNDZaFw0zNjEyMjYxMjIyNDZaMAAwggEiMA0GCSqG\nSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDWzUUi7K6+YgC2rRLoxVeo4qVxrn8KlDkB\nWhtTAyQr4omjEX5kWJb+I/Qzzf3Je9LD5Sb4VYEBI53O3W4alfec9uJqc84ufv++\nVF6FH7AqMD4zx105Gx7CDtrc1ZF2yT2VKN4OuH3DhsYuCrI5U6PXI0gR+eBSoQ3s\nkEkCwiyK6b6PAAZkABxh38mQBVx2+dDaVdtMoPl9Im943n7iThNPJg+sNzhztZwG\nc8jOlpdZApoKiUUX0SnWCC88SFBQ9/O/M62Pw0q0E2jc18t7gmb13WcauNIQLvct\nmKpkZukF+vHJMXNrxeE3tulUW6Y9IjlfL1G+snK+J+Q4eDjqYjRzAgMBAAGjYDBe\nMB0GA1UdDgQWBBTlCLNqU2onELNCglRqhw4ntLMuhTAPBgNVHRMBAf8EBTADAQH/\nMCwGA1UdEQQlMCOCCWxvY2FsaG9zdIcEfwAAAYcQAAAAAAAAAAAAAAAAAAAAATAN\nBgkqhkiG9w0BAQsFAAOCAQEAo/0R3Xqm3bJBvIqlaL7MOKGRjcxpKU8Fq0gw/7Rg\na4U20MQikbDzSJYG1kLihmrps0Q6HZvXw8t9BGDtxh0vJyizYWj32f8qUHmVyZss\nG+XM5EBPL2KXAYjtt5T2TgVTyxDrZMno7/SpXzWGORr2P97VAah+0V/g+aBtA2DS\nJ5v7dZUv23vUxvYSFn4ee/bGn8CsgcHXi1OCQWlPNsFt/5KTgMh+cQU+wS6EbHnW\nZQJhfFG+WtQpLfuZ94NrzZhsAJva2LZykRi+P323QA7l1vo4+vmpvD3KoLIjIuPY\nZQU4PI6+3N7Ja8EF6CjwHP/KlXohAS3zvqaFjCrwyKMehg==\n-----END CERTIFICATE-----";
const TEST_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDWzUUi7K6+YgC2\nrRLoxVeo4qVxrn8KlDkBWhtTAyQr4omjEX5kWJb+I/Qzzf3Je9LD5Sb4VYEBI53O\n3W4alfec9uJqc84ufv++VF6FH7AqMD4zx105Gx7CDtrc1ZF2yT2VKN4OuH3DhsYu\nCrI5U6PXI0gR+eBSoQ3skEkCwiyK6b6PAAZkABxh38mQBVx2+dDaVdtMoPl9Im94\n3n7iThNPJg+sNzhztZwGc8jOlpdZApoKiUUX0SnWCC88SFBQ9/O/M62Pw0q0E2jc\n18t7gmb13WcauNIQLvctmKpkZukF+vHJMXNrxeE3tulUW6Y9IjlfL1G+snK+J+Q4\neDjqYjRzAgMBAAECggEABD85XPKQlU1dq/AxK0nK9ufJ01C9OOiOGsCCBkISy7RB\nUrc3mYc8G8yOVs5WOWKa+Vt9066tuDaVraNP6+mReCJ7piiOAIP1Ob5gh7zTzxQx\nkbnmEURJnrR4VLWY5xFYTOZ0fiBTO6APFfiTF4X++4drlyO0euFynqVPDXkj+RXh\nzZQp8KO1+81unt5igN7TNLMDj2T0jzTsblgHVV8cFyxy+F+qN3Mtc2Av+XdcAzvE\np8yLohT219Qq3fDdJrl1g57Foqx/7v8g+9UVtXYUGwJyCR2jND7prWV/jnuS1i4j\n/l76IFq91hYSoHVjCGHFZwpmqnYA4i/5GrHapUQ88QKBgQD/+s5Amzlo2+zdFStz\nPKQACd38P2aUBWsw80WDFRCGn6zBNonioHEuwZMvV8sDUoCGL3V0y7ymD6/nhQ0L\nhAG5MWaN8vQg/6UU84m6olYHHNwpHIK6tBTXctFAIUGSdqkLt5U7N6rH/t3SNqR2\ndPsmRdOAOVC4TGOx8SL0ie676wKBgQDW0aD5zFcuag450h0SHoUYSlp9NMqdDt1i\nn6Vyy1BhBzVI8piBLQlQPTafnIZxHxhfC/kpytCRHQdWkpU/3ehtjk6ZrlnHpPaA\nEUKyl7bwSAy481lU4vx1aYOk3f8o9J1w4xTlGXnJQc1SzDGv2a7/PizXK9vFcKPE\nsfNzRGtvmQKBgQCNy5GayiFYC5M+uC5UbD/wYYbc5wXccs/40pkrzmxUFnksohhp\nODTaEJKGhBxJ39af/gQTSZRbbI8lMVeTjHEj89B6Sx2edd4tJ+agQrJiyELQZyGn\naH+vBMQSwRlAl4h2nCAHKIPquyyG+IvLrms8vSs2eQlUvcPv2sJhMVLUNwKBgA1x\nPraC7+2qm0tI96K7oC598J2nIQqk9HuIa+z8BgKcVdxDugFTVSLdQb7JJ6yKepbw\nA952n4iFHYFwWMCPXU0Fu6toOpwAmaA39EmCruLoT0t/htaGAbBDMwatEZt5eySm\nQRd4+aL7aCLHPlC3uXilZl7skqsPOmBDlm1fGa35AoGBAMfbH6PW7DLU6inby+vF\nf4hbn0ehtEu60gB9N2Meg7augMld+TeM9FGTbC0uNAEHxds1e7B+dZ8xrNSlduE9\nP1dsPB7JV2dx7gTCVpGsKWl74ubUQ9/HD7A5tFDbnlhXqdBVdqhqQGJJ/mRYvF+x\nclbxr6lEk+3JbJ9+wXGJJuS1\n-----END PRIVATE KEY-----";

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `spa-p1-relay-${prefix}-`));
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

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 15, label = 'condition' } = {}) {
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

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected promise to reject');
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

function httpGet(url, { method = 'GET', ca = null } = {}) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const opts = { method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: {} };
  if (ca) opts.ca = ca;
  return new Promise((resolve, reject) => {
    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function trackWs(ws) {
  const messages = [];
  const closes = [];
  const errors = [];
  ws.on('message', (data, isBinary) => messages.push({ data, isBinary }));
  ws.on('close', (code, reason) => closes.push({ code, reason }));
  ws.on('error', (err) => errors.push(err));
  return { messages, closes, errors };
}

// A raw TCP spy between the mobile client and the relay. It records every byte
// in both directions so the test can prove only ciphertext crosses the wire.
function startTcpSpy(targetHost, targetPort) {
  const captured = { toRelay: Buffer.alloc(0), toClient: Buffer.alloc(0) };
  const sockets = new Set();
  const server = net.createServer((clientSock) => {
    const upstream = net.connect(targetPort, targetHost);
    sockets.add(clientSock);
    sockets.add(upstream);
    clientSock.on('data', (d) => {
      captured.toRelay = Buffer.concat([captured.toRelay, d]);
      if (!upstream.destroyed) upstream.write(d);
    });
    upstream.on('data', (d) => {
      captured.toClient = Buffer.concat([captured.toClient, d]);
      if (!clientSock.destroyed) clientSock.write(d);
    });
    const kill = () => {
      try { clientSock.destroy(); } catch { /* ignore */ }
      try { upstream.destroy(); } catch { /* ignore */ }
    };
    clientSock.on('error', kill);
    upstream.on('error', kill);
    clientSock.on('close', () => { try { upstream.end(); } catch { /* ignore */ } });
    upstream.on('close', () => { try { clientSock.end(); } catch { /* ignore */ } });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        captured,
        close: () => new Promise((r) => {
          for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
          try { server.close(() => r()); } catch { r(); }
        }),
      });
    });
  });
}

// Minimal raw WebSocket client over http.request that never sends pong frames.
// Used to verify the relay's heartbeat and idle-timeout close (1001 idle timeout).
function openRawSilentWs(port, requestPath) {
  const state = { upgraded: false, pings: 0, closeCode: null, closeReason: '', closed: false };
  let reqRef = null;
  const done = new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    });
    reqRef = req;
    req.on('upgrade', (res, socket, head) => {
      state.upgraded = true;
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const onData = (chunk) => {
        if (chunk && chunk.length) buf = Buffer.concat([buf, chunk]);
        for (;;) {
          if (buf.length < 2) return;
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = Buffer.from(buf.subarray(off, off + len));
          buf = buf.subarray(off + len);
          if (opcode === 0x9) {
            state.pings += 1; // deliberately never pong
          } else if (opcode === 0x8) {
            state.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            state.closeReason = payload.subarray(2).toString('utf8');
            // Echo a masked close frame per RFC 6455.
            const mask = crypto.randomBytes(4);
            for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
            try { socket.write(Buffer.concat([Buffer.from([0x88, 0x80 | payload.length]), mask, payload])); } catch { /* ignore */ }
            try { socket.end(); } catch { /* ignore */ }
          }
        }
      };
      socket.on('data', onData);
      if (buf.length) onData(Buffer.alloc(0));
      socket.on('close', () => { state.closed = true; resolve(state); });
      socket.on('error', () => { /* closed */ });
    });
    req.on('response', (res) => reject(new Error(`unexpected HTTP ${res.statusCode}`)));
    req.on('error', reject);
    req.end();
  });
  return { state, done, destroy: () => { try { reqRef?.destroy(); } catch { /* ignore */ } } };
}

async function startRelayOnPort(port) {
  let lastErr = null;
  for (let i = 0; i < 15; i += 1) {
    try {
      return await startRelay({ host: '127.0.0.1', port, silent: true });
    } catch (err) {
      lastErr = err;
      await sleep(100);
    }
  }
  throw lastErr;
}

// Minimal local HTTP/SSE API (no real network).
function startMockApi() {
  const requests = [];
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
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        body,
      });
      if (url.pathname === '/api/chat') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
        const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        const runId = 'run-xyz';
        send({ type: 'run_start', runId, sessionId: (body && body.sessionId) || 's-1' });
        send({ type: 'delta', runId, text: 'Hel' });
        send({ type: 'delta', runId, text: 'lo' });
        send({ type: 'done', runId, taskId: 't-42', usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } });
        res.end();
        return;
      }
      if (url.pathname === '/api/skills') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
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
        close: () => new Promise((r) => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          server.close(() => r());
        }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// relay server
// ---------------------------------------------------------------------------

test('relay: refuses non-loopback plaintext, cert/key mismatch and invalid args', async () => {
  for (const host of ['0.0.0.0', '192.168.1.10', 'relay.example.com']) {
    const err = await rejection(startRelay({ host, port: 0, silent: true }));
    assert.ok(err instanceof Error);
    assert.equal(err.code, 'TLS_REQUIRED', `host ${host} must require TLS`);
    assert.match(err.message, /TLS|cert|证书/i);
  }
  const certOnly = await rejection(startRelay({ host: '127.0.0.1', port: 0, cert: TEST_CERT, silent: true }));
  assert.equal(certOnly.code, 'TLS_CONFIG');
  const keyOnly = await rejection(startRelay({ host: '127.0.0.1', port: 0, key: TEST_KEY, silent: true }));
  assert.equal(keyOnly.code, 'TLS_CONFIG');
  const emptyHost = await rejection(startRelay({ host: '', port: 0, silent: true }));
  assert.equal(emptyHost.code, 'BAD_ARG');
  const badPort = await rejection(startRelay({ host: '127.0.0.1', port: 70000, silent: true }));
  assert.equal(badPort.code, 'BAD_ARG');
  const nanPort = await rejection(startRelay({ host: '127.0.0.1', port: 'abc', silent: true }));
  assert.equal(nanPort.code, 'BAD_ARG');

  // loopback plaintext is allowed
  const relay = await startRelay({ host: '127.0.0.1', port: 0, silent: true });
  try {
    assert.equal(relay.isTls, false);
    assert.equal(relay.url, `ws://127.0.0.1:${relay.port}${RELAY_PATH}`);
    assert.ok(relay.port > 0);
    assert.equal(relay.getStats().rooms, 0);
    assert.equal(relay.getStats().activeConnections, 0);
  } finally {
    await relay.close();
  }
  assert.equal(relay.closed, true);
});

test('relay: loopback plaintext serves health and /m mobile static with traversal guard', async () => {
  const dir = makeTmp('static');
  const mobile = path.join(dir, 'mobile');
  fs.mkdirSync(mobile, { recursive: true });
  fs.writeFileSync(path.join(mobile, 'index.html'), '<h1>SPA Relay</h1>', 'utf8');
  fs.writeFileSync(path.join(mobile, 'app.js'), 'console.log("mobile");', 'utf8');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'TOPSECRET', 'utf8');
  const relay = await startRelay({ host: '127.0.0.1', port: 0, silent: true, mobileDir: mobile });
  try {
    const base = `http://127.0.0.1:${relay.port}`;
    // index.html self-reference: ws relay has no HTTP listener of its own, /m serves mobileDir
    const health = await httpGet(`${base}/health`);
    assert.equal(health.status, 200);
    const healthJson = JSON.parse(health.body);
    assert.equal(healthJson.name, 'spa-relay');
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.rooms, 0);
    assert.equal(healthJson.activeConnections, 0);
    const root = await httpGet(`${base}/`);
    assert.equal(root.status, 200);
    assert.equal(JSON.parse(root.body).name, 'spa-relay');

    const index = await httpGet(`${base}/m`);
    assert.equal(index.status, 200);
    assert.match(index.body, /SPA Relay/);
    assert.match(index.headers['content-type'], /text\/html/);
    const app = await httpGet(`${base}/m/app.js`);
    assert.equal(app.status, 200);
    assert.match(app.body, /mobile/);
    assert.match(app.headers['content-type'], /javascript/);
    assert.equal(app.headers['x-content-type-options'], 'nosniff');
    const head = await httpGet(`${base}/m/app.js`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    const missing = await httpGet(`${base}/m/nope.js`);
    assert.equal(missing.status, 404);
    const traversal = await httpGet(`${base}/m/..%2f..%2fsecret.txt`);
    assert.equal(traversal.status, 400);
    assert.equal(traversal.body.includes('TOPSECRET'), false);
    const encodedSep = await httpGet(`${base}/m/..%5csecret.txt`);
    assert.equal(encodedSep.status, 400);
    const other = await httpGet(`${base}/other`);
    assert.equal(other.status, 404);
    const post = await httpGet(`${base}/health`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.match(post.headers.allow, /GET/);
  } finally {
    await relay.close();
    await rmWithRetry(dir);
  }
});

test('relay: pairs one host + one client per room and forwards opaque frames unmodified', async () => {
  const relay = await startRelay({ host: '127.0.0.1', port: 0, silent: true });
  try {
    const room = generateRoom();
    const url = (role, r = room) => `${relay.url}?role=${role}&room=${r}`;

    // Bad upgrades rejected before any room is created.
    const noRole = await rejection(connectWebSocket(`${relay.url}?room=${room}`, { timeoutMs: 1500 }));
    assert.equal(noRole.code, 'UPGRADE_FAILED');
    assert.equal(noRole.status, 400);
    const badRole = await rejection(connectWebSocket(url('admin'), { timeoutMs: 1500 }));
    assert.equal(badRole.status, 400);
    const badRoom = await rejection(connectWebSocket(url('host', 'too-short'), { timeoutMs: 1500 }));
    assert.equal(badRoom.status, 400);
    const missingRoom = await rejection(connectWebSocket(`${relay.url}?role=host`, { timeoutMs: 1500 }));
    assert.equal(missingRoom.status, 400);
    assert.ok(relay.getStats().rejected >= 4);
    assert.equal(relay.getStats().rooms, 0, 'rejected upgrades must not create rooms');

    // Standard WebSocket client handshake (no auth headers) also works.
    const hostWs = await connectWebSocket(url('host'), { timeoutMs: 2000 });
    const host = trackWs(hostWs);
    const dupHost = await rejection(connectWebSocket(url('host'), { timeoutMs: 1500 }));
    assert.equal(dupHost.code, 'UPGRADE_FAILED');
    assert.equal(dupHost.status, 409);

    // Text sent while no client is present is dropped, never queued.
    hostWs.send('before-client');
    await sleep(40);

    const clientWs = await connectWebSocket(url('client'), { timeoutMs: 2000 });
    const client = trackWs(clientWs);
    const dupClient = await rejection(connectWebSocket(url('client'), { timeoutMs: 1500 }));
    assert.equal(dupClient.status, 409);
    await waitFor(() => relay.getStats().activeConnections === 2 && relay.getStats().rooms === 1);
    await sleep(60);
    assert.equal(client.messages.length, 0, 'pre-connect messages must not be delivered');

    // The relay is blind: arbitrary text and binary frames pass through unchanged.
    const text = 'not json at all {{{ "op":"x"';
    clientWs.send(text);
    await waitFor(() => host.messages.length === 1);
    assert.equal(host.messages[0].isBinary, false);
    assert.equal(host.messages[0].data, text);
    const bin = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0]);
    hostWs.send(bin);
    await waitFor(() => client.messages.length === 1);
    assert.equal(client.messages[0].isBinary, true);
    assert.deepEqual(Buffer.from(client.messages[0].data), bin);
    const big = crypto.randomBytes(4096);
    clientWs.send(big);
    await waitFor(() => host.messages.length === 2);
    assert.equal(host.messages[1].isBinary, true);
    assert.deepEqual(Buffer.from(host.messages[1].data), big);
    const stats = relay.getStats();
    assert.ok(stats.forwardedMessages >= 3);
    assert.ok(stats.forwardedBytes >= Buffer.byteLength(text) + bin.length + big.length);

    // A different room is independent: a client cannot eavesdrop on room A.
    const otherRoom = generateRoom();
    const otherHost = await connectWebSocket(`${relay.url}?role=host&room=${otherRoom}`, { timeoutMs: 2000 });
    const otherClient = await connectWebSocket(`${relay.url}?role=client&room=${otherRoom}`, { timeoutMs: 2000 });
    const oh = trackWs(otherHost);
    const oc = trackWs(otherClient);
    clientWs.send('only-room-a');
    await waitFor(() => host.messages.some((m) => m.data === 'only-room-a'));
    await sleep(50);
    assert.equal(oc.messages.length, 0);
    assert.equal(oh.messages.length, 0);
    otherHost.close();
    otherClient.close();
    await waitFor(() => relay.getStats().rooms === 1);

    // Closing the host closes the client with 1001 peer disconnected and frees the room.
    hostWs.close(1000, 'bye');
    await waitFor(() => client.closes.length > 0);
    assert.equal(client.closes[0].code, 1001);
    assert.equal(client.closes[0].reason, 'peer disconnected');
    await waitFor(() => relay.connectedRooms === 0 && relay.getStats().activeConnections === 0);

    // The slot can be reused after disconnect.
    const hostWs2 = await connectWebSocket(url('host'), { timeoutMs: 2000 });
    const host2 = trackWs(hostWs2);
    const clientWs2 = await connectWebSocket(url('client'), { timeoutMs: 2000 });
    trackWs(clientWs2);
    clientWs2.send('after-reuse');
    await waitFor(() => host2.messages.some((m) => m.data === 'after-reuse'));
    hostWs2.close();
    clientWs2.close();
    await waitFor(() => relay.connectedRooms === 0);
  } finally {
    await relay.close();
  }
});

test('relay: rate limit closes with 4029 and oversized payload closes with 1009', async () => {
  // Rate limit: tiny token bucket, negligible refill.
  let relay = await startRelay({ host: '127.0.0.1', port: 0, silent: true, rateLimit: { capacity: 5, refillPerSec: 0.001 } });
  try {
    const room = generateRoom();
    const url = (role) => `${relay.url}?role=${role}&room=${room}`;
    const hostWs = await connectWebSocket(url('host'), { timeoutMs: 2000 });
    const host = trackWs(hostWs);
    const clientWs = await connectWebSocket(url('client'), { timeoutMs: 2000 });
    const client = trackWs(clientWs);
    for (let i = 0; i < 12; i += 1) clientWs.send(`m${i}`);
    await waitFor(() => client.closes.length > 0, { label: 'rate limited close' });
    assert.equal(client.closes[0].code, 4029);
    assert.equal(client.closes[0].reason, 'rate limit exceeded');
    await waitFor(() => host.closes.length > 0);
    assert.equal(host.closes[0].code, 1001);
    const stats = relay.getStats();
    assert.ok(stats.rateLimited >= 1);
    assert.ok(stats.forwardedMessages <= 5, `at most capacity messages should be forwarded, got ${stats.forwardedMessages}`);
    await waitFor(() => relay.connectedRooms === 0);
  } finally {
    await relay.close();
    relay = null;
  }

  // Payload limit: 64-byte max, send 200 bytes.
  relay = await startRelay({ host: '127.0.0.1', port: 0, silent: true, maxPayload: 64 });
  try {
    const room = generateRoom();
    const url = (role) => `${relay.url}?role=${role}&room=${room}`;
    const hostWs = await connectWebSocket(url('host'), { timeoutMs: 2000 });
    const host = trackWs(hostWs);
    const clientWs = await connectWebSocket(url('client'), { timeoutMs: 2000 });
    const client = trackWs(clientWs);
    clientWs.send('x'.repeat(200));
    await waitFor(() => client.closes.length > 0, { label: 'oversized close' });
    assert.equal(client.closes[0].code, 1009);
    await waitFor(() => host.closes.length > 0);
    assert.equal(host.closes[0].code, 1001);
    assert.equal(host.messages.length, 0, 'oversized payload must never be forwarded');
  } finally {
    await relay.close();
  }
});

test('relay: heartbeat pings active peers and closes silent peers with 1001 idle timeout', async () => {
  const relay = await startRelay({ host: '127.0.0.1', port: 0, silent: true, pingIntervalMs: 40, idleTimeoutMs: 150 });
  try {
    // 1. Raw client that never pongs is closed with 1001 idle timeout.
    const roomA = generateRoom();
    const raw = openRawSilentWs(relay.port, `${RELAY_PATH}?role=client&room=${roomA}`);
    let timer = null;
    const state = await Promise.race([
      raw.done,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('silent client was not closed')), 4000); }),
    ]).finally(() => clearTimeout(timer));
    assert.equal(state.upgraded, true);
    assert.ok(state.pings >= 1, `server should have sent pings, got ${state.pings}`);
    assert.equal(state.closeCode, 1001);
    assert.equal(state.closeReason, 'idle timeout');
    assert.equal(state.closed, true);

    // 2. Auto-ponging peers survive several ping intervals.
    const roomB = generateRoom();
    const url = (role) => `${relay.url}?role=${role}&room=${roomB}`;
    const hostWs = await connectWebSocket(url('host'), { timeoutMs: 2000 });
    const host = trackWs(hostWs);
    const clientWs = await connectWebSocket(url('client'), { timeoutMs: 2000 });
    const client = trackWs(clientWs);
    let pingsSeen = 0;
    clientWs.on('ping', () => { pingsSeen += 1; });
    await sleep(360);
    assert.equal(clientWs.readyState, WS_READY_STATE.OPEN);
    assert.equal(hostWs.readyState, WS_READY_STATE.OPEN);
    assert.equal(client.closes.length, 0);
    assert.equal(host.closes.length, 0);
    assert.ok(pingsSeen >= 2, `expected heartbeat pings, got ${pingsSeen}`);
    clientWs.close();
    hostWs.close();
    await waitFor(() => relay.connectedRooms === 0, { timeoutMs: 3000 });
  } finally {
    await relay.close();
  }
});

test('relay: TLS mode requires a trusted CA, serves HTTPS health and forwards frames', async () => {
  const relay = await startRelay({ host: '127.0.0.1', port: 0, cert: TEST_CERT, key: TEST_KEY, silent: true });
  try {
    assert.equal(relay.isTls, true);
    assert.equal(relay.url, `wss://127.0.0.1:${relay.port}${RELAY_PATH}`);
    const base = `https://127.0.0.1:${relay.port}`;
    const health = await httpGet(`${base}/health`, { ca: TEST_CERT });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).name, 'spa-relay');
    // A strict client that does not trust the self-signed test cert is refused.
    const strict = await rejection(httpGet(`${base}/health`));
    assert.ok(strict instanceof Error);

    const room = generateRoom();
    const url = (role) => `${relay.url}?role=${role}&room=${room}`;
    const untrusted = await rejection(connectWebSocket(url('host'), { timeoutMs: 1500 }));
    assert.ok(untrusted instanceof Error);

    const hostWs = await connectWebSocket(url('host'), { ca: TEST_CERT, rejectUnauthorized: true, timeoutMs: 2000 });
    const host = trackWs(hostWs);
    const clientWs = await connectWebSocket(url('client'), { ca: TEST_CERT, rejectUnauthorized: true, timeoutMs: 2000 });
    const client = trackWs(clientWs);
    clientWs.send('tls-msg');
    await waitFor(() => host.messages.some((m) => m.data === 'tls-msg'));
    hostWs.send(Buffer.from([9, 8, 7]));
    await waitFor(() => client.messages.length === 1);
    assert.equal(client.messages[0].isBinary, true);
    assert.deepEqual(Buffer.from(client.messages[0].data), Buffer.from([9, 8, 7]));
    hostWs.close();
    clientWs.close();
    await waitFor(() => relay.connectedRooms === 0);
  } finally {
    await relay.close();
  }
});

// ---------------------------------------------------------------------------
// relay host client
// ---------------------------------------------------------------------------

test('relay-client: validates config and handles failures without an error listener', async () => {
  const dir = makeTmp('client');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const hostKeyPath = path.join(dir, 'hk.pem');
  const deadPort = await freePort();
  try {
    const missing = await rejection(startRelayClient({
      config: { home, remote: {} },
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: hostKeyPath,
    }));
    assert.match(missing.message, /relayUrl/);
    const badRoom = await rejection(startRelayClient({
      config: { home, remote: {} },
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: hostKeyPath,
      relayUrl: `ws://127.0.0.1:${deadPort}/ws`,
      room: 'short',
      psk: generatePsk(),
    }));
    assert.match(badRoom.message, /room/);
    const badPsk = await rejection(startRelayClient({
      config: { home, remote: {} },
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: hostKeyPath,
      relayUrl: `ws://127.0.0.1:${deadPort}/ws`,
      room: generateRoom(),
      psk: 'not-a-psk',
    }));
    assert.equal(badPsk.code, 'BAD_PSK');
    // Plaintext ws:// to a non-loopback relay is refused: real relays need wss://.
    const remoteWs = await rejection(startRelayClient({
      config: { home, remote: {} },
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: hostKeyPath,
      relayUrl: 'ws://relay.example.com/ws',
      room: generateRoom(),
      psk: generatePsk(),
    }));
    assert.equal(remoteWs.code, 'BAD_INVITE');
    assert.match(remoteWs.message, /wss/);

    // autoReconnect=false without an 'error' listener: ends stopped, never crashes.
    const stop1 = await startRelayClient({
      config: { home, remote: {} },
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: hostKeyPath,
      relayUrl: `ws://127.0.0.1:${deadPort}/ws`,
      room: generateRoom(),
      psk: generatePsk(),
      autoReconnect: false,
      reconnect: { minMs: 20, maxMs: 40, jitter: 0 },
      wsOptions: { timeoutMs: 400 },
      handshakeTimeoutMs: 400,
    });
    await waitFor(() => stop1.state === 'stopped', { timeoutMs: 4000, label: 'autoReconnect=false ends stopped' });
    assert.equal(stop1.stats.attempts, 1);
    assert.equal(stop1.connected, false);
    await stop1.close();
    assert.equal(stop1.state, 'stopped');

    // autoReconnect=true without an 'error' listener: retries keep running.
    const stop2 = await startRelayClient({
      config: { home, remote: {} },
      localBaseUrl: 'http://127.0.0.1:1',
      hostKey: hostKeyPath,
      relayUrl: `ws://127.0.0.1:${deadPort}/ws`,
      room: generateRoom(),
      psk: generatePsk(),
      reconnect: { minMs: 20, maxMs: 40, jitter: 0 },
      wsOptions: { timeoutMs: 400 },
      handshakeTimeoutMs: 400,
    });
    await waitFor(() => stop2.stats.attempts >= 3, { timeoutMs: 5000, label: 'reconnect retries' });
    assert.equal(stop2.state === 'reconnecting' || stop2.state === 'connecting', true);
    await stop2.close();
    assert.equal(stop2.state, 'stopped');
    assert.equal(fs.existsSync(hostKeyPath), true);
  } finally {
    await rmWithRetry(dir);
  }
});

// ---------------------------------------------------------------------------
// end-to-end: mobile E2EE client <-> TCP spy <-> relay <-> relay-client (host)
// ---------------------------------------------------------------------------

test('relay e2e: E2EE RPC + chat SSE + jobs through relay, wire opacity, bad PSK/hostPub, reconnect', async () => {
  const dir = makeTmp('e2e');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const hostKeyPath = path.join(dir, 'host-key.pem');
  const api = await startMockApi();
  const auditEvents = [];
  const hostErrors = [];
  const jobStore = {
    j1: { jobId: 'j1', status: 'done', exitCode: 0, stdout: 'l1\nl2\nl3', stderr: 'e1', truncated: false, startedAt: 1, endedAt: 2 },
  };
  const jobManager = {
    getOutput: (id) => (jobStore[id] ? { ...jobStore[id] } : null),
    kill: (id) => (jobStore[id] ? { ...jobStore[id], status: 'killed' } : null),
    list: () => Object.values(jobStore).map((j) => ({ ...j })),
  };
  let relay = null;
  let relay2 = null;
  let proxy = null;
  let host = null;
  try {
    relay = await startRelay({ host: '127.0.0.1', port: 0, silent: true });
    const relayPort = relay.port;
    assert.equal(relay.url, `ws://127.0.0.1:${relayPort}/ws`);
    const room = generateRoom();
    const psk = generatePsk();
    proxy = await startTcpSpy('127.0.0.1', relayPort);
    const roomUrl = (port, role) => `ws://127.0.0.1:${port}/ws?role=${role}&room=${encodeURIComponent(room)}`;

    host = await startRelayClient({
      config: { home, remote: {} },
      localBaseUrl: api.baseUrl,
      hostKey: hostKeyPath,
      relayUrl: `ws://127.0.0.1:${proxy.port}/ws`,
      room,
      psk,
      jobManager,
      audit: (type, data) => auditEvents.push({ type, data }),
      reconnect: { minMs: 40, maxMs: 120, jitter: 0 },
      wsOptions: { timeoutMs: 2000 },
      handshakeTimeoutMs: 2000,
    });
    host.on('error', (e) => hostErrors.push(e));
    assert.ok(host.hostPub.length > 20);
    assert.match(host.url, /role=host/);
    assert.match(host.url, new RegExp(`room=${room}`));
    assert.equal(fs.existsSync(hostKeyPath), true);
    assert.match(fs.readFileSync(hostKeyPath, 'utf8'), /-----BEGIN PRIVATE KEY-----/);
    await waitFor(() => relay.getStats().activeConnections === 1, { label: 'host connected to relay' });
    assert.equal(host.state, 'handshaking');
    assert.equal(relay.getStats().rooms, 1);

    // Invite carries the room + PSK + host public key; the public URL never holds the PSK.
    const invite = createInvite({ room, psk, relayUrl: relay.url, hostPub: host.hostPub });
    const encoded = encodeInvite(invite);
    assert.ok(encoded.startsWith('spa://pair?d='));
    assert.equal(encoded.includes(psk), false, 'PSK must not appear in the plaintext invite URI');
    const parsedInvite = decodeInvite(encoded);
    assert.equal(parsedInvite.room, room);
    assert.equal(parsedInvite.psk, psk);
    assert.equal(parsedInvite.hostPub, host.hostPub);
    assert.equal(parsedInvite.relayUrl, relay.url);

    // --- First paired client, through the TCP spy ---
    const clientKey = generateIdentity();
    const ws1 = await connectWebSocket(roomUrl(proxy.port, 'client'), { timeoutMs: 2000 });
    trackWs(ws1);
    const session1 = await attachClientSession(ws1, { invite, clientKey, timeoutMs: 3000 });
    assert.equal(session1.role, 'client');
    assert.equal(session1.room, room);
    assert.match(session1.sessionId, /^[0-9a-f-]{20,}$/i);
    await waitFor(() => host.connected === true && host.session, { label: 'host connected after handshake' });
    assert.equal(relay.getStats().activeConnections, 2);
    const devicesFile = path.join(home, 'data', 'remote-devices.json');
    await waitFor(() => fs.existsSync(devicesFile) && JSON.parse(fs.readFileSync(devicesFile, 'utf8')).devices.includes(clientKey.publicKeyB64), { label: 'device persisted' });
    assert.ok(auditEvents.some((e) => e.type === 'remote_connect' && e.data.transport === 'relay' && e.data.newlyPaired === true && e.data.sessionId));

    const replies = [];
    session1.onMessage((m) => replies.push(m));
    const sendRpc = async (id, method, params = {}) => {
      session1.send({ id, method, params });
      await waitFor(() => replies.some((r) => r.id === id), { label: `reply ${id}` });
      return replies.find((r) => r.id === id);
    };

    const r1 = await sendRpc('r1', 'state.get');
    assert.equal(r1.result.path, '/api/state');
    assert.equal(r1.result.method, 'GET');

    const MARKER = 'WIRE_SECRET_MARKER_12345';
    const r2 = await sendRpc('r2', 'memories.add', { content: MARKER });
    assert.equal(r2.result.body.content, MARKER);
    assert.equal(api.requests.some((r) => r.path === '/api/memories' && r.body.content === MARKER), true);

    // jobs.output / jobs.kill served by the injected JobManager, not by local HTTP.
    const reqCountBefore = api.requests.length;
    const r3 = await sendRpc('r3', 'jobs.output', { jobId: 'j1', lines: 2 });
    assert.equal(r3.result.stdout, 'l2\nl3');
    assert.equal(r3.result.stderr, 'e1');
    assert.equal(r3.result.lines, 2);
    const r4 = await sendRpc('r4', 'jobs.kill', { jobId: 'j1' });
    assert.equal(r4.result.jobId, 'j1');
    assert.equal(r4.result.status, 'killed');
    assert.equal(api.requests.length, reqCountBefore, 'jobs.* must not call the local HTTP API');

    const r5 = await sendRpc('r5', 'no.such.method');
    assert.equal(r5.error.code, RPC_ERRORS.METHOD_NOT_FOUND);

    // chat.send streams SSE over the relay: chat.event + run.finished arrive E2EE.
    session1.send({ id: 'r6', method: 'chat.send', params: { message: 'hello relay', sessionId: 's-9' } });
    await waitFor(() => replies.some((r) => r.id === 'r6'), { label: 'chat.send reply' });
    assert.deepEqual(replies.find((r) => r.id === 'r6').result, { runId: 'run-xyz' });
    await waitFor(() => replies.some((m) => m.event === 'run.finished' && m.data?.runId === 'run-xyz'), { label: 'run.finished over relay' });
    const chatEvents = replies.filter((m) => m.event === 'chat.event' && m.data?.runId === 'run-xyz');
    assert.equal(chatEvents.filter((m) => m.data.type === 'delta').length, 2);
    assert.ok(chatEvents.some((m) => m.data.type === 'run_start'));
    const finished = replies.find((m) => m.event === 'run.finished' && m.data?.runId === 'run-xyz');
    assert.equal(finished.data.status, 'completed');
    assert.equal(api.requests.find((r) => r.path === '/api/chat').body.message, 'hello relay');

    // Wire opacity: the spy between client and relay only ever saw ciphertext.
    await sleep(60);
    const wire = Buffer.concat([proxy.captured.toRelay, proxy.captured.toClient]).toString('latin1');
    assert.equal(wire.includes(MARKER), false, 'plaintext payload leaked to the wire');
    assert.equal(wire.includes('memories.add'), false, 'RPC method leaked to the wire');
    assert.equal(wire.includes('jobs.output'), false, 'jobs RPC leaked to the wire');
    assert.equal(wire.includes('hello relay'), false, 'chat payload leaked to the wire');
    assert.equal(wire.includes('run.finished'), false, 'gateway event leaked to the wire');
    assert.equal(wire.includes(psk), false, 'PSK leaked to the wire');
    // Relay itself is blind: it only counted opaque bytes and never parsed them.
    assert.ok(relay.getStats().forwardedMessages >= 6);

    // --- Wrong PSK is rejected; host audits the failure and reconnects ---
    session1.close();
    await waitFor(() => relay.getStats().activeConnections === 0, { label: 'room freed after client close' });
    await waitFor(() => relay.getStats().activeConnections === 1 && relay.getStats().rooms === 1 && host.state === 'handshaking', { timeoutMs: 5000, label: 'host waiting again after client close' });

    const wsBadPsk = await connectWebSocket(roomUrl(proxy.port, 'client'), { timeoutMs: 2000 });
    trackWs(wsBadPsk);
    const badPskErr = await rejection(attachClientSession(wsBadPsk, {
      invite: { ...invite, psk: generatePsk() },
      clientKey: generateIdentity(),
      timeoutMs: 2500,
    }));
    assert.ok(badPskErr instanceof Error);
    await waitFor(() => auditEvents.some((e) => e.type === 'remote_auth_failure' && e.data.transport === 'relay' && typeof e.data.reason === 'string' && e.data.reason.length > 0), { label: 'auth failure audit over relay' });
    await waitFor(() => relay.getStats().activeConnections === 1 && relay.getStats().rooms === 1 && host.state === 'handshaking', { timeoutMs: 6000, label: 'host reconnected after bad PSK' });

    // --- Wrong hostPub (substituted host / stale invite) is rejected client-side ---
    const wsMitm = await connectWebSocket(roomUrl(proxy.port, 'client'), { timeoutMs: 2000 });
    trackWs(wsMitm);
    const mitmErr = await rejection(attachClientSession(wsMitm, {
      invite: { ...invite, hostPub: generateIdentity().publicKeyB64 },
      clientKey: generateIdentity(),
      timeoutMs: 2500,
    }));
    assert.equal(mitmErr.code, 'BAD_HOST_PUB');
    await waitFor(() => relay.getStats().activeConnections === 1 && relay.getStats().rooms === 1 && host.state === 'handshaking', { timeoutMs: 6000, label: 'host reconnected after wrong hostPub' });

    // --- Correct client works again with the same invite ---
    const ws2 = await connectWebSocket(roomUrl(proxy.port, 'client'), { timeoutMs: 2000 });
    trackWs(ws2);
    const session2 = await attachClientSession(ws2, { invite, clientKey, timeoutMs: 3000 });
    await waitFor(() => host.connected === true, { label: 'host connected again' });
    const replies2 = [];
    session2.onMessage((m) => replies2.push(m));
    session2.send({ id: 'again', method: 'state.get' });
    await waitFor(() => replies2.some((r) => r.id === 'again'), { label: 'reply after reconnect' });
    assert.equal(replies2.find((r) => r.id === 'again').result.path, '/api/state');

    // --- Relay restart: host reconnects (backoff + jitter) and serves a fresh client session ---
    const reconnectsBefore = host.stats.reconnects;
    await relay.close();
    relay = null;
    relay2 = await startRelayOnPort(relayPort);
    await waitFor(() => relay2.getStats().activeConnections === 1 && relay2.getStats().rooms === 1 && host.state === 'handshaking', { timeoutMs: 8000, label: 'host reconnected to restarted relay' });
    assert.ok(host.stats.reconnects > reconnectsBefore, 'host should have reconnected after the relay restarted');
    const ws3 = await connectWebSocket(roomUrl(proxy.port, 'client'), { timeoutMs: 2000 });
    trackWs(ws3);
    const session3 = await attachClientSession(ws3, { invite, clientKey, timeoutMs: 3000 });
    await waitFor(() => host.connected === true, { label: 'host connected after relay restart' });
    const replies3 = [];
    session3.onMessage((m) => replies3.push(m));
    session3.send({ id: 'after-restart', method: 'state.get' });
    await waitFor(() => replies3.some((r) => r.id === 'after-restart'), { label: 'reply after relay restart' });
    assert.equal(replies3.find((r) => r.id === 'after-restart').result.path, '/api/state');

    // --- Disconnect audit ---
    session3.close();
    await host.close();
    host = null;
    await waitFor(() => auditEvents.some((e) => e.type === 'remote_disconnect' && e.data.transport === 'relay'), { label: 'disconnect audit' });
  } finally {
    if (host) { try { await host.close(); } catch { /* ignore */ } }
    if (relay) { try { await relay.close(); } catch { /* ignore */ } }
    if (relay2) { try { await relay2.close(); } catch { /* ignore */ } }
    if (proxy) { try { await proxy.close(); } catch { /* ignore */ } }
    try { await api.close(); } catch { /* ignore */ }
    await rmWithRetry(dir);
  }
});
