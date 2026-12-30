import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareSpeechText, prepareStreamingSpeechText } from '../src/web/voice.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('prepareSpeechText removes code fences, links and markdown noise', () => {
  const input = '# 标题\n\n这是 **重点**，详见 [文档](https://example.com/a)。\n\n```js\nconst secret = 1;\n```\n\n`inline` 内容保留。';
  const spoken = prepareSpeechText(input);
  assert.ok(spoken.includes('标题'));
  assert.ok(spoken.includes('这是 重点'));
  assert.ok(spoken.includes('详见 文档'));
  assert.ok(spoken.includes('inline 内容保留'));
  assert.ok(!spoken.includes('const secret'));
  assert.ok(!spoken.includes('https://example.com'));
  assert.ok(!spoken.includes('**'));
  assert.ok(!spoken.includes('```'));
});

test('prepareSpeechText caps long replies', () => {
  const spoken = prepareSpeechText('好'.repeat(5000));
  assert.equal(spoken.length, 1500);
});

test('prepareStreamingSpeechText hides unterminated code fences and keeps prose', () => {
  const streaming = prepareStreamingSpeechText('第一句已经说完。\n```js\nconst secret = 42;');
  assert.ok(streaming.includes('第一句已经说完'));
  assert.ok(!streaming.includes('const secret'));
  const closed = prepareStreamingSpeechText('说明如下。\n```js\nconst secret = 42;\n```\n结尾。');
  assert.ok(closed.includes('说明如下'));
  assert.ok(closed.includes('结尾'));
  assert.ok(!closed.includes('const secret'));
});

test('web UI exposes voice controls and wires voice lifecycle', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/web/index.html'), 'utf8');
  assert.ok(html.includes('id="btn-voice"'));
  assert.ok(html.includes('id="btn-voice-speak"'));
  assert.ok(html.includes('id="i-mic"'));
  assert.ok(html.includes('id="i-speaker"'));
  const app = fs.readFileSync(path.join(ROOT, 'src/web/app.js'), 'utf8');
  assert.ok(app.includes("from './voice.js'"));
  assert.ok(app.includes('createVoiceUi({ sendMessage, toast })'));
  assert.ok(app.includes('voiceUi?.onAssistantDone('));
  assert.ok(app.includes('voiceUi?.onAssistantDelta?.(state.run.text)'));
  assert.ok(app.includes('voiceUi?.onAssistantStart?.()'));
  assert.ok(app.includes('voiceUi?.stopSpeaking()'));
  const css = fs.readFileSync(path.join(ROOT, 'src/web/styles.css'), 'utf8');
  assert.ok(css.includes('.voice-btn'));
  assert.ok(css.includes('.voice-btn.is-recording'));
  const voice = fs.readFileSync(path.join(ROOT, 'src/web/voice.js'), 'utf8');
  assert.ok(voice.includes('/api/voice/status'));
  assert.ok(voice.includes('/api/voice/transcribe'));
  assert.ok(voice.includes('/api/voice/speak'));
  assert.ok(voice.includes('prepareStreamingSpeechText'));
  assert.ok(voice.includes('speechQueue'));
});
