#!/usr/bin/env node
/**
 * Build a standalone macOS desktop app (SPA.app) from the locally installed Electron
 * binary and the SPA app sources. No extra packaging dependency is required.
 *
 * Usage:
 *   npm run build:app                 # -> dist/SPA.app
 *   node scripts/build-app.mjs --out /path/to/SPA.app [--skip-sign]
 *   cp -R dist/SPA.app /Applications/ # optional install (or drag it in Finder)
 *
 * The built bundle keeps the SPA server inside the Electron main process, so the app
 * runs on its own after a double-click and does not need `spa serve` in a terminal.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const APP_NAME = 'SPA';
export const BUNDLE_ID = 'com.spa.desktop';

function run(cmd, args, { allowFailure = false, cwd = ROOT } = {}) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (result.error) {
    if (allowFailure) return result;
    throw new Error(`${cmd} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0 && !allowFailure) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${result.status})${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

/**
 * Top-level production package directories from a package-lock.json (v2/v3).
 * Dev-only and optional packages are skipped; nested node_modules directories are
 * copied together with their parent package.
 */
export function productionDependencyPaths(lock) {
  const packages = lock && typeof lock === 'object' && lock.packages ? lock.packages : {};
  const result = [];
  for (const [key, meta] of Object.entries(packages)) {
    if (!key.startsWith('node_modules/')) continue;
    if (meta && (meta.dev === true || meta.optional === true)) continue;
    const rest = key.slice('node_modules/'.length);
    const parts = rest.split('/');
    const isTopLevel = rest.startsWith('@') ? parts.length === 2 : parts.length === 1;
    if (!isTopLevel) continue;
    result.push(key);
  }
  return result.sort();
}

/**
 * Copy the app payload (package.json, desktop/, src/ and production dependencies) into
 * `<appDir>/Contents/Resources/app` for an Electron bundle.
 */
export function stageAppPayload({ root = ROOT, resourcesDir } = {}) {
  if (!resourcesDir) throw new Error('resourcesDir is required');
  const appDir = path.join(resourcesDir, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  for (const name of ['package.json', 'LICENSE', 'desktop', 'src', 'native']) {
    const src = path.join(root, name);
    if (!fs.existsSync(src)) throw new Error(`missing app payload file: ${name}`);
    fs.cpSync(src, path.join(appDir, name), { recursive: true, dereference: false });
  }
  // Electron loads Resources/app/package.json and needs an explicit entry point.
  // The repository package.json is an npm CLI package, so add the desktop main only
  // in the staged bundle copy.
  const stagedPackagePath = path.join(appDir, 'package.json');
  const stagedPackage = JSON.parse(fs.readFileSync(stagedPackagePath, 'utf8'));
  if (!stagedPackage.main) {
    stagedPackage.main = 'desktop/main.cjs';
    fs.writeFileSync(stagedPackagePath, `${JSON.stringify(stagedPackage, null, 2)}\n`);
  }
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const copied = [];
  for (const depPath of productionDependencyPaths(lock)) {
    const src = path.join(root, depPath);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(appDir, depPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, dereference: false });
    copied.push(depPath);
  }
  return { appDir, dependencies: copied };
}

function readTrayIconPng(root) {
  try {
    const source = fs.readFileSync(path.join(root, 'desktop', 'main.cjs'), 'utf8');
    const marker = source.indexOf('TRAY_ICON_DATA_URL');
    if (marker < 0) return null;
    const region = source.slice(marker, marker + 600);
    const chunks = [...region.matchAll(/'([A-Za-z0-9+/=]{16,})'/g)].map((m) => m[1]);
    if (!chunks.length) return null;
    const png = Buffer.from(chunks.join(''), 'base64');
    if (!png.length || png[0] !== 0x89 || png.toString('ascii', 1, 4) !== 'PNG') return null;
    return png;
  } catch {
    return null;
  }
}

