/* SPA Web UI — pure native ES2022, no dependencies */

import { createMessageQueue } from './message-queue.js';
import { createVoiceUi } from './voice.js';

const $ = (id) => document.getElementById(id);

const el = {
  app: $('app'),
  desktopStatus: $('desktop-status'),
  btnDesktopSessions: $('btn-desktop-sessions'),
  btnDesktopPin: $('btn-desktop-pin'),
  btnDesktopHide: $('btn-desktop-hide'),

  btnBrand: $('btn-brand'),
  btnNewChat: $('btn-new-chat'),
  navChat: $('btn-nav-chat'),
  navMemory: $('btn-nav-memory'),
  navFeatures: $('btn-nav-features'),
  navEmail: $('btn-nav-email'),
  navTools: $('btn-nav-tools'),
  railStatus: $('rail-status'),

  sessionCount: $('session-count'),
  btnSideNew: $('btn-side-new'),
  btnCloseDrawer: $('btn-close-drawer'),
  sessionSearch: $('session-search'),
  sessionList: $('session-list'),
  btnOpenTools: $('btn-open-tools'),
  sidebarProvider: $('sidebar-provider'),
  sidebarScrim: $('sidebar-scrim'),

  btnToggleSidebar: $('btn-toggle-sidebar'),
  headerTitle: $('header-title'),
  headerSubtitle: $('header-subtitle'),
  runStatus: $('run-status'),
  runStatusText: $('run-status-text'),

  panelChat: $('panel-chat'),
  panelMemory: $('panel-memory'),
  panelFeatures: $('panel-features'),
  panelTools: $('panel-tools'),
  panelEmail: $('panel-email'),
  chatScroll: $('chat-scroll'),
  messages: $('messages'),
  welcome: $('welcome'),
  welcomeGreeting: $('welcome-greeting'),
  btnScrollBottom: $('btn-scroll-bottom'),
  composerInput: $('composer-input'),
  composerHint: $('composer-hint'),
  composerQueue: $('composer-queue'),
  accessToggle: $('access-toggle'),
  btnStop: $('btn-stop'),
  btnSend: $('btn-send'),

  btnMemoryRefresh: $('btn-memory-refresh'),
  memoryStats: $('memory-stats'),
  memoryAddForm: $('memory-add-form'),
  memoryContent: $('memory-content'),
  memoryKind: $('memory-kind'),
  memoryImportance: $('memory-importance'),
  memoryImportanceValue: $('memory-importance-value'),
  btnMemoryAdd: $('btn-memory-add'),
  memoryCount: $('memory-count'),
  memorySearch: $('memory-search'),
  memoryList: $('memory-list'),
  pendingMemoryCount: $('pending-memory-count'),
  pendingMemoryList: $('pending-memory-list'),
  profileForm: $('profile-form'),
  profileKey: $('profile-key'),
  profileValue: $('profile-value'),
  btnProfileSave: $('btn-profile-save'),
  profileList: $('profile-list'),

  btnToolsRefresh: $('btn-tools-refresh'),
  overviewCards: $('overview-cards'),
  toolsCount: $('tools-count'),
  toolsList: $('tools-list'),
  hotkeyValue: $('hotkey-value'),
  systemPromptInput: $('system-prompt-input'),
  btnSystemPromptSave: $('btn-system-prompt-save'),
  btnSystemPromptReset: $('btn-system-prompt-reset'),
  btnSystemPromptPreview: $('btn-system-prompt-preview'),
  systemPromptPreview: $('system-prompt-preview'),

  btnEmailRefresh: $('btn-email-refresh'),
  emailAccountCount: $('email-account-count'),
  emailAccountsList: $('email-accounts-list'),
  emailAccountForm: $('email-account-form'),
  emailAccountName: $('email-account-name'),
  emailAccountId: $('email-account-id'),
  emailAccountHost: $('email-account-host'),
  emailAccountPort: $('email-account-port'),
  emailAccountSecure: $('email-account-secure'),
  emailAccountUser: $('email-account-user'),
  emailAccountMailbox: $('email-account-mailbox'),
  emailAccountPassword: $('email-account-password'),
  btnEmailAccountSave: $('btn-email-account-save'),
  emailFilterAccount: $('email-filter-account'),
  emailLimit: $('email-limit'),
  emailUnreadOnly: $('email-unread-only'),
  emailSearchInput: $('email-search-input'),
  btnEmailSearch: $('btn-email-search'),
  btnEmailSearchClear: $('btn-email-search-clear'),
  emailMessageCount: $('email-message-count'),
  emailErrors: $('email-errors'),
  emailReader: $('email-reader'),
  emailReaderBody: $('email-reader-body'),
  btnEmailReaderClose: $('btn-email-reader-close'),
  emailMessageList: $('email-message-list'),

  btnFeaturesRefresh: $('btn-features-refresh'),

  featDreamingEnabled: $('feat-dreaming-enabled'),
  featDreamingInterval: $('feat-dreaming-interval'),
  featDreamingMaxSessions: $('feat-dreaming-max-sessions'),
  featDreamingMaxMemories: $('feat-dreaming-max-memories'),
  featDreamingMaxProposals: $('feat-dreaming-max-proposals'),
  featDreamingRequireConfirmation: $('feat-dreaming-require-confirmation'),
  btnDreamingSave: $('btn-dreaming-save'),
  btnDreamingRun: $('btn-dreaming-run'),
  dreamResult: $('dream-result'),
  dreamProposalsCount: $('dream-proposals-count'),
  btnDreamProposalsRefresh: $('btn-dream-proposals-refresh'),
  dreamProposalsList: $('dream-proposals-list'),

  featProactiveEnabled: $('feat-proactive-enabled'),
  featProactiveInterval: $('feat-proactive-interval'),
  featProactiveConfidence: $('feat-proactive-confidence'),
  featProactiveMaxCandidates: $('feat-proactive-max-candidates'),
  btnProactiveSave: $('btn-proactive-save'),
  btnProactiveRun: $('btn-proactive-run'),
  proactiveResult: $('proactive-result'),
  proactiveSuggestionsCount: $('proactive-suggestions-count'),
  btnProactiveRefresh: $('btn-proactive-refresh'),
  proactiveSuggestionsList: $('proactive-suggestions-list'),

  featRelationsEnabled: $('feat-relations-enabled'),
  featRelationsAutoLink: $('feat-relations-autolink'),
  featRelationsMinWeight: $('feat-relations-min-weight'),
  btnRelationsSave: $('btn-relations-save'),
  relationsMemorySelect: $('relations-memory-select'),
  relationsMemoryId: $('relations-memory-id'),
  relationsMemoryOptions: $('relations-memory-options'),
  btnRelationsLoadLinks: $('btn-relations-load-links'),
  btnRelationsRefresh: $('btn-relations-refresh'),
  relationsLinksList: $('relations-links-list'),
  relationsLinkForm: $('relations-link-form'),
  relationsLinkTarget: $('relations-link-target'),
  relationsLinkRelation: $('relations-link-relation'),
  relationsLinkWeight: $('relations-link-weight'),
  btnRelationsCreateLink: $('btn-relations-create-link'),
  relationsEvolveForm: $('relations-evolve-form'),
  relationsEvolveContent: $('relations-evolve-content'),
  relationsEvolveKind: $('relations-evolve-kind'),
  relationsEvolveRelation: $('relations-evolve-relation'),
  relationsEvolveReason: $('relations-evolve-reason'),
  btnRelationsEvolve: $('btn-relations-evolve'),

  featTriggersEnabled: $('feat-triggers-enabled'),
  featTriggersMaxThreads: $('feat-triggers-max-threads'),
  featTriggersMaxEvents: $('feat-triggers-max-events'),
  featTriggersAllowSlow: $('feat-triggers-allow-slow'),
  btnTriggersSave: $('btn-triggers-save'),
  btnTriggersRefresh: $('btn-triggers-refresh'),
  threadsCount: $('threads-count'),
  threadsList: $('threads-list'),
  threadCreateForm: $('thread-create-form'),
  threadName: $('thread-name'),
  threadDescription: $('thread-description'),
  btnThreadCreate: $('btn-thread-create'),
  subscriptionsCount: $('subscriptions-count'),
  subscriptionsList: $('subscriptions-list'),
  subscriptionCreateForm: $('subscription-create-form'),
  subscriptionThread: $('subscription-thread'),
  subscriptionMode: $('subscription-mode'),
  subscriptionSession: $('subscription-session'),
  subscriptionFilter: $('subscription-filter'),
  subscriptionEnabled: $('subscription-enabled'),
  btnSubscriptionCreate: $('btn-subscription-create'),
  triggersCount: $('triggers-count'),
  triggersList: $('triggers-list'),
  triggerCreateForm: $('trigger-create-form'),
  triggerThread: $('trigger-thread'),
  triggerName: $('trigger-name'),
  triggerEventType: $('trigger-event-type'),
  triggerPattern: $('trigger-pattern'),
  triggerAction: $('trigger-action'),
  triggerPrompt: $('trigger-prompt'),
  triggerEnabled: $('trigger-enabled'),
  btnTriggerCreate: $('btn-trigger-create'),
  threadEventForm: $('thread-event-form'),
  eventThread: $('event-thread'),
  eventType: $('event-type'),
  eventPayload: $('event-payload'),
  btnEventSend: $('btn-event-send'),
  eventResult: $('event-result'),
  btnEventsRefresh: $('btn-events-refresh'),
  threadEventsList: $('thread-events-list'),
  btnDispatchesRefresh: $('btn-dispatches-refresh'),
  triggersDispatchesList: $('triggers-dispatches-list'),

  dialogBackdrop: $('dialog-backdrop'),
  dialogTitle: $('dialog-title'),
  dialogDesc: $('dialog-desc'),
  dialogInput: $('dialog-input'),
  dialogCancel: $('dialog-cancel'),
  dialogConfirm: $('dialog-confirm'),
  toastContainer: $('toast-container'),
};

const state = {
  srv: null,                 // GET /api/state
  sessions: [],              // GET /api/sessions
  activeSessionId: null,
  panel: 'chat',
  pinned: false,
  streaming: false,
  stopping: false,
  draftAccess: 'default',   // access mode for an unsent conversation (no active session yet)
  accessSaving: false,      // access PATCH in flight
  runId: null,
  abortController: null,
  stopTimer: null,
  streamToken: 0,            // invalidate callbacks from an aborted/stale run
  loadToken: 0,              // invalidate stale session-history responses
  memoryToken: 0,
  pendingActions: new Set(), // memory ids with an approve/reject request in flight
  emailAccounts: [],         // GET /api/email/accounts -> accounts
  emailMessages: [],         // current message list rendered in #email-message-list
  emailQuery: '',            // active search keyword ('' = plain list mode)
  emailToken: 0,             // invalidate stale email list responses
  emailReaderToken: 0,       // invalidate stale message-detail responses
  emailTesting: new Set(),   // account ids with a connection test in flight
  featureMemories: [],       // memories offered in the relation inspector
  featureThreads: [],        // threads shown in the triggers section
  featureSubscriptions: [],
  featureTriggers: [],
  featureDispatches: [],
  featureEvents: [],
  featureEventsThreadId: null,
  featureBusy: new Set(),    // feature actions in flight
  lastUserMessage: '',
  run: null,                 // render state for current streamed answer
  systemPromptCustom: '',
  systemPromptEffective: '',
};

const messageQueue = createMessageQueue();
let voiceUi = null;

const KIND_LABELS = {
  fact: '事实', preference: '偏好', profile: '档案', event: '事件',
  procedure: '流程', insight: '洞察', document: '文档',
};
const RELATION_KEYS = ['similar', 'supports', 'contradicts', 'causes', 'refines'];
const RELATION_LABELS = {
  similar: '相似', supports: '支持', contradicts: '矛盾', causes: '因果', refines: '细化',
};
const DREAM_TYPE_LABELS = {
  merge: '合并', supersede: '取代', close: '关闭', insight: '洞察', link: '关联',
};
const RISK_LABELS = { read: 'read', write: 'write', exec: 'exec', privacy: 'privacy', network: 'network', mcp: 'mcp' };

/* ------------------------------------------------------------------ utils */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function svgIcon(name, cls = 'icon') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function makeNode(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

function toast(message, kind = '') {
  const node = makeNode(`<div class="toast ${kind}">${esc(message)}</div>`);
  el.toastContainer.appendChild(node);
  setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 220);
  }, 3600);
}

async function api(path, { method = 'GET', body, signal } = {}) {
  const opts = { method, headers: { Accept: 'application/json' }, signal };
  // The local server requires application/json on every state-changing request,
  // including body-less DELETE/POST calls (CSRF hardening).
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
    opts.headers['Content-Type'] = 'application/json';
  }
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (err) {
    throw new Error(err?.name === 'AbortError' ? '请求已取消' : `无法连接本地服务：${err?.message || err}`);
  }
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON response */ }
  if (!res.ok) {
    const detail = data?.error || data?.message || (text && text.length < 160 ? text : '') || `HTTP ${res.status}`;
    const err = new Error(detail);
    err.status = res.status;
    throw err;
  }
  return data;
}

function formatTime(iso) {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  const diff = Date.now() - t.getTime();
  if (diff >= 0 && diff < 60000) return '刚刚';
  if (diff >= 0 && diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff >= 0 && diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  const pad = (n) => String(n).padStart(2, '0');
  if (diff >= 0 && diff < 604800000) return `${['周日','周一','周二','周三','周四','周五','周六'][t.getDay()]} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
  return `${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}

function parseMaybeJson(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return null; }
}

function prettyArgs(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    const parsed = parseMaybeJson(value);
    return parsed !== null ? JSON.stringify(parsed, null, 2) : value;
  }
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function riskClass(risk) {
  return `risk-${RISK_LABELS[risk] ? risk : 'mcp'}`;
}

function isNearBottom() {
  const s = el.chatScroll;
  return s.scrollHeight - s.scrollTop - s.clientHeight < 130;
}

function scrollToBottom(force = false) {
  if (!force && !isNearBottom()) {
    el.btnScrollBottom.hidden = false;
    return;
  }
  el.chatScroll.scrollTop = el.chatScroll.scrollHeight;
  el.btnScrollBottom.hidden = true;
}

function updateScrollButton() {
  el.btnScrollBottom.hidden = isNearBottom();
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/* -------------------------------------------------------- safe markdown */

function renderMarkdown(source) {
  const text = String(source ?? '').replace(/\r\n?/g, '\n');
  if (!text) return '';
  const segments = [];
  const fence = /```([^\n`]*)\n([\s\S]*?)```/g;
  let last = 0;
  let match;
  while ((match = fence.exec(text)) !== null) {
    if (match.index > last) segments.push({ type: 'text', value: text.slice(last, match.index) });
    const code = match[2].replace(/\n$/, '');
    const lang = match[1].trim() || '代码';
    segments.push({
      type: 'code',
      value: `<pre class="code-block"><div class="code-head"><span>${esc(lang)}</span><button type="button" class="code-copy" title="复制代码">${svgIcon('copy')}复制</button></div><code>${esc(code)}</code></pre>`,
    });
    last = fence.lastIndex;
  }
  if (last < text.length) segments.push({ type: 'text', value: text.slice(last) });

  return segments.map((seg) => seg.type === 'code' ? seg.value : renderInlineMarkdown(seg.value)).join('');
}

function renderInlineMarkdown(raw) {
  // Escape before any markup construction.
  let out = esc(raw);
  const inlineCodes = [];
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    const i = inlineCodes.length;
    inlineCodes.push(`<code class="inline-code">${code}</code>`);
    return `\uE000${i}\uE001`;
  });

  // Links: allow http/https only.
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label, href) => {
    let safe = null;
    try {
      const url = new URL(href.replace(/&amp;/g, '&'));
      if (url.protocol === 'http:' || url.protocol === 'https:') safe = url.href;
    } catch { /* ignore invalid or non-http schemes */ }
    return safe ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
  });

  out = out.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');

  out = out.replace(/^(#{1,6})[ \t]+(.+)$/gm, (_, hashes, content) => `<h${hashes.length}>${content}</h${hashes.length}>`);
  out = renderLists(out);
  out = out.replace(/\n/g, '<br>');
  out = out.replace(/\uE000(\d+)\uE001/g, (_, i) => inlineCodes[Number(i)] ?? '');
  return out;
}

function renderLists(html) {
  const lines = html.split('\n');
  const result = [];
  let i = 0;
  while (i < lines.length) {
    const ul = /^\s*[-*+][ \t]+(.*)$/.exec(lines[i]);
    const ol = /^\s*\d+[.)][ \t]+(.*)$/.exec(lines[i]);
    if (!ul && !ol) { result.push(lines[i]); i++; continue; }
    const ordered = Boolean(ol);
    const re = ordered ? /^\s*\d+[.)][ \t]+(.*)$/ : /^\s*[-*+][ \t]+(.*)$/;
    const items = [];
    while (i < lines.length) {
      const m = re.exec(lines[i]);
      if (!m) break;
      items.push(`<li>${m[1]}</li>`);
      i++;
    }
    result.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`);
  }
  return result.join('\n');
}

