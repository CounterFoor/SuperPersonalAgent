/*
 * Tests for the mobile PWA (workflow F): src/mobile/* and tests/p1_mobile.test.js.
 * Offline only: static checks, JS syntax parsing, and real WebCrypto protocol
 * interop against an independent Node crypto host reference implementation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as P from '../src/mobile/protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MOBILE = path.join(ROOT, 'src', 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/* ------------------------------------------------ independent host reference */

function createHostReference(room, psk) {
  const hostSign = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const hostPub = b64u(hostSign.publicKey.export({ type: 'spki', format: 'der' }));
  const hostEph = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const hostEphPub = b64u(hostEph.publicKey.export({ type: 'spki', format: 'der' }));
  const hostNonce = b64u(crypto.randomBytes(32));
  let session = null;

  function handleHello(hello) {
    assert.equal(hello.t, 'hello');
    assert.equal(hello.v, 1);
    assert.equal(hello.room, room);
    const transcript = ['spa-auth-v1', room, hello.clientPub, hello.clientEph, hostPub, hostEphPub, hello.clientNonce, hostNonce].join('|');
    const transcriptHash = crypto.createHash('sha256').update(transcript).digest();
    const sig = crypto.sign('sha256', transcriptHash, { key: hostSign.privateKey, dsaEncoding: 'ieee-p1363' });
    session = { hello, transcriptHash };
    return {
      t: 'challenge', v: 1, hostPub, hostEph: hostEphPub,
      clientNonce: hello.clientNonce, hostNonce, sig: b64u(sig),
    };
  }

  function handleAuth(auth, { requireProof = true } = {}) {
    assert.equal(auth.t, 'auth');
    assert.equal(auth.v, 1);
    assert.equal(auth.clientPub, session.hello.clientPub);
    const clientPub = crypto.createPublicKey({ key: Buffer.from(auth.clientPub, 'base64url'), format: 'der', type: 'spki' });
    const sigOk = crypto.verify('sha256', session.transcriptHash, { key: clientPub, dsaEncoding: 'ieee-p1363' }, Buffer.from(auth.sig, 'base64url'));
    assert.equal(sigOk, true, 'client signature must verify');
    if (requireProof) {
      assert.equal(typeof auth.proof, 'string', 'proof required for first pairing');
      const expected = crypto.createHmac('sha256', Buffer.from(psk, 'base64url'))
        .update('spa-pair-v1|' + b64u(session.transcriptHash)).digest();
      assert.equal(crypto.timingSafeEqual(expected, Buffer.from(auth.proof, 'base64url')), true, 'proof must match');
    } else {
      assert.equal(auth.proof, undefined, 'authorized reconnect omits proof');
    }
    const clientEph = crypto.createPublicKey({ key: Buffer.from(session.hello.clientEph, 'base64url'), format: 'der', type: 'spki' });
    const shared = crypto.diffieHellman({ privateKey: hostEph.privateKey, publicKey: clientEph });
    const salt = crypto.createHash('sha256').update(room + session.hello.clientNonce + hostNonce).digest();
    const secret = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from('spa-e2ee-v1'), 64));
    const keys = { k_c2h: secret.subarray(0, 32), k_h2c: secret.subarray(32, 64) };
    session = { ...session, keys };
    return { sessionId: 'sess-' + crypto.randomBytes(4).toString('hex') };
  }

  function decryptClientFrame(frame, expectedSeq, key = session.keys.k_c2h) {
    assert.equal(frame.t, 'enc');
    assert.equal(frame.d, 'c2h');
    assert.equal(frame.seq, expectedSeq);
    const raw = Buffer.from(frame.ct, 'base64url');
    const iv = raw.subarray(0, 12);
    const body = raw.subarray(12);
    const ct = body.subarray(0, body.length - 16);
    const tag = body.subarray(body.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`spa-frame-v1|c2h|${expectedSeq}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  }

  function encryptHostFrame(seq, payload, key = session.keys.k_h2c) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`spa-frame-v1|h2c|${seq}`));
    const enc = Buffer.concat([cipher.update(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8'), cipher.final()]);
    return { t: 'enc', d: 'h2c', seq, ct: b64u(Buffer.concat([iv, enc, cipher.getAuthTag()])) };
  }

  return {
    hostPub, hostEphPub, hostNonce, handleHello, handleAuth, decryptClientFrame, encryptHostFrame,
    keys: () => session && session.keys,
  };
}

function makeInvite(host, overrides = {}) {
  return {
    v: 1,
    room: b64u(crypto.randomBytes(16)),
    psk: b64u(crypto.randomBytes(32)),
    relayUrl: 'wss://relay.example/ws',
    hostPub: host.hostPub,
    directUrl: 'wss://192.168.1.20:8443/ws',
    ...overrides,
  };
}

/* ----------------------------------------------------- static file checks */

test('mobile PWA files exist and are non-empty', () => {
  for (const f of ['index.html', 'app.js', 'message-queue.js', 'styles.css', 'manifest.webmanifest', 'sw.js', 'icon.svg', 'protocol.js']) {
    const full = path.join(MOBILE, f);
    assert.equal(fs.existsSync(full), true, `${f} must exist`);
    assert.ok(fs.statSync(full).size > 0, `${f} must not be empty`);
  }
});

test('index.html enforces strict CSP with no inline script/style and no external resources', () => {
  const html = read('index.html');
  const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, 'CSP meta tag must exist');
  const csp = cspMatch[1];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /style-src 'self'(;|$)/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /connect-src [^;]*wss:/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|unsafe-hashes/i);
  assert.doesNotMatch(csp, /script-src[^;]*\*/);
  assert.doesNotMatch(csp, /style-src[^;]*\*/);
  assert.doesNotMatch(csp, /http:/i);

  // No inline <script> (every script tag has src) and no <style> blocks.
  assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc=)[^>]*>/i, 'no inline script allowed');
  assert.doesNotMatch(html, /<style\b/i, 'no inline style block allowed');
  // No inline event handlers and no style="..." attributes.
  const tags = html.replace(/<!--[\s\S]*?-->/g, '');
  assert.doesNotMatch(tags, /\sstyle\s*=\s*["']/i, 'no inline style attributes');
  assert.doesNotMatch(tags, /\son[a-z]+\s*=\s*["']/i, 'no inline event handlers');
  // Only external-looking URL allowed in HTML is the SVG namespace declaration.
  const stripped = html.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
  assert.doesNotMatch(stripped, /https?:\/\//i, 'no external URLs in HTML');
  assert.doesNotMatch(stripped, /(?:src|href|action)\s*=\s*["']\/\//i, 'no protocol-relative resource URLs');
  // All local resources are relative and same-origin.
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = m[1];
    if (ref.startsWith('#')) continue;
    assert.match(ref, /^\.\//, `resource must be relative: ${ref}`);
  }
  assert.match(html, /<link rel="manifest" href="\.\/manifest\.webmanifest">/);
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css">/);
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /<link rel="icon"[^>]*href="\.\/icon\.svg"/);
});

test('index.html contains required views, controls and bottom navigation', () => {
  const html = read('index.html');
  const ids = [
    'app', 'connection-label', 'connection-status', 'btn-theme', 'security-banner', 'offline-banner', 'main',
    'view-pair', 'view-home', 'view-chat', 'view-tasks', 'view-memory', 'view-more',
    'invite-input', 'btn-pair', 'btn-pair-forget', 'pair-message', 'device-fingerprint', 'btn-regen-device',
    'home-content', 'btn-home-refresh',
    'run-tabs', 'btn-new-tab', 'sessions-panel', 'sessions-list', 'btn-new-session', 'btn-toggle-sessions',
    'composer-status', 'chat-messages', 'composer-queue', 'composer', 'composer-input', 'btn-send', 'btn-stop',
    'task-form', 'task-input', 'btn-task-create', 'tasks-list', 'task-detail', 'btn-tasks-refresh',
    'memory-search-form', 'memory-search', 'btn-memory-search', 'memory-kind-filter', 'memory-status-filter',
    'memory-add-form', 'memory-content', 'memory-kind', 'memory-importance', 'memory-importance-value',
    'memories-list', 'btn-memory-more',
    'more-tabs', 'more-profile', 'more-audit', 'more-stats', 'more-tools', 'more-skills', 'more-jobs', 'more-connection',
    'profile-form', 'profile-key', 'profile-block', 'profile-value', 'profile-importance', 'btn-profile-save', 'profile-list',
    'audit-filter-form', 'audit-type', 'audit-since', 'audit-list', 'btn-audit-filter',
    'stats-cards', 'tools-list', 'skills-list', 'jobs-list', 'job-output', 'job-output-wrap',
    'bottom-nav', 'toast',
  ];
  for (const id of ids) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  for (const view of ['home', 'chat', 'tasks', 'memory', 'more']) {
    assert.match(html, new RegExp(`data-view="${view}"`), `missing bottom-nav button for ${view}`);
  }
  for (const more of ['profile', 'audit', 'stats', 'tools', 'skills', 'jobs', 'connection']) {
    assert.match(html, new RegExp(`data-more="${more}"`), `missing more tab ${more}`);
  }
});

test('styles.css is self-contained, responsive, light/dark aware and CSP-safe', () => {
  const css = read('styles.css');
  assert.doesNotMatch(css, /@import/i);
  assert.doesNotMatch(css, /url\(\s*['"]?https?:/i);
  assert.doesNotMatch(css, /https?:\/\//i);
  assert.match(css, /:root\s*\{[^}]*--bg:/s);
  assert.match(css, /:root\[data-theme="dark"\]/);
  assert.match(css, /prefers-color-scheme:\s*dark/);
  assert.match(css, /@media\s*\(min-width:\s*720px\)/);
  assert.match(css, /\.bottom-nav\s*\{/);
  assert.match(css, /env\(safe-area-inset-bottom/);
  assert.match(css, /\.status-badge\[data-state="ready"\]/);
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
});

test('manifest.webmanifest is a valid installable standalone manifest', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(typeof manifest.name, 'string');
  assert.ok(manifest.name.length > 0);
  assert.ok(manifest.short_name);
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.background_color);
  assert.ok(manifest.theme_color);
  assert.ok(Array.isArray(manifest.icons));
  assert.ok(manifest.icons.length >= 1);
  for (const icon of manifest.icons) {
    assert.ok(!/^https?:/i.test(icon.src), 'icons must be local');
    assert.ok(fs.existsSync(path.join(MOBILE, icon.src.replace(/^\.\//, ''))), `manifest icon must exist: ${icon.src}`);
  }
  const types = manifest.icons.map((i) => i.type);
  assert.ok(types.includes('image/svg+xml'));
  for (const field of ['start_url', 'scope']) {
    assert.ok(!/^https?:/i.test(manifest[field]), `${field} must be relative`);
  }
});

test('service worker precaches the app shell and never touches cross-origin or non-GET traffic', () => {
  const sw = read('sw.js');
  assert.match(sw, /addEventListener\('install'/);
  assert.match(sw, /addEventListener\('activate'/);
  assert.match(sw, /addEventListener\('fetch'/);
  assert.match(sw, /caches\.open\(CACHE_NAME\)/);
  assert.match(sw, /cache\.addAll\(SHELL\)/);
  assert.match(sw, /req\.method !== 'GET'/);
  assert.match(sw, /url\.origin !== self\.location\.origin/);
  assert.match(sw, /self\.skipWaiting\(\)/);
  assert.match(sw, /self\.clients\.claim\(\)/);
  assert.doesNotMatch(sw, /https?:\/\//i);
  for (const asset of ['./index.html', './styles.css', './app.js', './message-queue.js', './protocol.js', './manifest.webmanifest', './icon.svg']) {
    assert.ok(sw.includes(`'${asset}'`), `sw shell must include ${asset}`);
  }
});

test('app.js exposes window.SpaMobile and wires the required RPC/event surface', () => {
  const app = read('app.js');
  assert.match(app, /import\s*\{[\s\S]*\}\s*from\s*'\.\/protocol\.js'/);
  assert.match(app, /window\.SpaMobile\s*=\s*SpaMobile/);
  assert.match(app, /parseInvite:\s*\(?input\)?\s*=>\s*parseInvite\(input\)|parseInvite:\s*api\.parseInvite/);
  assert.match(app, /connect:\s*\(input,\s*opts\)\s*=>\s*connect\(input,\s*opts\)|connect:\s*api\.connect/);
  assert.match(app, /rpc:\s*\(method,\s*params,\s*opts\)\s*=>\s*rpc\(method,\s*params,\s*opts\)|rpc:\s*api\.rpc/);
  // Protocol primitives used
  for (const token of ['ClientHandshake', 'SeqGuard', 'encryptFrame', 'decryptFrame', 'importAesGcmKey', 'resolveWsUrl']) {
    assert.ok(app.includes(token), `app.js should use ${token}`);
  }
  // Event and RPC method names
  for (const token of [
    'chat.event', 'run.finished', 'run.error',
    'text_delta', 'reasoning_delta', 'tool_call', 'tool_result', 'approval_request', 'usage', 'done', 'error',
    'state.get', 'sessions.list', 'sessions.get', 'sessions.create', 'sessions.delete', 'chat.send', 'runs.cancel',
    'approvals.respond', 'memories.list', 'memories.add', 'memories.delete', 'memories.approve', 'memories.reject',
    'profile.get', 'profile.set', 'profile.delete', 'tasks.list', 'tasks.get', 'tasks.create', 'tasks.resume',
    'tools.list', 'skills.list', 'audit.list', 'stats.get', 'jobs.list', 'jobs.output', 'jobs.kill',
  ]) {
    assert.ok(app.includes(`'${token}'`), `app.js should reference '${token}'`);
  }
  // No unsafe DOM sinks with untrusted content.
  assert.doesNotMatch(app, /\.innerHTML\s*=/, 'must not assign innerHTML');
  assert.doesNotMatch(app, /\.outerHTML\s*=/);
  assert.doesNotMatch(app, /document\.write\(/);
  assert.doesNotMatch(app, /\beval\s*\(/);
  assert.doesNotMatch(app, /new Function\s*\(/);
  assert.doesNotMatch(app, /insertAdjacentHTML\s*\(/);
  // No hard-coded external resource loads.
  assert.doesNotMatch(app, /<script[^>]+src=["']https?:/i);
  assert.doesNotMatch(app, /@import\s+url\(\s*['"]?https?:/i);
});

test('app.js / protocol.js / sw.js parse as valid JavaScript', () => {
  for (const file of ['app.js', 'protocol.js', 'sw.js']) {
    const res = spawnSync(process.execPath, ['--check', path.join(MOBILE, file)], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${file} syntax error: ${res.stderr}`);
  }
});

