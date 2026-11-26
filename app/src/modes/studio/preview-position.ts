export const PREVIEW_BARS = 32;
export const BEATS_PER_BAR = 4;
export const PREVIEW_BEATS = PREVIEW_BARS * BEATS_PER_BAR;

function clampBeat(beat: number) {
  return Math.max(0, Math.min(PREVIEW_BEATS - 1, beat));
}

export function beatAtRulerPosition(x: number, barWidth: number) {
  return clampBeat(Math.floor((x * BEATS_PER_BAR) / barWidth));
}

export function shiftPreviewBar(beat: number, direction: -1 | 1) {
  return clampBeat(beat + direction * BEATS_PER_BAR);
}

export function formatPreviewBeat(beat: number) {
  const bar = Math.floor(beat / BEATS_PER_BAR) + 1;
  return `${String(bar).padStart(2, '0')}.${(beat % BEATS_PER_BAR) + 1}`;
}
