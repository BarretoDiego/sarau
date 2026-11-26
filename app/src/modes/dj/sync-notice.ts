import { planSync } from '../../engine/mixer-math.ts';
import { formatDecimal, formatSignedPercent } from '../../ui/format.ts';

/**
 * Aviso para o deck quando o SYNC não cabe na faixa de pitch de Ajustes (null quando pode
 * sincronizar). Ex.: BPM detectado em dobro (174 contra 108) pediria +24,1 % com faixa de ±8 %.
 */
export function syncRefusal(followerBpm: number, leaderEffectiveBpm: number, range: number): string | null {
  const plan = planSync(followerBpm, leaderEffectiveBpm, range);
  if (plan.ok) return null;
  if (plan.reason === 'no-bpm') return 'SYNC precisa do BPM das duas faixas';
  return `SYNC precisaria de ${formatSignedPercent((plan.needed - 1) * 100)}; a faixa é ±${formatDecimal(range * 100, 0)} %`;
}
