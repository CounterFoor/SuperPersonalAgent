/**
 * SPA remote access — pure-JavaScript client crypto & protocol.
 *
 * Mirrors `src/remote/crypto.js` (Node built-in crypto host side) byte for byte
 * so the mobile app runs on iOS / HarmonyOS Next / Android / H5 without
 * WebCrypto or Node crypto:
 *   - Identity + ephemeral ECDH: P-256 (prime256v1), public keys as SPKI DER base64url
 *   - Signatures: ECDSA P-256 / SHA-256, r||s 64 bytes
 *   - Key agreement: ECDH P-256 -> HKDF-SHA256 (64 bytes: k_c2h || k_h2c)
 *   - Frames: AES-256-GCM, iv[12] || ciphertext || tag[16], AAD = "spa-frame-v1|<d>|<seq>"
 *   - Pairing: HMAC-SHA256(pskRaw, "spa-pair-v1|<b64url(transcriptHash)>")
 *
 * Handshake transcript:
 *   "spa-auth-v1|<room>|<clientPub>|<clientEph>|<hostPub>|<hostEph>|<clientNonce>|<hostNonce>"
 * transcriptHash = SHA256(transcript); signatures are over the transcriptHash bytes.
 *
 * Randomness: WebCrypto `crypto.getRandomValues` when available; otherwise the
 * host runtime must install a secure source with `setRandomSource(fn)`.
 */
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { gcm } from '@noble/ciphers/aes.js';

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

// --- random ------------------------------------------------------------------

let randomSource = null;

/** Install a custom secure RNG: fn(len) -> Uint8Array(len). Needed on runtimes without WebCrypto. */
export function setRandomSource(fn) {
  if (fn !== null && fn !== undefined && typeof fn !== 'function') {
    throw new RemoteError('BAD_ARG', 'random source must be a function or null');
  }
  randomSource = fn || null;
}

export function randomBytes(len) {
  if (!Number.isInteger(len) || len < 0 || len > 65536) throw new RemoteError('BAD_ARG', 'invalid random length');
  if (len === 0) return new Uint8Array(0);
  let out;
  if (randomSource) {
    out = randomSource(len);
    if (!(out instanceof Uint8Array) || out.length !== len) {
      throw new RemoteError('NO_RNG', 'random source returned invalid bytes');
    }
    return out;
  }
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.getRandomValues === 'function') {
    out = new Uint8Array(len);
    for (let off = 0; off < len; off += 65536) {
      c.getRandomValues(out.subarray(off, Math.min(len, off + 65536)));
    }
    return out;
  }
  throw new RemoteError('NO_RNG', 'no secure random source available: call setRandomSource(fn)');
}

export function randomUuid() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = bytesToHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// --- hex / utf8 (no TextEncoder dependency) ----------------------------------

export function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new RemoteError('BAD_ENCODING', 'invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function utf8Encode(str) {
  if (typeof str !== 'string') throw new RemoteError('BAD_ARG', 'utf8Encode expects a string');
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return Uint8Array.from(out);
}

export function utf8Decode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  let i = 0;
  while (i < b.length) {
    const c = b[i++];
    if (c < 0x80) { out += String.fromCharCode(c); continue; }
    let need;
    let cp;
    if ((c & 0xe0) === 0xc0) { need = 1; cp = c & 0x1f; }
    else if ((c & 0xf0) === 0xe0) { need = 2; cp = c & 0x0f; }
    else if ((c & 0xf8) === 0xf0) { need = 3; cp = c & 0x07; }
    else throw new RemoteError('BAD_ENCODING', 'invalid utf-8 lead byte');
    if (i + need > b.length) throw new RemoteError('BAD_ENCODING', 'truncated utf-8 sequence');
    for (let k = 0; k < need; k++) {
      const cc = b[i++];
      if ((cc & 0xc0) !== 0x80) throw new RemoteError('BAD_ENCODING', 'invalid utf-8 continuation');
      cp = (cp << 6) | (cc & 0x3f);
    }
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new RemoteError('BAD_ENCODING', 'invalid utf-8 code point');
    out += String.fromCodePoint(cp);
  }
  return out;
}

export function bytesToUtf8(bytes) { return utf8Decode(bytes); }

