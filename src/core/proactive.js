/**
 * S4 controlled proactive execution.
 *
 * The proactive engine reads a bounded slice of recent session, memory and task
 * context and asks an injected LLM completer for high-confidence follow-up
 * suggestions. Every accepted suggestion is stored as a *pending* memory
 * proposal (`kind: 'insight'`, `source: 'proactive'`). The engine never
 * approves a suggestion on its own: confirming or rejecting stays with the
 * user through the memory approval endpoints.
 */

const DEFAULTS = Object.freeze({
  enabled: false,
  intervalMs: 300000,
  confidenceThreshold: 0.75,
  maxCandidates: 5,
  maxContextChars: 6000,
  requireConfirmation: true,
});

const SECTION_KEYS = [
  'enabled',
  'intervalMs',
  'confidenceThreshold',
  'maxCandidates',
  'maxContextChars',
  'requireConfirmation',
  'requireConfirm',
];

const SYSTEM_PROMPT = [
  'You are the proactive assistant of a personal AI agent.',
  'Based only on the provided context, propose high-value, actionable follow-up suggestions for the user.',
  'Do not invent facts that are not present in the context.',
  'Respond with a single JSON object and nothing else, in this shape:',
  '{"candidates":[{"content":"...","confidence":0.0,"rationale":"...","tags":[]}]}',
  'Each confidence is a number between 0 and 1. Return at most the requested number of candidates.',
].join(' ');

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function toNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toBool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['false', '0', 'no', 'off'].includes(text)) return false;
    if (['true', '1', 'yes', 'on'].includes(text)) return true;
  }
  return Boolean(value);
}

function pickSection(config) {
  if (!config || typeof config !== 'object') return {};
  const agent = config.agent;
  if (agent && typeof agent === 'object' && agent.proactive && typeof agent.proactive === 'object') {
    return agent.proactive;
  }
  if (SECTION_KEYS.some((key) => Object.prototype.hasOwnProperty.call(config, key))) {
    return config;
  }
  if (config.proactive && typeof config.proactive === 'object') return config.proactive;
  return {};
}

/**
 * Normalize the proactive configuration from either a full config object
 * (`config.agent.proactive`) or the proactive section itself.
 */
export function proactiveConfig(config = {}) {
  const section = pickSection(config);
  const confirmRaw = section.requireConfirmation !== undefined
    ? section.requireConfirmation
    : section.requireConfirm;
  return {
    enabled: toBool(section.enabled, DEFAULTS.enabled),
    intervalMs: Math.max(30000, Math.round(toNumber(section.intervalMs, DEFAULTS.intervalMs))),
    confidenceThreshold: clamp(
      toNumber(section.confidenceThreshold, DEFAULTS.confidenceThreshold),
      0,
      1,
    ),
    maxCandidates: clamp(Math.round(toNumber(section.maxCandidates, DEFAULTS.maxCandidates)), 1, 20),
    maxContextChars: clamp(Math.round(toNumber(section.maxContextChars, DEFAULTS.maxContextChars)), 500, 20000),
    requireConfirmation: toBool(confirmRaw, DEFAULTS.requireConfirmation),
  };
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Pull candidate JSON values out of a model reply: a direct JSON document,
 * fenced JSON blocks, or balanced top-level `{...}` objects embedded in prose.
 */
function extractJsonValues(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const values = [];
  const direct = tryParseJson(text);
  if (direct !== undefined) values.push(direct);
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const parsed = tryParseJson(match[1].trim());
    if (parsed !== undefined) values.push(parsed);
  }
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const parsed = tryParseJson(text.slice(start, i + 1));
          if (parsed !== undefined) values.push(parsed);
          break;
        }
      }
    }
  }
  return values;
}

function extractCandidates(raw) {
  for (const value of extractJsonValues(raw)) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && Array.isArray(value.candidates)) {
      return value.candidates;
    }
  }
  return [];
}

