import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addHeard, firstUnheard, parseHeard } from '../lib/heard.ts';

// Na verversen niet opnieuw hetzelfde bericht: Nova begint bij wat je nog niet hoorde.

const LIST = [
  { id: 'a', region: 'nl' },
  { id: 'b', region: 'nl' },
  { id: 'c', region: 'nl' },
  { id: 'x', region: 'buitenland' },
];

describe('al gehoorde berichten', () => {
  it('begint bij het eerste bericht dat je nog niet hoorde', () => {
    assert.equal(firstUnheard(LIST, []), 0);
    assert.equal(firstUnheard(LIST, ['a']), 1);
    assert.equal(firstUnheard(LIST, ['a', 'c']), 1);
  });

  it('alles gehoord: weer het eerste, nooit buitenlands nieuws', () => {
    assert.equal(firstUnheard(LIST, ['a', 'b', 'c']), 0);
    assert.equal(firstUnheard([], ['a']), 0);
  });

  it('onthoudt elk bericht één keer, de nieuwste achteraan, en begrensd', () => {
    assert.deepEqual(addHeard(['a', 'b'], 'a'), ['b', 'a']);
    const many = Array.from({ length: 60 }, (_, i) => `n${i}`).reduce(addHeard, [] as string[]);
    assert.equal(many.length, 50);
    assert.equal(many.at(-1), 'n59');
  });

  it('leest alleen geldige id\'s', () => {
    assert.deepEqual(parseHeard(null), []);
    assert.deepEqual(parseHeard('2642783,,<script>,abc-1'), ['2642783', 'abc-1']);
    assert.deepEqual(addHeard(['a'], 'a b'), ['a']);
  });
});
