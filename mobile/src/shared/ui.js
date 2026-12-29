/**
 * 轻量 UI 辅助：原生标题栏/TabBar 主题同步、格式化工具。
 * 所有 uni 调用都做了存在性与 try/catch 防护，便于在 Node 测试环境或非 tab 页面复用。
 */

export const THEME = Object.freeze({
  dark: { bg: '#0b1220', surface: '#131c2e', text: '#e6edf7', muted: '#8fa3bf', accent: '#4f8cff', border: '#24324d' },
  light: { bg: '#f4f6fa', surface: '#ffffff', text: '#1c2a3d', muted: '#5b6b82', accent: '#2f6fe4', border: '#d6dfec' },
});

export function themeColors(name) {
  return THEME[name === 'light' ? 'light' : 'dark'];
}

function callUni(fn) {
  try {
    const u = typeof globalThis !== 'undefined' ? globalThis.uni : undefined;
    if (u) fn(u);
  } catch { /* 忽略：部分平台不支持或页面未激活 */ }
}

/** 同步原生导航栏与（可选的）tabBar 颜色。isTab=false 时只改导航栏。 */
export function syncChrome(theme, isTab = true) {
  const c = themeColors(theme);
  const front = theme === 'light' ? '#000000' : '#ffffff';
  callUni((u) => {
    if (typeof u.setNavigationBarColor === 'function') {
      u.setNavigationBarColor({ frontColor: front, backgroundColor: c.bg, fail: () => {} });
    }
    if (isTab && typeof u.setTabBarStyle === 'function') {
      u.setTabBarStyle({
        color: c.muted,
        selectedColor: c.accent,
        backgroundColor: c.surface,
        borderStyle: theme === 'light' ? 'black' : 'white',
        fail: () => {},
      });
    }
  });
}

export function setTitle(title) {
  callUni((u) => {
    if (typeof u.setNavigationBarTitle === 'function') {
      u.setNavigationBarTitle({ title: String(title || ''), fail: () => {} });
    }
  });
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

export function fmtTime(value) {
  if (value === null || value === undefined || value === '') return '';
  const d = value instanceof Date ? value : new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(d.getTime())) return String(value);
  const now = new Date();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return hm;
  const sameYear = d.getFullYear() === now.getFullYear();
  return sameYear ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}` : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

export function fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const m = Math.floor(n / 60_000);
  const s = Math.round((n % 60_000) / 1000);
  return `${m}m${s}s`;
}

export function fmtNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (Math.abs(v) >= 10_000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

export function prettyJSON(value, maxLen = 4000) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = '';
  if (text.length > maxLen) return `${text.slice(0, maxLen)}\n… (${text.length - maxLen} 字符已截断)`;
  return text;
}

export function shortText(value, max = 80) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export const RUN_STATUS_LABEL = Object.freeze({
  running: '运行中',
  done: '已完成',
  error: '出错',
  cancelled: '已取消',
  interrupted: '已中断',
});

export const TASK_STATUS_LABEL = Object.freeze({
  pending: '待处理',
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  stalled: '停滞',
  blocked: '阻塞',
});

export const JOB_STATUS_LABEL = Object.freeze({
  running: '运行中',
  queued: '排队中',
  pending: '等待中',
  completed: '已完成',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  killed: '已终止',
  timeout: '超时',
});

export function labelOf(map, key) {
  return map[key] || (key ? String(key) : '未知');
}

export const MEMORY_KIND_LABEL = Object.freeze({
  fact: '事实',
  preference: '偏好',
  skill: '技能',
  episode: '经历',
  insight: '洞察',
  decision: '决策',
  profile: '档案',
});

export const RISK_LABEL = Object.freeze({
  read: '只读',
  write: '写入',
  exec: '执行',
  network: '网络',
  privacy: '隐私',
});

export function riskTone(risk) {
  if (risk === 'read') return 'ok';
  if (risk === 'write') return 'warn';
  if (risk === 'exec') return 'danger';
  if (risk === 'privacy') return 'danger';
  if (risk === 'network') return 'accent';
  return 'muted';
}

/** 风险等级的中文标签（read → 只读、write → 写入…），未知等级原样返回。 */
export function riskLabel(risk) {
  return labelOf(RISK_LABEL, risk);
}

export function statusTone(status) {
  if (['done', 'completed', 'ok', 'success', 'approved', 'ready'].includes(status)) return 'ok';
  if (['running', 'pending', 'queued', 'proposed', 'handshaking', 'connecting'].includes(status)) return 'accent';
  if (['error', 'failed', 'stalled', 'rejected', 'blocked'].includes(status)) return 'danger';
  if (['cancelled', 'interrupted', 'timeout', 'killed'].includes(status)) return 'muted';
  return 'muted';
}
