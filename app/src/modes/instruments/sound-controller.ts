/**
 * Estado e fluxo do seletor de Som dos Instrumentos, sem React (testável com o `DemoEngine`).
 *
 * Escolher um instrumento do Acervo: baixa as zonas que faltam (com progresso e cancelamento),
 * manda `loadInstrumentZones` e só então troca a escolha. O som atual continua tocando durante
 * todo o processo; uma falha mantém o som anterior e marca o card com "tentar de novo".
 */
import { NEUTRAL_TWEAK, type VoiceTweak } from '../../engine/instrument-params.ts';
import type { AppEngine, InstrumentVoiceId, PadBank, TrackSource } from '../../engine/types.ts';
import type { AcervoInstrument, AcervoInstrumentZone } from '../../library/acervo.ts';
import {
  InstrumentDownloadCancelled, blobCacheKey, type CacheIndexStore, type InstrumentCache, type InstrumentCacheClient,
} from '../../library/instrument-cache.ts';
import {
  choiceId, defaultPrefs, instrumentDisplayName, optionChoice, parsePrefs, voicesToReset,
  type SoundChoice, type SoundOption, type SoundPrefs, type SoundSlot,
} from './sound-catalog.ts';

/** Banco dos pads 128–143 (bateria dos Instrumentos), fora dos bancos A–H do usuário. */
export const DRUM_PAD_BANK = 8 as unknown as PadBank;
const SLOTS = ['keys', 'strings', 'drums'] as const;

export type ItemStatus = { state: 'idle' | 'downloading' | 'ready' | 'error'; fraction: number; error?: string };
export type SlotJob = { optionId: string; name: string; phase: 'download' | 'decode'; fraction: number };
export type AcervoAccess = 'demo' | 'paired' | 'unpaired';

export type SoundState = {
  loaded: boolean;
  prefs: SoundPrefs;
  access: AcervoAccess;
  instruments: AcervoInstrument[];
  catalog: 'idle' | 'loading' | 'ready' | 'error';
  catalogError: string | null;
  items: Record<string, ItemStatus>;
  jobs: Record<SoundSlot, SlotJob | null>;
  /** Escolha salva que não carregou nesta sessão (o instrumento toca o som sintetizado). */
  slotErrors: Record<SoundSlot, string | null>;
  drumBusy: boolean;
  /** Opção em prévia no seletor. */
  previewing: string | null;
  /** Tamanho real a baixar por item (só as zonas tocadas), quando já conhecido. */
  plans: Record<string, DownloadPlan>;
};

export type DownloadPlan = { bytes: number; missingBytes: number; zones: number; allZones: number };

type Engine = Pick<AppEngine, 'loadInstrumentZones' | 'resetInstrumentVoice' | 'setInstrumentVoiceParams' | 'loadPad' | 'previewPlay' | 'previewStop' | 'subscribePreview'>;

export type SoundControllerOptions = {
  engine: Engine;
  cache: InstrumentCache;
  client: InstrumentCacheClient | null;
  access: AcervoAccess;
  prefsStore: CacheIndexStore;
  catalogStore: CacheIndexStore;
  /** Leva uma origem da biblioteca a um arquivo local (cache do módulo nativo), ou null. */
  resolveLocal: (source: TrackSource) => Promise<string | null>;
  exists?: (path: string) => boolean;
  /** Espera depois de `resetInstrumentVoice` antes de reaplicar ajustes (o motor reinstala o kit). */
  settleMs?: number;
};

function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isAbort(error: unknown) {
  return error instanceof Error && error.name === 'AbortError';
}

/** Zona usada na prévia de um instrumento (caixa/bumbo na bateria; Dó central nos melódicos). */
export function previewZone(zones: readonly AcervoInstrumentZone[], drums: boolean): AcervoInstrumentZone | null {
  const targets = drums ? [38, 36, 42] : [60];
  for (const note of targets) {
    const covering = zones.filter(zone => note >= zone.lokey && note <= zone.hikey)
      .sort((a, b) => Math.abs(100 - (a.lovel + a.hivel) / 2) - Math.abs(100 - (b.lovel + b.hivel) / 2));
    if (covering[0]) return covering[0];
  }
  return [...zones].sort((a, b) => Math.abs(a.rootKey - targets[0]) - Math.abs(b.rootKey - targets[0]))[0] ?? null;
}

