<template>
  <view class="page" :class="themeClass">
    <!-- 未配对 -->
    <view v-if="!S.pairing" class="card">
      <view class="card-title">还没有配对主机</view>
      <view class="muted small">
        在电脑上启动 SPA 远程服务（spa remote start），把生成的邀请码粘贴到本 App，即可随时随地访问你的个人智能体。
      </view>
      <button class="btn btn-primary btn-block mt-m" @click="goPair">去配对</button>
    </view>

    <template v-else>
      <!-- 连接状态 -->
      <view class="card">
        <view class="row-between">
          <view class="row">
            <view class="status-dot" :class="dotClass"></view>
            <view class="card-title" style="margin-bottom: 0">{{ statusLabel }}</view>
          </view>
          <view class="badge" :class="S.status === 'ready' ? 'badge-ok' : 'badge-muted'">{{ S.pairing.label || '我的主机' }}</view>
        </view>
        <view class="muted small mt-s break">主机：{{ S.pairing.invite.hostPub }}</view>
        <view class="muted small break">地址：{{ activeUrl }}</view>
        <view class="row-wrap gap-s mt-s">
          <view v-if="S.sessionId" class="badge badge-muted">会话 {{ shortText(S.sessionId, 14) }}</view>
          <view v-if="S.latencyMs !== null" class="badge badge-accent">延迟 {{ S.latencyMs }}ms</view>
          <view v-if="S.status === 'reconnecting'" class="badge badge-warn">重试 {{ attemptLabel }}</view>
        </view>
        <view v-if="S.lastError" class="banner banner-danger mt-m">
          {{ S.lastError.code ? '[' + S.lastError.code + '] ' : '' }}{{ S.lastError.message }}
        </view>
        <view class="btn-row mt-m">
          <button v-if="S.status !== 'ready'" class="btn btn-primary" @click="onReconnect">重新连接</button>
          <button v-else class="btn" @click="onRefresh">刷新信息</button>
          <button class="btn" :disabled="S.status !== 'ready' || pinging" @click="onPing">{{ pinging ? '测速中…' : '测延迟' }}</button>
          <button v-if="S.status === 'ready'" class="btn btn-ghost" @click="onDisconnect">断开</button>
        </view>
      </view>

      <!-- 主机总览 -->
      <view class="section-title">主机概览</view>
      <view v-if="S.state" class="card">
        <view class="info-row">
          <view class="info-k">应用</view>
          <view class="info-v">{{ S.state.app || 'spa' }} {{ S.state.version || '' }}</view>
        </view>
        <view class="info-row">
          <view class="info-k">工作区</view>
          <view class="info-v mono break">{{ S.state.workspace || '—' }}</view>
        </view>
        <view class="info-row">
          <view class="info-k">当前模型</view>
          <view class="info-v">
            <template v-if="S.state.provider">
              {{ S.state.provider.name || '—' }} / {{ S.state.provider.model || '—' }}
              <text v-if="S.state.provider.error" class="badge badge-danger">配置错误</text>
            </template>
            <template v-else>—</template>
          </view>
        </view>
        <view class="info-row">
          <view class="info-k">可用服务商</view>
          <view class="info-v">{{ providerList }}</view>
        </view>
        <view class="info-row">
          <view class="info-k">记忆总量</view>
          <view class="info-v">{{ S.state.memory?.total ?? 0 }} 条（档案 {{ S.state.memory?.profileEntries ?? 0 }} 项）</view>
        </view>
        <view class="info-row">
          <view class="info-k">工具 / 技能</view>
          <view class="info-v">{{ (S.state.tools || []).length }} 个工具 / {{ (S.state.skills || S.state.skillsList || []).length }} 个技能</view>
        </view>
        <view class="info-row">
          <view class="info-k">后台任务</view>
          <view class="info-v">{{ jobsText }}</view>
        </view>
        <view class="info-row">
          <view class="info-k">进行中的运行</view>
          <view class="info-v">{{ S.state.activeRuns ?? 0 }}</view>
        </view>
        <view class="info-row">
          <view class="info-k">审计记录</view>
          <view class="info-v">{{ S.state.audit?.total ?? 0 }} 条</view>
        </view>
        <view v-if="mcpText" class="info-row">
          <view class="info-k">MCP</view>
          <view class="info-v break">{{ mcpText }}</view>
        </view>
      </view>
      <view v-else class="card">
        <view class="empty">
          {{ S.status === 'ready' ? '加载中…' : '连接成功后显示主机信息' }}
        </view>
      </view>

      <!-- 快捷入口 -->
      <view class="section-title">快捷入口</view>
      <view class="quick-grid">
        <view class="quick-item tappable" @click="goTab('/pages/chat/chat')">
          <view class="quick-title">对话</view>
          <view class="muted tiny">与主机 Agent 聊天、审批工具调用</view>
        </view>
        <view class="quick-item tappable" @click="goTab('/pages/tasks/tasks')">
          <view class="quick-title">任务</view>
          <view class="muted tiny">新建、查看、恢复后台任务</view>
        </view>
        <view class="quick-item tappable" @click="goTab('/pages/memory/memory')">
          <view class="quick-title">记忆</view>
          <view class="muted tiny">搜索、添加、审批与删除记忆</view>
        </view>
        <view class="quick-item tappable" @click="goTab('/pages/more/more')">
          <view class="quick-title">更多</view>
          <view class="muted tiny">审计、统计、工具、技能、后台 jobs</view>
        </view>
      </view>

      <view class="card mt-m">
        <view class="btn-row">
          <button class="btn" @click="onToggleTheme">{{ S.theme === 'dark' ? '切换到浅色' : '切换到深色' }}</button>
          <button class="btn" @click="goPair">配对 / 更换主机</button>
        </view>
      </view>
    </template>

    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
