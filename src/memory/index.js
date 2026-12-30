import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_BLOCK_LIMITS,
  PROFILE_BLOCKS,
  isValidBlock,
  normalizeBlock,
  resolveLayersConfig,
} from './layers.js';

const VALID_ROLES = new Set(['user', 'assistant', 'tool', 'system']);
const VALID_KINDS = new Set(['fact', 'preference', 'profile', 'event', 'procedure', 'insight', 'document']);
const VALID_STATUSES = new Set(['active', 'pending', 'rejected', 'closed']);
const VALID_SESSION_ACCESS = new Set(['default', 'full']);
const DEFAULT_HALF_LIFE_DAYS = 30;
const DEFAULT_DEDUPE_THRESHOLD = 0.92;
const DEFAULT_LINK_THRESHOLD = 0.55;
const DEFAULT_CONFLICT_THRESHOLD = 0.78;
const DEFAULT_DIMS = 384;
export const VALID_RELATIONS = Object.freeze(['similar', 'supports', 'contradicts', 'causes', 'refines']);
const VALID_RELATION_SET = new Set(VALID_RELATIONS);
// Pre-S13 code/tests used the free-form relation 'related'. Keep accepting it as a
// legacy special case (stored verbatim, no typed-link audit event); every other
// relation outside VALID_RELATIONS is rejected.
const LEGACY_RELATIONS = new Set(['related']);

function nowIso() {
  return new Date().toISOString();
}

function clamp01(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
}

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function normalizeText(value) {
  return String(value ?? '').toLowerCase().replace(/\0/g, ' ');
}

function parseJson(value, fallback) {
  if (value == null) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return null;
  }
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const s = typeof t === 'string' ? t.trim() : String(t ?? '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Deterministic offline lexical vector used when no embedder is available or it fails. */
function fallbackEmbedding(text, dims) {
  const size = Math.max(8, toInt(dims, DEFAULT_DIMS));
  const vec = new Array(size).fill(0);
  const t = normalizeText(text).replace(/\s+/g, ' ').trim();
  if (!t) return vec;
  const chars = [...t];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i].trim()) vec[hashString('u:' + chars[i]) % size] += 1;
    if (i + 1 < chars.length) vec[hashString('b:' + chars[i] + chars[i + 1]) % size] += 1;
  }
  for (const word of t.match(/[a-z0-9]+/g) || []) {
    vec[hashString('w:' + word) % size] += 2;
  }
  let sumSq = 0;
  for (const v of vec) sumSq += v * v;
  if (sumSq > 0) {
    const norm = Math.sqrt(sumSq);
    for (let i = 0; i < size; i++) vec[i] /= norm;
  }
  return vec;
}

function tokenizeForLexical(text) {
  const t = normalizeText(text);
  const tokens = [];
  for (const m of t.matchAll(/[a-z0-9]+/g)) tokens.push({ text: m[0], type: 'word' });
  for (const m of t.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu)) {
    const chars = [...m[0]];
    if (chars.length === 1) tokens.push({ text: chars[0], type: 'cjk' });
    else for (let i = 0; i + 1 < chars.length; i++) tokens.push({ text: chars[i] + chars[i + 1], type: 'cjk' });
  }
  return tokens;
}

function wordPrefixMatch(word, hayWords) {
  if (word.length < 3) return false;
  for (const h of hayWords) {
    if (h.length < 3) continue;
    if (Math.min(h.length, word.length) >= 3 && (h.startsWith(word) || word.startsWith(h))) return true;
  }
  return false;
}

