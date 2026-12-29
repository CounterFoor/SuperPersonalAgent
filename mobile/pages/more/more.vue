<template>
  <view class="page" :class="themeClass">
    <!-- 子导航 -->
    <scroll-view scroll-x class="tabs-scroll">
      <view class="chip-row tabs-row">
        <view
          v-for="t in tabs"
          :key="t.key"
          class="chip"
          :class="{ 'chip-active': tab === t.key }"
          @click="switchTab(t.key)"
        >{{ t.label }}</view>
      </view>
    </scroll-view>

    <view v-if="S.status !== 'ready'" class="banner banner-warn">尚未连接主机，当前内容不可用。</view>

    <!-- ============ 审计 ============ -->
    <template v-if="tab === 'audit'">
      <view class="card">
        <view class="row-between">
          <view class="card-title" style="margin-bottom: 0">审计记录 <text class="tiny muted">共 {{ S.auditTotal }} 条</text></view>
          <button class="btn btn-sm" @click="loadAudit(false)">刷新</button>
        </view>
        <view class="chip-row mt-m">
          <view class="chip" :class="{ 'chip-active': !S.auditType }" @click="setAuditType('')">全部</view>
          <view
            v-for="t in auditTypes"
            :key="t"
            class="chip"
            :class="{ 'chip-active': S.auditType === t }"
            @click="setAuditType(t)"
          >{{ t }}</view>
        </view>
      </view>
      <view v-if="S.audit.length === 0" class="card"><view class="empty">暂无审计记录。</view></view>
      <view v-for="(e, i) in S.audit" :key="e.id || i" class="list-item">
        <view class="row-between">
          <text class="badge badge-accent">{{ e.type || 'event' }}</text>
          <text class="tiny muted">{{ fmtTime(e.ts || e.createdAt || e.at) }}</text>
        </view>
        <view v-if="e.sessionId" class="tiny muted mt-s mono">会话 {{ shortText(e.sessionId, 22) }}</view>
        <view v-if="e.data" class="code-box tiny pre mt-s">{{ pretty(e.data, 800) }}</view>
      </view>
      <button v-if="S.audit.length < S.auditTotal" class="btn btn-block mt-s" @click="loadAudit(true)">加载更多</button>
    </template>

    <!-- ============ 统计 ============ -->
    <template v-else-if="tab === 'stats'">
      <view class="row-between mb-m">
        <view class="muted small">主机运行统计{{ S.stats && S.stats.generatedAt ? ' · ' + fmtTime(S.stats.generatedAt) : '' }}</view>
        <button class="btn btn-sm" @click="loadStats">刷新</button>
      </view>
      <view v-if="!S.stats" class="card"><view class="empty">{{ S.status === 'ready' ? '加载中…' : '未连接' }}</view></view>
      <template v-else>
        <view class="stat-grid">
          <view class="stat-card">
            <view class="stat-num">{{ S.stats.runs?.total ?? 0 }}</view>
            <view class="stat-label">运行总数</view>
          </view>
          <view class="stat-card">
            <view class="stat-num">{{ successRateText }}</view>
            <view class="stat-label">成功率</view>
          </view>
          <view class="stat-card">
            <view class="stat-num">{{ S.stats.tokens?.total ?? 0 }}</view>
            <view class="stat-label">Token 总量</view>
          </view>
          <view class="stat-card">
            <view class="stat-num">{{ S.stats.sessions?.total ?? 0 }}</view>
            <view class="stat-label">会话数</view>
          </view>
        </view>
        <view class="card">
          <view class="card-title">运行</view>
          <view class="kv"><view class="kv-k">进行中</view><view class="kv-v">{{ S.stats.runs?.active ?? 0 }}</view></view>
          <view class="kv"><view class="kv-k">完成</view><view class="kv-v">{{ S.stats.runs?.completed ?? 0 }}</view></view>
          <view class="kv"><view class="kv-k">失败</view><view class="kv-v">{{ S.stats.runs?.failed ?? 0 }}</view></view>
          <view class="kv"><view class="kv-k">取消</view><view class="kv-v">{{ S.stats.runs?.cancelled ?? 0 }}</view></view>
        </view>
        <view class="card">
          <view class="card-title">Token</view>
          <view class="kv"><view class="kv-k">输入</view><view class="kv-v">{{ S.stats.tokens?.input ?? S.stats.tokens?.prompt ?? 0 }}</view></view>
          <view class="kv"><view class="kv-k">输出</view><view class="kv-v">{{ S.stats.tokens?.output ?? S.stats.tokens?.completion ?? 0 }}</view></view>
          <view class="kv"><view class="kv-k">合计</view><view class="kv-v">{{ S.stats.tokens?.total ?? 0 }}</view></view>
        </view>
        <view class="card">
          <view class="card-title">任务</view>
          <view class="kv"><view class="kv-k">总数</view><view class="kv-v">{{ S.stats.tasks?.total ?? 0 }}</view></view>
          <view class="kv"><view class="kv-k">已完成</view><view class="kv-v">{{ S.stats.tasks?.completed ?? 0 }}</view></view>
          <view v-if="statsTaskStatusText" class="kv"><view class="kv-k">状态分布</view><view class="kv-v">{{ statsTaskStatusText }}</view></view>
        </view>
        <view class="card">
          <view class="card-title">工具与审批</view>
          <view class="kv"><view class="kv-k">工具调用</view><view class="kv-v">{{ S.stats.tools?.calls ?? 0 }} 次（失败 {{ S.stats.tools?.failures ?? 0 }}）</view></view>
          <view v-if="toolsByNameText" class="kv"><view class="kv-k">按工具</view><view class="kv-v">{{ toolsByNameText }}</view></view>
          <view class="kv"><view class="kv-k">审批</view><view class="kv-v">共 {{ S.stats.approvals?.total ?? 0 }}，放行 {{ S.stats.approvals?.allowed ?? 0 }}，拒绝 {{ S.stats.approvals?.denied ?? 0 }}</view></view>
        </view>
        <view class="card">
          <view class="card-title">记忆与审计</view>
          <view class="kv"><view class="kv-k">记忆总数</view><view class="kv-v">{{ S.stats.memory?.total ?? 0 }}（待确认 {{ S.stats.memory?.pending ?? 0 }}）</view></view>
          <view v-if="memByKindText" class="kv"><view class="kv-k">按类型</view><view class="kv-v">{{ memByKindText }}</view></view>
          <view class="kv"><view class="kv-k">审计</view><view class="kv-v">{{ S.stats.audit?.total ?? 0 }} 条</view></view>
          <view class="kv"><view class="kv-k">运行时长</view><view class="kv-v">{{ uptimeText }}</view></view>
          <view class="kv"><view class="kv-k">版本</view><view class="kv-v">{{ S.stats.version || '—' }}</view></view>
        </view>
      </template>
    </template>

    <!-- ============ 工具 ============ -->
    <template v-else-if="tab === 'tools'">
      <view class="row-between mb-m">
        <view class="muted small">共 {{ S.tools.length }} 个工具</view>
        <button class="btn btn-sm" @click="loadTools">刷新</button>
      </view>
      <view v-if="S.tools.length === 0" class="card"><view class="empty">暂未获取到工具列表。</view></view>
      <view v-for="t in S.tools" :key="t.name" class="list-item">
        <view class="row-between">
          <text class="strong small">{{ t.name }}</text>
          <view class="row-wrap gap-s">
            <text class="badge" :class="'badge-' + riskTone(t.risk)">{{ riskLabel(t.risk) }}</text>
            <text class="badge badge-muted">{{ t.source || 'builtin' }}</text>
          </view>
        </view>
        <view v-if="t.description" class="muted tiny mt-s">{{ t.description }}</view>
      </view>
    </template>

    <!-- ============ 技能 ============ -->
    <template v-else-if="tab === 'skills'">
      <view class="row-between mb-m">
        <view class="muted small">共 {{ S.skills.length }} 个技能</view>
        <button class="btn btn-sm" @click="loadSkills">刷新</button>
      </view>
      <view v-if="S.skills.length === 0" class="card"><view class="empty">暂无技能，或主机版本较旧未提供技能接口。</view></view>
      <view v-for="sk in S.skills" :key="sk.name" class="list-item">
        <view class="row-between">
          <text class="strong small">{{ sk.name }}</text>
          <text v-if="sk.source" class="badge badge-muted">{{ sk.source }}</text>
        </view>
        <view v-if="sk.description" class="muted small mt-s">{{ sk.description }}</view>
      </view>
    </template>

    <!-- ============ 后台任务（jobs） ============ -->
    <template v-else-if="tab === 'jobs'">
      <view class="row-between mb-m">
        <view class="muted small">共 {{ S.jobs.length }} 个后台任务</view>
        <button class="btn btn-sm" :disabled="S.jobsLoading" @click="loadJobs">{{ S.jobsLoading ? '加载中…' : '刷新' }}</button>
      </view>
      <view v-if="S.jobs.length === 0" class="card"><view class="empty">暂无后台任务。</view></view>
      <view v-for="j in S.jobs" :key="j.jobId" class="card">
        <view class="row-between">
          <view class="row grow">
            <view class="status-dot" :class="jobDot(j.status)"></view>
            <text class="mono small nowrap grow">{{ shortText(j.jobId, 26) }}</text>
          </view>
          <text class="badge" :class="'badge-' + jobTone(j.status)">{{ jobStatusLabel(j.status) }}</text>
        </view>
        <view v-if="j.command" class="code-box tiny pre mt-s">{{ j.command }}</view>
        <view class="tiny muted mt-s">
          {{ fmtTime(j.startedAt) }}<text v-if="j.endedAt"> → {{ fmtTime(j.endedAt) }}</text>
          <text v-if="j.pid"> · pid {{ j.pid }}</text>
          <text v-if="j.exitCode !== null && j.exitCode !== undefined"> · 退出码 {{ j.exitCode }}</text>
        </view>
        <view v-if="j.ownerSessionId" class="tiny muted mt-s">会话 {{ shortText(j.ownerSessionId, 22) }}</view>
        <view class="btn-row mt-m">
          <button class="btn btn-soft-accent btn-sm" @click="toggleJobOutput(j)">{{ expandedJobId === j.jobId ? '收起输出' : '查看输出' }}</button>
          <button v-if="isJobRunning(j)" class="btn btn-soft-danger btn-sm" :disabled="killingId === j.jobId" @click="onKillJob(j)">终止</button>
        </view>
        <view v-if="expandedJobId === j.jobId" class="mt-m">
          <template v-if="jobOutputOf(j.jobId)">
            <view class="tiny muted mb-s">stdout</view>
            <view class="code-box tiny pre">{{ (jobOutputOf(j.jobId).stdout || '（无输出）') }}</view>
            <template v-if="jobOutputOf(j.jobId).stderr">
              <view class="tiny muted mt-s mb-s">stderr</view>
              <view class="code-box tiny pre">{{ jobOutputOf(j.jobId).stderr }}</view>
            </template>
            <view v-if="jobOutputOf(j.jobId).truncated" class="banner banner-warn mt-s">输出过长，已截断显示。</view>
          </template>
          <view v-else class="muted small">加载中…</view>
        </view>
      </view>
    </template>

    <!-- ============ 设置 ============ -->
    <template v-else-if="tab === 'settings'">
      <view class="card">
        <view class="card-title">外观</view>
        <view class="btn-row">
          <button class="btn" :class="S.theme === 'dark' ? 'btn-primary' : ''" @click="applyTheme('dark')">深色</button>
          <button class="btn" :class="S.theme === 'light' ? 'btn-primary' : ''" @click="applyTheme('light')">浅色</button>
        </view>
      </view>

      <view v-if="S.pairing" class="card">
        <view class="card-title">已配对主机</view>
        <view class="kv"><view class="kv-k">名称</view><view class="kv-v">{{ S.pairing.label || '未命名' }}</view></view>
        <view class="kv"><view class="kv-k">主机公钥</view><view class="kv-v mono break">{{ S.pairing.invite.hostPub }}</view></view>
        <view class="kv"><view class="kv-k">指纹校验码</view><view class="kv-v mono">{{ fingerprint }}</view></view>
        <view class="kv"><view class="kv-k">设备公钥</view><view class="kv-v mono break">{{ S.pairing.devicePub }}</view></view>
        <view class="kv"><view class="kv-k">直连地址</view><view class="kv-v break">{{ S.pairing.invite.directUrl || '（无）' }}</view></view>
        <view class="kv"><view class="kv-k">中转地址</view><view class="kv-v break">{{ S.pairing.invite.relayUrl || '（无）' }}</view></view>
        <view class="kv"><view class="kv-k">配对时间</view><view class="kv-v">{{ fmtTime(S.pairing.pairedAt) }}</view></view>
        <view class="field-label mt-m">设备名称</view>
        <view class="row gap-s">
          <input class="input grow" v-model="labelDraft" maxlength="40" placeholder="给这台设备起个名字" placeholder-class="input-placeholder" />
          <button class="btn" @click="onSaveLabel">保存</button>
        </view>
        <view class="btn-row mt-m">
          <button class="btn" @click="goPair">重新配对 / 更换主机</button>
          <button class="btn btn-soft-danger" @click="onUnpair">解除配对</button>
        </view>
      </view>
      <view v-else class="card">
        <view class="card-title">未配对主机</view>
        <button class="btn btn-primary btn-block mt-s" @click="goPair">去配对</button>
      </view>

      <view class="card">
        <view class="card-title">关于</view>
        <view class="kv"><view class="kv-k">应用</view><view class="kv-v">SPA 移动端 0.1.0</view></view>
        <view class="kv"><view class="kv-k">协议</view><view class="kv-v">spa-auth-v1 / spa-frame-v1（P-256 ECDH · HKDF-SHA256 · AES-256-GCM）</view></view>
        <view class="kv"><view class="kv-k">加密实现</view><view class="kv-v">纯 JavaScript（@noble/curves · @noble/hashes · @noble/ciphers），不依赖 WebCrypto</view></view>
      </view>
    </template>

    <view class="safe-bottom"></view>
    <view v-if="S.toast" class="toast">{{ S.toast }}</view>
  </view>
