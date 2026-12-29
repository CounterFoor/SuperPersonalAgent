import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const MAX_READ_BYTES = 128 * 1024;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_BYTES = 1024 * 1024;
const MAX_FETCH_CHARS = 20000;
const MAX_CHILD_BYTES = 64 * 1024;
const IGNORED_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '.next', '__pycache__']);
const INGEST_EXTENSIONS = new Set([
  '.md', '.txt', '.markdown', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml',
  '.toml', '.js', '.ts', '.jsx', '.tsx', '.py', '.html', '.css', '.sql',
]);
const INGEST_MAX_FILE_BYTES = 512 * 1024;
const INGEST_CHUNK_CHARS = 1200;
const INGEST_OVERLAP_CHARS = 150;
const INGEST_MAX_CHUNKS = 300;
const INGEST_DEFAULT_MAX_FILES = 200;

const toPosix = (p) => p.split(path.sep).join('/');

function getWorkspace(ctx, options = {}) {
  const raw = ctx?.workspace || options?.workspace || ctx?.config?.agent?.workspace
    || ctx?.config?.tools?.workspace || options?.config?.agent?.workspace || process.cwd();
  return path.resolve(raw);
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function nearestExisting(p) {
  let current = path.resolve(p);
  for (;;) {
    try {
      await fs.access(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

/** Resolve a user/LLM path against the workspace and reject traversal / symlink escapes. */
async function resolveSafePath(input, ctx, options = {}) {
  const base = getWorkspace(ctx, options);
  const allowOutside = Boolean(
    ctx?.config?.tools?.allowOutsideWorkspace ?? options?.config?.tools?.allowOutsideWorkspace
  );
  const raw = typeof input === 'string' ? input : '';
  if (raw.includes('\0')) throw new Error('路径包含非法空字符');
  // Windows-style absolute paths must also be treated as absolute on POSIX.
  const winAbsolute = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
  if (!allowOutside && winAbsolute && process.platform !== 'win32') {
    throw new Error(`路径越界: "${raw}" 超出工作区 "${base}"`);
  }

  const resolved = path.resolve(base, raw || '.');
  if (!allowOutside && !isInside(base, resolved)) {
    throw new Error(`路径越界: "${raw}" 超出工作区 "${base}"`);
  }
  // On Windows, inspect the workspace-relative path: absolute paths inside the
  // workspace legitimately carry a drive prefix, but a colon in the relative
  // form denotes an NTFS alternate data stream or a drive-relative path.
  if (process.platform === 'win32') {
    const relRaw = toPosix(path.relative(base, resolved));
    if (relRaw.includes(':') || /^[A-Za-z]:(?![\/\\])/.test(raw)) {
      throw new Error(`路径非法: "${raw}" 包含冒号（Windows 备用数据流 / 盘符相对路径不受支持）`);
    }
  }

  let realBase = base;
  try { realBase = await fs.realpath(base); } catch { /* workspace may not exist yet */ }
  const existing = await nearestExisting(resolved);
  if (existing && !allowOutside) {
    let realTarget = existing;
    try { realTarget = await fs.realpath(existing); } catch { /* keep lexical path */ }
    if (!isInside(realBase, realTarget)) {
      throw new Error(`路径越界: "${raw}" 通过符号链接指向工作区外`);
    }
  }

  return { resolved, base, rel: toPosix(path.relative(base, resolved)) || '.' };
}

/** Terminate the child and its whole process tree (only while the PID is still live). */
function killProcessTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    // Run taskkill /T while the parent PID is still alive: child.kill() first
    // could terminate the parent and make the /T descendant walk ineffective.
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 2000,
        stdio: 'ignore',
      });
    } catch { /* taskkill unavailable or process already gone */ }
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
  }
}