function lexicalScore(query, content, tags) {
  const q = normalizeText(query).trim();
  if (!q) return 0;
  const hay = normalizeText(`${content || ''} ${(tags || []).join(' ')}`);
  if (hay.includes(q)) return 1;
  const qTokens = tokenizeForLexical(q);
  if (!qTokens.length) return 0;
  const hayWords = new Set(hay.match(/[a-z0-9]+/g) || []);
  let matched = 0;
  let total = 0;
  for (const tok of qTokens) {
    const weight = tok.text.length;
    total += weight;
    const hit = tok.type === 'word'
      ? (hayWords.has(tok.text) || hay.includes(tok.text) || wordPrefixMatch(tok.text, hayWords))
      : hay.includes(tok.text);
    if (hit) matched += weight;
  }
  return total > 0 ? matched / total : 0;
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

/** FTS5 trigram requires >= 3 Unicode codepoints per phrase; quotes are escaped. */
function buildFtsMatch(query) {
  const q = normalizeText(query).trim();
  if ([...q].length < 3) return null;
  const parts = [];
  const push = (str) => {
    if ([...str].length >= 3 && !parts.includes(str) && parts.length < 10) parts.push(str);
  };
  push(q);
  for (const piece of q.split(/[^\p{L}\p{N}]+/u)) push(piece);
  if (!parts.length) return null;
  return parts.map((p) => `"${p.replace(/"/g, '""')}"`).join(' OR ');
}

export class MemoryStore {
  constructor({ dbPath = ':memory:', embedder = null, config = {} } = {}) {
    this.dbPath = dbPath;
    this.embedder = embedder;
    this.config = config || {};
    const mc = this.config.memory || {};
    this.dedupeThreshold = clamp01(mc.dedupeThreshold ?? DEFAULT_DEDUPE_THRESHOLD);
    this.linkThreshold = clamp01(mc.linkThreshold ?? DEFAULT_LINK_THRESHOLD);
    this.halfLifeDays = Math.max(1, Number(mc.halfLifeDays) || DEFAULT_HALF_LIFE_DAYS);
    const governance = mc.governance && typeof mc.governance === 'object' ? mc.governance : {};
    this.governanceMode = governance.mode === 'off' ? 'off' : 'proposal';
    this.conflictThreshold = clamp01(governance.conflictThreshold ?? DEFAULT_CONFLICT_THRESHOLD);
    const relations = mc.relations && typeof mc.relations === 'object' ? mc.relations : {};
    const allowedRelations = Array.isArray(relations.allowed)
      ? [...new Set(relations.allowed
        .map((r) => (typeof r === 'string' ? r.trim() : ''))
        .filter((r) => VALID_RELATION_SET.has(r)))]
      : [...VALID_RELATIONS];
    this.relations = {
      enabled: relations.enabled === undefined ? true : relations.enabled !== false,
      autoLink: relations.autoLink === undefined ? true : relations.autoLink !== false,
      defaultRelation: VALID_RELATION_SET.has(relations.defaultRelation) ? relations.defaultRelation : 'similar',
      allowed: allowedRelations,
      // When relations.minWeight is not configured, keep the legacy linkThreshold.
      minWeight: relations.minWeight === undefined || relations.minWeight === null || !Number.isFinite(Number(relations.minWeight))
        ? this.linkThreshold
        : clamp01(relations.minWeight),
    };
    this.dims = Math.max(8, toInt(this.config.embedding?.dims, DEFAULT_DIMS));
    this.db = null;
    this.ftsMode = null;
    this._inTx = false;
    this._dbPermsRecheck = false;
  }

  /** Restrict SQLite files to the owner on POSIX (best-effort). */
  _chmodDatabaseFiles() {
    if (process.platform === 'win32' || !this.dbPath || this.dbPath === ':memory:') return;
    const base = path.resolve(this.dbPath);
    for (const file of [base, `${base}-wal`, `${base}-shm`]) {
      try {
        if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
      } catch {
        // Best-effort: WAL/SHM may be transient or chmod may be unsupported.
      }
    }
  }

  async init() {
    if (this.db) return this;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this._createTables();
    this._migrateSchema();
    this._initFts();
    this._chmodDatabaseFiles();
    // WAL/SHM may only appear after the first write; re-check once on first use.
    this._dbPermsRecheck = true;
    return this;
  }

  _ensureOpen() {
    if (!this.db) throw new Error('MemoryStore is not initialized; call await store.init() first');
    if (this._dbPermsRecheck) {
      this._dbPermsRecheck = false;
      this._chmodDatabaseFiles();
    }
  }

  _createTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model TEXT,
        access TEXT NOT NULL DEFAULT 'default',
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        sessionId TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        toolCalls TEXT,
        toolCallId TEXT,
        name TEXT,
        metadata TEXT,
        createdAt TEXT NOT NULL,
        UNIQUE(sessionId, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(sessionId, seq);
      CREATE TABLE IF NOT EXISTS session_summaries (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        summary TEXT NOT NULL,
        upToSeq INTEGER,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memories (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact',
        importance REAL NOT NULL DEFAULT 0.5,
        source TEXT NOT NULL DEFAULT 'user',
        tags TEXT NOT NULL DEFAULT '[]',
        sessionId TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        embedding TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        lastAccessedAt TEXT,
        accessCount INTEGER NOT NULL DEFAULT 0,
        supersededBy TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        confidence REAL,
        scope TEXT NOT NULL DEFAULT 'global',
        validFrom TEXT,
        validTo TEXT,
        conflictWith TEXT,
        conflictReason TEXT,
        reviewedAt TEXT,
        reviewedBy TEXT,
        supersededReason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind, updatedAt);
      CREATE TABLE IF NOT EXISTS memory_links (
        fromId TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        toId TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        relation TEXT NOT NULL DEFAULT 'similar',
        weight REAL NOT NULL DEFAULT 1,
        createdAt TEXT NOT NULL,
        PRIMARY KEY (fromId, toId, relation)
      );
      CREATE TABLE IF NOT EXISTS profile (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        importance REAL NOT NULL DEFAULT 0.7,
        block TEXT NOT NULL DEFAULT 'human',
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sessionId TEXT,
        type TEXT NOT NULL,
        data TEXT,
        createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_tasks (
        id TEXT PRIMARY KEY,
        sessionId TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        goal TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        steps INTEGER NOT NULL DEFAULT 0,
        lastVerifiedStep INTEGER NOT NULL DEFAULT 0,
        evidence TEXT NOT NULL DEFAULT '[]',
        reflections TEXT NOT NULL DEFAULT '[]',
        answer TEXT,
        error TEXT,
        resumedFrom TEXT,
        lastProgressAt TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        finishedAt TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_tasks_status ON agent_tasks(status, updatedAt);
      CREATE TABLE IF NOT EXISTS usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        createdAt TEXT NOT NULL,
        sessionId TEXT,
        runId TEXT,
        agent TEXT NOT NULL DEFAULT 'spa',
        provider TEXT,
        model TEXT,
        inputTokens INTEGER NOT NULL DEFAULT 0,
        outputTokens INTEGER NOT NULL DEFAULT 0,
        totalTokens INTEGER NOT NULL DEFAULT 0,
        costUsd REAL,
        source TEXT,
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_ledger(createdAt);
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_ledger(sessionId);
      CREATE INDEX IF NOT EXISTS idx_usage_agent ON usage_ledger(agent);
    `);
  }

  /** Additive, idempotent migration for databases created by older versions. */
  _migrateSchema() {
    const columns = new Set(this.db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name));
    const additions = [
      ['status', "TEXT NOT NULL DEFAULT 'active'"],
      ['confidence', 'REAL'],
      ['scope', "TEXT NOT NULL DEFAULT 'global'"],
      ['validFrom', 'TEXT'],
      ['validTo', 'TEXT'],
      ['conflictWith', 'TEXT'],
      ['conflictReason', 'TEXT'],
      ['reviewedAt', 'TEXT'],
      ['reviewedBy', 'TEXT'],
      ['supersededReason', 'TEXT'],
    ];
    for (const [name, ddl] of additions) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${ddl}`);
    }
    const profileColumns = new Set(this.db.prepare('PRAGMA table_info(profile)').all().map((c) => c.name));
    if (!profileColumns.has('block')) {
      this.db.exec("ALTER TABLE profile ADD COLUMN block TEXT NOT NULL DEFAULT 'human'");
    }
    const taskColumns = new Set(this.db.prepare('PRAGMA table_info(agent_tasks)').all().map((c) => c.name));
    if (!taskColumns.has('lastProgressAt')) {
      this.db.exec('ALTER TABLE agent_tasks ADD COLUMN lastProgressAt TEXT');
    }
    const sessionColumns = new Set(this.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
    if (!sessionColumns.has('access')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN access TEXT NOT NULL DEFAULT 'default'");
    }
  }

  _initFts() {
    this.ftsMode = null;
    const existing = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memories_fts'").get();
    if (existing) {
      this.ftsMode = /trigram/i.test(existing.sql || '') ? 'trigram' : 'unicode61';
      return;
    }
    for (const tokenizer of ['trigram', 'unicode61']) {
      try {
        this.db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(content, tags, tokenize='${tokenizer}')`);
        this.ftsMode = tokenizer;
        return;
      } catch {
        // Try the next tokenizer; LIKE/token overlap remains available as final fallback.
      }
    }
  }

  _tx(fn) {
    this._ensureOpen();
    if (this._inTx) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this._inTx = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      this._inTx = false;
    }
  }

  _insertFts(rowid, content, tags) {
    if (!this.ftsMode) return;
    this.db.prepare('INSERT INTO memories_fts(rowid, content, tags) VALUES (?, ?, ?)')
      .run(rowid, normalizeText(content), normalizeText((tags || []).join(' ')));
  }

  _updateFts(rowid, content, tags) {
    if (!this.ftsMode) return;
    this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(rowid);
    this._insertFts(rowid, content, tags);
  }

  _deleteFts(rowid) {
    if (!this.ftsMode) return;
    this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(rowid);
  }

  _embedFallback(text) {
    return fallbackEmbedding(text, this.dims);
  }

  async _embedOne(text) {
    if (!this.embedder || typeof this.embedder.embed !== 'function') return this._embedFallback(text);
    try {
      const result = await this.embedder.embed([text]);
      if (!Array.isArray(result) || !Array.isArray(result[0]) || !result[0].length) {
        return this._embedFallback(text);
      }
      const vec = result[0].map((n) => Number(n) || 0);
      return vec.every(Number.isFinite) ? vec : this._embedFallback(text);
    } catch {
      return this._embedFallback(text);
    }
  }

  _mapSession(row) {
    return {
      id: row.id,
      title: row.title,
      model: row.model ?? null,
      access: VALID_SESSION_ACCESS.has(row.access) ? row.access : 'default',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  _mapMessage(row) {
    return {
      id: row.id,
      sessionId: row.sessionId,
      seq: Number(row.seq),
      role: row.role,
      content: row.content ?? '',
      toolCalls: parseJson(row.toolCalls, null),
      toolCallId: row.toolCallId ?? null,
      name: row.name ?? null,
      metadata: parseJson(row.metadata, null),
      createdAt: row.createdAt,
    };
  }

  _mapMemory(row) {
    return {
      id: row.id,
      content: row.content,
      kind: row.kind,
      importance: clamp01(row.importance),
      source: row.source,
      tags: parseJson(row.tags, []),
      sessionId: row.sessionId ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastAccessedAt: row.lastAccessedAt ?? null,
      accessCount: Number(row.accessCount) || 0,
      supersededBy: row.supersededBy ?? null,
      status: VALID_STATUSES.has(row.status) ? row.status : 'active',
      confidence: row.confidence === null || row.confidence === undefined
        ? clamp01(row.importance)
        : clamp01(row.confidence),
      scope: row.scope || 'global',
      validFrom: row.validFrom ?? null,
      validTo: row.validTo ?? null,
      conflictWith: parseJson(row.conflictWith, []),
      conflictReason: row.conflictReason ?? null,
      reviewedAt: row.reviewedAt ?? null,
      reviewedBy: row.reviewedBy ?? null,
      supersededReason: row.supersededReason ?? null,
    };
  }

  _mapTask(row) {
    return {
      id: row.id,
      sessionId: row.sessionId ?? null,
      goal: row.goal ?? '',
      status: row.status ?? 'running',
      steps: Number(row.steps) || 0,
      lastVerifiedStep: Number(row.lastVerifiedStep) || 0,
      evidence: parseJson(row.evidence, []),
      reflections: parseJson(row.reflections, []),
      answer: row.answer ?? null,
      error: row.error ?? null,
      resumedFrom: row.resumedFrom ?? null,
      lastProgressAt: row.lastProgressAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      finishedAt: row.finishedAt ?? null,
    };
  }

  _mapAudit(row) {
    return {
      sessionId: row.sessionId ?? null,
      type: row.type,
      data: parseJson(row.data, null),
      createdAt: row.createdAt,
    };
  }

  // --- Sessions / messages -------------------------------------------------

  createSession({ title, model = null, access = 'default' } = {}) {
    this._ensureOpen();
    const id = randomUUID();
    const ts = nowIso();
    const finalTitle = typeof title === 'string' && title.trim() ? title.trim() : '新会话';
    const finalAccess = VALID_SESSION_ACCESS.has(access) ? access : 'default';
    this.db.prepare('INSERT INTO sessions (id, title, model, access, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, finalTitle, model ?? null, finalAccess, ts, ts);
    return this.getSession(id);
  }

  getSession(id) {
    this._ensureOpen();
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? this._mapSession(row) : null;
  }

  listSessions({ limit = 50 } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 50));
    if (!max) return [];
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updatedAt DESC, id ASC LIMIT ?').all(max);
    const countStmt = this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE sessionId = ?');
    const previewStmt = this.db.prepare("SELECT content FROM messages WHERE sessionId = ? AND role = 'user' ORDER BY seq ASC LIMIT 1");
    return rows.map((row) => {
      const count = countStmt.get(row.id);
      const first = previewStmt.get(row.id);
      let preview = '';
      if (first && typeof first.content === 'string') {
        const clean = first.content.replace(/\s+/g, ' ').trim();
        preview = [...clean].length > 80 ? [...clean].slice(0, 80).join('') + '…' : clean;
      }
      return { ...this._mapSession(row), messageCount: Number(count?.n) || 0, preview };
    });
  }

  updateSession(id, { title, model, access } = {}) {
    this._ensureOpen();
    const existing = this.getSession(id);
    if (!existing) return null;
    const nextTitle = title === undefined ? existing.title : (typeof title === 'string' && title.trim() ? title.trim() : existing.title);
    const nextModel = model === undefined ? existing.model : (model ?? null);
    const nextAccess = access === undefined ? existing.access
      : (VALID_SESSION_ACCESS.has(access) ? access : existing.access);
    const ts = nowIso();
    this.db.prepare('UPDATE sessions SET title = ?, model = ?, access = ?, updatedAt = ? WHERE id = ?')
      .run(nextTitle, nextModel, nextAccess, ts, id);
    return this.getSession(id);
  }

  deleteSession(id) {
    this._ensureOpen();
    const info = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  touchSession(id) {
    this._ensureOpen();
    const info = this.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?').run(nowIso(), id);
    return Number(info.changes) > 0;
  }

  addMessage(sessionId, { role, content = '', toolCalls = null, toolCallId = null, name = null, metadata = null } = {}) {
    this._ensureOpen();
    if (!VALID_ROLES.has(role)) throw new Error(`Invalid message role: ${role}`);
    if (!this.getSession(sessionId)) throw new Error(`Session not found: ${sessionId}`);
    const id = randomUUID();
    const ts = nowIso();
    const text = typeof content === 'string' ? content : String(content ?? '');
    const toolCallsJson = toolCalls == null ? null : safeJson(toolCalls);
    const metadataJson = metadata == null ? null : safeJson(metadata);
    return this._tx(() => {
      const max = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE sessionId = ?').get(sessionId);
      const seq = Number(max?.m) + 1;
      this.db.prepare(`INSERT INTO messages (id, sessionId, seq, role, content, toolCalls, toolCallId, name, metadata, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, sessionId, seq, role, text, toolCallsJson, toolCallId ?? null, name ?? null, metadataJson, ts);
      this.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?').run(ts, sessionId);
      const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
      return this._mapMessage(row);
    });
  }

  getMessages(sessionId, { limit = 200, beforeSeq = null } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 200));
    if (max === 0) return [];
    const params = [sessionId];
    let sql = 'SELECT * FROM messages WHERE sessionId = ?';
    if (beforeSeq !== null && beforeSeq !== undefined) {
      sql += ' AND seq < ?';
      params.push(toInt(beforeSeq, Number.MAX_SAFE_INTEGER));
    }
    sql += ' ORDER BY seq DESC LIMIT ?';
    params.push(max);
    return this.db.prepare(sql).all(...params).reverse().map((row) => this._mapMessage(row));
  }

  getSessionSummary(sessionId) {
    this._ensureOpen();
    const row = this.db.prepare('SELECT summary, upToSeq, updatedAt FROM session_summaries WHERE sessionId = ?').get(sessionId);
    return row ? { summary: row.summary, upToSeq: row.upToSeq ?? null, updatedAt: row.updatedAt } : null;
  }

  setSessionSummary(sessionId, summary, upToSeq = null) {
    this._ensureOpen();
    if (!this.getSession(sessionId)) return null;
    const text = typeof summary === 'string' ? summary : String(summary ?? '');
    const ts = nowIso();
    this.db.prepare(`INSERT INTO session_summaries (sessionId, summary, upToSeq, updatedAt) VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET summary = excluded.summary, upToSeq = excluded.upToSeq, updatedAt = excluded.updatedAt`)
      .run(sessionId, text, upToSeq == null ? null : toInt(upToSeq, null), ts);
    return this.getSessionSummary(sessionId);
  }

  // --- Memories ------------------------------------------------------------

  async addMemory({
    content,
    kind = 'fact',
    importance = 0.5,
    source = 'user',
    tags = [],
    sessionId = null,
    dedupe = true,
    status = 'active',
    confidence,
    scope = 'global',
    validFrom = null,
    validTo = null,
    _skipAutoLink = false,
  } = {}) {
    this._ensureOpen();
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) return { id: null, action: 'skipped', memory: null };
    const k = VALID_KINDS.has(kind) ? kind : 'fact';
    const imp = clamp01(importance);
    const src = typeof source === 'string' ? source : 'user';
    const tagList = normalizeTags(tags);
    const st = VALID_STATUSES.has(status) ? status : 'active';
    const conf = confidence === undefined || confidence === null ? imp : clamp01(confidence);
    const sc = typeof scope === 'string' && scope.trim() ? scope.trim().slice(0, 80) : 'global';
    const from = typeof validFrom === 'string' && validFrom.trim() ? validFrom.trim() : null;
    const to = typeof validTo === 'string' && validTo.trim() ? validTo.trim() : null;
    const vec = await this._embedOne(text);
    const ts = nowIso();

    if (dedupe !== false) {
      const existing = this.db.prepare('SELECT * FROM memories WHERE supersededBy IS NULL AND kind = ? AND status = ?').all(k, st);
      let best = null;
      let bestSim = -Infinity;
      for (const row of existing) {
        if (st === 'active' && row.validTo && row.validTo <= ts) continue;
        const ev = parseJson(row.embedding, null);
        if (!Array.isArray(ev) || ev.length !== vec.length) continue;
        const sim = cosine(vec, ev);
        if (sim >= this.dedupeThreshold && sim > bestSim) {
          best = row;
          bestSim = sim;
        }
      }
      if (best) {
        const mergedTags = normalizeTags([...parseJson(best.tags, []), ...tagList]);
        const mergedImportance = Math.max(clamp01(best.importance), imp);
        const mergedConfidence = Math.max(clamp01(best.confidence ?? best.importance), conf);
        this._tx(() => {
          this.db.prepare(`UPDATE memories SET importance = ?, confidence = ?, tags = ?, accessCount = accessCount + 1,
            lastAccessedAt = ?, updatedAt = ? WHERE id = ?`)
            .run(mergedImportance, mergedConfidence, JSON.stringify(mergedTags), ts, ts, best.id);
          this._updateFts(best.rowid, best.content, mergedTags);
        });
        return { id: best.id, action: 'merged', memory: this.getMemory(best.id) };
      }
    }

    const id = randomUUID();
    const sid = sessionId && this.getSession(sessionId) ? sessionId : null;
    const rowid = this._tx(() => {
      const info = this.db.prepare(`INSERT INTO memories
        (id, content, kind, importance, source, tags, sessionId, embedding, createdAt, updatedAt, lastAccessedAt, accessCount, supersededBy,
         status, confidence, scope, validFrom, validTo, conflictWith, conflictReason, reviewedAt, reviewedBy, supersededReason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`)
        .run(id, text, k, imp, src, JSON.stringify(tagList), sid, JSON.stringify(vec), ts, ts,
          st, conf, sc, from, to);
      const rid = Number(info.lastInsertRowid);
      this._insertFts(rid, text, tagList);
      return rid;
    });

    const relCfg = this.relations;
    const autoRelation = st === 'active' && !_skipAutoLink && relCfg.enabled && relCfg.autoLink
      && VALID_RELATION_SET.has(relCfg.defaultRelation)
      && relCfg.allowed.includes(relCfg.defaultRelation)
      ? relCfg.defaultRelation
      : null;
    if (autoRelation) {
      const candidates = this.db.prepare("SELECT * FROM memories WHERE id != ? AND supersededBy IS NULL AND status = 'active'").all(id);
      const ranked = [];
      for (const row of candidates) {
        const ev = parseJson(row.embedding, null);
        if (!Array.isArray(ev) || ev.length !== vec.length) continue;
        const sim = cosine(vec, ev);
        if (sim >= relCfg.minWeight) ranked.push({ id: row.id, sim });
      }
      ranked.sort((a, b) => b.sim - a.sim || a.id.localeCompare(b.id));
      for (const c of ranked.slice(0, 3)) this.linkMemories(id, c.id, autoRelation, c.sim);
    }

    return { id, action: 'added', memory: this.getMemory(id) };
  }

  /**
   * Proposal-style write: dedupe against same-status rows, suppress content the user
   * already rejected, and flag likely conflicts with active memories. New rows stay
   * pending until the user approves or rejects them.
   */
  async proposeMemory({
    content,
    kind = 'fact',
    importance = 0.5,
    source = 'reflection',
    tags = [],
    sessionId = null,
    confidence,
    scope = 'global',
    validFrom = null,
    validTo = null,
    conflictWith = null,
    reason = null,
  } = {}) {
    this._ensureOpen();
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) return { id: null, action: 'skipped', memory: null, conflict: false };
    const k = VALID_KINDS.has(kind) ? kind : 'fact';
    const vec = await this._embedOne(text);
    const ts = nowIso();
    const rows = this.db.prepare('SELECT * FROM memories WHERE supersededBy IS NULL AND kind = ?').all(k);
    const similarities = [];
    for (const row of rows) {
      const ev = parseJson(row.embedding, null);
      if (!Array.isArray(ev) || ev.length !== vec.length) continue;
      const sim = cosine(vec, ev);
      if (sim >= this.dedupeThreshold) similarities.push({ row, sim });
    }
    similarities.sort((a, b) => b.sim - a.sim);
    for (const { row } of similarities) {
      if (row.status === 'active' || row.status === 'pending') {
        // Merge the provenance tags into the existing row and return it untouched otherwise.
        const mergedTags = normalizeTags([...parseJson(row.tags, []), ...normalizeTags(tags)]);
        if (mergedTags.length !== parseJson(row.tags, []).length) {
          this._tx(() => {
            this.db.prepare('UPDATE memories SET tags = ?, updatedAt = ? WHERE id = ?').run(JSON.stringify(mergedTags), ts, row.id);
            this._updateFts(row.rowid, row.content, mergedTags);
          });
        }
        return {
          id: row.id,
          action: row.status === 'pending' ? 'duplicate' : 'duplicate',
          duplicate: true,
          memory: this.getMemory(row.id),
          conflict: row.status === 'pending' ? (parseJson(row.conflictWith, []).length > 0) : false,
        };
      }
      if (row.status === 'rejected') {
        return { id: null, action: 'suppressed', reason: 'previously_rejected', memory: null, conflict: false };
      }
    }

    const conflicts = new Map();
    if (Array.isArray(conflictWith)) {
      for (const id of conflictWith) if (typeof id === 'string' && id) conflicts.set(id, 'explicit');
    } else if (typeof conflictWith === 'string' && conflictWith) {
      conflicts.set(conflictWith, 'explicit');
    }
    for (const row of rows) {
      if (row.status !== 'active') continue;
      if (row.validTo && row.validTo <= ts) continue;
      const ev = parseJson(row.embedding, null);
      if (!Array.isArray(ev) || ev.length !== vec.length) continue;
      const sim = cosine(vec, ev);
      if (sim >= this.conflictThreshold && sim < this.dedupeThreshold) conflicts.set(row.id, `similarity=${sim.toFixed(2)}`);
    }
    const conflictIds = [...conflicts.keys()];
    const explicitReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : null;
    const conflictReason = explicitReason
      || (conflictIds.length
        ? `可能与 ${conflictIds.length} 条既有记忆重复或冲突，请确认哪条仍有效`
        : null);
    const result = await this.addMemory({
      content: text,
      kind: k,
      importance,
      source,
      tags,
      sessionId,
      dedupe: false,
      status: 'pending',
      confidence,
      scope,
      validFrom,
      validTo,
    });
    if (result.id) {
      this._tx(() => {
        this.db.prepare('UPDATE memories SET conflictWith = ?, conflictReason = ? WHERE id = ?')
          .run(JSON.stringify(conflictIds), conflictReason, result.id);
      });
      this.audit({
        sessionId,
        type: 'memory_proposed',
        data: { id: result.id, kind: k, source, conflicts: conflictIds },
      });
    }
    return { ...result, action: 'proposed', conflict: conflictIds.length > 0, memory: this.getMemory(result.id) };
  }

  /** Approve a pending memory; optional replaceIds supersede old conflicting rows. */
  approveMemory(id, { replaceIds = [], reviewedBy = 'user', reason = '' } = {}) {
    this._ensureOpen();
    const existing = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    if (!existing) return null;
    const ts = nowIso();
    let targets = [];
    if (Array.isArray(replaceIds)) targets = replaceIds;
    else if (typeof replaceIds === 'string' && replaceIds) targets = [replaceIds];
    // Auto-supersede is opt-in: only callers that pass replaceIds retire conflicting rows.
    this._tx(() => {
      for (const oldId of targets) {
        if (typeof oldId !== 'string' || oldId === id) continue;
        const old = this.db.prepare('SELECT id FROM memories WHERE id = ?').get(oldId);
        if (!old) continue;
        const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : `replaced by ${id}`;
        this.db.prepare('UPDATE memories SET supersededBy = ?, supersededReason = ?, updatedAt = ? WHERE id = ?')
          .run(id, why, ts, oldId);
      }
      this.db.prepare(`UPDATE memories SET status = 'active', reviewedAt = ?, reviewedBy = ?, updatedAt = ? WHERE id = ?`)
        .run(ts, String(reviewedBy || 'user').slice(0, 80), ts, id);
      this.audit({ type: 'memory_approved', data: { id, replaced: targets, reviewedBy } });
    });
    return this.getMemory(id);
  }

  /** Reject a pending memory; kept on disk so identical proposals are suppressed. */
  rejectMemory(id, { reason = '', reviewedBy = 'user' } = {}) {
    this._ensureOpen();
    const existing = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    if (!existing) return null;
    const ts = nowIso();
    const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : existing.conflictReason;
    this._tx(() => {
      this.db.prepare(`UPDATE memories SET status = 'rejected', conflictReason = ?, reviewedAt = ?, reviewedBy = ?, updatedAt = ? WHERE id = ?`)
        .run(why ?? null, ts, String(reviewedBy || 'user').slice(0, 80), ts, id);
      this.audit({ type: 'memory_rejected', data: { id, reason: why ?? null, reviewedBy } });
    });
    return this.getMemory(id);
  }

  getMemory(id, { includeLinks = false } = {}) {
    this._ensureOpen();
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    if (!row) return null;
    const memory = this._mapMemory(row);
    if (includeLinks) memory.links = this.listMemoryLinks(id);
    return memory;
  }

  updateMemory(id, patch = {}) {
    this._ensureOpen();
    const existing = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    if (!existing) return null;
    let content = existing.content;
    if (typeof patch.content === 'string' && patch.content.trim()) content = patch.content.trim();
    const importance = patch.importance === undefined ? clamp01(existing.importance) : clamp01(patch.importance);
    const kind = patch.kind === undefined || !VALID_KINDS.has(patch.kind) ? existing.kind : patch.kind;
    const tags = patch.tags === undefined ? parseJson(existing.tags, []) : normalizeTags(patch.tags);
    const confidence = patch.confidence === undefined
      ? (existing.confidence === null || existing.confidence === undefined ? clamp01(existing.importance) : clamp01(existing.confidence))
      : clamp01(patch.confidence);
    const scope = typeof patch.scope === 'string' && patch.scope.trim()
      ? patch.scope.trim().slice(0, 80)
      : (existing.scope || 'global');
    const validFrom = patch.validFrom === undefined ? existing.validFrom : (patch.validFrom || null);
    const validTo = patch.validTo === undefined ? existing.validTo : (patch.validTo || null);
    const supersededBy = patch.supersededBy === undefined ? existing.supersededBy : (patch.supersededBy || null);
    const supersededReason = patch.supersededReason === undefined
      ? (existing.supersededReason ?? null)
      : (patch.supersededReason || null);
    const ts = nowIso();
    this._tx(() => {
      if (content !== existing.content) {
        // Synchronous API: persist a deterministic lexical vector immediately, then refresh
        // with the injected embedder asynchronously if one is available.
        const lexicalVec = this._embedFallback(content);
        this._updateFts(existing.rowid, content, tags);
        this.db.prepare(`UPDATE memories SET content = ?, importance = ?, kind = ?, tags = ?, confidence = ?, scope = ?, validFrom = ?, validTo = ?,
          supersededBy = ?, supersededReason = ?, embedding = ?, updatedAt = ? WHERE id = ?`)
          .run(content, importance, kind, JSON.stringify(tags), confidence, scope, validFrom, validTo, supersededBy, supersededReason, JSON.stringify(lexicalVec), ts, id);
      } else {
        this._updateFts(existing.rowid, content, tags);
        this.db.prepare(`UPDATE memories SET importance = ?, kind = ?, tags = ?, confidence = ?, scope = ?, validFrom = ?, validTo = ?,
          supersededBy = ?, supersededReason = ?, updatedAt = ? WHERE id = ?`)
          .run(importance, kind, JSON.stringify(tags), confidence, scope, validFrom, validTo, supersededBy, supersededReason, ts, id);
      }
    });
    if (content !== existing.content && this.embedder) {
      Promise.resolve()
        .then(() => this._embedOne(content))
        .then((vec) => {
          if (!this.db) return;
          this.db.prepare('UPDATE memories SET embedding = ? WHERE id = ? AND content = ?')
            .run(JSON.stringify(vec), id, content);
        })
        .catch(() => {});
    }
    return this.getMemory(id);
  }

  deleteMemory(id) {
    this._ensureOpen();
    const existing = this.db.prepare('SELECT rowid FROM memories WHERE id = ?').get(id);
    if (!existing) return false;
    this._tx(() => {
      this._deleteFts(existing.rowid);
      this.db.prepare('UPDATE memories SET supersededBy = NULL WHERE supersededBy = ?').run(id);
      this.db.prepare('DELETE FROM memory_links WHERE fromId = ? OR toId = ?').run(id, id);
      this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    });
    return true;
  }

  _selectMemoryRows({ kind = null, includeSuperseded = false, status = 'active', includeExpired = false, scope = null, asOf = null } = {}) {
    const clauses = [];
    const params = [];
    if (!includeSuperseded) clauses.push('supersededBy IS NULL');
    if (status && status !== 'all') {
      clauses.push('status = ?');
      params.push(VALID_STATUSES.has(status) ? status : 'active');
    }
    const at = typeof asOf === 'string' && asOf.trim() ? asOf.trim() : null;
    if (at) {
      clauses.push('(validFrom IS NULL OR validFrom <= ?)');
      params.push(at);
    }
    if (!includeExpired) {
      clauses.push('(validTo IS NULL OR validTo > ?)');
      params.push(at || nowIso());
    }
    if (scope) {
      clauses.push('scope = ?');
      params.push(scope);
    }
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return this.db.prepare(`SELECT * FROM memories ${where} ORDER BY updatedAt DESC, id ASC`).all(...params);
  }

  listMemories({ limit = 50, offset = 0, kind = null, includeSuperseded = false, status = 'active', includeExpired = false, scope = null, asOf = null } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 50));
    const skip = Math.max(0, toInt(offset, 0));
    if (!max) return [];
    const clauses = [];
    const params = [];
    if (!includeSuperseded) clauses.push('supersededBy IS NULL');
    if (status && status !== 'all') {
      clauses.push('status = ?');
      params.push(VALID_STATUSES.has(status) ? status : 'active');
    }
    const at = typeof asOf === 'string' && asOf.trim() ? asOf.trim() : null;
    if (at) {
      clauses.push('(validFrom IS NULL OR validFrom <= ?)');
      params.push(at);
    }
    if (!includeExpired) {
      clauses.push('(validTo IS NULL OR validTo > ?)');
      params.push(at || nowIso());
    }
    if (scope) {
      clauses.push('scope = ?');
      params.push(scope);
    }
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const rows = this.db.prepare(`SELECT * FROM memories ${where} ORDER BY updatedAt DESC, id ASC LIMIT ? OFFSET ?`)
      .all(...params, max, skip);
    return rows.map((row) => this._mapMemory(row));
  }

  _lexicalCandidates(query, rows) {
    const q = normalizeText(query).trim();
    if (!q) return new Map();
    const candidates = new Map(); // rowid -> fts quality signal in 0..1
    if (this.ftsMode) {
      const match = buildFtsMatch(q);
      if (match) {
        try {
          const hits = this.db.prepare(
            'SELECT rowid, bm25(memories_fts) AS rank FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rank LIMIT 300'
          ).all(match);
          for (const h of hits) {
            candidates.set(Number(h.rowid), 1 / (1 + Math.abs(Number(h.rank) || 0)));
          }
        } catch {
          // FTS query failed (e.g. unsupported tokenizer syntax) -> LIKE fallback below.
        }
      }
    }

    const like = '%' + escapeLike(q) + '%';
    try {
      const hits = this.db.prepare(
        "SELECT rowid FROM memories WHERE lower(content) LIKE ? ESCAPE '\\' OR lower(tags) LIKE ? ESCAPE '\\' LIMIT 300"
      ).all(like, like);
      for (const h of hits) if (!candidates.has(Number(h.rowid))) candidates.set(Number(h.rowid), 0.8);
    } catch {}

    const tokens = [...new Set(tokenizeForLexical(q).map((t) => t.text))].slice(0, 8);
    if (tokens.length > 1) {
      const clauses = [];
      const params = [];
      for (const tok of tokens) {
        clauses.push("(lower(content) LIKE ? ESCAPE '\\' OR lower(tags) LIKE ? ESCAPE '\\')");
        const p = '%' + escapeLike(tok) + '%';
        params.push(p, p);
      }
      try {
        const hits = this.db.prepare(
          `SELECT rowid FROM memories WHERE ${clauses.join(' OR ')} LIMIT 300`
        ).all(...params);
        for (const h of hits) if (!candidates.has(Number(h.rowid))) candidates.set(Number(h.rowid), 0.5);
      } catch {}
    }
    return candidates;
  }

  async _searchScored(query, { kind = null, includeSuperseded = false, status = 'active', includeExpired = false, scope = null, asOf = null } = {}) {
    const rows = this._selectMemoryRows({ kind, includeSuperseded, status, includeExpired, scope, asOf });
    if (!rows.length) return [];
    const q = typeof query === 'string' ? query.trim() : '';
    const qEmb = q ? await this._embedOne(q) : null;
    const candidates = q ? this._lexicalCandidates(q, rows) : new Map();
    const now = Date.now();
    const scored = [];
    for (const row of rows) {
      const emb = parseJson(row.embedding, null);
      const vectorScore = qEmb && Array.isArray(emb) && emb.length === qEmb.length
        ? clamp01(cosine(qEmb, emb))
        : 0;
      const lexical = q ? lexicalScore(q, row.content, parseJson(row.tags, [])) : 0;
      const ftsSignal = candidates.get(Number(row.rowid));
      const lexicalScoreFinal = Math.min(1, lexical + (ftsSignal === undefined ? 0 : 0.05 * clamp01(ftsSignal)));
      const relevance = 0.55 * vectorScore + 0.45 * lexicalScoreFinal;
      const ageDays = Math.max(0, (now - Date.parse(row.updatedAt)) / 86400000);
      const recency = 0.5 ** (ageDays / this.halfLifeDays);
      const usage = Math.min(1, (Number(row.accessCount) || 0) / 5);
      const score = 0.65 * relevance + 0.15 * clamp01(row.importance) + 0.12 * recency + 0.08 * usage;
      scored.push({
        ...this._mapMemory(row),
        score,
        lexicalScore: lexicalScoreFinal,
        vectorScore,
      });
    }
    scored.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return scored;
  }

  async searchMemories(query, { k = 6, kind = null, includeSuperseded = false, status = 'active', includeExpired = false, scope = null, asOf = null } = {}) {
    this._ensureOpen();
    const limit = Math.max(0, toInt(k, 6));
    if (!limit) return [];
    const scored = await this._searchScored(query, { kind, includeSuperseded, status, includeExpired, scope, asOf });
    return scored.slice(0, limit);
  }

  /**
   * Paginated search. The first page returns the top `k` hits; `cursor` pages through the
   * full ranked list (at most 100 rows per page). `linkedIds` holds one-hop linked memory
   * ids not already present in `items`.
   */
  async searchMemoriesPage(query, {
    k = 6,
    pageSize = 100,
    kind = null,
    includeSuperseded = false,
    status = 'active',
    includeExpired = false,
    scope = null,
    asOf = null,
    cursor = null,
    linkedDepth = 1,
  } = {}) {
    this._ensureOpen();
    const q = typeof query === 'string' ? query.trim() : '';
    const limit = Math.max(0, toInt(k, 6));
    const maxPage = Math.max(1, Math.min(100, toInt(pageSize, 100)));
    if (!limit) return { items: [], nextCursor: null, linkedIds: [] };
    const at = typeof asOf === 'string' && asOf.trim() ? asOf.trim() : null;
    let offset = 0;
    if (typeof cursor === 'number' && Number.isInteger(cursor) && cursor >= 0) {
      offset = cursor;
    } else if (typeof cursor === 'string' && cursor) {
      if (/^\d+$/.test(cursor)) {
        offset = Number(cursor);
      } else {
        try {
          const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
          const sameShape = decoded && typeof decoded === 'object'
            && (decoded.query ?? '') === q
            && (decoded.kind ?? null) === kind
            && (decoded.asOf ?? null) === at;
          if (sameShape && Number.isInteger(decoded.offset) && decoded.offset >= 0) offset = decoded.offset;
        } catch {
          offset = 0;
        }
      }
    }
    const scored = await this._searchScored(q, { kind, includeSuperseded, status, includeExpired, scope, asOf });
    let items;
    let nextCursor = null;
    if (offset === 0) {
      const take = Math.min(limit, maxPage);
      items = scored.slice(0, take);
      if (scored.length > take) {
        nextCursor = Buffer.from(JSON.stringify({ offset: take, query: q, kind, asOf: at })).toString('base64url');
      }
    } else {
      items = scored.slice(offset, offset + maxPage);
      if (offset + maxPage < scored.length) {
        nextCursor = Buffer.from(JSON.stringify({ offset: offset + maxPage, query: q, kind, asOf: at })).toString('base64url');
      }
    }
    const itemIds = new Set(items.map((it) => it.id));
    const linked = [];
    const seen = new Set();
    const depth = Math.max(1, toInt(linkedDepth, 1));
    for (const it of items) {
      for (const rel of this.getLinkedMemories(it.id, { depth, limit: 50 })) {
        if (itemIds.has(rel.id) || seen.has(rel.id)) continue;
        seen.add(rel.id);
        linked.push(rel.id);
      }
    }
    return { items, nextCursor, linkedIds: linked };
  }

  getMemoriesByIds(ids) {
    this._ensureOpen();
    const list = Array.isArray(ids) ? ids : (typeof ids === 'string' ? [ids] : []);
    const stmt = this.db.prepare('SELECT * FROM memories WHERE id = ?');
    const out = [];
    const seen = new Set();
    for (const id of list) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      seen.add(id);
      const row = stmt.get(id);
      if (row) out.push(this._mapMemory(row));
    }
    return out;
  }

  supersedeMemory(oldId, newId, reason = '') {
    this._ensureOpen();
    if (!this.getMemory(oldId)) return false;
    if (newId !== null && newId !== undefined && !this.getMemory(newId)) return false;
    const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : (newId ? `superseded by ${newId}` : 'invalidated');
    const info = this.db.prepare('UPDATE memories SET supersededBy = ?, supersededReason = ?, updatedAt = ? WHERE id = ?')
      .run(newId ?? null, why, nowIso(), oldId);
    return Number(info.changes) > 0;
  }

  recordMemoryAccess(ids) {
    this._ensureOpen();
    const list = Array.isArray(ids) ? ids : [ids];
    const ts = nowIso();
    const stmt = this.db.prepare('UPDATE memories SET accessCount = accessCount + 1, lastAccessedAt = ? WHERE id = ?');
    let updated = 0;
    this._tx(() => {
      for (const id of list) {
        if (typeof id !== 'string') continue;
        updated += Number(stmt.run(ts, id).changes) || 0;
      }
    });
    return updated;
  }

  memoryStats() {
    this._ensureOpen();
    const byKind = {};
    for (const k of VALID_KINDS) byKind[k] = 0;
    const rows = this.db.prepare("SELECT kind, COUNT(*) AS n FROM memories WHERE supersededBy IS NULL AND status = 'active' GROUP BY kind").all();
    let total = 0;
    for (const r of rows) {
      const n = Number(r.n) || 0;
      byKind[r.kind] = (byKind[r.kind] || 0) + n;
      total += n;
    }
    const profile = this.db.prepare('SELECT COUNT(*) AS n FROM profile').get();
    const pending = this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE supersededBy IS NULL AND status = 'pending'").get();
    const rejected = this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE supersededBy IS NULL AND status = 'rejected'").get();
    return {
      total,
      pending: Number(pending?.n) || 0,
      rejected: Number(rejected?.n) || 0,
      byKind,
      profileEntries: Number(profile?.n) || 0,
      profileBlocks: this.getProfileStats().blocks,
      layers: this._layersConfig(),
    };
  }

  getMemoryStats() {
    return this.memoryStats();
  }

  _layersConfig() {
    return resolveLayersConfig(this.config || {});
  }

  linkMemories(fromId, toId, relation = 'similar', weight = 1) {
    this._ensureOpen();
    if (fromId === toId || !this.getMemory(fromId) || !this.getMemory(toId)) return false;
    const rel = typeof relation === 'string' && relation.trim() ? relation.trim() : 'similar';
    const typed = VALID_RELATION_SET.has(rel);
    if (!typed && !LEGACY_RELATIONS.has(rel)) return false;
    const w = Number.isFinite(Number(weight)) ? Number(weight) : 1;
    this._tx(() => {
      this.db.prepare(`INSERT INTO memory_links (fromId, toId, relation, weight, createdAt) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(fromId, toId, relation) DO UPDATE SET weight = excluded.weight`)
        .run(fromId, toId, rel, w, nowIso());
      // Legacy 'related' links remain audit-free so pre-S13 audit counts stay stable.
      if (typed) this.audit({ type: 'memory_linked', data: { fromId, toId, relation: rel, weight: w } });
    });
    return true;
  }

  unlinkMemories(fromId, toId, relation = null) {
    this._ensureOpen();
    if (typeof fromId !== 'string' || typeof toId !== 'string' || !fromId || !toId) return 0;
    const rel = typeof relation === 'string' && relation.trim() ? relation.trim() : null;
    const info = rel
      ? this.db.prepare('DELETE FROM memory_links WHERE fromId = ? AND toId = ? AND relation = ?').run(fromId, toId, rel)
      : this.db.prepare('DELETE FROM memory_links WHERE fromId = ? AND toId = ?').run(fromId, toId);
    const count = Number(info.changes) || 0;
    if (count > 0) {
      this.audit({ type: 'memory_unlinked', data: { fromId, toId, relation: rel, count } });
    }
    return count;
  }

  listMemoryLinks(id) {
    this._ensureOpen();
    if (typeof id !== 'string' || !id) return [];
    if (!this.db.prepare('SELECT id FROM memories WHERE id = ?').get(id)) return [];
    const rows = this.db.prepare(`SELECT l.fromId, l.toId, l.relation, l.weight, l.createdAt, m.content AS otherContent
      FROM memory_links l
      JOIN memories m ON m.id = CASE WHEN l.fromId = ? THEN l.toId ELSE l.fromId END
      WHERE l.fromId = ? OR l.toId = ?
      ORDER BY l.createdAt ASC, l.fromId ASC, l.toId ASC, l.relation ASC`).all(id, id, id);
    return rows.map((r) => {
      const outgoing = r.fromId === id;
      return {
        fromId: r.fromId,
        toId: r.toId,
        relation: r.relation,
        weight: Number(r.weight),
        createdAt: r.createdAt,
        direction: outgoing ? 'out' : 'in',
        otherId: outgoing ? r.toId : r.fromId,
        otherContent: r.otherContent,
      };
    });
  }

  async evolveMemory(id, {
    content,
    kind,
    importance,
    tags,
    relation = 'refines',
    reason = '',
    reviewedBy = 'user',
  } = {}) {
    this._ensureOpen();
    const existing = this.getMemory(id);
    if (!existing) return null;
    const text = content === undefined ? existing.content : (typeof content === 'string' ? content.trim() : '');
    if (!text) return null;
    const nextKind = VALID_KINDS.has(kind) ? kind : existing.kind;
    const nextImportance = importance === undefined ? existing.importance : clamp01(importance);
    const nextTags = normalizeTags([...(existing.tags || []), ...(Array.isArray(tags) ? tags : [])]);
    const rel = typeof relation === 'string' && VALID_RELATION_SET.has(relation.trim())
      ? relation.trim()
      : 'refines';
    const created = await this.addMemory({
      content: text,
      kind: nextKind,
      importance: nextImportance,
      source: 'evolve',
      tags: nextTags,
      dedupe: false,
      status: 'active',
      _skipAutoLink: true,
    });
    if (!created || !created.id) return null;
    const newId = created.id;
    const why = typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 500)
      : `evolved into ${newId}`;
    this.updateMemory(id, { supersededBy: newId, supersededReason: why });
    const reviewer = typeof reviewedBy === 'string' && reviewedBy.trim() ? reviewedBy.trim().slice(0, 80) : 'user';
    this.db.prepare('UPDATE memories SET reviewedBy = ?, reviewedAt = ? WHERE id = ?').run(reviewer, nowIso(), newId);
    this.linkMemories(newId, id, rel, 1);
    this.audit({ type: 'memory_evolved', data: { oldId: id, newId, relation: rel, reason: why } });
    return {
      oldMemory: this.getMemory(id),
      newMemory: this.getMemory(newId),
      link: { fromId: newId, toId: id, relation: rel },
    };
  }

  getLinkedMemories(id, { depth = 1, limit = 10, relation = null } = {}) {
    this._ensureOpen();
    if (!this.getMemory(id)) return [];
    const maxDepth = Math.max(1, toInt(depth, 1));
    const maxLimit = Math.max(0, toInt(limit, 10));
    if (!maxLimit) return [];
    const relFilter = typeof relation === 'string' && relation.trim() ? relation.trim() : null;
    const adj = new Map();
    const addEdge = (from, to, relation, weight) => {
      if (!adj.has(from)) adj.set(from, []);
      adj.get(from).push({ to, relation, weight });
    };
    const links = relFilter
      ? this.db.prepare('SELECT fromId, toId, relation, weight FROM memory_links WHERE relation = ?').all(relFilter)
      : this.db.prepare('SELECT fromId, toId, relation, weight FROM memory_links').all();
    for (const l of links) {
      addEdge(l.fromId, l.toId, l.relation, Number(l.weight) || 0);
      addEdge(l.toId, l.fromId, l.relation, Number(l.weight) || 0);
    }
    const visited = new Set([id]);
    const found = new Map();
    let frontier = [id];
    for (let d = 0; d < maxDepth && frontier.length; d++) {
      const next = [];
      for (const node of frontier) {
        for (const edge of adj.get(node) || []) {
          if (visited.has(edge.to)) continue;
          visited.add(edge.to);
          if (!found.has(edge.to)) found.set(edge.to, { relation: edge.relation, weight: edge.weight });
          next.push(edge.to);
        }
      }
      frontier = next;
    }
    const out = [];
    const getStmt = this.db.prepare('SELECT * FROM memories WHERE id = ?');
    for (const [linkedId, meta] of found) {
      const row = getStmt.get(linkedId);
      if (row) out.push({ ...this._mapMemory(row), linkRelation: meta.relation, linkWeight: meta.weight });
    }
    out.sort((a, b) => b.linkWeight - a.linkWeight || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return out.slice(0, maxLimit);
  }

  // --- Profile -------------------------------------------------------------

  _mapProfile(row) {
    return {
      key: row.key,
      value: row.value,
      importance: clamp01(row.importance),
      block: normalizeBlock(row.block),
      updatedAt: row.updatedAt,
    };
  }

  listProfile({ block = null, limit = null } = {}) {
    this._ensureOpen();
    let rows = this.db.prepare('SELECT * FROM profile ORDER BY importance DESC, updatedAt DESC, key ASC')
      .all()
      .map((row) => this._mapProfile(row));
    if (block !== null && block !== undefined) {
      const target = normalizeBlock(block);
      rows = rows.filter((p) => p.block === target);
    }
    if (limit !== null && limit !== undefined) {
      const max = Math.max(0, toInt(limit, rows.length));
      rows = rows.slice(0, max);
    }
    return rows;
  }

  setProfile(key, value, { importance = 0.7, block = null } = {}) {
    this._ensureOpen();
    const k = typeof key === 'string' ? key.trim() : '';
    if (!k) return null;
    const v = typeof value === 'string' ? value.trim() : '';
    if (!v) {
      this.deleteProfile(k);
      return null;
    }
    const existing = this.db.prepare('SELECT block FROM profile WHERE key = ?').get(k);
    const resolvedBlock = isValidBlock(block) ? block : normalizeBlock(existing?.block);
    const imp = clamp01(importance);
    const ts = nowIso();
    this.db.prepare(`INSERT INTO profile (key, value, importance, block, updatedAt) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, importance = excluded.importance, block = excluded.block, updatedAt = excluded.updatedAt`)
      .run(k, v, imp, resolvedBlock, ts);
    return this.listProfile().find((p) => p.key === k) || null;
  }

  profilePatch({ block = 'human', set = {}, remove = [] } = {}) {
    this._ensureOpen();
    const target = normalizeBlock(block);
    const updated = [];
    const removed = [];
    if (set && typeof set === 'object' && !Array.isArray(set)) {
      for (const [key, raw] of Object.entries(set)) {
        const k = typeof key === 'string' ? key.trim() : '';
        if (!k) continue;
        const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.value : raw;
        const importance = raw && typeof raw === 'object' && raw.importance !== undefined ? raw.importance : undefined;
        const v = value === undefined || value === null ? '' : String(value);
        if (!v.trim()) {
          if (this.deleteProfile(k)) removed.push(k);
          continue;
        }
        const entry = this.setProfile(k, v, { block: target, ...(importance !== undefined ? { importance } : {}) });
        if (entry) updated.push(k);
      }
    }
    const removeList = Array.isArray(remove) ? remove : (typeof remove === 'string' && remove ? [remove] : []);
    for (const key of removeList) {
      const k = typeof key === 'string' ? key.trim() : '';
      if (!k) continue;
      if (this.deleteProfile(k)) removed.push(k);
    }
    return { block: target, updated, removed };
  }

  deleteProfile(key) {
    this._ensureOpen();
    const info = this.db.prepare('DELETE FROM profile WHERE key = ?').run(key);
    return Number(info.changes) > 0;
  }

  _profileBlocksConfig() {
    const cfg = this._layersConfig();
    return {
      enabled: cfg.enabled,
      limits: { ...DEFAULT_BLOCK_LIMITS, ...cfg.blocks },
    };
  }

  _profileBlockLines(entries) {
    return entries.map((p) => `${p.key}: ${p.value}`).join('\n');
  }

  getProfileStats() {
    this._ensureOpen();
    const cfg = this._profileBlocksConfig();
    const entries = this.listProfile();
    const blocks = {};
    let totalEntries = 0;
    let totalChars = 0;
    for (const name of PROFILE_BLOCKS) {
      const own = entries.filter((p) => p.block === name);
      const chars = [...this._profileBlockLines(own)].length;
      blocks[name] = {
        entries: own.length,
        chars,
        maxChars: cfg.limits[name],
      };
      totalEntries += own.length;
      totalChars += chars;
    }
    return { blocks, totalEntries, totalChars };
  }

  getProfileText(limitChars = 4000, { blocks = null } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limitChars, 4000));
    if (!max) return '';
    const cfg = this._profileBlocksConfig();
    const entries = this.listProfile();
    const requestedBlocks = Array.isArray(blocks) && blocks.length ? blocks : null;
    // Backward compatibility: a legacy profile that only ever used the default 'human'
    // block keeps the flat "key: value" rendering used by older prompts and tests.
    // Layered <core_memory block="..."> output starts once any other block is populated
    // or the caller explicitly selects blocks.
    const hasNonHuman = entries.some((p) => p.block !== 'human');
    if (!cfg.enabled || (!hasNonHuman && !requestedBlocks)) {
      const text = this._profileBlockLines(entries);
      return [...text].length > max ? [...text].slice(0, max).join('').trimEnd() : text;
    }
    let names = PROFILE_BLOCKS;
    if (requestedBlocks) {
      names = requestedBlocks.filter((b) => PROFILE_BLOCKS.includes(b));
    }
    const sections = [];
    for (const name of names) {
      const own = entries.filter((p) => p.block === name);
      if (!own.length) continue;
      const lineText = this._profileBlockLines(own);
      const cap = Math.max(0, cfg.limits[name]);
      const chars = [...lineText];
      const clipped = chars.length > cap ? chars.slice(0, cap).join('').trimEnd() : lineText;
      if (!clipped) continue;
      sections.push(`<core_memory block="${name}">\n${clipped}\n</core_memory>`);
    }
    const text = sections.join('\n');
    return [...text].length > max ? [...text].slice(0, max).join('').trimEnd() : text;
  }

  // --- Agent tasks ---------------------------------------------------------

  createTask({ sessionId = null, goal = '', resumedFrom = null, id = null, lastProgressAt = null } = {}) {
    this._ensureOpen();
    const taskId = typeof id === 'string' && id.trim() ? id.trim().slice(0, 120) : randomUUID();
    const sid = sessionId && this.getSession(sessionId) ? sessionId : null;
    const ts = nowIso();
    const text = typeof goal === 'string' ? goal.trim().slice(0, 4000) : '';
    const progressAt = lastProgressAt === undefined || lastProgressAt === null
      ? null
      : (typeof lastProgressAt === 'string' ? lastProgressAt : new Date(lastProgressAt).toISOString());
    this.db.prepare(`INSERT INTO agent_tasks
      (id, sessionId, goal, status, steps, lastVerifiedStep, evidence, reflections, answer, error, resumedFrom, lastProgressAt, createdAt, updatedAt, finishedAt)
      VALUES (?, ?, ?, 'running', 0, 0, '[]', '[]', NULL, NULL, ?, ?, ?, ?, NULL)`)
      .run(taskId, sid, text, resumedFrom ?? null, progressAt, ts, ts);
    return this.getTask(taskId);
  }

  getTask(id) {
    this._ensureOpen();
    const row = this.db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id);
    return row ? this._mapTask(row) : null;
  }

  listTasks({ limit = 50, sessionId = null, status = null } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 50));
    if (!max) return [];
    const clauses = [];
    const params = [];
    if (sessionId) {
      clauses.push('sessionId = ?');
      params.push(sessionId);
    }
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return this.db.prepare(`SELECT * FROM agent_tasks ${where} ORDER BY updatedAt DESC, id ASC LIMIT ?`)
      .all(...params, max)
      .map((row) => this._mapTask(row));
  }

  updateTask(id, patch = {}) {
    this._ensureOpen();
    const existing = this.db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id);
    if (!existing) return null;
    const current = this._mapTask(existing);
    const status = typeof patch.status === 'string' && patch.status.trim() ? patch.status.trim().slice(0, 40) : current.status;
    const steps = patch.steps === undefined ? current.steps : Math.max(0, toInt(patch.steps, current.steps));
    const lastVerifiedStep = patch.lastVerifiedStep === undefined
      ? current.lastVerifiedStep
      : Math.max(0, toInt(patch.lastVerifiedStep, current.lastVerifiedStep));
    const evidence = patch.evidence === undefined ? current.evidence : (Array.isArray(patch.evidence) ? patch.evidence : current.evidence);
    const reflections = patch.reflections === undefined ? current.reflections : (Array.isArray(patch.reflections) ? patch.reflections : current.reflections);
    const answer = patch.answer === undefined ? current.answer : patch.answer;
    const error = patch.error === undefined ? current.error : patch.error;
    const resumedFrom = patch.resumedFrom === undefined ? current.resumedFrom : patch.resumedFrom;
    let lastProgressAt = current.lastProgressAt;
    if (patch.lastProgressAt !== undefined) {
      if (patch.lastProgressAt === null) lastProgressAt = null;
      else if (typeof patch.lastProgressAt === 'string' && patch.lastProgressAt.trim()) lastProgressAt = patch.lastProgressAt.trim();
      else if (Number.isFinite(Number(patch.lastProgressAt))) lastProgressAt = new Date(Number(patch.lastProgressAt)).toISOString();
    }
    const finishedAt = patch.finishedAt === undefined ? current.finishedAt : patch.finishedAt;
    const ts = nowIso();
    this.db.prepare(`UPDATE agent_tasks SET status = ?, steps = ?, lastVerifiedStep = ?, evidence = ?, reflections = ?,
      answer = ?, error = ?, resumedFrom = ?, lastProgressAt = ?, updatedAt = ?, finishedAt = ? WHERE id = ?`)
      .run(status, steps, lastVerifiedStep, safeJson(evidence), safeJson(reflections), answer ?? null, error ?? null,
        resumedFrom ?? null, lastProgressAt ?? null, ts, finishedAt ?? null, id);
    return this.getTask(id);
  }

  finishTask(id, patch = {}) {
    this._ensureOpen();
    const status = typeof patch.status === 'string' && patch.status.trim() ? patch.status.trim() : 'completed';
    return this.updateTask(id, { ...patch, status, finishedAt: patch.finishedAt ?? nowIso() });
  }

  // --- Audit / export ------------------------------------------------------

  // --- Usage / cost ledger ---------------------------------------------------

  _mapUsage(row) {
    return {
      id: row.id,
      createdAt: row.createdAt,
      sessionId: row.sessionId ?? null,
      runId: row.runId ?? null,
      agent: row.agent || 'spa',
      provider: row.provider ?? null,
      model: row.model ?? null,
      inputTokens: Number(row.inputTokens) || 0,
      outputTokens: Number(row.outputTokens) || 0,
      totalTokens: Number(row.totalTokens) || 0,
      costUsd: row.costUsd === null || row.costUsd === undefined ? null : Number(row.costUsd),
      source: row.source ?? null,
      metadata: parseJson(row.metadata, null),
    };
  }

  /** Persist one token-usage record (main agent run or delegated worker). */
  recordUsage(entry = {}) {
    this._ensureOpen();
    const int = (v) => Math.max(0, Math.round(Number(v) || 0));
    const inputTokens = int(entry.inputTokens ?? entry.input ?? entry.promptTokens);
    const outputTokens = int(entry.outputTokens ?? entry.output ?? entry.completionTokens);
    const totalTokens = Math.max(int(entry.totalTokens ?? entry.total), inputTokens + outputTokens);
    const costRaw = entry.costUsd ?? entry.cost ?? null;
    const costUsd = costRaw === null || costRaw === undefined || !Number.isFinite(Number(costRaw))
      ? null
      : Math.max(0, Number(costRaw));
    const createdAt = typeof entry.createdAt === 'string' && entry.createdAt ? entry.createdAt : nowIso();
    const agent = typeof entry.agent === 'string' && entry.agent.trim() ? entry.agent.trim().slice(0, 80) : 'spa';
    const provider = typeof entry.provider === 'string' && entry.provider ? entry.provider.slice(0, 120) : null;
    const model = typeof entry.model === 'string' && entry.model ? entry.model.slice(0, 200) : null;
    const sessionId = typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : null;
    const runId = typeof entry.runId === 'string' && entry.runId ? entry.runId : null;
    const source = typeof entry.source === 'string' && entry.source ? entry.source.slice(0, 80) : null;
    const metadata = entry.metadata && typeof entry.metadata === 'object' ? safeJson(entry.metadata) : null;
    const info = this.db.prepare(`INSERT INTO usage_ledger
      (createdAt, sessionId, runId, agent, provider, model, inputTokens, outputTokens, totalTokens, costUsd, source, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(createdAt, sessionId, runId, agent, provider, model, inputTokens, outputTokens, totalTokens, costUsd, source, metadata);
    const row = this.db.prepare('SELECT * FROM usage_ledger WHERE id = ?').get(Number(info.lastInsertRowid));
    return this._mapUsage(row);
  }

  _usageWhere({ sessionId = null, agent = null, provider = null, since = null } = {}) {
    const clauses = [];
    const params = [];
    if (sessionId) { clauses.push('sessionId = ?'); params.push(sessionId); }
    if (agent) { clauses.push('agent = ?'); params.push(agent); }
    if (provider) { clauses.push('provider = ?'); params.push(provider); }
    if (since) {
      const d = new Date(since);
      if (!Number.isNaN(d.getTime())) {
        clauses.push('createdAt >= ?');
        params.push(d.toISOString());
      }
    }
    return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params };
  }

  listUsage({ limit = 100, offset = 0, sessionId = null, agent = null, provider = null, since = null } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 100));
    if (!max) return [];
    const skip = Math.max(0, toInt(offset, 0));
    const { where, params } = this._usageWhere({ sessionId, agent, provider, since });
    const rows = this.db.prepare(`SELECT * FROM usage_ledger ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, max, skip);
    return rows.map((row) => this._mapUsage(row));
  }

  usageSummary({ since = null, sessionId = null, agent = null, provider = null } = {}) {
    this._ensureOpen();
    const { where, params } = this._usageWhere({ sessionId, agent, provider, since });
    const totals = this.db.prepare(`SELECT COUNT(*) AS entries,
      COALESCE(SUM(inputTokens), 0) AS inputTokens,
      COALESCE(SUM(outputTokens), 0) AS outputTokens,
      COALESCE(SUM(totalTokens), 0) AS totalTokens,
      COALESCE(SUM(costUsd), 0) AS costUsd,
      COALESCE(SUM(CASE WHEN costUsd IS NOT NULL THEN 1 ELSE 0 END), 0) AS costEntries
      FROM usage_ledger ${where}`).get(...params) || {};
    const group = (column) => {
      const rows = this.db.prepare(`SELECT ${column} AS k, COUNT(*) AS entries,
        COALESCE(SUM(inputTokens), 0) AS inputTokens,
        COALESCE(SUM(outputTokens), 0) AS outputTokens,
        COALESCE(SUM(totalTokens), 0) AS totalTokens,
        COALESCE(SUM(costUsd), 0) AS costUsd, MAX(costUsd IS NOT NULL) AS hasCost
        FROM usage_ledger ${where} GROUP BY ${column} ORDER BY totalTokens DESC`).all(...params);
      const out = {};
      for (const row of rows) {
        const key = row.k ?? 'unknown';
        out[key] = {
          entries: Number(row.entries) || 0,
          inputTokens: Number(row.inputTokens) || 0,
          outputTokens: Number(row.outputTokens) || 0,
          totalTokens: Number(row.totalTokens) || 0,
          costUsd: row.hasCost ? Number(row.costUsd) || 0 : null,
        };
      }
      return out;
    };
    const dayRows = this.db.prepare(`SELECT substr(createdAt, 1, 10) AS day, COUNT(*) AS entries,
      COALESCE(SUM(inputTokens), 0) AS inputTokens,
      COALESCE(SUM(outputTokens), 0) AS outputTokens,
      COALESCE(SUM(totalTokens), 0) AS totalTokens,
      COALESCE(SUM(costUsd), 0) AS costUsd
      FROM usage_ledger ${where} GROUP BY substr(createdAt, 1, 10) ORDER BY day DESC LIMIT 30`).all(...params);
    return {
      entries: Number(totals.entries) || 0,
      inputTokens: Number(totals.inputTokens) || 0,
      outputTokens: Number(totals.outputTokens) || 0,
      totalTokens: Number(totals.totalTokens) || 0,
      costUsd: Number(totals.costEntries) > 0 ? Number(totals.costUsd) || 0 : null,
      byAgent: group('agent'),
      byProvider: group('provider'),
      byModel: group('model'),
      byDay: dayRows.map((row) => ({
        day: row.day,
        entries: Number(row.entries) || 0,
        inputTokens: Number(row.inputTokens) || 0,
        outputTokens: Number(row.outputTokens) || 0,
        totalTokens: Number(row.totalTokens) || 0,
        costUsd: Number(row.costUsd) || 0,
      })),
    };
  }

  // --- Audit / export ------------------------------------------------------

  audit(entry = {}) {
    this._ensureOpen();
    const sessionId = entry.sessionId ?? null;
    const type = typeof entry.type === 'string' ? entry.type : String(entry.type ?? 'event');
    const data = safeJson(entry.data ?? null);
    const createdAt = nowIso();
    this.db.prepare('INSERT INTO audit (sessionId, type, data, createdAt) VALUES (?, ?, ?, ?)')
      .run(sessionId, type, data, createdAt);
    return { sessionId, type, data: parseJson(data, null), createdAt };
  }

  _auditWhere({ sessionId = null, type = null, since = null } = {}) {
    const clauses = [];
    const params = [];
    if (sessionId !== null && sessionId !== undefined) {
      clauses.push('sessionId = ?');
      params.push(sessionId);
    }
    if (type !== null && type !== undefined) {
      const list = (Array.isArray(type) ? type : [type]).filter((t) => typeof t === 'string' && t);
      if (list.length) {
        clauses.push(`type IN (${list.map(() => '?').join(', ')})`);
        params.push(...list);
      }
    }
    if (since !== null && since !== undefined && since !== '') {
      let sinceIso = null;
      if (typeof since === 'string') sinceIso = since;
      else {
        const d = new Date(since);
        if (!Number.isNaN(d.getTime())) sinceIso = d.toISOString();
      }
      if (sinceIso) {
        clauses.push('createdAt >= ?');
        params.push(sinceIso);
      }
    }
    return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params };
  }

  listAudit({ limit = 100, sessionId = null, type = null, since = null, offset = 0 } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 100));
    if (!max) return [];
    const skip = Math.max(0, toInt(offset, 0));
    const { where, params } = this._auditWhere({ sessionId, type, since });
    const rows = this.db.prepare(`SELECT * FROM audit ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, max, skip);
    return rows.map((row) => this._mapAudit(row));
  }

  getAuditCount({ sessionId = null, type = null, since = null } = {}) {
    this._ensureOpen();
    const { where, params } = this._auditWhere({ sessionId, type, since });
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM audit ${where}`).get(...params);
    return Number(row?.n) || 0;
  }

  pruneAudit({ maxEntries = 5000, retentionDays = 30 } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(maxEntries, 5000));
    const days = Math.max(0, toInt(retentionDays, 30));
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    let deleted = 0;
    this._tx(() => {
      const old = this.db.prepare('DELETE FROM audit WHERE createdAt < ?').run(cutoff);
      deleted += Number(old.changes) || 0;
      if (max === 0) {
        const all = this.db.prepare('DELETE FROM audit').run();
        deleted += Number(all.changes) || 0;
      } else {
        const extra = this.db.prepare(`DELETE FROM audit WHERE id NOT IN (
          SELECT id FROM audit ORDER BY id DESC LIMIT ?
        )`).run(max);
        deleted += Number(extra.changes) || 0;
      }
    });
    return { deleted };
  }

  exportData() {
    this._ensureOpen();
    return {
      exportedAt: nowIso(),
      sessions: this.db.prepare('SELECT * FROM sessions ORDER BY createdAt ASC, id ASC').all().map((r) => this._mapSession(r)),
      messages: this.db.prepare('SELECT * FROM messages ORDER BY sessionId ASC, seq ASC').all().map((r) => this._mapMessage(r)),
      memories: this.db.prepare('SELECT * FROM memories ORDER BY createdAt ASC, id ASC').all().map((r) => this._mapMemory(r)),
      profile: this.listProfile(),
      links: this.db.prepare('SELECT fromId, toId, relation, weight, createdAt FROM memory_links ORDER BY createdAt ASC, fromId ASC, toId ASC')
        .all()
        .map((r) => ({
          fromId: r.fromId,
          toId: r.toId,
          relation: r.relation,
          weight: Number(r.weight),
          createdAt: r.createdAt,
        })),
      tasks: this.db.prepare('SELECT * FROM agent_tasks ORDER BY createdAt ASC, id ASC').all().map((r) => this._mapTask(r)),
    };
  }

  close() {
    if (this.db) {
      try { this.db.close(); } finally { this.db = null; this.ftsMode = null; }
    }
  }
}
