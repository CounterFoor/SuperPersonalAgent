import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_VOICE_CONFIG,
  createVoiceService,
  isExecutableAvailable,
  normalizeVoiceConfig,
} from '../src/voice/index.js';
import { VoiceSession } from '../src/voice/session.js';

async function makeTmpDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spa-voice-test-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function voiceConfig(overrides = {}) {
  return {
    voice: {
      enabled: true,
      language: 'zh',
      asr: { model: '/models/ggml-base.bin', ...overrides.asr },
      tts: { model: '/models/zh.onnx', ...overrides.tts },
      ...overrides.root,
    },
  };
}

test('normalizeVoiceConfig merges defaults without mutating input', () => {
  const input = { voice: { enabled: true, asr: { model: '/m.bin' } } };
  const snapshot = JSON.parse(JSON.stringify(input));
  const cfg = normalizeVoiceConfig(input);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.language, 'zh');
  assert.equal(cfg.asr.engine, 'whisper.cpp');
  assert.equal(cfg.asr.binary, 'whisper-cli');
  assert.equal(cfg.asr.model, '/m.bin');
  assert.equal(cfg.asr.ffmpeg, 'ffmpeg');
  assert.equal(cfg.asr.timeoutMs, 120000);
  assert.equal(cfg.tts.engine, 'piper');
  assert.equal(cfg.tts.model, '');
  assert.deepEqual(input, snapshot);
  assert.deepEqual(normalizeVoiceConfig(), DEFAULT_VOICE_CONFIG);
  assert.equal(normalizeVoiceConfig({ voice: { asr: { engine: 'other' } } }).asr.engine, 'other');
});

test('status reports modelConfigured and binaryAvailable', async (t) => {
  const dir = await makeTmpDir(t);
  const binPath = path.join(dir, 'fake-whisper');
  await writeFile(binPath, '#!/bin/sh\n');
  await chmod(binPath, 0o755);
  const service = createVoiceService({
    config: voiceConfig({ asr: { binary: binPath }, tts: { binary: 'piper' } }),
    env: { PATH: '' },
  });
  const status = service.status();
  assert.equal(status.enabled, true);
  assert.equal(status.language, 'zh');
  assert.equal(status.asr.modelConfigured, true);
  assert.equal(status.asr.binaryAvailable, true);
  assert.equal(status.tts.modelConfigured, true);
  assert.equal(status.tts.binaryAvailable, false);
  assert.equal(isExecutableAvailable(binPath, { PATH: '' }), true);
  assert.equal(isExecutableAvailable('definitely-missing-binary-xyz', { PATH: '' }), false);
});

test('transcribe wav uses whisper runner and cleans temp dir', async (t) => {
  const dir = await makeTmpDir(t);
  let seenArgs = null;
  let seenInputPath = null;
  const runner = async ({ bin, args }) => {
    assert.equal(bin, 'whisper-cli');
    seenArgs = args;
    const prefix = args[args.indexOf('-of') + 1];
    seenInputPath = args[args.indexOf('-f') + 1];
    await writeFile(`${prefix}.txt`, '  hello   world\n\nagain  ');
    return { stdout: '', stderr: '', code: 0 };
  };
  const service = createVoiceService({
    config: voiceConfig(),
    tmpDir: dir,
    runner,
  });
  const result = await service.transcribe({ audio: Buffer.from('fake-wav'), mimeType: 'audio/wav' });
  assert.equal(result.text, 'hello world again');
  assert.equal(result.provider, 'whisper.cpp');
  assert.equal(result.language, 'zh');
  assert.equal(seenArgs[seenArgs.indexOf('-m') + 1], '/models/ggml-base.bin');
  assert.equal(seenArgs[seenArgs.indexOf('-l') + 1], 'zh');
  assert.ok(seenArgs.includes('-otxt'));
  assert.ok(seenArgs.includes('-np'));
  assert.equal(existsSync(seenInputPath), false);
  assert.deepEqual(await readFile(path.join(dir, 'placeholder'), 'utf8').catch(() => 'missing'), 'missing');
});

