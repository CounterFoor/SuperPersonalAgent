/**
 * Memory cognition helpers: durable memory extraction and conversation summarization.
 * All LLM calls are injected via `complete(prompt, { system })`; never throws.
 */

const ALLOWED_KINDS = new Set(['fact', 'preference', 'profile', 'event', 'procedure', 'insight']);
const MAX_MEMORIES = 6;
const MAX_PROFILE = 6;
const MAX_SUMMARY_CHARS = 1200;

const EXTRACT_SYSTEM = `你是 SPA 个人智能体的长期记忆整理器。请根据一段对话，只提取值得长期保留的信息。

要求：
1. 只记录关于用户的长期事实、偏好、个人档案、重要事件、目标、常用方法或经验洞察。
2. 忽略寒暄、客套、一次性琐事、临时问题、助手自己的复述，以及对话中无关紧要的细节。
3. 绝对不要记录敏感凭据：密码、API key、令牌、私钥、验证码、身份证号、银行卡号等。
4. kind 只能是以下之一：fact | preference | profile | event | procedure | insight。
5. importance 为 0 到 1 之间的小数，表示长期价值（默认 0.5；档案条目默认 0.7）。
6. 最多输出 6 条 memories 和 6 条 profile；没有可保存内容时返回空数组。
7. 只输出一个严格的 JSON 对象，不要任何解释、前后缀或 Markdown 代码块：
{"memories":[{"content":"...","kind":"fact","importance":0.7}],"profile":[{"key":"...","value":"...","importance":0.7}]}`;

const SUMMARY_SYSTEM = `你是 SPA 个人智能体的对话压缩器。请把较早的对话压缩成一段中文摘要，长度不超过 1200 字。

必须保留：
- 用户提到的事实、偏好和长期背景
- 已经做出的决定与结论
- 尚未完成的任务、待办和约定
- 关键的工具调用结果或重要数据

忽略寒暄、重复内容和无价值的过程细节。不记录密码、API key 等敏感凭据。只输出摘要正文，不要解释或代码块。`;

/** Collect candidate JSON values from raw LLM text (including reasoning/fences). */
function jsonCandidates(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const candidates = [];

  const tryParse = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };

  const direct = tryParse(text);
  if (direct !== undefined) candidates.push(direct);

  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const parsed = tryParse(match[1].trim());
    if (parsed !== undefined) candidates.push(parsed);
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
          const parsed = tryParse(text.slice(start, i + 1));
          if (parsed !== undefined) candidates.push(parsed);
          break;
        }
      }
    }
  }

  return candidates;
}

/** Pick the most plausible extraction payload from LLM output. */
function parseExtraction(raw) {
  const candidates = jsonCandidates(raw);
  for (const value of candidates) {
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        (Array.isArray(value.memories) || Array.isArray(value.profile)
          || (value.profile && typeof value.profile === 'object' && !Array.isArray(value.profile))
          || Array.isArray(value.operations) || Array.isArray(value.ops))) {
      return value;
    }
  }
  for (const value of candidates) {
    if (Array.isArray(value)) return { memories: value, profile: [] };
    if (value && typeof value === 'object') return value;
  }
  throw new Error('无法解析模型返回的 JSON');
}

function clampImportance(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
}

function cleanText(value, maxChars) {
  return typeof value === 'string' ? value.trim().slice(0, maxChars) : '';
}

function profileContext(profile) {
  if (!Array.isArray(profile) || profile.length === 0) return '（暂无）';
  return profile.slice(0, 30).map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') {
      return `${entry.key ?? ''}: ${entry.value ?? ''}`.trim();
    }
    return '';
  }).filter(Boolean).join('\n');
}

function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function optionalIso(value, maxChars = 80) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxChars) : undefined;
}

function withValidity(payload, item) {
  const out = { ...payload };
  const validFrom = optionalIso(item.validFrom);
  const validTo = optionalIso(item.validTo);
  if (validFrom !== undefined) out.validFrom = validFrom;
  if (validTo !== undefined) out.validTo = validTo;
  return out;
}

function normalizedKind(value) {
  const kind = String(value || '').toLowerCase();
  return ALLOWED_KINDS.has(kind) ? kind : 'fact';
}

