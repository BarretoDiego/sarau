import type {
  BandPeaks,
  CrossfaderCurve,
  CueRouting,
  DeckIndex,
  DeckSnapshot,
  EngineListener,
  EngineSnapshot,
  HotCueIndex,
  NoteRepeatDivision,
  PadBank,
  PadIndex,
  SampleRegion,
  SarauEngine,
  TrackMeta,
  TrackSource,
} from '../../../src/engine/types';
import type { EngineCommand, EngineEvent } from './commands';
import type { NativeDeckSnapshot, NativePeaks, NativeSnapshot, SarauEngineNativeModule, StartOptions } from './SarauEngineModule';

/** Pads per bank (MPC layout). */
export const PADS_PER_BANK = 16;
/** Jog `velocity` −1..1 maps to a temporary rate offset of ±10 %. */
export const JOG_MAX_BEND = 0.1;
/** Note repeat divisions in beats (quarter note = 1 beat). */
export const NOTE_REPEAT_BEATS: Record<NoteRepeatDivision, number> = {
  '1/4': 1,
  '1/8': 1 / 2,
  '1/8T': 1 / 3,
  '1/16': 1 / 4,
  '1/16T': 1 / 6,
  '1/32': 1 / 8,
  '1/32T': 1 / 12,
};

export type NativeEngineOptions = StartOptions & {
  /** Called for failed commands and loads (default: `console.warn`). Never receives URLs. */
  onError?: (message: string) => void;
  /** Every engine event, after the wrapper handled it. */
  onEvent?: (event: EngineEvent) => void;
};

type DeckRequest = {
  meta: TrackMeta;
  source: TrackSource;
  path?: string;
  /** Already retried with the server-side transcode (see `transcodedFallbackUrl`). */
  transcoded?: boolean;
};
type DeckInfo = {
  meta: TrackMeta | null;
  analysedBpm: number;
  analysedKey: string;
  peaks?: BandPeaks;
  job: number;
  request?: DeckRequest;
  decoding?: { job: number; request: DeckRequest };
  loadStatus?: DeckSnapshot['loadStatus'];
  /** Last failed request: its title stays on the deck with the reason. */
  failure?: { title: string; reason: string };
};

/** Decoder refusals that a transcoded stream can fix (container/codec the engine cannot read). */
const FORMAT_ERROR = /unsupported media|no audio track|decode error|unknown sample rate/i;

/**
 * Same OpenSubsonic song as MP3 320 kb/s (`stream?format=mp3&maxBitRate=320`), for files whose
 * container or codec the engine cannot decode (e.g. Opus, or anything a server stores outside
 * FLAC/ALAC/AAC/MP3/Vorbis/WAV/AIFF). Keeps the id and the credentials of `url`. Null when `url`
 * is not an OpenSubsonic `download`/`stream` URL or is already an MP3 transcode.
 */
export function transcodedFallbackUrl(url: string): string | null {
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  const query = q < 0 ? '' : url.slice(q + 1);
  const match = /\/rest\/(download|stream)(\.view)?$/.exec(path);
  if (!match) return null;
  const params = query.split('&').filter(Boolean);
  if (params.includes('format=mp3')) return null;
  const kept = params.filter(p => !/^(format|maxBitRate)=/.test(p));
  const base = `${path.slice(0, path.length - match[0].length)}/rest/stream${match[2] ?? ''}`;
  return `${base}?${[...kept, 'format=mp3', 'maxBitRate=320'].join('&')}`;
}

/** Engine/downloader message → short pt-BR reason for the deck (never contains the URL). */
export function describeLoadError(message: string): string {
  if (/unsupported media|unknown sample rate/i.test(message)) return 'Formato não suportado';
  if (/no audio track/i.test(message)) return 'Arquivo sem áudio';
  if (/decode error|decoder limit/i.test(message)) return 'Arquivo danificado';
  if (/download|http|network|timed? ?out|offline|i\/o error/i.test(message)) return 'Falha no download';
  return 'Não foi possível abrir a faixa';
}

/** Reads the 3-band (+ overall) waveform peaks of a deck, or null before its analysis finished. */
export function getPeaks(mod: SarauEngineNativeModule, deck: number): NativePeaks | null {
  const rate = mod.getPeaksRate(deck);
  if (!(rate > 0)) return null;
  return {
    rate,
    low: mod.getPeaksBand(deck, 0),
    mid: mod.getPeaksBand(deck, 1),
    high: mod.getPeaksBand(deck, 2),
    overall: mod.getPeaksBand(deck, 3),
  };
}

const emptySnapshot: EngineSnapshot = { decks: [], masterVu: 0, cueVu: 0, crossfader: 0, xruns: 0 };

function f32(buffer: ArrayBuffer): Float32Array {
  // Copy: the native buffer may be unaligned or released by the runtime later.
  return new Float32Array(buffer.slice(0));
}

