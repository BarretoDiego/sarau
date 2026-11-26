import type { EngineEvent } from './commands';
import type { EngineCommandSink } from './instruments';

export type RecordFormat = 'wav24' | 'wav';

/** Starts recording the master to `path` (absolute, no `file://`). Job id (> 0) or a negative `SsaStatus`. */
export function recordStart(mod: EngineCommandSink, path: string, format: RecordFormat = 'wav24'): number {
  return mod.command(JSON.stringify({ type: 'recordStart', path, format }), -1);
}

/** Stops the recording; the file is final once `recordStopped` arrives. Job id or a negative `SsaStatus`. */
export function recordStop(mod: EngineCommandSink, reason: 'user' | 'background' = 'user'): number {
  return mod.command(JSON.stringify(reason === 'user' ? { type: 'recordStop' } : { type: 'recordStop', reason }), -1);
}

export type RecordingEvent = Extract<EngineEvent, { type: 'recordStarted' | 'recordStopped' | 'recordFailed' }>;

export function isRecordingEvent(event: EngineEvent): event is RecordingEvent {
  return event.type === 'recordStarted' || event.type === 'recordStopped' || event.type === 'recordFailed';
}
