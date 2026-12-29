/**
 * P1 移动端（uni-app）测试：
 *  - 纯 JS 协议实现（mobile/src/shared/protocol.js）与 Node 端 src/remote/crypto.js 互操作
 *  - 移动端 SpaClient ↔ 真实主机握手 / 网关 / 加密帧端到端（内存假 WebSocket，无真实网络）
 *  - 静态断言：页面与配置文件、manifest/pages.json、无外部 CDN、无硬编码真实密钥
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import * as N from '../src/remote/crypto.js';
import { attachHostSession } from '../src/remote/session.js';
import { createGateway } from '../src/remote/gateway.js';
import * as M from '../mobile/src/shared/protocol.js';
import { SpaClient } from '../mobile/src/shared/spa-client.js';
import * as DL from '../mobile/src/shared/deeplink.js';
import * as ST from '../mobile/src/shared/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const mobileDir = path.join(repoRoot, 'mobile');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** 内存双向 transport，用于 performHostHandshake / performClientHandshake。 */
function makeBus() {
  const boxes = {
    host: { q: [], waiter: null },
    client: { q: [], waiter: null },
  };
  const deliver = (box, msg) => {
    if (box.waiter) {
      const w = box.waiter;
      box.waiter = null;
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      box.q.push(msg);
    }
  };
  const make = (selfKey, peerKey) => ({
    send(msg) {
      const copy = JSON.parse(JSON.stringify(msg));
      Promise.resolve().then(() => deliver(boxes[peerKey], copy));
    },
    recv(timeoutMs = 2000) {
      const box = boxes[selfKey];
      if (box.q.length) return Promise.resolve(box.q.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          box.waiter = null;
          reject(Object.assign(new Error('test transport timeout'), { code: 'TIMEOUT' }));
        }, timeoutMs);
        box.waiter = { resolve, reject, timer };
      });
    },
  });
  return { host: make('host', 'client'), client: make('client', 'host') };
}

async function handshakePair({ hostKey, room, psk, devices = [], clientKey, hostPub } = {}) {
  const bus = makeBus();
  const hostKey2 = hostKey || N.generateIdentity();
  const clientIdentity = clientKey ? M.resolveIdentity(clientKey) : M.generateIdentity();
  const hostP = N.performHostHandshake({ transport: bus.host, hostKey: hostKey2, room, psk, devices, timeoutMs: 3000 }).then(
    (v) => ({ ok: true, value: v }),
    (e) => ({ ok: false, error: e }),
  );
  const clientP = M.performClientHandshake({
    transport: bus.client,
    room,
    psk,
    hostPub: hostPub !== undefined ? hostPub : hostKey2.publicKeyB64,
    clientKey: clientIdentity,
    timeoutMs: 3000,
  }).then(
    (v) => ({ ok: true, value: v }),
    (e) => ({ ok: false, error: e }),
  );
  const [h, c] = await Promise.all([hostP, clientP]);
  return { hostKey: hostKey2, clientIdentity, host: h, client: c, bus };
}

function b64u(buf) { return Buffer.from(buf).toString('base64url'); }
function fromB64u(s) { return new Uint8Array(Buffer.from(s, 'base64url')); }

/** 模拟 @dcloudio 的 WebSocket 对（两端 EventEmitter）。 */
class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.peer = null;
    /** 从本端发出的所有原始文本帧（按发送顺序）。 */
    this.sent = [];
  }
  send(text) {
    if (this.readyState !== 1) throw new Error('FakeWs send: socket is not open');
    this.sent.push(text);
    const peer = this.peer;
    const copy = typeof text === 'string' ? text : String(text);
    setImmediate(() => {
      if (peer && peer.readyState === 1) peer.emit('message', copy, false);
    });
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const peer = this.peer;
    setImmediate(() => {
      this.emit('close', code, reason);
      if (peer) {
        const wasOpen = peer.readyState !== 3;
        peer.readyState = 3;
        if (wasOpen) peer.emit('close', code, reason);
      }
    });
  }
}

/** 把 FakeWs 包装成 SpaClient 期望的 socketFactory 返回对象。 */
function wrapClientSocket(raw) {
  const h = { open: [], message: [], close: [], error: [] };
  raw.on('message', (t) => h.message.forEach((fn) => { try { fn(t); } catch { /* ignore */ } }));
  raw.on('close', (code, reason) => h.close.forEach((fn) => { try { fn({ code, reason }); } catch { /* ignore */ } }));
  raw.on('error', (e) => h.error.forEach((fn) => { try { fn(e); } catch { /* ignore */ } }));
  let opened = false;
  const fireOpen = () => {
    if (opened) return;
    opened = true;
    setTimeout(() => {
      if (raw.readyState === 1) h.open.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
    }, 1);
  };
  return {
    onOpen(fn) { h.open.push(fn); fireOpen(); },
    onMessage(fn) { h.message.push(fn); },
    onClose(fn) { h.close.push(fn); },
    onError(fn) { h.error.push(fn); },
    send(text) { raw.send(text); },
    close() { raw.close(1000, 'client close'); },
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

function sseResponse(events, delayMs = 2) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
        await new Promise((r) => setTimeout(r, delayMs));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function waitForEvent(emitter, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEv);
      reject(new Error(`timeout waiting for event ${event}`));
    }, timeoutMs);
    function onEv(...args) {
      clearTimeout(timer);
      emitter.off(event, onEv);
      resolve(args);
    }
    emitter.on(event, onEv);
  });
}

// ---------------------------------------------------------------------------
// 1. 协议原语互操作（纯 JS noble ↔ Node crypto）
// ---------------------------------------------------------------------------

