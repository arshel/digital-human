import assert from 'node:assert/strict';
import { it } from 'node:test';
import { SPEED_STOPS, speechSpeed, SpeedCommit, speedLabel, speedStop } from '../components/presenter/speech-speed.ts';

it('spreektempo: begrensd op het bereik van de stem, drie vaste standen', () => {
  assert.equal(speechSpeed(NaN), 1);
  assert.equal(speechSpeed(0), 0.7);
  assert.equal(speechSpeed(2), 1.2);
  assert.equal(speechSpeed(0.85), 0.85);
  assert.deepEqual(SPEED_STOPS.map((s) => s.value), [0.85, 1, 1.15]);
  for (const stop of SPEED_STOPS) assert.equal(speechSpeed(stop.value), stop.value, 'elke stand valt binnen het bereik');
  assert.equal(speedLabel(1), 'Normaal');
  assert.equal(speedLabel(0.85), 'Rustiger');
  assert.equal(speedLabel(1.2), 'Sneller', 'een oude waarde valt op de dichtstbijzijnde stand');
  assert.equal(speedStop(0.95), 1);
});

it('toetsenbord bundelt wijzigingen en loslaten annuleert een geplande update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: number[] = [];
  const control = new SpeedCommit((value) => sent.push(value));
  control.schedule(0.85); control.schedule(1); control.schedule(1.15);
  t.mock.timers.tick(299); assert.deepEqual(sent, []);
  t.mock.timers.tick(1); assert.deepEqual(sent, [1.15]);
  control.schedule(0.85); control.flush(1);
  t.mock.timers.tick(300); assert.deepEqual(sent, [1.15, 1]);
  control.schedule(1.15); control.cancel(); t.mock.timers.tick(300);
  assert.deepEqual(sent, [1.15, 1]);
});
