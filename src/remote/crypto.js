/**
 * SPA remote access — end-to-end crypto, pairing invites and handshake.
 *
 * Zero third-party dependencies (Node built-in crypto only). The algorithms are
 * chosen so a browser can implement the same client with WebCrypto:
 *   - Identity + ephemeral ECDH: P-256 (prime256v1), public keys as SPKI DER base64url
 *   - Signatures: ECDSA P-256 / SHA-256, r||s 64 bytes (ieee-p1363)
 *   - Key agreement: ECDH P-256 -> HKDF-SHA256 (64 bytes: k_c2h || k_h2c)
 *   - Frames: AES-256-GCM, AAD = "spa-frame-v1|<direction>|<seq>"
 *   - Pairing: HMAC-SHA256(pskRaw, "spa-pair-v1|<b64url(transcriptHash)>")
 *
 * Handshake transcript:
 *   "spa-auth-v1|<room>|<clientPub>|<clientEph>|<hostPub>|<hostEph>|<clientNonce>|<hostNonce>"
 * transcriptHash = SHA256(transcript); signatures are over transcriptHash bytes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;
export const TRANSCRIPT_PREFIX = 'spa-auth-v1';
export const PROOF_PREFIX = 'spa-pair-v1';
export const FRAME_AAD_PREFIX = 'spa-frame-v1';
export const HKDF_INFO = 'spa-e2ee-v1';
export const MAX_PLAINTEXT_BYTES = 256 * 1024;
export const MAX_HANDSHAKE_BYTES = 16 * 1024;
export const HANDSHAKE_TIMEOUT_MS = 10000;
export const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/;

export class RemoteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RemoteError';
    this.code = code;
  }
}

export class HandshakeError extends RemoteError {
  constructor(code, message) {
    super(code, message);
    this.name = 'HandshakeError';
  }
}

// --- base64url ---------------------------------------------------------------

export function b64urlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

/** Strict base64url decode (no padding/whitespace; rejects non-canonical encodings). */
export function b64urlDecode(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 8192) {
    throw new RemoteError('BAD_ENCODING', 'invalid base64url string');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new RemoteError('BAD_ENCODING', 'invalid base64url characters');
  }
  const buf = Buffer.from(input, 'base64url');
  if (buf.length === 0 || buf.toString('base64url') !== input) {
    throw new RemoteError('BAD_ENCODING', 'non-canonical base64url string');
  }
  return buf;
}

// --- P-256 keys --------------------------------------------------------------

function assertP256Key(key, type, label) {
  if (!(key instanceof crypto.KeyObject) || key.type !== type || key.asymmetricKeyType !== 'ec'
      || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new RemoteError('BAD_KEY', `${label || 'key'} must be an EC P-256 ${type} key`);
  }
  return key;
}

export function publicKeyToB64(key) {
  const obj = key instanceof crypto.KeyObject ? key : key?.publicKey;
  assertP256Key(obj, 'public', 'public key');
  return obj.export({ type: 'spki', format: 'der' }).toString('base64url');
}

/** Parse a base64url SPKI DER public key and require EC P-256. */
export function publicKeyFromB64(b64, label = 'publicKey') {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length > 512) {
    throw new RemoteError('BAD_KEY', `invalid ${label}`);
  }
  let der;
  try {
    der = b64urlDecode(b64);
  } catch {
    throw new RemoteError('BAD_KEY', `invalid ${label}`);
  }
  if (der.length === 0 || der.length > 512) throw new RemoteError('BAD_KEY', `invalid ${label}`);
  let key;
  try {
    key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new RemoteError('BAD_KEY', `invalid ${label}`);
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new RemoteError('BAD_KEY', `${label} must be an EC P-256 public key`);
  }
  return key;
}

/** Generate a fresh P-256 identity (used for host identity or client device key). */
export function generateIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKeyB64 = publicKeyToB64(publicKey);
  return { publicKey, privateKey, publicKeyB64, hostPub: publicKeyB64 };
}

/** Fresh ephemeral ECDH P-256 key pair for one handshake. */
export function generateEphemeralKeyPair() {
  return generateIdentity();
}

/**
 * Accepts a KeyObject, PKCS8 PEM string, or an identity object
 * ({ privateKey, publicKey?, publicKeyB64? }) and returns a normalized identity.
 */
