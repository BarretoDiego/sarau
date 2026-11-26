import type { SarauEngineNativeModule } from '../../modules/sarau-engine/src/SarauEngineModule.ts';
import type {
  AppEngine, EngineListener, EngineSnapshot, InstrumentEngineApi, RecordingEngineApi, InstrumentVoiceId, InstrumentZone, PreviewOptions, PreviewState,
  SarauEngine, TrackSource,
} from './types.ts';
import { previewKey } from './types.ts';
import { isNeutralTweak, voicePadParams, type VoiceTweak } from './instrument-params.ts';

/** O que a API de instrumentos usa do módulo nativo (facilita os testes). */
export type InstrumentNativeModule = Pick<SarauEngineNativeModule, 'command' | 'lastError' | 'downloadToCache' | 'addListener'>;

/** Comandos JSON do contrato de instrumentos (ainda fora de `EngineCommand` do módulo). */
export type InstrumentCommand =
  | { type: 'loadInstrumentZones'; voice: InstrumentVoiceId; zones: InstrumentZone[] }
  | { type: 'resetInstrumentVoice'; voice: InstrumentVoiceId }
  | { type: 'previewPlay'; path: string; startSecs: number; maxSecs: number }
  | { type: 'previewStop' }
  | { type: 'setPadParams'; pad: number; params: ReturnType<typeof voicePadParams>[number]['params'] };

/** Eventos do contrato de instrumentos (`job` opcional nos de prévia). */
export type InstrumentEvent =
  | { type: 'instrumentVoiceReady'; job: number; voice: InstrumentVoiceId; zones: number }
  | { type: 'instrumentVoiceFailed'; job: number; voice: InstrumentVoiceId; message: string }
  | { type: 'loadSuperseded'; job: number; target?: string; voice?: InstrumentVoiceId }
  | { type: 'instrumentVoiceReset'; job: number; voice: InstrumentVoiceId }
  | { type: 'previewStarted'; job?: number }
  | { type: 'previewEnded'; job?: number; message?: string };

export const DEFAULT_PREVIEW_SECS = 12;
const LOAD_TIMEOUT_MS = 120_000;
const PREVIEW_GRACE_MS = 8_000;

/** Converte zonas para o comando do motor, arredondando e limitando as faixas MIDI. */
export function zonesCommand(voice: InstrumentVoiceId, zones: readonly InstrumentZone[]): InstrumentCommand {
  const midi = (value: number, fallback: number) => Number.isFinite(value) ? Math.max(0, Math.min(127, Math.round(value))) : fallback;
  const velocity = (value: number, fallback: number) => Number.isFinite(value) ? Math.max(1, Math.min(127, Math.round(value))) : fallback;
  return {
    type: 'loadInstrumentZones',
    voice,
    zones: zones.filter(zone => typeof zone.path === 'string' && zone.path.length > 0).map(zone => {
      const lokey = midi(zone.lokey, 0);
      const hikey = Math.max(lokey, midi(zone.hikey, 127));
      const lovel = velocity(zone.lovel, 1);
      const out: InstrumentZone = {
        path: zone.path, lokey, hikey, rootKey: midi(zone.rootKey, lokey),
        lovel, hivel: Math.max(lovel, velocity(zone.hivel, 127)),
        tuneCents: Number.isFinite(zone.tuneCents) ? zone.tuneCents : 0,
        gainDb: Number.isFinite(zone.gainDb) ? Math.max(-60, Math.min(24, zone.gainDb)) : 0,
      };
      // Campos extras do contrato: repassados só quando presentes (o motor aplica os padrões).
      if (zone.piece !== undefined) out.piece = zone.piece;
      if (Number.isInteger(zone.seqPosition) && zone.seqPosition! >= 1) out.seqPosition = zone.seqPosition;
      if (Number.isInteger(zone.seqLength) && zone.seqLength! >= 1) out.seqLength = zone.seqLength;
      if (Number.isFinite(zone.randLo)) out.randLo = Math.max(0, Math.min(1, zone.randLo!));
      if (Number.isFinite(zone.randHi)) out.randHi = Math.max(0, Math.min(1, zone.randHi!));
      if (zone.loopMode) out.loopMode = zone.loopMode;
      if (zone.loopStart !== undefined) out.loopStart = zone.loopStart;
      if (zone.loopEnd !== undefined) out.loopEnd = zone.loopEnd;
      return out;
    }),
  };
}

