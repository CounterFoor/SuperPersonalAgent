/*
 * SPA mobile PWA — E2EE protocol primitives (browser WebCrypto + Node >= 22).
 *
 * This module is intentionally free of DOM and Node-only APIs so that the same
 * code runs in the mobile browser and can be imported by tests under Node's
 * WebCrypto implementation. All binary wire values are base64url strings
 * (no padding). Cryptographic agreement with src/remote (workflow E):
 *   ECDH  P-256 (SPKI DER b64url)
 *   Sign  ECDSA P-256 / SHA-256, raw r||s 64 bytes, signing the 32-byte transcript hash
 *   KDF   HKDF-SHA256(ikm=shared, salt=SHA256(room|clientNonce|hostNonce), info='spa-e2ee-v1', 64B)
 *   Frame AES-256-GCM, AAD 'spa-frame-v1|<dir>|<seq>', ct = b64url(iv[12] || ciphertext || tag[16])
 */

export const PROTOCOL_VERSION = 1;
export const MAX_PLAINTEXT_BYTES = 256 * 1024;
export const HANDSHAKE_TIMEOUT_MS = 10000;
export const MAX_HANDSHAKE_CHARS = 16384;
export const CLIENT_NONCE_BYTES = 32;
export const TRANSCRIPT_PREFIX = 'spa-auth-v1|';
export const PAIR_PROOF_PREFIX = 'spa-pair-v1|';
export const HKDF_INFO = 'spa-e2ee-v1';
export const FRAME_AAD_PREFIX = 'spa-frame-v1|';

function protoError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function getSubtle() {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) {
    throw protoError('NO_WEBCRYPTO', '当前环境不支持 WebCrypto（需要 HTTPS 或 localhost）');
  }
  return subtle;
}

function getRandomValues(array) {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
    throw protoError('NO_WEBCRYPTO', '当前环境不支持安全随机数');
  }
  return globalThis.crypto.getRandomValues(array);
}

/* ----------------------------------------------------------- encoding utils */

export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return utf8Encode(String(value));
}

export function utf8Encode(text) {
  return new TextEncoder().encode(String(text));
}

export function utf8Decode(bytes) {
  return new TextDecoder('utf-8', { fatal: false }).decode(toBytes(bytes));
}

export function bytesToBase64Url(bytes) {
  const u8 = toBytes(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    binary += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) {
    throw protoError('BAD_BASE64URL', '非法的 base64url 字符串');
  }
  if (text.length % 4 === 1) throw protoError('BAD_BASE64URL', '非法的 base64url 长度');
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw protoError('BAD_BASE64URL', '非法的 base64url 字符串');
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function isCanonicalBase64Url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return false;
  try {
    return bytesToBase64Url(base64UrlToBytes(text)) === text;
  } catch {
    return false;
  }
}