export function resolveIdentity(input, label = 'identity') {
  if (!input) throw new RemoteError('BAD_KEY', `${label} is required`);
  if (input instanceof crypto.KeyObject) {
    assertP256Key(input, 'private', label);
    const publicKey = crypto.createPublicKey(input);
    return { privateKey: input, publicKey, publicKeyB64: publicKeyToB64(publicKey) };
  }
  if (typeof input === 'string') {
    let privateKey;
    try {
      privateKey = crypto.createPrivateKey(input);
    } catch {
      throw new RemoteError('BAD_KEY', `${label} is not a valid PEM private key`);
    }
    return resolveIdentity(privateKey, label);
  }
  if (input && typeof input === 'object' && input.privateKey instanceof crypto.KeyObject) {
    assertP256Key(input.privateKey, 'private', label);
    const publicKey = input.publicKey instanceof crypto.KeyObject ? input.publicKey : crypto.createPublicKey(input.privateKey);
    return {
      ...input,
      privateKey: input.privateKey,
      publicKey,
      publicKeyB64: input.publicKeyB64 || publicKeyToB64(publicKey),
    };
  }
  throw new RemoteError('BAD_KEY', `${label} is not a valid identity`);
}

/**
 * Load the host identity private key (PKCS8 PEM, mode 0600) or generate and
 * persist a new one on first use. Never overwrites an existing key.
 */
export function loadOrCreateHostIdentity(keyPath) {
  if (typeof keyPath !== 'string' || !keyPath.trim()) {
    throw new RemoteError('BAD_PATH', 'host key path is required');
  }
  const resolved = path.resolve(keyPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  let pem;
  if (fs.existsSync(resolved)) {
    pem = fs.readFileSync(resolved, 'utf8');
  } else {
    const fresh = generateIdentity();
    pem = fresh.privateKey.export({ type: 'pkcs8', format: 'pem' });
    try {
      fs.writeFileSync(resolved, pem, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      pem = fs.readFileSync(resolved, 'utf8');
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(resolved, 0o600); } catch { /* best effort */ }
    }
  }
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(pem);
  } catch (err) {
    throw new RemoteError('BAD_HOST_KEY', `无法解析 Host 身份密钥 (${resolved}): ${err.message}`);
  }
  assertP256Key(privateKey, 'private', 'host key');
  const publicKey = crypto.createPublicKey(privateKey);
  const publicKeyB64 = publicKeyToB64(publicKey);
  return { privateKey, publicKey, publicKeyB64, hostPub: publicKeyB64, path: resolved };
}

// --- PSK / room / invite -----------------------------------------------------

export function generateRoom() {
  return crypto.randomBytes(16).toString('base64url');
}

export function generatePsk() {
  return crypto.randomBytes(32).toString('base64url');
}

/** Decode a pairing PSK (base64url 32 bytes or raw 32-byte Buffer) to raw bytes. */
export function decodePsk(psk) {
  let raw;
  if (Buffer.isBuffer(psk)) raw = Buffer.from(psk);
  else if (typeof psk === 'string') {
    try { raw = b64urlDecode(psk); } catch { throw new RemoteError('BAD_PSK', 'PSK 必须是 base64url 编码的 32 字节'); }
  } else throw new RemoteError('BAD_PSK', 'PSK 必须是 base64url 编码的 32 字节');
  if (raw.length !== 32) throw new RemoteError('BAD_PSK', 'PSK 必须是 32 字节');
  return raw;
}

function isLoopbackHostname(name) {
  const h = String(name || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function validateRelayUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new RemoteError('BAD_INVITE', 'relayUrl 不是合法 URL'); }
  if (u.protocol === 'wss:') return u;
  if (u.protocol === 'ws:' && isLoopbackHostname(u.hostname)) return u;
  throw new RemoteError('BAD_INVITE', 'relayUrl 必须使用 wss://（仅本机回环测试允许 ws://）');
}

export function validateDirectUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new RemoteError('BAD_INVITE', 'directUrl 不是合法 URL'); }
  if (u.protocol !== 'wss:') throw new RemoteError('BAD_INVITE', 'directUrl 必须使用 wss://（直连始终要求 TLS）');
  return u;
}

/**
 * Create a pairing invite. room and psk are generated when omitted; hostPub is
 * the host identity's SPKI DER base64url (or derive it from `hostKey`).
 */
export function createInvite({ room, psk, relayUrl, directUrl, hostPub, hostKey } = {}) {
  const roomVal = room || generateRoom();
  if (typeof roomVal !== 'string' || !ROOM_RE.test(roomVal)) {
    throw new RemoteError('BAD_INVITE', 'room 必须匹配 ^[A-Za-z0-9_-]{16,64}$');
  }
  const pskRaw = psk === undefined || psk === null || psk === '' ? crypto.randomBytes(32) : decodePsk(psk);
  let hostPubVal = hostPub;
  if (!hostPubVal && hostKey) hostPubVal = resolveIdentity(hostKey, 'hostKey').publicKeyB64;
  if (!hostPubVal) throw new RemoteError('BAD_INVITE', 'hostPub 不能为空（请传 hostPub 或 hostKey）');
  try { publicKeyFromB64(hostPubVal, 'hostPub'); } catch { throw new RemoteError('BAD_INVITE', 'hostPub 必须是 EC P-256 SPKI DER 的 base64url'); }
  const raw = {
    v: PROTOCOL_VERSION,
    room: roomVal,
    psk: pskRaw.toString('base64url'),
    hostPub: hostPubVal,
  };
  if (relayUrl !== undefined && relayUrl !== null && relayUrl !== '') {
    validateRelayUrl(relayUrl);
    raw.relayUrl = relayUrl;
  }
  if (directUrl !== undefined && directUrl !== null && directUrl !== '') {
    validateDirectUrl(directUrl);
    raw.directUrl = directUrl;
  }
  if (!raw.relayUrl && !raw.directUrl) {
    throw new RemoteError('BAD_INVITE', '邀请至少要包含 relayUrl 或 directUrl');
  }
  return raw;
}

