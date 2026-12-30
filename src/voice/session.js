/**
 * VoiceSession orchestrates a single voice turn:
 * transcribe (optional) -> chat -> synthesize (optional).
 *
 * Events emitted via `onEvent` (in order, deterministic):
 * - handleAudio: {type:'transcribing'} -> {type:'transcript', text}
 * - handleText:  (no transcribing/transcript)
 * - then: {type:'thinking', text} -> {type:'agent_event', event}*
 *         -> {type:'answer', text}
 *         -> if speak and answer non-empty:
 *            {type:'speaking', bytes} -> {type:'audio', bytes, mimeType}
 *         -> {type:'idle'}
 * Errors:
 * - transcribe failure: {type:'error', stage:'transcribe', message, code} then rethrow
 * - chat failure: {type:'error', stage:'chat', message, code} then rethrow
 * - TTS failure: {type:'error', stage:'tts', message, code} then return answer with audio:null
 * - cancellation: {type:'cancelled'} then throw Error code VOICE_CANCELLED (name AbortError)
 * - empty transcript: {type:'transcript', text:''} then {type:'idle'} and return
 *   {transcript:'', answer:'', audio:null, mimeType:null} without calling chat/speak.
 */
export class VoiceSession {
  constructor({ service, chat, onEvent = null, speak = true, language = null } = {}) {
    if (!service || typeof service.transcribe !== 'function' || typeof service.synthesize !== 'function') {
      throw new Error('VoiceSession requires a service with transcribe() and synthesize()');
    }
    if (typeof chat !== 'function') {
      throw new Error('VoiceSession requires a chat function');
    }
    this.service = service;
    this.chat = chat;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.speak = Boolean(speak);
    this.language = language;
    this.busy = false;
    this._abort = null;
  }

  get isBusy() {
    return this.busy;
  }

  isBusy() {
    return this.busy;
  }

  _emit(event) {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // Listener errors must not break the turn.
    }
  }

  cancel() {
    if (!this.busy || !this._abort) return false;
    this._abort.abort();
    return true;
  }

  async handleAudio({ audio, mimeType = 'audio/wav' } = {}) {
    if (this.busy) {
      const err = new Error('VoiceSession is busy');
      err.code = 'VOICE_BUSY';
      throw err;
    }
    const controller = new AbortController();
    this._abort = controller;
    this.busy = true;
    try {
      this._emit({ type: 'transcribing' });
      let result;
      try {
        result = await this.service.transcribe({ audio, mimeType });
      } catch (err) {
        this._emit({
          type: 'error',
          stage: 'transcribe',
          message: err.message,
          code: err.code,
        });
        throw err;
      }
      const transcript = result && typeof result.text === 'string' ? result.text : '';
      this._emit({ type: 'transcript', text: transcript });
      if (!transcript.trim()) {
        return { transcript: '', answer: '', audio: null, mimeType: null };
      }
      return await this._runTurn(transcript, controller);
    } finally {
      this.busy = false;
      this._abort = null;
      this._emit({ type: 'idle' });
    }
  }

  async handleText({ text, speak = this.speak } = {}) {
    if (this.busy) {
      const err = new Error('VoiceSession is busy');
      err.code = 'VOICE_BUSY';
      throw err;
    }
    if (typeof text !== 'string' || !text.trim()) {
      const err = new Error('text is required and must be a non-empty string');
      err.code = 'BAD_REQUEST';
      throw err;
    }
    const controller = new AbortController();
    this._abort = controller;
    this.busy = true;
    try {
      return await this._runTurn(text.trim(), controller, { speak });
    } finally {
      this.busy = false;
      this._abort = null;
      this._emit({ type: 'idle' });
    }
  }

  async _runTurn(transcript, controller, { speak = this.speak } = {}) {
    this._emit({ type: 'thinking', text: transcript });
    let answer;
    try {
      answer = await this.chat({
        text: transcript,
        signal: controller.signal,
        onEvent: (event) => this._emit({ type: 'agent_event', event }),
      });
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        this._emit({ type: 'cancelled' });
        const cancelled = new Error('Voice turn cancelled');
        cancelled.name = 'AbortError';
        cancelled.code = 'VOICE_CANCELLED';
        throw cancelled;
      }
      this._emit({
        type: 'error',
        stage: 'chat',
        message: err.message,
        code: err.code,
      });
      throw err;
    }
    if (controller.signal.aborted) {
      this._emit({ type: 'cancelled' });
      const cancelled = new Error('Voice turn cancelled');
      cancelled.name = 'AbortError';
      cancelled.code = 'VOICE_CANCELLED';
      throw cancelled;
    }
    const answerText = typeof answer === 'string' ? answer : String(answer ?? '');
    this._emit({ type: 'answer', text: answerText });

    if (!speak || !answerText.trim()) {
      return { transcript, answer: answerText, audio: null, mimeType: null };
    }

    try {
      const synth = await this.service.synthesize({ text: answerText });
      const audio = synth && synth.audio ? synth.audio : null;
      if (!audio || audio.length === 0) {
        throw new Error('synthesize returned no audio');
      }
      this._emit({ type: 'speaking', bytes: audio.length });
      this._emit({ type: 'audio', bytes: audio.length, mimeType: synth.mimeType || 'audio/wav' });
      return {
        transcript,
        answer: answerText,
        audio,
        mimeType: synth.mimeType || 'audio/wav',
      };
    } catch (err) {
      this._emit({
        type: 'error',
        stage: 'tts',
        message: err.message,
        code: err.code,
      });
      return { transcript, answer: answerText, audio: null, mimeType: null };
    }
  }
}