/* -------------------------------------------------------------- dialog */

function showDialog({ title, description = '', input = false, value = '', confirmText = '确定', danger = false }) {
  return new Promise((resolve) => {
    el.dialogTitle.textContent = title;
    el.dialogDesc.textContent = description;
    el.dialogDesc.hidden = !description;
    el.dialogInput.hidden = !input;
    el.dialogInput.value = value;
    el.dialogConfirm.textContent = confirmText;
    el.dialogConfirm.classList.toggle('danger', danger);
    el.dialogBackdrop.hidden = false;

    const finish = (result) => {
      el.dialogBackdrop.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      el.dialogConfirm.removeEventListener('click', onConfirm);
      el.dialogCancel.removeEventListener('click', onCancel);
      el.dialogBackdrop.hidden = true;
      resolve(result);
    };
    const onConfirm = () => finish(input ? el.dialogInput.value.trim() : true);
    const onCancel = () => finish(null);
    const onBackdrop = (e) => { if (e.target === el.dialogBackdrop) finish(null); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(null); }
      else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onConfirm(); }
    };

    el.dialogConfirm.addEventListener('click', onConfirm);
    el.dialogCancel.addEventListener('click', onCancel);
    el.dialogBackdrop.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
    setTimeout(() => (input ? el.dialogInput : el.dialogConfirm).focus(), 0);
  });
}

/* ------------------------------------------------------- session state */

function setOnline(ok) {
  el.railStatus.classList.toggle('online', ok);
  el.railStatus.classList.toggle('offline', !ok);
  el.railStatus.title = ok ? '本地服务已连接' : '本地服务未连接';
}

function setRunStatus(text) {
  el.runStatus.hidden = !text;
  if (text) el.runStatusText.textContent = text;
}

function setStreamingUi(active, label = '生成中') {
  state.streaming = active;
  if (!active) state.stopping = false;
  updateSendButton();
  el.btnStop.hidden = !active;
  setRunStatus(active ? label : '');
  updateComposerHint();
  renderQueue();
}

/** Access mode ('default' | 'full') of the active session, or of the draft conversation. */
function currentSessionAccess() {
  const active = state.sessions.find((s) => s.id === state.activeSessionId);
  if (!active) return state.draftAccess === 'full' ? 'full' : 'default';
  return active.access === 'full' ? 'full' : 'default';
}

function renderAccessToggle() {
  if (!el.accessToggle) return;
  const mode = currentSessionAccess();
  el.accessToggle.dataset.access = mode;
  for (const btn of el.accessToggle.querySelectorAll('[data-access]')) {
    btn.setAttribute('aria-checked', btn.dataset.access === mode ? 'true' : 'false');
    btn.disabled = state.accessSaving;
  }
}

async function setAccessMode(next) {
  const mode = next === 'full' ? 'full' : 'default';
  if (currentSessionAccess() === mode || state.accessSaving) return;
  const active = state.sessions.find((s) => s.id === state.activeSessionId);
  if (!active) {
    state.draftAccess = mode;
    renderAccessToggle();
    updateHeader();
    updateComposerHint();
    return;
  }
  const prev = active.access === 'full' ? 'full' : 'default';
  state.accessSaving = true;
  active.access = mode;
  renderAccessToggle();
  updateHeader();
  updateComposerHint();
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(active.id)}`, { method: 'PATCH', body: { access: mode } });
    if (data?.session) upsertSession(data.session);
    toast(mode === 'full' ? '已切换为完全权限（Full Access）' : '已切换为默认权限（Default Access）', 'ok');
  } catch (err) {
    active.access = prev;
    toast('切换对话权限失败：' + err.message, 'error');
  } finally {
    state.accessSaving = false;
    renderAccessToggle();
    updateHeader();
    updateComposerHint();
  }
}

function updateComposerHint() {
  const provider = state.srv?.provider;
  const model = provider?.model ? ` · ${provider.model}` : '';
  const accessNote = currentSessionAccess() === 'full' ? '完全权限 · ' : '';
  const queued = messageQueue.list(queueKey()).length;
  if (state.streaming) {
    el.composerHint.textContent = queued
      ? `正在生成… 已排队 ${queued} 条，结束后自动发送`
      : '正在生成… 可继续输入，Enter 加入排队，结束后自动发送';
  } else if (queued) {
    el.composerHint.textContent = `有 ${queued} 条排队消息，按 Enter 发送 · 可点击 × 移除`;
  } else {
    el.composerHint.textContent = `${accessNote}Enter 发送 · Shift+Enter 换行${model}`;
  }
}

/* --------------------------------------------------------- message queue */

function queueKey() {
  return state.activeSessionId || '__new__';
}

function updateSendButton() {
  const hasText = Boolean(el.composerInput.value.trim());
  el.btnSend.disabled = !hasText;
  const title = state.streaming
    ? (hasText ? '排队发送：当前生成结束后自动发送' : '发送消息')
    : '发送消息';
  el.btnSend.title = title;
  el.btnSend.setAttribute('aria-label', title);
}

function renderQueue() {
  if (!el.composerQueue) return;
  const items = messageQueue.list(queueKey());
  el.composerQueue.hidden = items.length === 0;
  if (!items.length) {
    el.composerQueue.innerHTML = '';
    return;
  }
  const label = state.streaming ? '排队中' : '待发送';
  el.composerQueue.innerHTML = `<span class="queue-label">${label} · ${items.length}</span>`
    + items.map((it) => `<span class="queue-chip" title="${esc(it.text)}">`
      + `<span class="queue-text">${esc(it.text)}</span>`
      + `<button type="button" class="queue-remove" data-queue-remove="${esc(it.id)}" title="移除这条排队消息" aria-label="移除排队消息">×</button>`
      + '</span>').join('');
}

function enqueueMessage(text) {
  const item = messageQueue.enqueue(queueKey(), text);
  if (!item) return null;
  renderQueue();
  updateComposerHint();
  return item;
}

function flushMessageQueue() {
  if (state.streaming) return;
  const next = messageQueue.shift(queueKey());
  if (!next) return;
  renderQueue();
  updateComposerHint();
  sendMessage(next.text);
}

/** Bind a draft queue to the real session id the server assigned to the first run. */
function adoptSession(sessionId) {
  if (!sessionId) return;
  const previous = state.activeSessionId;
  if (!previous) messageQueue.move('__new__', sessionId);
  state.activeSessionId = sessionId;
  if (previous !== sessionId) renderQueue();
}

function updateHeader() {
  renderAccessToggle();
  if (state.panel === 'memory') {
    el.headerTitle.textContent = '记忆';
    el.headerSubtitle.textContent = '跨会话的长期记忆与用户档案';
    return;
  }
  if (state.panel === 'tools') {
    el.headerTitle.textContent = '工具与设置';
    el.headerSubtitle.textContent = '运行状态 · 可用工具 · 接入指引';
    return;
  }
  if (state.panel === 'email') {
    el.headerTitle.textContent = '邮件';
    el.headerSubtitle.textContent = '多账号统一读取（只读）';
    return;
  }
  if (state.panel === 'features') {
    el.headerTitle.textContent = '智能功能';
    el.headerSubtitle.textContent = '离线整理 · 受控主动 · 记忆关系 · 订阅与触发';
    return;
  }
  const active = state.sessions.find((s) => s.id === state.activeSessionId);
  el.headerTitle.textContent = active?.title || '新的对话';
  const provider = state.srv?.provider;
  const accessSuffix = currentSessionAccess() === 'full' ? ' · 完全权限' : '';
  el.headerSubtitle.textContent = provider
    ? `${provider.name || '模型'} · ${provider.model || '未指定模型'}${accessSuffix}`
    : `本地优先 · 记忆常伴${accessSuffix}`;
}

function setGreeting() {
  const h = new Date().getHours();
  const word = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
  el.welcomeGreeting.textContent = `${word}，我是 SPA`;
}

function showWelcome() {
  el.welcome.hidden = false;
  el.messages.innerHTML = '';
  scrollToBottom(true);
}

function hideWelcome() {
  el.welcome.hidden = true;
}

function renderStateInfo() {
  const srv = state.srv;
  if (!srv) return;
  el.sidebarProvider.textContent = srv.provider?.model
    ? `${srv.provider.name || '模型'} · ${srv.provider.model}`
    : (srv.provider?.name || '未配置模型');
  el.hotkeyValue.textContent = srv.ui?.hotkey || 'CommandOrControl+Shift+Space';
}

function renderSessions() {
  const q = el.sessionSearch.value.trim().toLowerCase();
  const list = state.sessions.filter((s) => {
    if (!q) return true;
    return `${s.title || ''} ${s.preview || ''}`.toLowerCase().includes(q);
  });
  el.sessionCount.textContent = String(state.sessions.length);
  if (!list.length) {
    el.sessionList.innerHTML = `<div class="sidebar-empty">${q ? '没有匹配的会话' : '还没有会话，开始第一句对话吧'}</div>`;
    return;
  }
  el.sessionList.innerHTML = list.map((s) => {
    const active = s.id === state.activeSessionId ? ' is-active' : '';
    return `<div class="session-item${active}" role="listitem" tabindex="0" data-id="${esc(s.id)}" title="单击切换 · 双击重命名">
      ${svgIcon('chat')}
      <div class="session-meta">
        <div class="session-title">${esc(s.title || '新会话')}</div>
        <div class="session-preview">${esc(s.preview || '空会话')}</div>
        <div class="session-time">${esc(formatTime(s.updatedAt || s.createdAt))}</div>
      </div>
      <div class="session-actions">
        <button class="icon-btn" type="button" data-action="rename" title="重命名" aria-label="重命名会话">${svgIcon('edit')}</button>
        <button class="icon-btn danger" type="button" data-action="delete" title="删除" aria-label="删除会话">${svgIcon('trash')}</button>
      </div>
    </div>`;
  }).join('');
}

function upsertSession(session) {
  if (!session?.id) return;
  const idx = state.sessions.findIndex((s) => s.id === session.id);
  if (idx === -1) state.sessions.unshift(session);
  else state.sessions[idx] = { ...state.sessions[idx], ...session };
  state.sessions.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  renderSessions();
  updateHeader();
}

async function refreshSessions() {
  try {
    const data = await api('/api/sessions');
    state.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    renderSessions();
    updateHeader();
  } catch (err) {
    toast('刷新会话失败：' + err.message, 'error');
  }
}

function closeDrawer() {
  el.app.classList.remove('drawer-open');
}

function toggleDrawer() {
  el.app.classList.toggle('drawer-open');
}

async function createSession() {
  if (state.streaming) await abortRunForSwitch();
  messageQueue.clearKey('__new__');
  try {
    const data = await api('/api/sessions', { method: 'POST', body: {} });
    if (!data?.session?.id) throw new Error('服务端未返回新会话');
    state.draftAccess = 'default';
    upsertSession(data.session);
    await loadSession(data.session.id, { skipCancel: true });
    closeDrawer();
    el.composerInput.focus();
  } catch (err) {
    toast('新建会话失败：' + err.message, 'error');
  }
}

async function renameSession(id) {
  const item = state.sessions.find((s) => s.id === id);
  if (!item) return;
  const title = await showDialog({
    title: '重命名会话', description: '给这段对话起一个更容易找到的名字。',
    input: true, value: item.title || '', confirmText: '保存',
  });
  if (title == null || !title) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: { title } });
    upsertSession(data?.session || { ...item, title });
    toast('会话已重命名', 'ok');
  } catch (err) {
    toast('重命名失败：' + err.message, 'error');
  }
}

async function deleteSession(id) {
  const item = state.sessions.find((s) => s.id === id);
  if (!item) return;
  const ok = await showDialog({
    title: '删除会话', description: `将永久删除「${item.title || '新会话'}」及其消息记录，此操作不可撤销。`,
    confirmText: '删除', danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.sessions = state.sessions.filter((s) => s.id !== id);
    messageQueue.clearKey(id);
    if (state.activeSessionId === id) {
      state.activeSessionId = null;
      state.draftAccess = 'default';
      showWelcome();
      updateHeader();
      updateComposerHint();
    }
    renderQueue();
    renderSessions();
    toast('会话已删除', 'ok');
  } catch (err) {
    toast('删除失败：' + err.message, 'error');
  }
}

async function abortRunForSwitch() {
  state.streamToken++;
  clearTimeout(state.stopTimer);
  const runId = state.runId;
  state.abortController?.abort();
  state.abortController = null;
  state.runId = null;
  state.streaming = false;
  state.stopping = false;
  if (!state.activeSessionId) messageQueue.clearKey('__new__');
  setStreamingUi(false);
  if (runId) {
    api('/api/cancel', { method: 'POST', body: { runId } }).catch(() => {});
  }
}

async function loadSession(id, { skipCancel = false } = {}) {
  if (!id) return;
  if (state.streaming && !skipCancel) await abortRunForSwitch();
  if (state.activeSessionId === id && el.messages.children.length > 0) { closeDrawer(); setPanel('chat'); return; }
  const token = ++state.loadToken;
  state.activeSessionId = id;
  renderQueue();
  renderSessions();
  updateHeader();
  closeDrawer();
  setPanel('chat');
  el.messages.innerHTML = '<div class="sidebar-empty">正在加载对话…</div>';
  el.welcome.hidden = true;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(id)}`);
    if (token !== state.loadToken) return; // stale response from an earlier switch
    renderHistory(Array.isArray(data?.messages) ? data.messages : []);
    if (data?.session) upsertSession(data.session);
    scrollToBottom(true);
    if (!state.streaming) flushMessageQueue();
  } catch (err) {
    if (token !== state.loadToken) return;
    el.messages.innerHTML = '';
    showWelcome();
    toast('加载会话失败：' + err.message, 'error');
  }
}

/* ------------------------------------------------------- message builders */

function assistantShell() {
  return makeNode(`<div class="msg msg-assistant">
    <div class="msg-avatar">${svgIcon('brand')}</div>
    <div class="msg-content"><div class="artifact"></div></div>
  </div>`);
}

function userBubbleNode(text) {
  return makeNode(`<div class="msg msg-user">
    <div class="msg-avatar">${svgIcon('spark')}</div>
    <div class="msg-content">
      <div class="msg-label">你</div>
      <div class="bubble plain-text">${esc(text)}</div>
    </div>
  </div>`);
}

function contextChipsNode(memories) {
  const chips = (memories || []).map((m) =>
    `<span class="chip" title="${esc(m.content || '')}"><b>${esc(KIND_LABELS[m.kind] || m.kind || '记忆')}</b><span>${esc(m.content || '')}</span></span>`
  ).join('');
  return makeNode(`<div class="context-chips"><span class="context-label">引用记忆</span>${chips}</div>`);
}

function reasoningNode() {
  return makeNode(`<details class="reasoning">
    <summary>${svgIcon('chevron', 'icon summary-chevron')}${svgIcon('brain')}<span>思考过程</span></summary>
    <div class="reasoning-body"></div>
  </details>`);
}

function toolCardNode({ id = '', name = '工具', args = '', risk = '', status = '执行中', output = '', error = '' }) {
  const riskBadge = risk ? `<span class="risk-badge ${riskClass(risk)}">${esc(risk)}</span>` : '';
  const stateClass = error ? ' failed' : (status === '完成' || status === '成功' ? ' ok' : '');
  let resultHtml = '';
  if (error) resultHtml = `<div><div class="tool-detail-label">错误</div><pre class="tool-pre error">${esc(error)}</pre></div>`;
  else if (output) resultHtml = `<div><div class="tool-detail-label">结果</div><pre class="tool-pre">${esc(output)}</pre></div>`;
  return makeNode(`<details class="tool-card${stateClass}" data-tool-id="${esc(id)}" data-tool-name="${esc(name)}">
    <summary>${svgIcon('chevron', 'icon summary-chevron')}${svgIcon('tool')}<span class="tool-name">${esc(name)}</span>${riskBadge}<span class="tool-status">${esc(status)}</span></summary>
    <div class="tool-detail">
      ${args ? `<div><div class="tool-detail-label">参数</div><pre class="tool-pre">${esc(args)}</pre></div>` : ''}
      ${resultHtml}
    </div>
  </details>`);
}