test('b64url / 公钥 SPKI 编码与 Node 端逐字节一致，非法输入被拒绝', () => {
  const bytes = crypto.randomBytes(57);
  assert.equal(M.b64urlEncode(bytes), bytes.toString('base64url'));
  assert.deepEqual(Buffer.from(M.b64urlDecode(bytes.toString('base64url'))), bytes);
  for (const bad of ['A', 'AA=', 'ab+/', 'A=', 'abc*', '']) {
    assert.throws(() => M.b64urlDecode(bad), /BAD|b64|base64|char|length|字符|编码/i, `bad=${JSON.stringify(bad)}`);
  }
  const nodeId = N.generateIdentity();
  const mobId = M.generateIdentity();
  assert.equal(mobId.publicKey.length, 65);
  assert.equal(mobId.privateKey.length, 32);
  assert.equal(M.publicKeyToB64(M.publicKeyFromB64(nodeId.publicKeyB64)), nodeId.publicKeyB64);
  assert.equal(M.publicKeyToB64(mobId.publicKey), N.publicKeyToB64(N.publicKeyFromB64(mobId.publicKeyB64)));
  // 非法公钥点被拒绝
  assert.throws(() => M.publicKeyFromB64(Buffer.alloc(65, 0).toString('base64url')));
  assert.throws(() => M.publicKeyFromB64('not-a-key'));
});

test('ECDH P-256 共享密钥两端一致（不压缩点 / 压缩点前缀字节处理）', () => {
  const hostEph = N.generateEphemeralKeyPair();
  const mobEph = M.generateEphemeralKeyPair();
  const sNode = N.ecdhSharedSecret(hostEph.privateKey, N.publicKeyFromB64(M.publicKeyToB64(mobEph.publicKey)));
  const sMobile = M.ecdhSharedSecret(mobEph.privateKey, M.publicKeyFromB64(N.publicKeyToB64(hostEph.publicKey)));
  assert.equal(sNode.length, 32);
  assert.deepEqual(Buffer.from(sMobile), sNode);
  // 低阶点/非法点拒绝
  assert.throws(() => M.ecdhSharedSecret(mobEph.privateKey, new Uint8Array(65)));
});

test('transcript / transcriptHash / proof / HKDF 会话密钥与 Node 端一致', () => {
  const hostId = N.generateIdentity();
  const clientId = M.generateIdentity();
  const hostEph = N.generateEphemeralKeyPair();
  const clientEph = M.generateEphemeralKeyPair();
  const fields = {
    room: 'r'.repeat(22),
    clientPub: M.publicKeyToB64(clientEph.publicKey), // 仅用作字段串，长度合法
    clientEph: M.publicKeyToB64(clientEph.publicKey),
    hostPub: hostId.publicKeyB64,
    hostEph: N.publicKeyToB64(hostEph.publicKey),
    clientNonce: b64u(crypto.randomBytes(32)),
    hostNonce: b64u(crypto.randomBytes(32)),
  };
  const tNode = N.buildTranscript(fields);
  const tMobile = M.buildTranscript(fields);
  assert.equal(tMobile, tNode);
  assert.ok(tMobile.startsWith('spa-auth-v1|'));
  const hNode = N.hashTranscript(tNode);
  const hMobile = M.hashTranscript(tMobile);
  assert.deepEqual(Buffer.from(hMobile), hNode);

  const psk = N.generatePsk();
  assert.equal(psk.length, 43); // 32B 无填充 base64url
  const pskRaw = fromB64u(psk);
  const proofNode = N.computeProof(psk, hNode);
  const proofMobile = M.computeProof(pskRaw, hMobile);
  assert.deepEqual(Buffer.from(proofMobile), proofNode);
  // 手算 proof = HMAC-SHA256(pskRawBytes, 'spa-pair-v1|' + b64url(transcriptHash))
  const expected = crypto.createHmac('sha256', Buffer.from(psk, 'base64url'))
    .update('spa-pair-v1|' + hNode.toString('base64url'), 'utf8').digest();
  assert.deepEqual(expected, proofNode);
  assert.deepEqual(Buffer.from(M.computeProof(psk, hMobile)), expected);

  const shared = N.ecdhSharedSecret(hostEph.privateKey, N.publicKeyFromB64(M.publicKeyToB64(clientEph.publicKey)));
  const keysNode = N.deriveSessionKeys({ shared, room: fields.room, clientNonce: fields.clientNonce, hostNonce: fields.hostNonce });
  const keysMobile = M.deriveSessionKeys({ shared: new Uint8Array(shared), room: fields.room, clientNonce: fields.clientNonce, hostNonce: fields.hostNonce });
  assert.deepEqual(Buffer.from(keysMobile.c2h), keysNode.c2h);
  assert.deepEqual(Buffer.from(keysMobile.h2c), keysNode.h2c);
  assert.notDeepEqual(Buffer.from(keysMobile.c2h), Buffer.from(keysMobile.h2c));
});

