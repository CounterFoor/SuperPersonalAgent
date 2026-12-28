import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VALID_ROLES = new Set(['user', 'assistant', 'tool', 'system']);
const VALID_KINDS = new Set(['fact', 'preference', 'profile', 'event', 'procedure', 'insight', 'document']);
const DEFAULT_HALF_LIFE_DAYS = 30;
const DEFAULT_DEDUPE_THRESHOLD = 0.92;
const DEFAULT_LINK_THRESHOLD = 0.55;
const DEFAULT_DIMS = 384;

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
        supersededBy TEXT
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
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sessionId TEXT,
        type TEXT NOT NULL,
        data TEXT,
        createdAt TEXT NOT NULL
      );
    `);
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

  createSession({ title, model = null } = {}) {
    this._ensureOpen();
    const id = randomUUID();
    const ts = nowIso();
    const finalTitle = typeof title === 'string' && title.trim() ? title.trim() : '新会话';
    this.db.prepare('INSERT INTO sessions (id, title, model, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .run(id, finalTitle, model ?? null, ts, ts);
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

  updateSession(id, { title, model } = {}) {
    this._ensureOpen();
    const existing = this.getSession(id);
    if (!existing) return null;
    const nextTitle = title === undefined ? existing.title : (typeof title === 'string' && title.trim() ? title.trim() : existing.title);
    const nextModel = model === undefined ? existing.model : (model ?? null);
    const ts = nowIso();
    this.db.prepare('UPDATE sessions SET title = ?, model = ?, updatedAt = ? WHERE id = ?')
      .run(nextTitle, nextModel, ts, id);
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

  async addMemory({ content, kind = 'fact', importance = 0.5, source = 'user', tags = [], sessionId = null, dedupe = true } = {}) {
    this._ensureOpen();
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) return { id: null, action: 'skipped', memory: null };
    const k = VALID_KINDS.has(kind) ? kind : 'fact';
    const imp = clamp01(importance);
    const src = typeof source === 'string' ? source : 'user';
    const tagList = normalizeTags(tags);
    const vec = await this._embedOne(text);
    const ts = nowIso();

    if (dedupe !== false) {
      const existing = this.db.prepare('SELECT * FROM memories WHERE supersededBy IS NULL AND kind = ?').all(k);
      let best = null;
      let bestSim = -Infinity;
      for (const row of existing) {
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
        this._tx(() => {
          this.db.prepare(`UPDATE memories SET importance = ?, tags = ?, accessCount = accessCount + 1,
            lastAccessedAt = ?, updatedAt = ? WHERE id = ?`)
            .run(mergedImportance, JSON.stringify(mergedTags), ts, ts, best.id);
          this._updateFts(best.rowid, best.content, mergedTags);
        });
        return { id: best.id, action: 'merged', memory: this.getMemory(best.id) };
      }
    }

    const id = randomUUID();
    const sid = sessionId && this.getSession(sessionId) ? sessionId : null;
    const rowid = this._tx(() => {
      const info = this.db.prepare(`INSERT INTO memories
        (id, content, kind, importance, source, tags, sessionId, embedding, createdAt, updatedAt, lastAccessedAt, accessCount, supersededBy)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`)
        .run(id, text, k, imp, src, JSON.stringify(tagList), sid, JSON.stringify(vec), ts, ts);
      const rid = Number(info.lastInsertRowid);
      this._insertFts(rid, text, tagList);
      return rid;
    });

    const candidates = this.db.prepare('SELECT * FROM memories WHERE id != ? AND supersededBy IS NULL').all(id);
    const ranked = [];
    for (const row of candidates) {
      const ev = parseJson(row.embedding, null);
      if (!Array.isArray(ev) || ev.length !== vec.length) continue;
      const sim = cosine(vec, ev);
      if (sim >= this.linkThreshold) ranked.push({ id: row.id, sim });
    }
    ranked.sort((a, b) => b.sim - a.sim || a.id.localeCompare(b.id));
    for (const c of ranked.slice(0, 3)) this.linkMemories(id, c.id, 'similar', c.sim);

    return { id, action: 'added', memory: this.getMemory(id) };
  }

  getMemory(id) {
    this._ensureOpen();
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    return row ? this._mapMemory(row) : null;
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
    const ts = nowIso();
    this._tx(() => {
      if (content !== existing.content) {
        // Synchronous API: persist a deterministic lexical vector immediately, then refresh
        // with the injected embedder asynchronously if one is available.
        const lexicalVec = this._embedFallback(content);
        this._updateFts(existing.rowid, content, tags);
        this.db.prepare(`UPDATE memories SET content = ?, importance = ?, kind = ?, tags = ?, embedding = ?, updatedAt = ? WHERE id = ?`)
          .run(content, importance, kind, JSON.stringify(tags), JSON.stringify(lexicalVec), ts, id);
      } else {
        this._updateFts(existing.rowid, content, tags);
        this.db.prepare('UPDATE memories SET importance = ?, kind = ?, tags = ?, updatedAt = ? WHERE id = ?')
          .run(importance, kind, JSON.stringify(tags), ts, id);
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

  _selectMemoryRows({ kind = null, includeSuperseded = false } = {}) {
    const clauses = [];
    const params = [];
    if (!includeSuperseded) clauses.push('supersededBy IS NULL');
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return this.db.prepare(`SELECT * FROM memories ${where} ORDER BY updatedAt DESC, id ASC`).all(...params);
  }

  listMemories({ limit = 50, offset = 0, kind = null, includeSuperseded = false } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 50));
    const skip = Math.max(0, toInt(offset, 0));
    if (!max) return [];
    const clauses = [];
    const params = [];
    if (!includeSuperseded) clauses.push('supersededBy IS NULL');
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

  async searchMemories(query, { k = 6, kind = null, includeSuperseded = false } = {}) {
    this._ensureOpen();
    const limit = Math.max(0, toInt(k, 6));
    if (!limit) return [];
    const rows = this._selectMemoryRows({ kind, includeSuperseded });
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
    return scored.slice(0, limit);
  }

  supersedeMemory(oldId, newId) {
    this._ensureOpen();
    if (!this.getMemory(oldId) || !this.getMemory(newId)) return false;
    const info = this.db.prepare('UPDATE memories SET supersededBy = ?, updatedAt = ? WHERE id = ?')
      .run(newId, nowIso(), oldId);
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
    const rows = this.db.prepare('SELECT kind, COUNT(*) AS n FROM memories WHERE supersededBy IS NULL GROUP BY kind').all();
    let total = 0;
    for (const r of rows) {
      const n = Number(r.n) || 0;
      byKind[r.kind] = (byKind[r.kind] || 0) + n;
      total += n;
    }
    const profile = this.db.prepare('SELECT COUNT(*) AS n FROM profile').get();
    return { total, byKind, profileEntries: Number(profile?.n) || 0 };
  }

  linkMemories(fromId, toId, relation = 'similar', weight = 1) {
    this._ensureOpen();
    if (fromId === toId || !this.getMemory(fromId) || !this.getMemory(toId)) return false;
    const rel = typeof relation === 'string' && relation.trim() ? relation.trim() : 'similar';
    const w = Number.isFinite(Number(weight)) ? Number(weight) : 1;
    this.db.prepare(`INSERT INTO memory_links (fromId, toId, relation, weight, createdAt) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(fromId, toId, relation) DO UPDATE SET weight = excluded.weight`)
      .run(fromId, toId, rel, w, nowIso());
    return true;
  }

  getLinkedMemories(id, { depth = 1, limit = 10 } = {}) {
    this._ensureOpen();
    if (!this.getMemory(id)) return [];
    const maxDepth = Math.max(1, toInt(depth, 1));
    const maxLimit = Math.max(0, toInt(limit, 10));
    if (!maxLimit) return [];
    const adj = new Map();
    const addEdge = (from, to, relation, weight) => {
      if (!adj.has(from)) adj.set(from, []);
      adj.get(from).push({ to, relation, weight });
    };
    const links = this.db.prepare('SELECT fromId, toId, relation, weight FROM memory_links').all();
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

  listProfile() {
    this._ensureOpen();
    return this.db.prepare('SELECT * FROM profile ORDER BY importance DESC, updatedAt DESC, key ASC')
      .all()
      .map((row) => ({
        key: row.key,
        value: row.value,
        importance: clamp01(row.importance),
        updatedAt: row.updatedAt,
      }));
  }

  setProfile(key, value, { importance = 0.7 } = {}) {
    this._ensureOpen();
    const k = typeof key === 'string' ? key.trim() : '';
    if (!k) return null;
    const v = typeof value === 'string' ? value.trim() : '';
    if (!v) {
      this.deleteProfile(k);
      return null;
    }
    const imp = clamp01(importance);
    const ts = nowIso();
    this.db.prepare(`INSERT INTO profile (key, value, importance, updatedAt) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, importance = excluded.importance, updatedAt = excluded.updatedAt`)
      .run(k, v, imp, ts);
    return this.listProfile().find((p) => p.key === k) || null;
  }

  deleteProfile(key) {
    this._ensureOpen();
    const info = this.db.prepare('DELETE FROM profile WHERE key = ?').run(key);
    return Number(info.changes) > 0;
  }

  getProfileText(limitChars = 4000) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limitChars, 4000));
    if (!max) return '';
    const lines = this.listProfile().map((p) => `${p.key}: ${p.value}`);
    const text = lines.join('\n');
    return [...text].length > max ? [...text].slice(0, max).join('').trimEnd() : text;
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

  listAudit({ limit = 100, sessionId = null } = {}) {
    this._ensureOpen();
    const max = Math.max(0, toInt(limit, 100));
    if (!max) return [];
    let rows;
    if (sessionId !== null && sessionId !== undefined) {
      rows = this.db.prepare('SELECT * FROM audit WHERE sessionId = ? ORDER BY id DESC LIMIT ?').all(sessionId, max);
    } else {
      rows = this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(max);
    }
    return rows.map((row) => this._mapAudit(row));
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
    };
  }

  close() {
    if (this.db) {
      try { this.db.close(); } finally { this.db = null; this.ftsMode = null; }
    }
  }
}
