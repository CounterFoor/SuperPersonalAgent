<template>
  <view class="page" :class="themeClass">
    <view class="row-between mb-m">
      <view class="card-title" style="margin-bottom: 0">会话历史</view>
      <view class="btn-row">
        <button class="btn btn-sm" @click="load">刷新</button>
        <button class="btn btn-primary btn-sm" :disabled="!id" @click="goChat">进入对话</button>
      </view>
    </view>

    <view v-if="!id" class="card"><view class="empty">缺少会话 id。</view></view>
    <view v-else-if="S.status !== 'ready'" class="banner banner-warn">尚未连接主机，无法加载历史。</view>
    <view v-else-if="S.messagesLoading" class="card"><view class="empty">加载中…</view></view>

    <template v-else>
      <view class="card">
        <view class="small muted">会话 ID：<text class="mono">{{ id }}</text></view>
        <view class="small muted mt-s">共 {{ S.messages.length }} 条消息</view>
        <view v-if="summaryText" class="mt-m">
          <view class="field-label">摘要</view>
          <view class="pre small">{{ summaryText }}</view>
        </view>
      </view>

      <view v-if="S.messages.length === 0" class="card"><view class="empty">这个会话还没有消息。</view></view>

      <view v-for="(m, i) in S.messages" :key="i" class="list-item">
        <view class="row-between mb-s">
          <text class="badge" :class="roleBadge(m.role)">{{ roleLabel(m.role) }}</text>
          <text class="tiny muted">{{ fmtTime(m.ts || m.createdAt) }}</text>
        </view>
        <view class="pre small">{{ m.content }}</view>
      </view>
    </template>

    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
import {
  state as S, applyTheme, openSession, errorText, toast,
} from '../../src/shared/store.js';
import { fmtTime, shortText } from '../../src/shared/ui.js';

const ROLE_LABEL = { user: '我', assistant: '助手', tool: '工具', system: '系统' };

export default {
  data() {
    return { id: '' };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    summaryText() {
      const s = S.summary;
      if (!s) return '';
      if (typeof s === 'string') return s;
      return s.summary || s.text || JSON.stringify(s);
    },
  },
  watch: {
    'S.status'(val) {
      if (val === 'ready' && this.id) this.load();
    },
  },
  onLoad(options) {
    this.id = options && options.id ? decodeURIComponent(options.id) : '';
    if (this.id) S.currentSessionId = this.id;
    if (this.id && S.status === 'ready') this.load();
  },
  onShow() {
    applyTheme(S.theme);
  },
  methods: {
    fmtTime,
    roleLabel(r) { return ROLE_LABEL[r] || r || '消息'; },
    roleBadge(r) {
      if (r === 'user') return 'badge-accent';
      if (r === 'tool') return 'badge-warn';
      if (r === 'system') return 'badge-muted';
      return 'badge-ok';
    },
    async load() {
      if (!this.id || S.status !== 'ready') return;
      try { await openSession(this.id); } catch (err) { toast(errorText(err)); }
    },
    goChat() {
      if (this.id) S.currentSessionId = this.id;
      uni.switchTab({ url: '/pages/chat/chat' });
    },
  },
};
</script>