test('ECDSA P-256 签名（r||s 64B，SHA-256）双向互验，篡改/换钥被拒绝', () => {
  const hostId = N.generateIdentity();
  const clientId = M.generateIdentity();
  const th = new Uint8Array(crypto.randomBytes(32));
  // Node 签 → 移动端验
  const sigNode = new Uint8Array(N.signWithIdentity(hostId.privateKey, th));
  assert.equal(sigNode.length, 64);
  assert.equal(M.verifyWithPublicKey(hostId.publicKeyB64, th, sigNode), true);
  // 移动端签 → Node 验
  const sigMobile = M.signWithIdentity(clientId.privateKey, th);
  assert.equal(sigMobile.length, 64);
  assert.equal(N.verifyWithPublicKey(N.publicKeyFromB64(clientId.publicKeyB64), th, Buffer.from(sigMobile)), true);
  // 篡改签名
  const tampered = new Uint8Array(sigMobile);
  tampered[15] ^= 0x01;
  assert.equal(N.verifyWithPublicKey(N.publicKeyFromB64(clientId.publicKeyB64), th, Buffer.from(tampered)), false);
  assert.equal(M.verifyWithPublicKey(clientId.publicKeyB64, th, tampered), false);
  // 篡改消息
  const th2 = new Uint8Array(th); th2[0] ^= 0xff;
  assert.equal(M.verifyWithPublicKey(hostId.publicKeyB64, th2, sigNode), false);
  // 换公钥
  const other = M.generateIdentity();
  assert.equal(M.verifyWithPublicKey(other.publicKeyB64, th, sigNode), false);
  // 长度非法
  assert.equal(M.verifyWithPublicKey(hostId.publicKeyB64, th, sigNode.subarray(0, 63)), false);
});

test('加密帧 {t:"enc",d,seq,ct}：AAD 方向/seq 绑定，双向互解，篡改与重放被拒绝', () => {
  const hostId = N.generateIdentity();
  const clientId = M.generateIdentity();
  const room = N.generateRoom();
  const psk = N.generatePsk();
  // 用固定字段派生两端一致的密钥
  const hostEph = N.generateEphemeralKeyPair();
  const clientEph = M.generateEphemeralKeyPair();
  const clientNonce = b64u(crypto.randomBytes(32));
  const hostNonce = b64u(crypto.randomBytes(32));
  const fields = {
    room,
    clientPub: M.publicKeyToB64(clientId.publicKey),
    clientEph: M.publicKeyToB64(clientEph.publicKey),
    hostPub: hostId.publicKeyB64,
    hostEph: N.publicKeyToB64(hostEph.publicKey),
    clientNonce,
    hostNonce,
  };
  const th = N.hashTranscript(N.buildTranscript(fields));
  assert.deepEqual(Buffer.from(M.hashTranscript(M.buildTranscript(fields))), th);
  assert.deepEqual(Buffer.from(M.computeProof(psk, th)), N.computeProof(psk, th));
  const shared = N.ecdhSharedSecret(hostEph.privateKey, N.publicKeyFromB64(fields.clientEph));
  const keysN = N.deriveSessionKeys({ shared, room, clientNonce, hostNonce });
  const keysM = M.deriveSessionKeys({ shared: new Uint8Array(shared), room, clientNonce, hostNonce });

  // 移动端加密 → Node 解密
  const frameC = M.encodeFrame(keysM.c2h, 'c2h', 1, '你好，主机 👋');
  assert.equal(frameC.t, 'enc');
  assert.equal(frameC.seq, 1);
  assert.equal(typeof frameC.d, 'string');
  assert.equal(typeof frameC.ct, 'string');
  // ct = iv[12] || ciphertext || tag[16]；明文 19 字节 → 12+19+16=47 字节
  assert.equal(fromB64u(frameC.ct).length, 12 + Buffer.byteLength('你好，主机 👋') + 16);
  const ptN = N.decodeFrame(keysN.c2h, 'c2h', 1, frameC);
  assert.equal(ptN.toString('utf8'), '你好，主机 👋');

  // Node 加密 → 移动端解密
  const frameH = N.encodeFrame(keysN.h2c, 'h2c', 1, Buffer.from('{"ok":true}'));
  assert.equal(M.utf8Decode(M.decodeFrame(keysM.h2c, 'h2c', 1, frameH)), '{"ok":true}');

  // 篡改密文 → 认证失败
  const ctBytes = fromB64u(frameH.ct);
  ctBytes[ctBytes.length - 1] ^= 0x01;
  assert.throws(() => M.decodeFrame(keysM.h2c, 'h2c', 1, { ...frameH, ct: b64u(ctBytes) }), (e) => e.code === 'FRAME_AUTH_FAILED');
  // 方向 AAD 不匹配 → 拒绝
  assert.throws(() => M.decodeFrame(keysM.c2h, 'c2h', 1, frameH), (e) => e.code === 'BAD_DIRECTION');
  // seq 不匹配（期望 2 却收到 1）→ 拒绝
  assert.throws(() => M.decodeFrame(keysM.h2c, 'h2c', 2, frameH), (e) => e.code === 'REPLAY' || e.code === 'OUT_OF_ORDER');
  // 篡改 AAD（改 d 字段）→ 拒绝
  assert.throws(() => M.decodeFrame(keysM.h2c, 'h2c', 1, { ...frameH, d: 'c2h' }), (e) => e.code === 'BAD_DIRECTION');
  // 用错误 key 解密（AAD 正确）→ 认证失败
  assert.throws(() => M.decodeFrame(keysM.c2h, 'c2h', 1, { ...frameH, d: 'c2h' }), (e) => e.code === 'FRAME_AUTH_FAILED');
  // 重放同一帧（帧通道严格递增）
  const chH = N.createHostFrameChannel(keysN);
  const chM = M.createClientFrameChannel(keysM);
  const f1 = chM.seal('one');
  const f2 = chM.seal('two');
  assert.equal(chH.open(JSON.parse(JSON.stringify(f1))).toString('utf8'), 'one');
  assert.throws(() => chH.open(JSON.parse(JSON.stringify(f1))), (e) => e.code === 'REPLAY');
  assert.equal(chH.open(JSON.parse(JSON.stringify(f2))).toString('utf8'), 'two');
  assert.throws(() => chH.open(JSON.parse(JSON.stringify(f2))), (e) => e.code === 'REPLAY');
  // 乱序（跳过 seq）也拒绝：换一个全新的 host 通道
  const chH2 = N.createHostFrameChannel(keysN);
  const chM2 = M.createClientFrameChannel(keysM);
  const g1 = JSON.parse(JSON.stringify(chM2.seal('a')));
  const g2 = JSON.parse(JSON.stringify(chM2.seal('b')));
  assert.throws(() => chH2.open(g2), (e) => e.code === 'OUT_OF_ORDER' || e.code === 'SEQ_MISMATCH' || e.code === 'REPLAY');
  const g3 = chH2.open(g1);
  assert.equal(g3.toString('utf8'), 'a');
  // 超出明文上限的帧被拒绝
  const hugePlain = new Uint8Array(M.MAX_PLAINTEXT_BYTES + 16);
  assert.throws(() => chM2.seal(hugePlain), (e) => e.code === 'TOO_LARGE');

  // 邀请编解码互操作
  const inv = N.createInvite({ room, psk, hostPub: hostId.publicKeyB64, relayUrl: 'wss://relay.example/ws', directUrl: 'wss://192.0.2.10:8443/ws' });
  const enc = N.encodeInvite(inv);
  const frag = N.encodeInviteFragment(inv);
  assert.deepEqual(M.decodeInvite(enc), N.validateInvite(inv));
  assert.equal(frag.startsWith('#pair='), true);
  assert.deepEqual(M.decodeInvite(`https://relay.example/m/${frag}`), N.validateInvite(inv));
  assert.deepEqual(M.decodeInvite(enc), M.validateInvite(M.decodeInvite(enc)));
  // http 直连地址被拒绝，只允许 wss
  assert.throws(() => M.validateInvite({ ...inv, directUrl: 'ws://192.0.2.10:8443/ws' }), (e) => e.code === 'BAD_INVITE' || e.code === 'BAD_URL');
});

