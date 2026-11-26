import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeckGesture } from './deck-gesture.ts';

function fixture() {
  const events: unknown[][] = [];
  return {
    events,
    engine: {
      scratchStart: (deck: number) => { events.push(['start', deck]); },
      scratchMove: (deck: number, delta: number) => { events.push(['move', deck, delta]); },
      scratchEnd: (deck: number) => { events.push(['end', deck]); },
      jog: (deck: number, velocity: number) => { events.push(['jog', deck, velocity]); },
    },
  };
}

test('one surface owns scratch and jog on each deck while the other deck stays independent', () => {
  const { engine, events } = fixture();
  const waveformA = createDeckGesture(engine, 0);
  const platterA = createDeckGesture(engine, 0);
  const platterB = createDeckGesture(engine, 1);

  assert.equal(waveformA.start(), true);
  assert.equal(platterA.start('jog'), false);
  platterA.move(0.2);
  platterA.end();
  assert.equal(platterB.start(), true);
  waveformA.move(-0.2);
  platterB.move(0.15);
  waveformA.end();
  assert.equal(platterA.start('jog'), true);
  platterA.move(0.2);
  platterA.end();
  platterB.end();

  assert.deepEqual(events, [
    ['start', 0], ['start', 1], ['move', 0, -0.2], ['move', 1, 0.15], ['end', 0],
    ['jog', 0, 0.2], ['jog', 0, 0], ['end', 1],
  ]);
});

test('a still touch neutralizes scratch and release cancels delayed motion', ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { engine, events } = fixture();
  const waveform = createDeckGesture(engine, 0);

  waveform.start();
  waveform.move(0.2);
  mock.timers.tick(250);
  waveform.move(-0.2);
  waveform.end();
  mock.timers.tick(250);

  assert.deepEqual(events, [['start', 0], ['move', 0, 0.2], ['move', 0, 0], ['move', 0, -0.2], ['end', 0]]);
});