/**
 * `SarauEngine` over the Rust engine. Only unit conversions and metadata bookkeeping live
 * here; every audio decision happens in the engine (`docs/creative/audio-engine.md` §9).
 */
export function createNativeSarauEngine(mod: SarauEngineNativeModule, options: NativeEngineOptions = {}): SarauEngine {
  const onError = options.onError ?? ((message: string) => console.warn(`[sarau-engine] ${message}`));
  const listeners = new Set<EngineListener>();
  const decks: DeckInfo[] = [0, 1, 2, 3].map(() => ({ meta: null, analysedBpm: 0, analysedKey: '', job: 0 }));
  const padVelocity = new Map<number, number>();
  const padLoads = new Map<number, (loaded: boolean) => void>();
  const downloads = new Map<string, Promise<string>>();
  let snapshot = emptySnapshot;
  let disposed = false;

  const fail = (what: string, code: number) => {
    if (code < 0) onError(`${what} failed (${code}): ${mod.lastError()}`);
    return code;
  };
  const send = (command: EngineCommand, atFrame = -1) => fail(command.type, mod.command(JSON.stringify(command), atFrame));
  const padId = (bank: PadBank, pad: PadIndex) => bank * PADS_PER_BANK + pad;

  const toDeck = (raw: NativeDeckSnapshot, i: number): DeckSnapshot => {
    const info = decks[i];
    const meta = info?.meta;
    const bpm = meta?.bpm ?? info?.analysedBpm ?? 0;
    const loopActive = raw.loopActive && raw.loopEndSecs > raw.loopStartSecs;
    return {
      loaded: raw.loaded,
      title: meta?.title ?? '',
      artist: meta?.artist,
      coverSeed: meta?.coverSeed,
      coverUrl: meta?.coverUrl,
      loadStatus: info?.loadStatus,
      positionSecs: raw.positionSecs,
      durationSecs: raw.durationSecs,
      playing: raw.playing,
      bpm,
      effectiveBpm: raw.effectiveBpm > 0 ? raw.effectiveBpm : bpm * raw.tempo,
      key: meta?.key ?? info?.analysedKey ?? '',
      tempoRatio: raw.tempo,
      keylock: raw.keylock,
      loop: loopActive
        ? {
            active: true,
            startSecs: raw.loopStartSecs,
            endSecs: raw.loopEndSecs,
            beats: bpm > 0 ? Math.round(((raw.loopEndSecs - raw.loopStartSecs) * bpm) / 60 * 1000) / 1000 : 0,
          }
        : null,
      hotCues: raw.hotCues.map(c => (c < 0 ? null : c)),
      vu: raw.vu,
      peaks: info?.peaks,
      pfl: raw.pfl,
      pendingTitle: info?.request?.meta.title ?? (info?.loadStatus === 'failed' ? info.failure?.title : undefined),
      loadError: info?.loadStatus === 'failed' ? info.failure?.reason : undefined,
      synced: raw.syncedTo >= 0,
      ended: raw.ended,
    };
  };

  const toSnapshot = (raw: NativeSnapshot): EngineSnapshot => ({
    decks: raw.decks.map(toDeck),
    masterVu: raw.masterVu,
    cueVu: raw.cueVu,
    crossfader: raw.crossfader,
    xruns: raw.xruns,
  });

  const finishPadLoad = (job: number, loaded: boolean) => {
    const complete = padLoads.get(job);
    padLoads.delete(job);
    complete?.(loaded);
  };

  const finishDeckRequest = (info: DeckInfo, request: DeckRequest, loaded: boolean, message = '') => {
    if (info.request !== request) return;
    info.request = undefined;
    info.loadStatus = loaded ? undefined : 'failed';
    info.failure = loaded ? undefined : { title: request.meta.title, reason: describeLoadError(message) };
  };

  // Downloads can race, but only one decode per deck may install audio at a time.
  const submitDeckFile = (deck: number, info: DeckInfo) => {
    const request = info.request;
    if (disposed || info.decoding || !request?.path) return;
    const job = fail('loadDeckFile', mod.loadDeckFile(deck, request.path, request.meta.bpm ?? 0, 0));
    if (job > 0) info.decoding = { job, request };
    else finishDeckRequest(info, request, false);
  };

  const handleEvent = (event: EngineEvent) => {
    switch (event.type) {
      case 'deckLoaded': {
        const info = decks[event.deck];
        if (!info || info.decoding?.job !== event.job) break;
        const { request } = info.decoding;
        info.decoding = undefined;
        info.meta = request.meta;
        info.job = event.job;
        info.analysedBpm = event.bpm ?? 0;
        info.analysedKey = '';
        info.peaks = undefined;
        finishDeckRequest(info, request, true);
        submitDeckFile(event.deck, info);
        break;
      }
      case 'deckAnalysis': {
        const info = decks[event.deck];
        if (!info || event.job !== info.job) break;
        if (event.bpm) info.analysedBpm = event.bpm;
        if (event.key) info.analysedKey = event.key;
        const raw = getPeaks(mod, event.deck);
        info.peaks = raw ? { rate: raw.rate, low: f32(raw.low), mid: f32(raw.mid), high: f32(raw.high) } : undefined;
        break;
      }
      case 'padLoaded':
        finishPadLoad(event.job, true);
        break;
      case 'loadSuperseded':
      case 'loadFailed': {
        if (event.deck !== undefined) {
          const info = decks[event.deck];
          if (info?.decoding?.job === event.job) {
            const { request } = info.decoding;
            info.decoding = undefined;
            const message = event.type === 'loadFailed' ? event.message : 'superseded';
            if (event.type !== 'loadFailed' || !retryTranscoded(event.deck as DeckIndex, info, request, message)) {
              finishDeckRequest(info, request, false, message);
              submitDeckFile(event.deck, info);
            }
          }
        }
        if (event.type === 'loadSuperseded') break;
        if (event.target === 'pad') finishPadLoad(event.job, false);
        onError(`load ${event.target} ${event.deck ?? event.pad} failed: ${event.message}`);
        break;
      }
      default:
        break;
    }
    options.onEvent?.(event);
  };

  const subscriptions = [
    mod.addListener('onSnapshot', raw => {
      snapshot = toSnapshot(raw);
      listeners.forEach(listener => listener(snapshot));
    }),
    mod.addListener('onEngineEvent', ({ json }) => {
      try {
        handleEvent(JSON.parse(json) as EngineEvent);
      } catch {
        onError('malformed engine event');
      }
    }),
  ];

  const startup = mod
    .start({ routing: options.routing ?? 'masterOnly', bufferFrames: options.bufferFrames ?? 0, decks: options.decks ?? 4, economy: options.economy ?? false })
    .catch((e: unknown) => onError(`audio output did not start: ${e instanceof Error ? e.message : String(e)}`));

  /** Resolves a source to a local file path (downloads `url` sources into the cache). */
  const resolvePath = async (source: TrackSource): Promise<string | null> => {
    switch (source.kind) {
      case 'file':
        return source.path;
      case 'url': {
        const { cacheKey } = source;
        const cached = downloads.get(cacheKey);
        if (cached) return cached;
        const pending = mod.downloadToCache(source.url, source.headers ?? {}, cacheKey)
          .finally(() => downloads.delete(cacheKey));
        downloads.set(cacheKey, pending);
        return pending;
      }
      case 'demo':
        onError('demo tracks have no audio in the native engine');
        return null;
    }
  };

  /** Downloads (if needed) `source` for `request` and submits it to the deck decoder. */
  const fetchDeckRequest = (deck: DeckIndex, info: DeckInfo, request: DeckRequest, source: TrackSource) => {
    resolvePath(source)
      .then(path => {
        if (disposed || info.request !== request) return;
        if (path === null) {
          finishDeckRequest(info, request, false, 'no audio');
          return;
        }
        request.path = path;
        submitDeckFile(deck, info);
      })
      // The message comes from the native downloader, which never includes the URL.
      .catch((e: unknown) => {
        if (disposed || info.request !== request) return;
        const message = `download failed: ${e instanceof Error ? e.message : String(e)}`;
        finishDeckRequest(info, request, false, message);
        onError(message);
      });
  };

  /**
   * The decoder refused the original file (container/codec it cannot read): ask the OpenSubsonic
   * server once for an MP3 320 transcode of the same song. True when the retry was started.
   */
  function retryTranscoded(deck: DeckIndex, info: DeckInfo, request: DeckRequest, message: string): boolean {
    const { source } = request;
    if (disposed || request.transcoded || info.request !== request || source.kind !== 'url' || !FORMAT_ERROR.test(message)) return false;
    const url = transcodedFallbackUrl(source.url);
    if (!url) return false;
    request.transcoded = true;
    request.path = undefined;
    onError(`deck ${deck}: original file not decodable (${message}); retrying with a server transcode`);
    fetchDeckRequest(deck, info, request, { ...source, url, cacheKey: `${source.cacheKey}#mp3-320` });
    return true;
  }

  const engine: SarauEngine = {
    kind: 'native',

    loadTrack(deck: DeckIndex, source: TrackSource) {
      const info = decks[deck];
      if (!info) return;
      const request: DeckRequest = { meta: source.meta, source };
      info.request = request;
      info.loadStatus = 'loading';
      info.failure = undefined;
      fetchDeckRequest(deck, info, request, source);
    },
    play: deck => void send({ type: 'play', deck }),
    pause: deck => void send({ type: 'pause', deck }),
    cue: deck => void send({ type: 'cue', deck }),
    seek: (deck, secs) => void send({ type: 'seek', deck, secs }),
    setTempo: (deck, ratio) => void send({ type: 'setTempo', deck, ratio }),
    setKeylock: (deck, on) => void send({ type: 'setKeylock', deck, on }),
    jog: (deck, velocity) => void fail('jog', mod.jog(deck, Math.max(-1, Math.min(1, velocity)) * JOG_MAX_BEND)),
    scratchStart: deck => void send({ type: 'scratchStart', deck }),
    scratchMove: (deck, deltaSecs) => void fail('scratchMove', mod.scratchMove(deck, deltaSecs)),
    scratchEnd: deck => void send({ type: 'scratchEnd', deck }),
    setHotCue: (deck, slot: HotCueIndex) => void send({ type: 'setHotCue', deck, slot }),
    jumpHotCue: (deck, slot: HotCueIndex) => void send({ type: 'jumpHotCue', deck, slot }),
    clearHotCue: (deck, slot: HotCueIndex) => void send({ type: 'clearHotCue', deck, slot }),
    loopBeats: (deck, beats) => void send({ type: 'loopBeats', deck, beats }),
    loopExit: deck => void send({ type: 'loopExit', deck }),
    beatJump: (deck, beats) => void send({ type: 'beatJump', deck, beats }),
    sync: (deck, maxRange) => void send(maxRange === undefined ? { type: 'sync', deck } : { type: 'sync', deck, maxRange }),

    setTrim: (deck, db) => void send({ type: 'setTrim', deck, db }),
    setEq: (deck, low, mid, high) => void send({ type: 'setEq', deck, low, mid, high }),
    setFilter: (deck, value) => void send({ type: 'setFilter', deck, value }),
    setFader: (deck, value) => void send({ type: 'setFader', deck, value }),
    setPfl: (deck, on) => void send({ type: 'setPfl', deck, on }),
    setCrossfader: value => void fail('crossfader', mod.crossfader(value)),
    setCrossfaderCurve: (curve: CrossfaderCurve) => void send({ type: 'setCrossfaderCurve', curve }),
    setCueMix: value => void send({ type: 'setCueMix', value }),
    setCueVolume: value => void send({ type: 'setCueVolume', value }),
    setMasterVolume: value => void send({ type: 'setMasterVolume', value }),
    async setCueRouting(routing: CueRouting) {
      await startup;
      if (disposed) return { applied: false, routing: null };
      try {
        const output = await mod.setCueRouting(routing);
        const effective = output.running ? output.routing : null;
        return { applied: effective === routing, routing: effective };
      } catch (error) {
        onError(`could not change cue routing: ${String(error)}`);
        try {
          const current = mod.outputInfo();
          return { applied: false, routing: current.running ? current.routing : null };
        } catch {
          return { applied: false, routing: null };
        }
      }
    },

    loadPad(bank: PadBank, pad: PadIndex, source: TrackSource, region: SampleRegion | null, onComplete) {
      const id = padId(bank, pad);
      resolvePath(source)
        .then(path => {
          if (disposed) return;
          const job = path === null ? 0 : fail('loadPadFile', mod.loadPadFile(id, path, region?.startSecs ?? -1, region?.endSecs ?? -1));
          if (job > 0 && onComplete) padLoads.set(job, onComplete);
          else if (job <= 0) onComplete?.(false);
        })
        .catch((e: unknown) => {
          if (disposed) return;
          onError(`pad source failed: ${e instanceof Error ? e.message : String(e)}`);
          onComplete?.(false);
        });
    },
    triggerPad(bank, pad, velocity) {
      const id = padId(bank, pad);
      const v = Math.max(0, Math.min(127, velocity)) / 127;
      padVelocity.set(id, v);
      fail('padOn', mod.padOn(id, v, -1));
    },
    releasePad: (bank, pad) => void fail('padOff', mod.padOff(padId(bank, pad), -1)),
    setNoteRepeat(bank, pad, division, swing) {
      const id = padId(bank, pad);
      if (division === null) {
        send({ type: 'noteRepeat', pad: null });
        return;
      }
      send({ type: 'noteRepeat', pad: id, intervalBeats: NOTE_REPEAT_BEATS[division], swing, velocity: padVelocity.get(id) ?? 0.8 });
    },
    setBpm: bpm => void send({ type: 'setBpm', bpm }),

    subscribe(listener: EngineListener) {
      listeners.add(listener);
      listener(snapshot);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    dispose() {
      disposed = true;
      subscriptions.forEach(s => s.remove());
      listeners.clear();
      padLoads.clear();
      mod.stop().catch(() => {});
    },
  };
  return engine;
}
