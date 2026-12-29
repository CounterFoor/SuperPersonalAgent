import { defineConfig } from 'vite';
import uniModule from '@dcloudio/vite-plugin-uni';

// 该包是 CJS：在 ESM 的 vite.config.js 里 default import 得到的是 module.exports 对象，
// 真正的插件函数在 `.default`（某些版本/打包器下也可能直接是函数），两种都兼容。
const uni = typeof uniModule === 'function' ? uniModule : uniModule.default;

// 源码根目录由 scripts/uni.mjs 通过 UNI_INPUT_DIR 指向 mobile/ 根
export default defineConfig({
  plugins: [uni()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
  },
  build: {
    target: 'es2020',
  },
});
