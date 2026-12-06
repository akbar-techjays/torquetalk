// One Gemini Live session for one user's agent: audio in/out, transcripts, the tool-call loop, resumption and per-turn metrics.
import { EventEmitter } from 'node:events';
import { GoogleGenAI, Modality } from '@google/genai';

// Gemini Live paid-tier rates, USD per 1M tokens (Google AI pricing page, checked Dec 2026; override in .env).
// Every model turn re-bills the whole conversation as prompt tokens, so cost is counted from usageMetadata, not minutes.
const PRICE = {
  textIn: Number(process.env.PRICE_USD_PER_M_TEXT_IN || 0.75),
  audioIn: Number(process.env.PRICE_USD_PER_M_AUDIO_IN || 3),
  audioOut: Number(process.env.PRICE_USD_PER_M_AUDIO_OUT || 12),
  textOut: Number(process.env.PRICE_USD_PER_M_TEXT_OUT || 4.5), // thinking + text output
  inrPerUsd: Number(process.env.INR_PER_USD || 88),
};

// "Done", "saved", "mark aachu", "panniyachu", "ho gaya … kar diya" — the agent saying work is recorded.
const DONE_CLAIM = /\b(mark aachu|mark pann(i|it)?aachu|panniyachu|panniyaachu|save aachu|saved|update aachu|kar diya|ho gaya|done)\b/i;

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
    this.metrics = { turns: 0, toolCalls: 0, toolMs: [], audioInBytes: 0, audioOutBytes: 0, tokens: 0, usd: 0, startedAt: Date.now() };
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
      // Every model call re-bills the whole context, and old speech audio is most of the cost. The job sheet lives on
      // the server (tools read it fresh), so a short rolling window of recent talk is enough.
      contextWindowCompression: {
        triggerTokens: String(process.env.CONTEXT_TRIGGER_TOKENS || 4000),
        slidingWindow: { targetTokens: String(process.env.CONTEXT_TARGET_TOKENS || 2800) },
      },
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
    // Pure digital silence (noise suppression on phones, muted gaps) makes the recogniser hallucinate words
    // ("air filter, thermal piece…"). Replace it with very low room noise.
    let peak = 0;
    for (let i = 0; i + 1 < pcm16k.length; i += 2) { const v = Math.abs(pcm16k.readInt16LE(i)); if (v > peak) { peak = v; if (peak > 3) break; } }
    if (peak <= 3) {
      pcm16k = Buffer.alloc(pcm16k.length - (pcm16k.length % 2));
      for (let i = 0; i < pcm16k.length; i += 2) pcm16k.writeInt16LE(Math.round((Math.random() - 0.5) * 60), i);
    }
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

  /** System events (customer/manager decisions, briefings). Not counted as the user's yes. Their answer is spoken. */
  sendEvent(text) {
    if (!this.session) return;
    this.startTurn('event');
    this.turn.loud = true;
    this.session.sendRealtimeInput({ text: `EVENT: ${text}` });
  }

  /**
   * Hands-free mode: a turn is heard only if it ran a tool whose result must be spoken (finish read-back, a question,
   * an answer) or it answers an EVENT. Noting work, filling the form and small talk stay silent.
   */
  muted() { return this.agent.quiet && !this.turn?.loud; }

  /**
   * Transaction safety: if the agent told the mechanic something was done or saved in a turn where nothing was
   * proposed or saved, correct it at once instead of leaving a false "done" on the record.
   */
  checkClaim() {
    const said = (this.turn?.agentText || '').trim();
    if (!said || /\?\s*$/.test(said) || this.agent.role !== 'mechanic' || this.agent.quiet) return;
    const acted = this.turn.tools.length > 0; // any tool: job-sheet summaries say "done by Mani" legitimately
    if (!acted && DONE_CLAIM.test(said) && !/already|munnadiye|pehle/i.test(said)) {
      // The tool call can land just before or after the words; only correct when nothing ran around the claim.
      const t = Date.now();
      setTimeout(() => {
        if ((this.lastToolAt || 0) >= t - 4000 || !this.session) return;
        this.emit('claim', said);
        this.sendEvent(`You just told the mechanic it was done ("${said.slice(0, 80)}") but NOTHING was saved. Say "Sorry, innum save aagala" in their language and call propose_update for what they reported now.`);
      }, 1500);
    }
  }

  startTurn(kind) {
    if (!this.turn || this.turn.answered) this.turn = { kind, t0: Date.now(), answered: false, tools: [] };
    else if (kind === 'text') { this.turn.t0 = Date.now(); this.turn.lastUserAt = null; }
  }

  async onMessage(m) {
    if (m.setupComplete) this._ready?.();
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) this.handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) this.emit('status', { state: 'goaway', timeLeft: m.goAway.timeLeft });
    if (m.usageMetadata) this.addUsage(m.usageMetadata);

    const sc = m.serverContent;
    if (sc) {
      if (sc.inputTranscription?.text) {
        const event = this.agent.noteUserInput(sc.inputTranscription.text);
        if (event) this.sendEvent(event);
        this.startTurn('voice');
        this.turn.lastUserAt = Date.now();
        this.emit('transcript', { who: 'user', text: sc.inputTranscription.text });
      }
      if (sc.outputTranscription?.text) {
        if (!this.turn) this.startTurn('voice');
        this.turn.agentText = (this.turn.agentText || '') + sc.outputTranscription.text;
        if (this.muted()) this.turn.mutedText = (this.turn.mutedText || '') + sc.outputTranscription.text;
        else this.emit('transcript', { who: 'agent', text: sc.outputTranscription.text });
      }
      if (sc.interrupted) this.emit('interrupted');
      for (const part of sc.modelTurn?.parts || []) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/')) {
          const buf = Buffer.from(part.inlineData.data, 'base64');
          this.metrics.audioOutBytes += buf.length;
          if (!this.turn) this.startTurn('voice');
          if (this.muted()) { this.metrics.mutedBytes = (this.metrics.mutedBytes || 0) + buf.length; continue; }
          if (this.turn && !this.turn.answered) {
            this.turn.answered = true;
            this.turn.firstAudioMs = Date.now() - (this.turn.lastUserAt || this.turn.t0);
          }
          this.emit('audio', buf);
        }
      }
      if (sc.turnComplete) {
        // A tool call ends the model's turn before it speaks the result; keep timing until the spoken answer.
        const afterTool = this.turn && !this.turn.answered && this.turn.tools.length && !this.turn.waitedOnce;
        if (afterTool) this.turn.waitedOnce = true;
        else if (this.turn) {
          this.checkClaim();
          if (this.turn.mutedText) this.emit('muted', this.turn.mutedText);
          const missed = this.agent.missedAction?.(this.turn.tools);
          this.metrics.turns++;
          this.emit('turn', { serverFirstAudioMs: this.turn.firstAudioMs ?? null, tools: this.turn.tools, toolMs: this.turn.tools.reduce((s, t) => s + t.ms, 0) });
          this.turn = null;
          if (missed) this.sendEvent(missed);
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
        this.lastToolAt = Date.now();
        this.metrics.toolCalls++;
        this.metrics.toolMs.push(ms);
        this.turn?.tools.push({ name: fc.name, ms });
        if (this.turn && this.agent.isLoud?.(fc.name, result) !== false) this.turn.loud = true;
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

  addUsage(u) {
    const by = (list, mod) => (list || []).filter((d) => d.modality === mod).reduce((a, d) => a + (d.tokenCount || 0), 0);
    const audioIn = by(u.promptTokensDetails, 'AUDIO');
    const textIn = (u.promptTokenCount || 0) - audioIn;
    const audioOut = by(u.responseTokensDetails, 'AUDIO');
    const textOut = (u.responseTokenCount || 0) - audioOut + (u.thoughtsTokenCount || 0);
    this.metrics.tokens += u.totalTokenCount || 0;
    const c = (this.metrics.cost ??= { textIn: 0, audioIn: 0, audioOut: 0, textOut: 0, calls: 0 });
    c.textIn += textIn * PRICE.textIn / 1e6; c.audioIn += audioIn * PRICE.audioIn / 1e6; c.audioOut += audioOut * PRICE.audioOut / 1e6; c.textOut += textOut * PRICE.textOut / 1e6; c.calls++;
    this.metrics.usd += (textIn * PRICE.textIn + audioIn * PRICE.audioIn + audioOut * PRICE.audioOut + textOut * PRICE.textOut) / 1e6;
  }

  summary() {
    const minIn = this.metrics.audioInBytes / 32000 / 60;
    const minOut = this.metrics.audioOutBytes / 48000 / 60;
    const inr = this.metrics.usd * PRICE.inrPerUsd;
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