/** Escolhas salvas com o nome cru do arquivo (versões antigas) passam a usar o nome amigável. */
function withDisplayNames(prefs: SoundPrefs, instruments: readonly AcervoInstrument[]): SoundPrefs {
  let changed = false;
  const choices = { ...prefs.choices };
  for (const slot of SLOTS) {
    const choice = choices[slot];
    if (choice.source !== 'acervo') continue;
    const instrument = instruments.find(item => item.itemId === choice.itemId);
    const name = instrument ? instrumentDisplayName(instrument) : choice.name;
    if (name !== choice.name) {
      choices[slot] = { ...choice, name };
      changed = true;
    }
  }
  return changed ? { ...prefs, choices } : prefs;
}

export class SoundController {
  private state: SoundState;
  private readonly listeners = new Set<(state: SoundState) => void>();
  private readonly aborts: Partial<Record<SoundSlot, AbortController>> = {};
  private writes: Promise<void> = Promise.resolve();
  private readonly settleMs: number;
  private unsubscribePreview: (() => void) | null = null;
  private disposed = false;

  private readonly options: SoundControllerOptions;

  constructor(options: SoundControllerOptions) {
    this.options = options;
    this.settleMs = options.settleMs ?? 300;
    this.state = {
      loaded: false, prefs: defaultPrefs(), access: options.access, instruments: [], catalog: 'idle', catalogError: null,
      items: {}, jobs: { keys: null, strings: null, drums: null }, slotErrors: { keys: null, strings: null, drums: null },
      drumBusy: false, previewing: null, plans: {},
    };
    this.unsubscribePreview = options.engine.subscribePreview(preview => {
      if (!preview && this.state.previewing) this.update({ previewing: null });
    });
  }

  getState(): SoundState { return this.state; }