// ---------------------------------------------------------------------------
// 2. 握手：移动端 performClientHandshake ↔ Node 端 performHostHandshake
// ---------------------------------------------------------------------------

test('首次配对：PSK 握手成功，派生密钥互通加密帧；hostPub 不固定/PSK 错误被拒绝', async () => {
  const room = N.generateRoom();
  const psk = N.generatePsk();
  const { hostKey, clientIdentity, host, client } = await handshakePair({ room, psk });
  assert.equal(host.ok, true, host.error && `${host.error.code}: ${host.error.message}`);
  assert.equal(client.ok, true, client.error && `${client.error.code}: ${client.error.message}`);
  assert.equal(client.value.sessionId, host.value.sessionId);
  assert.equal(host.value.clientPub, M.publicKeyToB64(clientIdentity.publicKey));
  assert.equal(host.value.hostPub, hostKey.publicKeyB64);
  // 派生密钥互通：用握手得到的通道收发
  const chH = N.createHostFrameChannel(host.value.keys);
  const chM = M.createClientFrameChannel(client.value.keys);
  assert.equal(chH.open(JSON.parse(JSON.stringify(chM.seal('ping-from-mobile')))).toString('utf8'), 'ping-from-mobile');
  assert.equal(M.utf8Decode(chM.open(JSON.parse(JSON.stringify(chH.seal(JSON.stringify({ hello: 'host' })))))), JSON.stringify({ hello: 'host' }));

  // hostPub 不匹配：客户端必须在发送 auth 之前拒绝
  const otherHost = N.generateIdentity();
  const badPin = await handshakePair({ hostKey, room, psk, hostPub: otherHost.publicKeyB64 });
  assert.equal(badPin.client.ok, false);
  assert.equal(badPin.client.error.code, 'BAD_HOST_PUB');
  // 错误 PSK：主机侧用原 psk，客户端用另一把 → 主机拒绝 proof，客户端也失败
  {
    const bus2 = makeBus();
    const ck = M.generateIdentity();
    const hp = N.performHostHandshake({ transport: bus2.host, hostKey, room, psk, devices: [], timeoutMs: 3000 });
    const cp = M.performClientHandshake({ transport: bus2.client, room, psk: N.generatePsk(), hostPub: hostKey.publicKeyB64, clientKey: ck, timeoutMs: 3000 });
    const [h, c] = await Promise.allSettled([hp, cp]);
    assert.equal(h.status, 'rejected');
    assert.ok(['BAD_PROOF', 'UNAUTHORIZED', 'PROOF_MISMATCH'].includes(h.reason.code), String(h.reason && h.reason.code));
    assert.equal(c.status, 'rejected');
  }
});

test('已授权设备：主机 devices 列表里的设备密钥无需 PSK 即可握手', async () => {
  const room = N.generateRoom();
  const hostKey = N.generateIdentity();
  const clientIdentity = M.generateIdentity();
  const clientPub = M.publicKeyToB64(clientIdentity.publicKey);
  const bus = makeBus();
  const hostP = N.performHostHandshake({ transport: bus.host, hostKey, room, psk: undefined, devices: [clientPub], timeoutMs: 3000 });
  const clientP = M.performClientHandshake({ transport: bus.client, room, psk: undefined, hostPub: hostKey.publicKeyB64, clientKey: clientIdentity, timeoutMs: 3000 });
  const [h, c] = await Promise.all([hostP, clientP]);
  assert.equal(h.clientPub, clientPub);
  assert.equal(c.sessionId, h.sessionId);
  assert.equal(h.newlyPaired, false);
  assert.equal(h.authorized, true);
  // 直接用握手返回的密钥验证加密帧互通
  const chH = N.createHostFrameChannel(h.keys);
  const chM = M.createClientFrameChannel(c.keys);
  assert.equal(chH.open(JSON.parse(JSON.stringify(chM.seal(JSON.stringify({ ok: 1 }))))).toString('utf8'), '{"ok":1}');
});

