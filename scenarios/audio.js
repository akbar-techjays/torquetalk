// Audio helpers for the spoken scenarios: macOS text-to-speech, PCM files, synthetic workshop noise, real-time streaming.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const RATE = 16000;
export const CHUNK = 640; // 40 ms
let n = 0;

export function readPcm(file) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 4).toString() === 'RIFF') {
    let off = 12;
    while (off < buf.length) {
      const id = buf.subarray(off, off + 4).toString();
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data') return new Int16Array(buf.buffer.slice(buf.byteOffset + off + 8, buf.byteOffset + off + 8 + size));
      off += 8 + size;
    }
    throw new Error(`no data chunk in ${file}`);
  }
  return new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 2)));
}

/** Synthesise a line with macOS `say` (Indian English voice by default) as 16 kHz PCM16. */
export function tts(text, dir, voice = process.env.TTS_VOICE || 'Rishi') {
  const out = path.join(dir, `${n++}.wav`);
  execFileSync('say', ['-v', voice, '-o', out, `--data-format=LEI16@${RATE}`, text]);
  return readPcm(out);
}

export const rms = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / Math.max(1, a.length));

/** Synthetic workshop bed: engine idle harmonics + broadband hiss + random clanks. Labelled synthetic, not a real recording. */
function synthNoise(samples) {
  const out = new Float32Array(samples);
  let brown = 0;
  for (let i = 0; i < samples; i++) {
    const t = i / RATE;
    const rpm = 22 + 3 * Math.sin(t * 0.7);
    const engine = 0.5 * Math.sin(2 * Math.PI * rpm * t) + 0.3 * Math.sin(2 * Math.PI * rpm * 2 * t) + 0.2 * Math.sin(2 * Math.PI * rpm * 4.1 * t);
    brown = brown * 0.98 + (Math.random() * 2 - 1) * 0.2;
    out[i] = engine * 0.6 + brown + (Math.random() * 2 - 1) * 0.15 + (Math.random() < 0.00004 ? 4 : 0);
  }
  return out;
}

/** Returns noise(len, speechRms) → Float32Array scaled to the SNR, or null when no noise was asked for. */
export function makeNoise(source, snrDb) {
  if (!source) return null;
  const bed = source === 'synth' ? synthNoise(RATE * 20) : Float32Array.from(readPcm(source));
  const bedRms = rms(bed) || 1;
  let pos = 0;
  console.log(`Noise: ${source === 'synth' ? 'synthetic engine bed' : source} at ${snrDb} dB SNR`);
  return (len, speechRms) => {
    const scale = speechRms / 10 ** (snrDb / 20) / bedRms;
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) out[i] = bed[pos++ % bed.length] * scale;
    return out;
  };
}

/** Stream PCM at real-time pace (40 ms chunks), mixing in noise, followed by 1.2 s of (noisy) silence. */
export async function streamPcm(send, pcm, noise) {
  const level = rms(pcm);
  const all = new Int16Array(pcm.length + Math.round(RATE * 1.2));
  all.set(pcm);
  for (let off = 0; off < all.length; off += CHUNK) {
    const slice = all.subarray(off, off + CHUNK);
    const nz = noise?.(slice.length, level);
    const buf = new Int16Array(slice.length);
    for (let i = 0; i < slice.length; i++) buf[i] = Math.max(-32768, Math.min(32767, slice[i] + (nz ? nz[i] : 0)));
    send(Buffer.from(buf.buffer));
    await new Promise((r) => setTimeout(r, 40));
  }
}
