import { randomUUID } from 'node:crypto';

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  maxThreads: 50,
  maxEventsPerThread: 200,
  allowSlowPath: true,
});

const VALID_MODES = new Set(['fast', 'slow', 'both']);
const VALID_ACTIONS = new Set(['notify', 'run_agent']);

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function clampInt(value, fallback, min, max) {
  const n = toInt(value, fallback);
  return Math.max(min, Math.min(max, n));
}

function validationError(message, code = 'VALIDATION_ERROR') {
  const err = new Error(message);
  err.status = 400;
  err.code = code;
  return err;
}

function notFoundError(message, code = 'NOT_FOUND') {
  const err = new Error(message);
  err.status = 404;
  err.code = code;
  return err;
}

function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value === undefined ? null : value);
  } catch {
    return null;
  }
}

/** Normalize a full config or the `triggers` section into the engine's settings. */
export function triggersConfig(config = {}) {
  const raw = config && typeof config === 'object' ? config : {};
  const section = raw.triggers && typeof raw.triggers === 'object' ? raw.triggers : raw;
  const out = {
    enabled: section.enabled === undefined ? DEFAULT_CONFIG.enabled : Boolean(section.enabled),
    maxThreads: clampInt(section.maxThreads, DEFAULT_CONFIG.maxThreads, 1, 1000),
    maxEventsPerThread: clampInt(section.maxEventsPerThread, DEFAULT_CONFIG.maxEventsPerThread, 1, 100000),
    allowSlowPath: section.allowSlowPath === undefined
      ? DEFAULT_CONFIG.allowSlowPath
      : Boolean(section.allowSlowPath),
  };
  return out;
}

/** Match an event payload against a trigger pattern / subscription filter. */
export function matchesPattern(pattern, payload) {
  if (pattern === null || pattern === undefined || pattern === '') return true;

  if (typeof pattern === 'string') {
    if (typeof payload === 'string') return payload.includes(pattern);
    const serialized = safeJson(payload);
    return serialized !== null && serialized.includes(pattern);
  }

  if (Array.isArray(pattern)) {
    if (!Array.isArray(payload)) return false;
    if (pattern.length === 0) return true;
    return pattern.every((expected) => payload.some((item) => matchesPattern(expected, item)));
  }

  if (typeof pattern === 'object') {
    const keys = Object.keys(pattern);
    if (keys.length === 0) return true;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
    return keys.every((key) => matchesPattern(pattern[key], payload[key]));
  }

  // Primitive (number, boolean, null): strict equality.
  return payload === pattern;
}

/** Render a trigger prompt template from the thread, event and trigger. */
export function renderPrompt(template, { thread = null, event = null, trigger = null } = {}) {
  const text = typeof template === 'string' ? template : '';
  const payload = event && event.payload !== undefined ? event.payload : {};
  const payloadText = typeof payload === 'string' ? payload : (safeJson(payload) ?? '{}');
  const values = {
    payload: payloadText,
    type: event && event.type !== undefined && event.type !== null ? String(event.type) : '',
    thread: thread && thread.name !== undefined && thread.name !== null ? String(thread.name) : '',
    source: event && event.source !== undefined && event.source !== null ? String(event.source) : '',
  };
  void trigger;
  return text.replace(/\{\{\s*(payload|type|thread|source)\s*\}\}/g, (_, key) => values[key]);
}

/** Validate and normalize a pattern/filter value (object or JSON string) to its parsed form. */
function normalizePatternValue(value, fieldName = 'pattern') {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      throw validationError(`${fieldName} must be valid JSON`);
    }
  }
  if (typeof value === 'object' || typeof value === 'number' || typeof value === 'boolean') {
    if (safeJson(value) === null) throw validationError(`${fieldName} is not JSON serializable`);
    return value;
  }
  throw validationError(`${fieldName} must be an object or JSON string`);
}