/** Spawn a child process without shell string interpolation; bounded output, reliable kill. */
function runChild(command, args, { cwd, timeoutMs = 5000, input = null, maxBytes = MAX_CHILD_BYTES, signal = null, env = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        // Own process group on POSIX so timeout/abort can kill grandchildren too.
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: env ? { ...process.env, ...env } : process.env,
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const append = (current, chunk) => {
      const room = maxBytes - current.length;
      return room > 0 ? current + chunk.toString('utf8').slice(0, room) : current;
    };
    const killChild = () => killProcessTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const finish = (exitCode, childSignal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve({ stdout, stderr, exitCode, signal: childSignal, timedOut, aborted });
    };

    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); });
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, childSignal) => finish(code, childSignal, null));

    child.stdin.on('error', () => { /* child may exit before stdin closes */ });
    if (input === null) child.stdin.end();
    else child.stdin.end(input);
  });
}

function requireMemory(ctx) {
  if (!ctx?.memory) throw new Error('记忆库不可用：未提供 memory 实例');
  return ctx.memory;
}

function abortIfNeeded(signal) {
  if (signal?.aborted) {
    const err = new Error('操作已取消');
    err.name = 'AbortError';
    throw err;
  }
}

function formatProfile(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '（暂无用户档案）';
  return entries.map((e) => `${e.key}: ${e.value}`).join('\n');
}

function chunkText(text, size = INGEST_CHUNK_CHARS, overlap = INGEST_OVERLAP_CHARS) {
  const chunks = [];
  const step = Math.max(1, size - overlap);
  for (let start = 0; start < text.length; start += step) {
    chunks.push(text.slice(start, start + size));
    if (start + size >= text.length) break;
  }
  return chunks;
}

async function collectIngestFiles(root, maxFiles, ignored) {
  const files = [];
  let truncated = false;

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    for (const entry of entries) {
      if (files.length >= maxFiles) { truncated = true; return; }
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && INGEST_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        files.push(full);
        if (files.length >= maxFiles) { truncated = true; return; }
      }
    }
  }

  await walk(root);
  return { files, truncated };
}

