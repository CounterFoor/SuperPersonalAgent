import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_VOICE_CONFIG = {
  enabled: false,
  language: 'zh',
  asr: {
    engine: 'whisper.cpp',
    binary: 'whisper-cli',
    model: '',
    ffmpeg: 'ffmpeg',
    timeoutMs: 120000,
  },
  tts: {
    engine: 'piper',
    binary: 'piper',
    model: '',
    voice: '',
    timeoutMs: 120000,
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = deepClone(val);
    return out;
  }
  return value;
}

function deepMerge(base, override) {
  const out = deepClone(base);
  if (!isPlainObject(override)) return out;
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], val);
    } else {
      out[key] = deepClone(val);
    }
  }
  return out;
}

export function normalizeVoiceConfig(config = {}) {
  const source = isPlainObject(config) ? config : {};
  const voice = isPlainObject(source.voice) ? source.voice : {};
  return deepMerge(DEFAULT_VOICE_CONFIG, voice);
}

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function stderrSnippet(stderr, max = 500) {
  if (stderr === undefined || stderr === null) return '';
  const text = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr);
  return text.slice(0, max);
}

function isEnoentError(err) {
  if (!err) return false;
  if (err.code === 'ENOENT') return true;
  if (err.spawnError && err.spawnError.code === 'ENOENT') return true;
  if (err.error && err.error.code === 'ENOENT') return true;
  const message = String(err.message || '');
  return message.includes('ENOENT');
}

function isSpawnErrorResult(result) {
  return Boolean(result && (result.spawnError || result.error));
}

function normalizeRunnerResult(result, bin) {
  if (!result || typeof result !== 'object') {
    return {
      stdout: '',
      stderr: `Runner returned no result for ${bin}`,
      code: -1,
      spawnError: makeError('ENOENT', `Runner returned no result for ${bin}`),
    };
  }
  const stdout = Buffer.isBuffer(result.stdout)
    ? result.stdout.toString('utf8')
    : result.stdout === undefined || result.stdout === null
      ? ''
      : String(result.stdout);
  let stderr = Buffer.isBuffer(result.stderr)
    ? result.stderr.toString('utf8')
    : result.stderr === undefined || result.stderr === null
      ? ''
      : String(result.stderr);
  const spawnError = result.spawnError || result.error || null;
  if (spawnError && !stderr) stderr = String(spawnError.message || spawnError);
  return {
    stdout,
    stderr,
    code: typeof result.code === 'number' ? result.code : -1,
    ...(spawnError ? { spawnError } : {}),
  };
}

const MAX_CAPTURE_BYTES = 5 * 1024 * 1024;

function defaultExecFile(bin, args, { input, timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, {
        env: env || process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ stdout: '', stderr: err.message, code: -1, spawnError: err });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const timer =
      typeof timeoutMs === 'number' && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, timeoutMs)
        : null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.on('data', (chunk) => {
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrBytes < MAX_CAPTURE_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on('error', (err) => {
      finish({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: err.message,
        code: -1,
        spawnError: err,
      });
    });

    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        stderr = `${stderr}${stderr ? '\n' : ''}Command timed out after ${timeoutMs}ms`.trim();
        finish({ stdout, stderr, code: -1 });
        return;
      }
      finish({ stdout, stderr, code: typeof code === 'number' ? code : -1 });
    });

    try {
      if (input !== undefined && input !== null) {
        child.stdin?.write(input);
      }
      child.stdin?.end();
    } catch (err) {
      finish({ stdout: '', stderr: err.message, code: -1, spawnError: err });
    }
  });
}

