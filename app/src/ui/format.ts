/**
 * Números na tela, sempre em pt-BR: vírgula decimal e um único formato de duração.
 * Use estas funções em vez de `toFixed` em texto visível ou em rótulos de acessibilidade.
 */

/** `174,0` · `-3,5` · `0,80`. `digits` fixa as casas decimais. */
export function formatDecimal(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const fixed = Math.abs(value).toFixed(digits).replace('.', ',');
  return value < 0 && Number(fixed.replace(',', '.')) !== 0 ? `−${fixed}` : fixed;
}

/** `174,0 BPM` (1 casa: o andamento ajustado pelo pitch tem frações). */
export function formatBpm(bpm: number, unit = true): string {
  return unit ? `${formatDecimal(bpm, 1)} BPM` : formatDecimal(bpm, 1);
}

/** `+2,5 dB` · `0,0 dB` · `−6,0 dB` (sinal explícito, como em mesas de som). */
export function formatDb(db: number): string {
  const body = formatDecimal(db, 1);
  return `${db > 0.04 ? '+' : ''}${body} dB`;
}

/** `+24,1 %` · `0,0 %` · `−8,0 %` (pitch e offsets). */
export function formatSignedPercent(percent: number, digits = 1): string {
  const body = formatDecimal(percent, digits);
  return `${percent > 0 && body !== formatDecimal(0, digits) ? '+' : ''}${body} %`;
}

/** Duração única em todo o app: `0:09`, `3:42`, `1:02:05`. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** Tom com as duas notações juntas, para quem pensa em nota ou em Camelot: `Lá menor · 8A`. */
export function formatKey(name: string | undefined, camelot: string | undefined): string {
  if (name && camelot) return `${name} · ${camelot}`;
  return name ?? camelot ?? '';
}