function approvalCardNode({ approvalId, tool, args, risk }) {
  const riskBadge = risk ? `<span class="risk-badge ${riskClass(risk)}">${esc(risk)}</span>` : '';
  return makeNode(`<div class="approval-card" data-approval-id="${esc(approvalId)}">
    <div class="approval-head">${svgIcon('shield')}<span>需要你的批准</span><code>${esc(tool || '工具')}</code>${riskBadge}</div>
    <p class="approval-desc">该操作可能修改本地环境或发起网络请求，请确认参数后决定。</p>
    <details class="approval-args"><summary>${svgIcon('chevron', 'icon summary-chevron')}<span>查看调用参数</span></summary>
      <pre class="tool-pre">${esc(prettyArgs(args))}</pre>
    </details>
    <div class="approval-actions">
      <button class="primary-btn" type="button" data-decision="approve">批准</button>
      <button class="ghost-btn" type="button" data-decision="deny">拒绝</button>
      <span class="approval-result"></span>
    </div>
  </div>`);
}

function noticeNode(text, icon = 'spark') {
  return makeNode(`<div class="notice-line">${svgIcon(icon)}<span>${esc(text)}</span></div>`);
}

function compactionNode(summary) {
  return makeNode(`<details class="compact-card">
    <summary>${svgIcon('chevron', 'icon summary-chevron')}${svgIcon('refresh')}<span>已压缩早期对话上下文</span></summary>
    <div class="reasoning-body">${esc(summary || '')}</div>
  </details>`);
}

function usageNode(usage) {
  if (!usage) return null;
  const parts = [];
  if (usage.inputTokens != null) parts.push(`输入 ${usage.inputTokens}`);
  if (usage.outputTokens != null) parts.push(`输出 ${usage.outputTokens}`);
  if (usage.totalTokens != null) parts.push(`合计 ${usage.totalTokens}`);
  if (!parts.length) return null;
  return makeNode(`<div class="usage-line">${esc(parts.join(' · '))} tokens</div>`);
}

function errorCardNode(message, canRetry = true) {
  return makeNode(`<div class="error-card">
    ${svgIcon('alert')}
    <div class="error-text">${esc(message || '发生未知错误')}</div>
    ${canRetry ? '<button class="retry-btn" type="button" data-action="retry">重试</button>' : ''}
  </div>`);
}

function renderHistory(messages) {
  el.messages.innerHTML = '';
  if (!messages.length) { showWelcome(); return; }
  hideWelcome();
  const toolCards = new Map();

  for (const msg of messages) {
    const role = msg.role;
    if (role === 'user') {
      el.messages.appendChild(userBubbleNode(msg.content || ''));
      continue;
    }
    if (role === 'system') continue;

    if (role === 'tool') {
      const card = toolCards.get(msg.toolCallId) || toolCards.get(msg.name);
      if (card) {
        fillToolResult(card, { ok: !String(msg.content || '').startsWith('Error'), output: msg.content || '' });
      } else {
        const standalone = toolCardNode({
          id: msg.toolCallId || '', name: msg.name || 'tool',
          status: '结果', output: msg.content || '',
        });
        el.messages.appendChild(standalone);
      }
      continue;
    }

    if (role !== 'assistant') continue;
    const meta = parseMaybeJson(msg.metadata) || {};
    const shell = assistantShell();
    const art = shell.querySelector('.artifact');
    el.messages.appendChild(shell);

    const reasoning = meta.reasoning || meta.reasoning_content || meta.thinking || '';
    if (reasoning) {
      const r = reasoningNode();
      r.querySelector('.reasoning-body').textContent = String(reasoning);
      art.appendChild(r);
    }
    if (msg.content) {
      const bubble = makeNode('<div class="bubble md-body"></div>');
      bubble.innerHTML = renderMarkdown(msg.content);
      art.appendChild(bubble);
    }
    const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
    for (const call of calls) {
      const card = toolCardNode({
        id: call.id || '', name: call.name || '工具',
        args: prettyArgs(call.arguments), status: '已执行',
      });
      if (call.id) toolCards.set(call.id, card);
      if (call.name) toolCards.set(call.name, card);
      art.appendChild(card);
    }
    const usage = usageNode(meta.usage || msg.usage);
    if (usage) art.appendChild(usage);
    if (!art.children.length) art.appendChild(makeNode('<div class="usage-line">（空回复）</div>'));
  }
}

function fillToolResult(card, { ok, output, error, durationMs }) {
  if (!card) return;
  card.classList.toggle('ok', Boolean(ok) && !error);
  card.classList.toggle('failed', Boolean(error) || ok === false);
  const status = card.querySelector('.tool-status');
  if (status) {
    status.textContent = error || ok === false
      ? '失败'
      : `完成${durationMs != null ? ` · ${Math.round(durationMs)} ms` : ''}`;
  }
  const detail = card.querySelector('.tool-detail');
  if (!detail) return;
  detail.querySelectorAll('.tool-result-slot').forEach((n) => n.remove());
  const slot = document.createElement('div');
  slot.className = 'tool-result-slot';
  const label = error || ok === false ? '错误' : '结果';
  const text = error || (ok === false ? (output || '执行失败') : (output || '（无输出）'));
  slot.innerHTML = `<div class="tool-detail-label">${label}</div><pre class="tool-pre${error || ok === false ? ' error' : ''}">${esc(text)}</pre>`;
  detail.appendChild(slot);
}

/* ------------------------------------------------------- SSE chat stream */

function newRun() {
  return {
    shell: null, reasoningEl: null, textBubble: null,
    text: '', reasoning: '', usage: null, renderQueued: false,
    toolCards: new Map(),
  };
}

function ensureAssistant() {
  if (!state.run) state.run = newRun();
  if (!state.run.shell || !state.run.shell.isConnected) {
    state.run.shell = assistantShell();
    el.messages.appendChild(state.run.shell);
    state.run.reasoningEl = null;
    state.run.textBubble = null;
  }
  return state.run.shell.querySelector('.artifact');
}

function ensureReasoning() {
  const art = ensureAssistant();
  if (!state.run.reasoningEl || !state.run.reasoningEl.isConnected) {
    state.run.reasoningEl = reasoningNode();
    art.appendChild(state.run.reasoningEl);
  }
  const body = state.run.reasoningEl.querySelector('.reasoning-body');
  body.textContent = state.run.reasoning;
}

function renderTextNow() {
  const run = state.run;
  if (!run) return;
  if (!run.textBubble || !run.textBubble.isConnected) {
    const art = ensureAssistant();
    const bubble = makeNode('<div class="bubble md-body is-streaming"></div>');
    run.textBubble = bubble;
    art.appendChild(bubble);
  }
  const bubble = run.textBubble;
  if (bubble.nextSibling) bubble.parentNode.appendChild(bubble);
  bubble.innerHTML = renderMarkdown(run.text) + (state.streaming ? '<span class="caret"></span>' : '');
  scrollToBottom();
}

function queueTextRender() {
  const run = state.run;
  const token = state.streamToken;
  if (!run || run.renderQueued) return;
  run.renderQueued = true;
  requestAnimationFrame(() => {
    if (token !== state.streamToken || state.run !== run) return;
    run.renderQueued = false;
    renderTextNow();
  });
}

async function streamChat(payload, onEvent, signal) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let detail = `请求失败 (${res.status})`;
    try {
      const data = JSON.parse(text);
      detail = data?.error || data?.message || detail;
    } catch { if (text && text.length < 200) detail = text; }
    throw new Error(detail);
  }
  if (!res.body?.getReader) throw new Error('当前环境不支持流式读取，请使用较新的浏览器');

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const handleFrame = (raw) => {
    const dataLines = [];
    for (const line of raw.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!dataLines.length) return;
    const payloadText = dataLines.join('\n').trim();
    if (!payloadText || payloadText === '[DONE]') return;
    try {
      const ev = JSON.parse(payloadText);
      if (ev && typeof ev === 'object') onEvent(ev);
    } catch { /* ignore malformed frame */ }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        handleFrame(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
    }
    buffer += decoder.decode();
    buffer = buffer.replace(/\r\n/g, '\n');
    if (buffer.trim()) handleFrame(buffer);
  } finally {
    reader.releaseLock?.();
  }
}

function handleEvent(ev) {
  const type = ev.type;
  switch (type) {
    case 'session': {
      if (ev.session?.id) {
        adoptSession(ev.session.id);
        upsertSession(ev.session);
      }
      break;
    }
    case 'run_start': {
      if (ev.runId) state.runId = ev.runId;
      adoptSession(ev.sessionId);
      state.run = newRun();
      try { voiceUi?.onAssistantStart?.(); } catch { /* voice must never break chat */ }
      const provider = ev.provider?.model || ev.provider?.name || state.srv?.provider?.model;
      setStreamingUi(true, provider ? `生成中 · ${provider}` : '生成中');
      break;
    }
    case 'memory_context': {
      if (Array.isArray(ev.memories) && ev.memories.length) {
        ensureAssistant().appendChild(contextChipsNode(ev.memories));
        scrollToBottom();
      }
      break;
    }
    case 'step_start': {
      const label = ev.step == null ? '' : (typeof ev.step === 'number' ? `第 ${ev.step} 步` : String(ev.step));
      if (label && !state.stopping) setStreamingUi(true, `执行中 · ${label}`);
      break;
    }
    case 'step_end':
      break;
    case 'text_delta': {
      if (!ev.delta) break;
      state.run.text += String(ev.delta);
      queueTextRender();
      try { voiceUi?.onAssistantDelta?.(state.run.text); } catch { /* voice must never break chat */ }
      break;
    }
    case 'reasoning_delta': {
      if (!ev.delta) break;
      state.run.reasoning += String(ev.delta);
      ensureReasoning();
      scrollToBottom();
      break;
    }
    case 'tool_call': {
      const art = ensureAssistant();
      const knownRisk = state.srv?.tools?.find((t) => t.name === ev.name)?.risk || '';
      const card = toolCardNode({
        id: ev.id || '', name: ev.name || '工具',
        args: prettyArgs(ev.arguments), risk: knownRisk, status: '执行中',
      });
      if (ev.id) state.run.toolCards.set(ev.id, card);
      art.appendChild(card);
      scrollToBottom();
      break;
    }
    case 'approval_request': {
      ensureAssistant().appendChild(approvalCardNode({
        approvalId: ev.approvalId, tool: ev.tool, args: ev.args, risk: ev.risk,
      }));
      scrollToBottom();
      if (!state.stopping) setStreamingUi(true, '等待你的批准');
      break;
    }
    case 'tool_result': {
      const card = state.run?.toolCards.get(ev.id)
        || [...(state.run?.toolCards.values() || [])].reverse().find((c) => c.dataset.toolName === ev.name && !c.querySelector('.tool-result-slot'));
      if (card) fillToolResult(card, {
        ok: ev.ok, output: ev.output, error: ev.error, durationMs: ev.durationMs,
      });
      else ensureAssistant().appendChild(toolCardNode({
        id: ev.id || '', name: ev.name || '工具',
        status: ev.ok === false ? '失败' : '完成',
        output: ev.ok === false ? '' : (ev.output || ''),
        error: ev.error || '',
      }));
      scrollToBottom();
      break;
    }
    case 'memory_saved': {
      const mCount = Array.isArray(ev.memories) ? ev.memories.length : 0;
      const pCount = Array.isArray(ev.profile) ? ev.profile.length : 0;
      if (mCount || pCount) {
        const text = `已沉淀 ${mCount} 条记忆${pCount ? ` · 更新 ${pCount} 项档案` : ''}`;
        ensureAssistant().appendChild(noticeNode(text, 'brain'));
        toast(text, 'ok');
        scrollToBottom();
        if (state.panel === 'memory') loadMemoryPanel();
      }
      break;
    }
    case 'compaction': {
      ensureAssistant().appendChild(compactionNode(ev.summary));
      scrollToBottom();
      break;
    }
    case 'usage': {
      state.run.usage = ev;
      break;
    }
    case 'done': {
      if (ev.usage) state.run.usage = ev.usage;
      if (!state.run.text && ev.answer) {
        state.run.text = String(ev.answer);
        state.run.renderQueued = false;
        renderTextNow();
      }
      if (state.run.textBubble) state.run.textBubble.classList.remove('is-streaming');
      const usage = usageNode(state.run.usage);
      if (usage) ensureAssistant().appendChild(usage);
      adoptSession(ev.sessionId);
      finishStream('done');
      refreshSessions();
      try { voiceUi?.onAssistantDone(state.run?.text || ev.answer || ''); } catch { /* voice must never break chat */ }
      break;
    }
    case 'cancelled': {
      if (state.run?.textBubble) state.run.textBubble.classList.remove('is-streaming');
      ensureAssistant().appendChild(noticeNode('已停止生成', 'stop'));
      finishStream('cancelled');
      refreshSessions();
      break;
    }
    case 'error': {
      if (state.run?.textBubble) state.run.textBubble.classList.remove('is-streaming');
      el.messages.appendChild(errorCardNode(ev.message || '生成过程中出错'));
      finishStream('error');
      break;
    }
    default:
      break;
  }
}

function finishStream(reason) {
  clearTimeout(state.stopTimer);
  state.stopTimer = null;
  state.runId = null;
  state.abortController = null;
  setStreamingUi(false);
  if (state.run?.textBubble) state.run.textBubble.classList.remove('is-streaming');
  if (reason === 'error') el.composerHint.textContent = '可点击错误卡片中的「重试」重新发送';
  else updateComposerHint();
  scrollToBottom();
  if (reason !== 'error') flushMessageQueue();
}

async function sendMessage(text, { retry = false } = {}) {
  const message = String(text ?? '').trim();
  if (!message) {
    if (!retry && !state.streaming) flushMessageQueue();
    return;
  }
  voiceUi?.stopSpeaking();
  if (state.streaming) {
    if (!retry) {
      enqueueMessage(message);
      el.composerInput.value = '';
      autoSizeInput();
      updateComposerHint();
    }
    return;
  }
  if (!retry) {
    state.lastUserMessage = message;
    hideWelcome();
    el.messages.appendChild(userBubbleNode(message));
    el.composerInput.value = '';
    autoSizeInput();
  } else {
    el.messages.querySelectorAll('.error-card').forEach((n) => n.remove());
  }
  scrollToBottom(true);
  state.run = newRun();
  const controller = new AbortController();
  state.abortController = controller;
  state.streamToken++;
  const token = state.streamToken;
  setStreamingUi(true);

  const payload = { message };
  if (state.activeSessionId) payload.sessionId = state.activeSessionId;
  payload.access = currentSessionAccess();

  try {
    await streamChat(payload, (ev) => {
      if (token === state.streamToken) handleEvent(ev);
    }, controller.signal);
    if (token === state.streamToken && state.streaming) {
      // Server closed the stream without a terminal event.
      if (state.run?.textBubble) state.run.textBubble.classList.remove('is-streaming');
      finishStream('done');
      refreshSessions();
    }
  } catch (err) {
    if (err?.name === 'AbortError' || token !== state.streamToken) return;
    if (state.run?.textBubble) state.run.textBubble.classList.remove('is-streaming');
    el.messages.appendChild(errorCardNode(err.message || '请求失败，请检查本地服务或模型配置'));
    finishStream('error');
  }
}

async function stopRun() {
  if (!state.streaming || state.stopping) return;
  state.stopping = true;
  voiceUi?.stopSpeaking();
  const token = state.streamToken;
  setRunStatus('正在停止…');
  const runId = state.runId;
  try {
    if (runId) await api('/api/cancel', { method: 'POST', body: { runId } });
    else {
      state.abortController?.abort();
      if (state.run?.textBubble) state.run.textBubble.classList.remove('is-streaming');
      finishStream('cancelled');
      refreshSessions();
    }
  } catch (err) {
    toast('停止请求失败：' + err.message, 'error');
  }
  state.stopTimer = setTimeout(() => {
    if (state.streaming && state.streamToken === token) {
      state.abortController?.abort();
      if (state.run?.textBubble) state.run.textBubble.classList.remove('is-streaming');
      finishStream('cancelled');
      refreshSessions();
    }
  }, 2500);
  // A queued message may have started a new run while the cancel request was in flight.
  if (state.streamToken !== token) {
    clearTimeout(state.stopTimer);
    state.stopTimer = null;
  }
}

