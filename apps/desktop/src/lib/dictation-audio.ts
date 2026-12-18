/**
 * Pure (DOM-free) speech audio helpers for dictation uploads: 16kHz PCM conversion, silence trimming,
 * pitch-preserving WSOLA speed-up, and WAV encoding. Shorter audio = fewer audio tokens and faster
 * transcription on every cloud provider.
 */

export const PCM_SAMPLE_RATE = 16_000;
const FRAME_MS = 20;

function toInt16(sample: number): number {
  const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Resample Float32 mono audio to 16kHz signed 16-bit PCM. Downsampling averages a window centred on
 * each output instant (a cheap anti-alias filter); upsampling interpolates linearly.
 */
export function downsampleTo16k(samples: Float32Array, fromRate: number): Int16Array {
  if (!(fromRate > 0) || samples.length === 0) return new Int16Array(0);
  if (Math.abs(fromRate - PCM_SAMPLE_RATE) < 1) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) out[i] = toInt16(samples[i]!);
    return out;
  }
  const ratio = fromRate / PCM_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Int16Array(outLen);
  const last = samples.length - 1;
  if (ratio > 1) {
    const half = ratio / 2;
    for (let i = 0; i < outLen; i++) {
      const center = i * ratio;
      const lo = Math.max(0, Math.ceil(center - half));
      const hi = Math.min(last, Math.floor(center + half));
      let sum = 0;
      for (let j = lo; j <= hi; j++) sum += samples[j]!;
      out[i] = toInt16(hi >= lo ? sum / (hi - lo + 1) : samples[Math.min(last, Math.round(center))]!);
    }
  } else {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = samples[Math.min(last, idx)]!;
      const b = samples[Math.min(last, idx + 1)]!;
      out[i] = toInt16(a + (b - a) * frac);
    }
  }
  return out;
}

/** RMS of a PCM16 range, normalized to 0..1 full scale. */
export function pcm16Rms(pcm: Int16Array, start = 0, end = pcm.length): number {
  const lo = Math.max(0, start);
  const hi = Math.min(pcm.length, end);
  if (hi <= lo) return 0;
  let sum = 0;
  for (let i = lo; i < hi; i++) {
    const v = pcm[i]! / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / (hi - lo));
}

export interface TrimSilenceOptions {
  /** Frame RMS (0..1) at or above which a 20ms frame counts as speech. Default: adaptive to the noise floor. */
  rmsThreshold?: number;
  /** Interior silences longer than this are compressed. */
  minSilenceMs?: number;
  /** Silence kept in place of a compressed interior gap (natural word spacing). */
  keepSilenceMs?: number;
  /** Audio kept before the first and after the last speech frame. */
  edgePadMs?: number;
}

export interface TrimSilenceResult {
  pcm: Int16Array;
  speechMs: number;
  originalMs: number;
  trimmedMs: number;
}

const samplesToMs = (samples: number, sampleRate: number) => Math.round((samples / sampleRate) * 1000);

/** Adaptive speech threshold: ~3× the quietest frames, bounded to a sane 0.006..0.02 range. */
function adaptiveThreshold(frameRms: Float64Array): number {
  if (frameRms.length === 0) return 0.01;
  const sorted = Array.from(frameRms).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)] ?? 0;
  return Math.max(0.006, Math.min(0.02, floor * 3));
}

/**
 * Drop leading/trailing silence (keeping `edgePadMs` around speech) and compress interior silences
 * longer than `minSilenceMs` down to `keepSilenceMs`, so dead air disappears but word spacing stays.
 */
export function trimSilencePcm16(pcm: Int16Array, sampleRate = PCM_SAMPLE_RATE, opts: TrimSilenceOptions = {}): TrimSilenceResult {
  const originalMs = samplesToMs(pcm.length, sampleRate);
  const frameLen = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000));
  const frames = Math.ceil(pcm.length / frameLen);
  const empty = (): TrimSilenceResult => ({ pcm: new Int16Array(0), speechMs: 0, originalMs, trimmedMs: 0 });
  if (frames === 0) return empty();

  const rms = new Float64Array(frames);
  for (let f = 0; f < frames; f++) rms[f] = pcm16Rms(pcm, f * frameLen, (f + 1) * frameLen);
  const threshold = opts.rmsThreshold ?? adaptiveThreshold(rms);
  const speech = new Uint8Array(frames);
  let speechFrames = 0;
  for (let f = 0; f < frames; f++) {
    if (rms[f]! >= threshold) {
      speech[f] = 1;
      speechFrames++;
    }
  }
  if (speechFrames === 0) return empty();

  const minSilenceFrames = Math.ceil((opts.minSilenceMs ?? 280) / FRAME_MS);
  const keepHalf = Math.round((sampleRate * (opts.keepSilenceMs ?? 160)) / 2000);
  const edgePad = Math.round((sampleRate * (opts.edgePadMs ?? 80)) / 1000);

  let first = 0;
  while (!speech[first]) first++;
  let lastSpeech = frames - 1;
  while (!speech[lastSpeech]) lastSpeech--;

  // Kept [start, end) sample ranges.
  const ranges: Array<[number, number]> = [];
  let rangeStart = Math.max(0, first * frameLen - edgePad);
  let f = first;
  while (f <= lastSpeech) {
    if (speech[f]) { f++; continue; }
    let g = f;
    while (g <= lastSpeech && !speech[g]) g++;
    if (g - f > minSilenceFrames) {
      const gapStart = f * frameLen;
      const gapEnd = g * frameLen;
      ranges.push([rangeStart, gapStart + keepHalf]);
      rangeStart = gapEnd - keepHalf;
    }
    f = g;
  }
  ranges.push([rangeStart, Math.min(pcm.length, (lastSpeech + 1) * frameLen + edgePad)]);

  let total = 0;
  for (const [s, e] of ranges) total += Math.max(0, e - s);
  const out = new Int16Array(total);
  let offset = 0;
  for (const [s, e] of ranges) {
    if (e <= s) continue;
    out.set(pcm.subarray(s, e), offset);
    offset += e - s;
  }
  return { pcm: out, speechMs: speechFrames * FRAME_MS, originalMs, trimmedMs: samplesToMs(out.length, sampleRate) };
}