// --- base64url (no Buffer / btoa dependency) ---------------------------------

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_LOOKUP = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) t[B64_ALPHABET.charCodeAt(i)] = i;
  return t;
})();

export function b64urlEncode(input) {
  let bytes;
  if (typeof input === 'string') bytes = utf8Encode(input);
  else if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  else throw new RemoteError('BAD_ENCODING', 'b64urlEncode expects bytes or string');
  let out = '';
  let i = 0;
  for (; i + 3 <= bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + B64_ALPHABET[(n >> 6) & 63] + B64_ALPHABET[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63];
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + B64_ALPHABET[(n >> 6) & 63];
  }
  return out;
}

/** Strict base64url decode (no padding/whitespace; rejects non-canonical encodings). */
export function b64urlDecode(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 8192) {
    throw new RemoteError('BAD_ENCODING', 'invalid base64url string');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(input)) throw new RemoteError('BAD_ENCODING', 'invalid base64url characters');
  const mod = input.length % 4;
  if (mod === 1) throw new RemoteError('BAD_ENCODING', 'invalid base64url length');
  const outLen = Math.floor((input.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let acc = 0;
  let accBits = 0;
  let pos = 0;
  for (let i = 0; i < input.length; i++) {
    const v = B64_LOOKUP[input.charCodeAt(i)];
    if (v < 0) throw new RemoteError('BAD_ENCODING', 'invalid base64url characters');
    acc = (acc << 6) | v;
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      out[pos++] = (acc >> accBits) & 0xff;
    }
  }
  // canonical check: leftover bits must be zero and re-encoding must match
  if (accBits > 0 && (acc & ((1 << accBits) - 1)) !== 0) {
    throw new RemoteError('BAD_ENCODING', 'non-canonical base64url string');
  }
  if (b64urlEncode(out) !== input) throw new RemoteError('BAD_ENCODING', 'non-canonical base64url string');
  return out;
}

// --- P-256 keys --------------------------------------------------------------

const SPKI_P256_PREFIX = hexToBytes('3059301306072a8648ce3d020106082a8648ce3d030107034200');
const SPKI_P256_DER_LEN = SPKI_P256_PREFIX.length + 65; // 91 bytes

function toBytes(v, label) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new RemoteError('BAD_KEY', `${label || 'key'} must be bytes`);
}

/** Validate and normalize a P-256 public key (65-byte uncompressed point). */
export function parseRawPublicKey(point, label = 'publicKey') {
  const bytes = toBytes(point, label);
  if (bytes.length !== 65 || bytes[0] !== 0x04) throw new RemoteError('BAD_KEY', `invalid ${label}`);
  let ok = false;
  try {
    ok = p256.utils.isValidPublicKey(bytes);
  } catch {
    ok = false;
  }
  if (!ok) throw new RemoteError('BAD_KEY', `invalid ${label}`);
  return bytes;
}

/** Encode a 65-byte uncompressed P-256 point as SPKI DER base64url. */
export function publicKeyToB64(point, label = 'publicKey') {
  const raw = parseRawPublicKey(point, label);
  const der = new Uint8Array(SPKI_P256_DER_LEN);
  der.set(SPKI_P256_PREFIX, 0);
  der.set(raw, SPKI_P256_PREFIX.length);
  return b64urlEncode(der);
}

/** Parse a base64url SPKI DER P-256 public key into its 65-byte point. */
export function publicKeyFromB64(b64, label = 'publicKey') {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length > 512) {
    throw new RemoteError('BAD_KEY', `invalid ${label}`);
  }
  let der;
  try { der = b64urlDecode(b64); } catch { throw new RemoteError('BAD_KEY', `invalid ${label}`); }
  if (der.length !== SPKI_P256_DER_LEN) throw new RemoteError('BAD_KEY', `invalid ${label}`);
  for (let i = 0; i < SPKI_P256_PREFIX.length; i++) {
    if (der[i] !== SPKI_P256_PREFIX[i]) throw new RemoteError('BAD_KEY', `${label} must be an EC P-256 public key`);
  }
  try {
    return parseRawPublicKey(der.subarray(SPKI_P256_PREFIX.length), label);
  } catch {
    throw new RemoteError('BAD_KEY', `invalid ${label}`);
  }
}

