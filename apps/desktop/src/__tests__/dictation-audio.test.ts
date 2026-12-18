import { describe, expect, test } from "bun:test";
import {
  compactSpeechForUpload, concatPcm16, downsampleTo16k, encodeWavBase64, pcm16Rms, timeScalePcm16, trimSilencePcm16,
} from "../lib/dictation-audio";

const SR = 16_000;

function sine(freq: number, ms: number, amp = 0.5, rate = SR): Float32Array {
  const n = Math.round((rate * ms) / 1000);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

function pcm(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.round(samples[i]! * 32767);
  return out;
}

const silence = (ms: number) => new Int16Array(Math.round((SR * ms) / 1000));

/** Dominant frequency from positive-going zero crossings. */
function zeroCrossingHz(x: Int16Array, rate = SR): number {
  let crossings = 0;
  for (let i = 1; i < x.length; i++) if (x[i - 1]! < 0 && x[i]! >= 0) crossings++;
  return crossings / (x.length / rate);
}

describe("dictation-audio", () => {
  test("downsampleTo16k converts 48kHz / 44.1kHz / 16kHz / 8kHz float audio to accurate 16kHz PCM16", () => {
    const src = sine(440, 1000, 0.5, 48_000);
    const out = downsampleTo16k(src, 48_000);
    expect(out.length).toBe(16_000);
    // Output sample i sits at t = i / 16000; compare with the ideal sine (box filter loses < 1%).
    let maxErr = 0;
    for (let i = 10; i < out.length - 10; i++) {
      const ideal = 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR) * 32767;
      maxErr = Math.max(maxErr, Math.abs(out[i]! - ideal));
    }
    expect(maxErr).toBeLessThan(32767 * 0.01);
    expect(Math.abs(zeroCrossingHz(out) - 440)).toBeLessThan(3);

    expect(downsampleTo16k(sine(440, 1000, 0.5, 44_100), 44_100).length).toBe(16_000);
    expect(Math.abs(zeroCrossingHz(downsampleTo16k(sine(300, 1000, 0.5, 44_100), 44_100)) - 300)).toBeLessThan(3);
    const same = downsampleTo16k(new Float32Array([0, 0.5, -1, 1.5]), 16_000);
    expect(Array.from(same)).toEqual([0, 16384, -32768, 32767]);
    const up = downsampleTo16k(sine(200, 500, 0.5, 8000), 8000);
    expect(up.length).toBe(8000);
    expect(downsampleTo16k(new Float32Array(0), 48_000).length).toBe(0);
  });

  test("trimSilencePcm16 strips edges (with 80ms pad) and compresses long interior silence to 160ms", () => {
    const speechA = pcm(sine(220, 600, 0.4));
    const speechB = pcm(sine(330, 400, 0.4));
    const input = concatPcm16([silence(1000), speechA, silence(1200), speechB, silence(800)]);
    const res = trimSilencePcm16(input);
    expect(res.originalMs).toBe(4000);
    expect(res.speechMs).toBeGreaterThanOrEqual(980);
    expect(res.speechMs).toBeLessThanOrEqual(1020);
    // 80 + 600 + 160 + 400 + 80 = 1320ms
    expect(Math.abs(res.trimmedMs - 1320)).toBeLessThanOrEqual(20);
    expect(res.pcm.length).toBe(Math.round((res.trimmedMs / 1000) * SR));
    // Every speech sample survives (energy preserved).
    const speechEnergy = pcm16Rms(speechA) ** 2 * speechA.length + pcm16Rms(speechB) ** 2 * speechB.length;
    const outEnergy = pcm16Rms(res.pcm) ** 2 * res.pcm.length;
    expect(Math.abs(outEnergy - speechEnergy) / speechEnergy).toBeLessThan(0.01);
    // Edges are the pad (silence), not speech.
    expect(pcm16Rms(res.pcm, 0, 1200)).toBe(0);
    expect(pcm16Rms(res.pcm, res.pcm.length - 1200)).toBe(0);
  });

  test("trimSilencePcm16 keeps short natural gaps, and returns empty for pure silence", () => {
    const word = pcm(sine(250, 300, 0.3));
    const input = concatPcm16([word, silence(200), word]);
    const res = trimSilencePcm16(input);
    expect(res.trimmedMs).toBe(800);
    const empty = trimSilencePcm16(silence(2000));
    expect(empty).toEqual({ pcm: new Int16Array(0), speechMs: 0, originalMs: 2000, trimmedMs: 0 });
    // Low-level noise floor alone is not speech.
    const noise = new Int16Array(SR);
    for (let i = 0; i < noise.length; i++) noise[i] = Math.round((Math.random() - 0.5) * 60);
    expect(trimSilencePcm16(noise).speechMs).toBe(0);
  });

  test("timeScalePcm16 shortens by ~1.35x, keeps pitch, stays finite and unclipped; short clips pass through", () => {
    for (const freq of [150, 220, 440]) {
      const input = pcm(sine(freq, 3000, 0.6));
      const out = timeScalePcm16(input, 1.35);
      const ratio = input.length / out.length;
      expect(ratio).toBeGreaterThan(1.3);
      expect(ratio).toBeLessThan(1.4);
      expect(Math.abs(zeroCrossingHz(out) - freq) / freq).toBeLessThan(0.03);
      let peak = 0;
      for (const v of out) peak = Math.max(peak, Math.abs(v));
      expect(peak).toBeLessThanOrEqual(32767);
      expect(peak).toBeGreaterThan(0.6 * 32767 * 0.9);
      // Steady amplitude (no OLA cancellation holes).
      expect(Math.abs(pcm16Rms(out, 800, out.length - 800) - pcm16Rms(input)) / pcm16Rms(input)).toBeLessThan(0.08);
    }
    const short = pcm(sine(220, 1000));
    expect(timeScalePcm16(short, 1.35)).toBe(short);
    const long = pcm(sine(220, 2000));
    expect(timeScalePcm16(long, 1.01)).toBe(long);
  });

  test("compactSpeechForUpload trims then speeds up", () => {
    const input = concatPcm16([silence(800), pcm(sine(200, 2000, 0.4)), silence(1500), pcm(sine(300, 1500, 0.4)), silence(700)]);
    const res = compactSpeechForUpload(input);
    expect(res.originalMs).toBe(6500);
    expect(res.speechMs).toBeGreaterThanOrEqual(3450);
    // trimmed ≈ 80 + 2000 + 160 + 1500 + 80 = 3820ms → / 1.35 ≈ 2830ms
    expect(res.compactedMs).toBeGreaterThan(2700);
    expect(res.compactedMs).toBeLessThan(2950);
    expect(res.pcm.length).toBe(Math.round((res.compactedMs / 1000) * SR));
    expect(compactSpeechForUpload(silence(3000))).toMatchObject({ speechMs: 0, compactedMs: 0 });
  });

  test("encodeWavBase64 emits a valid RIFF/WAVE header and exact samples, even for 40s buffers", () => {
    const samples = new Int16Array([0, 1, -1, 32767, -32768]);
    const bytes = Buffer.from(encodeWavBase64(samples), "base64");
    expect(bytes.length).toBe(44 + 10);
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(bytes.readUInt32LE(4)).toBe(36 + 10);
    expect(bytes.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(bytes.readUInt32LE(16)).toBe(16);
    expect(bytes.readUInt16LE(20)).toBe(1);
    expect(bytes.readUInt16LE(22)).toBe(1);
    expect(bytes.readUInt32LE(24)).toBe(16_000);
    expect(bytes.readUInt32LE(28)).toBe(32_000);
    expect(bytes.readUInt16LE(32)).toBe(2);
    expect(bytes.readUInt16LE(34)).toBe(16);
    expect(bytes.toString("ascii", 36, 40)).toBe("data");
    expect(bytes.readUInt32LE(40)).toBe(10);
    expect([0, 1, 2, 3, 4].map((i) => bytes.readInt16LE(44 + i * 2))).toEqual([0, 1, -1, 32767, -32768]);

    const big = new Int16Array(40 * SR);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7919) % 65536 - 32768;
    const encoded = encodeWavBase64(big, 16_000);
    const decoded = Buffer.from(encoded, "base64");
    expect(decoded.length).toBe(44 + big.length * 2);
    expect(decoded.readUInt32LE(40)).toBe(big.length * 2);
    for (const i of [0, 1, 12345, big.length - 1]) expect(decoded.readInt16LE(44 + i * 2)).toBe(big[i]!);
    expect(encoded).toBe(Buffer.from(decoded).toString("base64"));
  });
});