/** Validate and normalize an invite object (strips unknown fields). */
export function validateInvite(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RemoteError('BAD_INVITE', '邀请格式无效');
  }
  if (input.v !== 1) throw new RemoteError('BAD_INVITE', '不支持的邀请版本');
  if (typeof input.room !== 'string' || !ROOM_RE.test(input.room)) {
    throw new RemoteError('BAD_INVITE', 'room 必须匹配 ^[A-Za-z0-9_-]{16,64}$');
  }
  if (typeof input.psk !== 'string') throw new RemoteError('BAD_INVITE', 'PSK 必须是 base64url 编码的 32 字节');
  const pskRaw = decodePsk(input.psk);
  if (typeof input.hostPub !== 'string') throw new RemoteError('BAD_INVITE', 'hostPub 不能为空');
  try { publicKeyFromB64(input.hostPub, 'hostPub'); } catch { throw new RemoteError('BAD_INVITE', 'hostPub 必须是 EC P-256 SPKI DER 的 base64url'); }
  const out = {
    v: 1,
    room: input.room,
    psk: pskRaw.toString('base64url'),
    hostPub: input.hostPub,
  };
  if (input.relayUrl !== undefined && input.relayUrl !== null && input.relayUrl !== '') {
    validateRelayUrl(input.relayUrl);
    out.relayUrl = input.relayUrl;
  }
  if (input.directUrl !== undefined && input.directUrl !== null && input.directUrl !== '') {
    validateDirectUrl(input.directUrl);
    out.directUrl = input.directUrl;
  }
  if (!out.relayUrl && !out.directUrl) {
    throw new RemoteError('BAD_INVITE', '邀请至少要包含 relayUrl 或 directUrl');
  }
  return out;
}

function invitePayload(invite) {
  const norm = validateInvite({ v: 1, ...(invite || {}) });
  return b64urlEncode(Buffer.from(JSON.stringify(norm), 'utf8'));
}

/** Encode as the pair URI: spa://pair?d=<base64url(JSON)>. */
export function encodeInvite(invite) {
  return `spa://pair?d=${invitePayload(invite)}`;
}

/** Encode as a URL fragment for a web/PWA entry: #pair=<base64url(JSON)>. */
export function encodeInviteFragment(invite) {
  return `#pair=${invitePayload(invite)}`;
}

/**
 * Decode an invite from:
 *   - spa://pair?d=<payload>
 *   - any URL containing #pair=<payload> (e.g. https://relay/m/#pair=...)
 *   - raw base64url payload
 *   - raw JSON string or an already-parsed object
 */
