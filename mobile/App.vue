<script>
import { initApp, state } from './src/shared/store.js';
import { inviteFromLaunchOptions, inviteFromLocation } from './src/shared/deeplink.js';
import { savePendingInvite, loadPendingInvite, clearPendingInvite } from './src/shared/storage.js';
import { encodeInvite } from './src/shared/protocol.js';
import { syncChrome } from './src/shared/ui.js';

export default {
  data() {
    return { theme: state.theme };
  },
  onLaunch(options) {
    initApp();
    this.theme = state.theme;
    this.handleInvite(options);
  },
  onShow(options) {
    this.theme = state.theme;
    this.handleInvite(options);
    // 页面恢复时同步原生标题栏 / TabBar 颜色与主题
    setTimeout(() => syncChrome(state.theme, false), 0);
  },
  onHide() {
    // 允许再次通过同一个深链热启动时重新进入配对页
    this._handledInviteKey = '';
  },
  methods: {
    handleInvite(options) {
      let invite = inviteFromLaunchOptions(options);
      // #ifdef H5
      if (!invite) invite = inviteFromLocation();
      // #endif
      if (!invite) return;
      const key = `${invite.room}|${invite.hostPub}`;
      if (this._handledInviteKey === key) return;
      this._handledInviteKey = key;
      // 暂存邀请（不含设备私钥），由配对页读取并提示用户确认
      savePendingInvite(encodeInvite(invite));
      setTimeout(() => {
        uni.reLaunch({
          url: '/pages/pair/pair',
          fail: () => {
            // 某些平台 onLaunch 时路由未就绪：交给首页 onShow 兜底跳转
          },
        });
      }, 60);
    },
  },
};
</script>

<style>
/* ============ 主题变量 ============ */
.page {
  min-height: 100vh;
  box-sizing: border-box;
  font-size: 28rpx;
  line-height: 1.5;
  padding: 24rpx 24rpx 48rpx;
}
.theme-dark {
  --bg: #0b1220;
  --surface: #131c2e;
  --surface2: #1b2740;
  --surface3: #24324d;
  --text: #e6edf7;
  --text-strong: #ffffff;
  --muted: #8fa3bf;
  --accent: #4f8cff;
  --accent-soft: rgba(79, 140, 255, 0.16);
  --ok: #3ddc97;
  --ok-soft: rgba(61, 220, 151, 0.14);
  --warn: #ffb84d;
  --warn-soft: rgba(255, 184, 77, 0.16);
  --danger: #ff5c6c;
  --danger-soft: rgba(255, 92, 108, 0.16);
  --border: #24324d;
  --code-bg: #0f1728;
  --shadow: 0 8rpx 24rpx rgba(0, 0, 0, 0.3);
  background: var(--bg);
  color: var(--text);
}
.theme-light {
  --bg: #f4f6fa;
  --surface: #ffffff;
  --surface2: #eef2f8;
  --surface3: #e2e9f4;
  --text: #1c2a3d;
  --text-strong: #0d1624;
  --muted: #5b6b82;
  --accent: #2f6fe4;
  --accent-soft: rgba(47, 111, 228, 0.12);
  --ok: #128a5a;
  --ok-soft: rgba(18, 138, 90, 0.12);
  --warn: #a86400;
  --warn-soft: rgba(168, 100, 0, 0.12);
  --danger: #cf2f42;
  --danger-soft: rgba(207, 47, 66, 0.1);
  --border: #d6dfec;
  --code-bg: #f0f3f9;
  --shadow: 0 8rpx 24rpx rgba(20, 40, 80, 0.08);
  background: var(--bg);
  color: var(--text);
}

/* ============ 基础布局 ============ */
.row { display: flex; flex-direction: row; align-items: center; }
.row-between { display: flex; flex-direction: row; align-items: center; justify-content: space-between; }
.row-wrap { display: flex; flex-direction: row; flex-wrap: wrap; align-items: center; }
.col { display: flex; flex-direction: column; }
.grow { flex: 1; min-width: 0; }
.gap-s { gap: 12rpx; }
.gap-m { gap: 20rpx; }
.mt-s { margin-top: 12rpx; }
.mt-m { margin-top: 24rpx; }
.mt-l { margin-top: 40rpx; }
.mb-s { margin-bottom: 12rpx; }
.mb-m { margin-bottom: 24rpx; }
.center { text-align: center; }
.muted { color: var(--muted); }
.small { font-size: 24rpx; }
.tiny { font-size: 22rpx; }
.strong { font-weight: 600; color: var(--text-strong); }
.break { word-break: break-all; overflow-wrap: anywhere; }
.pre { white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; }
.nowrap { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* ============ 卡片 ============ */
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 20rpx;
  padding: 24rpx;
  margin-bottom: 20rpx;
  box-shadow: var(--shadow);
}
.card-flat {
  background: var(--surface2);
  border-radius: 16rpx;
  padding: 20rpx;
  margin-bottom: 16rpx;
}
.card-title { font-size: 30rpx; font-weight: 600; color: var(--text-strong); margin-bottom: 12rpx; }
.section-title { font-size: 27rpx; font-weight: 600; color: var(--muted); margin: 28rpx 4rpx 14rpx; letter-spacing: 1rpx; }
.divider { height: 1px; background: var(--border); margin: 16rpx 0; }

