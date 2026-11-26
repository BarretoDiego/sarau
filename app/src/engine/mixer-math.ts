import type { CrossfaderCurve } from './types.ts';

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * Ganhos dos lados A e B para uma posição de crossfader (−1 = A, +1 = B).
 *
 * - `linear`: soma constante de amplitude (cai 6 dB no centro).
 * - `smooth`: potência constante (seno/cosseno; −3 dB no centro), padrão para mixar.
 * - `scratch`: corte rápido — os dois lados ficam em 1 até perto da borda oposta (≈5 % do curso),
 *   como os faders de scratch dos mixers de battle.
 *
 * Mesma matemática que o motor Rust deve usar (o demo a usa para o VU e para a mistura da paleta).
 */
export function crossfaderGains(position: number, curve: CrossfaderCurve): { a: number; b: number } {
  const x = clamp(position, -1, 1);
  const t = (x + 1) / 2; // 0 = A, 1 = B
  switch (curve) {
    case 'linear':
      return { a: 1 - t, b: t };
    case 'smooth':
      // Pontas exatas (cos(π/2) em ponto flutuante não é 0 e vazaria áudio do lado fechado).
      if (t <= 0) return { a: 1, b: 0 };
      if (t >= 1) return { a: 0, b: 1 };
      return { a: Math.cos((t * Math.PI) / 2), b: Math.sin((t * Math.PI) / 2) };
    case 'scratch': {
      const cut = 0.05;
      const a = t >= 1 ? 0 : t <= 1 - cut ? 1 : (1 - t) / cut;
      const b = t <= 0 ? 0 : t >= cut ? 1 : t / cut;
      return { a, b };
    }
  }
}

/** Razão de tempo para o deck `follower` casar o BPM efetivo do `leader`. */
export function syncRatio(followerBpm: number, leaderEffectiveBpm: number): number {
  if (!(followerBpm > 0) || !(leaderEffectiveBpm > 0)) return 1;
  // Aceita meio/dobro tempo (ex.: 70 ↔ 140) escolhendo a razão mais próxima de 1.
  const candidates = [leaderEffectiveBpm, leaderEffectiveBpm * 2, leaderEffectiveBpm / 2].map(bpm => bpm / followerBpm);
  return candidates.reduce((best, ratio) => (Math.abs(ratio - 1) < Math.abs(best - 1) ? ratio : best));
}

export type SyncPlan =
  | { ok: true; ratio: number }
  /** `needed`: razão que o SYNC precisaria (já dobrada/metade), para explicar a recusa. */
  | { ok: false; reason: 'no-bpm' }
  | { ok: false; reason: 'out-of-range'; needed: number };

/**
 * SYNC com a faixa de pitch configurada (Ajustes ±8/16/50 %). Igual ao motor Rust
 * (`ssa_core::sync_tempo_ratio`): dobra/metade até a razão mais próxima de 1 (`[2/3, 4/3)`) e recusa
 * quando nem assim cabe em `1 ± maxRange` (ex.: BPM detectado em dobro levaria o deck a +24 %).
 */
export function planSync(followerBpm: number, leaderEffectiveBpm: number, maxRange?: number): SyncPlan {
  if (!(followerBpm > 0) || !(leaderEffectiveBpm > 0)) return { ok: false, reason: 'no-bpm' };
  let ratio = leaderEffectiveBpm / followerBpm;
  while (ratio >= 4 / 3) ratio /= 2;
  while (ratio < 2 / 3) ratio *= 2;
  if (maxRange !== undefined && Math.abs(ratio - 1) > Math.max(0, maxRange) + 1e-9) {
    return { ok: false, reason: 'out-of-range', needed: ratio };
  }
  return { ok: true, ratio };
}

/** Duração de `beats` batidas em segundos de áudio original (antes do stretch). */
export function beatsToSecs(beats: number, bpm: number): number {
  return bpm > 0 ? (beats * 60) / bpm : 0;
}

/** Converte um fader 0..1 em ganho com curva de áudio (≈ −60 dB no fim de curso). */
export function faderGain(value: number): number {
  const v = clamp(value, 0, 1);
  return v <= 0 ? 0 : Math.pow(v, 2.2);
}
