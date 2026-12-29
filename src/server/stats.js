/**
 * In-memory run / token / approval counters plus the `/api/stats` aggregation.
 *
 * Runs, tokens and approval decisions are tracked per server process as runs
 * start and finish. Tasks, memories, sessions and tool calls are aggregated
 * from the persistent MemoryStore (tool calls from `tool_call` audit entries).
 */
import { fetchAllAudit } from './audit.js';
import { VERSION } from '../config.js';

function nonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

/** Normalize provider/agent usage shapes into { input, output, total }. */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = nonNegInt(usage.inputTokens ?? usage.input_tokens ?? usage.input ?? usage.promptTokens ?? usage.prompt_tokens) ?? 0;
  const output = nonNegInt(usage.outputTokens ?? usage.output_tokens ?? usage.output ?? usage.completionTokens ?? usage.completion_tokens) ?? 0;
  const totalRaw = nonNegInt(usage.totalTokens ?? usage.total_tokens ?? usage.total);
  const total = totalRaw === null ? input + output : totalRaw;
  return { input, output, total };
}

export class StatsTracker {
  constructor() {
    this.startedAt = Date.now();
    this.started = 0;
    this.active = new Map(); // runId -> { startedAt, usage, kind }
    this.finished = new Set();
    this.completed = 0;
    this.failed = 0;
    this.cancelled = 0;
    this.tokens = { input: 0, output: 0, total: 0 };
    this.approvals = { total: 0, allowed: 0, denied: 0 };
  }

  startRun(runId, meta = {}) {
    if (!runId || this.active.has(runId) || this.finished.has(runId)) return;
    this.active.set(runId, { startedAt: Date.now(), usage: null, ...meta });
    this.started += 1;
  }

  noteUsage(runId, usage) {
    const u = normalizeUsage(usage);
    if (!u) return;
    const record = this.active.get(runId);
    if (record) record.usage = u;
  }

  finishRun(runId, status, { usage = null } = {}) {
    const key = runId || `anon-${Math.random().toString(36).slice(2)}`;
    if (this.finished.has(key)) return;
    const record = this.active.get(key);
    const u = normalizeUsage(usage) || record?.usage || null;
    if (u) {
      this.tokens.input += u.input;
      this.tokens.output += u.output;
      this.tokens.total += u.total;
    }
    this.active.delete(key);
    this.finished.add(key);
    if (this.finished.size > 2000) {
      const oldest = this.finished.values().next().value;
      this.finished.delete(oldest);
    }
    const s = String(status || '').toLowerCase();
    if (s === 'completed' || s === 'success' || s === 'done') this.completed += 1;
    else if (s === 'cancelled' || s === 'canceled' || s === 'aborted') this.cancelled += 1;
    else this.failed += 1;
  }

  recordApproval(decision) {
    this.approvals.total += 1;
    const d = String(decision ?? '').toLowerCase();
    if (d === 'approve' || d === 'approved' || d === 'allow' || decision === true) this.approvals.allowed += 1;
    else this.approvals.denied += 1;
  }

  snapshotRuns() {
    const finished = this.completed + this.failed + this.cancelled;
    return {
      total: this.started,
      active: this.active.size,
      completed: this.completed,
      failed: this.failed,
      cancelled: this.cancelled,
      successRate: finished > 0 ? this.completed / finished : 0,
    };
  }

  snapshotTokens() {
    return { input: this.tokens.input, output: this.tokens.output, total: this.tokens.total };
  }

  snapshotApprovals() {
    return { total: this.approvals.total, allowed: this.approvals.allowed, denied: this.approvals.denied };
  }
}

/** Build the `/api/stats` payload from the in-memory tracker + MemoryStore. */
export function buildStats({ tracker, memory, version = VERSION, now = () => Date.now() }) {
  const current = now();
  const safe = (fn, fallback) => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };

  const entries = safe(() => fetchAllAudit(memory), []);
  const auditList = Array.isArray(entries) ? entries : [];
  const auditByType = {};
  const toolByName = {};
  const toolFailuresByName = {};
  let toolCalls = 0;
  let toolFailures = 0;
  for (const entry of auditList) {
    if (!entry || typeof entry !== 'object') continue;
    const type = String(entry.type || 'unknown');
    auditByType[type] = (auditByType[type] || 0) + 1;
    if (type === 'tool_call') {
      const name = entry.data && typeof entry.data.name === 'string' && entry.data.name
        ? entry.data.name
        : 'unknown';
      toolCalls += 1;
      toolByName[name] = (toolByName[name] || 0) + 1;
      if (entry.data && entry.data.ok === false) {
        toolFailures += 1;
        toolFailuresByName[name] = (toolFailuresByName[name] || 0) + 1;
      }
    }
  }

  const tasksList = safe(() => (typeof memory?.listTasks === 'function' ? memory.listTasks({ limit: 100000 }) : []), []);
  const tasks = Array.isArray(tasksList) ? tasksList : [];
  const byStatus = {};
  for (const task of tasks) {
    const status = String(task?.status || 'unknown');
    byStatus[status] = (byStatus[status] || 0) + 1;
  }

  const memoryStats = safe(
    () => (typeof memory?.memoryStats === 'function' ? memory.memoryStats() : null),
    null,
  ) || { total: 0, byKind: {}, pending: 0 };

  const sessions = safe(
    () => (typeof memory?.listSessions === 'function' ? memory.listSessions({ limit: 100000 }) : []),
    [],
  );

  const runs = tracker.snapshotRuns();
  const tokens = tracker.snapshotTokens();
  const approvals = tracker.snapshotApprovals();
  const uptimeSec = Math.max(0, Math.floor((current - tracker.startedAt) / 1000));

  return {
    generatedAt: new Date(current).toISOString(),
    runs,
    tokens,
    tasks: {
      total: tasks.length,
      byStatus,
      completed: byStatus.completed || 0,
      running: byStatus.running || 0,
      failed: byStatus.failed || 0,
      cancelled: byStatus.cancelled || 0,
      unverified: byStatus.unverified || 0,
      stalled: byStatus.stalled || 0,
    },
    tools: {
      calls: toolCalls,
      failures: toolFailures,
      byName: toolByName,
      failuresByName: toolFailuresByName,
    },
    approvals,
    memory: memoryStats,
    audit: {
      total: auditList.length,
      byType: auditByType,
    },
    sessions: {
      total: Array.isArray(sessions) ? sessions.length : 0,
    },
    uptimeSec,
    version,
  };
}
