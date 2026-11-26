export function parseNodeNumber(text: string, min: number, max: number): number | null {
  const decimal = text.trim().replace(',', '.');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(decimal)) return null;
  const value = Number(decimal);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : null;
}
