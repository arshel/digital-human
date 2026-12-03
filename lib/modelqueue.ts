import { DeadlineError, MIN_CALL_MS } from './budget.ts';

// Eén wachtrij voor al het werk met het taalmodel in dit serverproces. Een gebruiker die wacht gaat
// voor op voorbereiding (de basisuitleg van een bericht klaarzetten, lib/corecache.ts).
//
// - Gebruikers: hooguit `userSlots` modelaanroepen tegelijk, op volgorde van binnenkomst. Groq telt
//   per model ongeveer 8000 tokens per minuut en een Nova-aanroep is er ongeveer 3000 (lib/groq.ts):
//   meer dan drie tegelijk geeft vooral 429's. Wie wacht, wacht hooguit tot de deadline van zijn
//   vraag (lib/budget.ts); daarna een DeadlineError en de terugval.
// - Voorbereiding: hooguit `prepSlots` tegelijk, en alleen als er geen gebruikersaanvraag loopt of
//   wacht, de laatste minstens `quietMs` geleden eindigde, en het model dat ze nodig heeft niet in de
//   wacht staat (lib/cooldown.ts). Tot dan neemt ze geen plek in: een gebruiker wacht nooit op
//   voorbereiding die zelf op quotum of op een rustig moment wacht. Lukt het niet binnen
//   `maxWaitMs`, dan niet: de basisuitleg wordt dan gemaakt als iemand erom vraagt.
// - Afbreken of opgeven haalt een taak uit de rij en ruimt de listener op. Er loopt hooguit één
//   timer: voor het eerstvolgende moment waarop een wachtende taak kan starten of moet opgeven.
//
// Alleen in het geheugen van dit proces. Draaien er meerdere serverinstanties (Vercel), dan heeft
// elke instantie een eigen rij en eigen plekken, terwijl het quotum bij Groq gedeeld is.

export type Priority = 'user' | 'prep';

export type QueueClock = {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
};

export type RunOptions = {
  // Een functie mag: de voorrang kan stijgen terwijl de taak wacht (nudge()).
  priority?: Priority | (() => Priority);
  // De gebruiker brak af: uit de rij, de taak start niet meer.
  signal?: AbortSignal;
  // Tijdstip (now) waarop de vraag klaar moet zijn. Alleen voor gebruikers.
  deadline?: number;
  // Hoe lang voorbereiding hooguit wacht.
  maxWaitMs?: number;
  // Over hoeveel ms het model dat voorbereiding nodig heeft weer beschikbaar is (0: nu).
  ready?: () => number;
  // Zo lang heeft de taak gewacht, voor de metingen.
  onWait?: (ms: number) => void;
};

type Job = {
  level: () => Priority;
  queued: number;
  deadline: number;
  giveUp: number;
  ready: () => number;
  start: () => void;
  drop: (err: unknown) => void;
};

const realClock: QueueClock = {
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export function createModelQueue({ userSlots = 3, prepSlots = 1, quietMs = 15_000, clock = realClock } = {}) {
  const waiting: Job[] = [];
  let users = 0;
  let preps = 0;
  // Gebruikersaanvragen die nu lopen, ook tussen twee modelaanroepen (zoeken bij de NOS).
  let foreground = 0;
  let lastUser = -Infinity;
  let timer: unknown = null;
  let timerAt = Infinity;

  function run<T>(work: () => Promise<T>, options: RunOptions = {}): Promise<T> {
    const { priority = 'user', signal, deadline = Infinity, maxWaitMs = 120_000, ready = () => 0, onWait } = options;
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const queued = clock.now();
      const abort = () => {
        job.drop(signal!.reason);
        pump();
      };
      const job: Job = {
        level: typeof priority === 'function' ? priority : () => priority,
        queued,
        deadline,
        giveUp: queued + maxWaitMs,
        ready,
        start() {
          leave();
          const level = job.level();
          if (level === 'user') users++;
          else preps++;
          onWait?.(clock.now() - queued);
          // Eerst de plek vrijgeven, dan pas het resultaat: wie erop wacht, ziet de rij al bijgewerkt.
          const done = () => {
            if (level === 'user') {
              users--;
              lastUser = clock.now();
            } else preps--;
            pump();
          };
          Promise.resolve()
            .then(work)
            .then(
              (value) => (done(), resolve(value)),
              (err) => (done(), reject(err)),
            );
        },
        drop(err) {
          leave();
          reject(err);
        },
      };
      function leave() {
        signal?.removeEventListener('abort', abort);
        const i = waiting.indexOf(job);
        if (i >= 0) waiting.splice(i, 1);
      }
      signal?.addEventListener('abort', abort, { once: true });
      waiting.push(job);
      pump();
    });
  }

  function pump() {
    const now = clock.now();
    for (const job of [...waiting]) {
      if (job.level() === 'user' && now >= job.deadline - MIN_CALL_MS) job.drop(new DeadlineError('totale tijd op in de wachtrij'));
      else if (job.level() === 'prep' && now >= job.giveUp) job.drop(new DeadlineError('geen rustig moment voor voorbereiding'));
    }
    for (const job of waiting.filter((j) => j.level() === 'user')) {
      if (users >= userSlots) break;
      job.start();
    }
    let wake = Infinity;
    const userBusy = users > 0 || foreground > 0 || waiting.some((j) => j.level() === 'user');
    for (const job of waiting.filter((j) => j.level() === 'prep')) {
      if (userBusy || preps >= prepSlots) break;
      const at = Math.max(lastUser + quietMs, now + job.ready());
      if (at <= now) job.start();
      else wake = Math.min(wake, at);
    }
    for (const job of waiting) wake = Math.min(wake, job.level() === 'user' ? job.deadline - MIN_CALL_MS : job.giveUp);
    schedule(wake, now);
  }

  function schedule(at: number, now: number) {
    if (at === timerAt) return;
    if (timer !== null) clock.clearTimer(timer);
    timer = null;
    timerAt = at;
    if (at === Infinity) return;
    timer = clock.setTimer(() => {
      timer = null;
      timerAt = Infinity;
      pump();
    }, Math.max(0, at - now));
  }

  return {
    run,
    // Een gebruikersaanvraag loopt: voorbereiding wacht, ook tussen twee modelaanroepen.
    async foreground<T>(work: () => Promise<T>): Promise<T> {
      foreground++;
      try {
        return await work();
      } finally {
        foreground--;
        lastUser = clock.now();
        pump();
      }
    },
    // Opnieuw kijken: de voorrang van een wachtende taak is gestegen.
    nudge: pump,
    // Voor de tests.
    stats: () => ({ waiting: waiting.length, users, preps, foreground, timer: timer !== null }),
  };
}

export type ModelQueue = ReturnType<typeof createModelQueue>;

// Op globalThis: in de ontwikkelserver krijgt elke route een eigen kopie van deze module, en
// /api/news en /api/explain moeten dezelfde rij delen.
const store = globalThis as typeof globalThis & { __novaQueue?: ModelQueue };
export function modelQueue(): ModelQueue {
  return (store.__novaQueue ??= createModelQueue());
}
