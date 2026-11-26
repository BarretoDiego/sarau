/**
 * Catálogo de sons dos Instrumentos (seletor "Som"): timbres sintetizados do Sarau + instrumentos
 * do Acervo compatíveis (`docs/instrument-zones.md` §3), a escolha persistida por instrumento e os
 * ajustes de execução. Sem React: o estado vive em `instrument-sounds.tsx`.
 */
import { NEUTRAL_PIECE, NEUTRAL_TWEAK, type VoiceTweak } from '../../engine/instrument-params.ts';
import type { InstrumentVoiceId } from '../../engine/types.ts';
import type { AcervoInstrument } from '../../library/acervo.ts';
import { compatibleInstruments, type SarauInstrumentKind } from '../../library/instrument-cache.ts';
import { formatDecimal } from '../../ui/format.ts';
import type { StringVoice } from './melodic-theory.ts';

export type SoundSlot = SarauInstrumentKind;

export type SoundChoice =
  | { source: 'synth'; voice: InstrumentVoiceId }
  | { source: 'acervo'; voice: InstrumentVoiceId; itemId: string; name: string };

/** Sample de uma peça da bateria (arquivo já no cache do aparelho). */
export type DrumPieceSample = { title: string; path: string };

export type SoundPrefs = {
  version: 1;
  choices: Record<SoundSlot, SoundChoice>;
  tweaks: Record<SoundSlot, VoiceTweak>;
  drumPieces: Partial<Record<number, DrumPieceSample>>;
};

export type SynthOption = { id: string; voice: InstrumentVoiceId; name: string; family: string; description: string };

export const SYNTH_OPTIONS: Record<SoundSlot, readonly SynthOption[]> = {
  keys: [
    { id: 'synth:piano', voice: 'piano', name: 'Piano Sarau', family: 'Teclas', description: 'Piano sintetizado, leve e pronto na hora.' },
  ],
  strings: [
    { id: 'synth:nylon', voice: 'nylon', name: 'Violão nylon', family: 'Cordas dedilhadas', description: 'Sintetizado' },
    { id: 'synth:steel', voice: 'steel', name: 'Violão aço', family: 'Cordas dedilhadas', description: 'Sintetizado' },
    { id: 'synth:electric', voice: 'electric', name: 'Guitarra elétrica', family: 'Cordas dedilhadas', description: 'Sintetizado' },
    { id: 'synth:bass', voice: 'bass', name: 'Baixo', family: 'Graves', description: 'Sintetizado' },
    { id: 'synth:strings', voice: 'strings', name: 'Cordas de arco', family: 'Orquestra', description: 'Sintetizado' },
  ],
  drums: [
    { id: 'synth:drums', voice: 'drums', name: 'Kit Sarau', family: 'Bateria', description: 'Bateria sintetizada de 8 peças.' },
  ],
};

export const FAMILY_LABELS: Record<AcervoInstrument['family'], string> = {
  keys: 'Teclas', strings: 'Cordas', bass: 'Baixo', drums: 'Bateria', winds: 'Sopros',
  mallets: 'Percussão melódica', orchestral: 'Orquestra', other: 'Outros',
};

export function defaultPrefs(): SoundPrefs {
  return {
    version: 1,
    choices: {
      keys: { source: 'synth', voice: 'piano' },
      strings: { source: 'synth', voice: 'nylon' },
      drums: { source: 'synth', voice: 'drums' },
    },
    tweaks: { keys: { ...NEUTRAL_TWEAK }, strings: { ...NEUTRAL_TWEAK }, drums: neutralDrumTweak() },
    drumPieces: {},
  };
}

export function neutralDrumTweak(): VoiceTweak {
  return { ...NEUTRAL_TWEAK, pieces: Array.from({ length: 8 }, () => ({ ...NEUTRAL_PIECE })) };
}

const SLOT_VOICES: Record<SoundSlot, readonly InstrumentVoiceId[]> = {
  keys: ['piano'],
  strings: ['nylon', 'steel', 'electric', 'bass', 'strings'],
  drums: ['drums'],
};

function finite(value: unknown, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function parseTweak(value: unknown, drums: boolean): VoiceTweak {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<VoiceTweak>;
  const ms = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(4000, v)) : null;
  const tweak: VoiceTweak = { volume: finite(raw.volume, 1, 0, 2), attackMs: ms(raw.attackMs), releaseMs: ms(raw.releaseMs) };
  if (drums) {
    tweak.pieces = Array.from({ length: 8 }, (_, index) => {
      const piece = (Array.isArray(raw.pieces) ? raw.pieces[index] : undefined) as Partial<typeof NEUTRAL_PIECE> | undefined;
      return { volume: finite(piece?.volume, 1, 0, 2), tuneSemitones: Math.round(finite(piece?.tuneSemitones, 0, -12, 12)) };
    });
  }
  return tweak;
}