// ---------------------------------------------------------------------------
// 3. 端到端：SpaClient ↔ 真实 attachHostSession + createGateway
// ---------------------------------------------------------------------------

test('SpaClient 端到端：握手、RPC、流式事件、审批、断线重连、重放拒绝', async (t) => {
  const hostKey = N.generateIdentity();
  const room = N.generateRoom();
  const psk = N.generatePsk();
  const clientIdentity = M.generateIdentity();
  const invite = N.createInvite({ room, psk, hostPub: hostKey.publicKeyB64, relayUrl: 'wss://relay.example/ws' });

  const state = {
    app: 'SPA',
    version: 'test',
    provider: { name: 'mock', model: 'mock-model', type: 'openai', error: null },
    providers: [{ name: 'mock', model: 'mock-model', type: 'openai' }],
    tools: [{ name: 'memory_search', risk: 'read', source: 'builtin' }],
    memory: { total: 1, pending: 0 },
    mcp: { servers: [], errors: [] },
    jobs: { running: 0, total: 0 },
    audit: { total: 0, byType: {} },
    skills: [],
    activeRuns: [],
  };
  const sessions = [{ id: 's1', title: '测试会话', model: 'mock-model', updatedAt: new Date().toISOString() }];
  const fetchCalls = [];
  const events = {
    runId: 'run-1',
    chat: [
      { type: 'run_start', runId: 'run-1', sessionId: 's1', provider: 'mock', taskId: 'task-1' },
      { type: 'session', session: sessions[0] },
      { type: 'reasoning_delta', delta: '先想一想…' },
      { type: 'text_delta', delta: '你好，' },
      { type: 'text_delta', delta: '这是移动端' },
      { type: 'tool_call', id: 'tc1', name: 'memory_search', arguments: { query: '移动端' } },
      { type: 'approval_request', approvalId: 'ap1', tool: 'write_file', args: { path: 'a.txt' }, risk: 'write' },
      { type: 'tool_result', id: 'tc1', name: 'memory_search', ok: true, output: 'ok', durationMs: 12 },
      { type: 'usage', inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      { type: 'done', sessionId: 's1', answer: '你好，这是移动端', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, taskId: 'task-1' },
    ],
  };

  const fakeFetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    fetchCalls.push({ method, path: u.pathname, body: init.body });
    if (u.pathname === '/api/state' && method === 'GET') return jsonResponse(state);
    if (u.pathname === '/api/sessions' && method === 'GET') return jsonResponse({ sessions });
    if (u.pathname === '/api/sessions/s1' && method === 'GET') {
      return jsonResponse({ session: sessions[0], messages: [{ role: 'user', content: '早' }, { role: 'assistant', content: '早上好' }], summary: null });
    }
    if (u.pathname === '/api/chat' && method === 'POST') return sseResponse(events.chat);
    if (u.pathname === '/api/approvals/ap1' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      return jsonResponse({ ok: true, decision: body.decision === 'approve' ? 'allowed' : 'denied' });
    }
    if (u.pathname === '/api/cancel' && method === 'POST') return jsonResponse({ ok: true });
    return jsonResponse({ error: `unexpected ${method} ${u.pathname}` }, 404);
  };

  const connections = [];
  const socketFactory = (url) => {
    const clientRaw = new FakeWs();
    const hostRaw = new FakeWs();
    clientRaw.peer = hostRaw;
    hostRaw.peer = clientRaw;
    const rec = { url, clientRaw, hostRaw, hostSession: null };
    connections.push(rec);
    (async () => {
      const hs = await attachHostSession(hostRaw, { hostKey, room, psk, devices: [], timeoutMs: 3000 });
      rec.hostSession = hs;
      const gw = createGateway({
        localBaseUrl: 'http://127.0.0.1:1',
        fetchImpl: fakeFetch,
        emit: (ev) => { try { hs.send(ev); } catch { /* closed */ } },
      });
      hs.onMessage((msg) => gw.handle(msg, (obj) => { try { hs.send(obj); } catch { /* closed */ } }));
    })().catch(() => { /* 对端拒绝（负例）时忽略 */ });
    return wrapClientSocket(clientRaw);
  };

  const client = new SpaClient({
    socketFactory,
    handshakeTimeoutMs: 3000,
    rpcTimeoutMs: 3000,
    reconnectBaseMs: 25,
    reconnectMaxMs: 60,
  });
  t.after(() => { try { client.disconnect(); } catch { /* ignore */ } });

  client.configure({ invite, identity: clientIdentity });
  const ready1 = await client.connect();
  assert.ok(ready1.sessionId);
  assert.equal(client.state, 'ready');
  assert.equal(connections.length, 1);
  assert.equal(connections[0].url, 'wss://relay.example/ws');

  // RPC
  const ping = await client.request('ping');
  assert.equal(ping.ok, true);
  const st = await client.request('state.get');
  assert.equal(st.app, 'SPA');
  const sess = await client.request('sessions.list');
  assert.equal(sess.sessions.length, 1);
  const one = await client.request('sessions.get', { id: 's1' });
  assert.equal(one.messages.length, 2);
  // 未知方法返回 RPC 错误
  await assert.rejects(client.request('no.such.method'), (e) => e.rpcCode === -32601 || Number(e.code) === -32601);

  // 流式事件
  const received = [];
  client.on('event', (name, data) => received.push({ name, data }));
  const finishedP = waitForEvent(client, 'run.finished');
  const sendRes = await client.request('chat.send', { sessionId: 's1', message: '你好' });
  assert.equal(sendRes.runId, 'run-1');
  const [finished] = await finishedP;
  assert.equal(finished.runId, 'run-1');
  assert.equal(finished.status, 'completed');
  assert.equal(finished.taskId, 'task-1');
  const chatEvents = received.filter((e) => e.name === 'chat.event').map((e) => e.data);
  const types = chatEvents.map((e) => e.type);
  assert.deepEqual(types.slice(0, 3), ['run_start', 'session', 'reasoning_delta']);
  assert.ok(types.includes('text_delta'));
  assert.ok(types.includes('tool_call'));
  assert.ok(types.includes('approval_request'));
  assert.ok(types.includes('tool_result'));
  assert.ok(types.includes('usage'));
  assert.ok(types.includes('done'));
  const text = chatEvents.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('');
  assert.equal(text, '你好，这是移动端');
  assert.ok(chatEvents.every((e) => e.runId === 'run-1'));
  const approval = chatEvents.find((e) => e.type === 'approval_request');
  assert.equal(approval.approvalId, 'ap1');
  assert.equal(approval.tool, 'write_file');
  const chatCall = fetchCalls.find((c) => c.path === '/api/chat');
  assert.deepEqual(JSON.parse(chatCall.body), { message: '你好', sessionId: 's1' });

  // 审批回复
  const appr = await client.request('approvals.respond', { approvalId: 'ap1', decision: 'approve', runId: 'run-1' });
  assert.equal(appr.ok, true);
  assert.equal(appr.decision, 'allowed');
  const apprCall = fetchCalls.find((c) => c.path === '/api/approvals/ap1');
  assert.deepEqual(JSON.parse(apprCall.body), { decision: 'approve', runId: 'run-1' });

  // 取消 run
  const cancel = await client.request('runs.cancel', { runId: 'run-1' });
  assert.equal(cancel.ok, true);

  // ---- 断线重连（指数退避并重新握手） ----
  const readyP = waitForEvent(client, 'ready', 4000);
  connections[0].hostRaw.close(1006, 'simulated drop');
  const [ready2] = await readyP;
  assert.ok(ready2.sessionId);
  assert.equal(connections.length, 2, '重连应新建一条连接并重新握手');
  assert.equal(client.state, 'ready');
  const ping2 = await client.request('ping');
  assert.equal(ping2.ok, true);

  // ---- 重放攻击：把旧帧原样重放给客户端，必须致命断开 ----
  const conn2 = connections[1];
  const before = conn2.hostRaw.sent.length;
  await client.request('ping');
  // 等到 ping 响应帧到达后，hostRaw.sent 尾部应有信封帧
  await new Promise((r) => setTimeout(r, 30));
  const newFrames = conn2.hostRaw.sent.slice(before).filter((f) => {
    try { return JSON.parse(f).t === 'enc'; } catch { return false; }
  });
  assert.ok(newFrames.length >= 1, '应捕获到主机发往客户端的加密帧');
  const replayFrame = newFrames[newFrames.length - 1];
  const fatalP = waitForEvent(client, 'fatal', 2000);
  conn2.hostRaw.peer.emit('message', replayFrame, false);
  const [fatal] = await fatalP;
  assert.equal(fatal.code, 'REPLAY');
  assert.equal(client.state, 'error');
  const countAfterReplay = connections.length;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(connections.length, countAfterReplay, '致命协议错误后不应自动重连');
});