import {
  state as S, refreshState, ping, reconnectNow, getClient,
  applyTheme, toast, errorText, clearToast,
} from '../../src/shared/store.js';
import { shortText } from '../../src/shared/ui.js';

const STATUS_TEXT = {
  idle: '未连接',
  connecting: '正在连接…',
  handshaking: '正在安全握手…',
  ready: '已连接',
  reconnecting: '连接断开，正在重连…',
  error: '连接失败',
  closed: '已断开',
};

export default {
  data() {
    return { pinging: false, timer: null };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    statusLabel() {
      if (S.status === 'reconnecting') return `重连中…（约 ${Math.max(1, Math.ceil((S.retryInMs || 0) / 1000))} 秒后重试）`;
      if (S.status === 'error' && S.lastError) return `连接失败：${S.lastError.message || ''}`;
      return STATUS_TEXT[S.status] || S.status;
    },
    dotClass() {
      if (S.status === 'ready') return 'dot-ok';
      if (S.status === 'connecting' || S.status === 'handshaking' || S.status === 'reconnecting') return 'dot-warn';
      if (S.status === 'error') return 'dot-danger';
      return '';
    },
    attemptLabel() {
      return `第 ${(S.attempt || 0) + 1} 次`;
    },
    activeUrl() {
      if (!S.pairing) return '';
      return S.pairing.invite.directUrl || S.pairing.invite.relayUrl || '';
    },
    providerList() {
      const list = S.state?.providers;
      if (!Array.isArray(list)) return '—';
      return list.map((p) => (typeof p === 'string' ? p : (p.name || p.id || '?'))).join('、') || '—';
    },
    jobsText() {
      const j = S.state?.jobs;
      if (!j) return '—';
      if (typeof j === 'number') return `${j} 个`;
      return `共 ${j.total ?? 0}，运行 ${j.running ?? 0}，完成 ${j.completed ?? 0}，失败 ${j.failed ?? 0}`;
    },
    mcpText() {
      const m = S.state?.mcp;
      if (!m) return '';
      const servers = Array.isArray(m.servers) ? m.servers.length : 0;
      const errors = m.errors && typeof m.errors === 'object' ? Object.keys(m.errors).length : 0;
      if (!servers && !errors) return '';
      return `${servers} 个服务${errors ? `，${errors} 个异常` : ''}`;
    },
  },
  onShow() {
    applyTheme(S.theme);
    if (S.status === 'ready') refreshState().catch(() => {});
    // 连接状态定时刷新重试倒计时
    this.timer = setInterval(() => {
      if (S.status === 'reconnecting') this.$forceUpdate();
      if (S.toast) clearToast();
    }, 1000);
  },
  onHide() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  },
  onPullDownRefresh() {
    refreshState().catch(() => {}).finally(() => uni.stopPullDownRefresh && uni.stopPullDownRefresh());
  },
  methods: {
    shortText,
    goPair() { uni.navigateTo({ url: '/pages/pair/pair' }); },
    goTab(url) { uni.switchTab({ url }); },
    async onRefresh() {
      try { await refreshState(); } catch (err) { toast(errorText(err)); }
    },
    async onPing() {
      if (this.pinging) return;
      this.pinging = true;
      try { await ping(); toast(`延迟 ${S.latencyMs}ms`); } catch (err) { toast(errorText(err)); } finally { this.pinging = false; }
    },
    onReconnect() { reconnectNow(); },
    onDisconnect() {
      try { getClient().disconnect(); } catch { /* ignore */ }
    },
    onToggleTheme() {
      applyTheme(S.theme === 'dark' ? 'light' : 'dark');
    },
  },
};
</script>

<style scoped>
.info-row { display: flex; flex-direction: row; padding: 12rpx 0; border-bottom: 1px solid var(--border); }
.info-row:last-child { border-bottom: none; }
.info-k { width: 200rpx; flex-shrink: 0; color: var(--muted); font-size: 25rpx; }
.info-v { flex: 1; min-width: 0; font-size: 25rpx; word-break: break-all; }
.quick-grid { display: flex; flex-direction: row; flex-wrap: wrap; gap: 16rpx; }
.quick-item {
  width: calc(50% - 8rpx);
  box-sizing: border-box;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 18rpx;
  padding: 24rpx 22rpx;
}
.quick-title { font-size: 30rpx; font-weight: 600; color: var(--text-strong); margin-bottom: 6rpx; }
</style>