function normalizePrivateKey(priv, label = 'privateKey') {
  let bytes;
  if (typeof priv === 'string') {
    // accept base64url of the 32 raw bytes or 64 hex chars
    if (/^[0-9a-fA-F]{64}$/.test(priv)) bytes = hexToBytes(priv);
    else {
      try { bytes = b64urlDecode(priv); } catch { throw new RemoteError('BAD_KEY', `invalid ${label}`); }
    }
  } else {
    bytes = toBytes(priv, label);
  }
  if (bytes.length !== 32) throw new RemoteError('BAD_KEY', `invalid ${label}`);
  let ok = false;
  try { ok = p256.utils.isValidSecretKey(bytes); } catch { ok = false; }
  if (!ok) throw new RemoteError('BAD_KEY', `invalid ${label}`);
  return bytes;
}

/** Build a normalized identity from 32-byte (or b64url/hex) private key. */
export function identityFromPrivateKey(priv, label = 'privateKey') {
  const privateKey = normalizePrivateKey(priv, label);
  const publicKey = p256.getPublicKey(privateKey, false);
  return {
    privateKey,
    publicKey,
    publicKeyB64: publicKeyToB64(publicKey),
    privateKeyB64: b64urlEncode(privateKey),
  };
}

/** Generate a fresh P-256 identity (device key or host identity). */
export function generateIdentity() {
  for (;;) {
    const privateKey = randomBytes(32);
    if (p256.utils.isValidSecretKey(privateKey)) return identityFromPrivateKey(privateKey);
  }
}

export function generateEphemeralKeyPair() { return generateIdentity(); }

/**
 * Accepts an identity object ({ privateKey, privateKeyB64?, publicKeyB64? }),
 * a 32-byte Uint8Array, base64url or hex private key string.
 */
export function resolveIdentity(input, label = 'identity') {
  if (!input) throw new RemoteError('BAD_KEY', `${label} is required`);
  if (typeof input === 'string' || input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return identityFromPrivateKey(input, label);
  }
  if (typeof input === 'object') {
    const priv = input.privateKey !== undefined ? input.privateKey : input.privateKeyB64;
    if (priv === undefined || priv === null) throw new RemoteError('BAD_KEY', `${label} is not a valid identity`);
    const id = identityFromPrivateKey(priv, label);
    if (input.publicKeyB64 && input.publicKeyB64 !== id.publicKeyB64) {
      throw new RemoteError('BAD_KEY', `${label} public key does not match private key`);
    }
    return id;
  }
  throw new RemoteError('BAD_KEY', `${label} is not a valid identity`);
}

// --- PSK / room / invite -----------------------------------------------------

export function generateRoom() { return b64urlEncode(randomBytes(16)); }

export function generatePsk() { return b64urlEncode(randomBytes(32)); }

/** Decode a pairing PSK (base64url 32 bytes or raw 32-byte bytes) to raw bytes. */
export function decodePsk(psk) {
  let raw;
  if (psk instanceof Uint8Array) raw = new Uint8Array(psk);
  else if (typeof psk === 'string') {
    try { raw = b64urlDecode(psk); } catch { throw new RemoteError('BAD_PSK', 'PSK must be base64url-encoded 32 bytes'); }
  } else throw new RemoteError('BAD_PSK', 'PSK must be base64url-encoded 32 bytes');
  if (raw.length !== 32) throw new RemoteError('BAD_PSK', 'PSK must be 32 bytes');
  return raw;
}

