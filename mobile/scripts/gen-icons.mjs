#!/usr/bin/env node
/**
 * 生成底部 tab 栏的扁平 PNG 图标（81x81 RGBA，无第三方依赖）。
 * 用法：node scripts/gen-icons.mjs
 */
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'static', 'tab');
fs.mkdirSync(outDir, { recursive: true });

const SIZE = 81;
const NORMAL = [0x8f, 0xa3, 0xbf, 0xff];
const ACTIVE = [0x4f, 0x8c, 0xff, 0xff];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function makeCanvas() { return Buffer.alloc(SIZE * SIZE * 4); }
function setPx(buf, x, y, color) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const i = (y * SIZE + x) * 4;
  buf[i] = color[0]; buf[i + 1] = color[1]; buf[i + 2] = color[2]; buf[i + 3] = color[3];
}
function rect(buf, x0, y0, w, h, color) {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) setPx(buf, x, y, color);
}
function circle(buf, cx, cy, r, color) {
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
    if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) setPx(buf, x, y, color);
  }
}
function ring(buf, cx, cy, r, thickness, color) {
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
    const d2 = (x - cx) ** 2 + (y - cy) ** 2;
    if (d2 <= r * r && d2 >= (r - thickness) ** 2) setPx(buf, x, y, color);
  }
}
function line(buf, x0, y0, x1, y1, thickness, color) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  for (let i = 0; i <= steps; i++) {
    const x = Math.round(x0 + ((x1 - x0) * i) / steps);
    const y = Math.round(y0 + ((y1 - y0) * i) / steps);
    circle(buf, x, y, Math.floor(thickness / 2), color);
  }
}

const drawers = {
  home(c, color) {
    // roof triangle
    for (let y = 14; y < 40; y++) {
      const half = Math.round(((y - 14) / 26) * 28);
      for (let x = 40 - half; x <= 40 + half; x++) setPx(c, x, y, color);
    }
    rect(c, 22, 40, 36, 28, color);
    rect(c, 35, 50, 10, 18, [0, 0, 0, 0]);
  },
  chat(c, color) {
    rect(c, 12, 14, 57, 40, color);
    for (const [x, y] of [[12, 14], [68, 14], [12, 53], [68, 53]]) circle(c, x, y, 0, color);
    circle(c, 20, 20, 8, color);
    circle(c, 60, 20, 8, color);
    circle(c, 20, 48, 8, color);
    circle(c, 60, 48, 8, color);
    // tail
    line(c, 22, 54, 18, 66, 4, color);
    line(c, 18, 66, 32, 56, 4, color);
    // dots (cut out)
    for (const x of [28, 40, 52]) circle(c, x, 34, 3.4, [0, 0, 0, 0]);
  },
  tasks(c, color) {
    for (const y of [20, 40, 60]) {
      rect(c, 14, y - 6, 12, 12, color);
      rect(c, 34, y - 3, 34, 6, color);
    }
    // check marks cut out in first two boxes
    line(c, 16, 20, 19, 23, 2, [0, 0, 0, 0]);
    line(c, 19, 23, 25, 16, 2, [0, 0, 0, 0]);
    line(c, 16, 40, 19, 43, 2, [0, 0, 0, 0]);
    line(c, 19, 43, 25, 36, 2, [0, 0, 0, 0]);
  },
  memory(c, color) {
    ring(c, 40, 40, 30, 5, color);
    circle(c, 40, 28, 7, color);
    circle(c, 29, 47, 6, color);
    circle(c, 52, 47, 6, color);
    line(c, 40, 28, 29, 47, 3, color);
    line(c, 40, 28, 52, 47, 3, color);
    line(c, 29, 47, 52, 47, 3, color);
  },
  profile(c, color) {
    circle(c, 40, 28, 14, color);
    for (let y = 46; y < 68; y++) {
      const t = (y - 46) / 22;
      const half = Math.round(10 + 18 * Math.sqrt(Math.max(0, 1 - (1 - t) ** 2)));
      for (let x = 40 - half; x <= 40 + half; x++) setPx(c, x, y, color);
    }
  },
  more(c, color) {
    circle(c, 22, 40, 7, color);
    circle(c, 40, 40, 7, color);
    circle(c, 58, 40, 7, color);
  },
};

for (const [name, draw] of Object.entries(drawers)) {
  for (const [suffix, color] of [['', NORMAL], ['-on', ACTIVE]]) {
    const canvas = makeCanvas();
    draw(canvas, color);
    fs.writeFileSync(path.join(outDir, `${name}${suffix}.png`), encodePng(SIZE, SIZE, canvas));
  }
}
console.log('[gen-icons] wrote 12 icons to', outDir);