test('protocol.js declares the agreed crypto parameters and transcripts', () => {
  const src = read('protocol.js');
  for (const marker of [
    "'P-256'", "'ECDSA'", "'ECDH'", "'AES-GCM'", "'HKDF'", "'SHA-256'",
    'spa-auth-v1|', 'spa-pair-v1|', 'spa-e2ee-v1', 'spa-frame-v1|',
    'export class ClientHandshake', 'export class SeqGuard', 'export async function encryptFrame',
    'export async function decryptFrame', 'export function parseInvite', 'export function resolveWsUrl',
  ]) {
    assert.ok(src.includes(marker), `protocol.js missing ${marker}`);
  }
  assert.doesNotMatch(src, /Math\.random/);
  assert.doesNotMatch(src, /unsafe-inline/);
});

/* ------------------------------------------------------------ invite parsing */

const TEST_HOST_PUB = (() => {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return b64u(pair.publicKey.export({ type: 'spki', format: 'der' }));
})();

function validInvite(overrides = {}) {
  return {
    v: 1,
    room: b64u(crypto.randomBytes(16)),
    psk: b64u(crypto.randomBytes(32)),
    relayUrl: 'wss://relay.example/ws',
    hostPub: TEST_HOST_PUB,
    ...overrides,
  };
}