test('SpaClient：hostPub 固定值不一致时 connect() 拒绝且不发送 auth', async () => {
  const hostKey = N.generateIdentity();
  const room = N.generateRoom();
  const psk = N.generatePsk();
  const clientIdentity = M.generateIdentity();
  const wrongHost = N.generateIdentity();
  const invite = N.createInvite({ room, psk, hostPub: wrongHost.publicKeyB64, relayUrl: 'wss://relay.example/ws' });

  const connections = [];
  const socketFactory = (url) => {
    const clientRaw = new FakeWs();
    const hostRaw = new FakeWs();
    clientRaw.peer = hostRaw;
    hostRaw.peer = clientRaw;
    connections.push({ url, clientRaw, hostRaw });
    (async () => {
      const hs = await attachHostSession(hostRaw, { hostKey, room, psk, devices: [], timeoutMs: 3000 });
      hs.onMessage(() => {});
    })().catch(() => { /* 预期主机侧握手失败 */ });
    return wrapClientSocket(clientRaw);
  };
  const client = new SpaClient({ socketFactory, handshakeTimeoutMs: 3000, rpcTimeoutMs: 2000, reconnectBaseMs: 20 });
  client.configure({ invite, identity: clientIdentity });
  await assert.rejects(client.connect(), (e) => e.code === 'BAD_HOST_PUB');
  assert.equal(client.state, 'error');
  // 客户端发出的明文握手消息里绝不应出现 auth
  const clientTexts = connections[0].clientRaw.sent.map((s) => { try { return JSON.parse(s); } catch { return {}; } });
  assert.ok(clientTexts.every((m) => m.t !== 'auth'), 'hostPub 不匹配时不得发送 auth');
  client.disconnect();
});

// ---------------------------------------------------------------------------
// 4. 深链 / 本地存储（纯逻辑）
// ---------------------------------------------------------------------------