export function decodeInvite(input) {
  if (input && typeof input === 'object' && !Buffer.isBuffer(input)) return validateInvite(input);
  if (typeof input !== 'string') throw new RemoteError('BAD_INVITE', '邀请必须是字符串或对象');
  const text = input.trim();
  if (!text) throw new RemoteError('BAD_INVITE', '邀请内容为空');
  if (text.length > 16384) throw new RemoteError('BAD_INVITE', '邀请内容过长');
  if (text.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new RemoteError('BAD_INVITE', '邀请 JSON 无效'); }
    return validateInvite(parsed);
  }
  let payload = null;
  const pairUri = /^spa:\/\/pair\?(?:[^#]*&)?d=([A-Za-z0-9_-]+)(?:[&#].*)?$/.exec(text);
  if (pairUri) {
    payload = pairUri[1];
  } else {
    const hashIdx = text.indexOf('#');
    if (hashIdx >= 0) {
      const frag = text.slice(hashIdx + 1);
      const fm = /(?:^|&)pair=([A-Za-z0-9_-]+)(?:&|$)/.exec(frag);
      if (fm) payload = fm[1];
    }
    if (!payload && /^[A-Za-z0-9_-]+$/.test(text)) payload = text;
  }
  if (!payload) throw new RemoteError('BAD_INVITE', '无法识别的邀请格式');
  let obj;
  try {
    const json = b64urlDecode(payload).toString('utf8');
    obj = JSON.parse(json);
  } catch {
    throw new RemoteError('BAD_INVITE', '邀请内容不是合法的 base64url JSON');
  }
  return validateInvite(obj);
}

/** Alias of decodeInvite: parse an invite from any accepted representation. */
export const parseInvite = decodeInvite;

// --- signatures / ECDH / HKDF ------------------------------------------------

/**
 * Sign data (typically the 32-byte transcriptHash) with ECDSA P-256/SHA-256.
 * Returns raw r||s (64 bytes), identical to WebCrypto ECDSA output.
 */
export function signWithIdentity(privateKey, data) {
  assertP256Key(privateKey, 'private', 'signing key');
  const sig = crypto.sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  if (sig.length !== 64) throw new RemoteError('SIGN_FAILED', 'unexpected ECDSA signature length');
  return sig;
}

/** Verify an ECDSA P-256/SHA-256 signature in raw r||s form (64 bytes). */
export function verifyWithPublicKey(publicKey, data, signature) {
  try {
    if (!Buffer.isBuffer(signature) || signature.length !== 64) return false;
    return crypto.verify('sha256', Buffer.from(data), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature) === true;
  } catch {
    return false;
  }
}

export function ecdhSharedSecret(privateKey, peerPublicKey) {
  assertP256Key(privateKey, 'private', 'ECDH private key');
  assertP256Key(peerPublicKey, 'public', 'ECDH peer public key');
  let shared;
  try {
    shared = crypto.diffieHellman({ privateKey, publicKey: peerPublicKey });
  } catch {
    throw new RemoteError('ECDH_FAILED', 'ECDH key agreement failed');
  }
  if (!Buffer.isBuffer(shared) || shared.length !== 32) {
    throw new RemoteError('ECDH_FAILED', 'unexpected ECDH shared secret length');
  }
  return shared;
}

export function buildTranscript({ room, clientPub, clientEph, hostPub, hostEph, clientNonce, hostNonce }) {
  const fields = { room, clientPub, clientEph, hostPub, hostEph, clientNonce, hostNonce };
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v !== 'string' || !v || v.includes('|')) {
      throw new RemoteError('BAD_TRANSCRIPT', `invalid transcript field: ${k}`);
    }
  }
  return `${TRANSCRIPT_PREFIX}|${room}|${clientPub}|${clientEph}|${hostPub}|${hostEph}|${clientNonce}|${hostNonce}`;
}

export function hashTranscript(transcript) {
  return crypto.createHash('sha256').update(transcript, 'utf8').digest();
}

export function computeProof(pskRawOrB64, transcriptHash) {
  const pskRaw = Buffer.isBuffer(pskRawOrB64) ? pskRawOrB64 : decodePsk(pskRawOrB64);
  if (pskRaw.length !== 32) throw new RemoteError('BAD_PSK', 'PSK 必须是 32 字节');
  const digest = Buffer.isBuffer(transcriptHash) ? transcriptHash : Buffer.from(transcriptHash);
  if (digest.length !== 32) throw new RemoteError('BAD_TRANSCRIPT', 'transcriptHash 必须是 32 字节');
  return crypto.createHmac('sha256', pskRaw)
    .update(`${PROOF_PREFIX}|${digest.toString('base64url')}`)
    .digest();
}

/** Constant-time comparison of two byte buffers (length mismatch returns false). */
export function timingSafeEqualBytes(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function deriveSessionKeys({ shared, room, clientNonce, hostNonce }) {
  const ikm = Buffer.isBuffer(shared) ? shared : Buffer.from(shared);
  if (ikm.length !== 32) throw new RemoteError('BAD_SHARED_SECRET', 'shared secret must be 32 bytes');
  if (typeof room !== 'string' || !room || typeof clientNonce !== 'string' || !clientNonce
      || typeof hostNonce !== 'string' || !hostNonce) {
    throw new RemoteError('BAD_ARG', 'room/clientNonce/hostNonce are required for key derivation');
  }
  const salt = crypto.createHash('sha256').update(`${room}${clientNonce}${hostNonce}`, 'utf8').digest();
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, HKDF_INFO, 64));
  if (okm.length !== 64) throw new RemoteError('HKDF_FAILED', 'unexpected HKDF output length');
  return { c2h: okm.subarray(0, 32), h2c: okm.subarray(32, 64) };
}

// --- encrypted frames --------------------------------------------------------

const FRAME_DIRECTIONS = new Set(['c2h', 'h2c']);

function frameAad(direction, seq) {
  return Buffer.from(`${FRAME_AAD_PREFIX}|${direction}|${seq}`, 'utf8');
}

export const FRAME_DIRECTIONS_SET = FRAME_DIRECTIONS;

/**
 * Encrypt one payload into an E2EE frame object:
 *   { t:'enc', d, seq, ct: base64url(iv[12] || ciphertext || tag[16]) }
 * `key` is the 32-byte AES-256-GCM key for `direction`.
 */