type Pending = { resolve(value: { zones: number }): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

/**
 * `InstrumentEngineApi` sobre o módulo nativo. Origens `url` são baixadas para o cache com o
 * `downloadToCache` do módulo (o mesmo caminho do `loadPad`), sem nunca registrar a URL.
 */
export function createNativeInstrumentApi(mod: InstrumentNativeModule, onError: (message: string) => void = message => console.warn(`[sarau-engine] ${message}`)) {
  const pending = new Map<number, Pending>();
  const downloads = new Map<string, Promise<string>>();
  const previewListeners = new Set<(state: PreviewState) => void>();
  let preview: PreviewState = null;
  let previewToken = 0;
  let previewJob: number | null = null;
  let unstarted = 0;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  /** Zonas instaladas por voz (ausente = sintetizado) e vozes com ajuste já enviado. */
  const installed = new Map<InstrumentVoiceId, InstrumentZone[]>();
  const tweaked = new Set<InstrumentVoiceId>();
  const lastTweak = new Map<InstrumentVoiceId, VoiceTweak>();
  /** Envia o ajuste para os pads da voz; neutro só quando algo já foi mudado antes. */
  const applyTweak = (voice: InstrumentVoiceId) => {
    const tweak = lastTweak.get(voice);
    if (!tweak) return;
    const neutral = isNeutralTweak(tweak);
    if (neutral && !tweaked.has(voice)) return;
    for (const { pad, params } of voicePadParams(voice, installed.get(voice) ?? null, tweak)) {
      if (send({ type: 'setPadParams', pad, params }) < 0) return;
    }
    if (neutral) tweaked.delete(voice);
    else tweaked.add(voice);
  };

  const send = (command: InstrumentCommand) => {
    const code = mod.command(JSON.stringify(command), -1);
    if (code < 0) onError(`${command.type} failed (${code}): ${mod.lastError()}`);
    return code;
  };

  const setPreview = (next: PreviewState) => {
    if (preview === next || preview && next && preview.key === next.key && preview.loading === next.loading) return;
    preview = next;
    previewListeners.forEach(listener => listener(preview));
  };

  const endPreview = () => {
    clearTimeout(previewTimer);
    previewTimer = undefined;
    previewJob = null;
    unstarted = 0;
    setPreview(null);
  };

  const resolvePath = (source: TrackSource): Promise<string | null> => {
    if (source.kind === 'file') return Promise.resolve(source.path);
    if (source.kind === 'demo') return Promise.resolve(null);
    const cached = downloads.get(source.cacheKey);
    if (cached) return cached;
    const job = mod.downloadToCache(source.url, source.headers ?? {}, source.cacheKey).finally(() => downloads.delete(source.cacheKey));
    downloads.set(source.cacheKey, job);
    return job;
  };

  const handle = (event: InstrumentEvent) => {
    switch (event.type) {
      case 'instrumentVoiceReady':
      case 'instrumentVoiceFailed': {
        const waiter = pending.get(event.job);
        if (!waiter) return;
        pending.delete(event.job);
        clearTimeout(waiter.timer);
        if (event.type === 'instrumentVoiceReady') waiter.resolve({ zones: event.zones });
        else waiter.reject(new Error(event.message || 'O motor não carregou o instrumento.'));
        return;
      }
      case 'loadSuperseded': {
        const waiter = pending.get(event.job);
        if (!waiter || event.target !== 'instrument') return;
        pending.delete(event.job);
        clearTimeout(waiter.timer);
        const error = new Error('Outro instrumento foi escolhido para esta voz.');
        error.name = 'AbortError';
        waiter.reject(error);
        return;
      }
      case 'instrumentVoiceReset':
        // O kit sintetizado voltou com os parâmetros de fábrica: reaplica o ajuste do usuário.
        tweaked.delete(event.voice);
        applyTweak(event.voice);
        return;
      case 'previewStarted':
        if (!preview) return;
        if (previewJob !== null && event.job !== undefined) {
          if (event.job === previewJob) setPreview({ key: preview.key, loading: false });
          return;
        }
        unstarted = Math.max(0, unstarted - 1);
        if (unstarted === 0) setPreview({ key: preview.key, loading: false });
        return;
      case 'previewEnded':
        if (!preview) return;
        if (previewJob !== null && event.job !== undefined) {
          if (event.job === previewJob) endPreview();
          return;
        }
        // Sem job: um fim chega para cada prévia cortada. Só o último (ou um erro) encerra a atual.
        if (unstarted > 0 && !event.message) return;
        if (event.message) onError(`preview ended: ${event.message}`);
        endPreview();
        return;
    }
  };

  const subscription = mod.addListener('onEngineEvent', ({ json }) => {
    let event: { type?: string };
    try { event = JSON.parse(json) as { type?: string }; } catch { return; }
    if (event.type === 'instrumentVoiceReady' || event.type === 'instrumentVoiceFailed' || event.type === 'instrumentVoiceReset'
      || event.type === 'loadSuperseded' || event.type === 'previewStarted' || event.type === 'previewEnded') handle(event as InstrumentEvent);
  });

  const api: InstrumentEngineApi & { dispose(): void } = {
    loadInstrumentZones(voice, zones) {
      const command = zonesCommand(voice, zones);
      if (command.type !== 'loadInstrumentZones' || command.zones.length === 0) {
        return Promise.reject(new Error('O instrumento não tem zonas tocáveis.'));
      }
      const job = send(command);
      if (job <= 0) return Promise.reject(new Error('O motor de áudio recusou o instrumento.'));
      return new Promise<{ zones: number }>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(job);
          reject(new Error('O motor demorou demais para carregar o instrumento.'));
        }, LOAD_TIMEOUT_MS);
        pending.set(job, { resolve, reject, timer });
      }).then(result => {
        installed.set(voice, command.zones);
        tweaked.delete(voice);
        applyTweak(voice);
        return result;
      });
    },
    resetInstrumentVoice(voice) {
      installed.delete(voice);
      tweaked.delete(voice);
      send({ type: 'resetInstrumentVoice', voice });
    },
    setInstrumentVoiceParams(voice, tweak: VoiceTweak) {
      lastTweak.set(voice, tweak);
      applyTweak(voice);
    },
    previewPlay(source: TrackSource, options: PreviewOptions = {}) {
      const token = ++previewToken;
      const key = previewKey(source);
      const startSecs = Math.max(0, options.startSecs ?? 0);
      const maxSecs = options.maxSecs && options.maxSecs > 0 ? options.maxSecs : DEFAULT_PREVIEW_SECS;
      clearTimeout(previewTimer);
      setPreview({ key, loading: true });
      resolvePath(source).then(path => {
        if (disposed || token !== previewToken) return;
        if (path === null) { endPreview(); return; }
        const job = send({ type: 'previewPlay', path, startSecs, maxSecs });
        if (job < 0) { endPreview(); return; }
        previewJob = job > 0 ? job : null;
        unstarted += 1;
        clearTimeout(previewTimer);
        // Rede de segurança: se o fim da prévia nunca chegar, a UI não fica presa em "tocando".
        previewTimer = setTimeout(() => { if (token === previewToken) endPreview(); }, maxSecs * 1000 + PREVIEW_GRACE_MS);
      }).catch((error: unknown) => {
        if (disposed || token !== previewToken) return;
        onError(`preview download failed: ${error instanceof Error ? error.message : String(error)}`);
        endPreview();
      });
    },
    previewStop() {
      previewToken += 1;
      if (preview) send({ type: 'previewStop' });
      endPreview();
    },
    subscribePreview(listener) {
      previewListeners.add(listener);
      return () => { previewListeners.delete(listener); };
    },
    getPreview: () => preview,
    dispose() {
      disposed = true;
      subscription.remove();
      clearTimeout(previewTimer);
      pending.forEach(waiter => { clearTimeout(waiter.timer); waiter.reject(new Error('Motor encerrado.')); });
      pending.clear();
      previewListeners.clear();
    },
  };
  return api;
}