function normalizeCandidate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const content = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!content) return null;
  const rawConfidence = Number(raw.confidence);
  const confidence = Number.isFinite(rawConfidence) ? clamp(rawConfidence, 0, 1) : 0;
  const rationale = typeof raw.rationale === 'string' ? raw.rationale.trim() : '';
  const tags = Array.isArray(raw.tags) ? raw.tags : [];
  return { content, confidence, rationale, tags };
}

function normalizeTags(tags) {
  const out = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const text = tag.trim();
    if (!text) continue;
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function clipText(value, max) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (text.length <= max) return text;
  return text.slice(0, max) + '…';
}

function buildContext({ sessions, memories, tasks, maxChars }) {
  const parts = [];
  let remaining = Math.max(0, Math.floor(Number(maxChars) || 0));
  const add = (line) => {
    if (remaining <= 0) return false;
    const text = line.endsWith('\n') ? line : line + '\n';
    if (text.length > remaining) {
      parts.push(text.slice(0, remaining));
      remaining = 0;
      return false;
    }
    parts.push(text);
    remaining -= text.length;
    return true;
  };

  add('[Recent sessions]');
  if (!sessions.length) add('(none)');
  for (const entry of sessions) {
    if (remaining <= 0) break;
    const session = entry.session || {};
    const title = typeof session.title === 'string' && session.title.trim()
      ? clipText(session.title, 120)
      : '(untitled)';
    add(`Session: ${title} (id=${session.id ?? 'unknown'})`);
    for (const message of entry.messages) {
      if (remaining <= 0) break;
      const text = clipText(message?.content, 400);
      if (!text) continue;
      add(`${message?.role || 'unknown'}: ${text}`);
    }
  }

  if (!add('[Active memories]')) return parts.join('').slice(0, maxChars);
  if (!memories.length) add('(none)');
  for (const memory of memories) {
    if (remaining <= 0) break;
    const text = clipText(memory?.content, 400);
    if (!text) continue;
    const importance = typeof memory.importance === 'number' ? memory.importance.toFixed(2) : '0.50';
    add(`- (${memory.kind || 'fact'}, importance=${importance}, id=${memory.id ?? ''}) ${text}`);
  }

  if (!add('[Pending tasks]')) return parts.join('').slice(0, maxChars);
  if (!tasks.length) add('(none)');
  for (const task of tasks) {
    if (remaining <= 0) break;
    const goal = clipText(task?.goal, 300);
    add(`- (${task?.status || 'pending'}) ${goal || '(no goal)'}`);
  }
  return parts.join('').slice(0, maxChars);
}

function buildPrompt(context, config) {
  return [
    'Review the context below and propose high-value, actionable follow-up suggestions.',
    'Ground every suggestion in the context; do not invent facts.',
    `Return at most ${config.maxCandidates} candidates. Only include candidates with confidence >= ${config.confidenceThreshold}.`,
    'Respond with JSON only: {"candidates":[{"content":"...","confidence":0.0,"rationale":"...","tags":[]}]}',
    '',
    '<context>',
    context || '(no context available)',
    '</context>',
  ].join('\n');
}

const TERMINAL_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'stalled',
  'unverified',
  'done',
]);

export class ProactiveEngine {
  constructor({ memory, complete, config = {}, audit = null, now = () => new Date() } = {}) {
    this.memory = memory || null;
    this.complete = typeof complete === 'function' ? complete : null;
    this.config = proactiveConfig(config);
    this.auditCallback = typeof audit === 'function' ? audit : null;
    this.now = typeof now === 'function' ? now : () => new Date();
  }

  _nowIso() {
    try {
      const value = this.now();
      const date = value instanceof Date ? value : new Date(value);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    } catch {
      /* fall through */
    }
    return new Date().toISOString();
  }

