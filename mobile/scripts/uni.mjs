#!/usr/bin/env node
/**
 * uni-app CLI 包装脚本。
 *
 * 官方 CLI（@dcloudio/vite-plugin-uni/bin/uni.js）默认把当前目录的 src/ 当作输入目录，
 * 而本项目的页面源码位于 mobile/src、应用入口与配置（index.html / manifest.json /
 * pages.json / main.js / App.vue）位于 mobile/ 根目录。这里在启动 CLI 之前设置
 * UNI_INPUT_DIR 与 UNI_CLI_CONTEXT 指向 mobile/ 根，使 CLI 行为与 HBuilderX 项目一致。
 * 不修改任何 node_modules 文件。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');
const uniBin = path.join(root, 'node_modules', '@dcloudio', 'vite-plugin-uni', 'bin', 'uni.js');
if (!fs.existsSync(uniBin)) {
  console.error('[spa-mobile] 未找到 uni-app CLI：' + uniBin);
  console.error('[spa-mobile] 请先在 mobile/ 目录执行 npm install --ignore-scripts');
  process.exit(1);
}

const child = spawn(process.execPath, [uniBin, ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    UNI_INPUT_DIR: root,
    UNI_CLI_CONTEXT: root,
    VITE_ROOT_DIR: root,
  },
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { child.kill(sig); } catch { /* ignore */ } });
}
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code === null ? 1 : code);
});
child.on('error', (err) => {
  console.error('[spa-mobile] 启动 uni-app CLI 失败：' + err.message);
  process.exit(1);
});