/** Junta o motor base com as APIs de instrumentos e de gravação, incluindo o estado delas nos snapshots. */
export function withInstrumentApi(base: SarauEngine, api: InstrumentEngineApi & { dispose?(): void }, recording: RecordingEngineApi & { dispose?(): void }): AppEngine {
  const augment = (snapshot: EngineSnapshot): EngineSnapshot => ({ ...snapshot, previewing: api.getPreview(), recording: recording.getRecording() });
  return {
    ...base,
    loadInstrumentZones: api.loadInstrumentZones,
    resetInstrumentVoice: api.resetInstrumentVoice,
    setInstrumentVoiceParams: api.setInstrumentVoiceParams,
    previewPlay: api.previewPlay,
    previewStop: api.previewStop,
    subscribePreview: api.subscribePreview,
    getPreview: api.getPreview,
    startRecording: recording.startRecording,
    stopRecording: recording.stopRecording,
    getRecording: recording.getRecording,
    subscribeRecording: recording.subscribeRecording,
    subscribe(listener: EngineListener) {
      const push = () => listener(augment(base.getSnapshot()));
      const unsubscribers = [
        base.subscribe(snapshot => listener(augment(snapshot))),
        api.subscribePreview(push),
        recording.subscribeRecording(push),
      ];
      return () => unsubscribers.forEach(unsubscribe => unsubscribe());
    },
    getSnapshot: () => augment(base.getSnapshot()),
    dispose() {
      api.dispose?.();
      recording.dispose?.();
      base.dispose();
    },
  };
}
