<template>
  <view class="page" :class="themeClass">
    <!-- 用户档案 -->
    <view class="card">
      <view class="row-between">
        <view class="card-title" style="margin-bottom: 0">我的档案</view>
        <button class="btn btn-sm" @click="onRefresh">刷新</button>
      </view>
      <view class="muted small mt-s">
        档案是主机 Agent 对你的长期认识（偏好、背景、当前任务等）。你可以直接编辑。
      </view>
    </view>

    <!-- 编辑/新增表单 -->
    <view v-if="editing" class="card">
      <view class="card-title">{{ form.isNew ? '新增档案项' : '编辑档案项' }}</view>
      <view class="field-label">键（key）</view>
      <input class="input" v-model="form.key" :disabled="!form.isNew" maxlength="120" placeholder="例如：称呼 / 回答风格" placeholder-class="input-placeholder" />
      <view class="field-label mt-m">值（value）</view>
      <textarea class="textarea" v-model="form.value" :maxlength="8000" placeholder="档案内容" placeholder-class="input-placeholder" />
      <view class="row gap-m mt-m">
        <view class="field-label" style="margin-bottom: 0">分区</view>
        <picker :range="blockLabels" :value="blockIndex" @change="onBlockChange">
          <view class="btn btn-sm">{{ blockLabels[blockIndex] }}</view>
        </picker>
        <view class="field-label" style="margin-bottom: 0">重要度</view>
        <picker :range="importanceLabels" :value="importanceIndex" @change="onImportanceChange">
          <view class="btn btn-sm">{{ importanceLabels[importanceIndex] }}</view>
        </picker>
      </view>
      <view class="btn-row mt-m">
        <button class="btn btn-primary" :disabled="saving || !form.key.trim()" @click="onSave">{{ saving ? '保存中…' : '保存' }}</button>
        <button class="btn" @click="cancelEdit">取消</button>
      </view>
    </view>

    <!-- 列表 -->
    <view v-if="S.status !== 'ready'" class="banner banner-warn">尚未连接主机，无法加载档案。</view>
    <view v-else-if="S.profileLoading && S.profile.length === 0" class="card"><view class="empty">加载中…</view></view>
    <view v-else-if="S.profile.length === 0" class="card"><view class="empty">档案还是空的，点击“新增”写一条吧。</view></view>

    <view v-for="p in S.profile" :key="p.key || p.name" class="list-item">
      <view class="row-between">
        <view class="row grow">
          <text class="strong">{{ p.key || p.name }}</text>
          <text class="badge badge-muted" style="margin-left: 10rpx">{{ blockLabel(p.block) }}</text>
        </view>
        <text v-if="p.importance !== undefined && p.importance !== null" class="badge badge-accent">重要度 {{ p.importance }}</text>
      </view>
      <view class="pre mt-s">{{ p.value }}</view>
      <view class="row-between mt-s">
        <text class="tiny muted">{{ fmtTime(p.updatedAt || p.createdAt) }}</text>
        <view class="btn-row">
          <button class="btn btn-soft-accent btn-sm" @click="startEdit(p)">编辑</button>
          <button class="btn btn-soft-danger btn-sm" @click="onDelete(p)">删除</button>
        </view>
      </view>
    </view>

    <view style="height: 120rpx"></view>
    <view class="fab tappable" @click="startAdd">＋</view>
    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
import {
  state as S, applyTheme, refreshProfile, saveProfile, deleteProfile, errorText, toast,
} from '../../src/shared/store.js';
import { fmtTime } from '../../src/shared/ui.js';

const BLOCKS = ['human', 'persona', 'active_task', 'general'];
const BLOCK_LABEL = { human: '本人', persona: '人设', active_task: '当前任务', general: '通用' };
const IMPORTS = [0.3, 0.5, 0.7, 0.9];

export default {
  data() {
    return {
      editing: false,
      saving: false,
      form: { key: '', value: '', block: 'human', importance: 0.5, isNew: true },
      blockIndex: 0,
      importanceIndex: 1,
      blockLabels: BLOCKS.map((b) => `${BLOCK_LABEL[b]}（${b}）`),
      importanceLabels: IMPORTS.map((v) => `重要度 ${v}`),
    };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
  },
  onShow() {
    applyTheme(S.theme);
    if (S.status === 'ready') refreshProfile().catch(() => {});
  },
  onPullDownRefresh() {
    refreshProfile().catch(() => {}).finally(() => uni.stopPullDownRefresh && uni.stopPullDownRefresh());
  },
  methods: {
    fmtTime,
    blockLabel(b) { return BLOCK_LABEL[b || 'human'] || b || '本人'; },
    onRefresh() { refreshProfile().catch((err) => toast(errorText(err))); },
    startAdd() {
      this.form = { key: '', value: '', block: 'human', importance: IMPORTS[1], isNew: true };
      this.blockIndex = 0;
      this.importanceIndex = 1;
      this.editing = true;
    },
    startEdit(p) {
      const key = p.key || p.name || '';
      const block = BLOCKS.includes(p.block) ? p.block : 'human';
      this.form = { key, value: String(p.value ?? ''), block, importance: p.importance, isNew: false };
      this.blockIndex = BLOCKS.indexOf(block);
      const imp = Number(p.importance);
      const idx = IMPORTS.findIndex((v) => Math.abs(v - imp) < 0.05);
      this.importanceIndex = idx >= 0 ? idx : 1;
      this.editing = true;
    },
    cancelEdit() { this.editing = false; },
    onBlockChange(e) { this.blockIndex = Number(e.detail.value) || 0; },
    onImportanceChange(e) { this.importanceIndex = Number(e.detail.value) || 0; },
    async onSave() {
      if (this.saving) return;
      if (S.status !== 'ready') { toast('尚未连接主机'); return; }
      const key = this.form.key.trim();
      if (!key) return;
      const value = String(this.form.value ?? '');
      if (this.form.isNew && this.S.profile.some((p) => (p.key || p.name) === key)) {
        const ok = await new Promise((resolve) => {
          uni.showModal({
            title: '覆盖已有档案项？',
            content: `键 “${key}” 已存在，保存会覆盖它的值。`,
            success: (r) => resolve(Boolean(r.confirm)),
            fail: () => resolve(false),
          });
        });
        if (!ok) return;
      }
      this.saving = true;
      try {
        const block = BLOCKS[this.blockIndex] || 'human';
        const importance = IMPORTS[this.importanceIndex] ?? 0.5;
        await saveProfile({ key, value, block, importance });
        toast('已保存');
        this.editing = false;
      } catch (err) {
        toast(errorText(err));
      } finally {
        this.saving = false;
      }
    },
    async onDelete(p) {
      const key = p.key || p.name;
      if (!key) return;
      const ok = await new Promise((resolve) => {
        uni.showModal({
          title: '删除档案项',
          content: `确定删除 “${key}” 吗？删除后不可恢复。`,
          success: (r) => resolve(Boolean(r.confirm)),
          fail: () => resolve(false),
        });
      });
      if (!ok) return;
      try {
        await deleteProfile(key);
        toast('已删除');
      } catch (err) {
        toast(errorText(err));
      }
    },
  },
};
</script>
