/**
 * WebSocket 传输适配层（跨端）。
 * 统一封装 uni.connectSocket（App / 小程序 / 鸿蒙）与 WebSocket（H5 浏览器），
 * 对上层只暴露：onOpen / onMessage(string) / onClose / onError / send(string) / close()。
 * 连接失败、被拒绝、断线都会走 onClose，保证重连逻辑只有一条路径。
 */
import { utf8Decode } from './protocol.js';

function toText(data) {
  if (typeof data === 'string') return data;
  if (!data) return '';
  if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) {
    return utf8Decode(new Uint8Array(data));
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(data)) {
    return utf8Decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return String(data);
}

function hasUniSocket() {
  return typeof uni !== 'undefined' && uni && typeof uni.connectSocket === 'function';
}

/** 用 uni.connectSocket 建立一条面向原生 App / 鸿蒙的 SocketTask。 */
export function createUniSocket(url) {
  const handlers = { open: [], message: [], close: [], error: [] };
  let closed = false;
  let opened = false;

  const task = uni.connectSocket({
    url,
    // 不传 protocols；uni-app 会自动带上当前平台可用的子协议
    complete: () => {},
  });
  if (!task || typeof task.onOpen !== 'function') {
    // 某些平台 connectSocket 返回 Promise 风格对象，失败时直接报错
    throw new Error('uni.connectSocket did not return a SocketTask');
  }

  const fire = (name, payload) => {
    for (const fn of handlers[name].slice()) {
      try { fn(payload); } catch { /* 单个回调异常不影响其他回调 */ }
    }
  };

  task.onOpen(() => {
    opened = true;
    fire('open');
  });
  task.onMessage((res) => {
    fire('message', toText(res && res.data));
  });
  task.onError((err) => {
    fire('error', err || { errMsg: 'socket error' });
  });
  task.onClose((res) => {
    if (closed) return;
    closed = true;
    fire('close', { code: (res && res.code) || 1006, reason: (res && res.reason) || '' });
  });

  return {
    onOpen: (fn) => handlers.open.push(fn),
    onMessage: (fn) => handlers.message.push(fn),
    onClose: (fn) => handlers.close.push(fn),
    onError: (fn) => handlers.error.push(fn),
    send(text) {
      if (closed) throw new Error('socket closed');
      task.send({
        data: typeof text === 'string' ? text : String(text),
        fail: (err) => fire('error', err || { errMsg: 'send failed' }),
      });
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        task.close({ code: 1000, reason: 'client close', complete: () => {} });
      } catch { /* 已关闭，忽略 */ }
    },
    get readyState() {
      return closed ? 3 : (opened ? 1 : 0);
    },
  };
}

/** 用浏览器原生 WebSocket 建立连接（H5）。 */
export function createWebSocket(url) {
  const handlers = { open: [], message: [], close: [], error: [] };
  let closed = false;
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';

  const fire = (name, payload) => {
    for (const fn of handlers[name].slice()) {
      try { fn(payload); } catch { /* ignore */ }
    }
  };

  ws.onopen = () => fire('open');
  ws.onmessage = (ev) => fire('message', toText(ev && ev.data));
  ws.onerror = () => fire('error', { errMsg: 'websocket error' });
  ws.onclose = (ev) => {
    if (closed) return;
    closed = true;
    fire('close', { code: (ev && ev.code) || 1006, reason: (ev && ev.reason) || '' });
  };

  return {
    onOpen: (fn) => handlers.open.push(fn),
    onMessage: (fn) => handlers.message.push(fn),
    onClose: (fn) => handlers.close.push(fn),
    onError: (fn) => handlers.error.push(fn),
    send(text) {
      if (closed) throw new Error('socket closed');
      ws.send(typeof text === 'string' ? text : String(text));
    },
    close() {
      if (closed) return;
      closed = true;
      try { ws.close(1000, 'client close'); } catch { /* ignore */ }
    },
    get readyState() {
      return ws.readyState;
    },
  };
}

/** 默认 Socket 工厂：App/鸿蒙走 uni.connectSocket，其余走原生 WebSocket。 */
export function defaultSocketFactory(url) {
  // #ifdef H5
  return createWebSocket(url);
  // #endif
  // #ifndef H5
  if (hasUniSocket()) return createUniSocket(url);
  if (typeof WebSocket !== 'undefined') return createWebSocket(url);
  throw new Error('当前环境不支持 WebSocket');
  // #endif
}
