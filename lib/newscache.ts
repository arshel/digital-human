// De nieuwslijst in het geheugen, zonder dat een aanvraag op de NOS hoeft te wachten als er al een
// bruikbare lijst is (stale-while-revalidate):
//
// - jonger dan `freshMs`: gewoon teruggeven;
// - ouder, maar live en jonger dan `maxAgeMs`: meteen teruggeven en op de achtergrond verversen;
// - geen lijst, een demolijst of te oud: wachten op de verversing.
//
// Per proces hooguit één verversing tegelijk; wie tijdens een verversing komt, deelt die. `defer`
// houdt de achtergrondverversing vast tot ze klaar is (after() van Next.js), want een losse promise
// kan na het antwoord stoppen. Een verversing die begon vóór de lijst die er nu staat, overschrijft
// die niet.

export type Loaded<T> = { value: T; live: boolean; fetchedAt: number };
// `checkedAt`: wanneer er voor het laatst is opgehaald (ook als dat mislukte). `started`: wanneer de
// verversing begon die deze lijst gaf. `served`: hoe deze aanvraag de lijst kreeg, voor de metingen.
export type Snapshot<T> = Loaded<T> & { checkedAt: number; started: number };
export type Served<T> = Snapshot<T> & { served: 'vers' | 'oud' | 'gewacht' };
export type CacheStore<T> = { snapshot: Snapshot<T> | null; loading: Promise<Snapshot<T>> | null };

type Options<T> = {
  // Gooit niet: een mislukte verversing geeft een lijst met live: false (of de bewaarde lijst).
  load: () => Promise<Loaded<T>>;
  freshMs: number;
  maxAgeMs: number;
  now?: () => number;
  defer?: (task: Promise<unknown>) => void;
};

export async function cachedRead<T>(store: CacheStore<T>, { load, freshMs, maxAgeMs, now = () => Date.now(), defer }: Options<T>): Promise<Served<T>> {
  const current = store.snapshot;
  const at = now();
  if (current && at - current.checkedAt < freshMs) return { ...current, served: 'vers' };

  const refresh = (store.loading ??= start());
  if (current && current.live && at - current.fetchedAt < maxAgeMs) {
    try {
      defer?.(refresh);
    } catch {
      // Geen aanvraag om aan te hangen: de verversing loopt toch.
    }
    return { ...current, served: 'oud' };
  }
  return { ...(await refresh), served: 'gewacht' };

  function start(): Promise<Snapshot<T>> {
    const started = now();
    const task: Promise<Snapshot<T>> = load()
      .then((loaded) => {
        const latest = store.snapshot;
        if (!latest || latest.started <= started) store.snapshot = { ...loaded, checkedAt: now(), started };
        return store.snapshot!;
      })
      .finally(() => {
        if (store.loading === task) store.loading = null;
      });
    return task;
  }
}

// Per feed het laatste goede resultaat. Mislukt een feed, dan blijft zijn vorige resultaat staan
// zolang dat niet ouder is dan `maxAgeMs`: zo maakt een gedeeltelijke verversing (één rubriek in
// een timeout) de lijst niet korter. `fetchedAt` is de leeftijd van het oudste deel dat meedoet.
export type Kept<T> = Map<string, { at: number; items: T[] }>;

export function keepFeeds<T>(
  results: { url: string; items: T[] | null }[],
  kept: Kept<T>,
  now: number,
  maxAgeMs: number,
): { lists: T[][]; fetchedAt: number; failed: number; reused: number } {
  const lists: T[][] = [];
  let fetchedAt = now;
  let failed = 0;
  let reused = 0;
  for (const { url, items } of results) {
    if (items) {
      kept.set(url, { at: now, items });
      lists.push(items);
      continue;
    }
    failed++;
    const previous = kept.get(url);
    if (previous && now - previous.at < maxAgeMs) {
      lists.push(previous.items);
      fetchedAt = Math.min(fetchedAt, previous.at);
      reused++;
    }
  }
  return { lists, fetchedAt, failed, reused };
}