test('transcribe webm runs ffmpeg then whisper in order', async (t) => {
  const dir = await makeTmpDir(t);
  const calls = [];
  const runner = async ({ bin, args }) => {
    calls.push({ bin, args });
    if (bin === 'ffmpeg') {
      const out = args[args.length - 1];
      await writeFile(out, 'converted-wav');
      return { stdout: '', stderr: '', code: 0 };
    }
    const prefix = args[args.indexOf('-of') + 1];
    await writeFile(`${prefix}.txt`, 'converted transcript');
    return { stdout: '', stderr: '', code: 0 };
  };
  const service = createVoiceService({ config: voiceConfig(), tmpDir: dir, runner });
  const result = await service.transcribe({ audio: Buffer.from('webm-data'), mimeType: 'audio/webm' });
  assert.equal(result.text, 'converted transcript');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].bin, 'ffmpeg');
  assert.deepEqual(calls[0].args.slice(0, 2), ['-y', '-i']);
  assert.ok(calls[0].args.includes('-ar'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-ar') + 1], '16000');
  assert.equal(calls[0].args[calls[0].args.indexOf('-ac') + 1], '1');
  assert.equal(calls[0].args[calls[0].args.indexOf('-f') + 1], 'wav');
  assert.equal(calls[1].bin, 'whisper-cli');
  assert.ok(calls[1].args[calls[1].args.indexOf('-f') + 1].endsWith('.wav'));
});

test('transcribe errors: missing model, unknown engine, empty audio, nonzero, missing txt', async (t) => {
  const dir = await makeTmpDir(t);
  let calls = 0;
  const countingRunner = async () => {
    calls += 1;
    return { stdout: '', stderr: '', code: 0 };
  };
  const noModel = createVoiceService({
    config: { voice: { asr: { model: '' }, tts: { model: 'x' } } },
    tmpDir: dir,
    runner: countingRunner,
  });
  await assert.rejects(
    () => noModel.transcribe({ audio: Buffer.from('x') }),
    (err) => err.code === 'VOICE_MODEL_NOT_CONFIGURED',
  );
  assert.equal(calls, 0);

  const badEngine = createVoiceService({
    config: voiceConfig({ asr: { engine: 'other' } }),
    tmpDir: dir,
    runner: countingRunner,
  });
  await assert.rejects(
    () => badEngine.transcribe({ audio: Buffer.from('x') }),
    (err) => err.code === 'UNSUPPORTED_VOICE_ENGINE',
  );

  const service = createVoiceService({ config: voiceConfig(), tmpDir: dir, runner: countingRunner });
  await assert.rejects(() => service.transcribe({ audio: Buffer.alloc(0) }), (err) => err.code === 'BAD_REQUEST');
  await assert.rejects(
    () => service.transcribe({ audio: Buffer.from('x'), mimeType: 'audio/flac' }),
    (err) => err.code === 'UNSUPPORTED_AUDIO_MIME',
  );

  const failing = createVoiceService({
    config: voiceConfig(),
    tmpDir: dir,
    runner: async () => ({ stdout: '', stderr: 'boom stderr', code: 1 }),
  });
  await assert.rejects(
    () => failing.transcribe({ audio: Buffer.from('x') }),
    (err) => err.code === 'VOICE_TRANSCRIBE_FAILED' && err.message.includes('boom stderr'),
  );

  const missingTxt = createVoiceService({
    config: voiceConfig(),
    tmpDir: dir,
    runner: async () => ({ stdout: 'out', stderr: 'err', code: 0 }),
  });
  await assert.rejects(
    () => missingTxt.transcribe({ audio: Buffer.from('x') }),
    (err) => err.code === 'VOICE_TRANSCRIBE_FAILED',
  );
});

