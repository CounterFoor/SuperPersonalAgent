<template>
  <view class="page chat-page" :class="themeClass">
    <view v-if="!S.pairing" class="card">
      <view class="card-title">尚未配对主机</view>
      <view class="muted small">先配对一台主机，才能开始对话。</view>
      <button class="btn btn-primary btn-block mt-m" @click="goPair">去配对</button>
    </view>

    <template v-else>
      <view v-if="S.status !== 'ready'" class="banner banner-warn">
        {{ S.status === 'reconnecting' ? '连接已断开，正在自动重连；重连后即可继续发送。' : '尚未连接主机，正在尝试连接…' }}
        <text v-if="S.status === 'error'" class="strong"> {{ S.lastError?.message || '' }}</text>
      </view>

      <!-- 会话切换 -->
      <view class="session-bar">
        <scroll-view scroll-x class="grow session-scroll">
          <view class="session-row">
            <view class="chip" :class="{ 'chip-active': !S.currentSessionId }" @click="onNew">＋ 新会话</view>
            <view
              v-for="s in S.sessions"
              :key="s.id"
              class="chip session-chip"
              :class="{ 'chip-active': s.id === S.currentSessionId }"
              @click="onOpen(s.id)"
            >
              <text class="nowrap" style="max-width: 240rpx">{{ sessionTitle(s) }}</text>
            </view>
          </view>
        </scroll-view>
        <button class="btn btn-ghost btn-sm" @click="onRefreshSessions">刷新</button>
        <button v-if="S.currentSessionId" class="btn btn-soft-danger btn-sm" @click="onDeleteSession">删除</button>
      </view>

      <!-- 多并发 run 切换 -->
      <view v-if="visibleRuns.length > 0" class="run-bar">
        <view class="tiny muted mb-s">本次会话的运行（可并发，点击切换查看）</view>
        <scroll-view scroll-x>
          <view class="run-row">
            <view
              v-for="r in visibleRuns"
              :key="r.runId"
              class="run-chip"
              :class="{ 'run-chip-active': S.activeRunId === r.runId }"
              @click="onSelectRun(r)"
            >
              <view class="row">
                <view class="status-dot" :class="runDot(r)"></view>
                <text class="small strong">{{ runStatusLabel(r) }}</text>
              </view>
              <view class="tiny muted nowrap" style="max-width: 220rpx">{{ runChipText(r) }}</view>
            </view>
          </view>
        </scroll-view>
      </view>

      <!-- 消息与实时流 -->
      <scroll-view
        scroll-y
        class="msg-scroll"
        :scroll-into-view="scrollAnchor"
        scroll-with-animation
        @click="onScrollTap"
      >
        <view class="msg-inner">
          <view v-if="S.messagesLoading" class="empty">加载历史消息…</view>
          <view v-else-if="S.messages.length === 0 && !activeRun" class="empty">
            还没有消息。在下方输入指令开始对话{{ S.currentSessionId ? '' : '（将在发送后自动创建新会话）' }}。
          </view>

          <view v-for="(m, i) in S.messages" :key="i" class="msg-row" :class="'msg-' + msgRole(m)">
            <view class="msg-head row">
              <text class="badge" :class="roleBadge(m)">{{ roleLabel(m.role) }}</text>
              <text v-if="m.ts" class="tiny muted" style="margin-left: 10rpx">{{ fmtTime(m.ts) }}</text>
            </view>
            <view class="msg-body pre">{{ m.content }}</view>
          </view>

          <!-- 当前选中 run 的实时面板 -->
          <view v-if="activeRun" class="live-panel">
            <view class="row-between">
              <view class="row">
                <view class="status-dot" :class="runDot(activeRun)"></view>
                <text class="strong small">运行 {{ shortText(activeRun.runId, 18) }}</text>
                <text v-if="activeRun.provider" class="tiny muted" style="margin-left: 8rpx">{{ activeRun.provider }}</text>
              </view>
              <button
                v-if="activeRun.status === 'running'"
                class="btn btn-soft-danger btn-sm"
                @click="onCancel(activeRun)"
              >取消运行</button>
            </view>

            <!-- 用户消息（服务端确认前） -->
            <view v-if="activeRun.userMessage && activeRun.follow" class="tiny muted mt-s">指令：{{ activeRun.userMessage }}</view>

            <!-- 推理流 -->
            <view v-if="activeRun.reasoning" class="mt-s">
              <view class="tiny muted tappable" @click="toggleReasoning">
                思考过程（{{ activeRun.reasoning.length }} 字）{{ reasoningOpen ? '▲ 收起' : '▼ 展开' }}
              </view>
              <view v-if="reasoningOpen" class="code-box mt-s reasoning-box pre">{{ activeRun.reasoning }}</view>
            </view>

            <!-- 回答流 -->
            <view v-if="panelText" class="live-text pre mt-s">{{ panelText }}<text v-if="activeRun.status === 'running'" class="typing-dot"></text></view>
            <view v-else-if="activeRun.status === 'running' && !activeRun.reasoning && activeRun.tools.length === 0" class="muted small mt-s">
              等待主机响应<text class="typing-dot"></text>
            </view>

            <!-- 工具调用 -->
            <view v-if="activeRun.tools.length > 0" class="mt-s">
              <view class="tiny muted mb-s">工具调用（{{ activeRun.tools.length }}）</view>
              <view v-for="t in activeRun.tools" :key="t.id || t.name" class="tool-item">
                <view class="row-between tappable" @click="toggleTool(t.id)">
                  <view class="row grow">
                    <view class="status-dot" :class="toolDot(t)"></view>
                    <text class="strong small">{{ t.name || 'tool' }}</text>
                  </view>
                  <text class="tiny muted">{{ toolTitle(t) }}</text>
                </view>
                <view v-if="toolOpen(t.id)" class="mt-s">
                  <view v-if="t.arguments" class="code-box tiny pre">{{ pretty(t.arguments, 1500) }}</view>
                  <view v-if="t.ok === false && t.error" class="banner banner-danger mt-s">{{ t.error }}</view>
                  <view v-if="t.output" class="code-box tiny pre mt-s">{{ pretty(t.output, 2500) }}</view>
                </view>
              </view>
            </view>

            <!-- 审批请求 -->
            <view v-if="activeRun.approvals.length > 0" class="mt-s">
              <view class="tiny muted mb-s">需要你批准的调用</view>
              <view
                v-for="a in activeRun.approvals"
                :key="a.approvalId"
                class="approval-card"
                :class="'approval-' + a.state"
              >
                <view class="row-between">
                  <view class="row">
                    <text class="strong small">{{ a.tool }}</text>
                    <text class="badge" :class="'badge-' + riskTone(a.risk)" style="margin-left: 10rpx">{{ riskLabel(a.risk) }}</text>
                  </view>
                  <text class="badge" :class="a.state === 'pending' ? 'badge-warn' : (a.state === 'approved' ? 'badge-ok' : 'badge-danger')">
                    {{ a.state === 'pending' ? '待批准' : (a.state === 'approved' ? '已批准' : '已拒绝') }}
                  </text>
                </view>
                <view class="code-box tiny pre mt-s">{{ pretty(a.args, 1500) }}</view>
                <view v-if="a.state === 'pending'" class="btn-row mt-s">
                  <button class="btn btn-ok btn-sm" :disabled="approving === a.approvalId" @click="onApproval(a, 'approve')">批准</button>
                  <button class="btn btn-danger btn-sm" :disabled="approving === a.approvalId" @click="onApproval(a, 'deny')">拒绝</button>
                </view>
              </view>
            </view>

            <!-- 错误 / 用量 -->
            <view v-if="activeRun.error" class="banner banner-danger mt-s">
              {{ activeRun.error.message || '运行出错' }}
              <text v-if="activeRun.error.code" class="tiny">（{{ activeRun.error.code }}）</text>
            </view>
            <view v-if="activeRun.status === 'cancelled'" class="banner banner-warn mt-s">本次运行已取消。</view>
            <view v-if="activeRun.usage" class="tiny muted mt-s break">用量：{{ usageText(activeRun.usage) }}</view>
          </view>

          <view id="chat-bottom" style="height: 16rpx"></view>
        </view>
      </scroll-view>

      <!-- 输入区 -->
      <view class="composer">
        <textarea
          class="input composer-input"
          v-model="draft"
          :maxlength="20000"
          auto-height
          :show-confirm-bar="false"
          placeholder="输入指令，发送给主机 Agent…"
          placeholder-class="input-placeholder"
          @confirm="onSend"
        />
        <view class="row-between mt-s">
          <view class="row gap-s">
            <picker
              v-if="providerNames.length > 0"
              :range="providerNames"
              :value="providerIndex"
              @change="onProviderChange"
            >
              <view class="btn btn-sm">模型：{{ provider || '默认' }}</view>
            </picker>
            <text class="tiny muted">{{ sending ? '发送中…' : 'Enter 换行；点击发送按钮' }}</text>
          </view>
          <button class="btn btn-primary" :disabled="sending || !draft.trim() || S.status !== 'ready'" @click="onSend">发送</button>
        </view>
      </view>
    </template>

    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
