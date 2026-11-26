import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contrastRatio, deriveArtworkPalette } from '../vendor/vitrola/artwork-palette.ts';
import { blendPalettes, crossfaderWeight, mixHex } from './palette-blend.ts';

test('mixHex interpolates per channel and clamps t', () => {
  assert.equal(mixHex('#000000', '#ffffff', 0), '#000000');
  assert.equal(mixHex('#000000', '#ffffff', 1), '#ffffff');
  assert.equal(mixHex('#000000', '#ffffff', 0.5), '#808080');
  assert.equal(mixHex('#102030', '#302010', 2), '#302010');
});

test('crossfader position maps to deck B weight', () => {
  assert.equal(crossfaderWeight(-1), 0);
  assert.equal(crossfaderWeight(0), 0.5);
  assert.equal(crossfaderWeight(1), 1);
  assert.equal(crossfaderWeight(-3), 0);
});

test('blendPalettes follows the crossfader: full A, full B and the midpoint', () => {
  const a = deriveArtworkPalette({ coverArt: 'deck-a', title: 'A' }, 'dark');
  const b = deriveArtworkPalette({ coverArt: 'deck-b', title: 'B' }, 'dark');
  assert.deepEqual(blendPalettes(a, b, -1).hero, a.hero);
  assert.deepEqual(blendPalettes(a, b, 1).hero, b.hero);
  assert.equal(blendPalettes(a, b, 0).hero[0], mixHex(a.hero[0], b.hero[0], 0.5));
  assert.equal(blendPalettes(a, b, 0).glow, mixHex(a.glow, b.glow, 0.5));
});

test('blended text colors keep WCAG AA over the blended hero in dark and light', () => {
  const seeds = ['al-1', 'al-2', 'al-3', 'al-4', 'al-5', 'al-6'];
  for (const scheme of ['dark', 'light'] as const) {
    for (let i = 0; i < seeds.length - 1; i++) {
      const a = deriveArtworkPalette({ coverArt: seeds[i] }, scheme);
      const b = deriveArtworkPalette({ coverArt: seeds[i + 1] }, scheme);
      for (const x of [-1, -0.5, 0, 0.35, 1]) {
        const p = blendPalettes(a, b, x);
        assert.ok(contrastRatio(p.ink, p.hero[0]) >= 4.5, `ink ${scheme} ${x}`);
        assert.ok(contrastRatio(p.muted, p.hero[0]) >= 4.5, `muted ${scheme} ${x}`);
        assert.ok(contrastRatio(p.accent, p.hero[0]) >= 4.5, `accent ${scheme} ${x}`);
      }
    }
  }
});
