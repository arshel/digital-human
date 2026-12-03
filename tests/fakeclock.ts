// Een nepklok voor de tests: tijd loopt alleen als de test advance() aanroept, en timers lopen op
// volgorde af. Zo hoeft geen test echt te wachten.
export function fakeClock(start = 0) {
  let t = start;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => t,
    setTimer: (run: () => void, ms: number) => {
      timers.set(++next, { at: t + ms, run });
      return next;
    },
    clearTimer: (id: unknown) => {
      timers.delete(id as number);
    },
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        t = due[1].at;
        timers.delete(due[0]);
        due[1].run();
      }
      t = end;
    },
    pending: () => timers.size,
  };
}

// Microtaken en afgehandelde promises laten doorlopen (geen tijd: setImmediate is de volgende ronde).
export const settle = async (rounds = 3) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

// Een promise die de test zelf afrondt.
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

// Telt de abort-listeners op een signal: na afloop moet elke toegevoegde listener weer weg zijn.
export function countedSignal(controller: AbortController) {
  const signal = controller.signal;
  const counts = { added: 0, removed: 0 };
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
    counts.added++;
    add(...args);
  }) as AbortSignal['addEventListener'];
  signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
    counts.removed++;
    remove(...args);
  }) as AbortSignal['removeEventListener'];
  return { signal, counts };
}
