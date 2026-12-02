// Shared voice controller: wires the mic/speaker to the server socket. Used by /mic and by the dashboard's "use this laptop" button.
import { AudioIO } from './audio.js';

export function createVoice(conn, { onState, onLevel, onLatency } = {}) {
  let audio = null;
  let wakeLock = null;

  const v = {
    get on() { return !!audio; },
    get audio() { return audio; },
    async start() {
      if (audio) return;
      audio = new AudioIO({ onChunk: (pcm) => conn.sendBinary(pcm) });
      audio.addEventListener('level', (e) => onLevel?.(e.detail));
      audio.addEventListener('latency', (e) => { conn.send({ type: 'latency', ms: e.detail.ms }); onLatency?.(e.detail.ms); });
      try {
        await audio.start();
      } catch (e) {
        audio = null;
        onState?.({ error: e.message.includes('Permission') || e.name === 'NotAllowedError' ? 'Microphone permission denied' : e.message });
        return;
      }
      audio.mode = v._mode || 'handsfree';
      audio.halfDuplex = !!v._half;
      conn.send({ type: 'start' });
      try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported */ }
      onState?.({ on: true });
    },
    stop() {
      conn.send({ type: 'stop' });
      audio?.stop();
      audio = null;
      wakeLock?.release?.();
      onState?.({ on: false });
    },
    onAudio(buf) { audio?.play(buf); },
    onInterrupted() { audio?.flush(); },
    setMode(mode) { if (audio) audio.mode = mode; v._mode = mode; },
    setHalfDuplex(on) { if (audio) audio.halfDuplex = on; v._half = on; },
    pttDown() { audio?.pttPress(); },
    pttUp() { audio?.pttRelease(); conn.send({ type: 'audio_end' }); },
  };
  return v;
}