/** Minimal URL parser (no WHATWG URL dependency on native runtimes). */
export function parseUrl(url) {
  if (typeof url !== 'string') return null;
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(\[[^\]]+\]|[^/?#]*)(?::(\d+))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(url.trim());
  if (!m) return null;
  const host = m[2] || '';
  const port = m[3] ? parseInt(m[3], 10) : null;
  return {
    protocol: `${m[1].toLowerCase()}:`,
    hostname: host.replace(/^\[|\]$/g, '').toLowerCase(),
    port,
    pathname: m[4] || '',
    search: m[5] || '',
    hash: m[6] || '',
  };
}

export function isLoopbackHostname(name) {
  const h = String(name || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function validateRelayUrl(url) {
  const u = parseUrl(url);
  if (!u) throw new RemoteError('BAD_INVITE', 'relayUrl is not a valid URL');
  if (u.protocol === 'wss:') return u;
  if (u.protocol === 'ws:' && isLoopbackHostname(u.hostname)) return u;
  throw new RemoteError('BAD_INVITE', 'relayUrl must use wss:// (plain ws:// only for loopback testing)');
}

export function validateDirectUrl(url) {
  const u = parseUrl(url);
  if (!u) throw new RemoteError('BAD_INVITE', 'directUrl is not a valid URL');
  if (u.protocol !== 'wss:') throw new RemoteError('BAD_INVITE', 'directUrl must use wss://');
  return u;
}

/** Validate and normalize an invite object (strips unknown fields). */
export function validateInvite(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RemoteError('BAD_INVITE', 'invalid invite');
  if (input.v !== 1) throw new RemoteError('BAD_INVITE', 'unsupported invite version');
  if (typeof input.room !== 'string' || !ROOM_RE.test(input.room)) {
    throw new RemoteError('BAD_INVITE', 'room must match ^[A-Za-z0-9_-]{16,64}$');
  }
  if (typeof input.psk !== 'string') throw new RemoteError('BAD_INVITE', 'PSK must be base64url-encoded 32 bytes');
  const pskRaw = decodePsk(input.psk);
  if (typeof input.hostPub !== 'string') throw new RemoteError('BAD_INVITE', 'hostPub is required');
  try { publicKeyFromB64(input.hostPub, 'hostPub'); } catch { throw new RemoteError('BAD_INVITE', 'hostPub must be EC P-256 SPKI DER base64url'); }
  const out = { v: 1, room: input.room, psk: b64urlEncode(pskRaw), hostPub: input.hostPub };
  if (input.relayUrl !== undefined && input.relayUrl !== null && input.relayUrl !== '') {
    validateRelayUrl(input.relayUrl);
    out.relayUrl = input.relayUrl;
  }
  if (input.directUrl !== undefined && input.directUrl !== null && input.directUrl !== '') {
    validateDirectUrl(input.directUrl);
    out.directUrl = input.directUrl;
  }
  if (!out.relayUrl && !out.directUrl) throw new RemoteError('BAD_INVITE', 'invite needs relayUrl or directUrl');
  return out;
}

/** Encode an invite as `#pair=<base64url(JSON)>`. */
export function encodeInviteFragment(invite) {
  const norm = validateInvite({ v: 1, ...(invite || {}) });
  return `#pair=${b64urlEncode(utf8Encode(JSON.stringify(norm)))}`;
}

/** Encode an invite as `spa://pair?d=<base64url(JSON)>`. */
export function encodeInvite(invite) {
  const norm = validateInvite({ v: 1, ...(invite || {}) });
  return `spa://pair?d=${b64urlEncode(utf8Encode(JSON.stringify(norm)))}`;
}

/** Extract a pair payload (`d=` or `pair=`) from an arbitrary link (spa://, https://...#pair=, ...?d=). */
export function extractPairPayload(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  const uri = /^spa:\/\/pair\?(?:[^#]*&)?d=([A-Za-z0-9_-]+)(?:[&#].*)?$/i.exec(t);
  if (uri) return uri[1];
  const hashIdx = t.indexOf('#');
  if (hashIdx >= 0) {
    const frag = t.slice(hashIdx + 1);
    const fm = /(?:^|[?&])pair=([A-Za-z0-9_-]+)(?:&|$)/.exec(frag);
    if (fm) return fm[1];
    // hash route: #/pages/pair/pair?d=<payload>
    const qm = /(?:^|\?|&)d=([A-Za-z0-9_-]+)(?:&|$)/.exec(frag);
    if (qm) return qm[1];
  }
  const qIdx = t.indexOf('?');
  if (qIdx >= 0) {
    const qs = t.slice(qIdx + 1).split('#')[0];
    const dm = /(?:^|&)d=([A-Za-z0-9_-]+)(?:&|$)/.exec(qs);
    if (dm) return dm[1];
    const pm = /(?:^|&)pair=([A-Za-z0-9_-]+)(?:&|$)/.exec(qs);
    if (pm) return pm[1];
  }
  if (/^[A-Za-z0-9_-]+$/.test(t)) return t;
  return null;
}

/**
 * Decode an invite from:
 *   - spa://pair?d=<payload>
 *   - any URL containing #pair=<payload> (e.g. https://relay/m/#pair=...)
 *   - raw base64url payload
 *   - raw JSON string or an already-parsed object
 */
export function decodeInvite(input) {
  if (input && typeof input === 'object' && !(input instanceof Uint8Array)) return validateInvite(input);
  if (typeof input !== 'string') throw new RemoteError('BAD_INVITE', 'invite must be a string or object');
  const text = input.trim();
  if (!text) throw new RemoteError('BAD_INVITE', 'invite is empty');
  if (text.length > 16384) throw new RemoteError('BAD_INVITE', 'invite is too long');
  if (text.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new RemoteError('BAD_INVITE', 'invalid invite JSON'); }
    return validateInvite(parsed);
  }
  let payload = null;
  const pairUri = /^spa:\/\/pair\?(?:[^#]*&)?d=([A-Za-z0-9_-]+)(?:[&#].*)?$/.exec(text);
  if (pairUri) payload = pairUri[1];
  else {
    const hashIdx = text.indexOf('#');
    if (hashIdx >= 0) {
      const frag = text.slice(hashIdx + 1);
      const fm = /(?:^|&)pair=([A-Za-z0-9_-]+)(?:&|$)/.exec(frag);
      if (fm) payload = fm[1];
    }
    if (!payload && /^[A-Za-z0-9_-]+$/.test(text)) payload = text;
  }
  if (!payload) throw new RemoteError('BAD_INVITE', 'unrecognized invite format');
  let obj;
  try {
    obj = JSON.parse(utf8Decode(b64urlDecode(payload)));
  } catch {
    throw new RemoteError('BAD_INVITE', 'invite payload is not valid base64url JSON');
  }
  return validateInvite(obj);
}

// --- signatures / ECDH / HKDF ------------------------------------------------

/**
 * Sign data (typically the 32-byte transcriptHash) with ECDSA P-256/SHA-256.
 * Returns raw r||s (64 bytes), identical to Node crypto ieee-p1363 / WebCrypto.
 */
export function signWithIdentity(privateKey, data) {
  const priv = normalizePrivateKey(privateKey, 'signing key');
  const msg = toBytes(data, 'data');
  const sig = p256.sign(msg, priv, { prehash: true, lowS: true });
  if (!(sig instanceof Uint8Array)) {
    // noble may return a Signature object in some versions
    const raw = typeof sig?.toCompactRawBytes === 'function' ? sig.toCompactRawBytes() : sig?.toBytes?.();
    if (raw instanceof Uint8Array && raw.length === 64) return raw;
    throw new RemoteError('SIGN_FAILED', 'unexpected ECDSA signature format');
  }
  if (sig.length !== 64) throw new RemoteError('SIGN_FAILED', 'unexpected ECDSA signature length');
  return sig;
}

/** Verify an ECDSA P-256/SHA-256 signature in raw r||s form (64 bytes). */
export function verifyWithPublicKey(publicKey, data, signature) {
  try {
    const raw = typeof publicKey === 'string' ? publicKeyFromB64(publicKey) : parseRawPublicKey(publicKey);
    if (!(signature instanceof Uint8Array) || signature.length !== 64) return false;
    // lowS: false accepts high-S signatures from non-normalizing signers (OpenSSL).
    const ok = p256.verify(signature, toBytes(data, 'data'), raw, { prehash: true, lowS: false });
    return ok === true;
  } catch {
    return false;
  }
}

export function ecdhSharedSecret(privateKey, peerPublicKey) {
  const priv = normalizePrivateKey(privateKey, 'ECDH private key');
  const pub = typeof peerPublicKey === 'string' ? publicKeyFromB64(peerPublicKey, 'ECDH peer public key') : parseRawPublicKey(peerPublicKey, 'ECDH peer public key');
  let shared;
  try {
    shared = p256.getSharedSecret(priv, pub, true);
  } catch {
    throw new RemoteError('ECDH_FAILED', 'ECDH key agreement failed');
  }
  if (!(shared instanceof Uint8Array) || shared.length !== 33) throw new RemoteError('ECDH_FAILED', 'unexpected ECDH shared secret length');
  return shared.subarray(1); // x-coordinate = 32 bytes, same as Node crypto.diffieHellman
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
  if (typeof transcript === 'string') return sha256(utf8Encode(transcript));
  return sha256(toBytes(transcript, 'transcript'));
}

export function computeProof(pskRawOrB64, transcriptHash) {
  const pskRaw = pskRawOrB64 instanceof Uint8Array ? pskRawOrB64 : decodePsk(pskRawOrB64);
  if (pskRaw.length !== 32) throw new RemoteError('BAD_PSK', 'PSK must be 32 bytes');
  const digest = toBytes(transcriptHash, 'transcriptHash');
  if (digest.length !== 32) throw new RemoteError('BAD_TRANSCRIPT', 'transcriptHash must be 32 bytes');
  return hmac(sha256, pskRaw, utf8Encode(`${PROOF_PREFIX}|${b64urlEncode(digest)}`));
}

/** Constant-time comparison of two byte arrays. */
export function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function deriveSessionKeys({ shared, room, clientNonce, hostNonce }) {
  const ikm = toBytes(shared, 'shared');
  if (ikm.length !== 32) throw new RemoteError('BAD_SHARED_SECRET', 'shared secret must be 32 bytes');
  if (typeof room !== 'string' || !room || typeof clientNonce !== 'string' || !clientNonce
      || typeof hostNonce !== 'string' || !hostNonce) {
    throw new RemoteError('BAD_ARG', 'room/clientNonce/hostNonce are required for key derivation');
  }
  const salt = sha256(utf8Encode(`${room}${clientNonce}${hostNonce}`));
  const okm = hkdf(sha256, ikm, salt, utf8Encode(HKDF_INFO), 64);
  if (!(okm instanceof Uint8Array) || okm.length !== 64) throw new RemoteError('HKDF_FAILED', 'unexpected HKDF output length');
  return { c2h: okm.subarray(0, 32), h2c: okm.subarray(32, 64) };
}

// --- encrypted frames --------------------------------------------------------

const FRAME_DIRECTIONS = new Set(['c2h', 'h2c']);

function frameAad(direction, seq) {
  return utf8Encode(`${FRAME_AAD_PREFIX}|${direction}|${seq}`);
}

/**
 * Encrypt one payload into an E2EE frame object:
 *   { t:'enc', d, seq, ct: base64url(iv[12] || ciphertext || tag[16]) }
 */
export function encodeFrame(key, direction, seq, plaintext, { maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  if (!FRAME_DIRECTIONS.has(direction)) throw new RemoteError('BAD_FRAME', 'invalid frame direction');
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RemoteError('BAD_FRAME', 'seq must be a non-negative safe integer');
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new RemoteError('BAD_KEY', 'AES-256-GCM key must be 32 bytes');
  let pt;
  if (typeof plaintext === 'string') pt = utf8Encode(plaintext);
  else if (plaintext instanceof Uint8Array) pt = plaintext;
  else throw new RemoteError('BAD_ARG', 'plaintext must be bytes or string');
  if (pt.length > maxPlaintextBytes) throw new RemoteError('TOO_LARGE', 'frame plaintext exceeds limit');
  const iv = randomBytes(12);
  const sealed = gcm(key, iv, frameAad(direction, seq)).encrypt(pt); // ciphertext || tag[16]
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv, 0);
  out.set(sealed, 12);
  return { t: 'enc', d: direction, seq, ct: b64urlEncode(out) };
}

/** Decrypt a frame with an explicit expected direction and seq. */
export function decodeFrame(key, direction, seq, frame, { maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  if (!FRAME_DIRECTIONS.has(direction)) throw new RemoteError('BAD_FRAME', 'invalid frame direction');
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new RemoteError('BAD_KEY', 'AES-256-GCM key must be 32 bytes');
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
  const sealed = raw.subarray(12);
  try {
    return gcm(key, iv, frameAad(direction, seq)).decrypt(sealed);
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
    if (!(sendKey instanceof Uint8Array) || sendKey.length !== 32 || !(recvKey instanceof Uint8Array) || recvKey.length !== 32) {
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

export function createHostFrameChannel(keys, options = {}) {
  return new FrameChannel({ sendKey: keys.h2c, recvKey: keys.c2h, sendDirection: 'h2c', recvDirection: 'c2h', ...options });
}

export function createClientFrameChannel(keys, options = {}) {
  return new FrameChannel({ sendKey: keys.c2h, recvKey: keys.h2c, sendDirection: 'c2h', recvDirection: 'h2c', ...options });
}

// --- handshake ---------------------------------------------------------------

function recvHandshakeMessage(transport, timeoutMs, label = 'handshake') {
  return Promise.resolve().then(() => transport.recv(timeoutMs)).then(
    (msg) => {
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
        throw new HandshakeError('BAD_MESSAGE', `${label} message must be an object`);
      }
      let size = 0;
      try { size = utf8Encode(JSON.stringify(msg)).length; } catch { size = Infinity; }
      if (size > MAX_HANDSHAKE_BYTES) throw new HandshakeError('TOO_LARGE', `${label} message too large`);
      return msg;
    },
    (err) => {
      if (err instanceof HandshakeError) throw err;
      if (err?.code === 'TIMEOUT') throw new HandshakeError('TIMEOUT', `${label} timed out`);
      if (err?.code === 'BAD_MESSAGE' || err?.code === 'TOO_LARGE') throw new HandshakeError(err.code, err.message);
      throw new HandshakeError('CLOSED', `${label} closed before completion`);
    },
  );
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
  try { return publicKeyFromB64(b64, label); } catch { throw new HandshakeError('BAD_KEY', `invalid ${label}`); }
}

/**
 * Host side of the E2EE handshake (used for tests and the optional relay-less
 * pairing helper). Transport: { send(obj), recv(timeoutMs) }.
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
  const hostNonce = b64urlEncode(randomBytes(32));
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
  const transcriptHash = hashTranscript(utf8Encode(transcript));
  const hostSig = signWithIdentity(identity.privateKey, transcriptHash);
  transport.send({
    t: 'challenge',
    v: 1,
    hostPub,
    hostEph,
    clientNonce: clientNonceField.str,
    hostNonce,
    sig: b64urlEncode(hostSig),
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
    if (given.length !== expected.length || !timingSafeEqualBytes(given, expected)) {
      throw new HandshakeError('BAD_PROOF', 'pairing proof verification failed');
    }
  }

  const shared = ecdhSharedSecret(hostEphemeral.privateKey, clientEphKey);
  const keys = deriveSessionKeys({ shared, room, clientNonce: clientNonceField.str, hostNonce });
  const sessionId = randomUuid();
  const newlyPaired = !alreadyAuthorized;
  if (newlyPaired) {
    deviceSet.add(clientPubField.str);
    if (typeof onDevicePaired === 'function') {
      try { await onDevicePaired(clientPubField.str, { sessionId, room }); } catch {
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
 * Client side of the E2EE handshake (the mobile app always uses this one).
 * `hostPub` is the pinned host identity from the invite; a mismatch is a hard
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
  const clientNonce = b64urlEncode(randomBytes(32));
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
  const transcriptHash = hashTranscript(utf8Encode(transcript));
  if (typeof challenge.sig !== 'string') throw new HandshakeError('BAD_SIG', 'missing host signature');
  let hostSig;
  try { hostSig = b64urlDecode(challenge.sig); } catch { throw new HandshakeError('BAD_SIG', 'invalid host signature'); }
  if (hostSig.length !== 64 || !verifyWithPublicKey(expectedHostKey, transcriptHash, hostSig)) {
    throw new HandshakeError('BAD_SIG', 'host signature verification failed');
  }
  const shared = ecdhSharedSecret(ephemeral.privateKey, hostEphKey);
  const keys = deriveSessionKeys({ shared, room, clientNonce, hostNonce: hostNonceField.str });

  const clientSig = signWithIdentity(identity.privateKey, transcriptHash);
  const authMsg = { t: 'auth', v: 1, clientPub, sig: b64urlEncode(clientSig) };
  if (pskRaw) authMsg.proof = b64urlEncode(computeProof(pskRaw, transcriptHash));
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
    identity,
  };
}

/** 主机公钥的人类可读指纹：SHA-256(SPKI DER) 前 8 字节，十六进制四组，便于与主机端核对。 */
export function publicKeyFingerprint(hostPubB64) {
  publicKeyFromB64(hostPubB64); // validates the SPKI DER encoding
  const digest = sha256(b64urlDecode(hostPubB64)).slice(0, 8);
  const hex = bytesToHex(digest).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

export default {
  encodeInvite,
  decodeInvite,
  generateIdentity,
  performHostHandshake,
  performClientHandshake,
  encodeFrame,
  decodeFrame,
  setRandomSource,
};
