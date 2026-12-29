<template>
  <view class="page" :class="themeClass">
    <!-- 新建任务 -->
    <view class="card">
      <view class="card-title">新建后台任务</view>
      <view class="muted small">任务会在主机上异步执行，可离开本页；完成后回来查看结果。</view>
      <textarea
        class="textarea mt-m"
        v-model="input"
        :maxlength="100000"
        placeholder="描述要 Agent 完成的任务，例如：整理本周下载目录里的发票并生成汇总"
        placeholder-class="input-placeholder"
      />
      <view class="btn-row mt-m">
        <button class="btn btn-primary" :disabled="creating || !input.trim() || S.status !== 'ready'" @click="onCreate">
          {{ creating ? '创建中…' : '创建任务' }}
        </button>
        <button class="btn" @click="input = ''">清空</button>
        <button class="btn" @click="onRefresh">刷新列表</button>
      </view>
    </view>

    <!-- 状态筛选 -->
    <view class="chip-row mt-s mb-m">
      <view
        v-for="f in filters"
        :key="f.value"
        class="chip"
        :class="{ 'chip-active': filter === f.value }"
        @click="setFilter(f.value)"
      >{{ f.label }}</view>
    </view>

    <!-- 列表 -->
    <view v-if="S.status !== 'ready'" class="banner banner-warn">尚未连接主机，无法加载任务。</view>
    <view v-else-if="S.tasks.length === 0" class="card">
      <view class="empty">{{ S.tasksLoading ? '加载中…' : '还没有任务，在上方创建一个吧。' }}</view>
    </view>

    <view v-for="t in filteredTasks" :key="t.id" class="list-item tappable" @click="onOpen(t)">
      <view class="row-between">
        <view class="row grow">
          <view class="status-dot" :class="'dot-' + toneOf(t.status)"></view>
          <text class="strong small nowrap grow">{{ taskTitle(t) }}</text>
        </view>
        <text class="badge" :class="'badge-' + toneOf(t.status)">{{ statusLabel(t.status) }}</text>
      </view>
      <view class="muted tiny mt-s">{{ fmtTime(t.createdAt) }} · {{ shortText(t.goal || t.id, 60) }}</view>
    </view>

    <view v-if="S.tasks.length > 0 && filteredTasks.length === 0" class="empty">该状态下没有任务。</view>

    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
import {
  state as S, applyTheme, refreshTasks, createTask, errorText, toast,
} from '../../src/shared/store.js';
import {
  TASK_STATUS_LABEL, labelOf, statusTone, shortText, fmtTime,
} from '../../src/shared/ui.js';

export default {
  data() {
    return {
      input: '',
      creating: false,
      filter: 'all',
      filters: [
        { value: 'all', label: '全部' },
        { value: 'running', label: '进行中' },
        { value: 'completed', label: '已完成' },
        { value: 'failed', label: '失败' },
        { value: 'cancelled', label: '已取消' },
      ],
    };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    filteredTasks() {
      const list = Array.isArray(S.tasks) ? S.tasks : [];
      if (this.filter === 'all') return list;
      return list.filter((t) => String(t.status || '') === this.filter);
    },
  },
  onShow() {
    applyTheme(S.theme);
    if (S.status === 'ready') refreshTasks().catch(() => {});
  },
  onPullDownRefresh() {
    refreshTasks().catch(() => {}).finally(() => uni.stopPullDownRefresh && uni.stopPullDownRefresh());
  },
  methods: {
    shortText, fmtTime,
    taskTitle(t) { return t.title || shortText(t.goal || t.id, 40); },
    statusLabel(s) { return labelOf(TASK_STATUS_LABEL, s); },
    toneOf(s) { return statusTone(s); },
    setFilter(v) { this.filter = v; },
    async onRefresh() {
      try { await refreshTasks(); } catch (err) { toast(errorText(err)); }
    },
    async onCreate() {
      if (this.creating) return;
      const text = this.input.trim();
      if (!text) return;
      if (S.status !== 'ready') { toast('尚未连接主机'); return; }
      this.creating = true;
      try {
        const res = await createTask(text);
        this.input = '';
        toast('任务已创建');
        if (res && res.taskId) {
          uni.navigateTo({ url: `/pages/tasks/detail?id=${encodeURIComponent(res.taskId)}` });
        } else if (res && res.runId) {
          // taskId 尚未落库：稍后刷新列表
          setTimeout(() => { refreshTasks().catch(() => {}); }, 1500);
        }
      } catch (err) {
        toast(errorText(err));
      } finally {
        this.creating = false;
      }
    },
    onOpen(t) {
      if (!t || !t.id) return;
      uni.navigateTo({ url: `/pages/tasks/detail?id=${encodeURIComponent(t.id)}` });
    },
  },
};
</script>
