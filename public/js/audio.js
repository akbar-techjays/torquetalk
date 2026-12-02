// Mic capture (16 kHz PCM16 out) and agent playback (24 kHz PCM16 in), with barge-in flush and a perceived-latency meter.

export class AudioIO extends EventTarget {
  constructor({ onChunk }) {
    super();
    this.onChunk = onChunk;
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.sources = new Set();
    this.playEnd = 0;          // ctx time when queued playback ends
    this.lastVoiceAt = 0;      // wall clock of last detected mechanic speech
    this.noiseFloor = 0.01;
    this.mode = 'handsfree';   // 'handsfree' | 'ptt'
    this.pttDown = false;
    this.halfDuplex = false;   // mute mic while the agent speaks (very loud bays)
    this.awaitingReply = false;
    this.replyMarkAt = 0;
    this.level = 0;
  }

  async start() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await this.ctx.resume();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    await this.ctx.audioWorklet.addModule('/js/capture-worklet.js');
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'capture-processor');
    this.node.port.onmessage = (e) => this.onCapture(e.data);
    src.connect(this.node);
    // Keep the graph pulling audio without sending the mic to the speaker.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute).connect(this.ctx.destination);
  }

  stop() {
    this.flush();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.node?.disconnect();
    this.ctx?.close();
    this.ctx = null;
  }

  get agentSpeaking() { return this.ctx && this.playEnd > this.ctx.currentTime + 0.05; }

  onCapture({ pcm, rms }) {
    this.level = rms;
    const speaking = this.agentSpeaking;
    // Adaptive noise floor: track the quiet level so a running engine is not counted as speech.
    if (!speaking) this.noiseFloor = rms < this.noiseFloor ? this.noiseFloor * 0.9 + rms * 0.1 : this.noiseFloor * 0.999 + rms * 0.001;
    const voice = rms > Math.max(0.02, this.noiseFloor * 2.5);
    if (voice && !speaking) {
      this.lastVoiceAt = performance.now();
      this.awaitingReply = true;
    }
    this.dispatchEvent(new CustomEvent('level', { detail: { rms, voice } }));

    if (this.mode === 'ptt' && !this.pttDown) return;
    if (this.halfDuplex && speaking) return;
    this.onChunk(pcm);
  }

  pttPress() { this.pttDown = true; this.flush(); }
  pttRelease() {
    this.pttDown = false;
    this.lastVoiceAt = performance.now();
    this.awaitingReply = true;
  }

  /** Queue a 24 kHz PCM16 chunk from the agent. */
  play(arrayBuffer) {
    if (!this.ctx) return;
    const i16 = new Int16Array(arrayBuffer);
    const f32 = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 0x8000;
    const buf = this.ctx.createBuffer(1, f32.length, 24000);
    buf.copyToChannel(f32, 0);
    const node = this.ctx.createBufferSource();
    node.buffer = buf;
    node.connect(this.ctx.destination);
    const now = this.ctx.currentTime;
    if (this.playEnd < now) {
      // First chunk of a new reply: record perceived latency from end of the mechanic's speech.
      if (this.awaitingReply && this.lastVoiceAt) {
        const ms = performance.now() - this.lastVoiceAt;
        if (ms > 0 && ms < 15000) this.dispatchEvent(new CustomEvent('latency', { detail: { ms } }));
      }
      this.awaitingReply = false;
      this.playEnd = now + 0.03;
    }
    node.start(this.playEnd);
    this.playEnd += buf.duration;
    this.sources.add(node);
    node.onended = () => this.sources.delete(node);
  }

  /** Barge-in: drop everything queued. */
  flush() {
    for (const s of this.sources) { try { s.stop(); } catch { /* already stopped */ } }
    this.sources.clear();
    if (this.ctx) this.playEnd = this.ctx.currentTime;
  }
}

/** WebSocket with auto-reconnect. */
export function connect(role, handlers) {
  let ws;
  let closedByUs = false;
  const api = {
    send(obj) { if (ws?.readyState === 1) ws.send(typeof obj === 'string' || obj instanceof ArrayBuffer ? obj : JSON.stringify(obj)); },
    sendBinary(buf) { if (ws?.readyState === 1) ws.send(buf); },
    get open() { return ws?.readyState === 1; },
    close() { closedByUs = true; ws?.close(); },
  };
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?role=${role}`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => handlers.onopen?.();
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) handlers.onaudio?.(e.data);
      else handlers.onmessage?.(JSON.parse(e.data));
    };
    ws.onclose = () => { handlers.onclose?.(); if (!closedByUs) setTimeout(open, 800); };
  };
  open();
  return api;
}

export const rupees = (n) => `₹${Math.round(n || 0).toLocaleString('en-IN')}`;
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