</template>

<script>
import {
  state as S, applyTheme, refreshAudit, refreshStats, refreshTools, refreshSkills,
  refreshJobs, loadJobOutput, killJob, setPairingLabel, unpair, errorText, toast,
} from '../../src/shared/store.js';
import {
  shortText, fmtTime, prettyJSON, riskTone, riskLabel,
  JOB_STATUS_LABEL, labelOf,
} from '../../src/shared/ui.js';
import { publicKeyFingerprint } from '../../src/shared/protocol.js';

const AUDIT_TYPES = [
  'run_start', 'run_end', 'tool_call', 'approval_decision', 'task_started', 'task_finished',
  'memory_proposed', 'memory_approved', 'memory_rejected', 'session_created', 'session_deleted',
  'remote_connect', 'remote_auth_failure', 'remote_disconnect',
];

export default {
  data() {
    return {
      tab: 'audit',
      tabs: [
        { key: 'audit', label: '审计' },
        { key: 'stats', label: '统计' },
        { key: 'tools', label: '工具' },
        { key: 'skills', label: '技能' },
        { key: 'jobs', label: '后台任务' },
        { key: 'settings', label: '设置' },
      ],
      auditTypes: AUDIT_TYPES,
      expandedJobId: '',
      killingId: '',
      labelDraft: '',
      pollTimer: null,
    };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    fingerprint() {
      try { return S.pairing ? publicKeyFingerprint(S.pairing.invite.hostPub) : ''; } catch { return ''; }
    },
    successRateText() {
      const r = S.stats?.runs?.successRate;
      if (r === undefined || r === null) return '—';
      const n = Number(r);
      if (!Number.isFinite(n)) return String(r);
      return n <= 1 ? `${Math.round(n * 100)}%` : `${Math.round(n)}%`;
    },
    statsTaskStatusText() {
      const by = S.stats?.tasks?.byStatus;
      if (!by || typeof by !== 'object') return '';
      return Object.entries(by).map(([k, v]) => `${k} ${v}`).join(' · ');
    },
    toolsByNameText() {
      const by = S.stats?.tools?.byName;
      if (!by || typeof by !== 'object') return '';
      return Object.entries(by).slice(0, 8).map(([k, v]) => {
        if (typeof v === 'number') return `${k} ${v}`;
        if (v && typeof v === 'object') return `${k} ${v.calls ?? 0}`;
        return `${k}`;
      }).join(' · ');
    },
    memByKindText() {
      const by = S.stats?.memory?.byKind;
      if (!by || typeof by !== 'object') return '';
      return Object.entries(by).map(([k, v]) => `${k} ${v}`).join(' · ');
    },
    uptimeText() {
      const sec = Number(S.stats?.uptimeSec);
      if (!Number.isFinite(sec)) return '—';
      if (sec < 60) return `${Math.round(sec)} 秒`;
      if (sec < 3600) return `${Math.floor(sec / 60)} 分钟`;
      if (sec < 86400) return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
      return `${Math.floor(sec / 86400)} 天 ${Math.floor((sec % 86400) / 3600)} 小时`;
    },
  },
  watch: {
    'S.status'(val) {
      if (val === 'ready') this.loadCurrent();
    },
  },
  onShow() {
    applyTheme(S.theme);
    this.labelDraft = S.pairing ? (S.pairing.label || '') : '';
    if (S.status === 'ready') this.loadCurrent();
  },
  onHide() { this.stopJobPolling(); },
  onUnload() { this.stopJobPolling(); },
  onPullDownRefresh() {
    this.loadCurrent().finally(() => uni.stopPullDownRefresh && uni.stopPullDownRefresh());
  },
  methods: {
    shortText, fmtTime, riskTone, riskLabel,
    pretty(v, n) { return prettyJSON(v, n); },
    setAuditType(t) {
      S.auditType = t;
      this.loadAudit(false);
    },
    switchTab(key) {
      this.tab = key;
      if (S.status === 'ready') this.loadCurrent();
    },
    loadCurrent() {
      if (S.status !== 'ready') return Promise.resolve();
      if (this.tab === 'audit') return this.loadAudit(false);
      if (this.tab === 'stats') return this.loadStats();
      if (this.tab === 'tools') return this.loadTools();
      if (this.tab === 'skills') return this.loadSkills();
      if (this.tab === 'jobs') return this.loadJobs();
      return Promise.resolve();
    },
    async guard(fn) {
      try { return await fn(); } catch (err) { toast(errorText(err)); return null; }
    },
    loadAudit(append) { return this.guard(() => refreshAudit({ append: Boolean(append) })); },
    loadStats() { return this.guard(() => refreshStats()); },
    loadTools() { return this.guard(() => refreshTools()); },
    loadSkills() { return this.guard(() => refreshSkills()); },
    async loadJobs() {
      await this.guard(() => refreshJobs());
    },
    // ---- 后台任务 ----
    jobStatusLabel(s) { return labelOf(JOB_STATUS_LABEL, s); },
    jobTone(s) {
      if (s === 'running') return 'accent';
      if (s === 'completed' || s === 'done') return 'ok';
      if (s === 'failed' || s === 'timeout') return 'danger';
      return 'muted';
    },
    jobDot(s) {
      if (s === 'running') return 'dot-accent';
      if (s === 'completed' || s === 'done') return 'dot-ok';
      if (s === 'failed' || s === 'timeout') return 'dot-danger';
      return '';
    },
    isJobRunning(j) { return j && (j.status === 'running' || j.status === 'queued' || j.status === 'pending'); },
    jobOutputOf(jobId) { return S.jobOutput[jobId] || null; },
    stopJobPolling() {
      if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    },
    async toggleJobOutput(j) {
      if (!j || !j.jobId) return;
      if (this.expandedJobId === j.jobId) {
        this.expandedJobId = '';
        this.stopJobPolling();
        return;
      }
      this.expandedJobId = j.jobId;
      await this.fetchOutput(j.jobId);
      this.startJobPolling(j);
    },
    async fetchOutput(jobId) {
      try {
        await loadJobOutput(jobId);
      } catch (err) {
        toast(errorText(err));
      }
    },
    startJobPolling(j) {
      this.stopJobPolling();
      if (!this.isJobRunning(j)) return;
      const jobId = j.jobId;
      this.pollTimer = setInterval(async () => {
        if (this.expandedJobId !== jobId || S.status !== 'ready') { this.stopJobPolling(); return; }
        try {
          const snap = await loadJobOutput(jobId);
          if (!snap || !(snap.status === 'running' || snap.status === 'queued' || snap.status === 'pending')) {
            this.stopJobPolling();
            refreshJobs().catch(() => {});
          }
        } catch {
          this.stopJobPolling();
        }
      }, 2000);
    },
    async onKillJob(j) {
      if (!j || !j.jobId || this.killingId) return;
      const ok = await new Promise((resolve) => {
        uni.showModal({
          title: '终止后台任务',
          content: `确定终止 ${shortText(j.jobId, 24)} 吗？`,
          success: (r) => resolve(Boolean(r.confirm)),
          fail: () => resolve(false),
        });
      });
      if (!ok) return;
      this.killingId = j.jobId;
      try {
        await killJob(j.jobId);
        toast('已请求终止');
        setTimeout(() => { refreshJobs().catch(() => {}); }, 800);
      } catch (err) {
        if (err && (err.rpcCode === -32601 || err.code === 'RPC_-32601')) {
          toast('当前主机版本不支持远程终止后台任务，请在主机端操作');
        } else {
          toast(errorText(err));
        }
      } finally {
        this.killingId = '';
      }
    },
    // ---- 设置 ----
    goPair() { uni.navigateTo({ url: '/pages/pair/pair' }); },
    onSaveLabel() {
      setPairingLabel(this.labelDraft.trim());
      toast('已保存设备名称');
    },
    onUnpair() {
      uni.showModal({
        title: '解除配对',
        content: '将删除本机保存的配对信息与设备私钥。确定继续吗？',
        success: (res) => {
          if (res.confirm) {
            unpair();
            toast('已解除配对');
          }
        },
      });
    },
  },
};
</script>

<style scoped>
.tabs-scroll { white-space: nowrap; margin-bottom: 18rpx; }
.tabs-row { display: inline-flex; flex-direction: row; }
.kv { display: flex; flex-direction: row; margin-bottom: 10rpx; }
.kv-k { width: 200rpx; flex-shrink: 0; color: var(--muted); font-size: 25rpx; }
.kv-v { flex: 1; min-width: 0; font-size: 25rpx; word-break: break-all; }
.stat-grid { display: flex; flex-direction: row; flex-wrap: wrap; gap: 16rpx; margin-bottom: 20rpx; }
.stat-card {
  width: calc(50% - 8rpx);
  box-sizing: border-box;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 18rpx;
  padding: 24rpx 22rpx;
}
.stat-num { font-size: 44rpx; font-weight: 700; color: var(--text-strong); line-height: 1.2; }
.stat-label { font-size: 24rpx; color: var(--muted); margin-top: 6rpx; }
</style>