/**
 * Extract durable memories and profile updates from a single exchange.
 * Never throws; all failures are collected in `errors`.
 */
export async function extractMemories({
  complete,
  memory,
  sessionId,
  userText = '',
  assistantText = '',
  existingProfile = [],
  config = {},
  propose = false,
} = {}) {
  const result = { memories: [], profile: [], errors: [], operations: [], invalidated: [] };
  if (typeof complete !== 'function') {
    result.errors.push('缺少 complete 函数');
    return result;
  }

  try {
    const prompt = [
      '已有用户档案：',
      profileContext(existingProfile),
      '',
      '用户消息：',
      cleanText(userText, 8000) || '（空）',
      '',
      '助手回复：',
      cleanText(assistantText, 8000) || '（空）',
      '',
      '请按要求输出严格 JSON：',
    ].join('\n');

    const raw = await complete(prompt, { system: EXTRACT_SYSTEM });
    const parsed = parseExtraction(raw);

    const rawMemories = Array.isArray(parsed.memories) ? parsed.memories : [];
    const rawProfile = Array.isArray(parsed.profile)
      ? parsed.profile
      : (parsed.profile && typeof parsed.profile === 'object'
        ? Object.entries(parsed.profile).map(([key, value]) => (
          value && typeof value === 'object' ? { key, ...value } : { key, value }
        ))
        : []);
    const rawOperations = Array.isArray(parsed.operations)
      ? parsed.operations
      : (Array.isArray(parsed.ops) ? parsed.ops : []);

    for (const item of rawMemories.slice(0, MAX_MEMORIES)) {
      if (!item || typeof item !== 'object') continue;
      const content = cleanText(item.content, 2000);
      if (!content) continue;
      const kind = normalizedKind(item.kind);
      const importance = clampImportance(item.importance, 0.5);
      try {
        const payload = withValidity({
          content,
          kind,
          importance,
          source: 'reflection',
          sessionId,
        }, item);
        const saved = propose && typeof memory.proposeMemory === 'function'
          ? await memory.proposeMemory({ ...payload, confidence: importance })
          : await memory.addMemory(payload);
        result.memories.push(saved);
      } catch (err) {
        result.errors.push(`保存记忆失败: ${errMessage(err)}`);
      }
    }

    for (const item of rawProfile.slice(0, MAX_PROFILE)) {
      if (!item || typeof item !== 'object') continue;
      const key = cleanText(item.key, 120);
      const value = cleanText(item.value, 1000);
      if (!key || !value) continue;
      const importance = clampImportance(item.importance, 0.7);
      try {
        const saved = await memory.setProfile(key, value, { importance });
        const entry = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
        result.profile.push({
          ...entry,
          key: entry.key ?? key,
          value: entry.value ?? value,
          importance: entry.importance ?? importance,
        });
      } catch (err) {
        result.errors.push(`保存用户档案失败: ${errMessage(err)}`);
      }
    }

    const saveNew = async (payload, importance) => {
      if (propose && memory && typeof memory.proposeMemory === 'function') {
        return memory.proposeMemory({ ...payload, confidence: importance });
      }
      return memory.addMemory(payload);
    };

    for (const item of rawOperations.slice(0, 50)) {
      if (!item || typeof item !== 'object') continue;
      const op = typeof item.op === 'string' ? item.op.trim().toLowerCase() : '';
      const targetId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null;
      try {
        if (op === 'add') {
          const content = cleanText(item.content, 2000);
          if (!content) {
            result.operations.push({ op, id: null, skipped: 'empty_content' });
            continue;
          }
          const kind = normalizedKind(item.kind);
          const importance = clampImportance(item.importance, 0.5);
          const saved = await saveNew(withValidity({
            content, kind, importance, source: 'reflection', sessionId,
          }, item), importance);
          result.memories.push(saved);
          result.operations.push({
            op, id: saved?.id ?? null, action: saved?.action ?? null, memory: saved?.memory ?? null,
          });
        } else if (op === 'update') {
          const content = cleanText(item.content, 2000);
          if (!targetId || !content) {
            result.operations.push({ op, id: targetId, skipped: !targetId ? 'missing_id' : 'empty_content' });
            continue;
          }
          const kind = item.kind === undefined || item.kind === null || item.kind === ''
            ? undefined
            : normalizedKind(item.kind);
          const importance = item.importance === undefined || item.importance === null || item.importance === ''
            ? undefined
            : clampImportance(item.importance, 0.5);
          if (propose && memory && typeof memory.proposeMemory === 'function') {
            const reason = `update:${targetId}`;
            const current = typeof memory.getMemory === 'function' ? memory.getMemory(targetId) : null;
            const proposalKind = kind || (current && ALLOWED_KINDS.has(current.kind) ? current.kind : 'fact');
            const proposalImportance = importance === undefined
              ? (current && Number.isFinite(Number(current.importance)) ? Number(current.importance) : 0.5)
              : importance;
            const saved = await memory.proposeMemory(withValidity({
              content,
              kind: proposalKind,
              importance: proposalImportance,
              source: 'reflection',
              sessionId,
              conflictWith: [targetId],
              reason,
              confidence: proposalImportance,
            }, item));
            result.memories.push(saved);
            result.operations.push({
              op,
              id: saved?.id ?? null,
              replaces: targetId,
              conflictWith: [targetId],
              reason,
              action: saved?.action ?? null,
              memory: saved?.memory ?? null,
            });
          } else if (memory && typeof memory.updateMemory === 'function') {
            const base = { content };
            if (kind !== undefined) base.kind = kind;
            if (importance !== undefined) base.importance = importance;
            const patch = withValidity(base, item);
            const updated = await memory.updateMemory(targetId, patch);
            if (!updated) {
              result.errors.push(`更新记忆失败: 未找到 ${targetId}`);
              result.operations.push({ op, id: targetId, error: 'not_found' });
              continue;
            }
            result.memories.push({ id: targetId, action: 'updated', memory: updated });
            result.operations.push({ op, id: targetId, replaces: targetId, action: 'updated', memory: updated });
          } else {
            const saved = await saveNew(withValidity({
              content, kind, importance, source: 'reflection', sessionId,
            }, item), importance);
            result.memories.push(saved);
            result.operations.push({
              op, id: saved?.id ?? null, replaces: targetId, fallback: 'add', action: saved?.action ?? null,
            });
          }
        } else if (op === 'invalidate') {
          if (!targetId) {
            result.operations.push({ op, id: null, skipped: 'missing_id' });
            continue;
          }
          const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim().slice(0, 500) : 'invalidated';
          const validTo = optionalIso(item.validTo) || new Date().toISOString();
          let ok = true;
          if (memory && typeof memory.updateMemory === 'function') {
            const updated = await memory.updateMemory(targetId, { validTo, supersededReason: reason });
            ok = Boolean(updated);
          } else if (memory && typeof memory.supersedeMemory === 'function') {
            const res = await memory.supersedeMemory(targetId, null, reason);
            ok = res !== false;
          } else {
            ok = false;
          }
          if (!ok) {
            result.errors.push(`使记忆失效失败: 未找到 ${targetId}`);
            result.operations.push({ op, id: targetId, error: 'not_found' });
            continue;
          }
          result.invalidated.push({ id: targetId, validTo, reason });
          result.operations.push({ op, id: targetId, validTo, reason });
        } else if (op === 'supersede') {
          const oldId = targetId || (typeof item.oldId === 'string' && item.oldId.trim() ? item.oldId.trim() : null);
          if (!oldId) {
            result.operations.push({ op, id: null, skipped: 'missing_id' });
            continue;
          }
          const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim().slice(0, 500) : `superseded by ${item.newId || ''}`.trim();
          let newId = typeof item.newId === 'string' && item.newId.trim() ? item.newId.trim() : null;
          let created = null;
          const content = cleanText(item.content, 2000);
          if (!newId && content) {
            const kind = normalizedKind(item.kind);
            const importance = clampImportance(item.importance, 0.5);
            created = await saveNew(withValidity({
              content, kind, importance, source: 'reflection', sessionId,
            }, item), importance);
            if (created) result.memories.push(created);
            newId = created?.id ?? null;
          }
          let ok = true;
          if (!newId) {
            ok = false;
          } else if (memory && typeof memory.supersedeMemory === 'function') {
            const res = await memory.supersedeMemory(oldId, newId, reason);
            ok = res !== false;
          } else if (memory && typeof memory.updateMemory === 'function') {
            const updated = await memory.updateMemory(oldId, { supersededBy: newId, supersededReason: reason });
            ok = Boolean(updated);
          } else {
            ok = false;
          }
          if (!ok) {
            result.errors.push(`替换记忆失败: ${oldId}`);
            result.operations.push({ op, id: oldId, newId, error: 'failed' });
            continue;
          }
          result.invalidated.push({ id: oldId, supersededBy: newId, reason });
          result.operations.push({ op, id: oldId, newId, reason, createdId: created?.id ?? undefined });
        } else {
          result.errors.push(`未知记忆操作: ${op || '(empty)'}`);
          result.operations.push({ op, id: targetId, error: 'unknown_op' });
        }
      } catch (err) {
        result.errors.push(`记忆操作失败(${op || 'unknown'}): ${errMessage(err)}`);
        result.operations.push({ op, id: targetId, error: errMessage(err) });
      }
    }

    // Legacy format: { memories, profile, invalidate: [id | { id, validTo?, reason? }] }
    const legacyInvalidate = Array.isArray(parsed.invalidate) ? parsed.invalidate : [];
    for (const item of legacyInvalidate.slice(0, 50)) {
      const targetId = typeof item === 'string' && item.trim()
        ? item.trim()
        : (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null);
      if (!targetId) continue;
      try {
        const reason = item && typeof item === 'object' && typeof item.reason === 'string' && item.reason.trim()
          ? item.reason.trim().slice(0, 500)
          : 'invalidated';
        const validTo = (item && typeof item === 'object' && optionalIso(item.validTo)) || new Date().toISOString();
        let ok = true;
        if (memory && typeof memory.updateMemory === 'function') {
          const updated = await memory.updateMemory(targetId, { validTo, supersededReason: reason });
          ok = Boolean(updated);
        } else if (memory && typeof memory.supersedeMemory === 'function') {
          const res = await memory.supersedeMemory(targetId, null, reason);
          ok = res !== false;
        } else {
          ok = false;
        }
        if (!ok) {
          result.errors.push(`使记忆失效失败: 未找到 ${targetId}`);
          continue;
        }
        result.invalidated.push({ id: targetId, validTo, reason });
        result.operations.push({ op: 'invalidate', id: targetId, validTo, reason, legacy: true });
      } catch (err) {
        result.errors.push(`使记忆失效失败: ${errMessage(err)}`);
      }
    }
  } catch (err) {
    result.errors.push(`记忆提炼失败: ${errMessage(err)}`);
  }

  return result;
}