/**
 * Pitch-preserving speed-up via WSOLA (Waveform Similarity Overlap-Add): 24ms Hann frames at 50%
 * overlap, each analysis frame shifted by up to ±4ms to best continue the previous one. `rate` 1.35 =
 * 35% shorter audio. Clips under 1.2s (or `rate <= 1.02`) are returned unchanged.
 */
export function timeScalePcm16(pcm: Int16Array, rate = 1.35, sampleRate = PCM_SAMPLE_RATE): Int16Array {
  if (!(rate > 1.02) || pcm.length < sampleRate * 1.2) return pcm;
  const n = Math.max(32, Math.round(sampleRate * 0.024) & ~1);
  const hopOut = n / 2;
  const hopIn = hopOut * rate;
  const delta = Math.round(sampleRate * 0.004);
  const len = pcm.length;
  const maxStart = len - n;
  if (maxStart <= 0) return pcm;

  const window = new Float32Array(n);
  for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);

  const frameCount = Math.floor(maxStart / hopIn) + 1;
  const outLen = (frameCount - 1) * hopOut + n;
  const acc = new Float32Array(outLen);
  const norm = new Float32Array(outLen);
  const corrStep = 2;

  let prev = 0;
  for (let k = 0; k < frameCount; k++) {
    const nominal = Math.round(k * hopIn);
    let pos = Math.min(maxStart, nominal);
    if (k > 0) {
      // Natural continuation of the previously copied frame.
      const target = Math.min(maxStart, prev + hopOut);
      const lo = Math.max(0, nominal - delta);
      const hi = Math.min(maxStart, nominal + delta);
      let best = -Infinity;
      for (let cand = lo; cand <= hi; cand++) {
        let corr = 0;
        for (let i = 0; i < n; i += corrStep) corr += pcm[cand + i]! * pcm[target + i]!;
        if (corr > best) {
          best = corr;
          pos = cand;
        }
      }
    }
    const outStart = k * hopOut;
    for (let i = 0; i < n; i++) {
      const w = window[i]!;
      const j = outStart + i;
      acc[j] = acc[j]! + pcm[pos + i]! * w;
      norm[j] = norm[j]! + w;
    }
    prev = pos;
  }

  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const w = norm[i]!;
    const v = w > 1e-3 ? acc[i]! / w : acc[i]!;
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v);
  }
  return out;
}

export interface CompactSpeechResult {
  pcm: Int16Array;
  speechMs: number;
  originalMs: number;
  compactedMs: number;
}

/** Silence-trim then speed up 16kHz speech for a faster, cheaper upload. */
export function compactSpeechForUpload(pcm: Int16Array, opts: { sampleRate?: number; speedRate?: number } = {}): CompactSpeechResult {
  const sampleRate = opts.sampleRate ?? PCM_SAMPLE_RATE;
  const trimmed = trimSilencePcm16(pcm, sampleRate);
  const scaled = timeScalePcm16(trimmed.pcm, opts.speedRate ?? 1.35, sampleRate);
  return { pcm: scaled, speechMs: trimmed.speechMs, originalMs: trimmed.originalMs, compactedMs: samplesToMs(scaled.length, sampleRate) };
}

/** Concatenate PCM16 chunks into one buffer. */
export function concatPcm16(chunks: readonly Int16Array[]): Int16Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Byte size of the WAV `encodeWavBase64` would produce. */
export function wavByteLength(samples: number): number {
  return 44 + samples * 2;
}

const BASE64_CHUNK = 0x6000; // multiple of 3: chunks encode independently and concatenate cleanly

/** Wrap mono PCM16 in a 44-byte RIFF/WAV header and base64-encode it (chunked; safe on large buffers). */
export function encodeWavBase64(pcm: Int16Array, sampleRate = PCM_SAMPLE_RATE): string {
  const bytes = new Uint8Array(wavByteLength(pcm.length));
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i); };
  const dataSize = pcm.length * 2;
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i]!, true);

  let out = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + BASE64_CHUNK));
    let binary = "";
    for (let j = 0; j < slice.length; j += 0x2000) {
      binary += String.fromCharCode.apply(null, Array.from(slice.subarray(j, j + 0x2000)));
    }
    out += btoa(binary);
  }
  return out;
}