test('parseInvite accepts spa://, hash, query, raw JSON, bare base64url payload and objects', () => {
  const invite = validInvite();
  const payload = b64u(Buffer.from(JSON.stringify(invite), 'utf8'));

  const fromSpa = P.parseInvite(`spa://pair?d=${payload}`);
  assert.deepEqual(fromSpa, { v: 1, room: invite.room, psk: invite.psk, hostPub: invite.hostPub, relayUrl: invite.relayUrl, directUrl: null });

  const fromHash = P.parseInvite(`https://relay.example/m/#pair=${payload}`);
  assert.equal(fromHash.room, invite.room);
  assert.equal(fromHash.hostPub, invite.hostPub);

  const fromQuery = P.parseInvite(`https://relay.example/m/?d=${payload}`);
  assert.equal(fromQuery.room, invite.room);

  const fromJson = P.parseInvite(JSON.stringify(invite));
  assert.equal(fromJson.psk, invite.psk);

  const fromBare = P.parseInvite(payload);
  assert.equal(fromBare.room, invite.room);

  const fromObject = P.parseInvite({ ...invite, directUrl: 'wss://host.local:8443/ws' });
  assert.equal(fromObject.directUrl, 'wss://host.local:8443/ws');

  const noPsk = P.parseInvite({ ...invite, psk: undefined });
  assert.equal(noPsk.psk, null);
});