  _gatherContext() {
    const memory = this.memory || {};
    const sessions = [];
    let messageCount = 0;
    let memoryList = [];
    let taskList = [];

    let rawSessions = [];
    try {
      if (typeof memory.listSessions === 'function') rawSessions = memory.listSessions({ limit: 3 });
    } catch {
      rawSessions = [];
    }
    if (!Array.isArray(rawSessions)) rawSessions = [];
    for (const session of rawSessions.slice(0, 3)) {
      if (!session || typeof session !== 'object') continue;
      let messages = [];
      try {
        if (typeof memory.getMessages === 'function' && session.id) {
          messages = memory.getMessages(session.id, { limit: 12 });
        }
      } catch {
        messages = [];
      }
      if (!Array.isArray(messages)) messages = [];
      messages = messages.slice(-12);
      messageCount += messages.length;
      sessions.push({ session, messages });
    }

    try {
      if (typeof memory.listMemories === 'function') {
        memoryList = memory.listMemories({ limit: 20, status: 'active' });
      }
    } catch {
      memoryList = [];
    }
    if (!Array.isArray(memoryList)) memoryList = [];
    memoryList = memoryList.slice(0, 20);

    if (typeof memory.listTasks === 'function') {
      try {
        taskList = memory.listTasks({ limit: 20 });
      } catch {
        taskList = [];
      }
      if (!Array.isArray(taskList)) taskList = [];
      taskList = taskList
        .filter((task) => task && !TERMINAL_TASK_STATUSES.has(String(task.status || '').toLowerCase()))
        .slice(0, 20);
    }

    return {
      sessions,
      memories: memoryList,
      tasks: taskList,
      examined: {
        sessions: sessions.length,
        messages: messageCount,
        memories: memoryList.length,
      },
    };
  }

  async scan({ signal = null } = {}) {
    const config = this.config || proactiveConfig({});
    const result = {
      scannedAt: this._nowIso(),
      examined: { sessions: 0, messages: 0, memories: 0 },
      produced: [],
      skipped: [],
      candidates: [],
    };
    if (typeof this.complete !== 'function') return result;
    if (signal?.aborted) return result;

    const gathered = this._gatherContext();
    result.examined = gathered.examined;
    const context = buildContext({
      sessions: gathered.sessions,
      memories: gathered.memories,
      tasks: gathered.tasks,
      maxChars: config.maxContextChars,
    });
    const prompt = buildPrompt(context, config);

    let raw;
    try {
      raw = await this.complete(prompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 900,
        signal,
      });
    } catch {
      return result;
    }
    if (signal?.aborted) return result;

    const passing = [];
    for (const item of extractCandidates(raw)) {
      const candidate = normalizeCandidate(item);
      if (!candidate) continue;
      if (candidate.confidence < config.confidenceThreshold) continue;
      passing.push(candidate);
    }
    // Highest confidence first; ties keep the model's order (stable sort).
    passing.sort((a, b) => b.confidence - a.confidence);
    const selected = passing.slice(0, config.maxCandidates);

    for (const candidate of selected) {
      const rationale = candidate.rationale || 'proactive suggestion';
      let saved = null;
      try {
        saved = await this.memory.proposeMemory({
          content: candidate.content,
          kind: 'insight',
          importance: candidate.confidence,
          source: 'proactive',
          tags: normalizeTags(['proactive', ...candidate.tags]),
          confidence: candidate.confidence,
          reason: rationale,
        });
      } catch {
        saved = null;
      }
      const action = saved?.action || 'skipped';
      const id = saved?.id ?? saved?.memory?.id ?? null;
      const status = action === 'proposed' ? 'pending' : action;
      result.candidates.push({
        id,
        content: candidate.content,
        confidence: candidate.confidence,
        status,
      });
      if (action === 'proposed') {
        result.produced.push(id);
        const entry = {
          type: 'proactive_suggestion',
          data: { id, confidence: candidate.confidence, rationale },
        };
        try {
          if (typeof this.memory?.audit === 'function') this.memory.audit(entry);
        } catch {
          /* audit is best-effort */
        }
        try {
          if (typeof this.auditCallback === 'function') this.auditCallback(entry);
        } catch {
          /* audit is best-effort */
        }
      } else {
        result.skipped.push(id);
      }
    }
    return result;
  }
}

export default ProactiveEngine;
