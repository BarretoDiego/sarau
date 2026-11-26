import {
  createNativeSarauEngine,
  loadSarauEngineModule,
  type SarauEngineNativeModule,
} from '../../modules/sarau-engine';
import type { SarauEngine } from './types';

export { outputChangeStoppedPlayback } from '../../modules/sarau-engine';

/**
 * Ponte para o Expo Module local `modules/sarau-engine` (motor Rust via `ssa-ffi`).
 *
 * O módulo nativo `SarauEngine` espelha a C ABI do motor (comandos JSON, atalhos para gestos,
 * snapshot, eventos `onSnapshot`/`onEngineEvent` e `getPeaks(deck)` com `ArrayBuffer`s Float32).
 * A conversão para a interface `SarauEngine` (metadados, picos, unidades) fica em
 * `createNativeSarauEngine`, uma única vez para iOS e Android.
 *
 * Enquanto o módulo não estiver no build (Expo Go, web, demo), `loadNativeModule` devolve null
 * e a UI usa o demo.
 */
export type NativeSarauModule = SarauEngineNativeModule;

export function loadNativeModule(): NativeSarauModule | null {
  return loadSarauEngineModule();
}

export function createNativeEngine(mod: NativeSarauModule): SarauEngine {
  return createNativeSarauEngine(mod);
}