function parseChoice(slot: SoundSlot, value: unknown): SoundChoice {
  const fallback = defaultPrefs().choices[slot];
  if (!value || typeof value !== 'object') return fallback;
  const raw = value as Partial<SoundChoice> & { itemId?: unknown; name?: unknown };
  if (!raw.voice || !SLOT_VOICES[slot].includes(raw.voice)) return fallback;
  if (raw.source === 'acervo' && typeof raw.itemId === 'string' && raw.itemId) {
    return { source: 'acervo', voice: raw.voice, itemId: raw.itemId, name: typeof raw.name === 'string' ? raw.name : 'Instrumento do Acervo' };
  }
  return { source: 'synth', voice: raw.voice };
}

/** Lê as preferências persistidas, descartando o que não for válido. */
export function parsePrefs(raw: string | null): SoundPrefs {
  const prefs = defaultPrefs();
  if (!raw) return prefs;
  let value: Partial<SoundPrefs>;
  try { value = JSON.parse(raw) as Partial<SoundPrefs>; } catch { return prefs; }
  if (!value || value.version !== 1) return prefs;
  for (const slot of ['keys', 'strings', 'drums'] as const) {
    prefs.choices[slot] = parseChoice(slot, value.choices?.[slot]);
    prefs.tweaks[slot] = parseTweak(value.tweaks?.[slot], slot === 'drums');
  }
  for (const [key, sample] of Object.entries(value.drumPieces ?? {})) {
    const piece = Number(key);
    if (Number.isInteger(piece) && piece >= 0 && piece < 8 && sample && typeof sample.path === 'string' && sample.path) {
      prefs.drumPieces[piece] = { title: typeof sample.title === 'string' ? sample.title : 'Sample', path: sample.path };
    }
  }
  return prefs;
}

/** Voz das Cordas que recebe um instrumento do Acervo (afinação e desenho das cordas). */
export function stringVoiceFor(instrument: Pick<AcervoInstrument, 'name' | 'family'>): StringVoice {
  const name = instrument.name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  if (instrument.family === 'bass' || /\bbaixo\b|\bbass\b/.test(name)) return 'bass';
  if (/nylon/.test(name)) return 'nylon';
  if (/\baco\b|steel|folk|acoustic/.test(name)) return 'steel';
  if (/eletric|electric|guitarra|guitar/.test(name)) return 'electric';
  if (/violin|violino|viola|cello|violoncelo|arco|ensemble|orquest|orchestr|contrabaixo/.test(name)) return 'strings';
  return 'nylon';
}

/** Voz do motor para uma opção do Acervo neste instrumento. */
export function voiceForAcervo(slot: SoundSlot, instrument: Pick<AcervoInstrument, 'name' | 'family'>): InstrumentVoiceId {
  return slot === 'keys' ? 'piano' : slot === 'drums' ? 'drums' : stringVoiceFor(instrument);
}

export function choiceId(choice: SoundChoice) {
  return choice.source === 'synth' ? `synth:${choice.voice}` : `acervo:${choice.itemId}`;
}

export type SoundOption =
  | ({ kind: 'synth' } & SynthOption)
  | { kind: 'acervo'; id: string; voice: InstrumentVoiceId; instrument: AcervoInstrument };

/** Opções do seletor: sintetizados primeiro, depois o Acervo da família compatível. */
export function soundOptions(slot: SoundSlot, instruments: readonly AcervoInstrument[]): SoundOption[] {
  return [
    ...SYNTH_OPTIONS[slot].map(option => ({ kind: 'synth' as const, ...option })),
    ...compatibleInstruments(slot, instruments).map(instrument => ({
      kind: 'acervo' as const, id: `acervo:${instrument.itemId}`, voice: voiceForAcervo(slot, instrument), instrument,
    })),
  ];
}

export function optionChoice(option: SoundOption): SoundChoice {
  return option.kind === 'synth' ? { source: 'synth', voice: option.voice }
    : { source: 'acervo', voice: option.voice, itemId: option.instrument.itemId, name: instrumentDisplayName(option.instrument) };
}

/** Vozes do motor que uma escolha deixa com timbre do Acervo (as outras do mesmo slot voltam ao sintetizado). */
export function voicesToReset(slot: SoundSlot, previous: SoundChoice, next: SoundChoice): InstrumentVoiceId[] {
  if (previous.source !== 'acervo') return [];
  if (next.source === 'acervo' && next.voice === previous.voice) return [];
  return SLOT_VOICES[slot].includes(previous.voice) ? [previous.voice] : [];
}