export function encodeFrame(key, direction, seq, plaintext, { maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  if (!FRAME_DIRECTIONS.has(direction)) throw new RemoteError('BAD_FRAME', 'invalid frame direction');
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RemoteError('BAD_FRAME', 'seq must be a non-negative safe integer');
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new RemoteError('BAD_KEY', 'AES-256-GCM key must be 32 bytes');
  const pt = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  if (pt.length > maxPlaintextBytes) throw new RemoteError('TOO_LARGE', 'frame plaintext exceeds limit');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(frameAad(direction, seq));
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { t: 'enc', d: direction, seq, ct: Buffer.concat([iv, ct, tag]).toString('base64url') };
}

/**
 * Decrypt a frame with an explicit expected direction and seq. Throws
 * RemoteError on direction/seq/format/AEAD mismatch.
 */
export function decodeFrame(key, direction, seq, frame, { maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  if (!FRAME_DIRECTIONS.has(direction)) throw new RemoteError('BAD_FRAME', 'invalid frame direction');
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new RemoteError('BAD_KEY', 'AES-256-GCM key must be 32 bytes');
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RemoteError('BAD_FRAME', 'seq must be a non-negative safe integer');
  if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.t !== 'enc') {
    throw new RemoteError('BAD_FRAME', 'not an enc frame');
  }
  if (frame.d !== direction) throw new RemoteError('BAD_DIRECTION', 'frame direction mismatch');
  if (!Number.isSafeInteger(frame.seq) || frame.seq < 0) throw new RemoteError('BAD_FRAME', 'invalid frame seq');
  if (frame.seq !== seq) {
    throw new RemoteError(frame.seq <= seq ? 'REPLAY' : 'OUT_OF_ORDER', `unexpected seq ${frame.seq}, expected ${seq}`);
  }
  if (typeof frame.ct !== 'string' || frame.ct.length < 39 || frame.ct.length > 4 * (maxPlaintextBytes + 28) + 16) {
    throw new RemoteError('BAD_FRAME', 'invalid ct');
  }
  let raw;
  try { raw = b64urlDecode(frame.ct); } catch { throw new RemoteError('BAD_FRAME', 'invalid ct encoding'); }
  if (raw.length < 12 + 16) throw new RemoteError('BAD_FRAME', 'frame too short');
  if (raw.length - 28 > maxPlaintextBytes) throw new RemoteError('TOO_LARGE', 'frame ciphertext exceeds limit');
  const iv = raw.subarray(0, 12);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const tag = raw.subarray(raw.length - 16);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(frameAad(direction, seq));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new RemoteError('FRAME_AUTH_FAILED', 'frame authentication failed');
  }
}

/**
 * Stateful per-direction frame codec. Send seq starts at 1 and increments by 1.
 * Receive requires strict seq === lastRecvSeq + 1 (replay, duplicates and gaps
 * are rejected) and only advances after successful authentication.
 */
export class FrameChannel {
  constructor({ sendKey, recvKey, sendDirection, recvDirection, maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
    if (!Buffer.isBuffer(sendKey) || sendKey.length !== 32 || !Buffer.isBuffer(recvKey) || recvKey.length !== 32) {
      throw new RemoteError('BAD_KEY', 'FrameChannel requires 32-byte sendKey and recvKey');
    }
    if (!FRAME_DIRECTIONS.has(sendDirection) || !FRAME_DIRECTIONS.has(recvDirection)) {
      throw new RemoteError('BAD_FRAME', 'FrameChannel requires valid directions');
    }
    if (sendDirection === recvDirection) throw new RemoteError('BAD_FRAME', 'send and receive directions must differ');
    this._sendKey = sendKey;
    this._recvKey = recvKey;
    this._sendDirection = sendDirection;
    this._recvDirection = recvDirection;
    this._sendSeq = 0;
    this._lastRecvSeq = 0;
    this._maxPlaintextBytes = maxPlaintextBytes;
    this.closed = false;
  }

  get sendSeq() { return this._sendSeq; }
  get lastRecvSeq() { return this._lastRecvSeq; }

  seal(plaintext) {
    if (this.closed) throw new RemoteError('CLOSED', 'frame channel is closed');
    const seq = this._sendSeq + 1;
    const frame = encodeFrame(this._sendKey, this._sendDirection, seq, plaintext, {
      maxPlaintextBytes: this._maxPlaintextBytes,
    });
    this._sendSeq = seq;
    return frame;
  }

  open(frame) {
    if (this.closed) throw new RemoteError('CLOSED', 'frame channel is closed');
    if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.t !== 'enc') {
      throw new RemoteError('BAD_FRAME', 'not an enc frame');
    }
    if (frame.d !== this._recvDirection) throw new RemoteError('BAD_DIRECTION', 'frame direction mismatch');
    if (!Number.isSafeInteger(frame.seq) || frame.seq < 0) throw new RemoteError('BAD_FRAME', 'invalid frame seq');
    if (frame.seq <= this._lastRecvSeq) throw new RemoteError('REPLAY', `replayed frame seq ${frame.seq}`);
    const expected = this._lastRecvSeq + 1;
    const plaintext = decodeFrame(this._recvKey, this._recvDirection, expected, frame, {
      maxPlaintextBytes: this._maxPlaintextBytes,
    });
    this._lastRecvSeq = expected;
    return plaintext;
  }

