/* SPA Web voice collaboration — push-to-talk STT and optional spoken replies.
 * Pure browser APIs, talks to the local /api/voice/* endpoints. */

const STORAGE_KEY = 'spa.voice.autoSpeak';
const MAX_RECORDING_MS = 60_000;
const MAX_SPEECH_CHARS = 1500;
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

function normalizeStatus(raw) {
  const stt = raw?.stt && typeof raw.stt === 'object' ? raw.stt : {};
  const tts = raw?.tts && typeof raw.tts === 'object' ? raw.tts : {};
  const enabled = raw?.enabled !== false;
  const fallbackAvailable = Boolean(raw?.available);
  return {
    enabled,
    stt: {
      available: Boolean(stt.available ?? raw?.sttAvailable ?? fallbackAvailable),
      reason: String(stt.reason || raw?.reason || (enabled ? '未检测到语音转文字引擎（whisper.cpp）' : '语音功能未启用')),
    },
    tts: {
      available: Boolean(tts.available ?? raw?.ttsAvailable ?? fallbackAvailable),
      reason: String(tts.reason || raw?.reason || (enabled ? '未检测到语音合成引擎（Piper）' : '语音功能未启用')),
    },
  };
}

/** Turn an assistant markdown reply into plain text that is pleasant to read aloud. */
export function prepareSpeechText(rawText) {
  return String(rawText ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^[ \t]*#{1,6}\s*/gm, '')
    .replace(/[*_~>#|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SPEECH_CHARS);
}

/** Like prepareSpeechText, but hides an unterminated ``` code fence while a reply is still streaming. */
export function prepareStreamingSpeechText(rawText) {
  let text = String(rawText ?? '');
  const fences = (text.match(/```/g) || []).length;
  if (fences % 2 === 1) {
    const idx = text.lastIndexOf('```');
    if (idx >= 0) text = text.slice(0, idx);
  }
  return prepareSpeechText(text);
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma === -1 ? '' : result.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('读取录音失败'));
    reader.readAsDataURL(blob);
  });
}

async function readError(res, fallback) {
  const text = await res.text().catch(() => '');
  try {
    const data = JSON.parse(text);
    return data?.error || data?.message || fallback;
  } catch {
    return (text && text.length < 200 ? text : '') || fallback;
  }
}

export function createVoiceUi({ sendMessage, toast, onSendStart } = {}) {
  const micBtn = document.getElementById('btn-voice');
  const speakBtn = document.getElementById('btn-voice-speak');

  let status = normalizeStatus({});
  let statusLoaded = false;
  let recording = false;
  let transcribing = false;
  let mediaRecorder = null;
  let mediaStream = null;
  let chunks = [];
  let recordTimer = null;
  let speakingAudio = null;
  let speakingUrl = null;
  let speakSeq = 0;
  let autoSpeak = true;
  let streamSpokenChars = 0;
  let streamText = '';
  const speechQueue = [];
  let queueRunning = false;

  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === '0') autoSpeak = false;
  } catch { /* storage may be unavailable */ }

  function renderButtons() {
    if (micBtn) {
      micBtn.classList.toggle('is-recording', recording);
      micBtn.classList.toggle('is-busy', transcribing);
      micBtn.classList.toggle('is-unavailable', !status.stt.available && !recording && !transcribing);
      micBtn.setAttribute('aria-pressed', recording ? 'true' : 'false');
      micBtn.disabled = transcribing;
      micBtn.setAttribute('aria-label', recording ? '正在录音，点击结束' : transcribing ? '正在转写' : '语音输入');
      micBtn.title = recording
        ? '点击结束录音并发送'
        : transcribing
          ? '正在转写…'
          : status.stt.available
            ? '语音输入：点击开始录音，再次点击结束并发送'
            : status.stt.reason || '语音输入不可用';
    }
    if (speakBtn) {
      const on = autoSpeak && status.tts.available;
      speakBtn.classList.toggle('is-on', on);
      speakBtn.classList.toggle('is-unavailable', !status.tts.available);
      speakBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      speakBtn.setAttribute('aria-label', on ? '自动朗读已开启' : '自动朗读已关闭');
      speakBtn.title = status.tts.available
        ? (autoSpeak ? '自动朗读回复：开（点击关闭）' : '自动朗读回复：关（点击开启）')
        : status.tts.reason || '语音朗读不可用';
    }
  }

  async function refreshStatus() {
    try {
      const res = await fetch('/api/voice/status', { headers: { Accept: 'application/json' } });
      if (!res.ok) {
        const reason = await readError(res, `语音状态不可用（HTTP ${res.status}）`);
        status = normalizeStatus({ enabled: false, reason });
      } else {
        status = normalizeStatus(await res.json());
      }
    } catch (err) {
      status = normalizeStatus({ enabled: false, reason: `无法连接语音服务：${err?.message || err}` });
    }
    statusLoaded = true;
    renderButtons();
    return status;
  }

  function stopSpeaking() {
    speakSeq++;
    speechQueue.length = 0;
    if (speakingAudio) {
      try { speakingAudio.pause(); } catch { /* ignore */ }
      speakingAudio = null;
    }
    if (speakingUrl) {
      URL.revokeObjectURL(speakingUrl);
      speakingUrl = null;
    }
  }

  function stopRecording() {
    if (!recording) return;
    recording = false;
    if (recordTimer) { clearTimeout(recordTimer); recordTimer = null; }
    try {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    } catch {
      cleanupStream();
      renderButtons();
    }
    renderButtons();
  }

  function cleanupStream() {
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      mediaStream = null;
    }
  }

  async function handleRecorderStop() {
    const recorder = mediaRecorder;
    const mimeType = recorder?.mimeType || chunks[0]?.type || 'audio/webm';
    const blob = new Blob(chunks, { type: mimeType });
    chunks = [];
    mediaRecorder = null;
    cleanupStream();
    if (blob.size < 128) {
      toast('没有录到有效声音，请再试一次', 'error');
      return;
    }
    transcribing = true;
    renderButtons();
    try {
      const base64 = await blobToBase64(blob);
      if (!base64) throw new Error('读取录音失败');
      const res = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ audio: base64, mimeType: blob.type || mimeType }),
      });
      if (!res.ok) throw new Error(await readError(res, `语音识别失败（HTTP ${res.status}）`));
      const data = await res.json();
      const text = String(data?.text || '').trim();
      if (!text) {
        toast('没有识别到语音内容', 'error');
        return;
      }
      onSendStart?.();
      sendMessage(text);
    } catch (err) {
      toast(`语音识别失败：${err?.message || err}`, 'error');
    } finally {
      transcribing = false;
      renderButtons();
    }
  }

  async function startRecording() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast('当前环境不支持录音（需要 MediaRecorder 与麦克风权限）', 'error');
      return;
    }
    stopSpeaking();
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      toast(`无法使用麦克风：${err?.message || err}`, 'error');
      return;
    }
    let mimeType = MIME_CANDIDATES.find((m) => {
      try { return MediaRecorder.isTypeSupported?.(m); } catch { return false; }
    }) || '';
    try {
      mediaRecorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);
    } catch (err) {
      cleanupStream();
      toast(`无法开始录音：${err?.message || err}`, 'error');
      return;
    }
    chunks = [];
    mediaRecorder.addEventListener('dataavailable', (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    });
    mediaRecorder.addEventListener('stop', () => { void handleRecorderStop(); }, { once: true });
    mediaRecorder.addEventListener('error', () => {
      recording = false;
      if (recordTimer) { clearTimeout(recordTimer); recordTimer = null; }
      cleanupStream();
      renderButtons();
      toast('录音过程中出错，请重试', 'error');
    });
    try {
      mediaRecorder.start();
    } catch (err) {
      cleanupStream();
      mediaRecorder = null;
      toast(`无法开始录音：${err?.message || err}`, 'error');
      return;
    }
    recording = true;
    renderButtons();
    toast('正在录音，再次点击麦克风结束并发送');
    recordTimer = setTimeout(() => {
      if (recording) stopRecording();
    }, MAX_RECORDING_MS);
  }

  async function speakImmediate(rawText) {
    const text = prepareSpeechText(rawText);
    if (!text) return;
    stopSpeaking();
    const seq = speakSeq;
    await speakChunk(text, seq);
  }

  async function speakChunk(text, seq) {
    if (!autoSpeak) return;
    if (!statusLoaded) await refreshStatus();
    if (!status.tts.available) return;
    try {
      const res = await fetch('/api/voice/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'audio/*' },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) throw new Error(await readError(res, `语音合成失败（HTTP ${res.status}）`));
      const blob = await res.blob();
      if (seq !== speakSeq) return;
      if (!blob.size) throw new Error('语音合成返回了空音频');
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      speakingUrl = url;
      speakingAudio = audio;
      await new Promise((resolve) => {
        let done = false;
        const finish = (failed = false) => {
          if (done) return;
          done = true;
          if (speakingAudio === audio) speakingAudio = null;
          if (speakingUrl === url) {
            URL.revokeObjectURL(url);
            speakingUrl = null;
          }
          if (failed && seq === speakSeq) toast('语音播放失败', 'error');
          resolve();
        };
        audio.addEventListener('ended', () => finish(false), { once: true });
        audio.addEventListener('error', () => finish(true), { once: true });
        audio.addEventListener('pause', () => finish(false), { once: true });
        if (seq !== speakSeq) { finish(false); return; }
        audio.play().catch(() => finish(true));
      });
    } catch (err) {
      if (seq === speakSeq) toast(`语音朗读失败：${err?.message || err}`, 'error');
    }
  }

  async function pumpSpeechQueue() {
    if (queueRunning) return;
    queueRunning = true;
    const seq = speakSeq;
    try {
      while (speechQueue.length && seq === speakSeq) {
        const next = speechQueue.shift();
        await speakChunk(next, seq);
      }
    } finally {
      queueRunning = false;
      if (speechQueue.length && seq === speakSeq) void pumpSpeechQueue();
    }
  }

  if (micBtn) {
    micBtn.addEventListener('click', async () => {
      if (transcribing) return;
      if (recording) {
        stopRecording();
        return;
      }
      if (!statusLoaded) await refreshStatus();
      if (!status.stt.available) {
        toast(status.stt.reason || '语音输入不可用', 'error');
        return;
      }
      await startRecording();
    });
  }
  if (speakBtn) {
    speakBtn.addEventListener('click', async () => {
      if (!statusLoaded) await refreshStatus();
      if (!status.tts.available) {
        toast(status.tts.reason || '语音朗读不可用', 'error');
        return;
      }
      autoSpeak = !autoSpeak;
      try { localStorage.setItem(STORAGE_KEY, autoSpeak ? '1' : '0'); } catch { /* ignore */ }
      if (!autoSpeak) stopSpeaking();
      renderButtons();
      toast(autoSpeak ? '已开启自动朗读回复' : '已关闭自动朗读回复');
    });
  }

  renderButtons();
  void refreshStatus();

  return {
    refreshStatus,
    stopSpeaking,
    stopRecording,
    onAssistantStart() {
      streamSpokenChars = 0;
      streamText = '';
      speechQueue.length = 0;
    },
    onAssistantDelta(rawText) {
      if (!autoSpeak || !rawText) return;
      streamText = String(rawText);
      const cleaned = prepareStreamingSpeechText(streamText);
      if (streamSpokenChars >= cleaned.length) return;
      const pending = cleaned.slice(streamSpokenChars);
      const boundary = Math.max(
        pending.lastIndexOf('。'), pending.lastIndexOf('！'), pending.lastIndexOf('？'),
        pending.lastIndexOf('!'), pending.lastIndexOf('?'), pending.lastIndexOf('\n'),
      );
      let take = '';
      if (boundary >= 0 && boundary + 1 >= 12) take = pending.slice(0, boundary + 1);
      else if (pending.length >= 160) take = pending.slice(0, 160);
      if (!take) return;
      streamSpokenChars += take.length;
      const speech = take.trim();
      if (speech) {
        speechQueue.push(speech);
        void pumpSpeechQueue();
      }
    },
    async onAssistantDone(text) {
      if (!autoSpeak) {
        streamSpokenChars = 0;
        streamText = '';
        return;
      }
      const cleaned = prepareSpeechText(text || streamText);
      const rest = cleaned.slice(streamSpokenChars).trim();
      streamSpokenChars = 0;
      streamText = '';
      if (rest) {
        speechQueue.push(rest);
        await pumpSpeechQueue();
      }
    },
    async speakText(text) {
      if (!autoSpeak) return;
      if (!text || !String(text).trim()) return;
      const full = String(text);
      // If streaming already spoke part of this reply, only speak the remainder.
      const cleaned = prepareSpeechText(full);
      if (streamSpokenChars > 0 && streamSpokenChars <= cleaned.length) {
        const rest = cleaned.slice(streamSpokenChars).trim();
        streamSpokenChars = 0;
        streamText = '';
        if (rest) {
          speechQueue.push(rest);
          await pumpSpeechQueue();
        }
        return;
      }
      await speakImmediate(full);
    },
    getStatus() { return status; },
  };
}