test('synthesize uses piper args, input, and cleans temp dir', async (t) => {
  const dir = await makeTmpDir(t);
  let seen = null;
  const runner = async ({ bin, args, input }) => {
    assert.equal(bin, 'piper');
    seen = { args, input };
    const out = args[args.indexOf('--output_file') + 1];
    await writeFile(out, Buffer.from('wav-bytes'));
    return { stdout: '', stderr: '', code: 0 };
  };
  const service = createVoiceService({
    config: voiceConfig({ tts: { voice: '2' } }),
    tmpDir: dir,
    runner,
  });
  const result = await service.synthesize({ text: '  hello there  ' });
  assert.equal(result.mimeType, 'audio/wav');
  assert.equal(result.provider, 'piper');
  assert.equal(result.bytes, 9);
  assert.equal(result.audio.toString(), 'wav-bytes');
  assert.equal(seen.input, 'hello there');
  assert.equal(seen.args[seen.args.indexOf('--model') + 1], '/models/zh.onnx');
  assert.equal(seen.args[seen.args.indexOf('--speaker') + 1], '2');
  assert.equal(existsSync(seen.args[seen.args.indexOf('--output_file') + 1]), false);
});

test('synthesize supports the macOS say engine with WAV output', async (t) => {
  const dir = await makeTmpDir(t);
  let seen = null;
  const runner = async ({ bin, args, input }) => {
    seen = { bin, args, input };
    const out = args[args.indexOf('-o') + 1];
    await writeFile(out, Buffer.from('RIFF-wav'));
    return { stdout: '', stderr: '', code: 0 };
  };
  const service = createVoiceService({
    config: { voice: { tts: { engine: 'say', binary: 'say', voice: 'Tingting', model: '' } } },
    tmpDir: dir,
    runner,
  });
  const result = await service.synthesize({ text: '你好' });
  assert.equal(result.provider, 'say');
  assert.equal(result.mimeType, 'audio/wav');
  assert.equal(seen.bin, 'say');
  assert.equal(seen.input, '你好');
  assert.ok(seen.args.includes('--file-format=WAVE'));
  assert.equal(seen.args[seen.args.indexOf('-v') + 1], 'Tingting');
  const status = service.status();
  assert.equal(status.tts.engine, 'say');
  assert.equal(status.tts.modelConfigured, true);
});

test('real macOS say synthesis produces playable WAV audio', { skip: !existsSync('/usr/bin/say') }, async (t) => {
  const dir = await makeTmpDir(t);
  const service = createVoiceService({
    config: { voice: { tts: { engine: 'say', binary: '/usr/bin/say', model: '' } } },
    tmpDir: dir,
  });
  const result = await service.synthesize({ text: '你好，这是语音合成测试。' });
  assert.equal(result.provider, 'say');
  assert.equal(result.mimeType, 'audio/wav');
  assert.ok(result.bytes > 1000);
  assert.equal(result.audio.subarray(0, 4).toString(), 'RIFF');
});

test('synthesize errors: missing model, bad text, piper failure', async (t) => {
  const dir = await makeTmpDir(t);
  const noModel = createVoiceService({
    config: { voice: { tts: { model: '' } } },
    tmpDir: dir,
    runner: async () => ({ stdout: '', stderr: '', code: 0 }),
  });
  await assert.rejects(
    () => noModel.synthesize({ text: 'hi' }),
    (err) => err.code === 'VOICE_MODEL_NOT_CONFIGURED',
  );
  const service = createVoiceService({
    config: voiceConfig(),
    tmpDir: dir,
    runner: async () => ({ stdout: '', stderr: 'piper boom', code: 2 }),
  });
  await assert.rejects(
    () => service.synthesize({ text: 'hi' }),
    (err) => err.code === 'VOICE_SYNTHESIZE_FAILED' && err.message.includes('piper boom'),
  );
  await assert.rejects(() => service.synthesize({ text: '   ' }), (err) => err.code === 'BAD_REQUEST');
});