  close() {
    this.closed = true;
    this._sendKey = null;
    this._recvKey = null;
  }
}

/** Create the host-side pair of directional frame channels from handshake keys. */
export function createHostFrameChannel(keys, options = {}) {
  return new FrameChannel({
    sendKey: keys.h2c,
    recvKey: keys.c2h,
    sendDirection: 'h2c',
    recvDirection: 'c2h',
    ...options,
  });
}

/** Create the client-side pair of directional frame channels from handshake keys. */
export function createClientFrameChannel(keys, options = {}) {
  return new FrameChannel({
    sendKey: keys.c2h,
    recvKey: keys.h2c,
    sendDirection: 'c2h',
    recvDirection: 'h2c',
    ...options,
  });
}

// --- handshake ---------------------------------------------------------------

function recvHandshakeMessage(transport, timeoutMs, label = 'handshake') {
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (ok) resolve(value);
      else reject(value);
    };
    // Enforce the deadline here as well as in the transport: a transport that
    // ignores timeoutMs (or stalls without closing) must not hang the handshake.
    if (waitMs > 0) {
      timer = setTimeout(() => finish(false, new HandshakeError('TIMEOUT', `${label} timed out`)), waitMs);
      // Keep the deadline timer referenced: the handshake promise must stay
      // pending until it settles, even when the transport never does.
    }
    let p;
    try {
      p = Promise.resolve(transport.recv(waitMs));
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      (msg) => {
        if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
          finish(false, new HandshakeError('BAD_MESSAGE', `${label} message must be an object`));
          return;
        }
        let size = 0;
        try { size = Buffer.byteLength(JSON.stringify(msg), 'utf8'); } catch { size = Infinity; }
        if (size > MAX_HANDSHAKE_BYTES) {
          finish(false, new HandshakeError('TOO_LARGE', `${label} message too large`));
          return;
        }
        finish(true, msg);
      },
      (err) => {
        if (err instanceof HandshakeError) { finish(false, err); return; }
        if (err?.code === 'TIMEOUT') { finish(false, new HandshakeError('TIMEOUT', `${label} timed out`)); return; }
        if (err?.code === 'BAD_MESSAGE' || err?.code === 'TOO_LARGE') {
          finish(false, new HandshakeError(err.code, err.message));
          return;
        }
        finish(false, new HandshakeError('CLOSED', `${label} closed before completion`));
      },
    );
  });
}

function fieldString(msg, name) {
  const v = msg[name];
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024) {
    throw new HandshakeError('BAD_MESSAGE', `invalid field: ${name}`);
  }
  let buf;
  try { buf = b64urlDecode(v); } catch { throw new HandshakeError('BAD_MESSAGE', `invalid field: ${name}`); }
  return { str: v, buf };
}

function parsePeerP256(b64, label) {
  try {
    return publicKeyFromB64(b64, label);
  } catch {
    throw new HandshakeError('BAD_KEY', `invalid ${label}`);
  }
}

/**
 * Host side of the E2EE handshake. Transport must provide:
 *   - send(obj): send a JSON handshake object to the peer
 *   - recv(timeoutMs): resolve the next JSON handshake object (reject on close/timeout)
 *
 * Options: hostKey (identity/key/PEM), room, psk (base64url or raw 32B; needed for
 * first pairing), devices (iterable of authorized clientPub b64url), timeoutMs,
 * helloTimeoutMs (0 = wait for a client indefinitely, used by relay host),
 * onDevicePaired(clientPub, info) called (and awaited) before `ready` is sent
 * for a newly paired device.
 */
