// Runs on the audio thread: resample mic audio to 16 kHz mono PCM16 and post ~40 ms chunks plus a loudness value.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.out = new Int16Array(640); // 40 ms at 16 kHz
    this.n = 0;
    this.energy = 0;
    this.count = 0;
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) { this.energy += ch[i] * ch[i]; this.count++; }
    // Linear-interpolation resampler.
    while (this.pos < ch.length) {
      const i = Math.floor(this.pos);
      const f = this.pos - i;
      const a = ch[i];
      const b = i + 1 < ch.length ? ch[i + 1] : a;
      const v = Math.max(-1, Math.min(1, a + (b - a) * f));
      this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === this.out.length) {
        const rms = Math.sqrt(this.energy / Math.max(1, this.count));
        this.port.postMessage({ pcm: this.out.buffer, rms }, [this.out.buffer]);
        this.out = new Int16Array(640);
        this.n = 0;
        this.energy = 0;
        this.count = 0;
      }
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