async function submitApproval(card, decision) {
  const approvalId = card.dataset.approvalId;
  if (!approvalId) return;
  const buttons = [...card.querySelectorAll('[data-decision]')];
  const result = card.querySelector('.approval-result');
  buttons.forEach((b) => { b.disabled = true; });
  if (result) result.textContent = decision === 'approve' ? '已批准，等待执行…' : '已拒绝…';
  try {
    await api(`/api/approvals/${encodeURIComponent(approvalId)}`, { method: 'POST', body: { decision } });
    if (result) result.textContent = decision === 'approve' ? '已批准' : '已拒绝';
  } catch (err) {
    if (result) result.textContent = `提交失败：${err.message}`;
    buttons.forEach((b) => { b.disabled = false; });
    toast('审批提交失败：' + err.message, 'error');
  }
}

/* ----------------------------------------------------------- memory panel */

function statCard(label, value, icon, sub = '', small = false) {
  return `<div class="stat-card">
    <div class="stat-label">${svgIcon(icon)}<span>${esc(label)}</span></div>
    <div class="stat-value${small ? ' small' : ''}">${esc(value)}</div>
    ${sub ? `<div class="stat-sub">${esc(sub)}</div>` : ''}
  </div>`;
}

function renderMemoryStats(memory) {
  const total = memory?.total ?? 0;
  const pending = memory?.pending ?? 0;
  const byKind = memory?.byKind || {};
  const kindChips = Object.entries(byKind).filter(([, n]) => n > 0)
    .map(([k, n]) => `<span class="chip"><b>${esc(KIND_LABELS[k] || k)}</b><span>${n}</span></span>`).join('');
  el.memoryStats.innerHTML = statCard('记忆总数', total, 'brain', '去重后的有效记忆')
    + statCard('用户档案', memory?.profileEntries ?? 0, 'shield', '核心身份与长期设定')
    + statCard('待确认记忆', pending, 'clock', '等待你确认后写入长期记忆')
    + `<div class="stat-card"><div class="stat-label">${svgIcon('spark')}<span>类型分布</span></div><div class="kind-chips">${kindChips || '<span class="stat-sub">暂无记忆</span>'}</div></div>`;
}

async function loadMemoryPanel() {
  const token = ++state.memoryToken;
  try {
    const [srv, memRes, profRes, pendingRes] = await Promise.all([
      api('/api/state'),
      api(`/api/memories?q=${encodeURIComponent(el.memorySearch.value.trim())}&limit=60`),
      api('/api/profile'),
      api('/api/memories?status=pending&limit=50'),
    ]);
    if (token !== state.memoryToken) return;
    state.srv = srv;
    renderStateInfo();
    renderMemoryStats(srv.memory);
    renderMemoryList(Array.isArray(memRes?.memories) ? memRes.memories : []);
    renderPendingMemoryList(Array.isArray(pendingRes?.memories) ? pendingRes.memories : []);
    renderProfileList(Array.isArray(profRes?.profile) ? profRes.profile : []);
  } catch (err) {
    if (token !== state.memoryToken) return;
    toast('加载记忆失败：' + err.message, 'error');
  }
}

function renderMemoryList(memories) {
  el.memoryCount.textContent = String(memories.length);
  if (!memories.length) {
    el.memoryList.innerHTML = `<div class="empty-box">${el.memorySearch.value.trim() ? '没有找到匹配的记忆' : '还没有记忆，聊聊天或手动添加一条吧'}</div>`;
    return;
  }
  el.memoryList.innerHTML = memories.map((m) => {
    const importance = Number(m.importance ?? 0.5);
    const pct = Math.max(0, Math.min(100, Math.round(importance * 100)));
    const tags = Array.isArray(m.tags) ? m.tags : [];
    return `<article class="memory-item" data-id="${esc(m.id)}">
      <div class="memory-top">
        <span class="kind-badge">${esc(KIND_LABELS[m.kind] || m.kind || 'fact')}</span>
        ${m.score != null ? `<span class="source-badge">匹配 ${Number(m.score).toFixed(2)}</span>` : ''}
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(m.updatedAt || m.createdAt))}</span>
      </div>
      <div class="memory-content">${esc(m.content || '')}</div>
      <div class="memory-bottom">
        <div class="importance-bar" title="重要度 ${pct}%"><i style="width:${pct}%"></i></div>
        <span class="importance-num">${importance.toFixed(2)}</span>
        ${tags.length ? `<div class="memory-tags">${tags.map((t) => `<span class="memory-tag">#${esc(t)}</span>`).join('')}</div>` : ''}
        <button class="mini-danger" type="button" data-action="delete-memory" title="删除这条记忆">${svgIcon('trash')}删除</button>
      </div>
    </article>`;
  }).join('');
}

function renderPendingMemoryList(memories) {
  const list = Array.isArray(memories) ? memories : [];
  el.pendingMemoryCount.textContent = String(list.length);
  if (!list.length) {
    el.pendingMemoryList.innerHTML = '<div class="empty-box pending-memory-empty">暂无待确认记忆</div>';
    return;
  }
  el.pendingMemoryList.innerHTML = list.map((m) => {
    const id = m.id == null ? '' : String(m.id);
    const kindLabel = KIND_LABELS[m.kind] || m.kind || '事实';
    const source = m.source == null ? '' : String(m.source);
    const scope = m.scope == null ? '' : String(m.scope);
    const confidence = typeof m.confidence === 'number' && Number.isFinite(m.confidence)
      ? `${Math.round(Math.max(0, Math.min(1, m.confidence)) * 100)}%`
      : '';
    const conflictWith = Array.isArray(m.conflictWith)
      ? m.conflictWith.filter((cid) => cid != null && String(cid) !== '').map(String)
      : [];
    const conflictReason = m.conflictReason == null ? '' : String(m.conflictReason);
    const conflictHtml = conflictWith.length
      ? `<div class="pending-conflict">
          ${svgIcon('alert')}
          <span>与既有记忆冲突：${conflictWith.map((cid) => `<code>${esc(cid)}</code>`).join('、')}</span>
          ${conflictReason ? `<div class="pending-conflict-reason">${esc(conflictReason)}</div>` : ''}
        </div>`
      : (conflictReason
        ? `<div class="pending-conflict">${svgIcon('alert')}<span>${esc(conflictReason)}</span></div>`
        : '');
    const busy = state.pendingActions.has(id);
    const disabled = busy ? ' disabled' : '';
    return `<article class="memory-item pending-memory-item" role="listitem" data-id="${esc(id)}">
      <div class="memory-top">
        <span class="kind-badge">${esc(kindLabel)}</span>
        ${source ? `<span class="source-badge pending-source">来源 ${esc(source)}</span>` : ''}
        ${confidence ? `<span class="source-badge pending-confidence">置信度 ${esc(confidence)}</span>` : ''}
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(m.createdAt || m.updatedAt))}</span>
      </div>
      <div class="memory-content pending-memory-content">${esc(m.content || '')}</div>
      ${scope ? `<div class="pending-memory-meta"><span class="pending-meta-item">范围：${esc(scope)}</span></div>` : ''}
      ${conflictHtml}
      <div class="pending-memory-actions">
        <button class="primary-btn pending-accept-btn" type="button" data-action="accept-pending"${disabled}>接受</button>
        <button class="mini-danger pending-reject-btn" type="button" data-action="reject-pending"${disabled}>拒绝</button>
      </div>
    </article>`;
  }).join('');
}

async function decidePendingMemory(id, action, card) {
  const key = String(id ?? '');
  if (!key || state.pendingActions.has(key)) return;
  state.pendingActions.add(key);
  const buttons = card ? [...card.querySelectorAll('button')] : [];
  buttons.forEach((b) => { b.disabled = true; });
  try {
    if (action === 'accept') {
      await api(`/api/memories/${encodeURIComponent(key)}/approve`, { method: 'POST', body: {} });
      toast('已接受记忆', 'ok');
    } else {
      await api(`/api/memories/${encodeURIComponent(key)}/reject`, { method: 'POST', body: { reason: '用户拒绝' } });
      toast('已拒绝记忆', 'ok');
    }
  } catch (err) {
    state.pendingActions.delete(key);
    buttons.forEach((b) => { b.disabled = false; });
    toast(`${action === 'accept' ? '接受' : '拒绝'}记忆失败：${err.message}`, 'error');
    return;
  }
  state.pendingActions.delete(key);
  await loadMemoryPanel();
}

function renderProfileList(entries) {
  if (!entries.length) {
    el.profileList.innerHTML = '<div class="empty-box">还没有用户档案，可在上方添加长期设定</div>';
    return;
  }
  el.profileList.innerHTML = entries.map((p) => `<article class="profile-item" data-key="${esc(p.key)}">
    <div class="profile-key">${esc(p.key)}</div>
    <div class="profile-value">${esc(p.value)}</div>
    <button class="mini-danger" type="button" data-action="delete-profile" title="删除该档案项">${svgIcon('trash')}</button>
  </article>`).join('');
}

async function addMemory() {
  const content = el.memoryContent.value.trim();
  if (!content) return;
  el.btnMemoryAdd.disabled = true;
  try {
    const data = await api('/api/memories', {
      method: 'POST',
      body: {
        content,
        kind: el.memoryKind.value,
        importance: Number(el.memoryImportance.value),
      },
    });
    el.memoryContent.value = '';
    const actionText = data?.action === 'merged' ? '已合并到相似记忆' : data?.action === 'skipped' ? '内容为空或已跳过' : '记忆已保存';
    toast(actionText, 'ok');
    await loadMemoryPanel();
  } catch (err) {
    toast('保存记忆失败：' + err.message, 'error');
  } finally {
    el.btnMemoryAdd.disabled = false;
  }
}

