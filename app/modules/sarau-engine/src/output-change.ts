/** Payload of the native `onOutputChange` event (Swift and Kotlin `SarauEngineModule`). */
export type OutputChange = { reason: string; running: boolean; message?: string };

/**
 * Reasons after which the native side has already silenced the engine:
 * - `focus-loss`: another app took Android audio focus;
 * - `route-lost`: headphones or a Bluetooth sink went away (Android "becoming noisy",
 *   iOS `oldDeviceUnavailable`), so the mix does not jump to the speaker;
 * - `interruptionBegan`: an iOS audio session interruption (call, alarm, Siri).
 */
const SILENCING_REASONS = new Set(['focus-loss', 'route-lost', 'interruptionBegan']);

/**
 * True when playback stopped underneath the UI: the engine was silenced or its output is down.
 * Transports and held notes must reset instead of showing a performance that is no longer audible.
 */
export function outputChangeStoppedPlayback(change: OutputChange): boolean {
  return !change.running || SILENCING_REASONS.has(change.reason);
}