/* ============ 按钮 ============ */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 72rpx;
  padding: 0 28rpx;
  border-radius: 16rpx;
  font-size: 27rpx;
  font-weight: 500;
  background: var(--surface3);
  color: var(--text);
  border: 1px solid var(--border);
  box-sizing: border-box;
  line-height: 1.2;
  margin: 0;
}
.btn::after { border: none; }
.btn-primary { background: var(--accent); color: #ffffff; border-color: transparent; }
.btn-ok { background: var(--ok); color: #04150d; border-color: transparent; }
.theme-light .btn-ok { color: #ffffff; }
.btn-danger { background: var(--danger); color: #ffffff; border-color: transparent; }
.btn-ghost { background: transparent; color: var(--text); }
.btn-soft-danger { background: var(--danger-soft); color: var(--danger); border-color: transparent; }
.btn-soft-ok { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.btn-soft-accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
.btn-sm { min-height: 56rpx; padding: 0 20rpx; font-size: 24rpx; border-radius: 12rpx; }
.btn-block { display: flex; width: 100%; }
.btn[disabled] { opacity: 0.45; }
.btn-row { display: flex; flex-direction: row; flex-wrap: wrap; gap: 14rpx; }

/* ============ 标签 ============ */
.badge {
  display: inline-flex;
  align-items: center;
  padding: 4rpx 14rpx;
  border-radius: 999rpx;
  font-size: 22rpx;
  line-height: 1.5;
  background: var(--surface3);
  color: var(--text);
  white-space: nowrap;
}
.badge-accent { background: var(--accent-soft); color: var(--accent); }
.badge-ok { background: var(--ok-soft); color: var(--ok); }
.badge-warn { background: var(--warn-soft); color: var(--warn); }
.badge-danger { background: var(--danger-soft); color: var(--danger); }
.badge-muted { background: var(--surface2); color: var(--muted); }

/* ============ 表单 ============ */
.input, .textarea, .picker-box {
  width: 100%;
  box-sizing: border-box;
  background: var(--surface2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 14rpx;
  padding: 18rpx 20rpx;
  font-size: 27rpx;
  min-height: 76rpx;
}
.textarea { min-height: 160rpx; line-height: 1.5; }
.input-placeholder { color: var(--muted); }
.field-label { font-size: 24rpx; color: var(--muted); margin-bottom: 8rpx; }

/* ============ 列表 ============ */
.list-item {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16rpx;
  padding: 20rpx 22rpx;
  margin-bottom: 14rpx;
}
.list-item-active { border-color: var(--accent); }
.tappable:active { opacity: 0.7; }
.mono { font-family: Menlo, Consolas, 'Courier New', monospace; font-size: 23rpx; }

/* ============ 状态条 / 提示 ============ */
.status-dot { width: 14rpx; height: 14rpx; border-radius: 50%; background: var(--muted); margin-right: 10rpx; flex-shrink: 0; }
.dot-ok { background: var(--ok); }
.dot-warn { background: var(--warn); }
.dot-danger { background: var(--danger); }
.dot-accent { background: var(--accent); }
.banner {
  border-radius: 14rpx;
  padding: 18rpx 22rpx;
  margin-bottom: 20rpx;
  font-size: 25rpx;
  line-height: 1.5;
}
.banner-accent { background: var(--accent-soft); color: var(--accent); }
.banner-warn { background: var(--warn-soft); color: var(--warn); }
.banner-danger { background: var(--danger-soft); color: var(--danger); }
.banner-ok { background: var(--ok-soft); color: var(--ok); }
.code-box {
  background: var(--code-bg);
  border-radius: 12rpx;
  padding: 16rpx;
  border: 1px solid var(--border);
}
.empty { text-align: center; color: var(--muted); padding: 60rpx 20rpx; font-size: 26rpx; }
.fab {
  position: fixed;
  right: 32rpx;
  bottom: 140rpx;
  width: 104rpx;
  height: 104rpx;
  border-radius: 50%;
  background: var(--accent);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 52rpx;
  box-shadow: 0 10rpx 28rpx rgba(0, 0, 0, 0.35);
  z-index: 20;
}
.toast {
  position: fixed;
  left: 50%;
  bottom: 180rpx;
  transform: translateX(-50%);
  max-width: 80vw;
  background: rgba(15, 23, 40, 0.94);
  color: #ffffff;
  padding: 18rpx 30rpx;
  border-radius: 16rpx;
  font-size: 26rpx;
  z-index: 99;
  text-align: center;
  box-shadow: 0 10rpx 28rpx rgba(0, 0, 0, 0.35);
}
.safe-bottom { height: env(safe-area-inset-bottom, 0px); }
.chip-row { display: flex; flex-direction: row; flex-wrap: wrap; gap: 12rpx; }
.chip {
  padding: 10rpx 22rpx;
  border-radius: 999rpx;
  font-size: 24rpx;
  background: var(--surface2);
  color: var(--muted);
  border: 1px solid var(--border);
}
.chip-active { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
.progress-line { height: 4rpx; background: var(--surface3); border-radius: 4rpx; overflow: hidden; margin-top: 10rpx; }
.progress-bar { height: 100%; background: var(--accent); }
.typing-dot { display: inline-block; width: 10rpx; height: 10rpx; border-radius: 50%; background: var(--accent); margin-left: 6rpx; opacity: 0.7; }
</style>
