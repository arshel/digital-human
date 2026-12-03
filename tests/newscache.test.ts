import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cachedRead, keepFeeds, type CacheStore, type Kept, type Loaded } from '../lib/newscache.ts';
import { deferred, settle } from './fakeclock.ts';

// De nieuwslijst: een warme lijst komt meteen terug terwijl de verversing op de achtergrond loopt,
// gelijktijdige aanvragen delen één verversing, en een mislukte of oude verversing overschrijft
// niets nieuwers. Een nepklok en een nep-load: geen echte feeds en geen echte wachttijd.

const FRESH = 60_000;
const MAX_AGE = 30 * 60_000;

function setup(start: Loaded<string> | null = { value: 'oud', live: true, fetchedAt: 0 }) {
  let t = 0;
  const store: CacheStore<string> = { snapshot: start && { ...start, checkedAt: start.fetchedAt, started: start.fetchedAt }, loading: null };
  const loads: ReturnType<typeof deferred<Loaded<string>>>[] = [];
  const deferredTasks: Promise<unknown>[] = [];
  const read = () =>
    cachedRead(store, {
      load: () => {
        const d = deferred<Loaded<string>>();
        loads.push(d);
        return d.promise;
      },
      freshMs: FRESH,
      maxAgeMs: MAX_AGE,
      now: () => t,
      defer: (task) => deferredTasks.push(task),
    });
  return { store, loads, deferredTasks, read, at: (ms: number) => (t = ms) };
}

describe('nieuwslijst verversen', () => {
  it('jonger dan een minuut: gewoon de lijst, geen verversing', async () => {
    const { read, loads, at } = setup();
    at(59_000);
    assert.equal((await read()).served, 'vers');
    assert.equal(loads.length, 0);
  });

  it('een warme lijst komt meteen terug; de verversing loopt op de achtergrond en wordt vastgehouden', async () => {
    const { read, loads, deferredTasks, store, at } = setup();
    at(61_000);
    const served = await read(); // wacht niet op de load: die is nog niet afgerond
    assert.equal(served.value, 'oud');
    assert.equal(served.served, 'oud');
    assert.equal(loads.length, 1);
    assert.equal(deferredTasks.length, 1, 'after() houdt de verversing vast');
    loads[0].resolve({ value: 'nieuw', live: true, fetchedAt: 61_000 });
    await deferredTasks[0];
    assert.equal(store.snapshot?.value, 'nieuw');
    assert.equal(store.loading, null);
    assert.equal((await read()).served, 'vers');
  });

  it('gelijktijdige aanvragen: één verversing', async () => {
    const { read, loads, at } = setup(null);
    at(0);
    const requests = [read(), read(), read()];
    assert.equal(loads.length, 1);
    loads[0].resolve({ value: 'nieuw', live: true, fetchedAt: 0 });
    const results = await Promise.all(requests);
    assert.deepEqual(
      results.map((r) => [r.value, r.served]),
      [['nieuw', 'gewacht'], ['nieuw', 'gewacht'], ['nieuw', 'gewacht']],
    );
  });

  it('te oud: de aanvraag wacht op de NOS', async () => {
    const { read, loads, at } = setup();
    at(MAX_AGE + 1);
    let done = false;
    const request = read().then((r) => ((done = true), r));
    await settle();
    assert.equal(done, false);
    loads[0].resolve({ value: 'nieuw', live: true, fetchedAt: MAX_AGE + 1 });
    assert.equal((await request).served, 'gewacht');
  });

  it('een demolijst (live: false) wordt niet als warme lijst gebruikt', async () => {
    const { read, loads, at } = setup({ value: 'demo', live: false, fetchedAt: 0 });
    at(FRESH + 1);
    const request = read();
    loads[0].resolve({ value: 'nieuw', live: true, fetchedAt: FRESH + 1 });
    assert.equal((await request).served, 'gewacht');
  });

  it('een verversing die begon vóór een nieuwere lijst, overschrijft die niet', async () => {
    const { read, loads, store, deferredTasks, at } = setup();
    at(61_000);
    await read();
    // Intussen legde een latere verversing (andere routekopie, zelfde store) al iets nieuwers vast.
    store.snapshot = { value: 'nieuwer', live: true, fetchedAt: 70_000, checkedAt: 70_000, started: 70_000 };
    loads[0].resolve({ value: 'ouder', live: true, fetchedAt: 61_000 });
    await deferredTasks[0];
    assert.equal(store.snapshot.value, 'nieuwer');
  });

  it('kan after() niet (geen aanvraag), dan loopt de verversing toch', async () => {
    const store: CacheStore<string> = { snapshot: { value: 'oud', live: true, fetchedAt: 0, checkedAt: 0, started: 0 }, loading: null };
    const served = await cachedRead(store, {
      load: async () => ({ value: 'nieuw', live: true, fetchedAt: 1 }),
      freshMs: FRESH,
      maxAgeMs: MAX_AGE,
      now: () => FRESH + 1,
      defer: () => {
        throw new Error('after() buiten een aanvraag');
      },
    });
    assert.equal(served.value, 'oud');
    await store.loading;
    assert.equal(store.snapshot?.value, 'nieuw');
  });
});

describe('per feed het laatste goede resultaat', () => {
  it('een mislukte feed houdt zijn vorige lijst, zolang die niet te oud is', () => {
    const kept: Kept<string> = new Map([['politiek', { at: 1000, items: ['p1'] }]]);
    const result = keepFeeds(
      [
        { url: 'binnenland', items: ['b1', 'b2'] },
        { url: 'politiek', items: null },
      ],
      kept,
      5000,
      MAX_AGE,
    );
    assert.deepEqual(result.lists, [['b1', 'b2'], ['p1']]);
    assert.equal(result.fetchedAt, 1000, 'de leeftijd is die van het oudste deel');
    assert.deepEqual([result.failed, result.reused], [1, 1]);
    assert.deepEqual(kept.get('binnenland'), { at: 5000, items: ['b1', 'b2'] });
  });

  it('te oud: dan niet meer', () => {
    const kept: Kept<string> = new Map([['politiek', { at: 0, items: ['p1'] }]]);
    const result = keepFeeds([{ url: 'politiek', items: null }], kept, MAX_AGE, MAX_AGE);
    assert.deepEqual(result.lists, []);
    assert.equal(result.reused, 0);
  });
});