export class TriggerEngine {
  constructor({ memory, config = {}, audit = null, onSlowPath = null, now = () => new Date() } = {}) {
    if (!memory || !memory.db) {
      throw new Error('TriggerEngine requires an initialized MemoryStore (memory.db)');
    }
    this.memory = memory;
    this.db = memory.db;
    this.config = triggersConfig(config);
    this.auditFn = typeof audit === 'function' ? audit : null;
    this.onSlowPath = typeof onSlowPath === 'function' ? onSlowPath : null;
    this.now = typeof now === 'function' ? now : () => new Date();
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
    } catch {
      // Connection-level pragma; ignore when unavailable.
    }
    this.ensureTables();
  }

  _ts() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  }

  ensureTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        sessionId TEXT,
        mode TEXT NOT NULL DEFAULT 'fast',
        filter TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_subscriptions_thread ON subscriptions(threadId);
      CREATE TABLE IF NOT EXISTS triggers (
        id TEXT PRIMARY KEY,
        threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        eventType TEXT NOT NULL DEFAULT 'message',
        pattern TEXT,
        action TEXT NOT NULL DEFAULT 'notify',
        prompt TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        lastFiredAt TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_triggers_thread ON triggers(threadId);
      CREATE TABLE IF NOT EXISTS thread_events (
        id TEXT PRIMARY KEY,
        threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        payload TEXT,
        source TEXT,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thread_events_thread ON thread_events(threadId);
      CREATE TABLE IF NOT EXISTS trigger_dispatches (
        id TEXT PRIMARY KEY,
        triggerId TEXT,
        threadId TEXT,
        eventId TEXT,
        path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        detail TEXT,
        createdAt TEXT NOT NULL,
        finishedAt TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_trigger_dispatches_trigger ON trigger_dispatches(triggerId);
      CREATE INDEX IF NOT EXISTS idx_trigger_dispatches_thread ON trigger_dispatches(threadId);
    `);
  }

  // --- Mapping -------------------------------------------------------------

  _mapThread(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? '',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  _mapSubscription(row) {
    if (!row) return null;
    return {
      id: row.id,
      threadId: row.threadId,
      sessionId: row.sessionId ?? null,
      mode: VALID_MODES.has(row.mode) ? row.mode : 'fast',
      filter: parseJson(row.filter, null),
      enabled: Boolean(row.enabled),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  _mapTrigger(row) {
    if (!row) return null;
    return {
      id: row.id,
      threadId: row.threadId,
      name: row.name,
      eventType: row.eventType || 'message',
      pattern: parseJson(row.pattern, null),
      action: VALID_ACTIONS.has(row.action) ? row.action : 'notify',
      prompt: row.prompt ?? '',
      enabled: Boolean(row.enabled),
      lastFiredAt: row.lastFiredAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  _mapEvent(row) {
    if (!row) return null;
    return {
      id: row.id,
      threadId: row.threadId,
      type: row.type,
      payload: parseJson(row.payload, {}),
      source: row.source ?? 'api',
      createdAt: row.createdAt,
    };
  }

  _mapDispatch(row) {
    if (!row) return null;
    return {
      id: row.id,
      triggerId: row.triggerId ?? null,
      threadId: row.threadId ?? null,
      eventId: row.eventId ?? null,
      path: row.path,
      status: row.status,
      detail: parseJson(row.detail, null),
      createdAt: row.createdAt,
      finishedAt: row.finishedAt ?? null,
    };
  }

  _audit(type, data) {
    try {
      if (this.auditFn) {
        this.auditFn({ type, data });
      } else if (this.memory && typeof this.memory.audit === 'function') {
        this.memory.audit({ type, data });
      }
    } catch {
      // Audit failure must not break event routing.
    }
  }

  // --- Threads -------------------------------------------------------------

  listThreads() {
    return this.db.prepare('SELECT * FROM threads ORDER BY createdAt ASC, id ASC').all().map((r) => this._mapThread(r));
  }

  getThread(id) {
    if (typeof id !== 'string' || !id) return null;
    return this._mapThread(this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id));
  }

  getThreadDetail(id) {
    const thread = this.getThread(id);
    if (!thread) return null;
    return {
      ...thread,
      subscriptions: this.listSubscriptions({ threadId: id }),
      triggers: this.listTriggers({ threadId: id }),
      events: this.listEvents(id, { limit: 50 }),
    };
  }

  createThread({ name, description = '' } = {}) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) throw validationError('Thread name is required');
    const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM threads').get();
    const count = Number(countRow?.n) || 0;
    if (count >= this.config.maxThreads) {
      const err = validationError(`Maximum number of threads (${this.config.maxThreads}) reached`, 'THREAD_LIMIT');
      err.status = 400;
      throw err;
    }
    const id = randomUUID();
    const ts = this._ts();
    const desc = description === null || description === undefined ? '' : String(description);
    this.db.prepare('INSERT INTO threads (id, name, description, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .run(id, cleanName, desc, ts, ts);
    return this.getThread(id);
  }

  updateThread(id, patch = {}) {
    const existing = this.getThread(id);
    if (!existing) return null;
    let name = existing.name;
    if (patch.name !== undefined) {
      const cleanName = typeof patch.name === 'string' ? patch.name.trim() : '';
      if (!cleanName) throw validationError('Thread name is required');
      name = cleanName;
    }
    const description = patch.description === undefined
      ? existing.description
      : (patch.description === null ? '' : String(patch.description));
    const ts = this._ts();
    this.db.prepare('UPDATE threads SET name = ?, description = ?, updatedAt = ? WHERE id = ?')
      .run(name, description, ts, id);
    return this.getThread(id);
  }

  deleteThread(id) {
    const existing = this.getThread(id);
    if (!existing) return false;
    // subscriptions/triggers/thread_events cascade via foreign keys; dispatches are not
    // FK-bound by schema, so remove them explicitly to avoid orphan rows.
    this.db.prepare('DELETE FROM trigger_dispatches WHERE threadId = ? OR triggerId IN (SELECT id FROM triggers WHERE threadId = ?)')
      .run(id, id);
    const info = this.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  // --- Subscriptions -------------------------------------------------------

  listSubscriptions({ threadId = null } = {}) {
    const rows = threadId
      ? this.db.prepare('SELECT * FROM subscriptions WHERE threadId = ? ORDER BY rowid ASC').all(threadId)
      : this.db.prepare('SELECT * FROM subscriptions ORDER BY rowid ASC').all();
    return rows.map((r) => this._mapSubscription(r));
  }

  getSubscription(id) {
    if (typeof id !== 'string' || !id) return null;
    return this._mapSubscription(this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id));
  }

  createSubscription({ threadId, sessionId = null, mode = 'fast', filter = null, enabled = true } = {}) {
    if (!this.getThread(threadId)) throw notFoundError(`Thread not found: ${threadId}`, 'THREAD_NOT_FOUND');
    const finalMode = mode === undefined || mode === null || mode === '' ? 'fast' : mode;
    if (!VALID_MODES.has(finalMode)) throw validationError(`Invalid subscription mode: ${finalMode}`);
    const parsedFilter = normalizePatternValue(filter, 'filter');
    const sid = sessionId === undefined || sessionId === null || sessionId === ''
      ? null
      : String(sessionId);
    const id = randomUUID();
    const ts = this._ts();
    this.db.prepare(`INSERT INTO subscriptions (id, threadId, sessionId, mode, filter, enabled, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, threadId, sid, finalMode, parsedFilter === null ? null : JSON.stringify(parsedFilter),
        enabled === undefined ? 1 : (enabled ? 1 : 0), ts, ts);
    return this.getSubscription(id);
  }

  updateSubscription(id, patch = {}) {
    const existing = this.getSubscription(id);
    if (!existing) return null;
    let mode = existing.mode;
    if (patch.mode !== undefined) {
      if (!VALID_MODES.has(patch.mode)) throw validationError(`Invalid subscription mode: ${patch.mode}`);
      mode = patch.mode;
    }
    let filter = existing.filter;
    if (patch.filter !== undefined) filter = normalizePatternValue(patch.filter, 'filter');
    let sessionId = existing.sessionId;
    if (patch.sessionId !== undefined) {
      sessionId = patch.sessionId === null || patch.sessionId === '' ? null : String(patch.sessionId);
    }
    const enabled = patch.enabled === undefined ? existing.enabled : Boolean(patch.enabled);
    const ts = this._ts();
    this.db.prepare(`UPDATE subscriptions SET sessionId = ?, mode = ?, filter = ?, enabled = ?, updatedAt = ? WHERE id = ?`)
      .run(sessionId, mode, filter === null ? null : JSON.stringify(filter), enabled ? 1 : 0, ts, id);
    return this.getSubscription(id);
  }

  deleteSubscription(id) {
    const existing = this.getSubscription(id);
    if (!existing) return false;
    const info = this.db.prepare('DELETE FROM subscriptions WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  // --- Triggers ------------------------------------------------------------

  listTriggers({ threadId = null } = {}) {
    const rows = threadId
      ? this.db.prepare('SELECT * FROM triggers WHERE threadId = ? ORDER BY rowid ASC').all(threadId)
      : this.db.prepare('SELECT * FROM triggers ORDER BY rowid ASC').all();
    return rows.map((r) => this._mapTrigger(r));
  }

  getTrigger(id) {
    if (typeof id !== 'string' || !id) return null;
    return this._mapTrigger(this.db.prepare('SELECT * FROM triggers WHERE id = ?').get(id));
  }

  createTrigger({
    threadId,
    name,
    eventType = 'message',
    pattern = null,
    action = 'notify',
    prompt = '',
    enabled = true,
  } = {}) {
    if (!this.getThread(threadId)) throw notFoundError(`Thread not found: ${threadId}`, 'THREAD_NOT_FOUND');
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) throw validationError('Trigger name is required');
    const finalAction = action === undefined || action === null || action === '' ? 'notify' : action;
    if (!VALID_ACTIONS.has(finalAction)) throw validationError(`Invalid trigger action: ${finalAction}`);
    const parsedPattern = normalizePatternValue(pattern, 'pattern');
    const finalEventType = eventType === undefined || eventType === null || eventType === ''
      ? 'message'
      : String(eventType);
    const id = randomUUID();
    const ts = this._ts();
    this.db.prepare(`INSERT INTO triggers
      (id, threadId, name, eventType, pattern, action, prompt, enabled, lastFiredAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
      .run(id, threadId, cleanName, finalEventType,
        parsedPattern === null ? null : JSON.stringify(parsedPattern),
        finalAction, prompt === undefined || prompt === null ? '' : String(prompt),
        enabled === undefined ? 1 : (enabled ? 1 : 0), ts, ts);
    return this.getTrigger(id);
  }

  updateTrigger(id, patch = {}) {
    const existing = this.getTrigger(id);
    if (!existing) return null;
    let name = existing.name;
    if (patch.name !== undefined) {
      const cleanName = typeof patch.name === 'string' ? patch.name.trim() : '';
      if (!cleanName) throw validationError('Trigger name is required');
      name = cleanName;
    }
    let action = existing.action;
    if (patch.action !== undefined) {
      if (!VALID_ACTIONS.has(patch.action)) throw validationError(`Invalid trigger action: ${patch.action}`);
      action = patch.action;
    }
    let pattern = existing.pattern;
    if (patch.pattern !== undefined) pattern = normalizePatternValue(patch.pattern, 'pattern');
    const eventType = patch.eventType === undefined
      ? existing.eventType
      : (patch.eventType === null || patch.eventType === '' ? 'message' : String(patch.eventType));
    const prompt = patch.prompt === undefined
      ? existing.prompt
      : (patch.prompt === null ? '' : String(patch.prompt));
    const enabled = patch.enabled === undefined ? existing.enabled : Boolean(patch.enabled);
    const ts = this._ts();
    this.db.prepare(`UPDATE triggers SET name = ?, eventType = ?, pattern = ?, action = ?, prompt = ?, enabled = ?, updatedAt = ? WHERE id = ?`)
      .run(name, eventType, pattern === null ? null : JSON.stringify(pattern), action, prompt,
        enabled ? 1 : 0, ts, id);
    return this.getTrigger(id);
  }

  deleteTrigger(id) {
    const existing = this.getTrigger(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM trigger_dispatches WHERE triggerId = ?').run(id);
    const info = this.db.prepare('DELETE FROM triggers WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  // --- Events / dispatches -------------------------------------------------

  listEvents(threadId, { limit = 50 } = {}) {
    const max = Math.max(0, Math.min(1000, toInt(limit, 50)));
    if (!max) return [];
    return this.db.prepare('SELECT * FROM thread_events WHERE threadId = ? ORDER BY rowid DESC LIMIT ?')
      .all(threadId, max)
      .map((r) => this._mapEvent(r));
  }

  listDispatches({ triggerId = null, threadId = null, limit = 50 } = {}) {
    const max = Math.max(0, Math.min(1000, toInt(limit, 50)));
    if (!max) return [];
    const clauses = [];
    const params = [];
    if (triggerId !== null && triggerId !== undefined && triggerId !== '') {
      clauses.push('triggerId = ?');
      params.push(String(triggerId));
    }
    if (threadId !== null && threadId !== undefined && threadId !== '') {
      clauses.push('threadId = ?');
      params.push(String(threadId));
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return this.db.prepare(`SELECT * FROM trigger_dispatches ${where} ORDER BY rowid DESC LIMIT ?`)
      .all(...params, max)
      .map((r) => this._mapDispatch(r));
  }

  _getDispatch(id) {
    return this._mapDispatch(this.db.prepare('SELECT * FROM trigger_dispatches WHERE id = ?').get(id));
  }

  _createDispatch({ triggerId = null, threadId, eventId, path, status, detail, createdAt, finishedAt = null }) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO trigger_dispatches
      (id, triggerId, threadId, eventId, path, status, detail, createdAt, finishedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, triggerId, threadId, eventId, path, status,
        detail === undefined || detail === null ? null : JSON.stringify(detail),
        createdAt, finishedAt);
    return this._getDispatch(id);
  }

  _trimEvents(threadId) {
    const max = this.config.maxEventsPerThread;
    this.db.prepare(`DELETE FROM thread_events WHERE threadId = ? AND rowid NOT IN (
      SELECT rowid FROM thread_events WHERE threadId = ? ORDER BY rowid DESC LIMIT ?
    )`).run(threadId, threadId, max);
  }

  _mergeDispatchDetail(dispatchId, patch) {
    const row = this.db.prepare('SELECT detail FROM trigger_dispatches WHERE id = ?').get(dispatchId);
    if (!row) return null;
    const current = parseJson(row.detail, null);
    const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    return JSON.stringify({ ...base, ...patch });
  }

  _updateDispatchFinished(dispatchId, status, patch = {}) {
    const finishedAt = this._ts();
    const detail = this._mergeDispatchDetail(dispatchId, patch);
    if (detail === null) return null;
    const info = this.db.prepare('UPDATE trigger_dispatches SET status = ?, detail = ?, finishedAt = ? WHERE id = ?')
      .run(status, detail, finishedAt, dispatchId);
    if (!Number(info.changes)) return null;
    return this._getDispatch(dispatchId);
  }

  _scheduleSlow({ dispatch, trigger, subscription, event, thread, threadId }) {
    Promise.resolve()
      .then(() => {
        if (!this.onSlowPath) return null;
        return this.onSlowPath({ trigger, subscription, event, thread });
      })
      .then((result) => {
        try {
          const patch = result === undefined ? {} : { result: safeJson(result) === null ? String(result) : result };
          this._updateDispatchFinished(dispatch.id, 'done', patch);
          this._audit('trigger_fired', {
            threadId,
            eventId: event.id,
            triggerId: trigger ? trigger.id : null,
            subscriptionId: subscription ? subscription.id : null,
            path: 'slow',
            status: 'done',
          });
        } catch {
          // Never surface background bookkeeping failures as unhandled rejections.
        }
      })
      .catch((err) => {
        try {
          const message = err && err.message ? String(err.message) : String(err);
          this._updateDispatchFinished(dispatch.id, 'error', { error: message });
          this._audit('trigger_fired', {
            threadId,
            eventId: event.id,
            triggerId: trigger ? trigger.id : null,
            subscriptionId: subscription ? subscription.id : null,
            path: 'slow',
            status: 'error',
          });
        } catch {
          // Swallow secondary failures while recording an already-failed slow path.
        }
      });
  }

  async ingest(threadId, { type = 'message', payload = {}, source = 'api' } = {}) {
    const thread = this.getThread(threadId);
    if (!thread) throw notFoundError(`Thread not found: ${threadId}`, 'THREAD_NOT_FOUND');

    const eventType = typeof type === 'string' && type.trim() ? type.trim() : 'message';
    const payloadJson = safeJson(payload === undefined ? {} : payload);
    if (payloadJson === null) throw validationError('Event payload is not JSON serializable');
    const sourceStr = source === null || source === undefined ? 'api' : String(source);
    const ts = this._ts();
    const eventId = randomUUID();
    this.db.prepare('INSERT INTO thread_events (id, threadId, type, payload, source, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run(eventId, threadId, eventType, payloadJson, sourceStr, ts);
    this._trimEvents(threadId);
    const event = this._mapEvent(this.db.prepare('SELECT * FROM thread_events WHERE id = ?').get(eventId));
    const result = { event, fast: [], slow: [] };
    if (!this.config.enabled) return result;

    const payloadValue = event.payload;
    const now = this._ts();

    // --- Triggers ---------------------------------------------------------
    const triggers = this.listTriggers({ threadId }).filter((t) => t.enabled);
    for (const trigger of triggers) {
      if (trigger.eventType !== '*' && trigger.eventType !== eventType) continue;
      if (!matchesPattern(trigger.pattern, payloadValue)) continue;

      this.db.prepare('UPDATE triggers SET lastFiredAt = ? WHERE id = ?').run(now, trigger.id);
      trigger.lastFiredAt = now;

      if (trigger.action === 'notify') {
        const dispatch = this._createDispatch({
          triggerId: trigger.id,
          threadId,
          eventId,
          path: 'fast',
          status: 'done',
          detail: { source: 'trigger', triggerId: trigger.id, triggerName: trigger.name, action: 'notify' },
          createdAt: now,
          finishedAt: now,
        });
        result.fast.push(dispatch);
        this._audit('trigger_fired', {
          threadId,
          eventId,
          triggerId: trigger.id,
          subscriptionId: null,
          path: 'fast',
          status: 'done',
        });
        continue;
      }

      // action === 'run_agent' → slow path.
      const prompt = renderPrompt(trigger.prompt || '', { thread, event, trigger });
      if (!this.config.allowSlowPath) {
        const dispatch = this._createDispatch({
          triggerId: trigger.id,
          threadId,
          eventId,
          path: 'slow',
          status: 'skipped',
          detail: {
            source: 'trigger',
            triggerId: trigger.id,
            triggerName: trigger.name,
            action: 'run_agent',
            prompt,
            reason: 'slow path disabled',
          },
          createdAt: now,
          finishedAt: now,
        });
        result.slow.push(dispatch);
        this._audit('trigger_fired', {
          threadId,
          eventId,
          triggerId: trigger.id,
          subscriptionId: null,
          path: 'slow',
          status: 'skipped',
        });
        continue;
      }

      const dispatch = this._createDispatch({
        triggerId: trigger.id,
        threadId,
        eventId,
        path: 'slow',
        status: 'queued',
        detail: {
          source: 'trigger',
          triggerId: trigger.id,
          triggerName: trigger.name,
          action: 'run_agent',
          prompt,
        },
        createdAt: now,
      });
      result.slow.push(dispatch);
      this._scheduleSlow({ dispatch, trigger, subscription: null, event, thread, threadId });
    }

    // --- Subscriptions ----------------------------------------------------
    const subscriptions = this.listSubscriptions({ threadId }).filter((s) => s.enabled);
    for (const subscription of subscriptions) {
      if (!matchesPattern(subscription.filter, payloadValue)) continue;

      if (subscription.mode === 'fast' || subscription.mode === 'both') {
        const dispatch = this._createDispatch({
          triggerId: null,
          threadId,
          eventId,
          path: 'fast',
          status: 'done',
          detail: {
            source: 'subscription',
            subscriptionId: subscription.id,
            sessionId: subscription.sessionId,
            mode: subscription.mode,
          },
          createdAt: now,
          finishedAt: now,
        });
        result.fast.push(dispatch);
        this._audit('trigger_fired', {
          threadId,
          eventId,
          triggerId: null,
          subscriptionId: subscription.id,
          path: 'fast',
          status: 'done',
        });
      }

      if (subscription.mode === 'slow' || subscription.mode === 'both') {
        if (!this.config.allowSlowPath) {
          const dispatch = this._createDispatch({
            triggerId: null,
            threadId,
            eventId,
            path: 'slow',
            status: 'skipped',
            detail: {
              source: 'subscription',
              subscriptionId: subscription.id,
              sessionId: subscription.sessionId,
              mode: subscription.mode,
              reason: 'slow path disabled',
            },
            createdAt: now,
            finishedAt: now,
          });
          result.slow.push(dispatch);
          this._audit('trigger_fired', {
            threadId,
            eventId,
            triggerId: null,
            subscriptionId: subscription.id,
            path: 'slow',
            status: 'skipped',
          });
          continue;
        }
        const dispatch = this._createDispatch({
          triggerId: null,
          threadId,
          eventId,
          path: 'slow',
          status: 'queued',
          detail: {
            source: 'subscription',
            subscriptionId: subscription.id,
            sessionId: subscription.sessionId,
            mode: subscription.mode,
          },
          createdAt: now,
        });
        result.slow.push(dispatch);
        this._scheduleSlow({ dispatch, trigger: null, subscription, event, thread, threadId });
      }
    }

    return result;
  }
}

export default TriggerEngine;
