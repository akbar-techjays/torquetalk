// One Gemini Live session for one user's agent: audio in/out, transcripts, the tool-call loop, resumption and per-turn metrics.
import { EventEmitter } from 'node:events';
import { GoogleGenAI, Modality } from '@google/genai';

const PRICE = {
  usdPerMinIn: Number(process.env.PRICE_USD_PER_MIN_IN || 0.005),
  usdPerMinOut: Number(process.env.PRICE_USD_PER_MIN_OUT || 0.018),
  inrPerUsd: Number(process.env.INR_PER_USD || 88),
};

export class LiveSession extends EventEmitter {
  constructor(agent, { apiKey, model, voice, onlyAudio = true } = {}) {
    super();
    this.agent = agent;
    this.ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: process.env.GEMINI_API_VERSION || 'v1alpha' } });
    this.model = model;
    this.voice = voice;
    this.session = null;
    this.handle = null;
    this.closedByUser = false;
    this.retries = 0;
    this.metrics = { turns: 0, toolCalls: 0, toolMs: [], audioInBytes: 0, audioOutBytes: 0, tokens: 0, startedAt: Date.now() };
    this.turn = null;
    this.onlyAudio = onlyAudio;
  }

  config() {
    const cfg = {
      responseModalities: [Modality.AUDIO],
      systemInstruction: this.agent.systemInstruction(),
      tools: [{ functionDeclarations: this.agent.declarations }],
      inputAudioTranscription: { customVocabulary: this.agent.vocabulary() },
      outputAudioTranscription: {},
      sessionResumption: this.handle ? { handle: this.handle } : {},
      contextWindowCompression: { slidingWindow: {} },
      realtimeInputConfig: {
        automaticActivityDetection: { silenceDurationMs: Number(process.env.VAD_SILENCE_MS || 450), prefixPaddingMs: 100 },
      },
    };
    if (this.voice) cfg.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } };
    return cfg;
  }

  async connect() {
    this.emit('status', { state: 'connecting' });
    const t0 = Date.now();
    // Anything sent before the server's setupComplete is dropped, so connect() resolves only once the session is ready.
    let ready;
    this.ready = new Promise((r) => { ready = r; });
    this._ready = ready;
    this.session = await this.ai.live.connect({
      model: this.model,
      config: this.config(),
      callbacks: {
        onopen: () => {},
        onmessage: (m) => this.onMessage(m).catch((e) => this.emit('error', e)),
        onerror: (e) => this.emit('status', { state: 'error', error: e?.message || String(e?.error || e) }),
        onclose: (e) => this.onClose(e),
      },
    });
    await Promise.race([this.ready, new Promise((r) => setTimeout(r, 5000))]);
    this.everConnected = true;
    this.emit('status', { state: 'connected', model: this.model, ms: Date.now() - t0 });
    this.retries = 0;
  }

  onClose(e) {
    const reason = e?.reason || '';
    this.session = null;
    if (this.closedByUser || !this.everConnected) { this.emit('status', { state: 'closed', reason }); return; }
    if (this.retries < 4) {
      this.retries++;
      this.emit('status', { state: 'reconnecting', reason });
      setTimeout(() => this.connect().catch((err) => this.emit('status', { state: 'error', error: err.message })), 300 * this.retries);
    } else {
      this.emit('status', { state: 'error', error: `closed: ${reason}` });
    }
  }

  close() {
    this.closedByUser = true;
    try { this.session?.close(); } catch { /* already closed */ }
  }

  get open() { return !!this.session; }

  sendAudio(pcm16k) {
    if (!this.session) return;
    this.metrics.audioInBytes += pcm16k.length;
    this.session.sendRealtimeInput({ audio: { data: pcm16k.toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
  }

  /** Push-to-talk release: tell Gemini the mic stream paused so it answers without waiting for silence. */
  endAudio() {
    this.session?.sendRealtimeInput({ audioStreamEnd: true });
  }

  /** Typed chat input counts as the user speaking. */
  sendText(text) {
    if (!this.session || !text) return;
    const event = this.agent.noteUserInput(text);
    this.startTurn('text');
    this.emit('transcript', { who: 'user', text, final: true });
    this.session.sendRealtimeInput({ text: event ? `${text}\nEVENT: ${event}` : text });
  }

  /** System events (customer/manager decisions). Not counted as the mechanic's yes. */
  sendEvent(text) {
    if (!this.session) return;
    this.session.sendRealtimeInput({ text: `EVENT: ${text}` });
  }

  startTurn(kind) {
    if (!this.turn || this.turn.answered) this.turn = { kind, t0: Date.now(), answered: false, tools: [] };
  }

  async onMessage(m) {
    if (m.setupComplete) this._ready?.();
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) this.handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) this.emit('status', { state: 'goaway', timeLeft: m.goAway.timeLeft });
    if (m.usageMetadata?.totalTokenCount) this.metrics.tokens += m.usageMetadata.totalTokenCount;

    const sc = m.serverContent;
    if (sc) {
      if (sc.inputTranscription?.text) {
        const event = this.agent.noteUserInput(sc.inputTranscription.text);
        if (event) this.sendEvent(event);
        this.startTurn('voice');
        this.turn.lastUserAt = Date.now();
        this.emit('transcript', { who: 'user', text: sc.inputTranscription.text });
      }
      if (sc.outputTranscription?.text) this.emit('transcript', { who: 'agent', text: sc.outputTranscription.text });
      if (sc.interrupted) this.emit('interrupted');
      for (const part of sc.modelTurn?.parts || []) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/')) {
          const buf = Buffer.from(part.inlineData.data, 'base64');
          this.metrics.audioOutBytes += buf.length;
          if (this.turn && !this.turn.answered) {
            this.turn.answered = true;
            this.turn.firstAudioMs = Date.now() - (this.turn.lastUserAt || this.turn.t0);
          }
          this.emit('audio', buf);
        }
      }
      if (sc.turnComplete) {
        if (this.turn) {
          this.metrics.turns++;
          this.emit('turn', { serverFirstAudioMs: this.turn.firstAudioMs ?? null, tools: this.turn.tools, toolMs: this.turn.tools.reduce((s, t) => s + t.ms, 0) });
          this.turn = null;
        }
        this.emit('metrics', this.summary());
      }
    }

    if (m.toolCall?.functionCalls?.length) {
      if (!this.turn) this.startTurn('voice');
      const responses = [];
      for (const fc of m.toolCall.functionCalls) {
        if (this.agent.isConfirm(fc.name)) await this.waitForUserAnswer(fc.args?.pending_id);
        const t0 = Date.now();
        let result;
        try { result = this.agent.run(fc.name, fc.args || {}); } catch (e) { result = { ok: false, error: e.message }; }
        const ms = Date.now() - t0;
        this.metrics.toolCalls++;
        this.metrics.toolMs.push(ms);
        this.turn?.tools.push({ name: fc.name, ms });
        this.emit('tool', { name: fc.name, args: fc.args, result, ms });
        responses.push({ id: fc.id, name: fc.name, response: { output: result } });
      }
      this.session?.sendToolResponse({ functionResponses: responses });
    }
  }

  /** Input transcription can arrive slightly after the model decides to confirm; give it a moment before the gate rejects. */
  async waitForUserAnswer(pendingId) {
    const createdAt = this.agent.pendingCreatedAt(pendingId);
    if (!createdAt) return;
    const until = Date.now() + 1500;
    while (this.agent.lastUserInputAt <= createdAt && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  }

  summary() {
    const minIn = this.metrics.audioInBytes / 32000 / 60;
    const minOut = this.metrics.audioOutBytes / 48000 / 60;
    const inr = (minIn * PRICE.usdPerMinIn + minOut * PRICE.usdPerMinOut) * PRICE.inrPerUsd;
    const toolMs = this.metrics.toolMs;
    return {
      turns: this.metrics.turns,
      toolCalls: this.metrics.toolCalls,
      avgToolMs: toolMs.length ? Math.round(toolMs.reduce((a, b) => a + b, 0) / toolMs.length) : 0,
      audioInMin: Number(minIn.toFixed(2)),
      audioOutMin: Number(minOut.toFixed(2)),
      costInr: Number(inr.toFixed(2)),
      tokens: this.metrics.tokens,
    };
  }
}