/*
 * 对话页订阅的流式事件（由 store.js 归一化、本页渲染）：
 *   run_start / session、reasoning_delta（思考过程）、text_delta（正文增量）、
 *   tool_call（工具调用）、tool_result（工具结果）、approval_request（审批卡片：批准/拒绝）、
 *   usage、done、error / cancelled。
 * 审批卡片按钮：批准 → approvals.respond {decision:'approve'}；拒绝 → {decision:'deny'}；
 * 运行中显示「取消」按钮 → runs.cancel。每个 run 独立累积，可切换多并发 run。
 */
import {
  state as S, applyTheme, openSession, newConversation, refreshSessions, deleteSession,
  sendMessage, cancelRun, respondApproval, selectRun, runsForSession, errorText, toast,
} from '../../src/shared/store.js';
import {
  shortText, fmtTime, prettyJSON, riskTone, riskLabel, RUN_STATUS_LABEL, labelOf,
} from '../../src/shared/ui.js';

const ROLE_LABEL = { user: '我', assistant: '助手', tool: '工具', system: '系统' };

function roleOf(m) {
  const r = m && m.role ? String(m.role) : 'assistant';
  return ROLE_LABEL[r] ? r : 'assistant';
}

export default {
  data() {
    return {
      draft: '',
      sending: false,
      provider: '',
      approving: '',
      scrollAnchor: '',
      reasoningOpen: false,
      openTools: {},
      lastRunId: null,
    };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    visibleRuns() {
      const list = runsForSession(S.currentSessionId);
      // 加上其他会话中仍在运行的 run，方便切换查看
      const others = Object.values(S.runs).filter(
        (r) => r.status === 'running' && r.sessionId && r.sessionId !== S.currentSessionId,
      );
      for (const r of others) if (!list.includes(r)) list.push(r);
      return list.sort((a, b) => a.startedAt - b.startedAt);
    },
    activeRun() {
      if (!S.activeRunId) return null;
      const r = S.runs[S.activeRunId];
      if (!r) return null;
      if (S.currentSessionId && r.sessionId && r.sessionId !== S.currentSessionId) {
        // 选中 run 属于另一会话：仍显示以便切换，但列消息时不混淆
        return r.follow && r.sessionId === S.currentSessionId ? r : r;
      }
      return r;
    },
    panelText() {
      const r = this.activeRun;
      if (!r) return '';
      // 已完成且答案已进入消息列表时不重复展示
      if (r.finalized && r.status === 'done') return '';
      return r.text || '';
    },
    providerNames() {
      const list = S.state?.providers;
      if (!Array.isArray(list)) return [];
      return list.map((p) => (typeof p === 'string' ? p : (p.name || p.id || ''))).filter(Boolean);
    },
    providerIndex() {
      const idx = this.providerNames.indexOf(this.provider);
      return idx >= 0 ? idx : 0;
    },
  },
  watch: {
    'S.activeRunId'() {
      this.reasoningOpen = false;
      this.scrollToBottom();
    },
    'activeRun.text'() { this.scrollToBottom(); },
    'activeRun.reasoning'() { this.scrollToBottom(); },
    'activeRun.tools.length'() { this.scrollToBottom(); },
    'S.messages.length'() { this.scrollToBottom(); },
  },
  onShow() {
    applyTheme(S.theme);
    if (S.status === 'ready') {
      refreshSessions().catch(() => {});
      if (S.currentSessionId && S.messages.length === 0 && !S.messagesLoading) {
        openSession(S.currentSessionId).catch(() => {});
      }
    }
  },
  methods: {
    shortText, fmtTime, riskTone, riskLabel, prettyJSON,
    pretty(v, n) { return prettyJSON(v, n); },
    goPair() { uni.navigateTo({ url: '/pages/pair/pair' }); },
    sessionTitle(s) { return s.title || shortText(s.id, 12); },
    roleLabel(role) { return ROLE_LABEL[role] || role || '消息'; },
    msgRole(m) { return roleOf(m); },
    roleBadge(m) {
      const r = roleOf(m);
      if (r === 'user') return 'badge-accent';
      if (r === 'tool') return 'badge-warn';
      if (r === 'system') return 'badge-muted';
      return 'badge-ok';
    },
    runStatusLabel(r) { return labelOf(RUN_STATUS_LABEL, r.status); },
    runChipText(r) {
      const base = r.userMessage || r.text || r.reasoning || r.runId;
      return shortText(base, 18);
    },
    runDot(r) {
      if (r.status === 'running') return 'dot-accent';
      if (r.status === 'done') return 'dot-ok';
      if (r.status === 'error') return 'dot-danger';
      return '';
    },
    toolDot(t) {
      if (t.status === 'done') return t.ok === false ? 'dot-danger' : 'dot-ok';
      return 'dot-warn';
    },
    toolTitle(t) {
      if (t.status !== 'done') return '运行中…';
      if (t.ok === false) return `失败${t.durationMs || t.durationMs === 0 ? ' ' + t.durationMs + 'ms' : ''}`;
      return `完成${t.durationMs || t.durationMs === 0 ? ' ' + t.durationMs + 'ms' : ''}`;
    },
    toolOpen(id) { return Boolean(this.openTools[id]); },
    toggleTool(id) {
      const next = { ...this.openTools };
      if (next[id]) delete next[id]; else next[id] = true;
      this.openTools = next;
    },
    toggleReasoning() { this.reasoningOpen = !this.reasoningOpen; },
    usageText(usage) {
      if (!usage || typeof usage !== 'object') return String(usage ?? '');
      return Object.entries(usage)
        .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
        .slice(0, 8)
        .map(([k, v]) => `${k} ${v}`)
        .join(' · ');
    },
    onScrollTap() { /* 预留：点击消息区域收起键盘 */ },
    scrollToBottom() {
      this.scrollAnchor = '';
      this.$nextTick(() => {
        this.scrollAnchor = 'chat-bottom';
      });
    },
    scrollTop() {
      this.scrollAnchor = 'chat-bottom';
    },
    async onRefreshSessions() {
      try { await refreshSessions(); } catch (err) { toast(errorText(err)); }
    },
    async onOpen(id) {
      if (!id) return;
      try {
        await openSession(id);
        this.scrollToBottom();
      } catch (err) { toast(errorText(err)); }
    },
    onNew() {
      newConversation();
      this.scrollTop();
    },
    async onSelectRun(r) {
      if (!r) return;
      if (r.sessionId && r.sessionId !== S.currentSessionId) {
        try { await openSession(r.sessionId); } catch (err) { toast(errorText(err)); }
      }
      selectRun(r.runId);
      this.scrollToBottom();
    },
    onDeleteSession() {
      const id = S.currentSessionId;
      if (!id) return;
      uni.showModal({
        title: '删除会话',
        content: '将删除该会话及其消息记录，不可恢复。',
        success: async (res) => {
          if (!res.confirm) return;
          try {
            await deleteSession(id);
            toast('会话已删除');
          } catch (err) { toast(errorText(err)); }
        },
      });
    },
    async onSend() {
      if (this.sending) return;
      const text = this.draft.trim();
      if (!text) return;
      if (S.status !== 'ready') {
        toast('尚未连接主机');
        return;
      }
      this.sending = true;
      try {
        const res = await sendMessage(text, {
          sessionId: S.currentSessionId,
          ...(this.provider ? { provider: this.provider } : {}),
        });
        if (res && res.runId) {
          this.draft = '';
          this.reasoningOpen = true;
          this.scrollToBottom();
        } else {
          toast('主机未返回 runId');
        }
      } catch (err) {
        toast(errorText(err));
      } finally {
        this.sending = false;
      }
    },
    async onCancel(run) {
      if (!run) return;
      try {
        await cancelRun(run.runId);
        toast('已请求取消');
      } catch (err) { toast(errorText(err)); }
    },
    async onApproval(a, decision) {
      if (!a || this.approving) return;
      this.approving = a.approvalId;
      try {
        await respondApproval(a.approvalId, decision, a.runId || (this.activeRun && this.activeRun.runId));
        toast(decision === 'approve' ? '已批准' : '已拒绝');
      } catch (err) {
        toast(errorText(err));
      } finally {
        this.approving = '';
      }
    },
    onProviderChange(e) {
      const idx = Number(e && e.detail ? e.detail.value : 0);
      this.provider = this.providerNames[idx] || '';
    },
  },
};
</script>

