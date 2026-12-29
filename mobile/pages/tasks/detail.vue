<template>
  <view class="page" :class="themeClass">
    <view class="row-between mb-m">
      <view class="card-title" style="margin-bottom: 0">任务详情</view>
      <button class="btn btn-sm" @click="onRefresh">刷新</button>
    </view>

    <view v-if="S.taskLoading" class="card"><view class="empty">加载中…</view></view>
    <view v-else-if="!S.currentTask" class="card"><view class="empty">未找到任务，可能已被删除或尚未连接主机。</view></view>

    <template v-else>
      <view class="card">
        <view class="row-between">
          <view class="strong" style="font-size: 30rpx">{{ taskTitle }}</view>
          <text class="badge" :class="'badge-' + toneOf(task.status)">{{ statusLabel(task.status) }}</text>
        </view>
        <view class="divider"></view>
        <view class="kv"><view class="kv-label">目标</view><view class="kv-value pre">{{ task.goal || task.title || '—' }}</view></view>
        <view class="kv"><view class="kv-label">任务 ID</view><view class="kv-value mono break">{{ task.id }}</view></view>
        <view v-if="task.sessionId" class="kv"><view class="kv-label">所属会话</view><view class="kv-value mono break">{{ task.sessionId }}</view></view>
        <view class="kv"><view class="kv-label">创建时间</view><view class="kv-value">{{ fmtTime(task.createdAt) }}</view></view>
        <view v-if="task.updatedAt" class="kv"><view class="kv-label">更新时间</view><view class="kv-value">{{ fmtTime(task.updatedAt) }}</view></view>
        <view v-if="task.steps !== undefined && task.steps !== null" class="kv"><view class="kv-label">步数</view><view class="kv-value">{{ task.steps }}</view></view>
        <view v-if="task.error" class="banner banner-danger mt-m">{{ task.error }}</view>
        <view v-if="task.result || task.answer" class="mt-m">
          <view class="field-label">结果</view>
          <view class="code-box pre">{{ task.result || task.answer }}</view>
        </view>
        <view class="btn-row mt-m">
          <button class="btn btn-primary" :disabled="busy || S.status !== 'ready'" @click="onResume">
            {{ busy ? '提交中…' : '恢复任务（重新运行）' }}
          </button>
          <button v-if="task.sessionId" class="btn" :disabled="S.status !== 'ready'" @click="onOpenSession">查看会话</button>
        </view>
      </view>

      <view v-if="runs.length > 0" class="section-title">运行记录（{{ runs.length }}）</view>
      <view v-for="r in runs" :key="r.runId" class="card">
        <view class="row-between">
          <view class="row">
            <view class="status-dot" :class="runDot(r.status)"></view>
            <text class="mono small">{{ shortText(r.runId, 24) }}</text>
          </view>
          <text class="badge" :class="'badge-' + toneOf(r.status)">{{ r.status || '未知' }}</text>
        </view>
        <view class="tiny muted mt-s">
          {{ r.provider || '默认模型' }} · {{ fmtTime(r.startedAt) }}<text v-if="r.endedAt"> → {{ fmtTime(r.endedAt) }}</text>
          <text v-if="r.status === 'running'"> · 运行中</text>
        </view>
        <view v-if="r.error" class="banner banner-danger mt-s">{{ typeof r.error === 'string' ? r.error : (r.error.message || pretty(r.error, 400)) }}</view>
        <view v-if="r.answer" class="code-box pre mt-s">{{ r.answer }}</view>
        <view v-if="r.usage" class="tiny muted mt-s break">用量：{{ pretty(r.usage, 300) }}</view>
        <view v-if="r.events && r.events.length" class="tiny muted mt-s">已记录事件 {{ r.events.length }} 条</view>
      </view>

      <view v-if="runs.length === 0 && task.result" class="card">
        <view class="card-title">运行结果</view>
        <view class="pre">{{ task.result }}</view>
      </view>
    </template>

    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
import {
  state as S, applyTheme, openTask, resumeTask, openSession, errorText, toast, refreshTasks,
} from '../../src/shared/store.js';
import {
  TASK_STATUS_LABEL, labelOf, statusTone, shortText, fmtTime, prettyJSON,
} from '../../src/shared/ui.js';

export default {
  data() {
    return { id: '', busy: false };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    payload() { return S.currentTask || {}; },
    task() { return this.payload.task || this.payload; },
    runs() {
      if (Array.isArray(this.payload.runs)) return this.payload.runs;
      return this.payload.run ? [this.payload.run] : [];
    },
    taskTitle() { return this.task.title || shortText(this.task.goal || this.task.id || '', 36); },
  },
  watch: {
    'S.status'(val) {
      if (val === 'ready' && this.id) this.load();
    },
  },
  onLoad(options) {
    this.id = options && options.id ? decodeURIComponent(options.id) : '';
    if (this.id && S.status === 'ready') this.load();
  },
  onShow() {
    applyTheme(S.theme);
    if (this.id && S.status === 'ready') this.load();
  },
  onPullDownRefresh() {
    this.load().finally(() => uni.stopPullDownRefresh && uni.stopPullDownRefresh());
  },
  methods: {
    shortText, fmtTime, prettyJSON,
    pretty(v, n) { return prettyJSON(v, n); },
    statusLabel(s) { return labelOf(TASK_STATUS_LABEL, s); },
    toneOf(s) { return statusTone(s); },
    runDot(s) {
      if (s === 'running' || s === 'pending') return 'dot-accent';
      if (s === 'completed' || s === 'done') return 'dot-ok';
      if (s === 'failed' || s === 'error') return 'dot-danger';
      return '';
    },
    async load() {
      if (!this.id || S.status !== 'ready') return;
      try {
        await openTask(this.id);
      } catch (err) {
        S.currentTask = null;
        toast(errorText(err));
      }
    },
    onRefresh() { this.load(); },
    async onResume() {
      if (this.busy || !this.id) return;
      this.busy = true;
      try {
        const res = await resumeTask(this.id);
        toast('已恢复，新任务开始运行');
        refreshTasks().catch(() => {});
        const newId = res && res.taskId && res.taskId !== this.id ? res.taskId : null;
        if (newId) {
          this.id = newId;
          await this.load();
        } else {
          await this.load();
        }
      } catch (err) {
        toast(errorText(err));
      } finally {
        this.busy = false;
      }
    },
    async onOpenSession() {
      const sid = this.task.sessionId;
      if (!sid) return;
      try {
        await openSession(sid);
        uni.switchTab({ url: '/pages/chat/chat' });
      } catch (err) { toast(errorText(err)); }
    },
  },
};
</script>

<style scoped>
.kv { display: flex; flex-direction: row; margin-bottom: 12rpx; }
.kv-label { width: 170rpx; flex-shrink: 0; color: var(--muted); font-size: 25rpx; }
.kv-value { flex: 1; min-width: 0; font-size: 25rpx; word-break: break-all; }
</style>