export function isExecutableAvailable(bin, env = process.env) {
  if (!bin || typeof bin !== 'string' || !bin.trim()) return false;
  const name = bin.trim();
  const hasSeparator = /[\\/]/.test(name) || path.isAbsolute(name);
  if (hasSeparator) {
    if (process.platform === 'win32') {
      try {
        return existsSync(name);
      } catch {
        return false;
      }
    }
    try {
      accessSync(name, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  const pathValue = env && typeof env.PATH === 'string' ? env.PATH : '';
  if (!pathValue) return false;
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const extensions =
    process.platform === 'win32'
      ? env && typeof env.PATHEXT === 'string' && env.PATHEXT.trim()
        ? env.PATHEXT.split(';').filter(Boolean)
        : ['.exe', '.cmd', '.bat', '.com']
      : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (process.platform === 'win32') {
        try {
          if (existsSync(candidate)) return true;
        } catch {
          // continue
        }
      } else {
        try {
          accessSync(candidate, fsConstants.X_OK);
          return true;
        } catch {
          // continue
        }
      }
    }
  }
  return false;
}

const MIME_EXTENSIONS = new Map([
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/wave', '.wav'],
  ['audio/webm', '.webm'],
  ['audio/ogg', '.ogg'],
  ['audio/x-ogg', '.ogg'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/m4a', '.m4a'],
  ['audio/x-m4a', '.m4a'],
]);

function extensionForMimeType(mimeType) {
  const normalized = String(mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return MIME_EXTENSIONS.get(normalized) || null;
}

export function createVoiceService({
  config = {},
  env = process.env,
  tmpDir = null,
  runner = null,
  fsImpl = null,
} = {}) {
  const fsp = fsImpl || fsPromises;
  let cfg;
  if (isPlainObject(config) && isPlainObject(config.voice)) {
    cfg = normalizeVoiceConfig(config);
  } else if (
    isPlainObject(config) &&
    ('enabled' in config || 'asr' in config || 'tts' in config || 'language' in config)
  ) {
    cfg = normalizeVoiceConfig({ voice: config });
  } else {
    cfg = normalizeVoiceConfig(config);
  }

  async function runCommand(bin, args, { input, timeoutMs } = {}) {
    if (typeof runner === 'function') {
      const result = await runner({ bin, args, input, timeoutMs });
      return normalizeRunnerResult(result, bin);
    }
    const result = await defaultExecFile(bin, args, { input, timeoutMs, env });
    return normalizeRunnerResult(result, bin);
  }

  function getConfig() {
    return deepClone(cfg);
  }

  function status() {
    const ttsBinary = cfg.tts.engine === 'say' && (!cfg.tts.binary || cfg.tts.binary === 'piper') ? 'say' : cfg.tts.binary;
    return {
      enabled: cfg.enabled,
      language: cfg.language,
      asr: {
        engine: cfg.asr.engine,
        binary: cfg.asr.binary,
        modelConfigured: Boolean(cfg.asr.model),
        binaryAvailable: isExecutableAvailable(cfg.asr.binary, env),
      },
      tts: {
        engine: cfg.tts.engine,
        binary: ttsBinary,
        modelConfigured: cfg.tts.engine === 'say' ? true : Boolean(cfg.tts.model),
        binaryAvailable: isExecutableAvailable(ttsBinary, env),
      },
    };
  }

  async function transcribe({ audio, mimeType = 'audio/wav' } = {}) {
    if (!Buffer.isBuffer(audio) && !(audio instanceof Uint8Array)) {
      throw makeError('BAD_REQUEST', 'audio is required and must be a Buffer or Uint8Array');
    }
    const buffer = Buffer.isBuffer(audio)
      ? audio
      : Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
    if (buffer.length === 0) {
      throw makeError('BAD_REQUEST', 'audio must not be empty');
    }
    const maxBytes = 25 * 1024 * 1024;
    if (buffer.length > maxBytes) {
      throw makeError('BAD_REQUEST', `audio exceeds maximum size of ${maxBytes} bytes`);
    }
    const ext = extensionForMimeType(mimeType);
    if (!ext) {
      throw makeError('UNSUPPORTED_AUDIO_MIME', `Unsupported audio mimeType: ${mimeType}`);
    }
    if (!cfg.asr.model) {
      throw makeError(
        'VOICE_MODEL_NOT_CONFIGURED',
        'voice.asr.model is not configured; set voice.asr.model to a whisper.cpp model path',
      );
    }
    if (cfg.asr.engine !== 'whisper.cpp') {
      throw makeError('UNSUPPORTED_VOICE_ENGINE', `Unsupported ASR engine: ${cfg.asr.engine}`);
    }

    const baseTmpDir = tmpDir || os.tmpdir();
    const tempDir = await fsp.mkdtemp(path.join(baseTmpDir, 'spa-voice-'));
    try {
      const inputPath = path.join(tempDir, `input${ext}`);
      await fsp.writeFile(inputPath, buffer);

      let wavPath = inputPath;
      if (ext !== '.wav') {
        const wavOut = path.join(tempDir, 'input.wav');
        const ffmpegArgs = ['-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-f', 'wav', wavOut];
        let ffmpegResult;
        try {
          ffmpegResult = await runCommand(cfg.asr.ffmpeg, ffmpegArgs, {
            timeoutMs: cfg.asr.timeoutMs,
          });
        } catch (err) {
          if (isEnoentError(err)) {
            throw makeError(
              'FFMPEG_NOT_FOUND',
              `ffmpeg not found (${cfg.asr.ffmpeg}); install ffmpeg and ensure it is on PATH`,
            );
          }
          throw makeError('FFMPEG_FAILED', `ffmpeg failed: ${String(err.message || err).slice(0, 500)}`);
        }
        if (isSpawnErrorResult(ffmpegResult) && isEnoentError(ffmpegResult.spawnError)) {
          throw makeError(
            'FFMPEG_NOT_FOUND',
            `ffmpeg not found (${cfg.asr.ffmpeg}); install ffmpeg and ensure it is on PATH`,
          );
        }
        if (isSpawnErrorResult(ffmpegResult)) {
          throw makeError(
            'FFMPEG_FAILED',
            `ffmpeg failed: ${stderrSnippet(ffmpegResult.stderr) || ffmpegResult.stderr || 'spawn error'}`,
          );
        }
        if (ffmpegResult.code !== 0) {
          throw makeError(
            'FFMPEG_FAILED',
            `ffmpeg failed with exit code ${ffmpegResult.code}: ${stderrSnippet(ffmpegResult.stderr)}`,
          );
        }
        wavPath = wavOut;
      }

      const outPrefix = path.join(tempDir, 'transcript');
      const whisperArgs = [
        '-m',
        cfg.asr.model,
        '-f',
        wavPath,
        '-l',
        cfg.language,
        '-otxt',
        '-of',
        outPrefix,
        '-np',
      ];
      let whisperResult;
      try {
        whisperResult = await runCommand(cfg.asr.binary, whisperArgs, {
          timeoutMs: cfg.asr.timeoutMs,
        });
      } catch (err) {
        throw makeError(
          'VOICE_TRANSCRIBE_FAILED',
          `whisper.cpp failed: ${String(err.message || err).slice(0, 500)}`,
        );
      }
      if (isSpawnErrorResult(whisperResult)) {
        throw makeError(
          'VOICE_TRANSCRIBE_FAILED',
          `whisper.cpp failed: ${stderrSnippet(whisperResult.stderr) || 'spawn error'}`,
        );
      }
      if (whisperResult.code !== 0) {
        throw makeError(
          'VOICE_TRANSCRIBE_FAILED',
          `whisper.cpp failed with exit code ${whisperResult.code}: ${stderrSnippet(whisperResult.stderr)}`,
        );
      }

      let raw;
      try {
        raw = await fsp.readFile(`${outPrefix}.txt`, 'utf8');
      } catch {
        throw makeError(
          'VOICE_TRANSCRIBE_FAILED',
          `whisper.cpp did not produce transcript file ${outPrefix}.txt; stdout: ${stderrSnippet(whisperResult.stdout)} stderr: ${stderrSnippet(whisperResult.stderr)}`,
        );
      }
      const text = String(raw).replace(/\s+/g, ' ').trim();
      return { text, provider: 'whisper.cpp', language: cfg.language };
    } finally {
      try {
        await fsp.rm(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }

  async function synthesize({ text } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw makeError('BAD_REQUEST', 'text is required and must be a non-empty string');
    }
    const trimmed = text.trim();
    if (trimmed.length > 20000) {
      throw makeError('BAD_REQUEST', 'text exceeds maximum length of 20000 characters');
    }
    if (cfg.tts.engine !== 'piper' && cfg.tts.engine !== 'say') {
      throw makeError('UNSUPPORTED_VOICE_ENGINE', `Unsupported TTS engine: ${cfg.tts.engine}`);
    }
    if (cfg.tts.engine === 'piper' && !cfg.tts.model) {
      throw makeError(
        'VOICE_MODEL_NOT_CONFIGURED',
        'voice.tts.model is not configured; set voice.tts.model to a piper voice model path',
      );
    }
    if (cfg.tts.engine === 'piper' && !cfg.tts.binary) {
      throw makeError('BAD_REQUEST', 'voice.tts.binary is not configured');
    }

    const baseTmpDir = tmpDir || os.tmpdir();
    const tempDir = await fsp.mkdtemp(path.join(baseTmpDir, 'spa-voice-'));
    try {
      const outPath = path.join(tempDir, 'output.wav');
      const isSay = cfg.tts.engine === 'say';
      const binary = isSay && (!cfg.tts.binary || cfg.tts.binary === 'piper') ? 'say' : cfg.tts.binary;
      const args = isSay
        ? ['-o', outPath, '--file-format=WAVE', '--data-format=LEI16@22050', ...(cfg.tts.voice ? ['-v', String(cfg.tts.voice)] : [])]
        : ['--model', cfg.tts.model, '--output_file', outPath, ...(cfg.tts.voice ? ['--speaker', String(cfg.tts.voice)] : [])];
      let result;
      try {
        result = await runCommand(binary, args, {
          input: trimmed,
          timeoutMs: cfg.tts.timeoutMs,
        });
      } catch (err) {
        throw makeError(
          'VOICE_SYNTHESIZE_FAILED',
          `${isSay ? 'say' : 'piper'} failed: ${String(err.message || err).slice(0, 500)}`,
        );
      }
      if (isSpawnErrorResult(result)) {
        throw makeError(
          'VOICE_SYNTHESIZE_FAILED',
          `${isSay ? 'say' : 'piper'} failed: ${stderrSnippet(result.stderr) || 'spawn error'}`,
        );
      }
      if (result.code !== 0) {
        throw makeError(
          'VOICE_SYNTHESIZE_FAILED',
          `${isSay ? 'say' : 'piper'} failed with exit code ${result.code}: ${stderrSnippet(result.stderr)}`,
        );
      }
      let audio;
      try {
        audio = await fsp.readFile(outPath);
      } catch {
        throw makeError(
          'VOICE_SYNTHESIZE_FAILED',
          `${isSay ? 'say' : 'piper'} did not produce output file ${outPath}; stdout: ${stderrSnippet(result.stdout)} stderr: ${stderrSnippet(result.stderr)}`,
        );
      }
      if (!audio || audio.length === 0) {
        throw makeError(
          'VOICE_SYNTHESIZE_FAILED',
          `${isSay ? 'say' : 'piper'} produced empty output file ${outPath}; stderr: ${stderrSnippet(result.stderr)}`,
        );
      }
      return { audio, mimeType: 'audio/wav', provider: isSay ? 'say' : 'piper', bytes: audio.length };
    } finally {
      try {
        await fsp.rm(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }

  return { getConfig, status, transcribe, synthesize };
}
