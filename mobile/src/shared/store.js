/**
 * 移动端全局状态与动作（Vue 3 reactive）。
 * 所有页面共享同一个 store 单例与同一个 SpaClient 连接。
 *
 * 数据来源：主机网关 RPC（docs/P1_REMOTE_SPEC.md 第 5 节），
 * 事件：chat.event / run.finished / run.error。
 */
import { reactive } from 'vue';
import * as P from './protocol.js';
import * as storage from './storage.js';
import { parseInviteFromText } from './deeplink.js';
import { SpaClient } from './spa-client.js';
import { defaultSocketFactory } from './transport.js';

const MAX_RUNS = 20;
const MAX_LOG_LINES = 2000;
const MAX_AUDIT = 500;

export const state = reactive({
  theme: storage.loadTheme(),
  pairing: null, // {invite, identity, pinnedHostPub, pairedAt, label} —— 不直接展示 identity
  status: 'disconnected', // disconnected | connecting | handshaking | reconnecting | ready | error
  statusDetail: '',
  retryInMs: 0,
  attempt: 0,
  sessionId: null,
  latencyMs: null,
  lastError: null,

  // 首页总览
  state: null,
  loadingState: false,

  // 会话
  sessions: [],
  currentSessionId: null,
  messages: [], // 当前会话历史消息
  messagesLoading: false,
  summary: null,

  // 多并发 run：runId -> run
  runs: {},
  activeRunId: null,

  // 任务
  tasks: [],
  currentTask: null,
  taskLoading: false,

  // 记忆
  memories: [],
  memoryCursor: null,
  memoryLinkedIds: [],
  memoryQuery: '',
  memoryStatusFilter: '',
  memoryLoading: false,

  // 档案
  profile: [],
  profileLoading: false,

  // 更多
  tools: [],
  skills: [],
  audit: [],
  auditTotal: 0,
  auditType: '',
  stats: null,
  jobs: [],
  jobsLoading: false,
  jobOutput: {}, // jobId -> {stdout, stderr, ...}

  toast: '',
});

// ---- 客户端与事件接线 -----------------------------------------------------

let client = null;
let toastTimer = null;
let stateRefreshTimer = null;
let toolsRefreshTimer = null;

export function getClient() {
  if (client) return client;
  client = new SpaClient({
    socketFactory: (url) => defaultSocketFactory(url),
    rpcTimeoutMs: 20000,
    reconnectBaseMs: 1000,
    reconnectMaxMs: 30000,
  });
  wireClient(client);
  return client;
}

/** 测试或高级场景可注入自定义客户端的 socketFactory。 */
export function resetClientForTest(socketFactory) {
  if (client) client.disconnect();
  client = new SpaClient({ socketFactory });
  wireClient(client);
  return client;
}

function wireClient(c) {
  c.on('status', (info) => {
    state.status = info.state;
    state.retryInMs = info.retryInMs || 0;
    state.attempt = info.attempt || 0;
    if (info.url) state.statusDetail = info.url;
  });
  c.on('ready', (info) => {
    state.status = 'ready';
    state.retryInMs = 0;
    state.sessionId = info.sessionId;
    state.lastError = null;
    // 每次（重）连上后刷新关键数据
    refreshAllOnReady();
  });
  c.on('disconnected', (info) => {
    state.sessionId = null;
    state.statusDetail = info && info.detail ? String(info.detail) : state.statusDetail;
  });
  c.on('reconnecting', (info) => {
    state.status = 'reconnecting';
    state.retryInMs = info.delay;
    state.attempt = info.attempt;
  });
  c.on('fatal', (info) => {
    state.status = 'error';
    state.lastError = info;
    state.sessionId = null;
  });
  c.on('event', (name, data) => {
    if (name === 'chat.event') handleChatEvent(data || {});
    else if (name === 'run.finished') handleRunFinished(data || {});
    else if (name === 'run.error') handleRunError(data || {});
    else if (name === 'state.changed') scheduleStateRefresh();
  });
}

export function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  storage.saveTheme(state.theme);
  // #ifdef H5
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.setAttribute('data-theme', state.theme);
    }
  } catch { /* ignore */ }
  // #endif
}