function buildIcon(root, resourcesDir) {
  const png = readTrayIconPng(root);
  if (!png) return false;
  const sips = run('which', ['sips'], { allowFailure: true });
  const iconutil = run('which', ['iconutil'], { allowFailure: true });
  if (sips.status !== 0 || iconutil.status !== 0) return false;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-app-icon-'));
  try {
    const base = path.join(tmp, 'icon_32.png');
    fs.writeFileSync(base, png);
    const iconset = path.join(tmp, 'spa.iconset');
    fs.mkdirSync(iconset);
    const variants = [
      ['icon_16x16.png', 16],
      ['icon_16x16@2x.png', 32],
      ['icon_32x32.png', 32],
      ['icon_32x32@2x.png', 64],
      ['icon_128x128.png', 128],
      ['icon_128x128@2x.png', 256],
      ['icon_256x256.png', 256],
      ['icon_256x256@2x.png', 512],
      ['icon_512x512.png', 512],
      ['icon_512x512@2x.png', 1024]
    ];
    for (const [name, size] of variants) {
      const r = run('sips', ['-z', String(size), String(size), base, '--out', path.join(iconset, name)], { allowFailure: true });
      if (r.status !== 0) return false;
    }
    const out = path.join(resourcesDir, 'spa.icns');
    const converted = run('iconutil', ['-c', 'icns', iconset, '-o', out], { allowFailure: true });
    return converted.status === 0 && fs.existsSync(out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function patchPlist(plistPath, { version }) {
  const set = (key, value) => run('plutil', ['-replace', key, '-string', value, plistPath]);
  set('CFBundleDisplayName', APP_NAME);
  set('CFBundleName', APP_NAME);
  set('CFBundleExecutable', APP_NAME);
  set('CFBundleIdentifier', BUNDLE_ID);
  set('CFBundleShortVersionString', version);
  set('CFBundleVersion', version);
  set('NSMicrophoneUsageDescription', 'SPA uses the microphone for local voice input (whisper.cpp).');
  run('plutil', ['-replace', 'CFBundleIconFile', '-string', 'spa.icns', plistPath], { allowFailure: true });
  // The bundled default_app.asar is removed; its integrity entry no longer applies.
  run('plutil', ['-remove', 'ElectronAsarIntegrity', plistPath], { allowFailure: true });
}

/**
 * Build the macOS .app bundle. Returns { out, version, signed, icon }.
 */
export function buildMacApp({
  root = ROOT,
  out = path.join(root, 'dist', `${APP_NAME}.app`),
  electronApp = path.join(root, 'node_modules', 'electron', 'dist', 'Electron.app'),
  sign = true,
  log = () => {}
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('build:app currently supports macOS (.app) only');
  }
  if (!fs.existsSync(electronApp)) {
    throw new Error(`Electron runtime not found at ${electronApp}; run npm install first`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = pkg.version || '0.1.0';
  const resolvedOut = path.resolve(out);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.rmSync(resolvedOut, { recursive: true, force: true });
  log(`copying Electron runtime -> ${resolvedOut}`);
  const ditto = run('which', ['ditto'], { allowFailure: true });
  if (ditto.status === 0) run('ditto', [electronApp, resolvedOut]);
  else fs.cpSync(electronApp, resolvedOut, { recursive: true, verbatimSymlinks: true });

  const contents = path.join(resolvedOut, 'Contents');
  const macos = path.join(contents, 'MacOS');
  const resources = path.join(contents, 'Resources');
  const oldExecutable = path.join(macos, 'Electron');
  const newExecutable = path.join(macos, APP_NAME);
  const realExecutable = path.join(macos, `${APP_NAME}.bin`);
  if (fs.existsSync(oldExecutable)) {
    // Keep the real Electron binary behind a tiny launcher. Electron treats
    // ELECTRON_RUN_AS_NODE=1 as "run as plain Node" before any app code executes, which
    // makes the app exit silently when opened from an Electron-based terminal/IDE;
    // clearing it here keeps the standalone app independent of the caller's environment.
    fs.renameSync(oldExecutable, realExecutable);
    const launcher = [
      '#!/bin/sh',
      'unset ELECTRON_RUN_AS_NODE',
      'DIR="$(cd "$(dirname "$0")" && pwd)"',
      `exec "$DIR/${APP_NAME}.bin" "$@"`,
      ''
    ].join('\n');
    fs.writeFileSync(newExecutable, launcher, { mode: 0o755 });
  }
  fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });

  const staged = stageAppPayload({ root, resourcesDir: resources });
  log(`staged app payload with ${staged.dependencies.length} production package(s)`);
  patchPlist(path.join(contents, 'Info.plist'), { version });
  const icon = buildIcon(root, resources);
  log(icon ? 'generated spa.icns' : 'icon generation skipped');

  let signed = false;
  if (sign) {
    const codesign = run('which', ['codesign'], { allowFailure: true });
    if (codesign.status === 0) {
      const result = run('codesign', ['--force', '--deep', '--sign', '-', resolvedOut], { allowFailure: true });
      if (result.status === 0) {
        signed = true;
        log('ad-hoc signed the app bundle');
      } else {
        log(`warning: ad-hoc code signing failed: ${(result.stderr || '').trim()}`);
      }
    } else {
      log('warning: codesign not available; skipped signing');
    }
  }
  log(`built ${resolvedOut}`);
  return { out: resolvedOut, version, signed, icon };
}

function parseArgs(argv) {
  const options = { sign: true, out: path.join(ROOT, 'dist', `${APP_NAME}.app`) };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-sign') options.sign = false;
    else if (arg === '--out') {
      const value = argv[i + 1];
      if (!value) throw new Error('--out requires a path');
      options.out = path.resolve(value);
      i += 1;
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node scripts/build-app.mjs [--out <path>] [--skip-sign]');
      process.exit(0);
    }
    const result = buildMacApp({
      out: options.out,
      sign: options.sign,
      log: (line) => console.log(`[build-app] ${line}`)
    });
    console.log(`[build-app] done: ${result.out}`);
  } catch (error) {
    console.error(`[build-app] failed: ${error?.message || error}`);
    process.exit(1);
  }
}