export async function performHostHandshake({
  transport,
  hostKey,
  room,
  psk,
  devices = [],
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
  helloTimeoutMs,
  onDevicePaired,
} = {}) {
  if (!transport || typeof transport.send !== 'function' || typeof transport.recv !== 'function') {
    throw new RemoteError('BAD_ARG', 'transport with send/recv is required');
  }
  if (typeof room !== 'string' || !ROOM_RE.test(room)) throw new HandshakeError('BAD_ROOM', 'invalid room');
  let identity;
  try { identity = resolveIdentity(hostKey, 'hostKey'); } catch (err) { throw new HandshakeError('BAD_HOST_KEY', err.message); }
  let pskRaw = null;
  if (psk !== undefined && psk !== null && psk !== '') {
    try { pskRaw = decodePsk(psk); } catch (err) { throw new HandshakeError('BAD_PSK', err.message); }
  }
  const deviceSet = new Set();
  if (devices) for (const d of devices) if (typeof d === 'string' && d) deviceSet.add(d);
  const helloWait = helloTimeoutMs === undefined ? timeoutMs : helloTimeoutMs;

  const hello = await recvHandshakeMessage(transport, helloWait, 'hello');
  if (hello.t !== 'hello' || hello.v !== 1) throw new HandshakeError('BAD_MESSAGE', 'expected hello v1');
  if (hello.room !== room) throw new HandshakeError('ROOM_MISMATCH', 'room mismatch');
  const clientPubField = fieldString(hello, 'clientPub');
  const clientEphField = fieldString(hello, 'clientEph');
  const clientNonceField = fieldString(hello, 'clientNonce');
  if (clientNonceField.buf.length < 16 || clientNonceField.buf.length > 64) {
    throw new HandshakeError('BAD_MESSAGE', 'invalid clientNonce length');
  }
  const clientIdentityKey = parsePeerP256(clientPubField.str, 'clientPub');
  const clientEphKey = parsePeerP256(clientEphField.str, 'clientEph');

  const hostEphemeral = generateEphemeralKeyPair();
  const hostNonce = crypto.randomBytes(32).toString('base64url');
  const hostPub = identity.publicKeyB64;
  const hostEph = hostEphemeral.publicKeyB64;
  const transcript = buildTranscript({
    room,
    clientPub: clientPubField.str,
    clientEph: clientEphField.str,
    hostPub,
    hostEph,
    clientNonce: clientNonceField.str,
    hostNonce,
  });
  const transcriptHash = hashTranscript(transcript);
  const hostSig = signWithIdentity(identity.privateKey, transcriptHash);
  transport.send({
    t: 'challenge',
    v: 1,
    hostPub,
    hostEph,
    clientNonce: clientNonceField.str,
    hostNonce,
    sig: hostSig.toString('base64url'),
  });

  const auth = await recvHandshakeMessage(transport, timeoutMs, 'auth');
  if (auth.t !== 'auth' || auth.v !== 1) throw new HandshakeError('BAD_MESSAGE', 'expected auth v1');
  if (auth.clientPub !== clientPubField.str) throw new HandshakeError('CLIENT_MISMATCH', 'clientPub mismatch');
  if (typeof auth.sig !== 'string') throw new HandshakeError('BAD_SIG', 'missing client signature');
  let clientSig;
  try { clientSig = b64urlDecode(auth.sig); } catch { throw new HandshakeError('BAD_SIG', 'invalid client signature'); }
  if (clientSig.length !== 64 || !verifyWithPublicKey(clientIdentityKey, transcriptHash, clientSig)) {
    throw new HandshakeError('BAD_SIG', 'client signature verification failed');
  }

  const alreadyAuthorized = deviceSet.has(clientPubField.str);
  if (!alreadyAuthorized) {
    if (!pskRaw) throw new HandshakeError('UNAUTHORIZED', 'device not authorized and no pairing PSK configured');
    if (typeof auth.proof !== 'string') throw new HandshakeError('BAD_PROOF', 'missing pairing proof');
    let given;
    try { given = b64urlDecode(auth.proof); } catch { throw new HandshakeError('BAD_PROOF', 'invalid pairing proof'); }
    const expected = computeProof(pskRaw, transcriptHash);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      throw new HandshakeError('BAD_PROOF', 'pairing proof verification failed');
    }
  }

  const shared = ecdhSharedSecret(hostEphemeral.privateKey, clientEphKey);
  const keys = deriveSessionKeys({
    shared,
    room,
    clientNonce: clientNonceField.str,
    hostNonce,
  });
  const sessionId = crypto.randomUUID();
  const newlyPaired = !alreadyAuthorized;
  if (newlyPaired) {
    deviceSet.add(clientPubField.str);
    if (typeof onDevicePaired === 'function') {
      try {
        await onDevicePaired(clientPubField.str, { sessionId, room });
      } catch {
        throw new HandshakeError('DEVICE_SAVE_FAILED', 'failed to persist paired device');
      }
    }
  }
  transport.send({ t: 'ready', v: 1, hostPub, clientPub: clientPubField.str, sessionId });
  return {
    role: 'host',
    sessionId,
    room,
    clientPub: clientPubField.str,
    clientEph: clientEphField.str,
    hostPub,
    hostEph,
    clientNonce: clientNonceField.str,
    hostNonce,
    transcriptHash,
    keys,
    newlyPaired,
    authorized: true,
  };
}

/**
 * Client side of the E2EE handshake. `hostPub` is the pinned host identity
 * (SPKI DER base64url) from the invite / device store; a mismatch is a hard
 * failure before any secret is derived.
 */