/**
 * Compact older conversation messages into a Chinese summary (<= 1200 chars).
 * Returns previousSummary on any failure or empty result.
 */
export async function summarizeMessages({
  complete,
  messages,
  previousSummary = '',
  config = {},
} = {}) {
  const fallback = typeof previousSummary === 'string' ? previousSummary : '';
  if (typeof complete !== 'function') return fallback;

  try {
    const list = Array.isArray(messages) ? messages : [];
    const lines = list
      .filter((m) => m && typeof m === 'object')
      .map((m) => `${String(m.role || 'unknown')}: ${cleanText(m.content, 3000)}`);
    const dialogue = lines.join('\n').slice(-24000);

    const prompt = [
      previousSummary ? `已有摘要：\n${previousSummary}\n` : '',
      '需要压缩的对话：',
      dialogue || '（空）',
      '',
      '请输出不超过 1200 字的中文摘要：',
    ].filter(Boolean).join('\n');

    const raw = await complete(prompt, { system: SUMMARY_SYSTEM });
    if (typeof raw !== 'string' && typeof raw !== 'number') return fallback;
    let summary = String(raw).trim();
    const fenced = summary.match(/^```(?:markdown|md|text)?\s*([\s\S]*?)```$/i);
    if (fenced) summary = fenced[1].trim();
    summary = summary.slice(0, MAX_SUMMARY_CHARS).trim();
    return summary || fallback;
  } catch {
    return fallback;
  }
}
