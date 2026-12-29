<template>
  <view class="page" :class="themeClass">
    <view v-if="S.pairing" class="banner banner-ok">
      当前已配对主机：{{ S.pairing.label || shortText(S.pairing.invite.hostPub, 18) }}
      <view class="tiny mt-s">如需更换主机，请在下方粘贴新的邀请并确认配对。</view>
    </view>

    <view class="card">
      <view class="card-title">配对主机</view>
      <view class="muted small">
        粘贴主机端生成的邀请：spa://pair?d=…、配对链接、#pair=… 片段或纯邀请码均可。
        配对后手机保存设备私钥（仅存本机），主机需在终端确认指纹。
      </view>
      <textarea
        class="textarea mt-m"
        v-model="text"
        maxlength="8192"
        placeholder="粘贴邀请码 / 深链 / 配对链接"
        placeholder-class="input-placeholder"
      />
      <view class="btn-row mt-m">
        <button class="btn btn-primary" @click="onPreview">解析邀请</button>
        <button class="btn" @click="onScan">扫一扫</button>
        <button class="btn btn-ghost" @click="onClear">清空</button>
      </view>
      <view v-if="errorMsg" class="banner banner-danger mt-m">{{ errorMsg }}</view>
    </view>

    <view v-if="preview" class="card">
      <view class="card-title">确认主机身份</view>
      <view class="kv">
        <view class="kv-label">设备名称</view>
        <view class="kv-value">{{ previewLabel || '（未填写，默认使用设备名）' }}</view>
      </view>
      <view class="kv">
        <view class="kv-label">房间号</view>
        <view class="kv-value mono break">{{ preview.room }}</view>
      </view>
      <view class="kv">
        <view class="kv-label">主机公钥指纹</view>
        <view class="kv-value mono break">{{ previewHostPub }}</view>
      </view>
      <view class="kv">
        <view class="kv-label">指纹校验码</view>
        <view class="kv-value mono">{{ fingerprint }}</view>
      </view>
      <view class="kv">
        <view class="kv-label">直连地址</view>
        <view class="kv-value mono break">{{ preview.directUrl || '（无，走中转）' }}</view>
      </view>
      <view class="kv">
        <view class="kv-label">中转地址</view>
        <view class="kv-value mono break">{{ preview.relayUrl || '（无）' }}</view>
      </view>
      <view class="kv">
        <view class="kv-label">配对方式</view>
        <view class="kv-value">{{ preview.psk ? '一次性邀请码（PSK）' : '已授权设备（免 PSK）' }}</view>
      </view>
      <view class="divider"></view>
      <view class="field-label">给这台设备起个名字（可选，例如：我的 iPhone）</view>
      <input class="input" v-model="label" maxlength="40" placeholder="设备名称" placeholder-class="input-placeholder" />
      <view class="banner banner-warn mt-m">
        请与主机端显示的指纹核对一致后再确认配对。指纹不一致说明邀请可能被篡改，请拒绝并重新生成邀请。
      </view>
      <button class="btn btn-ok btn-block mt-m" :disabled="busy" @click="onPair">
        {{ busy ? '配对中…' : '确认配对' }}
      </button>
    </view>

    <view v-if="S.pairing" class="card">
      <view class="card-title">当前配对</view>
      <view class="kv"><view class="kv-label">主机</view><view class="kv-value mono break">{{ S.pairing.invite.hostPub }}</view></view>
      <view class="kv"><view class="kv-label">设备公钥</view><view class="kv-value mono break">{{ S.pairing.devicePub }}</view></view>
      <view class="kv"><view class="kv-label">配对时间</view><view class="kv-value">{{ fmtTime(S.pairing.pairedAt) }}</view></view>
      <view class="btn-row mt-m">
        <button class="btn" @click="goHome">返回首页</button>
        <button class="btn btn-soft-danger" @click="onUnpair">解除配对</button>
      </view>
    </view>
  </view>
</template>

<script>
import { state as S, pairWithText, unpair, setPairingLabel, applyTheme } from '../../src/shared/store.js';
import { parseInviteFromText } from '../../src/shared/deeplink.js';
import { loadPendingInvite, clearPendingInvite } from '../../src/shared/storage.js';
import { shortText, fmtTime } from '../../src/shared/ui.js';
import { publicKeyFingerprint } from '../../src/shared/protocol.js';

export default {
  data() {
    return {
      text: '',
      preview: null,
      previewHostPub: '',
      fingerprint: '',
      label: '',
      errorMsg: '',
      busy: false,
    };
  },
  computed: {
    S() { return S; },
    themeClass() { return S.theme === 'light' ? 'theme-light' : 'theme-dark'; },
    previewLabel() { return this.label.trim(); },
  },
  onShow() {
    applyTheme(S.theme);
    const pending = loadPendingInvite();
    if (pending) {
      this.text = pending;
      this.onPreview();
    }
  },
  onHide() {
    // 离开配对页时清掉深链暂存，避免首页反复跳回
  },
  methods: {
    shortText,
    fmtTime,
    goHome() {
      uni.switchTab({ url: '/pages/index/index', fail: () => uni.reLaunch({ url: '/pages/index/index' }) });
    },
    onClear() {
      this.text = '';
      this.preview = null;
      this.errorMsg = '';
      clearPendingInvite();
    },
    onScan() {
      if (typeof uni.scanCode !== 'function') {
        this.errorMsg = '当前平台不支持扫码，请手动粘贴邀请码。';
        return;
      }
      uni.scanCode({
        onlyFromCamera: false,
        success: (res) => {
          if (res && res.result) {
            this.text = res.result;
            this.onPreview();
          }
        },
        fail: () => {},
      });
    },
    onPreview() {
      this.errorMsg = '';
      this.preview = null;
      const invite = parseInviteFromText(this.text);
      if (!invite) {
        this.errorMsg = '邀请无效：请确认粘贴了完整的 spa://pair?d=… 或配对链接。';
        return;
      }
      this.preview = invite;
      this.previewHostPub = invite.hostPub;
      this.fingerprint = publicKeyFingerprint(invite.hostPub);
    },
    async onPair() {
      if (this.busy) return;
      this.busy = true;
      this.errorMsg = '';
      try {
        const res = await pairWithText(this.text);
        if (!res.ok) {
          this.errorMsg = res.error || '配对失败';
          return;
        }
        if (this.label.trim()) setPairingLabel(this.label.trim());
        clearPendingInvite();
        uni.showToast({ title: '配对成功', icon: 'success' });
        this.preview = null;
        this.text = '';
        setTimeout(() => this.goHome(), 400);
      } finally {
        this.busy = false;
      }
    },
    onUnpair() {
      uni.showModal({
        title: '解除配对',
        content: '将删除本机保存的配对信息与设备私钥。主机上的已授权设备需在主机端另行撤销。',
        success: (res) => {
          if (res.confirm) {
            unpair();
            this.goHome();
          }
        },
      });
    },
  },
};
</script>

<style scoped>
.kv { display: flex; flex-direction: row; margin-bottom: 12rpx; }
.kv-label { width: 190rpx; flex-shrink: 0; color: var(--muted); font-size: 25rpx; }
.kv-value { flex: 1; min-width: 0; font-size: 25rpx; word-break: break-all; }
</style>
