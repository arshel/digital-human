import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DeadlineError } from '../lib/budget.ts';
import { createModelQueue, type Priority } from '../lib/modelqueue.ts';
import { countedSignal, deferred, fakeClock, settle } from './fakeclock.ts';

// De wachtrij voor het taalmodel: gebruikers gaan voor, voorbereiding neemt geen plek in zolang ze
// op rust of quotum wacht, en afgebroken of verlopen taken verdwijnen, met hun timer en listener.

describe('wachtrij voor het taalmodel', () => {
  it('een wachtende gebruiker gaat voor op voorbereiding', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ userSlots: 1, quietMs: 0, clock });
    const order: string[] = [];
    const first = deferred();
    const a = queue.run(() => (order.push('gebruiker A'), first.promise));
    const prep = queue.run(async () => order.push('voorbereiding'), { priority: 'prep' });
    const second = deferred();
    const b = queue.run(() => (order.push('gebruiker B'), second.promise));
    await settle();
    assert.deepEqual(order, ['gebruiker A']);
    first.resolve();
    await a;
    await settle();
    assert.deepEqual(order, ['gebruiker A', 'gebruiker B'], 'B eerst, ook al stond de voorbereiding er eerder');
    second.resolve();
    await b;
    await prep;
    assert.deepEqual(order, ['gebruiker A', 'gebruiker B', 'voorbereiding']);
    assert.deepEqual(queue.stats(), { waiting: 0, users: 0, preps: 0, foreground: 0, timer: false });
  });

  it('voorbereiding die op rust en op een model in cooldown wacht, houdt geen gebruiker op', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ userSlots: 1, quietMs: 1000, clock });
    const started: string[] = [];
    await queue.run(async () => {}); // een gebruiker, klaar op t=0
    let cooldownUntil = 5000;
    const prep = queue.run(async () => started.push(`voorbereiding op ${clock.now()}`), {
      priority: 'prep',
      ready: () => Math.max(0, cooldownUntil - clock.now()),
    });
    clock.advance(2000);
    await settle();
    assert.equal(started.length, 0, 'het model staat nog in de wacht');
    assert.equal(queue.stats().preps, 0, 'en de voorbereiding bezet geen plek');
    // Een gebruiker die nu komt, start meteen.
    await queue.run(async () => started.push(`gebruiker op ${clock.now()}`));
    assert.deepEqual(started, ['gebruiker op 2000']);
    clock.advance(3000); // t=5000: cooldown voorbij, en de gebruiker is langer dan 1000 ms klaar
    await prep;
    assert.deepEqual(started, ['gebruiker op 2000', 'voorbereiding op 5000']);
    cooldownUntil = 0;
    assert.equal(clock.pending(), 0, 'geen timer meer');
  });

  it('een gebruikersaanvraag die loopt (ook tussen twee modelaanroepen) houdt voorbereiding tegen', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ quietMs: 500, clock });
    const busy = deferred();
    const request = queue.foreground(() => busy.promise);
    let prepared = false;
    const prep = queue.run(async () => (prepared = true), { priority: 'prep' });
    clock.advance(10_000);
    await settle();
    assert.equal(prepared, false);
    busy.resolve();
    await request;
    clock.advance(499);
    await settle();
    assert.equal(prepared, false, 'eerst een rustig moment');
    clock.advance(1);
    await prep;
    assert.equal(prepared, true);
  });

  it('afbreken tijdens het wachten haalt de taak uit de rij en ruimt de listener op', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ userSlots: 1, clock });
    const first = deferred();
    const a = queue.run(() => first.promise);
    const controller = new AbortController();
    const { signal, counts } = countedSignal(controller);
    let ran = false;
    const b = queue.run(async () => (ran = true), { signal });
    assert.equal(queue.stats().waiting, 1);
    controller.abort();
    await assert.rejects(b, { name: 'AbortError' });
    assert.equal(queue.stats().waiting, 0);
    assert.deepEqual(counts, { added: 1, removed: 1 });
    first.resolve();
    await a;
    await settle();
    assert.equal(ran, false, 'de afgebroken taak start nooit');
    assert.deepEqual(queue.stats(), { waiting: 0, users: 0, preps: 0, foreground: 0, timer: false });
  });

  it('een gestarte taak verwijdert zijn listener ook', async () => {
    const queue = createModelQueue({ clock: fakeClock() });
    const { signal, counts } = countedSignal(new AbortController());
    await queue.run(async () => {}, { signal });
    assert.deepEqual(counts, { added: 1, removed: 1 });
  });

  it('een gebruiker wacht niet langer in de rij dan zijn deadline toelaat', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ userSlots: 1, clock });
    const first = deferred();
    const a = queue.run(() => first.promise);
    const b = queue.run(async () => 'te laat', { deadline: 3000 });
    assert.equal(queue.stats().timer, true);
    clock.advance(1499);
    await settle();
    assert.equal(queue.stats().waiting, 1);
    clock.advance(1); // deadline min MIN_CALL_MS (1500): geen zinvolle aanroep meer mogelijk
    await assert.rejects(b, DeadlineError);
    assert.equal(queue.stats().waiting, 0);
    assert.equal(queue.stats().timer, false);
    first.resolve();
    await a;
  });

  it('voorbereiding geeft op na maxWaitMs, en dan staat er geen timer meer', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ clock });
    const busy = deferred();
    const request = queue.foreground(() => busy.promise);
    const prep = queue.run(async () => 'klaar', { priority: 'prep', maxWaitMs: 5000 });
    clock.advance(5000);
    await assert.rejects(prep, DeadlineError);
    assert.equal(queue.stats().timer, false);
    assert.equal(clock.pending(), 0);
    busy.resolve();
    await request;
  });

  it('voorbereiding waarop een gebruiker gaat wachten, krijgt voorrang', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ clock });
    const busy = deferred();
    const request = queue.foreground(() => busy.promise);
    let level: Priority = 'prep';
    let ran = false;
    const prep = queue.run(async () => (ran = true), { priority: () => level });
    await settle();
    assert.equal(ran, false);
    level = 'user';
    queue.nudge();
    await prep;
    assert.equal(ran, true, 'start meteen, ook al loopt er een gebruikersaanvraag');
    busy.resolve();
    await request;
  });

  it('beperkt het aantal gelijktijdige gebruikersaanroepen', async () => {
    const queue = createModelQueue({ userSlots: 2, clock: fakeClock() });
    const jobs = [deferred(), deferred(), deferred()];
    const runs = jobs.map((job) => queue.run(() => job.promise));
    await settle();
    assert.equal(queue.stats().users, 2);
    assert.equal(queue.stats().waiting, 1);
    jobs[0].resolve();
    await settle();
    assert.equal(queue.stats().users, 2);
    assert.equal(queue.stats().waiting, 0);
    jobs[1].resolve();
    jobs[2].resolve();
    await Promise.all(runs);
  });

  it('meet het wachten in de rij', async () => {
    const clock = fakeClock();
    const queue = createModelQueue({ userSlots: 1, clock });
    const first = deferred();
    const a = queue.run(() => first.promise);
    let waited = -1;
    const b = queue.run(async () => {}, { onWait: (ms) => (waited = ms) });
    clock.advance(700);
    first.resolve();
    await a;
    await b;
    assert.equal(waited, 700);
  });
});
