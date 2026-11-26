import {
  createNativeSarauEngine,
  loadSarauEngineModule,
  type SarauEngineNativeModule,
} from '../../modules/sarau-engine';
import { Directory, Paths } from 'expo-file-system';
import { createNativeInstrumentApi, withInstrumentApi } from './instrument-api';
import { createNativeRecordingApi } from './recording-api';
import type { AppEngine } from './types';

export { outputChangeStoppedPlayback } from '../../modules/sarau-engine';

/**
 * Ponte para o Expo Module local `modules/sarau-engine` (motor Rust via `ssa-ffi`).
 *
 * O módulo nativo `SarauEngine` espelha a C ABI do motor (comandos JSON, atalhos para gestos,
 * snapshot, eventos `onSnapshot`/`onEngineEvent` e `getPeaks(deck)` com `ArrayBuffer`s Float32).
 * A conversão para a interface `SarauEngine` (metadados, picos, unidades) fica em
 * `createNativeSarauEngine`, uma única vez para iOS e Android. Os instrumentos do Acervo e a prévia
 * da biblioteca (`InstrumentEngineApi`, `docs/instrument-zones.md` §2) ficam em `instrument-api.ts`.
 *
 * Enquanto o módulo não estiver no build (Expo Go, web, demo), `loadNativeModule` devolve null
 * e a UI usa o demo.
 */
export type NativeSarauModule = SarauEngineNativeModule;

export function loadNativeModule(): NativeSarauModule | null {
  return loadSarauEngineModule();
}

/** Pasta `recordings/` nos documentos do app, como caminho absoluto (o motor não entende `file://`). */
export function recordingsDir(): string {
  const dir = new Directory(Paths.document, 'recordings');
  dir.create({ idempotent: true, intermediates: true });
  return decodeURIComponent(dir.uri.replace(/^file:\/\//, ''));
}

export function createNativeEngine(mod: NativeSarauModule): AppEngine {
  const recording = createNativeRecordingApi(mod, { recordingsDir });
  return {
    ...withInstrumentApi(createNativeSarauEngine(mod), createNativeInstrumentApi(mod), recording),
    subscribeRecordingEnded: recording.subscribeRecordingEnded,
  };
}