export async function performClientHandshake({
  transport,
  room,
  psk,
  hostPub,
  clientKey,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
} = {}) {
  if (!transport || typeof transport.send !== 'function' || typeof transport.recv !== 'function') {
    throw new RemoteError('BAD_ARG', 'transport with send/recv is required');
  }
  if (typeof room !== 'string' || !ROOM_RE.test(room)) throw new HandshakeError('BAD_ROOM', 'invalid room');
  if (typeof hostPub !== 'string' || !hostPub || hostPub.length > 512) {
    throw new HandshakeError('BAD_HOST_PUB', 'pinned hostPub is required');
  }
  const expectedHostKey = parsePeerP256(hostPub, 'hostPub');
  let identity;
  try {
    identity = clientKey ? resolveIdentity(clientKey, 'clientKey') : generateIdentity();
  } catch (err) {
    throw new HandshakeError('BAD_CLIENT_KEY', err.message);
  }
  let pskRaw = null;
  if (psk !== undefined && psk !== null && psk !== '') {
    try { pskRaw = decodePsk(psk); } catch (err) { throw new HandshakeError('BAD_PSK', err.message); }
  }
  const clientPub = identity.publicKeyB64;
  const ephemeral = generateEphemeralKeyPair();
  const clientEph = ephemeral.publicKeyB64;
  const clientNonce = crypto.randomBytes(32).toString('base64url');
  transport.send({ t: 'hello', v: 1, room, clientPub, clientEph, clientNonce });

  const challenge = await recvHandshakeMessage(transport, timeoutMs, 'challenge');
  if (challenge.t !== 'challenge' || challenge.v !== 1) throw new HandshakeError('BAD_MESSAGE', 'expected challenge v1');
  if (challenge.clientNonce !== clientNonce) throw new HandshakeError('BAD_NONCE', 'clientNonce mismatch');
  const hostPubField = fieldString(challenge, 'hostPub');
  const hostEphField = fieldString(challenge, 'hostEph');
  const hostNonceField = fieldString(challenge, 'hostNonce');
  if (hostNonceField.buf.length < 16 || hostNonceField.buf.length > 64) {
    throw new HandshakeError('BAD_MESSAGE', 'invalid hostNonce length');
  }
  // 1. Pin check first: never accept a host identity we did not expect.
  if (hostPubField.str !== hostPub) throw new HandshakeError('BAD_HOST_PUB', 'hostPub does not match pinned identity');
  const hostEphKey = parsePeerP256(hostEphField.str, 'hostEph');
  const transcript = buildTranscript({
    room,
    clientPub,
    clientEph,
    hostPub,
    hostEph: hostEphField.str,
    clientNonce,
    hostNonce: hostNonceField.str,
  });
  const transcriptHash = hashTranscript(transcript);
  if (typeof challenge.sig !== 'string') throw new HandshakeError('BAD_SIG', 'missing host signature');
  let hostSig;
  try { hostSig = b64urlDecode(challenge.sig); } catch { throw new HandshakeError('BAD_SIG', 'invalid host signature'); }
  if (hostSig.length !== 64 || !verifyWithPublicKey(expectedHostKey, transcriptHash, hostSig)) {
    throw new HandshakeError('BAD_SIG', 'host signature verification failed');
  }
  const shared = ecdhSharedSecret(ephemeral.privateKey, hostEphKey);
  const keys = deriveSessionKeys({ shared, room, clientNonce, hostNonce: hostNonceField.str });

  const clientSig = signWithIdentity(identity.privateKey, transcriptHash);
  const authMsg = { t: 'auth', v: 1, clientPub, sig: clientSig.toString('base64url') };
  if (pskRaw) authMsg.proof = computeProof(pskRaw, transcriptHash).toString('base64url');
  transport.send(authMsg);

  const ready = await recvHandshakeMessage(transport, timeoutMs, 'ready');
  if (ready.t !== 'ready' || ready.v !== 1) throw new HandshakeError('BAD_MESSAGE', 'expected ready v1');
  if (ready.hostPub !== hostPub || ready.clientPub !== clientPub) {
    throw new HandshakeError('BAD_READY', 'ready identity mismatch');
  }
  if (typeof ready.sessionId !== 'string' || !ready.sessionId || ready.sessionId.length > 128) {
    throw new HandshakeError('BAD_READY', 'invalid sessionId');
  }
  return {
    role: 'client',
    sessionId: ready.sessionId,
    room,
    clientPub,
    clientEph,
    hostPub,
    hostEph: hostEphField.str,
    clientNonce,
    hostNonce: hostNonceField.str,
    transcriptHash,
    keys,
  };
}

export default {
  createInvite,
  encodeInvite,
  decodeInvite,
  parseInvite,
  generateIdentity,
  loadOrCreateHostIdentity,
  performHostHandshake,
  performClientHandshake,
  encodeFrame,
  decodeFrame,
};
