/**
 * 深链 / 邀请码解析。
 * 支持：
 *  - 裸邀请码：base64url(JSON)
 *  - 协议 URL：spa://pair?d=<邀请码>（App 冷/热启动）
 *  - 网页 URL：https://host/m/#pair=<邀请码> 或 https://host/m/?d=<邀请码>
 *  - 站内路由：/#/pages/pair/pair?d=<邀请码>
 *  - 完整 URL 文本 / 含 "#pair=" 的 URL 片段
 *  - 用户粘贴带空白的文本（自动去掉首尾空白与换行）
 */
import { extractPairPayload, decodeInvite } from './protocol.js';

function tryDecodePayload(payload) {
  if (typeof payload !== 'string' || !payload) return null;
  const candidates = [payload];
  if (payload.includes('%')) {
    try { candidates.push(decodeURIComponent(payload)); } catch { /* 非法编码忽略 */ }
  }
  for (const raw of candidates) {
    try {
      return decodeInvite(raw.trim());
    } catch { /* 继续尝试下一种形态 */ }
  }
  return null;
}

/**
 * 从一段文本 / URL 中解析邀请。解析失败返回 null（不会抛出）。
 * @param {string} input
 * @returns {object|null} 规范化邀请 {v, room, psk?, relayUrl?, directUrl?, hostPub}
 */
export function parseInviteFromText(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (!text) return null;

  // 1) 整段文本就是邀请码
  const direct = tryDecodePayload(text);
  if (direct) return direct;

  // 2) 交给协议层的 URL 抽取器（覆盖 spa://pair?d=、#pair=、?d=、#/pages/...?d=）
  const extracted = extractPairPayload(text);
  if (extracted) {
    const inv = tryDecodePayload(extracted);
    if (inv) return inv;
  }

  // 3) 文本里嵌着 URL 或片段：按空白切分逐个尝试
  for (const token of text.split(/\s+/)) {
    if (!token) continue;
    const p = extractPairPayload(token);
    if (p) {
      const inv = tryDecodePayload(p);
      if (inv) return inv;
    }
  }
  return null;
}

/**
 * H5 启动时从 location.href 解析邀请。
 * @param {object} [locationLike] 默认 globalThis.location
 */
export function inviteFromLocation(locationLike) {
  const loc = locationLike || (typeof globalThis !== 'undefined' ? globalThis.location : null);
  if (!loc) return null;
  const parts = [];
  if (typeof loc.href === 'string') parts.push(loc.href);
  if (typeof loc.search === 'string' && loc.search) parts.push(loc.search);
  if (typeof loc.hash === 'string' && loc.hash) parts.push(loc.hash);
  for (const part of parts) {
    const inv = parseInviteFromText(part);
    if (inv) return inv;
  }
  return null;
}

/**
 * App 启动参数（onLaunch/onShow options）解析邀请。
 * uni-app App 端 spa://pair?d=xxx 会得到 { path:'pair', query:{ d:'xxx' } }。
 */
export function inviteFromLaunchOptions(options) {
  if (!options || typeof options !== 'object') return null;
  const q = options.query;
  if (q && typeof q === 'object') {
    for (const key of ['d', 'pair', 'invite', 'url', 'q']) {
      const v = q[key];
      if (typeof v === 'string' && v) {
        const inv = parseInviteFromText(v);
        if (inv) return inv;
      }
    }
  }
  if (typeof options.path === 'string') {
    const inv = parseInviteFromText(options.path);
    if (inv) return inv;
  }
  if (typeof options.rawData === 'string') {
    const inv = parseInviteFromText(options.rawData);
    if (inv) return inv;
  }
  return null;
}

/** 给用户展示的邀请信息摘要（不显示 psk）。 */
export function describeInvite(invite) {
  if (!invite) return '';
  return `${invite.room.slice(0, 6)}… · ${invite.directUrl ? '直连' : '中转'}`;
}