test('parseInvite rejects malformed or unsafe invites', () => {
  const invite = validInvite();
  assert.throws(() => P.parseInvite(''), /邀请内容为空/);
  assert.throws(() => P.parseInvite('not-base64-json'), /邀请|JSON|负载/);
  assert.throws(() => P.parseInvite({ ...invite, v: 2 }), /版本/);
  assert.throws(() => P.parseInvite({ ...invite, room: 'short' }), /room/);
  assert.throws(() => P.parseInvite({ ...invite, room: '../etc/passwd123456' }), /room/);
  assert.throws(() => P.parseInvite({ ...invite, psk: 'AAAA' }), /psk/);
  assert.throws(() => P.parseInvite({ ...invite, psk: 'not base64!' }), /psk/);
  assert.throws(() => P.parseInvite({ ...invite, hostPub: '' }), /hostPub/);
  assert.throws(() => P.parseInvite({ ...invite, relayUrl: 'https://relay.example/ws' }), /relayUrl/);
  assert.throws(() => P.parseInvite({ ...invite, relayUrl: 'javascript:alert(1)' }), /relayUrl/);
  assert.throws(() => P.parseInvite({ v: 1, room: invite.room, hostPub: invite.hostPub }), /缺少连接地址/);
  assert.throws(() => P.parseInvite('spa://pair?x=1'), /未找到配对参数/);
  assert.throws(() => P.parseInvite(42), /邀请内容为空/);
});

