#!/usr/bin/env node
/**
 * One-command verification for SPA:
 *   1. Static checks: required files, package scripts referenced by docs, CLI entrypoints,
 *      version consistency, JavaScript syntax, API route declarations, relative Markdown links,
 *      UI screenshots, and accidental internal-path / credential leaks.
 *   2. The complete hermetic test suite (Node's built-in test runner).
 *
 * Usage: npm run verify   (or: node scripts/verify.mjs)
 * Exit code 0 only when both phases pass.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p) => path.relative(root, p).split(path.sep).join('/');

const failures = [];
let checkCount = 0;
function check(condition, message) {
  checkCount++;
  if (!condition) failures.push(message);
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------
const SKIP_DIRS = new Set(['.git', 'node_modules', 'ops', '.memsearch', 'coverage', 'dist']);

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function readUtf8(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripFences(markdown) {
  // Replace fenced code blocks with empty lines, preserving line structure.
  return markdown.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1?\2[ \t]*$/gm, (block) =>
    block.replace(/[^\n]/g, ' '),
  );
}

// ---------------------------------------------------------------------------
// 1. Package + required files + scripts
// ---------------------------------------------------------------------------
let pkg = null;
try {
  pkg = JSON.parse(readUtf8(path.join(root, 'package.json')));
  checkCount++;
} catch (err) {
  failures.push(`package.json is not valid JSON: ${err.message}`);
}

const requiredFiles = [
  'package.json',
  'package-lock.json',
  'README.md',
  'LICENSE',
  '.gitignore',
  '.env.example',
  '.github/workflows/ci.yml',
  'src/cli.js',
  'src/config.js',
  'src/core/agent.js',
  'src/server/index.js',
  'src/memory/index.js',
  'src/memory/embeddings.js',
  'src/memory/consolidation.js',
  'src/providers/index.js',
  'src/providers/openai.js',
  'src/providers/anthropic.js',
  'src/providers/common.js',
  'src/tools/index.js',
  'src/tools/builtin.js',
  'src/mcp/client.js',
  'src/web/index.html',
  'src/web/app.js',
  'src/web/styles.css',
  'src/web/favicon.svg',
  'desktop/main.cjs',
  'desktop/preload.cjs',
  'desktop/README.md',
  'scripts/demo.mjs',
  'scripts/build-app.mjs',
  'scripts/ui-smoke.cjs',
  'scripts/ui-smoke-main.cjs',
  'scripts/verify.mjs',
  'docs/README.md',
  'docs/QUICKSTART.md',
  'docs/ARCHITECTURE.md',
  'docs/CONTRACTS.md',
  'docs/SECURITY.md',
  'docs/SECURITY_REVIEW.md',
  'docs/FAQ.md',
  'docs/DEMO.md',
  'docs/UI_SMOKE.md',
  'docs/ROADMAP.md',
  'docs/research/super-agent-ideas.md',
  'docs/assets/ui-home.png',
  'docs/assets/ui-approval.png',
  'docs/assets/ui-final.png',
  'tests/agent.test.js',
  'tests/cli.test.js',
  'tests/config.test.js',
  'tests/mcp.test.js',
  'tests/memory.test.js',
  'tests/memory_extras.test.js',
  'tests/providers.test.js',
  'tests/server.test.js',
  'tests/tools.test.js',
];
for (const file of requiredFiles) {
  check(fs.existsSync(path.join(root, file)), `required file missing: ${file}`);
}

if (pkg) {
  const scripts = pkg.scripts || {};
  for (const name of ['start', 'init', 'ask', 'serve', 'desktop', 'build:app', 'doctor', 'test', 'test:ui', 'demo', 'demo:serve', 'verify']) {
    check(typeof scripts[name] === 'string' && scripts[name].length > 0, `package.json script missing: ${name}`);
  }
  check(pkg.type === 'module', 'package.json must declare "type": "module"');
  check(pkg.license === 'MIT', 'package.json license should be MIT');
  check(/^0\.1\.\d+$/.test(pkg.version || ''), `unexpected package version: ${pkg.version}`);
  check(Array.isArray(pkg.keywords) && pkg.keywords.includes('mcp'), 'package.json keywords should include mcp');

  // Every `npm run X` mentioned in user-facing Markdown must be a real script.
  // Docs under mobile/ use mobile/package.json (its own uni-app toolchain);
  // every other document uses the root package.json.
  let mobileScripts = null;
  try {
    mobileScripts = JSON.parse(readUtf8(path.join(root, 'mobile', 'package.json'))).scripts || {};
  } catch { /* mobile app is optional in older checkouts */ }
  const mdFiles = walk(root).filter((f) => f.endsWith('.md') && path.basename(f) !== 'AGENTS.md');
  for (const file of mdFiles) {
    const text = stripFences(readUtf8(file));
    const fileRel = rel(file).replace(/\\/g, '/');
    const fileScripts = fileRel.startsWith('mobile/') && mobileScripts ? mobileScripts : scripts;
    for (const match of text.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)) {
      check(Boolean(fileScripts[match[1]]), `${rel(file)} references unknown npm script: npm run ${match[1]}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2. CLI entrypoints + version consistency
// ---------------------------------------------------------------------------
function runNode(args, timeout = 20000) {
  return spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout, windowsHide: true });
}
if (pkg) {
  const versionRun = runNode(['src/cli.js', '--version']);
  check(versionRun.status === 0, `src/cli.js --version exited with ${versionRun.status}: ${versionRun.stderr || ''}`);
  check((versionRun.stdout || '').includes(pkg.version), `CLI version output does not include ${pkg.version}`);

  const helpRun = runNode(['src/cli.js', '--help']);
  const helpText = `${helpRun.stdout || ''}\n${helpRun.stderr || ''}`;
  check(helpRun.status === 0, `src/cli.js --help exited with ${helpRun.status}`);
  for (const command of ['spa init', 'spa doctor', 'spa chat', 'spa ask', 'spa serve', 'spa memory', 'spa tools']) {
    check(helpText.includes(command), `CLI help missing command: ${command}`);
  }
}

// ---------------------------------------------------------------------------
// 3. JavaScript syntax + API route declarations
// ---------------------------------------------------------------------------
const jsFiles = walk(root).filter((f) => /\.(?:js|mjs|cjs)$/.test(f));
check(jsFiles.length >= 20, `expected at least 20 JavaScript files, found ${jsFiles.length}`);
const syntaxErrors = [];
for (const file of jsFiles) {
  const res = runNode(['--check', file]);
  if (res.status !== 0) syntaxErrors.push(`${rel(file)}: ${(res.stderr || '').trim().split('\n')[0]}`);
}
check(syntaxErrors.length === 0, `JavaScript syntax errors:\n  ${syntaxErrors.join('\n  ')}`);

const serverSource = fs.existsSync(path.join(root, 'src/server/index.js'))
  ? readUtf8(path.join(root, 'src/server/index.js'))
  : '';
for (const route of [
  '/healthz',
  '/api/state',
  '/api/sessions',
  '/api/chat',
  '/api/cancel',
  '/api/approvals/',
  '/api/memories',
  '/api/profile',
  '/api/tools',
  '/api/audit',
]) {
  const escaped = route.replace(/\//g, '\\/');
  check(
    serverSource.includes(route) || serverSource.includes(escaped),
    `src/server/index.js does not declare route ${route}`,
  );
}
const webSource = fs.existsSync(path.join(root, 'src/web/app.js'))
  ? readUtf8(path.join(root, 'src/web/app.js'))
  : '';
for (const endpoint of ['/api/state', '/api/chat', '/api/approvals/', '/api/memories', '/api/profile', '/api/stop']) {
  if (endpoint === '/api/stop') {
    // Older/alternate cancel naming is allowed; the UI uses the documented cancel endpoint.
    check(webSource.includes('/api/cancel') || webSource.includes('/api/stop'), 'src/web/app.js does not call a cancel endpoint');
  } else {
    check(webSource.includes(endpoint), `src/web/app.js does not reference ${endpoint}`);
  }
}
const desktopMain = fs.existsSync(path.join(root, 'desktop/main.cjs')) ? readUtf8(path.join(root, 'desktop/main.cjs')) : '';
check(desktopMain.includes('globalShortcut.register'), 'desktop/main.cjs should register a global shortcut');
check(desktopMain.includes('contextIsolation: true') || desktopMain.includes('contextIsolation:true'), 'desktop/main.cjs must enable contextIsolation');
check(/nodeIntegration:\s*false/.test(desktopMain), 'desktop/main.cjs must disable nodeIntegration');
check(/sandbox:\s*true/.test(desktopMain), 'desktop/main.cjs must enable sandbox');

// The preload must stay minimal: no raw ipcRenderer exposure.
const preloadSource = fs.existsSync(path.join(root, 'desktop/preload.cjs')) ? readUtf8(path.join(root, 'desktop/preload.cjs')) : '';
check(preloadSource.length > 0, 'desktop/preload.cjs is empty');
check(/contextBridge\.exposeInMainWorld/.test(preloadSource), 'desktop/preload.cjs should expose a narrow API via contextBridge');
check(!/exposeInMainWorld\([^)]*ipcRenderer\s*[,)]/.test(preloadSource), 'desktop/preload.cjs must not expose raw ipcRenderer');

// ---------------------------------------------------------------------------
// 4. Markdown relative links and image references
// ---------------------------------------------------------------------------
const markdownFiles = walk(root).filter((f) => f.endsWith('.md') && path.basename(f) !== 'AGENTS.md');
let linkCount = 0;
const brokenLinks = [];
for (const file of markdownFiles) {
  const text = stripFences(readUtf8(file));
  // Inline links and images: [text](target) / ![alt](target "title")
  for (const match of text.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g)) {
    let target = match[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
    if (!target || target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue;
    if (target.includes('{{') || target.includes('<') || target.includes('>')) continue; // template placeholders
    target = target.split('#')[0].split('?')[0];
    if (!target) continue;
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* keep literal */ }
    const resolved = decoded.startsWith('/') ? path.join(root, decoded) : path.resolve(path.dirname(file), decoded);
    linkCount++;
    if (!fs.existsSync(resolved)) brokenLinks.push(`${rel(file)} -> ${target}`);
  }
  // HTML img src attributes
  for (const match of text.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    const target = match[1].trim();
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue;
    const resolved = target.startsWith('/') ? path.join(root, target) : path.resolve(path.dirname(file), target);
    linkCount++;
    if (!fs.existsSync(resolved)) brokenLinks.push(`${rel(file)} -> ${target}`);
  }
}
check(linkCount >= 30, `expected at least 30 checked relative Markdown links, found ${linkCount}`);
check(brokenLinks.length === 0, `broken Markdown links:\n  ${brokenLinks.join('\n  ')}`);

// Screenshot assets must be real PNGs with meaningful size.
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
for (const asset of ['ui-home.png', 'ui-approval.png', 'ui-final.png']) {
  const file = path.join(root, 'docs/assets', asset);
  if (fs.existsSync(file)) {
    const buf = fs.readFileSync(file);
    check(buf.length > 50000, `docs/assets/${asset} looks too small (${buf.length} bytes)`);
    check(buf.subarray(0, 8).equals(PNG_MAGIC), `docs/assets/${asset} is not a PNG`);
  }
}

// ---------------------------------------------------------------------------
// 5. Accidental internal-path / credential leaks in deliverables
// ---------------------------------------------------------------------------
const LEAK_PATTERNS = [
  [/D:\\AgentProject/i, 'internal workspace path'],
  [/D:\\workBuddy/i, 'internal WorkBuddy path'],
  [/C:\\Users\\MavorsL/i, 'internal user profile path'],
  [/C:\/Users\/MavorsL/i, 'internal user profile path'],
  [/\bworkbuddy\b/i, 'internal tooling name'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}\b/, 'possible OpenAI-style secret'],
  [/\bghp_[A-Za-z0-9]{20,}\b/, 'possible GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/, 'possible GitHub token'],
  [/\bAKIA[0-9A-F]{16}\b/, 'possible AWS access key'],
];
const textExtensions = new Set(['.md', '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.html', '.css', '.svg', '.example', '.txt']);
const leakFiles = walk(root).filter(
  (f) =>
    textExtensions.has(path.extname(f)) &&
    path.basename(f) !== 'AGENTS.md' &&
    path.basename(f) !== 'package-lock.json' &&
    rel(f) !== 'scripts/verify.mjs', // contains the detection patterns themselves
);
const leaks = [];
for (const file of leakFiles) {
  const text = readUtf8(file);
  for (const [pattern, label] of LEAK_PATTERNS) {
    if (pattern.test(text)) leaks.push(`${rel(file)}: ${label}`);
  }
}
check(leaks.length === 0, `possible internal paths / secrets in deliverables:\n  ${leaks.join('\n  ')}`);
check(!fs.existsSync(path.join(root, '.env')), 'a real .env file must not be present in the repository');

// ---------------------------------------------------------------------------
// Report static checks
// ---------------------------------------------------------------------------
const staticOk = failures.length === 0;
console.log(`[verify] static checks: ${checkCount - failures.length}/${checkCount} passed (${jsFiles.length} JS files, ${linkCount} links, ${markdownFiles.length} Markdown files, ${leakFiles.length} text files scanned)`);
if (!staticOk) {
  console.error(`[verify] ${failures.length} static check(s) failed:`);
  for (const failure of failures) console.error(`  - ${failure}`);
} else {
  console.log('[verify] static checks passed');
}

// ---------------------------------------------------------------------------
// 6. Hermetic test suite
// ---------------------------------------------------------------------------
function runTests() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=4', ...process.argv.slice(2)], {
      cwd: root,
      stdio: 'inherit',
    });
    child.on('error', (err) => {
      console.error('[verify] failed to start tests:', err.message);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        console.error(`[verify] tests terminated by ${signal}`);
        resolve(1);
      } else {
        resolve(code ?? 1);
      }
    });
  });
}

console.log('\n[verify] running test suite...\n');
const testCode = await runTests();
if (testCode === 0 && staticOk) {
  console.log('\n[verify] all checks passed (static + tests)');
  process.exit(0);
} else {
  if (testCode !== 0) console.error(`\n[verify] tests failed (exit ${testCode})`);
  if (!staticOk) console.error(`[verify] static checks failed (${failures.length})`);
  process.exit(1);
}