export function toast(message, ms = 2200) {
  state.toast = String(message || '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { state.toast = ''; }, ms);
}

export function errorText(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}

// ---- 配对 / 连接 ----------------------------------------------------------

function resetSessionData() {
  state.sessions = [];
  state.currentSessionId = null;
  state.messages = [];
  state.summary = null;
  state.runs = {};
  state.activeRunId = null;
  state.tasks = [];
  state.currentTask = null;
  state.memories = [];
  state.memoryCursor = null;
  state.profile = [];
  state.tools = [];
  state.skills = [];
  state.audit = [];
  state.stats = null;
  state.jobs = [];
  state.state = null;
  state.sessionId = null;
}

/** 启动时调用：载入主题、已存配对并连接。 */
export function initApp() {
  applyTheme(storage.loadTheme());
  const pairing = storage.loadPairing();
  state.pairing = pairing ? publicPairing(pairing) : null;
  if (pairing) connectWithPairing(pairing);
}

function publicPairing(p) {
  return {
    invite: p.invite,
    pinnedHostPub: p.pinnedHostPub,
    pairedAt: p.pairedAt,
    label: p.label || '',
    devicePub: p.identity && p.identity.publicKeyB64 ? p.identity.publicKeyB64 : '',
  };
}

function connectWithPairing(fullPairing) {
  const c = getClient();
  c.disconnect();
  c.configure({
    invite: fullPairing.invite,
    identity: fullPairing.identity,
    pinnedHostPub: fullPairing.pinnedHostPub,
  });
  c.connect().catch((err) => {
    if (err && err.code === 'CLOSED') return;
    if (err && err.code !== 'DISCONNECTED') {
      state.lastError = { code: err.code || 'CONNECT_FAILED', message: errorText(err) };
    }
  });
}

/**
 * 粘贴/扫描得到的邀请文本 → 校验 → 生成并保存本机设备密钥 → 连接。
 * @param {string} text 邀请码 / spa://pair?d=... / https://...#pair=...
 * @returns {{ok:boolean, error?:string, invite?:object}}
 */
export function pairWithText(text) {
  const invite = parseInviteFromText(text);
  if (!invite) return { ok: false, error: '无法识别邀请码；请确认复制完整' };
  try {
    const prep = storage.preparePairing(invite);
    const saved = storage.savePairing(prep.pairing);
    state.pairing = publicPairing(saved);
    state.lastError = null;
    storage.clearPendingInvite();
    resetSessionData();
    connectWithPairing(saved);
    return { ok: true, invite: saved.invite };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

/** 更新本机显示的主机备注名（不影响协议）。 */
export function setPairingLabel(label) {
  const full = storage.loadPairing();
  if (!full) return;
  full.label = String(label || '').slice(0, 60);
  storage.savePairing(full);
  state.pairing = publicPairing(full);
}

/** 解除配对并清除本机设备密钥。 */
export function unpair() {
  const c = getClient();
  c.disconnect();
  storage.clearPairing();
  storage.clearPendingInvite();
  state.pairing = null;
  state.status = 'disconnected';
  state.lastError = null;
  resetSessionData();
}

/** 手动重连（致命错误后或用户点击重试）。 */
export function reconnectNow() {
  const full = storage.loadPairing();
  if (!full) return;
  state.lastError = null;
  connectWithPairing(full);
}

function scheduleStateRefresh() {
  if (stateRefreshTimer) return;
  stateRefreshTimer = setTimeout(() => {
    stateRefreshTimer = null;
    refreshState().catch(() => {});
  }, 800);
}

function scheduleToolsRefresh() {
  if (toolsRefreshTimer) return;
  toolsRefreshTimer = setTimeout(() => {
    toolsRefreshTimer = null;
    refreshJobs().catch(() => {});
  }, 1500);
}

function refreshAllOnReady() {
  refreshState().catch(() => {});
  refreshSessions().catch(() => {});
  if (state.currentSessionId) openSession(state.currentSessionId).catch(() => {});
  refreshJobs().catch(() => {});
}

// ---- 首页 / 总览 ----------------------------------------------------------

export async function refreshState() {
  if (state.status !== 'ready') return;
  state.loadingState = true;
  const t0 = Date.now();
  try {
    const res = await getClient().request('state.get');
    state.state = res || null;
    state.latencyMs = Date.now() - t0;
  } finally {
    state.loadingState = false;
  }
}

export async function ping() {
  if (state.status !== 'ready') return null;
  const t0 = Date.now();
  await getClient().request('ping');
  state.latencyMs = Date.now() - t0;
  return state.latencyMs;
}

// ---- 会话与对话 ------------------------------------------------------------

export async function refreshSessions() {
  if (state.status !== 'ready') return;
  const res = await getClient().request('sessions.list', { limit: 100 });
  state.sessions = Array.isArray(res && res.sessions) ? res.sessions : [];
}

export async function openSession(id) {
  if (!id) return;
  state.currentSessionId = id;
  state.messagesLoading = true;
  state.activeRunId = pickRunForSession(id);
  try {
    const res = await getClient().request('sessions.get', { id });
    if (state.currentSessionId !== id) return;
    const msgs = Array.isArray(res && res.messages) ? res.messages : [];
    state.messages = msgs.map(normalizeMessage);
    state.summary = res && res.summary ? res.summary : null;
    if (res && res.session) {
      const idx = state.sessions.findIndex((s) => s.id === id);
      if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...res.session };
    }
  } finally {
    state.messagesLoading = false;
  }
}

export function newConversation() {
  state.currentSessionId = null;
  state.messages = [];
  state.summary = null;
  state.activeRunId = null;
}

export async function deleteSession(id) {
  await getClient().request('sessions.delete', { id });
  state.sessions = state.sessions.filter((s) => s.id !== id);
  if (state.currentSessionId === id) newConversation();
}

function normalizeMessage(m) {
  if (!m || typeof m !== 'object') return { role: 'assistant', content: String(m ?? '') };
  const content = typeof m.content === 'string'
    ? m.content
    : (Array.isArray(m.content) ? m.content.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('\n') : '');
  return {
    ...m,
    role: m.role || 'assistant',
    content,
  };
}

function pickRunForSession(id) {
  const runs = Object.values(state.runs).filter((r) => r.sessionId === id);
  if (!runs.length) return null;
  const running = runs.find((r) => r.status === 'running');
  if (running) return running.runId;
  return runs[runs.length - 1].runId;
}

function ensureRun(runId, patch = {}) {
  if (!runId) return null;
  let run = state.runs[runId];
  if (!run) {
    run = {
      runId,
      sessionId: patch.sessionId || null,
      originSessionId: patch.originSessionId === undefined ? null : patch.originSessionId,
      follow: Boolean(patch.follow),
      provider: null,
      status: 'running',
      text: '',
      reasoning: '',
      tools: [],
      approvals: [],
      usage: null,
      error: null,
      taskId: null,
      startedAt: Date.now(),
      finalized: false,
      userMessage: patch.userMessage || '',
      doneAnswer: null,
    };
    state.runs[runId] = run;
    pruneRuns();
  }
  if (patch.sessionId && !run.sessionId) run.sessionId = patch.sessionId;
  return state.runs[runId];
}

function pruneRuns() {
  const ids = Object.keys(state.runs);
  if (ids.length <= MAX_RUNS) return;
  const finished = ids.filter((id) => state.runs[id].status !== 'running').sort((a, b) => state.runs[a].startedAt - state.runs[b].startedAt);
  while (Object.keys(state.runs).length > MAX_RUNS && finished.length) delete state.runs[finished.shift()];
}

export function selectRun(runId) {
  state.activeRunId = runId;
}

export function runsForSession(sessionId) {
  return Object.values(state.runs)
    .filter((r) => r.sessionId === sessionId || (r.sessionId === null && state.currentSessionId === sessionId))
    .sort((a, b) => a.startedAt - b.startedAt);
}

export function runningRuns() {
  return Object.values(state.runs).filter((r) => r.status === 'running');
}

/**
 * 发送一条消息（开启一个 run）。同一会话可并发多个 run；不阻塞等待完成。
 * @returns {Promise<{runId:string|null}>}
 */
export async function sendMessage(text, { sessionId, provider } = {}) {
  const message = String(text || '').trim();
  if (!message) return { runId: null };
  if (state.status !== 'ready') throw new Error('尚未连接主机');
  const sid = sessionId !== undefined ? sessionId : state.currentSessionId;
  const params = { message };
  if (sid) params.sessionId = sid;
  if (provider) params.provider = provider;
  // 乐观追加用户消息到当前会话视图
  if (!state.currentSessionId || state.currentSessionId === sid) {
    state.messages.push({ role: 'user', content: message, optimistic: true, ts: Date.now() });
    state.summary = null;
  }
  const res = await getClient().request('chat.send', params);
  const runId = res && res.runId ? res.runId : null;
  if (runId) {
    const run = ensureRun(runId, { sessionId: sid || null, originSessionId: sid || null, follow: !sid, userMessage: message });
    run.userMessage = message;
    if (!state.activeRunId || !state.runs[state.activeRunId] || state.runs[state.activeRunId].status !== 'running') {
      state.activeRunId = runId;
    }
    if (state.currentSessionId && sid === state.currentSessionId) {
      // 消息已计入当前视图：避免后续从服务端重新加载时出现“乐观消息 + 服务端消息”重复
      markOptimisticConsumed(runId);
    }
  }
  return { runId };
}

function markOptimisticConsumed(runId) {
  const run = state.runs[runId];
  if (run) run.userMessageLocal = true;
}

export async function cancelRun(runId) {
  if (!runId) return;
  try {
    await getClient().request('runs.cancel', { runId });
  } catch (err) {
    if (err && err.code === 'NOT_CONNECTED') throw err;
    throw err;
  }
}

export async function respondApproval(approvalId, decision, runId) {
  const params = { approvalId, decision };
  if (runId) params.runId = runId;
  try {
    await getClient().request('approvals.respond', params);
  } finally {
    // 无论如何更新本地审批状态，避免卡片永远显示“待处理”
    for (const run of Object.values(state.runs)) {
      const a = run.approvals.find((it) => it.approvalId === approvalId);
      if (a) a.state = decision === 'approve' || decision === 'allow' ? 'approved' : 'rejected';
    }
  }
}

function handleChatEvent(ev) {
  const runId = ev.runId || null;
  const type = ev.type || '';
  if (type === 'run_start') {
    const run = ensureRun(runId, { sessionId: ev.sessionId || null });
    if (run) {
      if (ev.provider) run.provider = ev.provider;
      if (ev.taskId) run.taskId = ev.taskId;
      // 新会话：服务端刚创建了会话，跟随过去
      if (run.follow && !run.originSessionId && state.currentSessionId === null && ev.sessionId) {
        state.currentSessionId = ev.sessionId;
        run.sessionId = ev.sessionId;
        state.messages = run.userMessage ? [{ role: 'user', content: run.userMessage, ts: run.startedAt }] : [];
        state.summary = null;
        refreshSessions().catch(() => {});
      } else if (ev.sessionId && !state.sessions.some((s) => s.id === ev.sessionId)) {
        refreshSessions().catch(() => {});
      }
      if (!state.activeRunId) state.activeRunId = runId;
    }
    return;
  }
  if (!runId) return;
  const run = ensureRun(runId, {});
  if (!run) return;
  switch (type) {
    case 'session': {
      if (ev.session && ev.session.id) {
        const idx = state.sessions.findIndex((s) => s.id === ev.session.id);
        if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...ev.session };
        else state.sessions.unshift(ev.session);
      }
      break;
    }
    case 'text_delta': {
      if (typeof ev.delta === 'string') run.text = appendCapped(run.text, ev.delta, MAX_LOG_LINES * 16);
      break;
    }
    case 'reasoning_delta': {
      if (typeof ev.delta === 'string') run.reasoning = appendCapped(run.reasoning, ev.delta, MAX_LOG_LINES * 8);
      break;
    }
    case 'tool_call': {
      run.tools.push({
        id: ev.id || `t${run.tools.length}`,
        name: ev.name || 'tool',
        arguments: ev.arguments !== undefined ? ev.arguments : null,
        status: 'running',
        ok: null,
        output: '',
        error: null,
        durationMs: null,
      });
      break;
    }
    case 'tool_result': {
      const t = run.tools.find((it) => it.id === ev.id) || run.tools.find((it) => it.name === ev.name && it.status === 'running');
      const target = t || (() => {
        const item = { id: ev.id || `t${run.tools.length}`, name: ev.name || 'tool', arguments: null };
        run.tools.push(item);
        return item;
      })();
      target.status = ev.ok === false ? 'failed' : 'done';
      target.ok = ev.ok !== false;
      target.output = ev.output !== undefined && ev.output !== null ? String(ev.output) : '';
      target.error = ev.error ? String(ev.error) : null;
      target.durationMs = ev.durationMs ?? null;
      break;
    }
    case 'approval_request': {
      run.approvals.push({
        approvalId: ev.approvalId,
        runId,
        tool: ev.tool || 'tool',
        args: ev.args,
        risk: ev.risk || '',
        state: 'pending',
        ts: Date.now(),
      });
      break;
    }
    case 'usage': {
      run.usage = { ...(run.usage || {}), ...stripType(ev) };
      break;
    }
    case 'done': {
      if (ev.answer !== undefined && ev.answer !== null && !run.text) run.text = String(ev.answer);
      run.doneAnswer = ev.answer !== undefined ? ev.answer : run.text;
      if (!run.usage && ev.usage) run.usage = ev.usage;
      if (ev.taskId) run.taskId = ev.taskId;
      finalizeRun(run, 'done');
      break;
    }
    case 'cancelled': {
      finalizeRun(run, 'cancelled');
      break;
    }
    case 'error': {
      run.error = { message: ev.message || '运行出错', code: ev.code || 'RUN_ERROR' };
      finalizeRun(run, 'error');
      break;
    }
    default:
      break;
  }
}

function stripType(ev) {
  const out = {};
  for (const k of Object.keys(ev)) {
    if (k === 'type' || k === 'runId') continue;
    out[k] = ev[k];
  }
  return out;
}

function appendCapped(current, addition, maxChars) {
  const next = current + addition;
  return next.length > maxChars ? next.slice(next.length - maxChars) : next;
}

function finalizeRun(run, status) {
  if (!run) return;
  if (run.finalized) {
    // 允许从 interrupted 之类的中间态升级为最终态（仅一次）
    if (run.status !== 'running') return;
  }
  run.status = status === 'done' ? 'done' : status;
  run.finalized = true;
  // 把最终助手消息落入当前会话视图
  const inView = run.sessionId && run.sessionId === state.currentSessionId;
  const answer = run.doneAnswer !== null && run.doneAnswer !== undefined ? String(run.doneAnswer) : run.text;
  if (inView && answer) {
    const last = state.messages[state.messages.length - 1];
    const dup = last && last.role === 'assistant' && last.content === answer && last.runId === run.runId;
    if (!dup) state.messages.push({ role: 'assistant', content: answer, runId: run.runId, ts: Date.now(), streamed: true });
  }
  if (status === 'done') {
    refreshSessions().catch(() => {});
    scheduleStateRefresh();
  }
}

function handleRunFinished(data) {
  const run = ensureRun(data.runId, {});
  if (!run) return;
  if (data.taskId) run.taskId = data.taskId;
  if (!run.usage && data.usage) run.usage = data.usage;
  const status = data.status || 'completed';
  if (status === 'completed') {
    if (run.status === 'running' || run.status === 'interrupted' || run.status === 'completed') {
      // 如果没有收到 done（极少数情况），用已累积的 text 收尾
      finalizeRun(run, 'done');
      if (run.status !== 'done' && run.status === 'completed') { run.status = 'done'; run.finalized = true; }
    } else if (run.status === 'error' || run.status === 'cancelled') {
      // 已有终态（error/cancelled 先到），保持
    }
  } else if (status === 'cancelled') {
    finalizeRun(run, status);
  } else if (status === 'error') {
    if (!run.error) run.error = { message: '运行出错', code: 'RUN_ERROR' };
    finalizeRun(run, 'error');
  } else if (status === 'interrupted') {
    // 非终态：可能还有 done 事件在路上，保留为 interrupted 但不标 finalized
    if (run.status === 'running') run.status = 'interrupted';
  }
  // 有 run 结束就刷新后台任务（如果任务页正打开）
  if (state.tasks.length && data.taskId) {
    refreshTasks().catch(() => {});
  }
}

function handleRunError(data) {
  const run = ensureRun(data.runId, {});
  if (!run) return;
  const e = data.error || {};
  run.error = { message: e.message || '运行出错', code: e.code || 'RUN_ERROR' };
  finalizeRun(run, 'error');
}

// ---- 任务 ------------------------------------------------------------------

export async function refreshTasks() {
  if (state.status !== 'ready') return;
  const res = await getClient().request('tasks.list', { limit: 100 });
  state.tasks = Array.isArray(res && res.tasks) ? res.tasks : [];
}

export async function openTask(id) {
  state.taskLoading = true;
  try {
    const res = await getClient().request('tasks.get', { id });
    state.currentTask = res || null;
  } finally {
    state.taskLoading = false;
  }
}

export async function createTask(input, { sessionId } = {}) {
  const text = String(input || '').trim();
  if (!text) throw new Error('任务内容不能为空');
  const params = { input: text };
  if (sessionId) params.sessionId = sessionId;
  const res = await getClient().request('tasks.create', params);
  const taskId = res && res.taskId ? res.taskId : null;
  refreshTasks().catch(() => {});
  return { ...res, taskId };
}

export async function resumeTask(id) {
  const res = await getClient().request('tasks.resume', { id });
  refreshTasks().catch(() => {});
  return res || {};
}

// ---- 记忆 ------------------------------------------------------------------

function normMemories(list) {
  return (Array.isArray(list) ? list : []).filter((m) => m && typeof m === 'object');
}

export async function refreshMemories({ append = false, reset = false } = {}) {
  if (state.status !== 'ready') return;
  if (reset) {
    state.memories = [];
    state.memoryCursor = null;
  }
  state.memoryLoading = true;
  try {
    const params = { limit: 50 };
    const q = state.memoryQuery.trim();
    if (q) params.q = q;
    if (state.memoryStatusFilter) params.status = state.memoryStatusFilter;
    if (append && state.memoryCursor) params.cursor = state.memoryCursor;
    const res = await getClient().request('memories.list', params);
    const items = normMemories(res && res.memories);
    state.memories = append ? dedupeById([...state.memories, ...items]) : items;
    state.memoryCursor = res && res.nextCursor ? res.nextCursor : null;
    state.memoryLinkedIds = res && Array.isArray(res.linkedIds) ? res.linkedIds : [];
  } finally {
    state.memoryLoading = false;
  }
}

function dedupeById(list) {
  const seen = new Set();
  const out = [];
  for (const it of list) {
    const key = it.id ?? it.memoryId ?? JSON.stringify(it);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}

export async function addMemory({ content, kind, importance }) {
  const params = { content: String(content || '').trim() };
  if (!params.content) throw new Error('记忆内容不能为空');
  if (kind) params.kind = kind;
  if (importance !== undefined && importance !== null && importance !== '') params.importance = Number(importance);
  const res = await getClient().request('memories.add', params);
  refreshMemories().catch(() => {});
  return res || {};
}

export async function deleteMemory(id) {
  const res = await getClient().request('memories.delete', { id });
  state.memories = state.memories.filter((m) => (m.id ?? m.memoryId) !== id);
  return res;
}

export async function approveMemory(id) {
  const res = await getClient().request('memories.approve', { id });
  refreshMemories().catch(() => {});
  return res;
}

export async function rejectMemory(id, reason) {
  const params = { id };
  if (reason) params.reason = reason;
  const res = await getClient().request('memories.reject', params);
  refreshMemories().catch(() => {});
  return res;
}

// ---- 档案 ------------------------------------------------------------------

export async function refreshProfile() {
  if (state.status !== 'ready') return;
  state.profileLoading = true;
  try {
    const res = await getClient().request('profile.get');
    state.profile = Array.isArray(res && res.profile) ? res.profile : [];
  } finally {
    state.profileLoading = false;
  }
}

export async function saveProfile({ key, value, block, importance }) {
  const params = { key: String(key || '').trim(), value: String(value ?? '') };
  if (!params.key) throw new Error('键不能为空');
  if (block) params.block = block;
  if (importance !== undefined && importance !== null && importance !== '') params.importance = Number(importance);
  const res = await getClient().request('profile.set', params);
  refreshProfile().catch(() => {});
  return res || {};
}

export async function deleteProfile(key) {
  const res = await getClient().request('profile.delete', { key });
  state.profile = state.profile.filter((p) => (p.key ?? p.name) !== key);
  return res;
}

// ---- 工具 / 技能 / 审计 / 统计 / 后台任务 -----------------------------------

export async function refreshTools() {
  if (state.status !== 'ready') return;
  try {
    const res = await getClient().request('tools.list');
    state.tools = Array.isArray(res && res.tools) ? res.tools : [];
  } catch (err) {
    // 旧主机可能没有该接口，退回到 state 里的工具清单
    const st = state.state;
    if (st && Array.isArray(st.tools)) state.tools = st.tools;
    else throw err;
  }
}

export async function refreshSkills() {
  if (state.status !== 'ready') return;
  const res = await getClient().request('skills.list');
  state.skills = Array.isArray(res && res.skills) ? res.skills : [];
}

export async function refreshAudit({ append = false } = {}) {
  if (state.status !== 'ready') return;
  const params = { limit: 100, offset: append ? state.audit.length : 0 };
  if (state.auditType) params.type = state.auditType;
  const res = await getClient().request('audit.list', params);
  const entries = Array.isArray(res && res.entries) ? res.entries : [];
  state.audit = append ? state.audit.concat(entries).slice(0, MAX_AUDIT) : entries;
  state.auditTotal = typeof (res && res.total) === 'number' ? res.total : state.audit.length;
}

export async function refreshStats() {
  if (state.status !== 'ready') return;
  state.stats = (await getClient().request('stats.get')) || null;
}

export async function refreshJobs() {
  if (state.status !== 'ready') return;
  state.jobsLoading = true;
  try {
    const res = await getClient().request('jobs.list');
    state.jobs = Array.isArray(res && res.jobs) ? res.jobs : [];
  } finally {
    state.jobsLoading = false;
  }
}

/**
 * 查看后台任务输出。list 返回的快照已含 stdout/stderr；
 * 同时尝试 jobs.output 以拿到最新快照（旧主机不支持时静默回退到列表快照）。
 */
export async function loadJobOutput(jobId) {
  const fromList = state.jobs.find((j) => j.jobId === jobId);
  let snapshot = fromList ? { stdout: fromList.stdout || '', stderr: fromList.stderr || '', status: fromList.status, exitCode: fromList.exitCode, truncated: fromList.truncated } : null;
  try {
    const res = await getClient().request('jobs.output', { id: jobId });
    if (res && typeof res === 'object') snapshot = { ...(snapshot || {}), ...res };
  } catch (err) {
    if (!(err && (err.rpcCode === -32601 || err.code === 'RPC_-32601'))) {
      if (!snapshot) throw err;
    }
  }
  if (!snapshot) snapshot = { stdout: '', stderr: '', status: '', exitCode: null, truncated: false };
  state.jobOutput = { ...state.jobOutput, [jobId]: snapshot };
  return snapshot;
}

export async function killJob(jobId) {
  const res = await getClient().request('jobs.kill', { id: jobId });
  refreshJobs().catch(() => {});
  return res;
}

/** 页面卸载/切换时重置某块数据的辅助。 */
export function clearToast() {
  state.toast = '';
}

export { P as protocol };