test('resolveWsUrl chooses direct vs relay and appends client role/room for relays', () => {
  const invite = validInvite({ directUrl: 'wss://host.local:8443/ws' });
  // directUrl present -> direct by default
  assert.equal(P.resolveWsUrl(invite), invite.directUrl);
  // explicit relay override -> role=client&room=<room>
  const relayUrl = P.resolveWsUrl(invite, invite.relayUrl);
  const parsed = new URL(relayUrl);
  assert.equal(parsed.origin + parsed.pathname, 'wss://relay.example/ws');
  assert.equal(parsed.searchParams.get('role'), 'client');
  assert.equal(parsed.searchParams.get('room'), invite.room);

  // relay-only invite -> always relay
  const relayOnly = validInvite({ directUrl: undefined });
  const r2 = new URL(P.resolveWsUrl(relayOnly));
  assert.equal(r2.searchParams.get('role'), 'client');
  assert.equal(r2.searchParams.get('room'), relayOnly.room);

  // explicit URL already naming a role is used verbatim
  const roleUrl = 'wss://relay.example/ws?role=client&room=' + relayOnly.room + '&x=1';
  assert.equal(P.resolveWsUrl(invite, roleUrl), roleUrl);

  // non-ws override rejected
  assert.throws(() => P.resolveWsUrl(invite, 'http://relay.example/ws'), /ws:\/\/|wss:\/\//);
});

test('base64url helpers round-trip and reject non-canonical input', () => {
  const raw = crypto.randomBytes(91);
  const enc = P.bytesToBase64Url(raw);
  assert.match(enc, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.compare(Buffer.from(P.base64UrlToBytes(enc)), raw), 0);
  assert.equal(P.bytesToBase64Url(new Uint8Array()), '');
  assert.equal(P.isCanonicalBase64Url(enc), true);
  assert.equal(P.isCanonicalBase64Url(enc + '='), false);
  assert.equal(P.isCanonicalBase64Url('a+b/'), false);
  assert.throws(() => P.base64UrlToBytes('***'), /base64url/);
  assert.throws(() => P.base64UrlToBytes('a'), /base64url/);
});

/* --------------------------------------------- WebCrypto <-> Node handshake */

test('full handshake with PSK matches Node crypto reference byte-for-byte, both frame directions', async () => {
  const room = b64u(crypto.randomBytes(16));
  const psk = b64u(crypto.randomBytes(32));
  const host = createHostReference(room, psk);
  const invite = { v: 1, room, psk, hostPub: host.hostPub, relayUrl: 'wss://relay.example/ws', directUrl: 'wss://host.local:8443/ws' };
  const device = await P.generateSigningKeyPair();
  const pinnedPub = await P.exportSpkiB64(device.publicKey);
  assert.ok(pinnedPub.length > 60);

  const client = new P.ClientHandshake({ invite, deviceKeyPair: device });
  const hello = await client.createHello();
  assert.equal(hello.t, 'hello');
  assert.equal(hello.v, 1);
  assert.equal(hello.room, room);
  assert.equal(hello.clientPub, pinnedPub);
  assert.equal(hello.clientEph.length > 40, true);
  assert.equal(hello.clientNonce.length >= 40, true);

  const challenge = host.handleHello(hello);
  const auth = await client.acceptChallenge(challenge);
  assert.equal(auth.t, 'auth');
  assert.equal(auth.v, 1);
  assert.equal(auth.clientPub, hello.clientPub);
  assert.equal(typeof auth.sig, 'string');
  assert.equal(Buffer.from(auth.sig, 'base64url').length, 64, 'ECDSA P-256 signature is raw r||s (64 bytes)');
  assert.equal(typeof auth.proof, 'string');
  const { sessionId } = host.handleAuth(auth, { requireProof: true });
  assert.ok(sessionId.startsWith('sess-'));

  // Keys derived independently by WebCrypto and Node crypto must be identical.
  assert.equal(Buffer.compare(Buffer.from(client.keys.k_c2h), host.keys().k_c2h), 0, 'k_c2h must match');
  assert.equal(Buffer.compare(Buffer.from(client.keys.k_h2c), host.keys().k_h2c), 0, 'k_h2c must match');
  assert.equal(client.keys.k_c2h.length, 32);
  assert.equal(client.keys.k_h2c.length, 32);

  const sid = await client.acceptReady({ t: 'ready', v: 1, hostPub: host.hostPub, clientPub: hello.clientPub, sessionId });
  assert.equal(sid, sessionId);
  assert.equal(client.state, 'ready');

  // c2h RPC frame: WebCrypto encrypt -> Node crypto decrypt
  const rpcPayload = { id: 1, method: 'chat.send', params: { message: '你好，SPA 🚀' } };
  const frame = await P.encryptFrame(client.keys.k_c2h, 'c2h', 1, JSON.stringify(rpcPayload));
  assert.equal(frame.t, 'enc');
  assert.equal(frame.d, 'c2h');
  assert.equal(frame.seq, 1);
  const rawCt = Buffer.from(frame.ct, 'base64url');
  assert.ok(rawCt.length >= 12 + 16);
  const decrypted = host.decryptClientFrame(frame, 1);
  assert.deepEqual(JSON.parse(decrypted), rpcPayload);

  // h2c event frame: Node crypto encrypt -> WebCrypto decrypt
  const eventPayload = { event: 'chat.event', data: { runId: 'run-1', type: 'text_delta', delta: '流式输出 ✓' } };
  const hostFrame = host.encryptHostFrame(1, eventPayload);
  const plain = await P.decryptFrame(client.keys.k_h2c, hostFrame, 'h2c');
  assert.deepEqual(JSON.parse(plain), eventPayload);

  // Multiple sequential frames with increasing seq
  for (let seq = 2; seq <= 4; seq++) {
    const f = await P.encryptFrame(client.keys.k_c2h, 'c2h', seq, `frame-${seq}`);
    assert.equal(host.decryptClientFrame(f, seq), `frame-${seq}`);
  }
  const guard = new P.SeqGuard(-1);
  for (const seq of [1, 2, 3]) {
    const hf = host.encryptHostFrame(seq, { event: 'ping', data: { seq } });
    guard.check(hf.seq);
    const text = await P.decryptFrame(client.keys.k_h2c, hf, 'h2c');
    assert.equal(JSON.parse(text).data.seq, seq);
  }
});

test('reconnect is a fresh handshake: authorized device sends no proof and gets new ephemeral keys', async () => {
  const room = b64u(crypto.randomBytes(16));
  const psk = b64u(crypto.randomBytes(32));
  const host = createHostReference(room, psk);
  const invite = { v: 1, room, psk, hostPub: host.hostPub, relayUrl: 'wss://relay.example/ws' };
  const device = await P.generateSigningKeyPair();

  // Session 1 (first pairing with psk)
  const c1 = new P.ClientHandshake({ invite, deviceKeyPair: device });
  const h1 = await c1.createHello();
  const a1 = await c1.acceptChallenge(host.handleHello(h1));
  assert.equal(typeof a1.proof, 'string');
  const r1 = host.handleAuth(a1, { requireProof: true });
  await c1.acceptReady({ t: 'ready', v: 1, hostPub: host.hostPub, clientPub: h1.clientPub, sessionId: r1.sessionId });

  // Session 2: invite without psk, pinned host key, same device key
  const invite2 = { v: 1, room, hostPub: host.hostPub, relayUrl: 'wss://relay.example/ws' };
  const c2 = new P.ClientHandshake({ invite: invite2, deviceKeyPair: device, pinnedHostPub: host.hostPub });
  const h2 = await c2.createHello();
  assert.equal(h2.clientPub, h1.clientPub, 'device public key is persistent');
  assert.notEqual(h2.clientEph, h1.clientEph, 'ephemeral ECDH key must be fresh per connection');
  assert.notEqual(h2.clientNonce, h1.clientNonce, 'client nonce must be fresh per connection');
  const ch2 = host.handleHello(h2);
  const a2 = await c2.acceptChallenge(ch2);
  assert.equal(a2.proof, undefined, 'authorized reconnect without psk sends no proof');
  const r2 = host.handleAuth(a2, { requireProof: false });
  await c2.acceptReady({ t: 'ready', v: 1, hostPub: host.hostPub, clientPub: h2.clientPub, sessionId: r2.sessionId });
  assert.equal(Buffer.compare(Buffer.from(c2.keys.k_c2h), host.keys().k_c2h), 0);
  assert.notEqual(Buffer.compare(Buffer.from(c1.keys.k_c2h), Buffer.from(c2.keys.k_c2h)), 0, 'session keys must differ between connections');

  // Old session key cannot decrypt the new session frame.
  const newFrame = host.encryptHostFrame(1, { event: 'ping' });
  await assert.rejects(() => P.decryptFrame(c1.keys.k_h2c, newFrame, 'h2c'), (err) => err.code === 'DECRYPT_FAILED');
});

test('client rejects a host whose public key differs from the pinned/invite value', async () => {
  const room = b64u(crypto.randomBytes(16));
  const psk = b64u(crypto.randomBytes(32));
  const host = createHostReference(room, psk);
  const rogue = createHostReference(room, psk);
  const invite = { v: 1, room, psk, hostPub: host.hostPub, relayUrl: 'wss://relay.example/ws' };
  const device = await P.generateSigningKeyPair();

  // Constructor refuses a pinned key that differs.
  assert.throws(
    () => new P.ClientHandshake({ invite, deviceKeyPair: device, pinnedHostPub: rogue.hostPub }),
    (err) => err.code === 'HOST_KEY_MISMATCH',
  );

  // Challenge carrying a different hostPub is refused before any key derivation.
  const client = new P.ClientHandshake({ invite, deviceKeyPair: device });
  const hello = await client.createHello();
  const rogueChallenge = rogue.handleHello(hello);
  assert.notEqual(rogueChallenge.hostPub, host.hostPub);
  await assert.rejects(() => client.acceptChallenge(rogueChallenge), (err) => err.code === 'HOST_KEY_MISMATCH');
  assert.equal(client.keys, null);

  // A challenge with wrong clientNonce is also refused.
  const client2 = new P.ClientHandshake({ invite, deviceKeyPair: device });
  const hello2 = await client2.createHello();
  const goodChallenge = host.handleHello(hello2);
  await assert.rejects(
    () => client2.acceptChallenge({ ...goodChallenge, clientNonce: b64u(crypto.randomBytes(32)) }),
    (err) => err.code === 'BAD_CHALLENGE',
  );
});

test('client rejects a challenge with a forged host signature', async () => {
  const room = b64u(crypto.randomBytes(16));
  const psk = b64u(crypto.randomBytes(32));
  const host = createHostReference(room, psk);
  const invite = { v: 1, room, psk, hostPub: host.hostPub, relayUrl: 'wss://relay.example/ws' };
  const device = await P.generateSigningKeyPair();
  const client = new P.ClientHandshake({ invite, deviceKeyPair: device });
  const hello = await client.createHello();
  const challenge = host.handleHello(hello);
  const sig = Buffer.from(challenge.sig, 'base64url');
  sig[10] ^= 0xff;
  await assert.rejects(
    () => client.acceptChallenge({ ...challenge, sig: b64u(sig) }),
    (err) => err.code === 'BAD_HOST_SIGNATURE',
  );
  // Wrong signature length is rejected too.
  const client2 = new P.ClientHandshake({ invite, deviceKeyPair: device });
  const hello2 = await client2.createHello();
  const ch2 = host.handleHello(hello2);
  await assert.rejects(
    () => client2.acceptChallenge({ ...ch2, sig: b64u(Buffer.alloc(63)) }),
    (err) => err.code === 'BAD_CHALLENGE',
  );
});

test('proof HMAC binds psk, transcript and transcriptHash encoding', async () => {
  const psk = b64u(crypto.randomBytes(32));
  const hash = new Uint8Array(crypto.randomBytes(32));
  const proof = await P.computeProof(psk, hash);
  const expected = crypto.createHmac('sha256', Buffer.from(psk, 'base64url'))
    .update('spa-pair-v1|' + b64u(hash)).digest();
  assert.equal(Buffer.compare(Buffer.from(proof), expected), 0);
  assert.equal(await P.verifyProof(psk, hash, b64u(expected)), true);
  const wrongPsk = b64u(crypto.randomBytes(32));
  assert.equal(await P.verifyProof(wrongPsk, hash, b64u(expected)), false);
  const otherHash = new Uint8Array(crypto.randomBytes(32));
  assert.equal(await P.verifyProof(psk, otherHash, b64u(expected)), false);
  assert.equal(await P.verifyProof('not-a-psk', hash, b64u(expected)), false);
});

/* --------------------------------------------------- frame security guards */

async function makeReadyPair() {
  const room = b64u(crypto.randomBytes(16));
  const psk = b64u(crypto.randomBytes(32));
  const host = createHostReference(room, psk);
  const invite = { v: 1, room, psk, hostPub: host.hostPub, relayUrl: 'wss://relay.example/ws' };
  const device = await P.generateSigningKeyPair();
  const client = new P.ClientHandshake({ invite, deviceKeyPair: device });
  const hello = await client.createHello();
  const auth = await client.acceptChallenge(host.handleHello(hello));
  const { sessionId } = host.handleAuth(auth, { requireProof: true });
  await client.acceptReady({ t: 'ready', v: 1, hostPub: host.hostPub, clientPub: hello.clientPub, sessionId });
  return { host, client };
}

test('SeqGuard rejects replays, duplicate and backward sequence numbers', () => {
  const guard = new P.SeqGuard(-1);
  assert.equal(guard.check(0), 0);
  assert.equal(guard.check(1), 1);
  assert.equal(guard.check(5), 5);
  for (const seq of [5, 4, 0, 1]) {
    assert.throws(() => guard.check(seq), (err) => err.code === 'REPLAY');
  }
  assert.throws(() => guard.check(-1), (err) => err.code === 'BAD_SEQ');
  assert.throws(() => guard.check(1.5), (err) => err.code === 'BAD_SEQ');
  assert.throws(() => guard.check('2'), (err) => err.code === 'BAD_SEQ');
  assert.equal(guard.lastSeen, 5, 'rejected frames must not advance lastSeen');
  assert.equal(guard.check(6), 6);
  guard.reset(-1);
  assert.equal(guard.check(0), 0);
});

test('decryptFrame rejects tampering, wrong direction, wrong AAD/seq and wrong key', async () => {
  const { host, client } = await makeReadyPair();
  const frame = host.encryptHostFrame(7, { event: 'chat.event', data: { delta: 'x' } });
  assert.deepEqual(JSON.parse(await P.decryptFrame(client.keys.k_h2c, frame, 'h2c')), { event: 'chat.event', data: { delta: 'x' } });

  // tampered ciphertext
  const raw = Buffer.from(frame.ct, 'base64url');
  raw[raw.length - 1] ^= 0x01;
  await assert.rejects(() => P.decryptFrame(client.keys.k_h2c, { ...frame, ct: b64u(raw) }, 'h2c'), (err) => err.code === 'DECRYPT_FAILED');

  // wrong direction declared by caller
  await assert.rejects(() => P.decryptFrame(client.keys.k_h2c, frame, 'c2h'), (err) => err.code === 'BAD_DIRECTION');

  // wrong direction inside the frame
  await assert.rejects(() => P.decryptFrame(client.keys.k_h2c, { ...frame, d: 'c2h' }, 'h2c'), (err) => err.code === 'BAD_DIRECTION');

  // seq changed after encryption changes AAD -> auth failure
  await assert.rejects(() => P.decryptFrame(client.keys.k_h2c, { ...frame, seq: 8 }, 'h2c'), (err) => err.code === 'DECRYPT_FAILED');

  // wrong key (c2h key instead of h2c)
  await assert.rejects(() => P.decryptFrame(client.keys.k_c2h, frame, 'h2c'), (err) => err.code === 'DECRYPT_FAILED');

  // malformed frames
  await assert.rejects(() => P.decryptFrame(client.keys.k_h2c, { t: 'enc', d: 'h2c', seq: 1, ct: 'AAAA' }, 'h2c'), (err) => err.code === 'BAD_FRAME');
  await assert.rejects(() => P.decryptFrame(client.keys.k_h2c, { t: 'enc', d: 'h2c', seq: -3, ct: frame.ct }, 'h2c'), (err) => err.code === 'BAD_SEQ');
  await assert.rejects(() => P.decryptFrame(client.keys.k_h2c, { t: 'hello' }, 'h2c'), (err) => err.code === 'BAD_FRAME');
});

test('encryptFrame enforces plaintext size limit and per-frame random IV', async () => {
  const { client } = await makeReadyPair();
  const a = await P.encryptFrame(client.keys.k_c2h, 'c2h', 1, 'same');
  const b = await P.encryptFrame(client.keys.k_c2h, 'c2h', 1, 'same');
  assert.notEqual(a.ct, b.ct, 'IV must be random per frame');
  assert.equal(Buffer.from(a.ct, 'base64url').subarray(0, 12).length, 12);
  // 256KiB + 1 byte must be refused before encryption
  const big = 'a'.repeat(P.MAX_PLAINTEXT_BYTES + 1);
  await assert.rejects(() => P.encryptFrame(client.keys.k_c2h, 'c2h', 2, big), (err) => err.code === 'FRAME_TOO_LARGE');
  // exactly 256KiB is accepted and decrypts
  const maxPayload = 'b'.repeat(P.MAX_PLAINTEXT_BYTES);
  const frame = await P.encryptFrame(client.keys.k_c2h, 'c2h', 2, maxPayload);
  const back = await P.decryptFrame(client.keys.k_c2h, frame, 'c2h');
  assert.equal(back.length, P.MAX_PLAINTEXT_BYTES);
});

test('handshake state machine rejects out-of-order steps and unexpected messages', async () => {
  const room = b64u(crypto.randomBytes(16));
  const psk = b64u(crypto.randomBytes(32));
  const host = createHostReference(room, psk);
  const invite = { v: 1, room, psk, hostPub: host.hostPub, relayUrl: 'wss://relay.example/ws' };
  const client = new P.ClientHandshake({ invite });
  await assert.rejects(() => client.acceptChallenge({ t: 'challenge' }), (err) => err.code === 'BAD_STATE');
  const hello = await client.createHello();
  await assert.rejects(() => client.createHello(), (err) => err.code === 'BAD_STATE');
  const challenge = host.handleHello(hello);
  const auth = await client.acceptChallenge(challenge);
  const { sessionId } = host.handleAuth(auth, { requireProof: true });
  // challenge handling twice is rejected
  await assert.rejects(() => client.acceptChallenge(challenge), (err) => err.code === 'BAD_STATE');
  // ready with a different clientPub is rejected
  await assert.rejects(
    () => client.acceptReady({ t: 'ready', v: 1, hostPub: host.hostPub, clientPub: b64u(crypto.randomBytes(91)), sessionId }),
    (err) => err.code === 'BAD_READY',
  );
  // ready still accepted afterwards
  const sid = await client.acceptReady({ t: 'ready', v: 1, hostPub: host.hostPub, clientPub: hello.clientPub, sessionId });
  assert.equal(sid, sessionId);
  await assert.rejects(
    () => client.acceptReady({ t: 'ready', v: 1, hostPub: host.hostPub, clientPub: hello.clientPub, sessionId }),
    (err) => err.code === 'BAD_STATE',
  );
});

/* ------------------------------------- real src/remote host interop (offline) */

test('WebCrypto client interoperates with src/remote host handshake and FrameChannel', async (t) => {
  const remotePath = path.join(ROOT, 'src', 'remote', 'crypto.js');
  if (!fs.existsSync(remotePath)) {
    t.skip('src/remote/crypto.js is not present in this checkout');
    return;
  }
  const RC = await import(pathToFileURL(remotePath).href);

  const room = RC.generateRoom();
  const psk = RC.generatePsk();
  const hostIdentity = RC.generateIdentity();
  const hostPub = hostIdentity.publicKeyB64;
  const baseInvite = { v: 1, room, psk, hostPub, relayUrl: 'wss://relay.example/ws', directUrl: 'wss://host.local:8443/ws' };
  const device = await P.generateSigningKeyPair();
  const devicePub = await P.exportSpkiB64(device.publicKey);

  // In-memory transport: no sockets, no network.
  function makeTransport() {
    const incoming = [];
    let waiter = null;
    return {
      send(msg) {
        if (waiter) { const w = waiter; waiter = null; w(msg); } else incoming.push(msg);
      },
      recv() {
        if (incoming.length) return Promise.resolve(incoming.shift());
        return new Promise((resolve) => { waiter = resolve; });
      },
    };
  }

  async function runClient({ authorized }) {
    const transport = makeTransport();
    const hostPromise = RC.performHostHandshake({
      transport,
      hostKey: hostIdentity,
      room,
      psk: authorized ? null : psk,
      devices: authorized ? [devicePub] : [],
    });
    const client = new P.ClientHandshake({
      invite: authorized ? { ...baseInvite, psk: undefined } : baseInvite,
      deviceKeyPair: device,
      pinnedHostPub: authorized ? hostPub : null,
    });
    transport.send(await client.createHello());
    const challenge = await transport.recv();
    transport.send(await client.acceptChallenge(challenge));
    const ready = await transport.recv();
    await client.acceptReady(ready);
    const host = await hostPromise;
    return { client, host };
  }

  // First pairing with PSK against the real host implementation.
  const first = await runClient({ authorized: false });
  assert.equal(first.host.role, 'host');
  assert.equal(first.client.sessionId, first.host.sessionId);
  assert.equal(Buffer.compare(Buffer.from(first.client.keys.k_c2h), first.host.keys.c2h), 0, 'c2h key must match src/remote');
  assert.equal(Buffer.compare(Buffer.from(first.client.keys.k_h2c), first.host.keys.h2c), 0, 'h2c key must match src/remote');

  // Frame interop through the host FrameChannel (strict seq from 1).
  const channel = RC.createHostFrameChannel(first.host.keys);
  const pingFrame = await P.encryptFrame(first.client.keys.k_c2h, 'c2h', 1, JSON.stringify({ id: 1, method: 'ping', params: {} }));
  assert.deepEqual(JSON.parse(channel.open(pingFrame).toString('utf8')), { id: 1, method: 'ping', params: {} });

  const rpcReply = channel.seal(JSON.stringify({ id: 1, result: { ok: true, ts: 123 } }));
  assert.deepEqual(JSON.parse(await P.decryptFrame(first.client.keys.k_h2c, rpcReply, 'h2c')), { id: 1, result: { ok: true, ts: 123 } });
  const eventFrame = channel.seal(JSON.stringify({ event: 'run.finished', data: { runId: 'run-1', status: 'completed' } }));
  assert.deepEqual(JSON.parse(await P.decryptFrame(first.client.keys.k_h2c, eventFrame, 'h2c')), { event: 'run.finished', data: { runId: 'run-1', status: 'completed' } });

  // Replay of the same c2h frame is rejected by the host channel.
  assert.throws(() => channel.open(pingFrame), (err) => err.code === 'REPLAY');

  // Authorized reconnect: no PSK, same device key, fresh ephemeral/nonce/session keys.
  const second = await runClient({ authorized: true });
  assert.equal(second.client.sessionId !== first.client.sessionId, true);
  assert.notEqual(second.client.clientEph, first.client.clientEph);
  assert.equal(second.client.clientPub, devicePub);
  assert.equal(Buffer.compare(Buffer.from(second.client.keys.k_c2h), second.host.keys.c2h), 0);
  assert.notEqual(Buffer.compare(Buffer.from(second.client.keys.k_c2h), Buffer.from(first.client.keys.k_c2h)), 0);

  // A frame from the new session decrypts with the new key only.
  const secondChannel = RC.createHostFrameChannel(second.host.keys);
  const fresh = secondChannel.seal(JSON.stringify({ event: 'chat.event', data: { runId: 'run-2', type: 'text_delta', delta: 'hi' } }));
  assert.equal(JSON.parse(await P.decryptFrame(second.client.keys.k_h2c, fresh, 'h2c')).data.delta, 'hi');
  await assert.rejects(() => P.decryptFrame(first.client.keys.k_h2c, fresh, 'h2c'), (err) => err.code === 'DECRYPT_FAILED');
});

/* -------------------------------------------------- sanitized smoke (no net) */

test('module has no top-level DOM/network side effects when imported in Node', () => {
  const src = read('protocol.js');
  assert.doesNotMatch(src, /\bdocument\b/);
  assert.doesNotMatch(src, /\bwindow\b/);
  assert.doesNotMatch(src, /new\s+WebSocket\b/);
  assert.doesNotMatch(src, /\bfetch\s*\(/);
  assert.doesNotMatch(src, /localStorage/);
  // app.js only boots when a DOM exists
  const app = read('app.js');
  assert.match(app, /if \(typeof document !== 'undefined'\)/);
  assert.doesNotMatch(app, /fetch\s*\(\s*['"]https?:/);
});

test('temporary directory hygiene check (no files written by this test run)', () => {
  // Guard: this suite must never create files inside the repository.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-mobile-test-'));
  try {
    assert.ok(fs.existsSync(tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(path.join(MOBILE, 'spa.db')), false);
});
