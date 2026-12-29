<template>
  <view class="page" :class="themeClass">
    <!-- 搜索 -->
    <view class="card">
      <view class="row gap-s">
        <input
          class="input grow"
          v-model="keyword"
          confirm-type="search"
          placeholder="搜索记忆（支持语义检索）"
          placeholder-class="input-placeholder"
          @confirm="onSearch"
        />
        <button class="btn btn-primary" :disabled="S.status !== 'ready'" @click="onSearch">搜索</button>
      </view>
      <view class="chip-row mt-m">
        <view
          v-for="f in filters"
          :key="f.value"
          class="chip"
          :class="{ 'chip-active': S.memoryStatusFilter === f.value }"
          @click="onFilter(f.value)"
        >{{ f.label }}</view>
      </view>
      <view class="btn-row mt-m">
        <button class="btn btn-sm" :class="showAdd ? 'btn-soft-accent' : ''" @click="showAdd = !showAdd">
          {{ showAdd ? '收起添加表单' : '＋ 添加记忆' }}
        </button>
      </view>
    </view>

    <!-- 添加记忆 -->
    <view v-if="showAdd" class="card">
      <view class="card-title">添加一条记忆</view>
      <textarea
        class="textarea"
        v-model="newContent"
        :maxlength="4000"
        placeholder="要长期记住的内容，例如：用户偏好简洁的中文回答"
        placeholder-class="input-placeholder"
      />
      <view class="row gap-m mt-m">
        <view class="field-label" style="margin-bottom: 0">类型</view>
        <picker :range="kindLabels" :value="kindIndex" @change="onKindChange">
          <view class="btn btn-sm">{{ kindLabels[kindIndex] }}</view>
        </picker>
        <view class="field-label" style="margin-bottom: 0">重要度</view>
        <picker :range="importanceLabels" :value="importanceIndex" @change="onImportanceChange">
          <view class="btn btn-sm">{{ importanceLabels[importanceIndex] }}</view>
        </picker>
      </view>
      <button class="btn btn-primary btn-block mt-m" :disabled="adding || !newContent.trim() || S.status !== 'ready'" @click="onAdd">
        {{ adding ? '添加中…' : '保存记忆' }}
      </button>
    </view>

    <!-- 列表 -->
    <view v-if="S.status !== 'ready'" class="banner banner-warn">尚未连接主机，无法加载记忆。</view>
    <view v-else-if="S.memoryLoading && S.memories.length === 0" class="card"><view class="empty">加载中…</view></view>
    <view v-else-if="S.memories.length === 0" class="card">
      <view class="empty">{{ keyword ? '没有找到匹配的记忆。' : '还没有记忆。' }}</view>
    </view>

    <view v-for="m in S.memories" :key="memoKey(m)" class="list-item">
      <view class="row-between mb-s">
        <view class="row-wrap gap-s">
          <text class="badge badge-accent">{{ kindLabel(m.kind) }}</text>
          <text v-if="m.status" class="badge" :class="statusBadge(m.status)">{{ statusLabel(m.status) }}</text>
          <text v-if="m.importance !== undefined && m.importance !== null" class="badge badge-muted">重要度 {{ m.importance }}</text>
        </view>
        <text class="tiny muted">{{ fmtTime(m.createdAt) }}</text>
      </view>
      <view class="pre">{{ m.content || m.text || '' }}</view>
      <view v-if="m.tags && m.tags.length" class="tiny muted mt-s">标签：{{ tagText(m.tags) }}</view>
      <view class="row-between mt-m">
        <text class="tiny muted mono">{{ shortText(memoId(m), 22) }}</text>
        <view class="btn-row">
          <template v-if="isPending(m)">
            <button class="btn btn-ok btn-sm" :disabled="busyId === memoId(m)" @click="onApprove(m)">批准</button>
            <button class="btn btn-danger btn-sm" :disabled="busyId === memoId(m)" @click="onReject(m)">拒绝</button>
          </template>
          <button class="btn btn-soft-danger btn-sm" :disabled="busyId === memoId(m)" @click="onDelete(m)">删除</button>
        </view>
      </view>
    </view>

    <view v-if="S.memories.length > 0 && S.memoryCursor" class="mt-s">
      <button class="btn btn-block" :disabled="S.memoryLoading" @click="onMore">
        {{ S.memoryLoading ? '加载中…' : '加载更多' }}
      </button>
    </view>
    <view v-if="S.memoryLinkedIds && S.memoryLinkedIds.length" class="tiny muted mt-m">
      关联记忆：{{ S.memoryLinkedIds.join('、') }}
    </view>

    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