async function removeMemory(id) {
  const ok = await showDialog({ title: '删除记忆', description: '删除后无法恢复，确认继续？', confirmText: '删除', danger: true });
  if (!ok) return;
  try {
    await api(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('记忆已删除', 'ok');
    await loadMemoryPanel();
  } catch (err) {
    toast('删除记忆失败：' + err.message, 'error');
  }
}

async function saveProfile() {
  const key = el.profileKey.value.trim();
  const value = el.profileValue.value.trim();
  if (!key || !value) return;
  el.btnProfileSave.disabled = true;
  try {
    await api('/api/profile', { method: 'PUT', body: { key, value, importance: 0.7 } });
    el.profileKey.value = '';
    el.profileValue.value = '';
    toast('档案已更新', 'ok');
    await loadMemoryPanel();
  } catch (err) {
    toast('保存档案失败：' + err.message, 'error');
  } finally {
    el.btnProfileSave.disabled = false;
  }
}

async function removeProfile(key) {
  const ok = await showDialog({ title: '删除档案项', description: `确认删除「${key}」？`, confirmText: '删除', danger: true });
  if (!ok) return;
  try {
    await api(`/api/profile/${encodeURIComponent(key)}`, { method: 'DELETE' });
    toast('档案项已删除', 'ok');
    await loadMemoryPanel();
  } catch (err) {
    toast('删除档案失败：' + err.message, 'error');
  }
}

/* ------------------------------------------------------------ tools panel */

function renderOverview(srv) {
  const provider = srv?.provider || {};
  const memory = srv?.memory || {};
  const workspace = srv?.workspace || '未设置';
  el.overviewCards.innerHTML =
    statCard('当前模型', provider.model || '未配置', 'spark', `${provider.name || '-'} · ${provider.type || '-'}`, true)
    + statCard('工作区', workspace, 'folder', '本地文件与命令的默认根目录', true)
    + statCard('记忆概况', `${memory.total ?? 0} 条`, 'brain', `用户档案 ${memory.profileEntries ?? 0} 项`)
    + statCard('桌面热键', srv?.ui?.hotkey || 'Ctrl+Shift+Space', 'shield', '系统级呼出快捷键', true);
  if (srv?.ui?.hotkey) el.hotkeyValue.textContent = srv.ui.hotkey;
}

function renderTools(tools) {
  el.toolsCount.textContent = String(tools.length);
  if (!tools.length) {
    el.toolsList.innerHTML = '<div class="empty-box">暂无可用工具</div>';
    return;
  }
  el.toolsList.innerHTML = tools.map((t) => {
    const risk = t.risk || 'read';
    return `<article class="tool-item">
      <div class="tool-item-icon">${svgIcon('tool')}</div>
      <div class="tool-item-main">
        <div class="tool-item-title">
          <code>${esc(t.name)}</code>
          <span class="risk-badge ${riskClass(risk)}">${esc(RISK_LABELS[risk] || risk)}</span>
          ${t.source ? `<span class="source-badge">${esc(t.source)}</span>` : ''}
        </div>
        <p class="tool-item-desc">${esc(t.description || '无描述')}</p>
      </div>
    </article>`;
  }).join('');
}

// --- System prompt (delimited) ---
async function saveSystemPrompt(value) {
  try {
    const data = await api('/api/system-prompt', { method: 'PUT', body: { systemPrompt: value } });
    state.systemPromptCustom = data?.custom ?? value;
    state.systemPromptEffective = data?.effective || '';
    el.systemPromptInput.value = state.systemPromptCustom;
    if (!el.systemPromptPreview.hidden) {
      el.systemPromptPreview.innerHTML = esc(state.systemPromptEffective);
    }
    if (state.srv?.ui) state.srv.ui.systemPromptConfigured = Boolean(state.systemPromptCustom);
    toast(value ? '系统提示词已保存并立即生效' : '自定义系统提示词已清空', 'ok');
  } catch (err) {
    toast('保存系统提示词失败：' + err.message, 'error');
  }
}

function toggleSystemPromptPreview() {
  if (!el.systemPromptPreview.hidden) {
    el.systemPromptPreview.hidden = true;
    el.btnSystemPromptPreview.textContent = '查看完整生效提示词';
    return;
  }
  el.systemPromptPreview.innerHTML = esc(state.systemPromptEffective || '（尚未加载生效提示词）');
  el.systemPromptPreview.hidden = false;
  el.btnSystemPromptPreview.textContent = '收起完整生效提示词';
}

async function loadToolsPanel() {
  try {
    const [srv, data, promptData] = await Promise.all([
      api('/api/state'), api('/api/tools'), api('/api/system-prompt'),
    ]);
    state.srv = srv;
    renderStateInfo();
    renderOverview(srv);
    renderTools(Array.isArray(data?.tools) ? data.tools : (srv.tools || []));
    state.systemPromptCustom = promptData?.custom || '';
    state.systemPromptEffective = promptData?.effective || '';
    el.systemPromptInput.value = state.systemPromptCustom;
    el.systemPromptPreview.hidden = true;
    el.btnSystemPromptPreview.textContent = '查看完整生效提示词';
  } catch (err) {
    toast('加载工具列表失败：' + err.message, 'error');
  }
}

/* ------------------------------------------------------------ email panel */

// Email subjects, senders and bodies are untrusted external data: everything is
// rendered through esc() / textContent, never as raw HTML.

function emailLimitValue() {
  const n = Math.round(Number(el.emailLimit.value));
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(200, Math.max(1, n));
}

function emailMessageUrl(query = '') {
  const account = el.emailFilterAccount.value || '';
  const limit = String(emailLimitValue());
  if (query) {
    const params = new URLSearchParams({ q: query, limit });
    if (account) params.set('account', account);
    return `/api/email/search?${params.toString()}`;
  }
  const params = new URLSearchParams({ limit });
  if (account) params.set('account', account);
  if (el.emailUnreadOnly.checked) params.set('unseenOnly', '1');
  return `/api/email/messages?${params.toString()}`;
}

function formatEmailDate(iso) {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

function formatBytes(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function emailAccountLabel(id, fallback = '') {
  const account = state.emailAccounts.find((a) => a.id === id);
  return account?.name || fallback || id || '';
}

function emailIsUnseen(message) {
  const flags = Array.isArray(message?.flags) ? message.flags : [];
  return !flags.some((f) => String(f).replace(/^\\+/, '').toLowerCase() === 'seen');
}

function htmlToPlainText(html) {
  // DOMParser documents are inert: scripts never run and resources never load.
  try {
    const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
    doc.querySelectorAll('script, style, noscript, template').forEach((node) => node.remove());
    return String(doc.body?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  } catch { return ''; }
}

function applyEmailAccounts(data) {
  state.emailAccounts = Array.isArray(data?.accounts) ? data.accounts : [];
  renderEmailAccounts();
}

function renderEmailAccounts() {
  const accounts = state.emailAccounts;
  el.emailAccountCount.textContent = String(accounts.length);

  // Keep the filter select in sync without dropping a valid selection.
  const previous = el.emailFilterAccount.value;
  el.emailFilterAccount.innerHTML = '<option value="">全部账号</option>' + accounts.map((a) =>
    `<option value="${esc(a.id)}">${esc(a.name || a.id)}</option>`
  ).join('');
  el.emailFilterAccount.value = accounts.some((a) => a.id === previous) ? previous : '';

  if (!accounts.length) {
    el.emailAccountsList.innerHTML = '<div class="empty-box">还没有邮箱账号，在下方添加一个 IMAP 账号即可开始读取。</div>';
    return;
  }
  el.emailAccountsList.innerHTML = accounts.map((a) => {
    const status = a.configured
      ? '<span class="email-badge ok">已配置</span>'
      : '<span class="email-badge warn">未配置</span>';
    const testing = state.emailTesting.has(a.id);
    const address = `${a.user || '-'}@${a.host || '-'}:${a.port ?? ''}`;
    return `<article class="email-account-item" role="listitem" data-id="${esc(a.id)}">
      <div class="email-account-main">
        <div class="email-account-title">${esc(a.name || a.id)}${status}<span class="source-badge">${esc(a.id)}</span></div>
        <div class="email-account-meta"><code>${esc(address)}</code></div>
        <div class="email-account-meta">默认文件夹 ${esc(a.mailbox || 'INBOX')} · ${a.secure === false ? '非加密连接' : 'SSL/TLS'} · ${a.hasPassword ? '已保存凭据' : '未保存凭据'}</div>
      </div>
      <div class="email-account-actions">
        <button class="ghost-btn" type="button" data-action="test"${testing ? ' disabled' : ''}>${testing ? '测试中…' : '测试连接'}</button>
        <button class="mini-danger" type="button" data-action="delete">${svgIcon('trash')}删除</button>
      </div>
    </article>`;
  }).join('');
}

async function loadEmailAccounts() {
  try {
    const data = await api('/api/email/accounts');
    applyEmailAccounts(data);
  } catch (err) {
    toast('加载邮箱账号失败：' + err.message, 'error');
  }
}

function renderEmailErrors(errors) {
  const list = Array.isArray(errors) ? errors.filter((e) => e && e.error) : [];
  if (!list.length) {
    el.emailErrors.hidden = true;
    el.emailErrors.innerHTML = '';
    return;
  }
  el.emailErrors.hidden = false;
  el.emailErrors.innerHTML = list.map((e) => {
    const label = e.accountId ? `<b>${esc(emailAccountLabel(e.accountId))}</b>：` : '';
    return `<div class="email-error-item">${svgIcon('alert')}<span>${label}${esc(e.error)}</span></div>`;
  }).join('');
}

function renderEmailMessages() {
  const messages = state.emailMessages;
  el.emailMessageCount.textContent = String(messages.length);
  if (!messages.length) {
    const hint = state.emailQuery
      ? `没有找到与「${state.emailQuery}」匹配的邮件`
      : (state.emailAccounts.length ? '当前条件下没有可显示的邮件' : '还没有邮箱账号，先在上方添加一个账号');
    el.emailMessageList.innerHTML = `<div class="empty-box">${esc(hint)}</div>`;
    return;
  }
  el.emailMessageList.innerHTML = messages.map((m, index) => {
    const unseen = emailIsUnseen(m);
    const attachments = Array.isArray(m.attachments) ? m.attachments : [];
    const attachCount = attachments.length;
    return `<article class="email-item${unseen ? ' is-unread' : ''}" role="listitem" tabindex="0" data-index="${index}">
      <div class="email-item-top">
        <span class="email-badge account">${esc(m.accountName || emailAccountLabel(m.accountId, m.accountId))}</span>
        ${m.mailbox ? `<span class="source-badge">${esc(m.mailbox)}</span>` : ''}
        ${unseen ? '<span class="email-badge unread">未读</span>' : ''}
        ${m.hasAttachments || attachCount ? `<span class="email-attach" title="含附件">${svgIcon('paperclip')}${attachCount ? `附件 ${attachCount}` : '含附件'}</span>` : ''}
        <span class="email-item-date">${esc(formatEmailDate(m.date))}</span>
      </div>
      <div class="email-item-subject">${esc(m.subject || '（无主题）')}</div>
      <div class="email-item-from">${esc(m.from || '未知发件人')}</div>
      ${m.snippet ? `<div class="email-item-snippet">${esc(m.snippet)}</div>` : ''}
    </article>`;
  }).join('');
}

function applyEmailMessages(data) {
  state.emailMessages = Array.isArray(data?.messages) ? data.messages : [];
  renderEmailErrors(Array.isArray(data?.errors) ? data.errors : []);
  renderEmailMessages();
}

async function loadEmailMessages() {
  const token = ++state.emailToken;
  try {
    const data = await api(emailMessageUrl(state.emailQuery));
    if (token !== state.emailToken) return;
    applyEmailMessages(data);
  } catch (err) {
    if (token !== state.emailToken) return;
    state.emailMessages = [];
    renderEmailMessages();
    renderEmailErrors([{ accountId: '', error: `加载邮件失败：${err.message}` }]);
    toast('加载邮件失败：' + err.message, 'error');
  }
}

async function loadEmailPanel() {
  const token = ++state.emailToken;
  try {
    const [accountsData, messagesData] = await Promise.all([
      api('/api/email/accounts'),
      api(emailMessageUrl(state.emailQuery)).catch((err) => ({
        messages: [],
        errors: [{ accountId: '', error: `加载邮件失败：${err.message}` }],
      })),
    ]);
    if (token !== state.emailToken) return;
    applyEmailAccounts(accountsData);
    applyEmailMessages(messagesData);
  } catch (err) {
    if (token !== state.emailToken) return;
    toast('加载邮件面板失败：' + err.message, 'error');
  }
}

async function runEmailSearch() {
  const q = el.emailSearchInput.value.trim();
  if (q === state.emailQuery) { await loadEmailMessages(); return; }
  state.emailQuery = q;
  await loadEmailMessages();
}

async function clearEmailSearch() {
  el.emailSearchInput.value = '';
  state.emailQuery = '';
  await loadEmailMessages();
}

async function saveEmailAccount() {
  const name = el.emailAccountName.value.trim();
  const host = el.emailAccountHost.value.trim();
  const user = el.emailAccountUser.value.trim();
  if (!host) { toast('请填写 IMAP 服务器地址', 'error'); el.emailAccountHost.focus(); return; }
  if (!user) { toast('请填写邮箱账号', 'error'); el.emailAccountUser.focus(); return; }
  const port = Number(el.emailAccountPort.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) { toast('端口需为 1-65535 的整数', 'error'); el.emailAccountPort.focus(); return; }
  const body = {
    name: name || user,
    host,
    port,
    secure: el.emailAccountSecure.checked,
    user,
    password: el.emailAccountPassword.value,
    mailbox: el.emailAccountMailbox.value.trim() || 'INBOX',
  };
  const id = el.emailAccountId.value.trim();
  if (id) body.id = id;
  el.btnEmailAccountSave.disabled = true;
  try {
    const data = await api('/api/email/accounts', { method: 'POST', body });
    el.emailAccountForm.reset(); // restores port 993 / SSL checked / INBOX defaults
    toast('邮箱账号已保存', 'ok');
    applyEmailAccounts(data);
    await loadEmailAccounts();
  } catch (err) {
    toast('保存邮箱账号失败：' + err.message, 'error');
  } finally {
    el.btnEmailAccountSave.disabled = false;
  }
}

async function testEmailAccount(id) {
  if (!id || state.emailTesting.has(id)) return;
  state.emailTesting.add(id);
  renderEmailAccounts();
  try {
    const data = await api('/api/email/test', { method: 'POST', body: { id } });
    if (data?.ok) {
      const boxes = Array.isArray(data.mailboxes) ? data.mailboxes.length : 0;
      toast(`连接成功${boxes ? `，发现 ${boxes} 个文件夹` : ''}`, 'ok');
    } else {
      toast('连接失败：' + (data?.message || '未知错误'), 'error');
    }
  } catch (err) {
    toast('连接失败：' + err.message, 'error');
  } finally {
    state.emailTesting.delete(id);
    if (state.panel === 'email') renderEmailAccounts();
  }
}

async function deleteEmailAccount(id) {
  const account = state.emailAccounts.find((a) => a.id === id);
  const ok = await showDialog({
    title: '删除邮箱账号',
    description: `将从本地配置移除「${account?.name || id}」的邮箱账号（不影响邮箱服务器上的邮件）。`,
    confirmText: '删除', danger: true,
  });
  if (!ok) return;
  try {
    const data = await api(`/api/email/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.emailAccounts = Array.isArray(data?.accounts) ? data.accounts : state.emailAccounts.filter((a) => a.id !== id);
    if (el.emailFilterAccount.value === id) el.emailFilterAccount.value = '';
    renderEmailAccounts();
    closeEmailReader();
    toast('邮箱账号已删除', 'ok');
    await loadEmailMessages();
  } catch (err) {
    toast('删除邮箱账号失败：' + err.message, 'error');
  }
}

function closeEmailReader() {
  state.emailReaderToken++;
  el.emailReader.hidden = true;
  el.emailReaderBody.innerHTML = '';
  el.emailMessageList.querySelectorAll('.email-item.is-open').forEach((n) => n.classList.remove('is-open'));
}

function renderEmailReader(message) {
  const m = message || {};
  const attachments = Array.isArray(m.attachments) ? m.attachments : [];
  const rows = [
    ['主题', m.subject || '（无主题）'],
    ['发件人', m.from || '（未知）'],
    ['收件人', m.to || ''],
    ['时间', formatEmailDate(m.date) || '（未知）'],
    ['账号', `${emailAccountLabel(m.accountId, m.accountName || m.accountId || '')}${m.mailbox ? ` · ${m.mailbox}` : ''}`],
  ];
  const metaHtml = rows.filter(([, value]) => value !== '').map(([key, value]) =>
    `<div class="email-reader-row"><span class="email-reader-key">${esc(key)}</span><span class="email-reader-val">${esc(value)}</span></div>`
  ).join('');
  const attachHtml = attachments.length
    ? `<div class="email-reader-attachments"><div class="email-reader-label">附件（${attachments.length}）</div>${attachments.map((a) => {
        const meta = [a.contentType || '', formatBytes(a.size)].filter(Boolean).join(' · ');
        return `<div class="email-attach-item">${svgIcon('paperclip')}<span>${esc(a.filename || '未命名附件')}</span>${meta ? `<span class="email-attach-meta">${esc(meta)}</span>` : ''}</div>`;
      }).join('')}</div>`
    : '';
  let bodyText = typeof m.text === 'string' ? m.text : '';
  if (!bodyText.trim() && typeof m.html === 'string' && m.html) bodyText = htmlToPlainText(m.html);
  const emptyNote = bodyText.trim() ? '' : '<div class="email-reader-empty">（该邮件没有可供显示的文本正文）</div>';
  el.emailReaderBody.innerHTML = `<div class="email-reader-meta">${metaHtml}</div>${attachHtml}
    <div class="email-reader-body-label">正文</div>
    <pre class="email-reader-text"></pre>${emptyNote}`;
  // Plain text only — untrusted body content never touches innerHTML.
  el.emailReaderBody.querySelector('.email-reader-text').textContent = bodyText;
}

async function openEmailMessage(index, item) {
  const summary = state.emailMessages[index];
  if (!summary) return;
  if (item) {
    el.emailMessageList.querySelectorAll('.email-item.is-open').forEach((n) => n.classList.remove('is-open'));
    item.classList.add('is-open');
  }
  const token = ++state.emailReaderToken;
  el.emailReader.hidden = false;
  el.emailReaderBody.innerHTML = '<div class="email-reader-loading">正在加载邮件正文…</div>';
  el.emailReader.scrollIntoView({ block: 'nearest' });
  try {
    const params = new URLSearchParams({ account: summary.accountId, uid: String(summary.uid) });
    if (summary.mailbox) params.set('mailbox', summary.mailbox);
    const data = await api(`/api/email/message?${params.toString()}`);
    if (token !== state.emailReaderToken) return;
    renderEmailReader(data?.message || summary);
  } catch (err) {
    if (token !== state.emailReaderToken) return;
    el.emailReaderBody.innerHTML = `<div class="email-error-item">${svgIcon('alert')}<span>加载邮件正文失败：${esc(err.message || String(err))}</span></div>`;
  }
}

/* --------------------------------------------------------- features panel */

function asArray(data, key) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data[key])) return data[key];
  return [];
}

function parseFeatureJson(value, label) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON：${err.message}`);
  }
}

function prettyJson(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    const parsed = parseMaybeJson(value);
    if (parsed === null) return value;
    try { return JSON.stringify(parsed, null, 2); } catch { return value; }
  }
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function featureInt(input, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(input?.value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function featureFloat(input, fallback, min = 0, max = 1) {
  const n = Number(input?.value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function setFeatureResult(node, text, kind = '') {
  if (!node) return;
  node.className = `feature-result${kind ? ' ' + kind : ''}`;
  node.textContent = text;
  node.hidden = false;
}

function clearFeatureResult(node) {
  if (!node) return;
  node.hidden = true;
  node.textContent = '';
  node.className = 'feature-result';
}

async function withFeatureBusy(key, btn, fn) {
  if (state.featureBusy.has(key)) return undefined;
  state.featureBusy.add(key);
  if (btn) btn.disabled = true;
  try {
    return await fn();
  } finally {
    state.featureBusy.delete(key);
    if (btn) btn.disabled = false;
  }
}

// --- shared config load/save ---

function fillFeatureConfig(data) {
  let cfg = {};
  if (data && (data.dreaming || data.proactive || data.relations || data.triggers)) cfg = data;
  else if (data?.config && (data.config.dreaming || data.config.proactive || data.config.relations || data.config.triggers)) cfg = data.config;
  else if (data?.features) cfg = data.features;

  const d = cfg.dreaming || {};
  el.featDreamingEnabled.checked = Boolean(d.enabled);
  el.featDreamingInterval.value = String(Math.max(1, Math.round(Number(d.intervalMs ?? 21600000) / 60000)));
  el.featDreamingMaxSessions.value = String(Number.isFinite(Number(d.maxSessions)) ? Number(d.maxSessions) : 10);
  el.featDreamingMaxMemories.value = String(Number.isFinite(Number(d.maxMemories)) ? Number(d.maxMemories) : 100);
  el.featDreamingMaxProposals.value = String(Number.isFinite(Number(d.maxProposals)) ? Number(d.maxProposals) : 10);
  el.featDreamingRequireConfirmation.checked = d.requireConfirmation !== false;

  const p = cfg.proactive || {};
  el.featProactiveEnabled.checked = Boolean(p.enabled);
  el.featProactiveInterval.value = String(Math.max(1, Math.round(Number(p.intervalMs ?? 300000) / 60000)));
  el.featProactiveConfidence.value = String(Number.isFinite(Number(p.confidenceThreshold)) ? Number(p.confidenceThreshold) : 0.75);
  el.featProactiveMaxCandidates.value = String(Number.isFinite(Number(p.maxCandidates)) ? Number(p.maxCandidates) : 5);

  const r = cfg.relations || {};
  el.featRelationsEnabled.checked = r.enabled !== false;
  el.featRelationsAutoLink.checked = r.autoLink !== false;
  const allowed = Array.isArray(r.allowed) ? r.allowed : null;
  for (const key of RELATION_KEYS) {
    const box = $(`feat-relations-allowed-${key}`);
    if (box) box.checked = allowed ? allowed.includes(key) : true;
  }
  el.featRelationsMinWeight.value = String(Number.isFinite(Number(r.minWeight)) ? Number(r.minWeight) : 0.55);

  const t = cfg.triggers || {};
  el.featTriggersEnabled.checked = Boolean(t.enabled);
  el.featTriggersMaxThreads.value = String(Number.isFinite(Number(t.maxThreads)) ? Number(t.maxThreads) : 50);
  el.featTriggersMaxEvents.value = String(Number.isFinite(Number(t.maxEventsPerThread)) ? Number(t.maxEventsPerThread) : 200);
  el.featTriggersAllowSlow.checked = t.allowSlowPath !== false;
}

async function loadFeatureConfig() {
  try {
    const data = await api('/api/features/config');
    fillFeatureConfig(data);
  } catch (err) {
    toast('加载智能功能配置失败：' + err.message, 'error');
  }
}

async function saveDreamingConfig() {
  return withFeatureBusy('save-dreaming', el.btnDreamingSave, async () => {
    try {
      const intervalMinutes = Math.max(1, featureFloat(el.featDreamingInterval, 360, 1, 10080));
      await api('/api/features/config/dreaming', {
        method: 'PUT',
        body: {
          enabled: el.featDreamingEnabled.checked,
          intervalMs: Math.round(intervalMinutes * 60000),
          maxSessions: featureInt(el.featDreamingMaxSessions, 10),
          maxMemories: featureInt(el.featDreamingMaxMemories, 100),
          maxProposals: featureInt(el.featDreamingMaxProposals, 10),
          requireConfirmation: el.featDreamingRequireConfirmation.checked,
        },
      });
      toast('离线整理设置已保存', 'ok');
      await loadFeatureConfig();
    } catch (err) {
      toast('保存离线整理设置失败：' + err.message, 'error');
    }
  });
}

async function saveProactiveConfig() {
  return withFeatureBusy('save-proactive', el.btnProactiveSave, async () => {
    try {
      const intervalMinutes = Math.max(1, featureFloat(el.featProactiveInterval, 5, 1, 1440));
      await api('/api/features/config/proactive', {
        method: 'PUT',
        body: {
          enabled: el.featProactiveEnabled.checked,
          intervalMs: Math.round(intervalMinutes * 60000),
          confidenceThreshold: featureFloat(el.featProactiveConfidence, 0.75, 0, 1),
          maxCandidates: featureInt(el.featProactiveMaxCandidates, 5, 1, 20),
        },
      });
      toast('受控主动设置已保存', 'ok');
      await loadFeatureConfig();
    } catch (err) {
      toast('保存受控主动设置失败：' + err.message, 'error');
    }
  });
}

async function saveRelationsConfig() {
  return withFeatureBusy('save-relations', el.btnRelationsSave, async () => {
    try {
      const allowed = RELATION_KEYS.filter((key) => {
        const box = $(`feat-relations-allowed-${key}`);
        return Boolean(box && box.checked);
      });
      if (!allowed.length) {
        toast('至少需要勾选一种允许的关系类型', 'error');
        return;
      }
      await api('/api/features/config/relations', {
        method: 'PUT',
        body: {
          enabled: el.featRelationsEnabled.checked,
          autoLink: el.featRelationsAutoLink.checked,
          allowed,
          minWeight: featureFloat(el.featRelationsMinWeight, 0.55, 0, 1),
        },
      });
      toast('记忆关系设置已保存', 'ok');
      await loadFeatureConfig();
    } catch (err) {
      toast('保存记忆关系设置失败：' + err.message, 'error');
    }
  });
}

async function saveTriggersConfig() {
  return withFeatureBusy('save-triggers', el.btnTriggersSave, async () => {
    try {
      await api('/api/features/config/triggers', {
        method: 'PUT',
        body: {
          enabled: el.featTriggersEnabled.checked,
          maxThreads: featureInt(el.featTriggersMaxThreads, 50, 1, 10000),
          maxEventsPerThread: featureInt(el.featTriggersMaxEvents, 200, 1, 100000),
          allowSlowPath: el.featTriggersAllowSlow.checked,
        },
      });
      toast('订阅与触发设置已保存', 'ok');
      await loadFeatureConfig();
    } catch (err) {
      toast('保存订阅与触发设置失败：' + err.message, 'error');
    }
  });
}

// --- S10 dreaming ---

async function loadDreamProposals() {
  try {
    const data = await api('/api/dream/proposals?status=all');
    renderDreamProposals(asArray(data, 'proposals'));
  } catch (err) {
    toast('加载整理提案失败：' + err.message, 'error');
  }
}

function renderDreamProposals(proposals) {
  const list = Array.isArray(proposals) ? proposals : [];
  el.dreamProposalsCount.textContent = String(list.length);
  if (!list.length) {
    el.dreamProposalsList.innerHTML = '<div class="empty-box">暂无整理提案，点击“立即整理”生成建议</div>';
    return;
  }
  el.dreamProposalsList.innerHTML = list.map((p) => {
    const id = String(p?.id ?? '');
    const status = String(p?.status ?? 'pending');
    const type = String(p?.type ?? '');
    const parsedIds = parseMaybeJson(p?.memoryIds);
    const memoryIds = Array.isArray(p?.memoryIds) ? p.memoryIds : (Array.isArray(parsedIds) ? parsedIds : []);
    const confidence = Number(p?.confidence);
    const actions = status === 'pending'
      ? `<div class="feature-item-actions">
          <button class="primary-btn" type="button" data-action="apply-proposal" data-id="${esc(id)}">应用</button>
          <button class="mini-danger" type="button" data-action="reject-proposal" data-id="${esc(id)}">拒绝</button>
        </div>`
      : '';
    return `<article class="feature-item${status === 'pending' ? ' feature-item-pending' : ''}" role="listitem" data-id="${esc(id)}">
      <div class="feature-item-top">
        <span class="kind-badge">${esc(DREAM_TYPE_LABELS[type] || type || '提案')}</span>
        <span class="feature-item-title">${esc(p?.title || '未命名提案')}</span>
        <span class="source-badge">${esc(status)}</span>
        ${Number.isFinite(confidence) ? `<span class="source-badge">置信度 ${esc(confidence.toFixed(2))}</span>` : ''}
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(p?.createdAt))}</span>
      </div>
      ${p?.content ? `<div class="feature-item-body">${esc(p.content)}</div>` : ''}
      ${p?.reason ? `<div class="feature-item-meta"><span>理由：${esc(p.reason)}</span></div>` : ''}
      ${memoryIds.length ? `<div class="feature-item-meta"><span>关联记忆：${memoryIds.map((mid) => `<code>${esc(mid)}</code>`).join('、')}</span></div>` : ''}
      ${p?.relation ? `<div class="feature-item-meta"><span>关系：${esc(RELATION_LABELS[p.relation] || p.relation)}</span></div>` : ''}
      ${actions}
    </article>`;
  }).join('');
}

async function runDreamingNow() {
  return withFeatureBusy('run-dreaming', el.btnDreamingRun, async () => {
    setFeatureResult(el.dreamResult, '正在整理最近的会话与记忆，请稍候…', 'pending');
    try {
      const data = await api('/api/dream', { method: 'POST', body: {} });
      const proposals = asArray(data, 'proposals');
      const examined = data?.examined || {};
      const lines = [
        `整理完成：检查了 ${Number(examined.sessions ?? 0)} 个会话、${Number(examined.messages ?? 0)} 条消息、${Number(examined.memories ?? 0)} 条记忆`,
        `生成 ${proposals.length} 条待确认提案（不会自动修改记忆）`,
      ];
      if (data?.parseError) lines.push(`模型输出解析警告：${data.parseError}`);
      setFeatureResult(el.dreamResult, lines.join('\n'), data?.parseError ? 'pending' : '');
      toast(`离线整理完成，生成 ${proposals.length} 条提案`, data?.parseError ? '' : 'ok');
      await loadDreamProposals();
    } catch (err) {
      setFeatureResult(el.dreamResult, `整理失败：${err.message}`, 'error');
      toast('离线整理失败：' + err.message, 'error');
    }
  });
}

async function applyDreamProposal(id, btn) {
  return withFeatureBusy(`dream-${id}`, btn, async () => {
    try {
      const data = await api(`/api/dream/proposals/${encodeURIComponent(id)}/apply`, { method: 'POST', body: {} });
      if (data && data.ok === false) throw new Error(data.error || '应用失败');
      toast('提案已应用', 'ok');
      await loadDreamProposals();
    } catch (err) {
      toast('应用提案失败：' + err.message, 'error');
    }
  });
}

async function rejectDreamProposal(id, btn) {
  return withFeatureBusy(`dream-${id}`, btn, async () => {
    try {
      const data = await api(`/api/dream/proposals/${encodeURIComponent(id)}/reject`, {
        method: 'POST',
        body: { reason: '用户拒绝' },
      });
      if (data && data.ok === false) throw new Error(data.error || '拒绝失败');
      toast('提案已拒绝', 'ok');
      await loadDreamProposals();
    } catch (err) {
      toast('拒绝提案失败：' + err.message, 'error');
    }
  });
}

// --- S4 proactive ---

async function loadProactiveSuggestions() {
  try {
    const data = await api('/api/proactive/suggestions?status=all');
    renderProactiveSuggestions(asArray(data, 'suggestions'));
  } catch (err) {
    toast('加载主动建议失败：' + err.message, 'error');
  }
}

function renderProactiveSuggestions(suggestions) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  el.proactiveSuggestionsCount.textContent = String(list.length);
  if (!list.length) {
    el.proactiveSuggestionsList.innerHTML = '<div class="empty-box">暂无主动建议，点击“立即扫描”生成建议</div>';
    return;
  }
  el.proactiveSuggestionsList.innerHTML = list.map((s) => {
    const id = String(s?.id ?? '');
    const status = String(s?.status ?? 'pending');
    const confidence = Number(s?.confidence);
    const confidenceText = Number.isFinite(confidence)
      ? `${Math.round(Math.max(0, Math.min(1, confidence)) * 100)}%`
      : '';
    const rationale = s?.rationale ?? s?.reason ?? s?.conflictReason ?? '';
    const tags = Array.isArray(s?.tags) ? s.tags : [];
    const actionable = status !== 'active' && status !== 'rejected' && status !== 'closed';
    const actions = actionable
      ? `<div class="feature-item-actions">
          <button class="primary-btn" type="button" data-action="confirm-suggestion" data-id="${esc(id)}">确认写入记忆</button>
          <button class="mini-danger" type="button" data-action="reject-suggestion" data-id="${esc(id)}">拒绝</button>
        </div>`
      : '';
    return `<article class="feature-item${actionable ? ' feature-item-pending' : ''}" role="listitem" data-id="${esc(id)}">
      <div class="feature-item-top">
        <span class="kind-badge">${esc(KIND_LABELS[s?.kind] || s?.kind || '洞察')}</span>
        <span class="source-badge">${esc(status)}</span>
        ${confidenceText ? `<span class="source-badge">置信度 ${esc(confidenceText)}</span>` : ''}
        ${s?.source ? `<span class="source-badge">来源 ${esc(s.source)}</span>` : ''}
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(s?.createdAt || s?.updatedAt))}</span>
      </div>
      <div class="feature-item-body">${esc(s?.content || '')}</div>
      ${rationale ? `<div class="feature-item-meta"><span>理由：${esc(rationale)}</span></div>` : ''}
      ${tags.length ? `<div class="feature-item-meta"><span>标签：${tags.map((t) => `<span class="memory-tag">#${esc(t)}</span>`).join(' ')}</span></div>` : ''}
      ${actions}
    </article>`;
  }).join('');
}

async function runProactiveNow() {
  return withFeatureBusy('run-proactive', el.btnProactiveRun, async () => {
    setFeatureResult(el.proactiveResult, '正在扫描最近的上下文，请稍候…', 'pending');
    try {
      const data = await api('/api/proactive/run', { method: 'POST', body: {} });
      const produced = asArray(data, 'produced');
      const skipped = asArray(data, 'skipped');
      const candidates = asArray(data, 'candidates');
      const examined = data?.examined || {};
      const lines = [
        `扫描完成：检查了 ${Number(examined.sessions ?? 0)} 个会话、${Number(examined.messages ?? 0)} 条消息、${Number(examined.memories ?? 0)} 条记忆`,
        `新增 ${produced.length} 条待确认建议，跳过 ${skipped.length} 条，候选 ${candidates.length} 条`,
      ];
      setFeatureResult(el.proactiveResult, lines.join('\n'), '');
      toast(`主动扫描完成，新增 ${produced.length} 条建议`, 'ok');
      await loadProactiveSuggestions();
    } catch (err) {
      setFeatureResult(el.proactiveResult, `扫描失败：${err.message}`, 'error');
      toast('主动扫描失败：' + err.message, 'error');
    }
  });
}

async function confirmProactiveSuggestion(id, btn) {
  return withFeatureBusy(`proactive-${id}`, btn, async () => {
    try {
      const data = await api(`/api/proactive/suggestions/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: {} });
      if (data && data.ok === false) throw new Error(data.error || '确认失败');
      toast('建议已确认并写入记忆', 'ok');
      await loadProactiveSuggestions();
    } catch (err) {
      toast('确认建议失败：' + err.message, 'error');
    }
  });
}

async function rejectProactiveSuggestion(id, btn) {
  return withFeatureBusy(`proactive-${id}`, btn, async () => {
    try {
      const data = await api(`/api/proactive/suggestions/${encodeURIComponent(id)}/reject`, {
        method: 'POST',
        body: { reason: '用户拒绝' },
      });
      if (data && data.ok === false) throw new Error(data.error || '拒绝失败');
      toast('建议已拒绝', 'ok');
      await loadProactiveSuggestions();
    } catch (err) {
      toast('拒绝建议失败：' + err.message, 'error');
    }
  });
}

// --- S13 memory relations ---

function memoryLabel(m) {
  const raw = String(m?.content ?? '').replace(/\s+/g, ' ').trim();
  const snippet = raw.length > 48 ? raw.slice(0, 48) + '…' : raw;
  return `[${KIND_LABELS[m?.kind] || m?.kind || '记忆'}] ${snippet || m?.id || ''}`;
}

function renderRelationMemoryOptions() {
  const memories = Array.isArray(state.featureMemories) ? state.featureMemories : [];
  const current = el.relationsMemorySelect.value;
  el.relationsMemorySelect.innerHTML = '<option value="">选择记忆…</option>' + memories.map((m) => {
    const id = String(m?.id ?? '');
    return `<option value="${esc(id)}">${esc(memoryLabel(m))} · ${esc(id)}</option>`;
  }).join('');
  if (current && memories.some((m) => String(m?.id ?? '') === current)) el.relationsMemorySelect.value = current;
  if (el.relationsMemoryOptions) {
    el.relationsMemoryOptions.innerHTML = memories.map((m) => {
      const id = String(m?.id ?? '');
      return `<option value="${esc(id)}">${esc(memoryLabel(m))}</option>`;
    }).join('');
  }
}

async function loadRelationMemories() {
  try {
    const data = await api('/api/memories?limit=100');
    state.featureMemories = asArray(data, 'memories');
    renderRelationMemoryOptions();
  } catch (err) {
    toast('加载记忆列表失败：' + err.message, 'error');
  }
}

function renderMemoryLinks(links, id) {
  const list = Array.isArray(links) ? links : [];
  if (!list.length) {
    el.relationsLinksList.innerHTML = `<div class="empty-box">记忆 <code>${esc(id)}</code> 暂无关系连接</div>`;
    return;
  }
  el.relationsLinksList.innerHTML = list.map((l) => {
    const relation = String(l?.relation ?? '');
    const weight = Number(l?.weight);
    const direction = l?.direction === 'in' ? '入向' : '出向';
    const otherId = l?.otherId ?? (l?.direction === 'in' ? l?.fromId : l?.toId) ?? '';
    return `<article class="feature-item" role="listitem">
      <div class="feature-item-top">
        <span class="kind-badge">${esc(RELATION_LABELS[relation] || relation || '关系')}</span>
        <span class="source-badge">${esc(direction)}</span>
        ${Number.isFinite(weight) ? `<span class="source-badge">权重 ${esc(weight.toFixed(2))}</span>` : ''}
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(l?.createdAt))}</span>
      </div>
      <div class="feature-item-meta"><span>对方记忆：<code>${esc(otherId)}</code></span></div>
      ${l?.otherContent ? `<div class="feature-item-body">${esc(l.otherContent)}</div>` : ''}
    </article>`;
  }).join('');
}

async function loadMemoryLinks() {
  const id = el.relationsMemoryId.value.trim() || el.relationsMemorySelect.value;
  if (!id) {
    toast('请先选择或输入记忆 ID', 'error');
    return;
  }
  el.relationsMemoryId.value = id;
  try {
    const data = await api(`/api/memories/${encodeURIComponent(id)}/links`);
    const links = Array.isArray(data?.links) ? data.links : asArray(data, 'links');
    renderMemoryLinks(links, id);
  } catch (err) {
    el.relationsLinksList.innerHTML = `<div class="empty-box">加载关系失败：${esc(err.message)}</div>`;
    toast('加载记忆关系失败：' + err.message, 'error');
  }
}

async function createMemoryLink() {
  return withFeatureBusy('create-link', el.btnRelationsCreateLink, async () => {
    const fromId = el.relationsMemoryId.value.trim() || el.relationsMemorySelect.value;
    const toId = el.relationsLinkTarget.value.trim();
    if (!fromId) { toast('请先选择或输入来源记忆 ID', 'error'); return; }
    if (!toId) { toast('请输入目标记忆 ID', 'error'); return; }
    if (fromId === toId) { toast('不能把记忆链接到自身', 'error'); return; }
    try {
      const data = await api(`/api/memories/${encodeURIComponent(fromId)}/links`, {
        method: 'POST',
        body: {
          toId,
          relation: el.relationsLinkRelation.value,
          weight: featureFloat(el.relationsLinkWeight, 1, 0, 1),
        },
      });
      if (data && data.ok === false) throw new Error(data.error || '创建失败');
      toast('记忆关系已创建', 'ok');
      el.relationsLinkTarget.value = '';
      el.relationsMemoryId.value = fromId;
      await loadMemoryLinks();
    } catch (err) {
      toast('创建记忆关系失败：' + err.message, 'error');
    }
  });
}

async function evolveMemory() {
  return withFeatureBusy('evolve-memory', el.btnRelationsEvolve, async () => {
    const id = el.relationsMemoryId.value.trim() || el.relationsMemorySelect.value;
    if (!id) { toast('请先选择或输入记忆 ID', 'error'); return; }
    el.relationsMemoryId.value = id;
    const content = el.relationsEvolveContent.value.trim();
    try {
      const data = await api(`/api/memories/${encodeURIComponent(id)}/evolve`, {
        method: 'POST',
        body: {
          content: content || undefined,
          kind: el.relationsEvolveKind.value,
          relation: el.relationsEvolveRelation.value,
          reason: el.relationsEvolveReason.value.trim(),
        },
      });
      if (data && data.ok === false) throw new Error(data.error || '演化失败');
      const newId = data?.newMemory?.id ?? data?.newId ?? data?.resultId ?? '';
      toast(newId ? `记忆已演化为 ${newId}` : '记忆已演化', 'ok');
      el.relationsEvolveContent.value = '';
      el.relationsEvolveReason.value = '';
      await loadRelationMemories();
      await loadMemoryLinks();
    } catch (err) {
      toast('演化记忆失败：' + err.message, 'error');
    }
  });
}

// --- S2 threads / subscriptions / triggers ---

function threadName(id) {
  const found = (Array.isArray(state.featureThreads) ? state.featureThreads : [])
    .find((t) => String(t?.id) === String(id));
  return found?.name || String(id ?? '');
}

function renderThreads() {
  const threads = Array.isArray(state.featureThreads) ? state.featureThreads : [];
  el.threadsCount.textContent = String(threads.length);
  if (!threads.length) {
    el.threadsList.innerHTML = '<div class="empty-box">暂无线程，先创建一个线程</div>';
    return;
  }
  el.threadsList.innerHTML = threads.map((t) => {
    const id = String(t?.id ?? '');
    return `<article class="feature-item" role="listitem" data-id="${esc(id)}">
      <div class="feature-item-top">
        <span class="kind-badge">线程</span>
        <span class="feature-item-title">${esc(t?.name || '未命名线程')}</span>
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(t?.createdAt || t?.updatedAt))}</span>
      </div>
      ${t?.description ? `<div class="feature-item-body">${esc(t.description)}</div>` : ''}
      <div class="feature-item-meta"><span>ID：<code>${esc(id)}</code></span></div>
      <div class="feature-item-actions">
        <button class="mini-danger" type="button" data-action="delete-thread" data-id="${esc(id)}">${svgIcon('trash')}删除线程</button>
      </div>
    </article>`;
  }).join('');
}

function fillThreadSelect(select, placeholder) {
  if (!select) return;
  const threads = Array.isArray(state.featureThreads) ? state.featureThreads : [];
  const prev = select.value;
  select.innerHTML = `<option value="">${esc(placeholder)}</option>` + threads.map((t) => {
    const id = String(t?.id ?? '');
    return `<option value="${esc(id)}">${esc(t?.name || id)}</option>`;
  }).join('');
  if (prev && threads.some((t) => String(t?.id) === prev)) select.value = prev;
}

function renderThreadSelects() {
  fillThreadSelect(el.subscriptionThread, '选择线程…');
  fillThreadSelect(el.triggerThread, '选择线程…');
  fillThreadSelect(el.eventThread, '选择线程…');
  if (!el.eventThread.value && Array.isArray(state.featureThreads) && state.featureThreads.length) {
    el.eventThread.value = String(state.featureThreads[0]?.id ?? '');
  }
}

function renderSubscriptions() {
  const subs = Array.isArray(state.featureSubscriptions) ? state.featureSubscriptions : [];
  el.subscriptionsCount.textContent = String(subs.length);
  if (!subs.length) {
    el.subscriptionsList.innerHTML = '<div class="empty-box">暂无订阅</div>';
    return;
  }
  const modeLabels = { fast: 'fast 快路径', slow: 'slow 慢路径', both: 'both 双路径' };
  el.subscriptionsList.innerHTML = subs.map((s) => {
    const id = String(s?.id ?? '');
    const tid = String(s?.threadId ?? '');
    const enabled = s?.enabled === false || s?.enabled === 0 ? '已停用' : '已启用';
    const filter = s?.filter;
    return `<article class="feature-item" role="listitem" data-id="${esc(id)}">
      <div class="feature-item-top">
        <span class="kind-badge">订阅</span>
        <span class="feature-item-title">${esc(threadName(tid))}</span>
        <span class="source-badge">${esc(modeLabels[s?.mode] || s?.mode || 'fast 快路径')}</span>
        <span class="source-badge">${enabled}</span>
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(s?.createdAt))}</span>
      </div>
      <div class="feature-item-meta">
        <span>ID：<code>${esc(id)}</code></span>
        <span>线程：<code>${esc(tid)}</code></span>
        ${s?.sessionId ? `<span>会话：<code>${esc(s.sessionId)}</code></span>` : ''}
      </div>
      ${filter != null ? `<div class="feature-item-body">过滤条件：${esc(prettyJson(filter))}</div>` : ''}
      <div class="feature-item-actions">
        <button class="mini-danger" type="button" data-action="delete-subscription" data-id="${esc(id)}">${svgIcon('trash')}删除订阅</button>
      </div>
    </article>`;
  }).join('');
}

function renderTriggers() {
  const triggers = Array.isArray(state.featureTriggers) ? state.featureTriggers : [];
  el.triggersCount.textContent = String(triggers.length);
  if (!triggers.length) {
    el.triggersList.innerHTML = '<div class="empty-box">暂无触发器</div>';
    return;
  }
  const actionLabels = { notify: 'notify 通知', run_agent: 'run_agent 运行代理' };
  el.triggersList.innerHTML = triggers.map((t) => {
    const id = String(t?.id ?? '');
    const tid = String(t?.threadId ?? '');
    const enabled = t?.enabled === false || t?.enabled === 0 ? '已停用' : '已启用';
    const pattern = t?.pattern;
    return `<article class="feature-item" role="listitem" data-id="${esc(id)}">
      <div class="feature-item-top">
        <span class="kind-badge">触发器</span>
        <span class="feature-item-title">${esc(t?.name || '未命名触发器')}</span>
        <span class="source-badge">${esc(t?.eventType || 'message')}</span>
        <span class="source-badge">${esc(actionLabels[t?.action] || t?.action || 'notify')}</span>
        <span class="source-badge">${enabled}</span>
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(t?.createdAt))}</span>
      </div>
      <div class="feature-item-meta">
        <span>ID：<code>${esc(id)}</code></span>
        <span>线程：${esc(threadName(tid))}</span>
        <span>线程 ID：<code>${esc(tid)}</code></span>
        ${t?.lastFiredAt ? `<span>上次触发：${esc(formatTime(t.lastFiredAt))}</span>` : ''}
      </div>
      ${pattern != null ? `<div class="feature-item-body">匹配模式：${esc(prettyJson(pattern))}</div>` : ''}
      ${t?.prompt ? `<div class="feature-item-body">提示词：${esc(t.prompt)}</div>` : ''}
      <div class="feature-item-actions">
        <button class="mini-danger" type="button" data-action="delete-trigger" data-id="${esc(id)}">${svgIcon('trash')}删除触发器</button>
      </div>
    </article>`;
  }).join('');
}

function renderThreadEvents() {
  const events = Array.isArray(state.featureEvents) ? state.featureEvents : [];
  if (!events.length) {
    el.threadEventsList.innerHTML = '<div class="empty-box">暂无事件</div>';
    return;
  }
  el.threadEventsList.innerHTML = events.map((ev) => {
    const payload = ev?.payload;
    return `<article class="feature-item" role="listitem">
      <div class="feature-item-top">
        <span class="kind-badge">${esc(ev?.type || 'message')}</span>
        ${ev?.source ? `<span class="source-badge">${esc(ev.source)}</span>` : ''}
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(ev?.createdAt))}</span>
      </div>
      ${ev?.id ? `<div class="feature-item-meta"><span>事件 ID：<code>${esc(ev.id)}</code></span></div>` : ''}
      ${payload != null ? `<div class="feature-item-body">${esc(prettyJson(payload))}</div>` : ''}
    </article>`;
  }).join('');
}

function renderDispatches() {
  const list = Array.isArray(state.featureDispatches) ? state.featureDispatches : [];
  if (!list.length) {
    el.triggersDispatchesList.innerHTML = '<div class="empty-box">暂无派发记录</div>';
    return;
  }
  el.triggersDispatchesList.innerHTML = list.map((d) => {
    const detail = typeof d?.detail === 'string' ? d.detail : prettyJson(d?.detail);
    return `<article class="feature-item" role="listitem">
      <div class="feature-item-top">
        <span class="kind-badge">${esc(d?.path || 'dispatch')}</span>
        <span class="source-badge">${esc(d?.status || 'unknown')}</span>
        <span class="memory-time">${svgIcon('clock')}${esc(formatTime(d?.createdAt))}</span>
      </div>
      <div class="feature-item-meta">
        ${d?.id ? `<span>ID：<code>${esc(d.id)}</code></span>` : ''}
        ${d?.threadId ? `<span>线程：${esc(threadName(d.threadId))}</span>` : ''}
        ${d?.triggerId ? `<span>触发器：<code>${esc(d.triggerId)}</code></span>` : ''}
        ${d?.eventId ? `<span>事件：<code>${esc(d.eventId)}</code></span>` : ''}
        ${d?.finishedAt ? `<span>完成：${esc(formatTime(d.finishedAt))}</span>` : ''}
      </div>
      ${detail ? `<div class="feature-item-body">${esc(detail)}</div>` : ''}
    </article>`;
  }).join('');
}

async function loadThreadEvents(threadIdArg) {
  const threads = Array.isArray(state.featureThreads) ? state.featureThreads : [];
  const threadId = threadIdArg || el.eventThread.value || (threads[0] ? String(threads[0].id ?? '') : '');
  if (!threadId) {
    state.featureEvents = [];
    state.featureEventsThreadId = null;
    renderThreadEvents();
    return;
  }
  try {
    const data = await api(`/api/threads/${encodeURIComponent(threadId)}/events?limit=50`);
    state.featureEvents = asArray(data, 'events');
    state.featureEventsThreadId = threadId;
    renderThreadEvents();
  } catch (err) {
    toast('加载线程事件失败：' + err.message, 'error');
  }
}

async function loadDispatches() {
  try {
    const data = await api('/api/triggers/dispatches?limit=50');
    state.featureDispatches = asArray(data, 'dispatches');
    renderDispatches();
  } catch (err) {
    toast('加载派发明细失败：' + err.message, 'error');
  }
}

async function loadTriggersData() {
  try {
    const [threadsRes, subsRes, triggersRes, dispRes] = await Promise.all([
      api('/api/threads'),
      api('/api/subscriptions'),
      api('/api/triggers'),
      api('/api/triggers/dispatches?limit=50'),
    ]);
    state.featureThreads = asArray(threadsRes, 'threads');
    state.featureSubscriptions = asArray(subsRes, 'subscriptions');
    state.featureTriggers = asArray(triggersRes, 'triggers');
    state.featureDispatches = asArray(dispRes, 'dispatches');
    renderThreads();
    renderThreadSelects();
    renderSubscriptions();
    renderTriggers();
    renderDispatches();
    await loadThreadEvents();
  } catch (err) {
    toast('加载订阅与触发失败：' + err.message, 'error');
  }
}

async function createThread() {
  return withFeatureBusy('create-thread', el.btnThreadCreate, async () => {
    const name = el.threadName.value.trim();
    if (!name) { toast('请填写线程名称', 'error'); return; }
    try {
      await api('/api/threads', { method: 'POST', body: { name, description: el.threadDescription.value.trim() } });
      el.threadName.value = '';
      el.threadDescription.value = '';
      toast('线程已创建', 'ok');
      await loadTriggersData();
    } catch (err) {
      toast('创建线程失败：' + err.message, 'error');
    }
  });
}

async function createSubscription() {
  return withFeatureBusy('create-subscription', el.btnSubscriptionCreate, async () => {
    const threadId = el.subscriptionThread.value;
    if (!threadId) { toast('请选择订阅所属线程', 'error'); return; }
    let filter;
    try {
      filter = parseFeatureJson(el.subscriptionFilter.value, '过滤条件');
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
    try {
      await api('/api/subscriptions', {
        method: 'POST',
        body: {
          threadId,
          sessionId: el.subscriptionSession.value.trim() || null,
          mode: el.subscriptionMode.value,
          filter,
          enabled: el.subscriptionEnabled.checked,
        },
      });
      el.subscriptionFilter.value = '';
      el.subscriptionSession.value = '';
      toast('订阅已创建', 'ok');
      await loadTriggersData();
    } catch (err) {
      toast('创建订阅失败：' + err.message, 'error');
    }
  });
}

async function createTrigger() {
  return withFeatureBusy('create-trigger', el.btnTriggerCreate, async () => {
    const threadId = el.triggerThread.value;
    if (!threadId) { toast('请选择触发器所属线程', 'error'); return; }
    const name = el.triggerName.value.trim();
    if (!name) { toast('请填写触发器名称', 'error'); return; }
    let pattern;
    try {
      pattern = parseFeatureJson(el.triggerPattern.value, '匹配模式');
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
    try {
      await api('/api/triggers', {
        method: 'POST',
        body: {
          threadId,
          name,
          eventType: el.triggerEventType.value.trim() || 'message',
          pattern,
          action: el.triggerAction.value,
          prompt: el.triggerPrompt.value.trim(),
          enabled: el.triggerEnabled.checked,
        },
      });
      el.triggerName.value = '';
      el.triggerPattern.value = '';
      el.triggerPrompt.value = '';
      toast('触发器已创建', 'ok');
      await loadTriggersData();
    } catch (err) {
      toast('创建触发器失败：' + err.message, 'error');
    }
  });
}

async function deleteThread(id) {
  const ok = await showDialog({
    title: '删除线程',
    description: '该线程及其订阅、触发器与事件都会一并删除，确认继续？',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/threads/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('线程已删除', 'ok');
    await loadTriggersData();
  } catch (err) {
    toast('删除线程失败：' + err.message, 'error');
  }
}

async function deleteSubscription(id) {
  const ok = await showDialog({ title: '删除订阅', description: '删除后该订阅不再派发事件，确认继续？', confirmText: '删除', danger: true });
  if (!ok) return;
  try {
    await api(`/api/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('订阅已删除', 'ok');
    await loadTriggersData();
  } catch (err) {
    toast('删除订阅失败：' + err.message, 'error');
  }
}

