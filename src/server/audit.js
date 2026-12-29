/**
 * Server-side audit helpers.
 *
 * `AUDIT_TYPES` is the canonical list of audit event types emitted by the
 * server, tools, memory and remote layers. Server code records lifecycle
 * events through `writeAudit`; reads go through `queryAudit`, which stays
 * compatible with older MemoryStore instances that lack filter parameters.
 */

export const AUDIT_TYPES = Object.freeze([
  'run_start',
  'run_end',
  'tool_call',
  'approval_decision',
  'watchdog_stop',
  'task_started',
  'task_finished',
  'memory_proposed',
  'memory_approved',
  'memory_rejected',
  'session_created',
  'session_deleted',
  'remote_connect',
  'remote_auth_failure',
  'remote_disconnect',
]);

/** Best-effort audit write; never throws into request handlers. */
export function writeAudit(memory, { type, sessionId = null, data = null } = {}) {
  if (!memory || typeof memory.audit !== 'function' || !type) return false;
  try {
    memory.audit({ sessionId: sessionId ?? null, type: String(type), data: data ?? null });
    return true;
  } catch {
    return false;
  }
}

/** Normalize a `type` query value (string, repeated params, or comma list) into an array or null. */
export function normalizeAuditTypes(type) {
  if (type === null || type === undefined || type === '') return null;
  const list = Array.isArray(type) ? type : [type];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(',')) {
      const t = part.trim();
      if (t && !out.includes(t)) out.push(t);
    }
  }
  return out.length ? out : null;
}

function matchesAuditFilters(entry, { sid, typeList, sinceStr }) {
  if (!entry || typeof entry !== 'object') return false;
  if (sid && entry.sessionId !== sid) return false;
  if (typeList && !typeList.includes(entry.type)) return false;
  if (sinceStr) {
    const rowTs = Date.parse(entry.createdAt);
    const sinceTs = Date.parse(sinceStr);
    if (Number.isFinite(rowTs) && Number.isFinite(sinceTs)) {
      if (rowTs < sinceTs) return false;
    } else if (String(entry.createdAt || '') < sinceStr) {
      return false;
    }
  }
  return true;
}

/**
 * Query audit entries with type/since/sessionId filters and offset/limit.
 * Uses the extended MemoryStore API when `getAuditCount` exists; otherwise
 * fetches a large batch and filters/pages in memory.
 * @returns {{entries: object[], total: number}}
 */
export function queryAudit(memory, { limit = 100, sessionId = null, type = null, since = null, offset = 0 } = {}) {
  const max = Math.max(0, Math.trunc(Number(limit)) || 0);
  const skip = Math.max(0, Math.trunc(Number(offset)) || 0);
  const sid = sessionId ? String(sessionId) : null;
  const typeList = normalizeAuditTypes(type);
  const sinceStr = typeof since === 'string' && since.trim() ? since.trim() : null;
  if (!memory || typeof memory.listAudit !== 'function') return { entries: [], total: 0 };

  if (typeof memory.getAuditCount === 'function') {
    try {
      const entries = max === 0
        ? []
        : (memory.listAudit({ limit: max, sessionId: sid, type: typeList, since: sinceStr, offset: skip }) || []);
      const list = Array.isArray(entries) ? entries : [];
      let total = skip + list.length;
      try {
        const counted = Number(memory.getAuditCount({ sessionId: sid, type: typeList, since: sinceStr }));
        if (Number.isFinite(counted) && counted >= 0) total = counted;
      } catch {
        /* keep fallback total */
      }
      return { entries: list, total };
    } catch {
      /* fall through to the in-memory fallback */
    }
  }

  let rows = [];
  try {
    rows = memory.listAudit({ limit: 100000, ...(sid ? { sessionId: sid } : {}) }) || [];
  } catch {
    try { rows = memory.listAudit({}) || []; } catch { rows = []; }
  }
  if (!Array.isArray(rows)) rows = [];
  const filtered = rows.filter((entry) => matchesAuditFilters(entry, { sid, typeList, sinceStr }));
  const entries = max === 0 ? [] : filtered.slice(skip, skip + max);
  return { entries, total: filtered.length };
}

/** Fetch all audit entries (bounded), newest first, for aggregation. */
export function fetchAllAudit(memory, { cap = 100000, pageSize = 500 } = {}) {
  if (!memory || typeof memory.listAudit !== 'function') return [];
  if (typeof memory.getAuditCount === 'function') {
    let total = 0;
    try {
      total = Number(memory.getAuditCount({})) || 0;
    } catch {
      total = 0;
    }
    const max = Math.min(cap, Math.max(total, pageSize));
    const all = [];
    let prevFirst = null;
    for (let offset = 0; offset < max && offset < cap; offset += pageSize) {
      let page;
      try {
        page = memory.listAudit({ limit: pageSize, offset, sessionId: null, type: null, since: null });
      } catch {
        break;
      }
      if (!Array.isArray(page) || page.length === 0) break;
      const firstKey = JSON.stringify(page[0]);
      if (prevFirst !== null && firstKey === prevFirst) break; // offset ignored by an older store
      prevFirst = firstKey;
      all.push(...page);
      if (page.length < pageSize) break;
    }
    return all.slice(0, cap);
  }
  try {
    const rows = memory.listAudit({ limit: cap });
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** Summarize audit entries into { total, byType }. */
export function summarizeAudit(entries) {
  const byType = {};
  let total = 0;
  if (!Array.isArray(entries)) return { total: 0, byType };
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const type = String(entry.type || 'unknown');
    byType[type] = (byType[type] || 0) + 1;
    total += 1;
  }
  return { total, byType };
}