  subscribe(listener: (state: SoundState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Lê preferências, catálogo salvo e o que já está no aparelho. */
  async init() {
    const [rawPrefs, rawCatalog, ready] = await Promise.all([
      this.options.prefsStore.load().catch(() => null),
      this.options.catalogStore.load().catch(() => null),
      this.options.cache.readyItems().catch(() => new Set<string>()),
    ]);
    let instruments: AcervoInstrument[] = [];
    try { instruments = rawCatalog ? JSON.parse(rawCatalog) as AcervoInstrument[] : []; } catch { instruments = []; }
    if (Array.isArray(instruments)) this.options.cache.observeCatalog(instruments);
    const items: Record<string, ItemStatus> = {};
    ready.forEach(itemId => { items[itemId] = { state: 'ready', fraction: 1 }; });
    const catalog = Array.isArray(instruments) ? instruments : [];
    this.update({ loaded: true, prefs: withDisplayNames(parsePrefs(rawPrefs), catalog), instruments: catalog, items });
  }

  async refreshCatalog() {
    const client = this.options.client;
    if (!client || this.state.catalog === 'loading') return;
    this.update({ catalog: 'loading', catalogError: null });
    try {
      const instruments = await client.listInstruments();
      // Fingerprints novos: zonas em cache de um instrumento que mudou no servidor são buscadas de novo.
      this.options.cache.observeCatalog(instruments);
      this.update({ instruments, catalog: 'ready', prefs: withDisplayNames(this.state.prefs, instruments) });
      void this.options.catalogStore.save(JSON.stringify(instruments)).catch(() => {});
    } catch (error) {
      this.update({ catalog: 'error', catalogError: errorText(error, 'Não foi possível listar os instrumentos do Acervo.') });
    }
  }

  /** Calcula (uma vez) quanto falta baixar de cada item, para os cards. */
  async plan(itemIds: readonly string[]) {
    for (const itemId of itemIds) {
      if (this.disposed) return;
      if (this.state.plans[itemId] && this.state.items[itemId]?.state !== 'downloading') continue;
      try {
        const plan = await this.options.cache.plan(itemId);
        this.update({ plans: { ...this.state.plans, [itemId]: plan } });
      } catch {
        // Sem servidor ou sem zonas: o card mostra o tamanho do pack.
      }
    }
  }

  /** Instala as escolhas salvas no motor (depois que o kit sintetizado ficou pronto). */
  async applySaved() {
    const { prefs } = this.state;
    await Promise.all(SLOTS.map(async slot => {
      const choice = prefs.choices[slot];
      if (choice.source !== 'acervo') return;
      const ok = await this.install(slot, choice.itemId, choice.name, choice.voice, false);
      if (!ok && !this.state.slotErrors[slot]) this.setSlotError(slot, `${choice.name} não carregou. Tocando o som do Sarau.`);
    }));
    this.reloadDrumPieces();
    for (const slot of SLOTS) this.applyTweak(slot);
  }

  async select(slot: SoundSlot, option: SoundOption) {
    const current = this.state.prefs.choices[slot];
    if (this.state.jobs[slot]?.phase === 'decode') return;
    if (choiceId(current) === option.id && !this.state.slotErrors[slot]) return;
    this.cancel(slot);
    const next = optionChoice(option);
    if (next.source === 'synth') {
      this.commit(slot, next);
      return;
    }
    await this.install(slot, next.itemId, next.name, next.voice, true);
  }

  /** Cancela o download em curso do instrumento (a decodificação não pode ser interrompida). */
  cancel(slot: SoundSlot) {
    const job = this.state.jobs[slot];
    if (!job || job.phase !== 'download') return;
    this.aborts[slot]?.abort();
  }

  setTweak(slot: SoundSlot, tweak: VoiceTweak) {
    this.update({ prefs: { ...this.state.prefs, tweaks: { ...this.state.prefs.tweaks, [slot]: tweak } } });
    this.persist();
    this.applyTweak(slot);
  }

  async assignDrumPiece(piece: number, source: TrackSource, title: string): Promise<boolean> {
    if (this.state.drumBusy) return false;
    this.update({ drumBusy: true });
    try {
      const path = await this.options.resolveLocal(source);
      if (!path) return false;
      const loaded = await this.loadPiece(piece, path, title);
      if (loaded) {
        this.update({ prefs: { ...this.state.prefs, drumPieces: { ...this.state.prefs.drumPieces, [piece]: { title, path } } } });
        this.persist();
      }
      return loaded;
    } catch {
      return false;
    } finally {
      this.update({ drumBusy: false });
    }
  }

  async resetDrumPiece(piece: number) {
    const drumPieces = { ...this.state.prefs.drumPieces };
    delete drumPieces[piece];
    this.update({ prefs: { ...this.state.prefs, drumPieces }, drumBusy: true });
    this.persist();
    try {
      this.options.engine.resetInstrumentVoice('drums');
      const choice = this.state.prefs.choices.drums;
      await this.settle();
      if (choice.source === 'acervo') await this.install('drums', choice.itemId, choice.name, 'drums', false);
      else {
        this.reloadDrumPieces();
        this.applyTweak('drums');
      }
    } finally {
      this.update({ drumBusy: false });
    }
  }

  /** Ouve uma amostra de um instrumento do Acervo (curta, na voz de prévia do motor). */
  async preview(option: SoundOption) {
    if (option.kind !== 'acervo') return;
    if (this.state.previewing === option.id) {
      this.options.engine.previewStop();
      this.update({ previewing: null });
      return;
    }
    this.update({ previewing: option.id });
    try {
      const entry = await this.options.cache.describe(option.instrument.itemId);
      const zone = previewZone(entry.zones, option.voice === 'drums');
      if (!zone || this.state.previewing !== option.id) return;
      const local = await this.options.cache.localBlob(zone.sha256);
      const client = this.options.client;
      const meta = { title: option.instrument.name, durationSecs: 4 };
      const source: TrackSource | null = local ? { kind: 'file', path: local, meta }
        : client ? { kind: 'url', url: client.blobUrl(zone.sha256), headers: client.headers(), cacheKey: blobCacheKey(zone.sha256), meta } : null;
      if (!source || this.state.previewing !== option.id) { this.update({ previewing: null }); return; }
      this.options.engine.previewPlay(source, { maxSecs: 4 });
    } catch (error) {
      this.update({ previewing: null, items: { ...this.state.items, [option.instrument.itemId]: { state: 'error', fraction: 0, error: errorText(error, 'Prévia indisponível.') } } });
    }
  }

  stopPreview() {
    if (!this.state.previewing) return;
    this.options.engine.previewStop();
    this.update({ previewing: null });
  }

  dispose() {
    this.disposed = true;
    SLOTS.forEach(slot => this.aborts[slot]?.abort());
    this.unsubscribePreview?.();
    this.listeners.clear();
  }

  flush() { return this.writes; }

  // ---------- internos ----------

  private async install(slot: SoundSlot, itemId: string, name: string, voice: InstrumentVoiceId, commitOnSuccess: boolean): Promise<boolean> {
    const controller = new AbortController();
    this.aborts[slot] = controller;
    const optionId = `acervo:${itemId}`;
    this.setJob(slot, { optionId, name, phase: 'download', fraction: 0 });
    this.setItem(itemId, { state: 'downloading', fraction: 0 });
    try {
      const prepared = await this.options.cache.prepare(itemId, {
        signal: controller.signal,
        onProgress: progress => {
          // Um download cancelado ainda pode terminar um blob em curso: não volta a "baixando".
          if (controller.signal.aborted) return;
          this.setItem(itemId, { state: 'downloading', fraction: progress.fraction });
          const job = this.state.jobs[slot];
          if (job?.optionId === optionId) this.setJob(slot, { ...job, fraction: progress.fraction });
        },
      });
      if (controller.signal.aborted) throw new InstrumentDownloadCancelled();
      this.setItem(itemId, { state: 'ready', fraction: 1 });
      const known = this.state.plans[itemId];
      if (known) this.update({ plans: { ...this.state.plans, [itemId]: { ...known, missingBytes: 0 } } });
      this.setJob(slot, { optionId, name, phase: 'decode', fraction: 1 });
      await this.options.engine.loadInstrumentZones(voice, prepared.zones);
      if (this.disposed) return false;
      this.setJob(slot, null);
      if (commitOnSuccess) this.commit(slot, { source: 'acervo', voice, itemId, name });
      else {
        this.setSlotError(slot, null);
        this.afterVoiceChange(slot, false);
      }
      return true;
    } catch (error) {
      if (this.disposed) return false;
      // A→B no mesmo slot: o job (e o progresso) já é de B; só limpa se ainda é desta instalação.
      if (this.aborts[slot] === controller && this.state.jobs[slot]?.optionId === optionId) this.setJob(slot, null);
      const downloadingElsewhere = () => SLOTS.some(other => this.state.jobs[other]?.optionId === optionId);
      if (isAbort(error)) {
        const ready = await this.options.cache.readyItems().catch(() => new Set<string>());
        if (!this.disposed && !downloadingElsewhere()) this.setItem(itemId, { state: ready.has(itemId) ? 'ready' : 'idle', fraction: 0 });
      } else if (!downloadingElsewhere()) {
        this.setItem(itemId, { state: 'error', fraction: 0, error: errorText(error, 'Não foi possível baixar o instrumento.') });
      }
      return false;
    } finally {
      if (this.aborts[slot] === controller) delete this.aborts[slot];
    }
  }

  /** Troca a escolha do slot (o motor já tem o som novo, ou ele é sintetizado). */
  private commit(slot: SoundSlot, next: SoundChoice) {
    const previous = this.state.prefs.choices[slot];
    const reset = voicesToReset(slot, previous, next);
    // Voltar ao sintetizado da mesma voz do Acervo também precisa de reset.
    if (next.source === 'synth' && previous.source === 'acervo' && previous.voice === next.voice && !reset.includes(next.voice)) reset.push(next.voice);
    reset.forEach(voice => this.options.engine.resetInstrumentVoice(voice));
    if (previous.voice !== next.voice) this.options.engine.setInstrumentVoiceParams(previous.voice, NEUTRAL_TWEAK);
    this.update({ prefs: { ...this.state.prefs, choices: { ...this.state.prefs.choices, [slot]: next } } });
    this.setSlotError(slot, null);
    this.persist();
    this.afterVoiceChange(slot, reset.length > 0);
  }

  private afterVoiceChange(slot: SoundSlot, waitForReset: boolean) {
    const apply = () => {
      if (this.disposed) return;
      if (slot === 'drums') this.reloadDrumPieces();
      this.applyTweak(slot);
    };
    if (waitForReset && this.settleMs > 0) setTimeout(apply, this.settleMs);
    else apply();
  }

  private applyTweak(slot: SoundSlot) {
    const voice = this.state.prefs.choices[slot].voice;
    this.options.engine.setInstrumentVoiceParams(voice, this.state.prefs.tweaks[slot]);
  }

  private reloadDrumPieces() {
    const exists = this.options.exists ?? (() => true);
    for (const [key, sample] of Object.entries(this.state.prefs.drumPieces)) {
      if (sample && exists(sample.path)) void this.loadPiece(Number(key), sample.path, sample.title);
    }
  }

  private loadPiece(piece: number, path: string, title: string) {
    return new Promise<boolean>(resolve => {
      this.options.engine.loadPad(DRUM_PAD_BANK, piece, { kind: 'file', path, meta: { title } }, null, resolve);
    });
  }

  private settle() {
    return this.settleMs > 0 ? new Promise(resolve => setTimeout(resolve, this.settleMs)) : Promise.resolve();
  }

  private setJob(slot: SoundSlot, job: SlotJob | null) {
    this.update({ jobs: { ...this.state.jobs, [slot]: job } });
  }

  private setItem(itemId: string, status: ItemStatus) {
    this.update({ items: { ...this.state.items, [itemId]: status } });
  }

  private setSlotError(slot: SoundSlot, message: string | null) {
    if (this.state.slotErrors[slot] === message) return;
    this.update({ slotErrors: { ...this.state.slotErrors, [slot]: message } });
  }

  private persist() {
    const raw = JSON.stringify(this.state.prefs);
    this.writes = this.writes.then(() => this.options.prefsStore.save(raw)).catch(() => {});
  }

  private update(patch: Partial<SoundState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener(this.state));
  }
}