test('深链解析：spa://pair?d=...、#pair=...、启动参数 query.d 与待处理邀请', () => {
  const hostKey = N.generateIdentity();
  const invite = N.createInvite({ room: N.generateRoom(), psk: N.generatePsk(), hostPub: hostKey.publicKeyB64, relayUrl: 'wss://relay.example/ws' });
  const encoded = N.encodeInvite(invite);
  const frag = N.encodeInviteFragment(invite);
  assert.deepEqual(DL.parseInviteFromText(encoded), N.validateInvite(invite));
  assert.deepEqual(DL.parseInviteFromText(`https://relay.example/m/${frag}`), N.validateInvite(invite));
  assert.deepEqual(DL.parseInviteFromText(`spa://pair?d=${frag}`), N.validateInvite(invite));
  assert.deepEqual(DL.inviteFromLocation({ href: `http://127.0.0.1:3000/m/${frag}` }), N.validateInvite(invite));
  assert.deepEqual(DL.inviteFromLaunchOptions({ path: 'pair', query: { d: frag } }), N.validateInvite(invite));
  assert.equal(DL.parseInviteFromText('just some text'), null);
  assert.equal(DL.inviteFromLaunchOptions({ query: {} }), null);

  ST._resetMemoryStorage();
  assert.equal(ST.loadPendingInvite(), null);
  ST.savePendingInvite(encoded);
  assert.equal(ST.loadPendingInvite(), encoded);
  ST.clearPendingInvite();
  assert.equal(ST.loadPendingInvite(), null);

  const { pairing } = ST.preparePairing(invite);
  ST.savePairing(pairing);
  const loaded = ST.loadPairing();
  assert.equal(loaded.pinnedHostPub, invite.hostPub);
  assert.equal(loaded.invite.room, invite.room);
  assert.ok(loaded.identity.privateKeyB64 && loaded.identity.publicKeyB64);
  // 同一主机再次配对：沿用设备密钥
  const again = ST.preparePairing(invite);
  assert.equal(again.isNewIdentity, false);
  assert.equal(again.pairing.identity.privateKeyB64, pairing.identity.privateKeyB64);
  // 清除后新鲜配对生成新密钥
  ST.clearPairing();
  assert.equal(ST.loadPairing(), null);
  const fresh = ST.preparePairing(invite);
  assert.equal(fresh.isNewIdentity, true);
  ST.clearPairing();
  ST._resetMemoryStorage();
});

// ---------------------------------------------------------------------------
// 5. 静态断言：配置 / 页面 / 依赖 / 无 CDN / 无硬编码密钥
// ---------------------------------------------------------------------------

