import assert from 'node:assert/strict';
import test from 'node:test';
import type { AcervoInstrument } from '../../library/acervo.ts';
import { instrumentCredits, instrumentDisplayName, licenseUrl, linkSegments, soundOptions, type SoundOption } from './sound-catalog.ts';
import { soundCardText } from './sound-card.ts';

const MB = 1024 * 1024;
const live = (name: string, packName: string, family: AcervoInstrument['family'] = 'winds', extra: Partial<AcervoInstrument> = {}): AcervoInstrument => ({
  itemId: name, name, packId: packName, packName, family, zoneCount: 51, totalBytes: 13 * MB, keyRange: [0, 127], velocityLayers: 1,
  license: 'CC0-1.0', attribution: null, ...extra,
});
const acervoOption = (instrument: AcervoInstrument): SoundOption => ({ kind: 'acervo', id: `acervo:${instrument.itemId}`, voice: 'piano', instrument });

test('the live Acervo packs get friendly names instead of raw file names', () => {
  const cases: [string, string, string][] = [
    ['meta-piano', 'Meta Open Sound - Piano 1.0.0', 'Piano (Meta Open Sound)'],
    ['TenorSaxophone-20200717', 'FreePats - Sax Tenor', 'Saxofone tenor'],
    ['TubularBells 20241130', 'FreePats - Sinos Tubulares', 'Sinos tubulares'],
    ['MuldjordKit 20201018', 'FreePats - Bateria Acústica MuldjordKit', 'Bateria acústica MuldjordKit'],
    ['Hang-D-minor 20220330', 'FreePats - Hang Ré Menor', 'Hang em Ré menor'],
    ['Clarinet-20190818', 'FreePats - Clarinete', 'Clarinete'],
    ['EGuitarFSBS-clean bridge small 20260807', 'FreePats - Guitarra Elétrica Clean', 'Guitarra elétrica limpa'],
    ['PickedBassYR 20190930', 'FreePats - Baixo Yamaha Palheta', 'Baixo Yamaha com palheta'],
  ];
  for (const [name, pack, expected] of cases) assert.equal(instrumentDisplayName({ name, packName: pack }), expected, name);
});

test('unknown packs fall back to the pack product or a cleaned item name, without dates or versions', () => {
  assert.equal(instrumentDisplayName({ name: 'Recorder-20200101', packName: 'FreePats - Flauta Doce 2.1' }), 'Flauta Doce');
  assert.equal(instrumentDisplayName({ name: 'organ', packName: 'Sarau Labs - Órgão v2.0' }), 'Órgão (Sarau Labs)');
  assert.equal(instrumentDisplayName({ name: 'Sax Tenor', packName: 'Sopros livres' }), 'Sax Tenor');
  assert.equal(instrumentDisplayName({ name: 'GrandPianoLite_20230101', packName: '' }), 'Grand Piano Lite');
  assert.equal(instrumentDisplayName({ name: 'mellotron-flute-1.2.0', packName: 'mellotron' }), 'mellotron flute');
});

test('a card shows the download size, not the sample count, before downloading', () => {
  const sax = live('TenorSaxophone-20200717', 'FreePats - Sax Tenor', 'winds', {
    attribution: 'FreePats - Sax Tenor · Versilian Studios LLC e FreePats. Licença: https://creativecommons.org/publicdomain/zero/1.0/',
  });
  const before = soundCardText(acervoOption(sax), { selected: false, plan: { bytes: 15 * MB, missingBytes: 15 * MB, zones: 21, allZones: 46 } });
  assert.equal(before.title, 'Saxofone tenor');
  assert.equal(before.status, 'Baixar · 15 MB');
  assert.equal(before.details, 'CC0-1.0');
  assert.doesNotMatch(`${before.details} ${before.status} ${before.accessibilityLabel}`, /amostras|https?:|Versilian/);
  assert.equal(before.accessibilityLabel, 'Saxofone tenor, Sopros, 15 MB para baixar, não baixado. Licença CC0-1.0.');

  const unplanned = soundCardText(acervoOption(sax), { selected: false });
  assert.equal(unplanned.status, 'Baixar · até 13 MB');

  const ready = soundCardText(acervoOption(sax), { selected: true, status: { state: 'ready', fraction: 1 }, plan: { bytes: 14 * MB, missingBytes: 0, zones: 21, allZones: 46 } });
  assert.equal(ready.status, 'Em uso');
  assert.equal(ready.details, '14 MB no aparelho · CC0-1.0');
  assert.equal(ready.accessibilityLabel, 'Saxofone tenor, Sopros, 14 MB no aparelho, em uso. Licença CC0-1.0.');

  const downloading = soundCardText(acervoOption(sax), { selected: false, status: { state: 'downloading', fraction: 0.2 }, plan: { bytes: 15 * MB, missingBytes: 15 * MB, zones: 21, allZones: 46 } });
  assert.equal(downloading.status, 'Baixando 20%');
  // Depois de cancelar (#3) o card volta a oferecer o download.
  const cancelled = soundCardText(acervoOption(sax), { selected: false, status: { state: 'idle', fraction: 0 }, plan: { bytes: 15 * MB, missingBytes: 15 * MB, zones: 21, allZones: 46 } });
  assert.equal(cancelled.status, 'Baixar · 15 MB');
});

test('synthesized sounds keep their short labels', () => {
  const [piano] = soundOptions('keys', []);
  const text = soundCardText(piano, { selected: true });
  assert.equal(text.accessibilityLabel, 'Piano Sarau, Teclas, sintetizado. Em uso.');
});

test('credits keep the full attribution with tappable links and the license page', () => {
  const kit = live('MuldjordKit 20201018', 'FreePats - Bateria Acústica MuldjordKit', 'drums', {
    license: 'CC-BY-4.0', attribution: 'Lars Muldjord. Fonte: https://freepats.zenvoid.org/Percussion/acoustic-drum-kit.html.',
  });
  const credits = instrumentCredits(kit);
  assert.equal(credits.title, 'Bateria acústica MuldjordKit');
  assert.equal(credits.pack, 'FreePats - Bateria Acústica MuldjordKit');
  assert.equal(credits.licenseUrl, 'https://creativecommons.org/licenses/by/4.0/');
  assert.deepEqual(linkSegments(credits.attribution!), [
    { text: 'Lars Muldjord. Fonte: ' },
    { text: 'https://freepats.zenvoid.org/Percussion/acoustic-drum-kit.html', url: 'https://freepats.zenvoid.org/Percussion/acoustic-drum-kit.html' },
    { text: '.' },
  ]);
  assert.equal(licenseUrl('CC0-1.0'), 'https://creativecommons.org/publicdomain/zero/1.0/');
  assert.equal(licenseUrl('CC-BY-SA-3.0'), 'https://creativecommons.org/licenses/by-sa/3.0/');
  assert.equal(licenseUrl('GPL-3.0-or-later'), 'https://spdx.org/licenses/GPL-3.0-or-later.html');
  assert.equal(licenseUrl(''), null);
});
