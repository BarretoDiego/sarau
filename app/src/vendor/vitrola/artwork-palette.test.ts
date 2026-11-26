// Vendored from apps/discoteca/expo-client/src/ui/artwork-palette.test.ts — keep in sync until extracted to a shared package
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contrastRatio, deriveArtworkPalette } from './artwork-palette.ts';

test('deriveArtworkPalette guarantees WCAG AA contrast (>= 4.5:1) in dark and light modes', () => {
  const seeds = [
    { coverArt: 'al-1', title: 'Kind of Blue', artist: 'Miles Davis' },
    { coverArt: 'al-2', title: 'White Album', artist: 'The Beatles' },
    { coverArt: 'al-3', title: 'Dark Side', artist: 'Pink Floyd' },
    { coverArt: 'al-4', title: 'Transa', artist: 'Caetano Veloso' },
    { coverArt: 'al-5', title: 'Random Access Memories', artist: 'Daft Punk' },
    null,
  ];

  for (const seed of seeds) {
    for (const scheme of ['dark', 'light'] as const) {
      const palette = deriveArtworkPalette(seed, scheme);
      assert.equal(palette.hero.length, 3);
      assert.ok(contrastRatio(palette.ink, palette.hero[0]) >= 4.5, `ink contrast failed for ${scheme}`);
      assert.ok(contrastRatio(palette.muted, palette.hero[0]) >= 4.5, `muted contrast failed for ${scheme}`);
      assert.ok(contrastRatio(palette.accent, palette.hero[0]) >= 4.5, `accent contrast failed for ${scheme}`);
    }
  }
});