function walk(dir, filter, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'unpackage' || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

test('mobile 配置文件齐全、pages.json 含 App/H5 页面与 tabBar、manifest 含三端配置', () => {
  for (const rel of [
    'package.json', 'manifest.json', 'pages.json', 'App.vue', 'main.js', 'vite.config.js', 'index.html', 'README.md',
    'src/shared/protocol.js', 'src/shared/spa-client.js', 'src/shared/store.js', 'src/shared/ui.js', 'src/shared/storage.js', 'src/shared/deeplink.js', 'src/shared/transport.js',
  ]) {
    assert.ok(fs.existsSync(path.join(mobileDir, rel)), `缺少 mobile/${rel}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(mobileDir, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  for (const dep of ['@dcloudio/uni-app', '@dcloudio/uni-app-harmony', '@dcloudio/uni-app-plus', '@dcloudio/uni-h5', '@noble/curves', '@noble/hashes', '@noble/ciphers', 'vue', 'vite']) {
    assert.ok(pkg.dependencies?.[dep] || pkg.devDependencies?.[dep], `mobile/package.json 缺少依赖 ${dep}`);
  }
  assert.ok(pkg.dependencies['@dcloudio/vite-plugin-uni'] || pkg.devDependencies['@dcloudio/vite-plugin-uni'], '缺少 @dcloudio/vite-plugin-uni');
  assert.ok(pkg.scripts['build:h5'] && pkg.scripts['build:app'], '缺少 build:h5 / build:app 脚本');

  const pages = JSON.parse(fs.readFileSync(path.join(mobileDir, 'pages.json'), 'utf8'));
  const paths = pages.pages.map((p) => p.path);
  for (const required of ['pages/index/index', 'pages/pair/pair', 'pages/chat/chat', 'pages/tasks/tasks', 'pages/memory/memory', 'pages/profile/profile', 'pages/more/more']) {
    assert.ok(paths.includes(required), `pages.json 缺少页面 ${required}`);
    assert.ok(fs.existsSync(path.join(mobileDir, `${required}.vue`)), `缺少页面文件 ${required}.vue`);
  }
  // 首页必须是第一个
  assert.equal(paths[0], 'pages/index/index');
  // tabBar 至少 6 项（对话/任务/记忆/档案/更多 + 首页）
  assert.ok(Array.isArray(pages.tabBar?.list) && pages.tabBar.list.length >= 6, 'tabBar 应有 6 项');
  for (const item of pages.tabBar.list) {
    assert.ok(paths.includes(item.pagePath), `tabBar 页面 ${item.pagePath} 未在 pages 中`);
    for (const key of ['iconPath', 'selectedIconPath']) {
      assert.ok(fs.existsSync(path.join(mobileDir, item[key])), `tabBar 图标不存在: ${item[key]}`);
    }
  }
  assert.ok(pages.globalStyle, '缺少 globalStyle');

  const manifest = JSON.parse(fs.readFileSync(path.join(mobileDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.name, 'SPA');
  assert.equal(manifest.vueVersion, '3');
  assert.ok(manifest['app-plus'], 'manifest 缺少 app-plus（iOS/Android 打包配置）');
  assert.ok(manifest['app-plus'].distribute, 'manifest 缺少 app-plus.distribute');
  assert.ok(manifest['app-plus'].distribute.android?.permissions?.length > 0, '缺少 Android 权限声明');
  assert.ok(manifest['app-harmony'] || manifest['mp-harmony'] || manifest.harmony, 'manifest 缺少 HarmonyOS 配置');
  assert.ok(manifest.h5, 'manifest 缺少 h5 配置');
  assert.ok(manifest.appid && manifest.appid.startsWith('__UNI__'), 'manifest.appid 应为 __UNI__ 占位');

  // 协议层必须是纯 JS noble，不依赖 Node 内置模块或 WebCrypto
  const protocolSrc = fs.readFileSync(path.join(mobileDir, 'src/shared/protocol.js'), 'utf8');
  assert.ok(!/from ['"]node:/.test(protocolSrc), 'protocol.js 不得 import node: 内置模块');
  assert.ok(!/require\(['"](crypto|buffer)['"]\)/.test(protocolSrc), 'protocol.js 不得 require Node 内置 crypto');
  assert.ok(protocolSrc.includes('@noble/curves'), 'protocol.js 应使用 @noble/curves');
  assert.ok(protocolSrc.includes('@noble/ciphers'), 'protocol.js 应使用 @noble/ciphers');
  assert.ok(protocolSrc.includes('@noble/hashes'), 'protocol.js 应使用 @noble/hashes');
  assert.ok(protocolSrc.includes('spa-auth-v1') && protocolSrc.includes('spa-pair-v1') && protocolSrc.includes('spa-frame-v1'), '协议域分隔常量应存在');

  // 无外部 CDN / 远程脚本：任何 HTML/JS/Vue 里不得引用 http(s):// 的脚本或样式 CDN
  const cdnRe = /https?:\/\/(?:cdn\.|unpkg\.com|cdnjs\.|cdn\.jsdelivr\.net|ajax\.googleapis\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|esm\.sh|esm\.run|cdn\.bootcdn\.net|cdn\.staticfile\.org|lib\.baomitu\.com)/i;
  const sources = walk(mobileDir, (f) => /\.(vue|js|mjs|json|html|css)$/.test(f) && !f.endsWith('package-lock.json'));
  assert.ok(sources.length >= 15, '应扫描到 mobile 源码文件');
  for (const f of sources) {
    const text = fs.readFileSync(f, 'utf8');
    const m = cdnRe.exec(text);
    assert.equal(m, null, `发现外部 CDN 引用: ${path.relative(repoRoot, f)} → ${m && m[0]}`);
  }
  // index.html 不得有外链 script/link
  const indexHtml = fs.readFileSync(path.join(mobileDir, 'index.html'), 'utf8');
  assert.ok(!/<script[^>]+src=["']https?:/i.test(indexHtml), 'index.html 不得引用外部脚本');
  assert.ok(!/<link[^>]+href=["']https?:/i.test(indexHtml), 'index.html 不得引用外部样式');

  // 无硬编码真实密钥
  const secretRe = [
    /\bsk-[A-Za-z0-9]{20,}/,
    /\bghp_[A-Za-z0-9]{20,}/,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
  ];
  for (const f of sources) {
    const text = fs.readFileSync(f, 'utf8');
    for (const re of secretRe) {
      assert.equal(re.test(text), false, `疑似硬编码密钥: ${path.relative(repoRoot, f)} (${re})`);
    }
  }
});

test('mobile 源码实现关键 UI 能力点（协议要求的页面交互均已接线）', () => {
  const read = (rel) => fs.readFileSync(path.join(mobileDir, rel), 'utf8');
  const chat = read('pages/chat/chat.vue');
  for (const needle of ['reasoning_delta', 'text_delta', 'tool_call', 'tool_result', 'approval_request', '取消', '批准', '拒绝', 'provider']) {
    assert.ok(chat.includes(needle), `chat.vue 缺少 ${needle}`);
  }
  const store = read('src/shared/store.js');
  for (const needle of ['chat.send', 'runs.cancel', 'approvals.respond', 'tasks.create', 'tasks.resume', 'memories.approve', 'memories.reject', 'profile.set', 'audit.list', 'jobs.list', 'jobs.output', 'jobs.kill', 'audit.list', 'stats.get', 'tools.list', 'skills.list']) {
    assert.ok(store.includes(needle), `store.js 缺少 RPC 方法 ${needle}`);
  }
  const client = read('src/shared/spa-client.js');
  assert.ok(client.includes('Reconnecting') || client.includes('reconnect'), 'spa-client.js 应实现自动重连');
  assert.ok(/reconnectBaseMs|backoff/.test(client), 'spa-client.js 应实现指数退避');
  const more = read('pages/more/more.vue');
  for (const needle of ['audit', 'stats', 'tools', 'skills', 'jobs', 'loadJobOutput', 'killJob']) {
    assert.ok(more.includes(needle), `more.vue 缺少 ${needle}`);
  }
  const manifestText = read('manifest.json');
  assert.ok(/网络|INTERNET|wss/i.test(manifestText), 'manifest 应说明网络权限');
  const readme = read('README.md');
  assert.ok(readme.includes('iOS') && readme.includes('HarmonyOS') && /未验证|无法验证/.test(readme), 'README 应写明三端构建与未验证声明');
});