<style scoped>
.chat-page { height: 100vh; display: flex; flex-direction: column; overflow: hidden; padding-bottom: 0; }
.session-bar { display: flex; flex-direction: row; align-items: center; gap: 12rpx; margin-bottom: 14rpx; }
.session-scroll { white-space: nowrap; }
.session-row { display: flex; flex-direction: row; align-items: center; gap: 12rpx; }
.session-chip { max-width: 300rpx; display: inline-flex; }
.run-bar {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16rpx;
  padding: 16rpx;
  margin-bottom: 14rpx;
}
.run-row { display: flex; flex-direction: row; gap: 12rpx; }
.run-chip {
  flex-shrink: 0;
  padding: 12rpx 18rpx;
  border-radius: 14rpx;
  background: var(--surface2);
  border: 1px solid var(--border);
  min-width: 160rpx;
}
.run-chip-active { border-color: var(--accent); background: var(--accent-soft); }
.msg-scroll { flex: 1; min-height: 0; }
.msg-inner { padding: 4rpx 0 12rpx; }
.msg-row { margin-bottom: 18rpx; }
.msg-head { margin-bottom: 8rpx; }
.msg-body {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 18rpx;
  padding: 20rpx 22rpx;
  font-size: 28rpx;
  line-height: 1.6;
}
.msg-user .msg-body { background: var(--accent-soft); border-color: transparent; }
.msg-tool .msg-body, .msg-system .msg-body { background: var(--surface2); }
.live-panel {
  background: var(--surface);
  border: 1px solid var(--accent);
  border-radius: 18rpx;
  padding: 20rpx 22rpx;
  margin-bottom: 18rpx;
}
.live-text { font-size: 28rpx; line-height: 1.6; }
.reasoning-box { max-height: 320rpx; overflow-y: auto; color: var(--muted); }
.tool-item {
  background: var(--surface2);
  border-radius: 14rpx;
  padding: 14rpx 18rpx;
  margin-bottom: 10rpx;
}
.approval-card {
  background: var(--surface2);
  border: 1px solid var(--warn);
  border-radius: 14rpx;
  padding: 16rpx 18rpx;
  margin-bottom: 12rpx;
}
.approval-approved { border-color: var(--ok); }
.approval-rejected { border-color: var(--danger); }
.composer {
  border-top: 1px solid var(--border);
  padding: 16rpx 0 calc(16rpx + env(safe-area-inset-bottom, 0px));
  background: var(--bg);
}
.composer-input { min-height: 72rpx; max-height: 260rpx; }
</style>
