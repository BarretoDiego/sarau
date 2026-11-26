import type { BandPeaks } from './types.ts';

/** PRNG determinístico (mulberry32) para gerar waveforms e capas reproduzíveis. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Picos falsos de 3 bandas com estrutura de música eletrônica: bumbo nos tempos (graves),
 * caixa/vocal nos médios e chimbal no contratempo (agudos), com intro, break e drop.
 */
export function generateDemoPeaks(seed: string, durationSecs: number, bpm: number, rate = 40): BandPeaks {
  const rand = seededRandom(hashSeed(seed));
  const count = Math.max(1, Math.ceil(durationSecs * rate));
  const low = new Float32Array(count);
  const mid = new Float32Array(count);
  const high = new Float32Array(count);
  const beat = 60 / bpm;
  const bar = beat * 4;
  const breakStart = durationSecs * (0.42 + rand() * 0.1);
  const breakEnd = breakStart + bar * 8;
  const melody = 0.6 + rand() * 0.8;
  for (let i = 0; i < count; i++) {
    const t = i / rate;
    const inBeat = (t % beat) / beat;
    const intro = Math.min(1, t / (bar * 8));
    const outro = Math.min(1, (durationSecs - t) / (bar * 8));
    const shape = Math.max(0.08, Math.min(intro, outro));
    const inBreak = t > breakStart && t < breakEnd;
    const kick = inBreak ? 0.05 : Math.exp(-inBeat * 7);
    const hat = inBreak ? 0.08 : Math.exp(-Math.abs(inBeat - 0.5) * 18) * 0.7;
    const phrase = 0.5 + 0.5 * Math.sin((t / bar) * Math.PI * melody);
    low[i] = Math.min(1, (0.15 + kick * 0.85) * shape + rand() * 0.04);
    mid[i] = Math.min(1, (0.25 + phrase * 0.45 + (inBreak ? 0.2 : 0)) * shape * (0.85 + rand() * 0.15));
    high[i] = Math.min(1, (0.12 + hat * 0.7) * shape * (0.8 + rand() * 0.2));
  }
  return { rate, low, mid, high };
}

/** Nível instantâneo (0..1) dos picos numa posição — usado para o VU do demo. */
export function peakAt(peaks: BandPeaks | undefined, secs: number): number {
  if (!peaks) return 0;
  const i = Math.floor(secs * peaks.rate);
  if (i < 0 || i >= peaks.low.length) return 0;
  return Math.min(1, peaks.low[i] * 0.55 + peaks.mid[i] * 0.3 + peaks.high[i] * 0.15);
}