async function deleteTrigger(id) {
  const ok = await showDialog({ title: '删除触发器', description: '删除后该触发器不再匹配事件，确认继续？', confirmText: '删除', danger: true });
  if (!ok) return;
  try {
    await api(`/api/triggers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('触发器已删除', 'ok');
    await loadTriggersData();
  } catch (err) {
    toast('删除触发器失败：' + err.message, 'error');
  }
}

function dispatchSummary(d) {
  if (!d || typeof d !== 'object') return String(d);
  const parts = [];
  if (d.path) parts.push(String(d.path));
  if (d.status) parts.push(String(d.status));
  if (d.triggerId) parts.push(`trigger=${d.triggerId}`);
  else if (d.subscriptionId) parts.push(`subscription=${d.subscriptionId}`);
  if (d.id) parts.push(`dispatch=${d.id}`);
  return parts.join(' ') || 'dispatch';
}

async function sendTestEvent() {
  return withFeatureBusy('send-event', el.btnEventSend, async () => {
    const threadId = el.eventThread.value;
    if (!threadId) {
      setFeatureResult(el.eventResult, '请选择要发送事件的线程', 'error');
      toast('请选择要发送事件的线程', 'error');
      return;
    }
    let payload;
    try {
      payload = parseFeatureJson(el.eventPayload.value, '事件负载');
    } catch (err) {
      setFeatureResult(el.eventResult, err.message, 'error');
      toast(err.message, 'error');
      return;
    }
    if (payload == null) payload = {};
    const type = el.eventType.value.trim() || 'message';
    try {
      const data = await api(`/api/threads/${encodeURIComponent(threadId)}/events`, {
        method: 'POST',
        body: { type, payload, source: 'web' },
      });
      const fast = asArray(data, 'fast');
      const slow = asArray(data, 'slow');
      const event = data?.event || {};
      const lines = [
        `事件已发送：${event.type || type}${event.id ? `（${event.id}）` : ''}`,
        `快路径派发 ${fast.length} 条${fast.length ? '：' + fast.map(dispatchSummary).join('；') : ''}`,
        `慢路径派发 ${slow.length} 条${slow.length ? '：' + slow.map(dispatchSummary).join('；') : ''}`,
      ];
      if (!fast.length && !slow.length) {
        lines.push('未产生派发：请确认“启用订阅与触发”已开启，且该线程存在匹配的触发器或启用订阅。');
      }
      setFeatureResult(el.eventResult, lines.join('\n'), (!fast.length && !slow.length) ? 'pending' : '');
      toast('测试事件已发送', 'ok');
      await loadThreadEvents(threadId);
      await loadDispatches();
    } catch (err) {
      setFeatureResult(el.eventResult, `发送事件失败：${err.message}`, 'error');
      toast('发送事件失败：' + err.message, 'error');
    }
  });
}

async function loadFeaturesPanel() {
  await Promise.all([
    loadFeatureConfig(),
    loadDreamProposals(),
    loadProactiveSuggestions(),
    loadRelationMemories(),
    loadTriggersData(),
  ]);
}

/* ----------------------------------------------------------- panel / UI */

function setPanel(name) {
  state.panel = name;
  el.panelChat.hidden = name !== 'chat';
  el.panelChat.classList.toggle('is-active', name === 'chat');
  el.panelMemory.hidden = name !== 'memory';
  el.panelTools.hidden = name !== 'tools';
  el.panelEmail.hidden = name !== 'email';
  el.panelFeatures.hidden = name !== 'features';
  el.navChat.classList.toggle('is-active', name === 'chat');
  el.navMemory.classList.toggle('is-active', name === 'memory');
  el.navTools.classList.toggle('is-active', name === 'tools');
  el.navEmail.classList.toggle('is-active', name === 'email');
  el.navFeatures.classList.toggle('is-active', name === 'features');
  updateHeader();
  if (name === 'memory') loadMemoryPanel();
  if (name === 'tools') loadToolsPanel();
  if (name === 'email') loadEmailPanel();
  if (name === 'features') loadFeaturesPanel();
  if (name === 'chat') scrollToBottom();
}

function autoSizeInput() {
  el.composerInput.style.height = 'auto';
  el.composerInput.style.height = `${Math.min(el.composerInput.scrollHeight, 170)}px`;
  updateSendButton();
}

/* --------------------------------------------------------- desktop shell */

function updatePinUi(pinned) {
  state.pinned = Boolean(pinned);
  el.btnDesktopPin.setAttribute('aria-pressed', String(state.pinned));
  el.btnDesktopPin.title = state.pinned ? '取消置顶' : '置顶窗口';
  el.btnDesktopPin.setAttribute('aria-label', state.pinned ? '取消置顶' : '置顶窗口');
}

async function setupDesktop() {
  const params = new URLSearchParams(window.location.search);
  const isDesktop = params.get('desktop') === '1' || Boolean(window.spaDesktop?.isDesktop);
  if (!isDesktop) return;
  el.app.classList.add('is-desktop');
  const d = window.spaDesktop;
  if (!d) { el.desktopStatus.textContent = '桌面浮窗'; return; }
  try {
    const info = await d.getInfo?.();
    if (info) {
      if (typeof info.alwaysOnTop === 'boolean') updatePinUi(info.alwaysOnTop);
      if (info.hotkey) el.hotkeyValue.textContent = info.hotkey;
      el.desktopStatus.textContent = info.platform === 'darwin' ? 'macOS · 随时呼出' : '桌面浮窗 · 随时呼出';
    }
  } catch { /* preload info is optional */ }
}

async function onDesktopPin() {
  const d = window.spaDesktop;
  if (!d?.togglePin) { toast('仅在桌面模式下可置顶', 'error'); return; }
  try {
    const result = await d.togglePin();
    if (typeof result === 'boolean') updatePinUi(result);
    else {
      const info = await d.getInfo?.();
      if (info && typeof info.alwaysOnTop === 'boolean') updatePinUi(info.alwaysOnTop);
      else updatePinUi(!state.pinned);
    }
    toast(state.pinned ? '窗口已置顶' : '已取消置顶', 'ok');
  } catch (err) {
    toast('切换置顶失败：' + err.message, 'error');
  }
}

/* ------------------------------------------------------------ event wiring */

function bindEvents() {
  // Desktop bar
  el.btnDesktopHide.addEventListener('click', () => {
    if (window.spaDesktop?.hide) window.spaDesktop.hide();
    else toast('仅在桌面模式下可隐藏窗口', 'error');
  });
  el.btnDesktopPin.addEventListener('click', onDesktopPin);
  el.btnDesktopSessions.addEventListener('click', toggleDrawer);

  // Rail & navigation
  el.btnBrand.addEventListener('click', () => { setPanel('chat'); closeDrawer(); });
  el.btnNewChat.addEventListener('click', createSession);
  el.btnSideNew.addEventListener('click', createSession);
  el.btnCloseDrawer.addEventListener('click', closeDrawer);
  el.sidebarScrim.addEventListener('click', closeDrawer);
  el.btnToggleSidebar.addEventListener('click', toggleDrawer);
  el.btnOpenTools.addEventListener('click', () => setPanel('tools'));
  for (const btn of [el.navChat, el.navMemory, el.navEmail, el.navTools, el.navFeatures]) {
    btn.addEventListener('click', () => setPanel(btn.dataset.panel));
  }

  // Session list
  el.sessionSearch.addEventListener('input', renderSessions);
  el.sessionList.addEventListener('click', (e) => {
    const actionBtn = e.target.closest('[data-action]');
    const item = e.target.closest('.session-item');
    if (!item) return;
    const id = item.dataset.id;
    if (actionBtn) {
      e.stopPropagation();
      if (actionBtn.dataset.action === 'rename') renameSession(id);
      else if (actionBtn.dataset.action === 'delete') deleteSession(id);
      return;
    }
    loadSession(id);
  });
  el.sessionList.addEventListener('dblclick', (e) => {
    const item = e.target.closest('.session-item');
    if (item && !e.target.closest('[data-action]')) renameSession(item.dataset.id);
  });
  el.sessionList.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const item = e.target.closest('.session-item');
    if (item && e.target === item) { e.preventDefault(); loadSession(item.dataset.id); }
  });

  // Composer
  el.composerInput.addEventListener('input', autoSizeInput);
  el.composerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      sendMessage(el.composerInput.value);
    }
  });
  el.btnSend.addEventListener('click', () => sendMessage(el.composerInput.value));
  el.btnStop.addEventListener('click', stopRun);
  if (el.composerQueue) {
    el.composerQueue.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-queue-remove]');
      if (!btn) return;
      messageQueue.take(btn.dataset.queueRemove);
      renderQueue();
      updateComposerHint();
    });
  }
  if (el.accessToggle) {
    el.accessToggle.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-access]');
      if (!btn || btn.disabled) return;
      setAccessMode(btn.dataset.access);
    });
  }
  el.btnScrollBottom.addEventListener('click', () => scrollToBottom(true));
  el.chatScroll.addEventListener('scroll', updateScrollButton, { passive: true });

  // Welcome suggestions
  el.welcome.addEventListener('click', (e) => {
    const btn = e.target.closest('.suggestion');
    if (!btn) return;
    const prompt = btn.dataset.prompt || '';
    if (!prompt) return;
    if (e.target.closest('.suggestion-go')) sendMessage(prompt);
    else {
      el.composerInput.value = prompt;
      autoSizeInput();
      el.composerInput.focus();
      el.composerInput.setSelectionRange(prompt.length, prompt.length);
    }
  });

  // Delegated chat interactions
  el.messages.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.code-copy');
    if (copyBtn) {
      const code = copyBtn.closest('.code-block')?.querySelector('code')?.textContent || '';
      copyText(code).then((ok) => toast(ok ? '代码已复制' : '复制失败', ok ? 'ok' : 'error'));
      return;
    }
    const approvalBtn = e.target.closest('[data-decision]');
    if (approvalBtn) {
      submitApproval(approvalBtn.closest('.approval-card'), approvalBtn.dataset.decision);
      return;
    }
    const retryBtn = e.target.closest('[data-action="retry"]');
    if (retryBtn) sendMessage(state.lastUserMessage, { retry: true });
  });

  // Memory panel
  el.memoryImportance.addEventListener('input', () => {
    el.memoryImportanceValue.textContent = Number(el.memoryImportance.value).toFixed(2);
  });
  el.memoryAddForm.addEventListener('submit', (e) => { e.preventDefault(); addMemory(); });
  el.btnMemoryRefresh.addEventListener('click', loadMemoryPanel);
  let searchTimer = null;
  el.memorySearch.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadMemoryPanel(), 240);
  });
  el.memoryList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="delete-memory"]');
    if (!btn) return;
    const id = btn.closest('.memory-item')?.dataset.id;
    if (id) removeMemory(id);
  });
  el.pendingMemoryList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled) return;
    const card = btn.closest('.pending-memory-item');
    const id = card?.dataset.id;
    if (!id) return;
    if (btn.dataset.action === 'accept-pending') decidePendingMemory(id, 'accept', card);
    else if (btn.dataset.action === 'reject-pending') decidePendingMemory(id, 'reject', card);
  });
  el.profileForm.addEventListener('submit', (e) => { e.preventDefault(); saveProfile(); });
  el.profileList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="delete-profile"]');
    if (!btn) return;
    const key = btn.closest('.profile-item')?.dataset.key;
    if (key) removeProfile(key);
  });

  // Tools panel
  el.btnToolsRefresh.addEventListener('click', loadToolsPanel);
  el.btnSystemPromptSave.addEventListener('click', () => saveSystemPrompt(el.systemPromptInput.value));
  el.btnSystemPromptReset.addEventListener('click', () => saveSystemPrompt(''));
  el.btnSystemPromptPreview.addEventListener('click', toggleSystemPromptPreview);

  // Email panel
  el.btnEmailRefresh.addEventListener('click', loadEmailPanel);
  el.emailAccountForm.addEventListener('submit', (e) => { e.preventDefault(); saveEmailAccount(); });
  el.emailAccountsList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled) return;
    const id = btn.closest('.email-account-item')?.dataset.id;
    if (!id) return;
    if (btn.dataset.action === 'test') testEmailAccount(id);
    else if (btn.dataset.action === 'delete') deleteEmailAccount(id);
  });
  el.emailFilterAccount.addEventListener('change', loadEmailMessages);
  el.emailUnreadOnly.addEventListener('change', loadEmailMessages);
  el.emailLimit.addEventListener('change', loadEmailMessages);
  el.emailLimit.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); loadEmailMessages(); }
  });
  el.btnEmailSearch.addEventListener('click', runEmailSearch);
  el.btnEmailSearchClear.addEventListener('click', clearEmailSearch);
  el.emailSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runEmailSearch(); }
  });
  el.btnEmailReaderClose.addEventListener('click', closeEmailReader);
  el.emailMessageList.addEventListener('click', (e) => {
    const item = e.target.closest('.email-item');
    if (!item) return;
    const index = Number(item.dataset.index);
    if (Number.isInteger(index)) openEmailMessage(index, item);
  });
  el.emailMessageList.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const item = e.target.closest('.email-item');
    if (!item || e.target !== item) return;
    e.preventDefault();
    const index = Number(item.dataset.index);
    if (Number.isInteger(index)) openEmailMessage(index, item);
  });

  // Features panel (S10 dreaming / S4 proactive / S13 relations / S2 threads & triggers)
  el.btnFeaturesRefresh.addEventListener('click', loadFeaturesPanel);
  el.btnDreamingSave.addEventListener('click', saveDreamingConfig);
  el.btnDreamingRun.addEventListener('click', runDreamingNow);
  el.btnDreamProposalsRefresh.addEventListener('click', loadDreamProposals);
  el.dreamProposalsList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled) return;
    const card = btn.closest('.feature-item');
    const id = btn.dataset.id || card?.dataset.id;
    if (!id) return;
    if (btn.dataset.action === 'apply-proposal') applyDreamProposal(id, btn);
    else if (btn.dataset.action === 'reject-proposal') rejectDreamProposal(id, btn);
  });
  el.btnProactiveSave.addEventListener('click', saveProactiveConfig);
  el.btnProactiveRun.addEventListener('click', runProactiveNow);
  el.btnProactiveRefresh.addEventListener('click', loadProactiveSuggestions);
  el.proactiveSuggestionsList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled) return;
    const card = btn.closest('.feature-item');
    const id = btn.dataset.id || card?.dataset.id;
    if (!id) return;
    if (btn.dataset.action === 'confirm-suggestion') confirmProactiveSuggestion(id, btn);
    else if (btn.dataset.action === 'reject-suggestion') rejectProactiveSuggestion(id, btn);
  });
  el.btnRelationsSave.addEventListener('click', saveRelationsConfig);
  el.btnRelationsRefresh.addEventListener('click', async () => {
    await loadRelationMemories();
    if (el.relationsMemoryId.value.trim() || el.relationsMemorySelect.value) await loadMemoryLinks();
  });
  el.relationsMemorySelect.addEventListener('change', () => {
    el.relationsMemoryId.value = el.relationsMemorySelect.value;
  });
  el.btnRelationsLoadLinks.addEventListener('click', loadMemoryLinks);
  el.relationsLinkForm.addEventListener('submit', (e) => { e.preventDefault(); createMemoryLink(); });
  el.relationsEvolveForm.addEventListener('submit', (e) => { e.preventDefault(); evolveMemory(); });
  el.btnTriggersSave.addEventListener('click', saveTriggersConfig);
  el.btnTriggersRefresh.addEventListener('click', loadTriggersData);
  el.threadCreateForm.addEventListener('submit', (e) => { e.preventDefault(); createThread(); });
  el.threadsList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="delete-thread"]');
    if (!btn) return;
    const id = btn.dataset.id || btn.closest('.feature-item')?.dataset.id;
    if (id) deleteThread(id);
  });
  el.subscriptionCreateForm.addEventListener('submit', (e) => { e.preventDefault(); createSubscription(); });
  el.subscriptionsList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="delete-subscription"]');
    if (!btn) return;
    const id = btn.dataset.id || btn.closest('.feature-item')?.dataset.id;
    if (id) deleteSubscription(id);
  });
  el.triggerCreateForm.addEventListener('submit', (e) => { e.preventDefault(); createTrigger(); });
  el.triggersList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="delete-trigger"]');
    if (!btn) return;
    const id = btn.dataset.id || btn.closest('.feature-item')?.dataset.id;
    if (id) deleteTrigger(id);
  });
  el.threadEventForm.addEventListener('submit', (e) => { e.preventDefault(); sendTestEvent(); });
  el.eventThread.addEventListener('change', () => loadThreadEvents(el.eventThread.value));
  el.btnEventsRefresh.addEventListener('click', () => loadThreadEvents());
  el.btnDispatchesRefresh.addEventListener('click', loadDispatches);

  // Guard against unhandled async errors
  window.addEventListener('unhandledrejection', (e) => {
    e.preventDefault();
    toast('发生意外错误：' + (e.reason?.message || String(e.reason || '未知')), 'error');
  });
}

/* --------------------------------------------------------------- init */

async function init() {
  setupDesktop();
  setGreeting();
  bindEvents();
  voiceUi = createVoiceUi({ sendMessage, toast });
  renderAccessToggle();
  updateComposerHint();
  try {
    const [srv, sessionsData] = await Promise.all([api('/api/state'), api('/api/sessions')]);
    state.srv = srv;
    state.sessions = Array.isArray(sessionsData?.sessions) ? sessionsData.sessions : [];
    setOnline(true);
    renderStateInfo();
    renderSessions();
    updateHeader();
    if (state.sessions.length) {
      await loadSession(state.sessions[0].id);
    } else {
      showWelcome();
      el.composerInput.focus();
    }
  } catch (err) {
    setOnline(false);
    showWelcome();
    renderAccessToggle();
    el.sidebarProvider.textContent = '服务未连接';
    toast('初始化失败：' + err.message, 'error');
  }
}

init();