function fakeService({ transcript = 'hello', synthError = null } = {}) {
  const calls = { transcribe: 0, synthesize: 0 };
  return {
    calls,
    async transcribe() {
      calls.transcribe += 1;
      return { text: transcript, provider: 'whisper.cpp', language: 'zh' };
    },
    async synthesize({ text }) {
      calls.synthesize += 1;
      if (synthError) throw synthError;
      return { audio: Buffer.from(`audio:${text}`), mimeType: 'audio/wav', provider: 'piper', bytes: 0 };
    },
  };
}

test('VoiceSession handleText emits ordered events and returns audio', async () => {
  const events = [];
  const service = fakeService();
  const chat = async ({ text, onEvent }) => {
    onEvent({ type: 'progress', value: 1 });
    return `answer:${text}`;
  };
  const session = new VoiceSession({ service, chat, onEvent: (e) => events.push(e) });
  const result = await session.handleText({ text: 'hi' });
  assert.equal(result.transcript, 'hi');
  assert.equal(result.answer, 'answer:hi');
  assert.equal(result.mimeType, 'audio/wav');
  assert.ok(Buffer.isBuffer(result.audio));
  assert.deepEqual(
    events.map((e) => e.type),
    ['thinking', 'agent_event', 'answer', 'speaking', 'audio', 'idle'],
  );
  assert.equal(session.busy, false);
});

test('VoiceSession handleAudio emits transcribing/transcript and skips chat on empty transcript', async () => {
  const events = [];
  const service = fakeService({ transcript: 'spoken' });
  const session = new VoiceSession({
    service,
    chat: async ({ text }) => `reply:${text}`,
    onEvent: (e) => events.push(e),
  });
  const result = await session.handleAudio({ audio: Buffer.from('x') });
  assert.equal(result.transcript, 'spoken');
  assert.equal(result.answer, 'reply:spoken');
  assert.deepEqual(
    events.map((e) => e.type),
    ['transcribing', 'transcript', 'thinking', 'answer', 'speaking', 'audio', 'idle'],
  );

  const emptyEvents = [];
  const emptyService = fakeService({ transcript: '' });
  let chatCalls = 0;
  const emptySession = new VoiceSession({
    service: emptyService,
    chat: async () => {
      chatCalls += 1;
      return 'nope';
    },
    onEvent: (e) => emptyEvents.push(e),
  });
  const emptyResult = await emptySession.handleAudio({ audio: Buffer.from('x') });
  assert.deepEqual(emptyResult, { transcript: '', answer: '', audio: null, mimeType: null });
  assert.equal(chatCalls, 0);
  assert.deepEqual(emptyEvents.map((e) => e.type), ['transcribing', 'transcript', 'idle']);
});

test('VoiceSession busy rejects concurrent turns and cancel aborts', async () => {
  const service = fakeService();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chat = async ({ signal }) => {
    await gate;
    if (signal.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    return 'done';
  };
  const events = [];
  const session = new VoiceSession({ service, chat, onEvent: (e) => events.push(e) });
  const first = session.handleText({ text: 'one' });
  await assert.rejects(() => session.handleText({ text: 'two' }), (err) => err.code === 'VOICE_BUSY');
  assert.equal(session.cancel(), true);
  release();
  await assert.rejects(() => first, (err) => err.code === 'VOICE_CANCELLED' && err.name === 'AbortError');
  assert.ok(events.some((e) => e.type === 'cancelled'));
  assert.equal(session.busy, false);
});

test('VoiceSession TTS failure returns answer with audio null', async () => {
  const events = [];
  const service = fakeService({ synthError: new Error('tts down') });
  const session = new VoiceSession({
    service,
    chat: async () => 'the answer',
    onEvent: (e) => events.push(e),
  });
  const result = await session.handleText({ text: 'q' });
  assert.equal(result.answer, 'the answer');
  assert.equal(result.audio, null);
  assert.equal(result.mimeType, null);
  assert.ok(events.some((e) => e.type === 'error' && e.stage === 'tts'));
});