export function formatBytes(bytes: number) {
  if (!(bytes > 0)) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${formatDecimal(bytes / 1024 / 1024, bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${formatDecimal(bytes / 1024 / 1024 / 1024, 1)} GB`;
}

/**
 * Nomes de exibição dos packs conhecidos do Acervo (pelo nome do item, depois pelo do pack).
 * O nome cru do arquivo ("TenorSaxophone-20200717") fica só nos créditos.
 */
const CURATED_NAMES: readonly (readonly [RegExp, string])[] = [
  [/^meta-?piano\b/, 'Piano (Meta Open Sound)'],
  [/^meta-?nylon/, 'Violão nylon (Meta Open Sound)'],
  [/^meta-?steel/, 'Violão aço (Meta Open Sound)'],
  [/^tenor-?sax/, 'Saxofone tenor'],
  [/^tubular-?bells/, 'Sinos tubulares'],
  [/^muldjord-?kit/, 'Bateria acústica MuldjordKit'],
  [/^hang-?d-?minor/, 'Hang em Ré menor'],
  [/^clarinet/, 'Clarinete'],
  [/^concert-?harp/, 'Harpa de concerto'],
  [/^finger-?bass-?yr/, 'Baixo Yamaha dedilhado'],
  [/^picked-?bass-?yr/, 'Baixo Yamaha com palheta'],
  [/^e-?guitar.*\bclean\b/, 'Guitarra elétrica limpa'],
];

/** Tira data (`20200717`) e versão (`1.0.0`, `v2`) do fim de um nome. */
function stripVersion(name: string) {
  let out = name.trim();
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(/[\s_-]*\(?(?:19|20)\d{6}\)?$/, '')
      .replace(/[\s_-]*\(?v?\d+(?:\.\d+){1,3}\)?$/i, '')
      .trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

/** "TenorSaxophone-20200717" → "Tenor Saxophone". */
function humanize(name: string) {
  return stripVersion(name)
    .replace(/([a-zà-ÿ])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Nome cru: data/versão, camelCase colado, hífen/sublinhado ou tudo minúsculo. */
function looksRaw(name: string) {
  return /\d{6,}|\d+\.\d+|[a-z][A-Z]|[_-]/.test(name) || name === name.toLowerCase();
}

/**
 * Nome amigável de um instrumento do Acervo para cards, botão "Som" e leitores de tela:
 * mapa curado → produto do pack ("FreePats - Sax Tenor" → "Sax Tenor"; um nome de uma palavra
 * leva o fornecedor: "Piano (Meta Open Sound)") → nome do item, sem datas nem versões.
 */
export function instrumentDisplayName(instrument: Pick<AcervoInstrument, 'name' | 'packName'>): string {
  const item = instrument.name.trim();
  const pack = (instrument.packName ?? '').trim();
  const key = (text: string) => text.toLowerCase().replace(/\s+/g, '-');
  for (const [pattern, label] of CURATED_NAMES) {
    if (pattern.test(key(item))) return label;
  }
  const dash = pack.indexOf(' - ');
  if (dash > 0) {
    const vendor = pack.slice(0, dash).trim();
    const product = stripVersion(pack.slice(dash + 3));
    if (product) return /\s/.test(product) ? product : `${product} (${vendor})`;
  }
  if (item && !looksRaw(item)) return item;
  return humanize(item) || stripVersion(pack) || 'Instrumento do Acervo';
}

/** Página da licença (Creative Commons conhecidas; senão a página SPDX). */
export function licenseUrl(license: string): string | null {
  const id = license.trim();
  if (!id) return null;
  if (/^CC0-1\.0$/i.test(id)) return 'https://creativecommons.org/publicdomain/zero/1.0/';
  const cc = /^CC-(BY(?:-(?:NC|SA|ND))*)-(\d\.\d)$/i.exec(id);
  if (cc) return `https://creativecommons.org/licenses/${cc[1].toLowerCase()}/${cc[2]}/`;
  return /^[A-Za-z0-9.+-]+$/.test(id) ? `https://spdx.org/licenses/${id}.html` : null;
}

/** Texto com URLs separadas, para mostrar os endereços da atribuição como links. */
export function linkSegments(text: string): { text: string; url?: string }[] {
  const out: { text: string; url?: string }[] = [];
  let last = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const url = match[0].replace(/[.,;:!?)\]]+$/, '');
    const start = match.index ?? 0;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: url, url });
    last = start + url.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export type InstrumentCredits = {
  title: string; pack: string; item: string; license: string; licenseUrl: string | null; attribution: string | null;
};

/** Créditos completos de um instrumento (área "Créditos" do seletor). */
export function instrumentCredits(instrument: AcervoInstrument): InstrumentCredits {
  return {
    title: instrumentDisplayName(instrument),
    pack: instrument.packName,
    item: instrument.name,
    license: instrument.license,
    licenseUrl: licenseUrl(instrument.license),
    attribution: instrument.attribution?.trim() || null,
  };
}

/** Paleta por família para os cards sem arte (sem marcas, só cor e monograma). */
export const FAMILY_COLORS: Record<string, readonly [string, string]> = {
  keys: ['#3B2F4A', '#1C1726'], strings: ['#4A3324', '#1F160F'], bass: ['#2B3346', '#141A26'], drums: ['#3A2A2A', '#1A1213'],
  winds: ['#2E4136', '#121D17'], mallets: ['#43402A', '#1D1B10'], orchestral: ['#45293A', '#1E1119'], other: ['#2F3B43', '#141A1F'],
};
