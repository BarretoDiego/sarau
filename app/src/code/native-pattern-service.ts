import {
  loadSarauEngineModule,
  type EngineCommand,
  type EngineEvent,
  type PatternHap,
  type SarauEngineNativeModule,
} from '../../modules/sarau-engine';
import { DEMO_MODE } from '../config/env';
import type { SarauEngine } from '../engine/types';
import { toDocument, type Pattern } from './ast';
import { DemoPatternService, type Hap, type PadTrigger, type PatternService, type Quantize } from './pattern-service';

/** Event of a pattern as it is handed to the engine, for live highlighting. */
export type PatternHighlight = Extract<EngineEvent, { type: 'patternEvent' }>;

/** Exact rational ("3/4", "2") → number. */
function ratio(s: string): number {
  const [n, d] = s.split('/');
  return d === undefined ? Number(n) : Number(n) / Number(d);
}

/** Number → rational accepted by `ssa-ffi` (integers exact; decimals rounded to 1/1e6). */
function cycleArg(x: number): string {
  return Number.isInteger(x) ? String(x) : x.toFixed(6);
}

/**
 * `PatternService` sobre o `ssa-pattern` (Rust) do módulo nativo: consulta exata e
 * agendamento por frame no motor (`send_at`, lookahead ~150 ms numa thread de controle).
 * Usa o slot 0; os eventos de destaque chegam por `onEngineEvent` (`patternEvent`).
 */
export class NativePatternService implements PatternService {
  readonly kind = 'native' as const;
  private readonly mod: SarauEngineNativeModule;
  private readonly slot: number;

  constructor(mod: SarauEngineNativeModule, slot = 0) {
    this.mod = mod;
    this.slot = slot;
  }

  private send(command: object): boolean {
    const code = this.mod.command(JSON.stringify(command), -1);
    if (code < 0) console.warn(`[pattern] ${String((command as { type?: string }).type)} failed (${code}): ${this.mod.lastError()}`);
    return code >= 0;
  }

  async query(ast: Pattern, beginCycle: number, endCycle: number): Promise<Hap[]> {
    const json = this.mod.patternQuery(JSON.stringify(toDocument(ast)), cycleArg(beginCycle), cycleArg(endCycle), true);
    if (json === null) throw new Error(this.mod.lastError() || 'pattern query failed');
    return (JSON.parse(json) as PatternHap[]).map(h => {
      const span = h.whole ?? h.part;
      return { begin: ratio(span.begin), end: ratio(span.end), value: h.value };
    });
  }

  schedule(ast: Pattern, quantize: Quantize, restart = false): boolean {
    const command: EngineCommand = { type: 'patternSchedule', slot: this.slot, ast: toDocument(ast), quantize };
    if (restart) command.restart = true;
    return this.send(command);
  }

  stop(): void {
    this.send({ type: 'patternStop', slot: this.slot });
  }

  setCps(cps: number): void {
    if (cps > 0) this.send({ type: 'patternSetCps', cps });
  }

  currentCycle(): number | null {
    const c = this.mod.patternCurrentCycle();
    return c >= 0 ? c : null;
  }

  /** Sound name (or `name:n`) → pad 0..15 of `bank`. */
  setSoundMap(bank: number, map: Record<string, number>): void {
    this.send({ type: 'patternSetSoundMap', bank, map });
  }

  /** Events of this slot as they are queued (≤ 64 per 10 ms tick), for highlighting. */
  onHighlight(listener: (event: PatternHighlight) => void): () => void {
    const sub = this.mod.addListener('onEngineEvent', ({ json }) => {
      if (!json.includes('"patternEvent"')) return;
      const event = JSON.parse(json) as EngineEvent;
      if (event.type === 'patternEvent' && event.slot === this.slot) listener(event);
    });
    return () => sub.remove();
  }
}

/**
 * Serviço de padrões para a tela: o nativo quando o motor é o nativo (módulo presente e fora do
 * DEMO_MODE); senão o de demonstração, que dispara `trigger` com `setInterval`.
 */
export function createPatternService(engine: SarauEngine, trigger: PadTrigger): PatternService {
  if (!DEMO_MODE && engine.kind === 'native') {
    const mod = loadSarauEngineModule();
    if (mod) return new NativePatternService(mod);
  }
  return new DemoPatternService(trigger);
}
