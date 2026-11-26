import { loadSarauEngineModule } from './SarauEngineModule';

export * from './commands';
export * from './instruments';
export * from './recording';
export * from './SarauEngineModule';
export * from './native-engine';
export * from './output-change';

/** True when the native module is linked into this build. */
export function isNativeEngineAvailable(): boolean {
  return loadSarauEngineModule() !== null;
}
