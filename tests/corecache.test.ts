import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { Explanation } from '../lib/ai.ts';
import type { NewsArticle } from '../lib/articles.ts';
import { clearCores, coreExplanation, warmCores } from '../lib/corecache.ts';
import { createModelQueue, type Priority } from '../lib/modelqueue.ts';
import { countedSignal, deferred, fakeClock, settle } from './fakeclock.ts';

// De klaargezette basisuitleg: één aanvraag per artikel- en promptversie, ook als Start en het
// klaarzetten tegelijk vragen. Een terugval-antwoord wordt niet bewaard. Een gebruiker die afbreekt,
// breekt de gedeelde generatie niet af. (Voorrang van gebruikers: tests/modelqueue.test.ts.)

const article = (version = 'v1', id = 'a1') => ({ id, version }) as NewsArticle;
const answer = (mode: Explanation['mode'] = 'ai'): Explanation => ({
  spoken: 'Kern.',
  mode,
  model: mode === 'ai' ? 'm' : null,
  promptVersion: 'p1',
  attempts: [],
  words: [],
  sources: [],
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('basisuitleg klaarzetten', () => {
  beforeEach(() => clearCores());

  it('meldt miss, pending en ready, en vraagt het model één keer', async () => {
    let calls = 0;
    const generate = async () => {
      calls++;
      await wait(10);
      return answer();
    };
    const first = coreExplanation(article(), 'p1', generate);
    const second = coreExplanation(article(), 'p1', generate); // terwijl de eerste nog loopt
    assert.equal((await first).cache, 'miss');
    assert.equal((await second).cache, 'pending');
    assert.equal((await coreExplanation(article(), 'p1', generate)).cache, 'ready');
    assert.equal(calls, 1);
  });

  it('klaarzetten en Start tegelijk: één aanvraag, Start meldt pending', async () => {
    let calls = 0;
    const generate = async () => {
      calls++;
      await wait(10);
      return answer();
    };
    const warming = warmCores([article()], 'p1', generate);
    const start = await coreExplanation(article(), 'p1', generate);
    await warming;
    assert.equal(calls, 1);
    assert.equal(start.cache, 'pending');
  });

  it('een nieuwe artikel- of promptversie geeft een nieuwe uitleg', async () => {
    let calls = 0;
    const generate = async () => (calls++, answer());
    await coreExplanation(article('v1'), 'p1', generate);
    await coreExplanation(article('v2'), 'p1', generate);
    await coreExplanation(article('v2'), 'p2', generate);
    assert.equal(calls, 3);
  });

  it('bewaart geen terugval-antwoord: de volgende keer krijgt het model weer een kans', async () => {
    let calls = 0;
    const generate = async () => (calls++, answer(calls === 1 ? 'fallback' : 'ai'));
    assert.equal((await coreExplanation(article(), 'p1', generate)).mode, 'fallback');
    assert.equal((await coreExplanation(article(), 'p1', generate)).mode, 'ai');
    assert.equal((await coreExplanation(article(), 'p1', generate)).cache, 'ready');
    assert.equal(calls, 2);
  });

  it('gelijktijdige nieuwsaanvragen zetten één basisuitleg klaar', async () => {
    let calls = 0;
    const generate = async () => (calls++, await wait(5), answer());
    const results = await Promise.all([warmCores([article()], 'p1', generate), warmCores([article()], 'p1', generate)]);
    assert.deepEqual(results, [[true], [true]]);
    assert.equal(calls, 1);
  });

  it('een gebruiker die afbreekt, breekt de gedeelde generatie niet af', async () => {
    const generation = deferred<Explanation>();
    let calls = 0;
    const generate = () => (calls++, generation.promise);
    const leaving = new AbortController();
    const { signal, counts } = countedSignal(leaving);
    const first = coreExplanation(article(), 'p1', generate, { signal });
    const second = coreExplanation(article(), 'p1', generate);
    leaving.abort();
    await assert.rejects(first, { name: 'AbortError' });
    generation.resolve(answer());
    const other = await second;
    assert.equal(other.spoken, 'Kern.', 'de ander krijgt gewoon het antwoord');
    assert.equal(other.cache, 'pending');
    assert.equal((await coreExplanation(article(), 'p1', generate)).cache, 'ready', 'en het staat daarna klaar');
    assert.equal(calls, 1);
    assert.equal(counts.added, counts.removed, 'listener opgeruimd');
  });

  it('een mislukte generatie zonder wachtende is geen onafgehandelde fout', async () => {
    const generation = deferred<Explanation>();
    const leaving = new AbortController();
    const first = coreExplanation(article(), 'p1', () => generation.promise, { signal: leaving.signal });
    leaving.abort();
    await assert.rejects(first, { name: 'AbortError' });
    generation.reject(new Error('taalmodel weg'));
    await wait(0);
    assert.equal((await coreExplanation(article(), 'p1', async () => answer())).cache, 'miss', 'de volgende keer opnieuw');
  });

  it('voorbereiding krijgt voorrang zodra een gebruiker erop wacht', async () => {
    const generation = deferred<Explanation>();
    let priority!: () => Priority;
    const generate = (_: NewsArticle, level: () => Priority) => ((priority = level), generation.promise);
    const warming = warmCores([article()], 'p1', generate);
    assert.equal(priority(), 'prep');
    const start = coreExplanation(article(), 'p1', generate);
    assert.equal(priority(), 'user');
    generation.resolve(answer());
    assert.equal((await start).cache, 'pending');
    assert.deepEqual(await warming, [true]);
  });
});

// Elke wachtende gebruiker wacht hooguit tot zijn eigen deadline op de gedeelde basisuitleg. Daarna
// krijgt hij de terugval; de generatie loopt door voor wie nog wacht. Gebruikersplaatsen bezet met
// een echte wachtrij (lib/modelqueue.ts) op een nepklok.
describe('basisuitleg: wachten tot de eigen deadline', () => {
  beforeEach(() => clearCores());

  const fallback = (): Explanation => ({ ...answer('fallback'), spoken: 'Terugval.' });

  function busyQueue() {
    const clock = fakeClock();
    const queue = createModelQueue({ userSlots: 1, quietMs: 0, clock });
    const slot = deferred();
    const occupied = queue.run(() => slot.promise); // de enige gebruikersplaats is bezet
    let calls = 0;
    const work = deferred<Explanation>();
    const generate = (_: NewsArticle, priority: () => Priority) => queue.run(() => (calls++, work.promise), { priority });
    return { clock, queue, slot, occupied, work, generate, calls: () => calls };
  }

  it('voorbereiding met voorrang en twee wachtenden: de eerste valt op tijd terug, de tweede krijgt de gedeelde uitleg', async () => {
    const { clock, queue, slot, occupied, work, generate, calls } = busyQueue();
    const warming = warmCores([article()], 'p1', generate);
    const a = countedSignal(new AbortController());
    const b = countedSignal(new AbortController());
    let deadlines = 0;
    const onDeadline = () => (deadlines++, fallback());
    const first = coreExplanation(article(), 'p1', generate, { signal: a.signal, deadline: 1000, onDeadline, clock });
    const second = coreExplanation(article(), 'p1', generate, { signal: b.signal, deadline: 5000, onDeadline, clock });

    clock.advance(1000);
    const early = await first;
    assert.equal(early.spoken, 'Terugval.');
    assert.equal(early.cache, 'pending');
    assert.equal(deadlines, 1);
    assert.equal(calls(), 0, 'de generatie staat nog in de rij');

    slot.resolve(); // plek vrij: de voorbereiding (nu met voorrang) start
    await occupied;
    await settle();
    assert.equal(calls(), 1);
    work.resolve(answer());
    const late = await second;
    assert.equal(late.spoken, 'Kern.', 'de tweede krijgt de gedeelde uitleg');
    assert.equal(deadlines, 1);
    assert.deepEqual(await warming, [true]);
    assert.equal(calls(), 1, 'geen tweede generatie');
    assert.equal((await coreExplanation(article(), 'p1', generate)).cache, 'ready');
    assert.equal(clock.pending(), 0, 'geen timers meer');
    assert.equal(a.counts.added, a.counts.removed);
    assert.equal(b.counts.added, b.counts.removed);
    assert.equal(queue.stats().waiting, 0);
  });

  it('niet klaargezet: wie de generatie begint en te lang wacht, valt terug; de generatie loopt door', async () => {
    const { clock, slot, occupied, work, generate, calls } = busyQueue();
    const first = coreExplanation(article(), 'p1', generate, { deadline: 2000, onDeadline: fallback, clock });
    clock.advance(2000);
    const early = await first;
    assert.equal(early.mode, 'fallback');
    assert.equal(early.cache, 'miss');
    slot.resolve();
    await occupied;
    await settle();
    work.resolve(answer());
    await settle();
    const later = await coreExplanation(article(), 'p1', generate, { deadline: 99_000, onDeadline: fallback, clock });
    assert.equal(later.cache, 'ready');
    assert.equal(later.mode, 'ai');
    assert.equal(calls(), 1);
    assert.equal(clock.pending(), 0);
  });

  it('afbreken vóór de deadline blijft afbreken: geen terugval, timer en listener weg', async () => {
    const { clock, slot, occupied, work, generate } = busyQueue();
    const leaving = new AbortController();
    const { signal, counts } = countedSignal(leaving);
    let deadlines = 0;
    const waiting = coreExplanation(article(), 'p1', generate, { signal, deadline: 3000, onDeadline: () => (deadlines++, fallback()), clock });
    leaving.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    assert.equal(deadlines, 0);
    assert.equal(clock.pending(), 0);
    assert.equal(counts.added, counts.removed);
    slot.resolve();
    await occupied;
    work.resolve(answer());
  });
});