export function concatBytes(...parts) {
  const arrays = parts.map(toBytes);
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function randomBytes(length) {
  const out = new Uint8Array(length);
  getRandomValues(out);
  return out;
}

export function randomBase64Url(length) {
  return bytesToBase64Url(randomBytes(length));
}

export function timingSafeEqual(a, b) {
  const x = toBytes(a);
  const y = toBytes(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

/* ----------------------------------------------------- hash / mac / hkdf */

export async function sha256(data) {
  const digest = await getSubtle().digest('SHA-256', toBytes(data));
  return new Uint8Array(digest);
}

export async function hmacSha256(keyBytes, data) {
  const subtle = getSubtle();
  const key = await subtle.importKey('raw', toBytes(keyBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await subtle.sign('HMAC', key, toBytes(data));
  return new Uint8Array(sig);
}

export async function hkdfSha256(ikm, salt, info, lengthBytes = 32) {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey('raw', toBytes(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: toBytes(salt), info: toBytes(info) },
    baseKey,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

/* ------------------------------------------------------------- key handling */

export async function generateSigningKeyPair() {
  const subtle = getSubtle();
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

export async function exportSpkiB64(publicKey) {
  const subtle = getSubtle();
  const spki = await subtle.exportKey('spki', publicKey);
  return bytesToBase64Url(new Uint8Array(spki));
}

export async function importSigningPublicKey(spkiB64) {
  const subtle = getSubtle();
  const der = base64UrlToBytes(spkiB64);
  try {
    return await subtle.importKey('spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  } catch {
    throw protoError('BAD_HOST_KEY', '无法导入 P-256 签名公钥');
  }
}

export async function importEcdhPublicKey(spkiB64) {
  const subtle = getSubtle();
  const der = base64UrlToBytes(spkiB64);
  try {
    return await subtle.importKey('spki', der, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  } catch {
    throw protoError('BAD_EPH_KEY', '无法导入 P-256 临时公钥');
  }
}

export async function exportSigningPrivateJwk(privateKey) {
  const subtle = getSubtle();
  return subtle.exportKey('jwk', privateKey);
}

export async function importSigningPrivateJwk(jwk) {
  const subtle = getSubtle();
  try {
    return await subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  } catch {
    throw protoError('BAD_DEVICE_KEY', '无法导入设备私钥（JWK）');
  }
}

export async function generateEcdhKeyPair() {
  const subtle = getSubtle();
  return subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function deriveSharedSecret(privateKey, publicKey) {
  const subtle = getSubtle();
  const bits = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  return new Uint8Array(bits);
}

export async function signTranscript(privateKey, transcriptHashBytes) {
  const subtle = getSubtle();
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, toBytes(transcriptHashBytes));
  return new Uint8Array(sig);
}

export async function verifyTranscript(publicKey, signatureBytes, transcriptHashBytes) {
  const subtle = getSubtle();
  try {
    return await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      toBytes(signatureBytes),
      toBytes(transcriptHashBytes),
    );
  } catch {
    return false;
  }
}

/* -------------------------------------------------------- handshake helpers */

export function buildTranscript({
  room, clientPub, clientEph, hostPub, hostEph, clientNonce, hostNonce,
}) {
  return `${TRANSCRIPT_PREFIX}${room}|${clientPub}|${clientEph}|${hostPub}|${hostEph}|${clientNonce}|${hostNonce}`;
}

export async function computeTranscriptHash(parts) {
  const transcript = typeof parts === 'string' ? parts : buildTranscript(parts);
  return sha256(utf8Encode(transcript));
}

export async function deriveSessionKeys({ sharedSecret, room, clientNonce, hostNonce }) {
  const salt = await sha256(utf8Encode(String(room) + String(clientNonce) + String(hostNonce)));
  const secret = await hkdfSha256(sharedSecret, salt, utf8Encode(HKDF_INFO), 64);
  return {
    k_c2h: secret.slice(0, 32),
    k_h2c: secret.slice(32, 64),
  };
}

export async function computeProof(pskB64, transcriptHashBytes) {
  const pskRaw = base64UrlToBytes(pskB64);
  if (pskRaw.length !== 32) throw protoError('BAD_PSK', '配对码 PSK 必须是 base64url 32 字节');
  const message = utf8Encode(PAIR_PROOF_PREFIX + bytesToBase64Url(transcriptHashBytes));
  return hmacSha256(pskRaw, message);
}

export async function verifyProof(pskB64, transcriptHashBytes, proofB64) {
  let expected;
  try {
    expected = await computeProof(pskB64, transcriptHashBytes);
  } catch {
    return false;
  }
  let actual;
  try {
    actual = base64UrlToBytes(proofB64);
  } catch {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

/* ------------------------------------------------------------ AES-256-GCM */

export async function importAesGcmKey(rawKey) {
  const subtle = getSubtle();
  if (toBytes(rawKey).length !== 32) throw protoError('BAD_AES_KEY', 'AES-256 需要 32 字节密钥');
  return subtle.importKey('raw', toBytes(rawKey), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function asAesKey(key) {
  if (key instanceof Uint8Array || key instanceof ArrayBuffer || ArrayBuffer.isView(key)) {
    return importAesGcmKey(key);
  }
  return key;
}

export function frameAad(direction, seq) {
  return utf8Encode(`${FRAME_AAD_PREFIX}${direction}|${seq}`);
}

export async function encryptFrame(key, direction, seq, payload) {
  if (direction !== 'c2h' && direction !== 'h2c') throw protoError('BAD_DIRECTION', '方向必须是 c2h 或 h2c');
  if (!Number.isSafeInteger(seq) || seq < 0) throw protoError('BAD_SEQ', 'seq 必须是非负整数');
  const subtle = getSubtle();
  const aesKey = await asAesKey(key);
  const plaintext = typeof payload === 'string' ? utf8Encode(payload) : (payload instanceof Uint8Array ? payload : utf8Encode(JSON.stringify(payload)));
  if (plaintext.length > MAX_PLAINTEXT_BYTES) throw protoError('FRAME_TOO_LARGE', '明文帧超过 256KiB 上限');
  const iv = randomBytes(12);
  const sealed = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: frameAad(direction, seq), tagLength: 128 },
    aesKey,
    plaintext,
  ));
  return {
    t: 'enc',
    d: direction,
    seq,
    ct: bytesToBase64Url(concatBytes(iv, sealed)),
  };
}

export async function decryptFrame(key, frame, expectedDirection = null) {
  if (!frame || frame.t !== 'enc') throw protoError('BAD_FRAME', '不是加密帧');
  const direction = frame.d;
  if (direction !== 'c2h' && direction !== 'h2c') throw protoError('BAD_DIRECTION', '方向必须是 c2h 或 h2c');
  if (expectedDirection && direction !== expectedDirection) {
    throw protoError('BAD_DIRECTION', `帧方向不符：期望 ${expectedDirection}，收到 ${direction}`);
  }
  if (!Number.isSafeInteger(frame.seq) || frame.seq < 0) throw protoError('BAD_SEQ', 'seq 必须是非负整数');
  let raw;
  try {
    raw = base64UrlToBytes(frame.ct);
  } catch {
    throw protoError('BAD_FRAME', '密文不是合法 base64url');
  }
  if (raw.length < 12 + 16) throw protoError('BAD_FRAME', '密文长度不足');
  const bodyLength = raw.length - 12;
  if (bodyLength - 16 > MAX_PLAINTEXT_BYTES) throw protoError('FRAME_TOO_LARGE', '明文帧超过 256KiB 上限');
  const iv = raw.slice(0, 12);
  const body = raw.slice(12);
  const subtle = getSubtle();
  const aesKey = await asAesKey(key);
  let plain;
  try {
    plain = new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: frameAad(direction, frame.seq), tagLength: 128 },
      aesKey,
      body,
    ));
  } catch {
    throw protoError('DECRYPT_FAILED', '帧解密或认证失败');
  }
  return utf8Decode(plain);
}

/**
 * Strict monotonic sequence guard: frames must arrive with seq > lastSeen.
 * WebSocket is ordered, so any replay or reordering is rejected.
 */
export class SeqGuard {
  constructor(initial = -1) {
    this.lastSeen = initial;
  }

  check(seq) {
    if (!Number.isSafeInteger(seq) || seq < 0) throw protoError('BAD_SEQ', 'seq 必须是非负整数');
    if (seq <= this.lastSeen) {
      throw protoError('REPLAY', `拒绝重放或乱序帧：seq ${seq} <= ${this.lastSeen}`);
    }
    this.lastSeen = seq;
    return seq;
  }

  reset(initial = -1) {
    this.lastSeen = initial;
  }
}

/* -------------------------------------------------------------- invitations */

const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/;
const WS_URL_RE = /^wss?:\/\//i;

function validateWsUrl(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw protoError('BAD_INVITE', `邀请缺少 ${field}`);
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw protoError('BAD_INVITE', `${field} 不是合法 URL`);
  }
  if (!/^wss?:$/i.test(url.protocol)) {
    throw protoError('BAD_INVITE', `${field} 必须是 ws:// 或 wss:// 地址`);
  }
  return url.toString();
}

export function normalizeInvite(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw protoError('BAD_INVITE', '邀请必须是 JSON 对象');
  }
  const v = raw.v === undefined ? 1 : Number(raw.v);
  if (v !== PROTOCOL_VERSION) throw protoError('BAD_INVITE', `不支持的邀请版本 v=${raw.v}`);
  const room = typeof raw.room === 'string' ? raw.room.trim() : '';
  if (!ROOM_RE.test(room)) throw protoError('BAD_INVITE', '邀请 room 无效（需 16-64 位 base64url）');
  let psk = null;
  if (raw.psk !== undefined && raw.psk !== null && raw.psk !== '') {
    if (typeof raw.psk !== 'string' || !isCanonicalBase64Url(raw.psk)) {
      throw protoError('BAD_INVITE', '邀请 psk 不是合法 base64url');
    }
    if (base64UrlToBytes(raw.psk).length !== 32) {
      throw protoError('BAD_INVITE', '邀请 psk 必须是 32 字节');
    }
    psk = raw.psk;
  }
  const hostPub = typeof raw.hostPub === 'string' ? raw.hostPub.trim() : '';
  if (!hostPub || !isCanonicalBase64Url(hostPub)) {
    throw protoError('BAD_INVITE', '邀请 hostPub 不是合法 base64url');
  }
  if (base64UrlToBytes(hostPub).length < 64) {
    throw protoError('BAD_INVITE', '邀请 hostPub 不是 P-256 SPKI 公钥');
  }
  const relayUrl = raw.relayUrl ? validateWsUrl(raw.relayUrl, 'relayUrl') : null;
  const directUrl = raw.directUrl ? validateWsUrl(raw.directUrl, 'directUrl') : null;
  if (!relayUrl && !directUrl) throw protoError('BAD_INVITE', '邀请缺少连接地址（relayUrl 或 directUrl）');
  return { v: 1, room, psk, hostPub, relayUrl, directUrl };
}

function decodeInvitePayload(payload) {
  if (!payload) throw protoError('BAD_INVITE', '邀请内容为空');
  let text = String(payload).trim();
  try {
    text = decodeURIComponent(text);
  } catch { /* base64url does not need percent decoding */ }
  let jsonText;
  if (text.startsWith('{')) {
    jsonText = text;
  } else {
    try {
      jsonText = utf8Decode(base64UrlToBytes(text.replace(/=+$/g, '')));
    } catch {
      throw protoError('BAD_INVITE', '邀请负载不是合法 base64url JSON');
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw protoError('BAD_INVITE', '邀请负载不是合法 JSON');
  }
  return parsed;
}

/**
 * Accepts: spa://pair?d=<b64url(JSON)>, https://host/m/#pair=<b64url(JSON)>,
 * ?pair= / ?d= query forms, raw JSON, or bare base64url(JSON).
 */
export function parseInvite(input) {
  if (input && typeof input === 'object') return normalizeInvite(input);
  if (typeof input !== 'string') throw protoError('BAD_INVITE', '邀请内容为空');
  const text = input.trim();
  if (!text) throw protoError('BAD_INVITE', '邀请内容为空');
  if (text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw protoError('BAD_INVITE', '邀请 JSON 无效');
    }
    return normalizeInvite(parsed);
  }
  // Any URL-like string: look for pair/d payload in fragment first, then query.
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) || text.includes('#pair=')) {
    let url;
    try {
      url = new URL(text, 'https://spa.invalid/');
    } catch {
      throw protoError('BAD_INVITE', '邀请链接无效');
    }
    const hash = url.hash ? url.hash.slice(1) : '';
    const hashParams = new URLSearchParams(hash);
    const hashPayload = hashParams.get('pair') || hashParams.get('d') || hashParams.get('invite');
    if (hashPayload) return normalizeInvite(decodeInvitePayload(hashPayload));
    const queryPayload = url.searchParams.get('d') || url.searchParams.get('pair') || url.searchParams.get('invite');
    if (queryPayload) return normalizeInvite(decodeInvitePayload(queryPayload));
    throw protoError('BAD_INVITE', '链接中未找到配对参数（#pair= 或 ?d=）');
  }
  return normalizeInvite(decodeInvitePayload(text));
}

/**
 * Resolve the WebSocket URL for an invite. Direct invites use directUrl as-is;
 * relay connections append role=client&room=<room>. An explicit override URL
 * equal to invite.directUrl is treated as direct, otherwise as a relay.
 */
export function resolveWsUrl(invite, overrideUrl = null) {
  const inv = normalizeInvite(invite);
  let base;
  let isRelay;
  if (overrideUrl) {
    base = validateWsUrl(overrideUrl, 'url');
    const parsed = new URL(base);
    // A URL that already names a role is used verbatim.
    if (parsed.searchParams.get('role')) return parsed.toString();
    const directNorm = inv.directUrl ? new URL(inv.directUrl).toString() : null;
    if (directNorm && base === directNorm) isRelay = false;
    else isRelay = true;
  } else if (inv.directUrl) {
    base = inv.directUrl;
    isRelay = false;
  } else {
    base = inv.relayUrl;
    isRelay = true;
  }
  if (!isRelay) return base;
  const url = new URL(base);
  if (!url.searchParams.get('role')) url.searchParams.set('role', 'client');
  if (!url.searchParams.get('room')) url.searchParams.set('room', inv.room);
  return url.toString();
}

/* --------------------------------------------------------- client handshake */

/**
 * Stateful client-side handshake. One instance per WebSocket connection;
 * reconnect always constructs a new instance (fresh ephemeral key + nonce).
 */
export class ClientHandshake {
  /**
   * @param {object} opts
   * @param {object} opts.invite normalized invite
   * @param {{publicKey: CryptoKey, privateKey: CryptoKey}} [opts.deviceKeyPair] persistent ECDSA P-256 key
   * @param {string|null} [opts.pinnedHostPub] previously pinned host public key (SPKI b64url)
   */
  constructor({ invite, deviceKeyPair = null, pinnedHostPub = null }) {
    this.invite = normalizeInvite(invite);
    if (pinnedHostPub && pinnedHostPub !== this.invite.hostPub) {
      throw protoError('HOST_KEY_MISMATCH', '安全警告：主机公钥与已固定值不一致');
    }
    this.expectedHostPub = pinnedHostPub || this.invite.hostPub;
    this.deviceKeyPair = deviceKeyPair;
    this.state = 'idle';
    this.keys = null;
    this.helloMessage = null;
  }

  async createHello() {
    if (this.state !== 'idle') throw protoError('BAD_STATE', '握手状态错误：不能重复发送 hello');
    if (!this.deviceKeyPair) this.deviceKeyPair = await generateSigningKeyPair();
    this.clientPub = await exportSpkiB64(this.deviceKeyPair.publicKey);
    this.ephemeral = await generateEcdhKeyPair();
    this.clientEph = await exportSpkiB64(this.ephemeral.publicKey);
    this.clientNonce = randomBase64Url(CLIENT_NONCE_BYTES);
    this.helloMessage = {
      t: 'hello',
      v: PROTOCOL_VERSION,
      room: this.invite.room,
      clientPub: this.clientPub,
      clientEph: this.clientEph,
      clientNonce: this.clientNonce,
    };
    this.state = 'hello-sent';
    return this.helloMessage;
  }

  async acceptChallenge(message) {
    if (this.state !== 'hello-sent') throw protoError('BAD_STATE', '握手状态错误：未发送 hello 或已处理过 challenge');
    if (!message || typeof message !== 'object' || message.t !== 'challenge') {
      throw protoError('BAD_CHALLENGE', '期望 challenge 消息');
    }
    if (Number(message.v) !== PROTOCOL_VERSION) throw protoError('BAD_CHALLENGE', 'challenge 版本不符');
    const { hostPub, hostEph, clientNonce, hostNonce, sig } = message;
    if (typeof hostPub !== 'string' || hostPub !== this.expectedHostPub) {
      throw protoError('HOST_KEY_MISMATCH', '安全警告：主机公钥与邀请/已固定值不一致，已拒绝连接');
    }
    if (clientNonce !== this.clientNonce) throw protoError('BAD_CHALLENGE', 'challenge clientNonce 不匹配');
    if (typeof hostEph !== 'string' || !isCanonicalBase64Url(hostEph)) {
      throw protoError('BAD_CHALLENGE', 'challenge hostEph 无效');
    }
    if (typeof hostNonce !== 'string' || !isCanonicalBase64Url(hostNonce) || hostNonce.length < 8) {
      throw protoError('BAD_CHALLENGE', 'challenge hostNonce 无效');
    }
    if (typeof sig !== 'string' || !isCanonicalBase64Url(sig)) {
      throw protoError('BAD_CHALLENGE', 'challenge 签名无效');
    }
    const transcriptHash = await computeTranscriptHash({
      room: this.invite.room,
      clientPub: this.clientPub,
      clientEph: this.clientEph,
      hostPub,
      hostEph,
      clientNonce,
      hostNonce,
    });
    const hostPublicKey = await importSigningPublicKey(hostPub);
    const sigBytes = base64UrlToBytes(sig);
    if (sigBytes.length !== 64) throw protoError('BAD_CHALLENGE', 'challenge 签名长度必须为 64 字节');
    const verified = await verifyTranscript(hostPublicKey, sigBytes, transcriptHash);
    if (!verified) throw protoError('BAD_HOST_SIGNATURE', '安全警告：主机签名验证失败，已拒绝连接');
    let hostEphKey;
    try {
      hostEphKey = await importEcdhPublicKey(hostEph);
    } catch {
      throw protoError('BAD_CHALLENGE', 'challenge hostEph 不是 P-256 公钥');
    }
    const shared = await deriveSharedSecret(this.ephemeral.privateKey, hostEphKey);
    this.keys = await deriveSessionKeys({
      sharedSecret: shared,
      room: this.invite.room,
      clientNonce: this.clientNonce,
      hostNonce,
    });
    this.hostEph = hostEph;
    this.hostNonce = hostNonce;
    this.transcriptHash = transcriptHash;
    const clientSig = await signTranscript(this.deviceKeyPair.privateKey, transcriptHash);
    const auth = {
      t: 'auth',
      v: PROTOCOL_VERSION,
      clientPub: this.clientPub,
      sig: bytesToBase64Url(clientSig),
    };
    // First pairing requires proof; an already-authorized device may omit it,
    // but when the invite still carries the psk we include it.
    if (this.invite.psk) {
      auth.proof = bytesToBase64Url(await computeProof(this.invite.psk, transcriptHash));
    }
    this.state = 'auth-sent';
    return auth;
  }

  async acceptReady(message) {
    if (this.state !== 'auth-sent') throw protoError('BAD_STATE', '握手状态错误：auth 未发送或已 ready');
    if (!message || typeof message !== 'object' || message.t !== 'ready') {
      throw protoError('BAD_READY', '期望 ready 消息');
    }
    if (Number(message.v) !== PROTOCOL_VERSION) throw protoError('BAD_READY', 'ready 版本不符');
    if (message.hostPub !== this.expectedHostPub) {
      throw protoError('HOST_KEY_MISMATCH', '安全警告：ready 中主机公钥与已固定值不一致');
    }
    if (message.clientPub !== this.clientPub) throw protoError('BAD_READY', 'ready 中 clientPub 不匹配');
    if (typeof message.sessionId !== 'string' || !message.sessionId) {
      throw protoError('BAD_READY', 'ready 缺少 sessionId');
    }
    this.state = 'ready';
    this.sessionId = message.sessionId;
    return message.sessionId;
  }
}

export const SPA_MOBILE_PROTOCOL = Object.freeze({
  version: PROTOCOL_VERSION,
  maxPlaintextBytes: MAX_PLAINTEXT_BYTES,
});

export default {
  PROTOCOL_VERSION,
  MAX_PLAINTEXT_BYTES,
  HANDSHAKE_TIMEOUT_MS,
  MAX_HANDSHAKE_CHARS,
  parseInvite,
  normalizeInvite,
  resolveWsUrl,
  ClientHandshake,
  SeqGuard,
  encryptFrame,
  decryptFrame,
  importAesGcmKey,
  deriveSessionKeys,
  computeTranscriptHash,
  buildTranscript,
  computeProof,
  verifyProof,
};