import {
  state as S, applyTheme, refreshMemories, addMemory, deleteMemory,
  approveMemory, rejectMemory, errorText, toast,
} from '../../src/shared/store.js';
import {
  MEMORY_KIND_LABEL, labelOf, shortText, fmtTime,
} from '../../src/shared/ui.js';

const KINDS = ['fact', 'preference', 'insight', 'episode', 'skill', 'decision'];
const IMPORTS = [0.3, 0.5, 0.7, 0.9];
const STATUS_LABEL = { active: '生效中', pending: '待确认', rejected: '已拒绝', superseded: '已被取代', archived: '已归档' };

export default {
  data() {
    return {
      keyword: '',
      showAdd: false,
      newContent: '',
      kindIndex: 0,
      importanceIndex: 1,
      importanceLabels: IMPORTS.map((v) => `重要度 ${v}`),
      adding: false,
      busyId: '',
      filters: [
        { value: '', label: '全部状态' },
        { value: 'active', label: '生效中' },
        { value: 'pending', label: '待确认' },
      ],
    };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    kindLabels() { return KINDS.map((k) => `${MEMORY_KIND_LABEL[k] || k}（${k}）`); },
  },
  onShow() {
    applyTheme(S.theme);
    if (S.status === 'ready' && S.memories.length === 0) refreshMemories().catch(() => {});
  },
  onPullDownRefresh() {
    this.onSearch().finally(() => uni.stopPullDownRefresh && uni.stopPullDownRefresh());
  },
  methods: {
    shortText, fmtTime,
    memoId(m) { return m.id ?? m.memoryId ?? ''; },
    memoKey(m) { return this.memoId(m) || JSON.stringify(m); },
    kindLabel(k) { return labelOf(MEMORY_KIND_LABEL, k); },
    statusLabel(s) { return labelOf(STATUS_LABEL, s); },
    statusBadge(s) {
      if (s === 'active') return 'badge-ok';
      if (s === 'pending') return 'badge-warn';
      return 'badge-muted';
    },
    isPending(m) { return m.status === 'pending' || m.status === 'proposed' || m.proposal === true; },
    tagText(tags) {
      if (Array.isArray(tags)) return tags.join('、');
      return String(tags);
    },
    onKindChange(e) { this.kindIndex = Number(e.detail.value) || 0; },
    onImportanceChange(e) { this.importanceIndex = Number(e.detail.value) || 0; },
    async onSearch() {
      S.memoryQuery = this.keyword.trim();
      try {
        await refreshMemories({ reset: true });
      } catch (err) { toast(errorText(err)); }
    },
    async onFilter(value) {
      S.memoryStatusFilter = value;
      try { await refreshMemories({ reset: true }); } catch (err) { toast(errorText(err)); }
    },
    async onMore() {
      try { await refreshMemories({ append: true }); } catch (err) { toast(errorText(err)); }
    },
    async onAdd() {
      if (this.adding) return;
      if (!this.newContent.trim()) return;
      if (S.status !== 'ready') { toast('尚未连接主机'); return; }
      this.adding = true;
      try {
        await addMemory({
          content: this.newContent.trim(),
          kind: KINDS[this.kindIndex] || 'fact',
          importance: IMPORTS[this.importanceIndex],
        });
        this.newContent = '';
        this.showAdd = false;
        toast('已添加');
      } catch (err) {
        toast(errorText(err));
      } finally {
        this.adding = false;
      }
    },
    confirm(title, content) {
      return new Promise((resolve) => {
        uni.showModal({ title, content, success: (r) => resolve(Boolean(r.confirm)), fail: () => resolve(false) });
      });
    },
    async onApprove(m) {
      const id = this.memoId(m);
      if (!id) return;
      this.busyId = id;
      try { await approveMemory(id); toast('已批准'); } catch (err) { toast(errorText(err)); } finally { this.busyId = ''; }
    },
    async onReject(m) {
      const id = this.memoId(m);
      if (!id) return;
      this.busyId = id;
      try { await rejectMemory(id, '在移动端拒绝'); toast('已拒绝'); } catch (err) { toast(errorText(err)); } finally { this.busyId = ''; }
    },
    async onDelete(m) {
      const id = this.memoId(m);
      if (!id) return;
      const ok = await this.confirm('删除记忆', '删除后不可恢复，确定要删除这条记忆吗？');
      if (!ok) return;
      this.busyId = id;
      try { await deleteMemory(id); toast('已删除'); } catch (err) { toast(errorText(err)); } finally { this.busyId = ''; }
    },
  },
};
</script>
