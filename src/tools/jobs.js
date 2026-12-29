/**
 * Background job manager (zero dependencies).
 *
 * Each job runs inside its own shell child. POSIX children get their own
 * process group; Windows children are terminated with `taskkill /T /F` so the
 * whole tree goes away. Output is bounded and snapshots are JSON-safe.
 */
import { spawn, spawnSync } from 'node:child_process';

const DEFAULT_MAX_JOBS = 16;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_RETENTION_MS = 3600 * 1000;

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function nonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Kill a child and its descendants. Never throws. */
function killProcessTree(child, pid) {
  const targetPid = pid ?? child?.pid;
  if (!targetPid) return;
  if (process.platform === 'win32') {
    // taskkill walks the tree while the parent pid is still alive; retry once
    // in case the tree is still materialising or the first call raced exit.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        spawnSync('taskkill', ['/PID', String(targetPid), '/T', '/F'], {
          windowsHide: true,
          timeout: 5000,
          stdio: 'ignore',
        });
      } catch { /* taskkill unavailable or process already gone */ }
      if (!child || child.exitCode !== null || child.signalCode !== null) break;
    }
    try { child?.kill?.('SIGKILL'); } catch { /* already exited */ }
  } else {
    try {
      process.kill(-targetPid, 'SIGKILL');
    } catch {
      try { process.kill(targetPid, 'SIGKILL'); } catch { /* already exited */ }
      try { child?.kill?.('SIGKILL'); } catch { /* already exited */ }
    }
  }
}

function outputSnapshot(job) {
  return {
    jobId: job.jobId,
    status: job.status,
    exitCode: job.exitCode,
    stdout: job.stdout,
    stderr: job.stderr,
    truncated: job.truncated,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
  };
}

function listSnapshot(job) {
  return {
    ...outputSnapshot(job),
    command: job.command,
    cwd: job.cwd,
    pid: job.pid,
    ownerSessionId: job.ownerSessionId,
    timedOut: job.timedOut,
  };
}

