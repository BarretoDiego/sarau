import assert from 'node:assert/strict';
import test from 'node:test';
import { drumPattern } from './drum-pattern.ts';
import { beatSubdivision, DRUM_GROOVES, dynamicVelocity, grooveMatches, stringPhrasePlan } from './performance-settings.ts';

test('dynamics apply to attack while preserving the normalized engine range', () => {
  assert.equal(dynamicVelocity('responsive', 0.9), 0.9);
  assert.ok(dynamicVelocity('soft', 0.9) < 0.9);
  assert.equal(dynamicVelocity('strong', 0.9), 1);
});

test('string phrase plans use the configured order, speed, and beat division', () => {
  const notes = [40, 45, 50, 55, 59, 64];
  const options = { bpm: 120, division: 'eighth', dynamics: 'responsive', spread: 'natural' } as const;
  const down = stringPhrasePlan(notes, { ...options, style: 'strum', direction: 'down' });
  const up = stringPhrasePlan(notes, { ...options, style: 'strum', direction: 'up', spread: 'open' });
  const pick = stringPhrasePlan(notes, { ...options, style: 'picking', direction: 'up' });
  assert.deepEqual(down.map(attack => attack.note), notes);
  assert.deepEqual(up.map(attack => attack.note), [...notes].reverse());
  assert.ok(up[1].offsetMs > down[1].offsetMs);
  assert.ok(up.every(attack => attack.durationMs > 0));
  assert.deepEqual(pick.map(attack => attack.offsetMs), [0, 250, 500, 750]);
  assert.equal(beatSubdivision(120, 'sixteenth'), 125);
});

test('drum groove presets produce distinct patterns and remain editable by piece', () => {
  const patterns = DRUM_GROOVES.map(groove => {
    assert.ok(grooveMatches([...groove.placements], groove.placements));
    const edited = groove.placements.map((placement, index) => index === 0 ? null : placement);
    assert.ok(!grooveMatches(edited, groove.placements));
    const pattern = drumPattern(groove.placements);
    assert.ok(pattern);
    return JSON.stringify(pattern);
  });
  assert.equal(new Set(patterns).size, DRUM_GROOVES.length);
});

test('autoplay patterns fill one 4/4 bar on the chord strings', async () => {
  const { autoplayBar, barMs } = await import('./performance-settings.ts');
  const notes = [40, 45, 50, 55, 59, 64];
  const pop = autoplayBar(notes, 'pop', 120, 'responsive', 'natural');
  assert.ok(pop.every(hit => notes.includes(hit.note)));
  assert.ok(pop.at(-1)!.offsetMs < barMs(120), 'stays inside the bar');
  assert.equal(pop[0].note, 40, 'bar starts with a down strum from the bass');
  const firstUp = pop.find(hit => hit.offsetMs >= 750 && hit.offsetMs < 800);
  assert.equal(firstUp?.note, 64, 'up strums start on the treble string');
  const picking = autoplayBar(notes, 'picking', 120, 'responsive', 'natural');
  assert.equal(picking.length, 8);
  assert.equal(picking[0].note, 40);
  assert.deepEqual(picking.map(hit => hit.offsetMs), [0, 250, 500, 750, 1000, 1250, 1500, 1750]);
  const bass = autoplayBar([40, 47, 52, 55], 'ballad', 90, 'soft', 'tight');
  assert.ok(bass.every(hit => hit.velocity <= 0.84 * 0.64 + 1e-9));
});
