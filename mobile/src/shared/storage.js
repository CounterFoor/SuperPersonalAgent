/**
 * 本地存储封装（设备密钥、配对信息、主题、待处理邀请）。
 * 优先使用 uni.setStorageSync（App/鸿蒙/小程序/H5 都能用），
 * 在没有 uni 的环境（Node 单测、SSR）退化为内存 Map，绝不写入磁盘敏感位置。
 *
 * 安全约定：
 *  - 私钥只存本机存储，绝不出现在界面、日志或分享链接中；
 *  - pinnedHostPub 与邀请中的 hostPub 必须一致，配对后以本机固定值为准；
 *  - 换一台主机（hostPub 或 room 不同）必须生成新的设备密钥。
 */
import { validateInvite, generateIdentity, resolveIdentity, RemoteError } from './protocol.js';

export const STORAGE_KEYS = Object.freeze({
  pairing: 'spa.pairing.v1',
  theme: 'spa.settings.theme.v1',
  pendingInvite: 'spa.pending.invite.v1',
});

const memoryStore = new Map();

function uniStorage() {
  try {
    if (typeof uni !== 'undefined' && uni && typeof uni.getStorageSync === 'function') return uni;
  } catch { /* ignore */ }
  return null;
}

export function readRaw(key) {
  const u = uniStorage();
  if (u) {
    try {
      const v = u.getStorageSync(key);
      return v === '' || v === undefined || v === null ? null : v;
    } catch { return null; }
  }
  return memoryStore.has(key) ? memoryStore.get(key) : null;
}

export function writeRaw(key, value) {
  const u = uniStorage();
  if (u) {
    try { u.setStorageSync(key, value); return; } catch { /* 退化为内存 */ }
  }
  memoryStore.set(key, value);
}

export function removeRaw(key) {
  const u = uniStorage();
  if (u) {
    try { u.removeStorageSync(key); } catch { /* ignore */ }
  }
  memoryStore.delete(key);
}

/** 清空内存兜底存储（仅测试用）。 */
export function _resetMemoryStorage() {
  memoryStore.clear();
}

/**
 * 读取已保存的配对信息。损坏/被篡改（如 hostPub 被改）返回 null。
 * @returns {{v:number,invite:object,identity:{privateKeyB64:string,publicKeyB64:string},pinnedHostPub:string,pairedAt:string,label:string}|null}
 */
export function loadPairing() {
  const raw = readRaw(STORAGE_KEYS.pairing);
  if (!raw) return null;
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  try {
    const invite = validateInvite(obj.invite);
    if (obj.pinnedHostPub !== invite.hostPub) return null;
    const identity = resolveIdentity(obj.identity);
    return {
      v: 1,
      invite,
      identity: { privateKeyB64: identity.privateKeyB64, publicKeyB64: identity.publicKeyB64 },
      pinnedHostPub: obj.pinnedHostPub,
      pairedAt: typeof obj.pairedAt === 'string' ? obj.pairedAt : new Date().toISOString(),
      label: typeof obj.label === 'string' ? obj.label : '',
    };
  } catch {
    return null;
  }
}

/**
 * 准备一次配对：若本机已有同一主机的配对（同 pinnedHostPub 且同 room），
 * 复用原有设备密钥（主机可能已把它记为已授权设备，可免 psk 重连）；
 * 否则生成新的 P-256 设备身份密钥。
 * @param {object} invite 已校验的邀请
 * @returns {{pairing:object, isNewIdentity:boolean, isNewHost:boolean}}
 */
export function preparePairing(invite) {
  const valid = validateInvite(invite);
  const existing = loadPairing();
  const sameHost = Boolean(existing && existing.pinnedHostPub === valid.hostPub && existing.invite.room === valid.room);
  let identity;
  if (sameHost) {
    identity = resolveIdentity(existing.identity);
  } else {
    const fresh = generateIdentity();
    identity = { privateKeyB64: fresh.privateKeyB64, publicKeyB64: fresh.publicKeyB64 };
  }
  const pairing = {
    v: 1,
    invite: valid,
    identity: { privateKeyB64: identity.privateKeyB64, publicKeyB64: identity.publicKeyB64 },
    pinnedHostPub: valid.hostPub,
    pairedAt: new Date().toISOString(),
    label: sameHost && existing ? existing.label : '',
  };
  return { pairing, isNewIdentity: !sameHost, isNewHost: !sameHost };
}

/** 持久化配对（固定 hostPub）。 */
export function savePairing(pairing) {
  if (!pairing || !pairing.invite || !pairing.identity) throw new RemoteError('BAD_PAIRING', '配对信息不完整');
  const invite = validateInvite(pairing.invite);
  const identity = resolveIdentity(pairing.identity);
  const record = {
    v: 1,
    invite,
    identity: { privateKeyB64: identity.privateKeyB64, publicKeyB64: identity.publicKeyB64 },
    pinnedHostPub: invite.hostPub,
    pairedAt: pairing.pairedAt || new Date().toISOString(),
    label: typeof pairing.label === 'string' ? pairing.label : '',
  };
  writeRaw(STORAGE_KEYS.pairing, JSON.stringify(record));
  return record;
}

/** 解除配对：删除设备密钥与固定主机信息。 */
export function clearPairing() {
  removeRaw(STORAGE_KEYS.pairing);
}

/** 读取主题：'dark' | 'light'，默认深色。 */
export function loadTheme() {
  const t = readRaw(STORAGE_KEYS.theme);
  return t === 'light' ? 'light' : 'dark';
}

export function saveTheme(theme) {
  writeRaw(STORAGE_KEYS.theme, theme === 'light' ? 'light' : 'dark');
}

/** 深链打开时若尚未配对，先暂存邀请文本，配对页读取。 */
export function savePendingInvite(text) {
  writeRaw(STORAGE_KEYS.pendingInvite, String(text || ''));
}

export function loadPendingInvite() {
  const v = readRaw(STORAGE_KEYS.pendingInvite);
  return typeof v === 'string' && v ? v : null;
}

export function clearPendingInvite() {
  removeRaw(STORAGE_KEYS.pendingInvite);
}
