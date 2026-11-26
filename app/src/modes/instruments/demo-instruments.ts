/**
 * Acervo simulado do modo demonstração: os instrumentos SFZ reais do homelab, com zonas e
 * downloads falsos (o `DemoEngine` aceita qualquer caminho). Serve para ver o fluxo sem servidor.
 */
import type { AcervoInstrument, AcervoInstrumentZone } from '../../library/acervo.ts';
import type { BlobDownloader, InstrumentCacheClient } from '../../library/instrument-cache.ts';

const MB = 1024 * 1024;
const instrument = (itemId: string, name: string, family: AcervoInstrument['family'], zoneCount: number, megabytes: number,
  keyRange: [number, number], velocityLayers: number, packName: string, license = 'CC0-1.0', attribution: string | null = null): AcervoInstrument => ({
  itemId, name, packId: `demo-pack-${itemId}`, packName, family, zoneCount, totalBytes: Math.round(megabytes * MB), keyRange, velocityLayers, license, attribution,
});

export const DEMO_ACERVO_INSTRUMENTS: readonly AcervoInstrument[] = [
  instrument('demo-piano', 'Piano', 'keys', 88, 212, [21, 108], 2, 'Meta Open Sound - Piano 1.0.0'),
  instrument('demo-sax', 'Sax Tenor', 'winds', 24, 38, [44, 75], 1, 'Sopros livres'),
  instrument('demo-clarinet', 'Clarinete', 'winds', 22, 31, [50, 89], 1, 'Sopros livres'),
  instrument('demo-hang', 'Hang Ré Menor', 'mallets', 9, 12, [50, 74], 2, 'Percussão melódica'),
  instrument('demo-bells', 'Sinos Tubulares', 'mallets', 18, 54, [60, 77], 1, 'Orquestra livre', 'CC-BY-4.0', 'Gravado por um coletivo de orquestras livres'),
  instrument('demo-steel', 'Violão Aço', 'strings', 30, 64, [40, 84], 2, 'Cordas livres'),
  instrument('demo-nylon', 'Violão Nylon', 'strings', 30, 58, [40, 84], 2, 'Cordas livres'),
  instrument('demo-electric', 'Guitarra Elétrica Clean', 'strings', 32, 47, [40, 86], 1, 'Cordas livres'),
  instrument('demo-harp', 'Harpa', 'strings', 36, 71, [24, 103], 1, 'Orquestra livre', 'CC-BY-4.0', 'Gravado por um coletivo de orquestras livres'),
  instrument('demo-bass-pick', 'Baixo Yamaha Palheta', 'bass', 24, 33, [28, 67], 2, 'Graves livres'),
  instrument('demo-bass-finger', 'Baixo Yamaha Dedilhado', 'bass', 24, 31, [28, 67], 2, 'Graves livres'),
  instrument('demo-muldjord', 'MuldjordKit', 'drums', 64, 180, [35, 59], 4, 'MuldjordKit', 'CC-BY-4.0', 'Lars Muldjord'),
];

const DEMO_DRUM_PIECES = ['kick', 'snare', 'closedHat', 'openHat', 'floorTom', 'rackTom', 'clap', 'crash'] as const;

function demoZones(item: AcervoInstrument): AcervoInstrumentZone[] {
  const [low, high] = item.keyRange;
  const zones = Math.max(1, Math.round(item.zoneCount / Math.max(1, item.velocityLayers)));
  const width = Math.max(1, Math.ceil((high - low + 1) / zones));
  const bytes = Math.round(item.totalBytes / item.zoneCount);
  const out: AcervoInstrumentZone[] = [];
  for (let layer = 0; layer < item.velocityLayers; layer++) {
    const lovel = Math.round(layer * 127 / item.velocityLayers) + 1;
    const hivel = Math.round((layer + 1) * 127 / item.velocityLayers);
    for (let lokey = low; lokey <= high; lokey += width) {
      const hikey = Math.min(high, lokey + width - 1);
      out.push({
        itemId: `${item.itemId}-${lokey}-${layer}`, sha256: `${item.itemId}-${lokey}-${layer}`, bytes, container: 'flac',
        lokey, hikey, rootKey: Math.round((lokey + hikey) / 2), lovel, hivel, tuneCents: 0, gainDb: 0,
        seqPosition: 1, seqLength: 1, randLo: 0, randHi: 1, loopMode: 'no_loop', loopStart: null, loopEnd: null,
        piece: item.family === 'drums' ? DEMO_DRUM_PIECES[out.length % DEMO_DRUM_PIECES.length] : null,
      });
    }
  }
  return out;
}

export const demoInstrumentClient: InstrumentCacheClient = {
  listInstruments: async () => [...DEMO_ACERVO_INSTRUMENTS],
  async instrumentZones(itemId) {
    const item = DEMO_ACERVO_INSTRUMENTS.find(candidate => candidate.itemId === itemId);
    if (!item) throw new Error('Instrumento não encontrado.');
    return { itemId, name: item.name, family: item.family, packId: item.packId, zones: demoZones(item), warnings: [] };
  },
  blobUrl: sha256 => `demo://acervo/${sha256}`,
  headers: () => ({}),
};

/** Simula um download de ~25 ms por blob. */
export const demoDownloader: BlobDownloader = (_url, _headers, cacheKey) => new Promise(resolve => {
  setTimeout(() => resolve(`demo-cache/${cacheKey}`), 25);
});
