import type { Explanation } from './ai';
import type { NewsArticle } from './articles';
import { DeadlineError } from './budget.ts';
import { modelQueue, type Priority, type QueueClock } from './modelqueue.ts';

// De basisuitleg (de knop Start) is per bericht altijd dezelfde vraag aan het taalmodel: geen
// gesprek ervoor, geen vraag van de gebruiker. Die maken we dus één keer per artikelversie en
// promptversie, en al vooraf (zie /api/news). Dan wacht Start niet op het taalmodel. Bijkomend
// voordeel voor een gebruikerstest: iedereen hoort dezelfde kern.
//
// Alleen in het geheugen van de server, en alleen de basisuitleg: geen vragen of gesprekken.
// Een terugval-antwoord (taalmodel mislukt) bewaren we niet, zodat de volgende keer het model
// weer een kans krijgt.

// `priority`: de voorrang in de wachtrij voor het taalmodel (lib/modelqueue.ts). Een functie, omdat
// die stijgt als een gebruiker gaat wachten op een uitleg die als voorbereiding begon.
type Generate = (article: NewsArticle, priority: () => Priority) => Promise<Explanation>;

// Hoe de basisuitleg er was: al klaar, nog bezig (een eerdere aanvraag of de voorbereiding), of
// nu pas gevraagd.
export type CacheState = 'ready' | 'pending' | 'miss';

type Entry = { promise: Promise<Explanation>; done: boolean; priority: Priority };

const MAX = 50;

// Op globalThis: in de ontwikkelserver krijgt elke route een eigen kopie van deze module.
const store = globalThis as typeof globalThis & { __novaCore?: Map<string, Entry> };
const cache = (store.__novaCore ??= new Map());

// Eén generatie per artikel- en promptversie, hoeveel aanvragen er ook tegelijk om vragen. Die
// generatie hoort bij niemand in het bijzonder: breekt één wachtende gebruiker af (`signal`), dan
// stopt alleen zijn wachten, niet de generatie waar een ander nog op wacht of die later klaarstaat.
// Zo ook de deadline: elke gebruiker wacht hooguit tot zijn eigen `deadline` (het budget van zijn
// aanvraag, lib/budget.ts) en krijgt dan `onDeadline()`, de terugval. De generatie loopt door.
type WaitOptions = {
  priority?: Priority;
  signal?: AbortSignal;
  // Tijdstip (clock.now) waarop deze gebruiker niet langer wacht, en wat hij dan krijgt.
  deadline?: number;
  onDeadline?: () => Explanation;
  // Voor de tests: een nepklok.
  clock?: Pick<QueueClock, 'now' | 'setTimer' | 'clearTimer'>;
};

const realClock: WaitOptions['clock'] = {
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export async function coreExplanation(
  article: NewsArticle,
  promptVersion: string,
  generate: Generate,
  { priority = 'user', ...wait }: WaitOptions = {},
): Promise<Explanation & { cache: CacheState }> {
  const key = `${article.id}@${article.version}@${promptVersion}`;
  const hit = cache.get(key);
  if (hit) {
    const state = hit.done ? 'ready' : 'pending';
    // Begon als voorbereiding, en nu wacht er iemand op: voorrang.
    if (priority === 'user' && hit.priority === 'prep') {
      hit.priority = 'user';
      modelQueue().nudge();
    }
    return { ...(await waitFor(hit.promise, wait)), cache: state };
  }

  const entry: Entry = { promise: Promise.resolve() as never, done: false, priority };
  entry.promise = generate(article, () => entry.priority).then(
    (answer) => {
      entry.done = true;
      if (answer.mode !== 'ai') cache.delete(key);
      return answer;
    },
    (err) => {
      cache.delete(key);
      throw err;
    },
  );
  // Wacht er niemand meer (iedereen brak af), dan is een fout hier geen onafgehandelde fout.
  entry.promise.catch(() => {});
  cache.set(key, entry);
  // Oudste eruit: in de live-modus komen er steeds nieuwe berichten bij.
  if (cache.size > MAX) cache.delete(cache.keys().next().value!);
  return { ...(await waitFor(entry.promise, wait)), cache: 'miss' };
}

// Wachten op gedeeld werk, tot de gebruiker afbreekt (de fout van zijn signal: geen terugval) of
// zijn deadline verstrijkt (onDeadline(), de terugval; zonder onDeadline een DeadlineError). Ruimt
// de listener en de timer op, hoe het ook afloopt.
function waitFor(promise: Promise<Explanation>, { signal, deadline, onDeadline, clock = realClock }: Omit<WaitOptions, 'priority'>): Promise<Explanation> {
  if (!signal && deadline === undefined) return promise;
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<Explanation>((resolve, reject) => {
    let timer: unknown = null;
    let settled = false;
    // Eén keer afronden: wat het eerst komt (antwoord, afbreken of deadline) telt.
    const finish = () => {
      if (settled) return false;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (timer !== null) clock!.clearTimer(timer);
      return true;
    };
    const abort = () => finish() && reject(signal!.reason);
    const expire = () => {
      timer = null;
      if (!finish()) return;
      if (onDeadline) resolve(onDeadline());
      else reject(new DeadlineError('totale tijd op bij het wachten op de basisuitleg'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (deadline !== undefined) timer = clock!.setTimer(expire, Math.max(0, deadline - clock!.now()));
    promise.then(
      (value) => finish() && resolve(value),
      (err) => finish() && reject(err),
    );
  });
}

// Klaarzetten met lage voorrang (lib/modelqueue.ts): pas als er even geen gebruikersaanvraag loopt
// en het model niet in de wacht staat. Fouten zijn hier niet erg: Start maakt het dan zelf. Geeft
// per artikel of het gelukt is.
export function warmCores(articles: NewsArticle[], promptVersion: string, generate: Generate) {
  return Promise.all(
    articles.map((article) =>
      coreExplanation(article, promptVersion, generate, { priority: 'prep' }).then(
        (answer) => answer.mode === 'ai',
        () => false,
      ),
    ),
  );
}

export function clearCores() {
  cache.clear();
}
