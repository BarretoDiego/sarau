/**
 * Andamento único do Sarau: Pads, Instrumentos, Estúdio e Código leem e gravam o mesmo valor
 * (Ajustes → `tempo`). O DJ tem andamento próprio por deck e não usa este valor.
 */
import { formatDecimal } from '../ui/format.ts';

export const TEMPO_MIN = 30;
export const TEMPO_MAX = 300;
export const DEFAULT_TEMPO = 92;

/** Limita à faixa e arredonda para 0,1 BPM (o "marcar o tempo" dos Pads gera frações). */
export function normalizeTempo(value: unknown, fallback = DEFAULT_TEMPO): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(TEMPO_MAX, Math.max(TEMPO_MIN, value)) * 10) / 10;
}

/** Só o número: `92` quando é inteiro, `93,5` quando tem fração. */
export function formatTempoValue(bpm: number): string {
  const value = normalizeTempo(bpm, bpm);
  return Number.isInteger(value) ? String(value) : formatDecimal(value, 1);
}

/** `92 BPM` quando é inteiro, `93,5 BPM` quando tem fração. Sempre com a unidade. */
export function formatTempo(bpm: number): string {
  return `${formatTempoValue(bpm)} BPM`;
}