export class JobManager {
  constructor({ maxJobs = DEFAULT_MAX_JOBS, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, retentionMs = DEFAULT_RETENTION_MS, spawnImpl } = {}) {
    this.maxJobs = positiveInt(maxJobs, DEFAULT_MAX_JOBS);
    this.maxOutputBytes = positiveInt(maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
    this.retentionMs = nonNegativeInt(retentionMs, DEFAULT_RETENTION_MS);
    this.spawnImpl = typeof spawnImpl === 'function' ? spawnImpl : spawn;
    this.jobs = new Map();
    this._seq = 0;
  }

  /** Start a background shell command. Returns { jobId, status: 'running', pid }. */
  create({ command, cwd, timeoutMs, ownerSessionId } = {}) {
    if (typeof command !== 'string' || !command.trim()) {
      throw new Error('后台作业缺少 command');
    }
    const workingDir = cwd || process.cwd();
    this._pruneExpired();

    let running = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running') running++;
    }
    if (running >= this.maxJobs) {
      throw new Error(`后台作业数量已达上限（${this.maxJobs}）`);
    }

    const isWin = process.platform === 'win32';
    const shell = isWin ? 'powershell.exe' : '/bin/sh';
    const shellArgs = isWin
      ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
      : ['-lc', command];

    const jobId = `job-${++this._seq}-${Date.now().toString(36)}`;
    const startedAtMs = Date.now();
    const job = {
      jobId,
      command,
      cwd: workingDir,
      ownerSessionId: typeof ownerSessionId === 'string' && ownerSessionId ? ownerSessionId : null,
      status: 'running',
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      truncated: false,
      _bytes: 0,
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      endedAt: null,
      endedAtMs: null,
      pid: null,
      child: null,
      timer: null,
    };

    let child;
    try {
      child = this.spawnImpl(shell, shellArgs, {
        cwd: workingDir,
        detached: !isWin,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (err) {
      throw new Error(`后台作业启动失败: ${err?.message || String(err)}`);
    }
    job.child = child || null;
    job.pid = child?.pid ?? null;
    this.jobs.set(jobId, job);

    let settled = false;
    const finalize = (status, exitCode, signal) => {
      if (settled) return;
      settled = true;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      if (job.status !== 'killed') job.status = status;
      if (job.exitCode === null && typeof exitCode === 'number') job.exitCode = exitCode;
      if (signal !== undefined && signal !== null) job.signal = signal;
      if (!job.endedAt) {
        job.endedAtMs = Date.now();
        job.endedAt = new Date(job.endedAtMs).toISOString();
      }
    };

    const append = (streamName, chunk) => {
      if (chunk === undefined || chunk === null) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length === 0) return;
      const remaining = this.maxOutputBytes - job._bytes;
      if (remaining <= 0) {
        job.truncated = true;
        return;
      }
      const take = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      if (buf.length > remaining) job.truncated = true;
      job._bytes += take.length;
      const text = take.toString('utf8');
      if (streamName === 'stdout') job.stdout += text;
      else job.stderr += text;
    };

    if (child?.stdout?.on) child.stdout.on('data', (chunk) => append('stdout', chunk));
    if (child?.stderr?.on) child.stderr.on('data', (chunk) => append('stderr', chunk));

    if (child && typeof child.on === 'function') {
      child.on('error', (err) => {
        append('stderr', `\n[后台作业错误] ${err?.message || String(err)}`);
        finalize('failed', null, null);
      });
      child.on('close', (code, signal) => {
        const status = job.status === 'killed'
          ? 'killed'
          : (code === 0 ? 'completed' : 'failed');
        finalize(status, typeof code === 'number' ? code : null, signal ?? null);
      });
    }

    const timeout = Number(timeoutMs);
    if (Number.isFinite(timeout) && timeout > 0) {
      job.timer = setTimeout(() => {
        if (job.status !== 'running') return;
        job.timedOut = true;
        job.status = 'killed';
        if (!job.endedAt) {
          job.endedAtMs = Date.now();
          job.endedAt = new Date(job.endedAtMs).toISOString();
        }
        killProcessTree(job.child, job.pid);
      }, Math.floor(timeout));
      job.timer.unref?.();
    }

    return { jobId, status: 'running', pid: job.pid };
  }

  /** Return the output snapshot for one job, or null when unknown. */
  getOutput(jobId) {
    const job = this.jobs.get(jobId);
    return job ? outputSnapshot(job) : null;
  }

  /** List all retained jobs (JSON-safe snapshots). */
  list() {
    this._pruneExpired();
    return [...this.jobs.values()].map(listSnapshot);
  }

  /** Kill the job's process tree; returns the snapshot (or null when unknown). */
  kill(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (job.status === 'running') {
      job.status = 'killed';
      if (!job.endedAt) {
        job.endedAtMs = Date.now();
        job.endedAt = new Date(job.endedAtMs).toISOString();
      }
      killProcessTree(job.child, job.pid);
    }
    return outputSnapshot(job);
  }

  /** Remove expired finished jobs and clear their timers. Running jobs are stopped too. */
  cleanup() {
    const killed = [];
    for (const [jobId, job] of [...this.jobs.entries()]) {
      if (job.status === 'running') {
        this.kill(jobId);
        killed.push(jobId);
      }
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
    }
    const removed = this._pruneExpired();
    return { killed, removed };
  }

  /** Stop every job and drop all records (server shutdown path). */
  stop() {
    const result = this.cleanup();
    this.jobs.clear();
    return result;
  }

  close() {
    return this.stop();
  }

  _pruneExpired(now = Date.now()) {
    const expired = [];
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.status === 'running') continue;
      if (job.endedAtMs === null) continue;
      if (now - job.endedAtMs >= this.retentionMs) {
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = null;
        }
        this.jobs.delete(jobId);
        expired.push(jobId);
      }
    }
    return expired;
  }
}

export default JobManager;