/** Build the 21 built-in tools. All paths are relative to ctx.workspace. */
export function createBuiltinTools({ workspace = '', memory = null, config = {}, fetchImpl = fetch, jobManager = null } = {}) {
  const defaults = { workspace, memory, config, fetchImpl, jobManager };
  const resolveJobManager = (ctx) => jobManager || ctx?.jobManager || null;

  const tools = [
    {
      name: 'fs_read',
      description: '读取工作区内的文本文件，按行号输出（NNN| 内容）。默认最多 400 行，最多 800 行，单次最多读取 128KB。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区的文件路径，例如 "notes/todo.md"' },
          start_line: { type: 'integer', description: '起始行号（从 1 开始，含）', minimum: 1 },
          end_line: { type: 'integer', description: '结束行号（从 1 开始，含）', minimum: 1 },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const { resolved, rel } = await resolveSafePath(args.path, ctx, defaults);
        const stat = await fs.stat(resolved);
        if (stat.isDirectory()) throw new Error(`"${rel}" 是目录，请使用 fs_list 列出内容`);
        let text;
        if (stat.size > MAX_READ_BYTES) {
          const handle = await fs.open(resolved, 'r');
          try {
            const buffer = Buffer.alloc(MAX_READ_BYTES);
            const { bytesRead } = await handle.read(buffer, 0, MAX_READ_BYTES, 0);
            text = buffer.subarray(0, bytesRead).toString('utf8');
          } finally {
            await handle.close();
          }
        } else {
          text = await fs.readFile(resolved, 'utf8');
        }
        const lines = text.split(/\r?\n/);
        const start = Number.isInteger(args.start_line) && args.start_line > 0 ? args.start_line : 1;
        let end = Number.isInteger(args.end_line) && args.end_line > 0 ? args.end_line : 400;
        end = Math.min(end, 800);
        const slice = end >= start ? lines.slice(start - 1, end) : [];
        let output = slice.map((line, i) => `${start + i}| ${line}`).join('\n');
        if (stat.size > MAX_READ_BYTES) output += '\n…[文件超过 128KB，仅读取前 128KB]';
        return output;
      },
    },
    {
      name: 'fs_write',
      description: '将 UTF-8 文本写入工作区内的文件；自动创建父目录，覆盖已有文件。',
      risk: 'write',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区的目标文件路径' },
          content: { type: 'string', description: '要写入的完整文本内容' },
        },
        required: ['path', 'content'],
      },
      handler: async (args, ctx) => {
        const { resolved, rel } = await resolveSafePath(args.path, ctx, defaults);
        await fs.mkdir(path.dirname(resolved), { recursive: true });
        await fs.writeFile(resolved, args.content, 'utf8');
        return { ok: true, path: rel, bytes: Buffer.byteLength(args.content, 'utf8') };
      },
    },
    {
      name: 'fs_list',
      description: '列出工作区内的文件与目录（确定性排序），自动跳过 node_modules 与 .git。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区的目录路径，默认 "."（工作区根目录）' },
          depth: { type: 'integer', description: '递归深度 1–4，默认 2', minimum: 1, maximum: 4 },
        },
      },
      handler: async (args, ctx) => {
        const { resolved } = await resolveSafePath(args.path ?? '.', ctx, defaults);
        const stat = await fs.stat(resolved);
        if (!stat.isDirectory()) throw new Error(`"${args.path}" 不是目录，请使用 fs_read`);
        const maxDepth = Math.min(4, Math.max(1, Number.isInteger(args.depth) ? args.depth : 2));
        const entries = [];

        async function walk(dir, depth, prefix) {
          let items;
          try { items = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
          items.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
          for (const item of items) {
            if (entries.length >= MAX_LIST_ENTRIES) return;
            if (IGNORED_DIRS.has(item.name)) continue;
            const relPath = prefix ? `${prefix}/${item.name}` : item.name;
            const isDir = item.isDirectory();
            entries.push(isDir ? `${relPath}/` : relPath);
            if (isDir && depth < maxDepth) await walk(path.join(dir, item.name), depth + 1, relPath);
          }
        }
        await walk(resolved, 1, '');
        if (!entries.length) return '（空目录）';
        return entries.join('\n') + (entries.length >= MAX_LIST_ENTRIES ? `\n…[仅显示前 ${MAX_LIST_ENTRIES} 项]` : '');
      },
    },
    {
      name: 'fs_search',
      description: '在工作区内递归搜索文本内容，输出 "路径:行号: 内容"。跳过 .git、node_modules、隐藏目录、二进制文件及超过 1MB 的文件。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索字符串（不分大小写）或正则表达式' },
          path: { type: 'string', description: '搜索起始目录，默认 "."' },
          regex: { type: 'boolean', description: '为 true 时把 query 当作正则表达式，默认 false' },
          max_results: { type: 'integer', description: '最多返回条数，默认 30', minimum: 1, maximum: 200 },
        },
        required: ['query'],
      },
      handler: async (args, ctx) => {
        const { resolved } = await resolveSafePath(args.path ?? '.', ctx, defaults);
        const stat = await fs.stat(resolved);
        if (!stat.isDirectory()) throw new Error(`"${args.path}" 不是目录`);
        let pattern = null;
        if (args.regex) {
          try { pattern = new RegExp(args.query); } catch (err) {
            throw new Error(`无效的正则表达式: ${err.message}`);
          }
        }
        const needle = args.query.toLowerCase();
        const maxResults = Math.min(200, Math.max(1, Number.isInteger(args.max_results) ? args.max_results : 30));
        const hits = [];

        async function walk(dir, prefix) {
          if (hits.length >= maxResults) return;
          let items;
          try { items = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
          items.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
          for (const item of items) {
            if (hits.length >= maxResults) return;
            if (item.name.startsWith('.') || IGNORED_DIRS.has(item.name)) continue;
            const full = path.join(dir, item.name);
            const rel = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.isDirectory()) {
              await walk(full, rel);
            } else if (item.isFile()) {
              let fileStat;
              try { fileStat = await fs.stat(full); } catch { continue; }
              if (fileStat.size > MAX_SEARCH_BYTES || fileStat.size === 0) continue;
              let content;
              try { content = await fs.readFile(full, 'utf8'); } catch { continue; }
              if (content.includes('\0')) continue;
              const lines = content.split(/\r?\n/);
              for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
                const matched = pattern ? pattern.test(lines[i]) : lines[i].toLowerCase().includes(needle);
                if (!matched) continue;
                hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 500)}`);
              }
            }
          }
        }
        await walk(resolved, '');
        if (!hits.length) return '（无匹配结果）';
        return hits.join('\n');
      },
    },
    {
      name: 'shell_exec',
      description: '在工作区内执行一条 shell 命令（受审批策略控制）。Windows 使用 powershell.exe，macOS/Linux 使用 /bin/sh -lc。返回 stdout、stderr 与退出码。',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令字符串' },
          cwd: { type: 'string', description: '工作目录（相对工作区），默认工作区根目录' },
          timeout_ms: { type: 'integer', description: '命令超时毫秒数，默认 30000', minimum: 100 },
          run_in_background: { type: 'boolean', description: '为 true 时在后台启动命令并立即返回 {jobId, status:"running"}，之后用 job_output / job_kill 查看或终止', default: false },
        },
        required: ['command'],
      },
      handler: async (args, ctx) => {
        const { resolved } = await resolveSafePath(args.cwd ?? '.', ctx, defaults);
        const stat = await fs.stat(resolved);
        if (!stat.isDirectory()) throw new Error(`工作目录 "${args.cwd}" 不存在或不是目录`);
        const timeoutMs = Number.isInteger(args.timeout_ms) && args.timeout_ms > 0
          ? args.timeout_ms
          : Number(ctx?.config?.tools?.timeoutMs ?? 30000);
        if (args.run_in_background === true) {
          const manager = resolveJobManager(ctx);
          if (!manager || typeof manager.create !== 'function') {
            throw new Error('后台作业不可用：未配置 JobManager');
          }
          return manager.create({
            command: args.command,
            cwd: resolved,
            timeoutMs,
            ownerSessionId: ctx?.sessionId,
          });
        }
        const isWin = process.platform === 'win32';
        const command = isWin ? 'powershell.exe' : '/bin/sh';
        const commandArgs = isWin
          ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', args.command]
          : ['-lc', args.command];
        const res = await runChild(command, commandArgs, {
          cwd: resolved,
          timeoutMs,
          signal: ctx?.signal,
        });
        if (res.aborted) throw new Error('命令执行已取消（调用方中止）');
        if (res.timedOut) throw new Error(`命令执行超时（${timeoutMs}ms）`);
        return {
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode ?? 1,
        };
      },
    },
    {
      name: 'http_fetch',
      description: '发起 http/https 网络请求，返回状态码、Content-Type 与正文（最多约 20,000 字符）。',
      risk: 'network',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '目标 URL，仅允许 http 或 https' },
          method: { type: 'string', description: 'HTTP 方法，默认 GET', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] },
          headers: { type: 'object', description: '请求头键值对' },
          body: { type: 'string', description: '请求正文（字符串）' },
          timeout_ms: { type: 'integer', description: '请求超时毫秒数，默认 15000', minimum: 100 },
        },
        required: ['url'],
      },
      handler: async (args, ctx) => {
        let parsed;
        try { parsed = new URL(args.url); } catch { throw new Error(`无效的 URL: "${args.url}"`); }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`仅支持 http/https 协议，收到: "${parsed.protocol}"`);
        }
        const fetchFn = ctx?.fetchImpl || defaults.fetchImpl || fetch;
        if (typeof fetchFn !== 'function') throw new Error('fetch 不可用');

        const controller = new AbortController();
        const timeoutMs = Number.isInteger(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : 15000;
        const timer = setTimeout(() => controller.abort(new Error(`请求超时（${timeoutMs}ms）`)), timeoutMs);
        const onAbort = () => controller.abort(ctx.signal.reason ?? new Error('请求已取消'));
        if (ctx?.signal) {
          if (ctx.signal.aborted) onAbort();
          else ctx.signal.addEventListener('abort', onAbort, { once: true });
        }
        let response;
        try {
          const init = {
            method: args.method || 'GET',
            headers: args.headers,
            body: args.body,
            signal: controller.signal,
          };
          response = await fetchFn(parsed.toString(), init);
          let body = '';
          let truncated = false;
          if (response.body && typeof response.body.getReader === 'function') {
            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');
            const maxBytes = MAX_FETCH_CHARS * 3; // enough for multi-byte UTF-8
            let bytes = 0;
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (bytes + value.byteLength > maxBytes) {
                  body += decoder.decode(value.subarray(0, maxBytes - bytes), { stream: true });
                  truncated = true;
                  await reader.cancel();
                  break;
                }
                bytes += value.byteLength;
                body += decoder.decode(value, { stream: true });
              }
              body += decoder.decode();
            } finally {
              reader.releaseLock();
            }
          } else if (typeof response.text === 'function') {
            body = await response.text();
          }
          if (body.length > MAX_FETCH_CHARS) {
            body = body.slice(0, MAX_FETCH_CHARS);
            truncated = true;
          }
          return {
            status: response.status,
            ok: Boolean(response.ok),
            contentType: response.headers?.get?.('content-type') || '',
            body,
            truncated,
          };
        } catch (err) {
          const msg = err?.name === 'AbortError' && controller.signal.aborted
            ? (controller.signal.reason?.message || `请求超时（${timeoutMs}ms）`)
            : `HTTP 请求失败: ${err?.message || String(err)}`;
          throw new Error(msg);
        } finally {
          clearTimeout(timer);
          if (ctx?.signal) ctx.signal.removeEventListener('abort', onAbort);
        }
      },
    },
    {
      name: 'time_now',
      description: '获取当前日期、时间、UTC 时间与星期；可指定 IANA 时区（如 Asia/Shanghai、America/New_York）。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {
          timezone: { type: 'string', description: '可选 IANA 时区名称；省略时使用本机时区' },
        },
      },
      handler: async (args) => {
        const now = new Date();
        const tz = args.timezone || undefined;
        let local;
        let weekday;
        try {
          const parts = Object.fromEntries(
            new Intl.DateTimeFormat('en-US', {
              timeZone: tz,
              year: 'numeric', month: '2-digit', day: '2-digit',
              hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
            }).formatToParts(now).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value])
          );
          const offsetParts = Object.fromEntries(
            new Intl.DateTimeFormat('en-US', {
              timeZone: tz, timeZoneName: 'longOffset',
            }).formatToParts(now).map((p) => [p.type, p.value])
          );
          let offset = offsetParts.timeZoneName?.replace('GMT', '') || 'Z';
          if (offset === '') offset = 'Z';
          local = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
          weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: tz, weekday: 'long' }).format(now);
        } catch (err) {
          throw new Error(`无效的时区 "${args.timezone}": ${err.message}`);
        }
        return {
          local,
          utc: now.toISOString(),
          weekday,
          timezone: tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'local',
        };
      },
    },
    {
      name: 'clipboard_read',
      description: '读取系统剪贴板文本（隐私风险：剪贴板可能包含密码、令牌或验证码，内容可能被发送给模型提供方，需用户批准）。Windows 使用 Get-Clipboard，macOS 使用 pbpaste，Linux 使用 wl-paste / xclip。',
      risk: 'privacy',
      parallelSafe: false,
      parameters: { type: 'object', properties: {} },
      handler: async () => {
        const isWin = process.platform === 'win32';
        const isMac = process.platform === 'darwin';
        const candidates = isWin
          ? [['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw']]]
          : isMac
            ? [['pbpaste', []]]
            : [['wl-paste', ['--no-newline']], ['xclip', ['-selection', 'clipboard', '-o']], ['xsel', ['--clipboard', '--output']]];
        let lastError = '';
        for (const [cmd, args] of candidates) {
          try {
            const res = await runChild(cmd, args, { timeoutMs: 5000 });
            if (res.timedOut || res.aborted || res.exitCode !== 0) {
              lastError = res.stderr || `${cmd} 退出码 ${res.exitCode}`;
              continue;
            }
            return res.stdout;
          } catch (err) {
            lastError = err?.message || String(err);
          }
        }
        throw new Error(`剪贴板不可用: ${lastError || '未找到可用的剪贴板工具'}`);
      },
    },
    {
      name: 'clipboard_write',
      description: '将文本安全写入系统剪贴板（通过 stdin 传递，不拼接命令行）。Windows 使用 Set-Clipboard，macOS 使用 pbcopy，Linux 使用 wl-copy / xclip。',
      risk: 'write',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要写入剪贴板的文本' },
        },
        required: ['text'],
      },
      handler: async (args) => {
        const text = String(args.text);
        const isWin = process.platform === 'win32';
        const isMac = process.platform === 'darwin';
        // Windows PowerShell 5.1 decodes redirected stdin using the console code page,
        // which corrupts non-ASCII text. Hand the text over through a UTF-8 temp file
        // (path passed via an environment variable, never interpolated into the command).
        let tempFile = null;
        if (isWin) {
          tempFile = path.join(os.tmpdir(), `spa-clipboard-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
          await fs.writeFile(tempFile, text, 'utf8');
        }
        const candidates = isWin
          ? [['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$t = [System.IO.File]::ReadAllText($env:SPA_CLIPBOARD_FILE, [System.Text.Encoding]::UTF8); Set-Clipboard -Value $t'], { env: { SPA_CLIPBOARD_FILE: tempFile } }]]
          : isMac
            ? [['pbcopy', [], {}]]
            : [['wl-copy', [], {}], ['xclip', ['-selection', 'clipboard'], {}], ['xsel', ['--clipboard', '--input'], {}]];
        let lastError = '';
        try {
          for (const [cmd, cmdArgs, extra = {}] of candidates) {
            try {
              const res = await runChild(cmd, cmdArgs, {
                timeoutMs: 5000,
                input: isWin ? null : text,
                ...extra,
              });
              if (res.timedOut || res.aborted || res.exitCode !== 0) {
                lastError = res.stderr || `${cmd} 退出码 ${res.exitCode}`;
                continue;
              }
              return `已写入剪贴板（${text.length} 字符）`;
            } catch (err) {
              lastError = err?.message || String(err);
            }
          }
          throw new Error(`剪贴板不可用: ${lastError || '未找到可用的剪贴板工具'}`);
        } finally {
          if (tempFile) {
            try { await fs.rm(tempFile, { force: true }); } catch { /* best effort */ }
          }
        }
      },
    },
    {
      name: 'memory_search',
      description: '在长期记忆中按语义与关键词检索相关条目，返回 [id] (kind, importance, score) 内容。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或问题' },
          k: { type: 'integer', description: '返回条数，默认 5', minimum: 1, maximum: 50 },
        },
        required: ['query'],
      },
      handler: async (args, ctx) => {
        const memory = requireMemory(ctx);
        if (typeof memory.searchMemories !== 'function') throw new Error('memory.searchMemories 不可用');
        const hits = await memory.searchMemories(args.query, { k: args.k ?? 5 });
        if (!Array.isArray(hits) || !hits.length) return '（未找到相关记忆）';
        return hits.map((m) => {
          const imp = typeof m.importance === 'number' ? m.importance.toFixed(2) : String(m.importance ?? '');
          const score = typeof m.score === 'number' ? m.score.toFixed(3) : String(m.score ?? '');
          return `[${m.id}] (${m.kind || 'fact'}, ${imp}, ${score}) ${m.content}`;
        }).join('\n');
      },
    },
    {
      name: 'memory_remember',
      description: '把一条长期事实、偏好或洞察写入记忆库（自动去重与关联）。',
      risk: 'write',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要记住的内容' },
          kind: { type: 'string', description: '记忆类型：fact / preference / profile / event / procedure / insight / document，默认 fact', enum: ['fact', 'preference', 'profile', 'event', 'procedure', 'insight', 'document'] },
          importance: { type: 'number', description: '重要程度 0–1，默认 0.5', minimum: 0, maximum: 1 },
        },
        required: ['content'],
      },
      handler: async (args, ctx) => {
        const memory = requireMemory(ctx);
        const mode = ctx?.config?.memory?.governance?.mode ?? 'proposal';
        const useProposal = mode !== 'off' && !ctx?.explicitRemember
          && typeof memory.proposeMemory === 'function';
        if (!useProposal && typeof memory.addMemory !== 'function') throw new Error('memory.addMemory 不可用');
        const payload = {
          content: args.content,
          kind: args.kind,
          importance: args.importance,
          source: 'agent',
        };
        const result = useProposal
          ? await memory.proposeMemory({ ...payload, confidence: args.importance ?? 0.6 })
          : await memory.addMemory(payload);
        return {
          id: result?.id ?? result?.memory?.id ?? null,
          action: result?.action ?? 'unknown',
          status: result?.status ?? result?.memory?.status ?? 'active',
        };
      },
    },
    {
      name: 'memory_forget',
      description: '按 ID 从记忆库中永久删除一条记忆。',
      risk: 'write',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要删除的记忆 ID' },
        },
        required: ['id'],
      },
      handler: async (args, ctx) => {
        const memory = requireMemory(ctx);
        if (typeof memory.deleteMemory !== 'function') throw new Error('memory.deleteMemory 不可用');
        const deleted = await memory.deleteMemory(args.id);
        return { id: args.id, found: Boolean(deleted), message: deleted ? '已删除该记忆' : '未找到该记忆' };
      },
    },
    {
      name: 'skill_list',
      description: '列出本地技能库中已安装的技能（名称、描述、标签、使用统计）。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {},
      },
      handler: async (args, ctx) => {
        const skills = ctx?.skills;
        if (!skills) return { skills: [], message: '技能库未启用' };
        const items = await skills.list();
        return { skills: items };
      },
    },
    {
      name: 'skill_load',
      description: '按名称加载一个本地技能的完整说明，然后按其中的步骤执行任务。',
      risk: 'read',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '技能名称' },
        },
        required: ['name'],
      },
      handler: async (args, ctx) => {
        const skills = ctx?.skills;
        if (!skills) throw new Error('技能库未启用');
        const skill = await skills.load(args.name);
        if (!skill) throw new Error(`技能不存在：${args.name}`);
        return skill;
      },
    },
    {
      name: 'profile_set',
      description: '设置或更新用户核心档案中的一项（值为空字符串时删除该键）。',
      risk: 'write',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: '档案键名，例如 "称呼"、"偏好语言"' },
          value: { type: 'string', description: '档案值；传空字符串表示删除' },
          importance: { type: 'number', description: '重要程度 0–1，默认 0.7', minimum: 0, maximum: 1 },
        },
        required: ['key', 'value'],
      },
      handler: async (args, ctx) => {
        const memory = requireMemory(ctx);
        if (typeof memory.setProfile !== 'function') throw new Error('memory.setProfile 不可用');
        const opts = args.importance === undefined ? undefined : { importance: args.importance };
        const entry = await memory.setProfile(args.key, args.value, opts);
        return {
          ok: true,
          key: args.key,
          action: args.value === '' ? 'deleted' : 'set',
          entry: entry ?? null,
        };
      },
    },
    {
      name: 'profile_get',
      description: '读取用户核心档案的全部条目（"键: 值" 格式）。',
      risk: 'read',
      parallelSafe: true,
      parameters: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        const memory = requireMemory(ctx);
        if (typeof memory.listProfile !== 'function') throw new Error('memory.listProfile 不可用');
        return formatProfile(await memory.listProfile());
      },
    },
    {
      name: 'ingest_path',
      description: '递归导入工作区内的文本类文件到长期记忆（分块约 1200 字符、重叠 150 字符），跳过隐藏文件与 node_modules/.git。',
      risk: 'write',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要导入的文件或目录路径（相对工作区）' },
          max_files: { type: 'integer', description: '最多处理的文件数，默认 200', minimum: 1, maximum: 2000 },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        abortIfNeeded(ctx?.signal);
        const memory = requireMemory(ctx);
        if (typeof memory.addMemory !== 'function') throw new Error('memory.addMemory 不可用');
        const { resolved, base, rel } = await resolveSafePath(args.path, ctx, defaults);
        const stat = await fs.stat(resolved);
        const maxFiles = Math.min(2000, Math.max(1, Number.isInteger(args.max_files) ? args.max_files : INGEST_DEFAULT_MAX_FILES));
        let filesToProcess = [];
        if (stat.isFile()) {
          filesToProcess = INGEST_EXTENSIONS.has(path.extname(resolved).toLowerCase()) ? [resolved] : [];
        } else if (stat.isDirectory()) {
          const collected = await collectIngestFiles(resolved, maxFiles, IGNORED_DIRS);
          filesToProcess = collected.files;
        } else {
          throw new Error(`"${rel}" 不是文件或目录`);
        }

        let files = 0;
        let chunks = 0;
        for (const file of filesToProcess) {
          abortIfNeeded(ctx?.signal);
          if (chunks >= INGEST_MAX_CHUNKS) break;
          const fileStat = await fs.stat(file);
          if (fileStat.size > INGEST_MAX_FILE_BYTES) continue;
          let content;
          try { content = await fs.readFile(file, 'utf8'); } catch { continue; }
          abortIfNeeded(ctx?.signal);
          if (!content.trim() || content.includes('\0')) continue;
          const fileRel = toPosix(path.relative(base, file));
          const tags = ['ingest', fileRel];
          files++;
          for (const chunk of chunkText(content.trim())) {
            abortIfNeeded(ctx?.signal);
            if (chunks >= INGEST_MAX_CHUNKS) break;
            await memory.addMemory({
              content: chunk,
              kind: 'document',
              source: 'ingest',
              tags,
              importance: 0.35,
              dedupe: true,
            });
            chunks++;
          }
        }
        abortIfNeeded(ctx?.signal);
        return { files, chunks, path: rel };
      },
    },
    {
      name: 'profile_patch',
      description: '按块批量更新用户核心档案：可一次设置多个键（set）并删除若干键（remove）。可选块：human / persona / active_task / general。',
      risk: 'write',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          block: { type: 'string', description: '档案块，默认沿用现有条目块或 human', enum: ['human', 'persona', 'active_task', 'general'] },
          set: { type: 'object', description: '要设置或更新的键值对，例如 {"称呼":"老板"}' },
          remove: { type: 'array', description: '要删除的键名数组', items: { type: 'string' } },
        },
      },
      handler: async (args, ctx) => {
        const memory = requireMemory(ctx);
        if (typeof memory.profilePatch !== 'function') throw new Error('memory.profilePatch 不可用');
        const payload = {};
        if (args.block !== undefined) payload.block = args.block;
        if (args.set !== undefined) payload.set = args.set;
        if (args.remove !== undefined) payload.remove = args.remove;
        return memory.profilePatch(payload);
      },
    },
    {
      name: 'job_output',
      description: '读取一个后台作业的当前状态与输出（jobId、status、exitCode、stdout、stderr、truncated、startedAt、endedAt）。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: '后台作业 ID（由 shell_exec run_in_background 或 job_list 返回）' },
        },
        required: ['job_id'],
      },
      handler: async (args, ctx) => {
        const manager = resolveJobManager(ctx);
        if (!manager || typeof manager.getOutput !== 'function') {
          throw new Error('后台作业不可用：未配置 JobManager');
        }
        const output = manager.getOutput(args.job_id);
        if (!output) throw new Error(`后台作业不存在: ${args.job_id}`);
        return output;
      },
    },
    {
      name: 'job_list',
      description: '列出当前所有后台作业（含状态、命令、工作目录、退出码与截断标记）。',
      risk: 'read',
      parallelSafe: true,
      parameters: {
        type: 'object',
        properties: {},
      },
      handler: async (_args, ctx) => {
        const manager = resolveJobManager(ctx);
        if (!manager || typeof manager.list !== 'function') return { jobs: [] };
        return { jobs: manager.list() };
      },
    },
    {
      name: 'job_kill',
      description: '终止一个后台作业及其整个进程树（exec 风险，按审批策略处理）。',
      risk: 'exec',
      parallelSafe: false,
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: '要终止的后台作业 ID' },
        },
        required: ['job_id'],
      },
      handler: async (args, ctx) => {
        const manager = resolveJobManager(ctx);
        if (!manager || typeof manager.kill !== 'function') {
          throw new Error('后台作业不可用：未配置 JobManager');
        }
        const result = manager.kill(args.job_id);
        if (!result) throw new Error(`后台作业不存在: ${args.job_id}`);
        return result;
      },
    },
  ];

  return tools;
}
