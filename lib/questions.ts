import type { NewsArticle } from './articles';
import { mergeSources, noBackground, type BackgroundSource, type BackgroundResult, type Failure, type SearchRequest } from './background.ts';
import type { Region } from './feeds';
import type { Previous } from './prompt';

// Een vraag van de gebruiker. Eerst één beslissing: wat voor vraag is dit? Een taalmodel kiest uit
// een vaste lijst (Beslissing) en geeft JSON terug; de code controleert die streng (parseBeslissing).
// Daarna doet gewone code de rest: welk bericht, welke berichten in een overzicht, welke datum.
// Het antwoord zelf komt altijd uit één bericht, of uit de titels en het begin bij een overzicht.
//
// Waarom zo: tot 4 november 2026 besliste een keten van woordenlijst, een vlag in het antwoord,
// zoeken op de antwoordtekst en een zoekaanroep. Die gaven samen steeds nieuwe fouten ("geen nieuws
// over nieuws", het Nederlandse overzicht bij "wat is het Congres"). Zie
// reports/nova-vragen-review-2026-11-04.md.
//
// Bij twijfel of een fout antwoordt Nova uit het bericht in beeld. "Geen nieuws over …" zegt Nova
// alleen als het model dat koos én het onderwerp nergens in de berichten voorkomt.
//
// Achtergrond (lib/background.ts): "achtergrond" zoekt bij de NOS, met een zoekvraag die de
// beslissing zelf maakt ("die oorlog" wordt het onderwerp uit het gesprek). "bronnen" gebruikt de
// artikelen die in dit gesprek al zijn opgehaald. Zo kost zoeken geen extra modelaanroep.

export type Dag = 'vandaag' | 'gisteren';

export type Beslissing =
  | { soort: 'dit_bericht' }
  | { soort: 'begrip'; begrip: string | null }
  | { soort: 'ander_bericht'; id: string }
  | { soort: 'overzicht'; regio: Region; minuten: number | null; dag: Dag | null }
  | { soort: 'geen_match'; onderwerp: string | null; zoekvraag?: string }
  | ({ soort: 'achtergrond' } & SearchRequest)
  | { soort: 'bronnen' }
  | { soort: 'onzeker'; zoekvraag?: string };

export type Soort = Beslissing['soort'];
export const SOORTEN: Soort[] = ['dit_bericht', 'begrip', 'ander_bericht', 'overzicht', 'geen_match', 'achtergrond', 'bronnen', 'onzeker'];

// Een beslissing, of een technische fout (geen JSON, onbekende soort, id niet in de lijst). Een fout
// is iets anders dan "geen nieuws": dan antwoordt Nova gewoon uit het bericht in beeld.
export type Classification = { beslissing: Beslissing } | { fout: string };

const MAX_MINUTES = 24 * 60;

// Kort onderwerp om uit te spreken ("Gaza", "de stikstofwet"): alleen gewone tekens. Anders null.
export function cleanTopic(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  if (!clean || clean.length > 40 || clean.split(' ').length > 5) return null;
  return /^[\p{L}\p{N} '’-]+$/u.test(clean) ? clean : null;
}

// Een zoekvraag voor de NOS ("begin oorlog Rusland Oekraïne"): kort, alleen gewone tekens. Anders null.
// Privacy: naar Tavily gaat alleen een korte zoekopdracht over een nieuwsonderwerp, nooit de vraag
// zelf of iets persoonlijks. Daarom geen vraagzin (vraagteken of vraagwoord vooraan), geen
// ik-vorm, en geen getallen behalve een jaartal (huisnummer, postcode, telefoonnummer).
// Namen van gewone mensen herkent dit niet; dat blijft een beperking (zie README).
const QUESTION_START = /^(hoe|wat|waarom|wanneer|wie|welke?|waar|waarover|kun|kunt|kan|kunnen|vertel|leg|is|zijn|heeft|hebben|wordt|klopt)\b/i;
const PERSONAL = /(^|[^\p{L}])(ik|mijn|me|mij|mijzelf|wij|we|ons|onze|jij|je|jouw)(?=[^\p{L}]|$)/iu;
export function cleanQuery(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim().replace(/[.:,]+$/, '');
  if (clean.length < 3 || clean.length > 120 || clean.split(' ').length > 12) return null;
  if (!/^[\p{L}\p{N} '’,.:()-]+$/u.test(clean)) return null;
  if (QUESTION_START.test(clean) || PERSONAL.test(clean)) return null;
  const numbers = clean.match(/\d+/g) ?? [];
  if (numbers.some((n) => !/^(19|20)\d\d$/.test(n))) return null;
  return clean;
}

// `sources`: hoeveel bronnen er in dit gesprek al zijn opgehaald. Zonder bronnen kan "bronnen" niet.
export function parseBeslissing(text: string, ids: Set<string>, sources = 0): Classification {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    return { fout: 'geen json' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { fout: 'geen object' };
  const soort = data.soort;
  switch (soort) {
    case 'dit_bericht':
      return { beslissing: { soort } };
    // Bij twijfel of "geen nieuws" kan er toch een zoekvraag zijn: een vangnet (answerQuestion).
    case 'onzeker': {
      const zoekvraag = cleanQuery(data.zoekvraag);
      return { beslissing: zoekvraag ? { soort, zoekvraag } : { soort } };
    }
    case 'begrip':
      return { beslissing: { soort, begrip: cleanTopic(data.begrip) } };
    case 'ander_bericht':
      return typeof data.id === 'string' && ids.has(data.id)
        ? { beslissing: { soort, id: data.id } }
        : { fout: 'id niet in de lijst' };
    case 'overzicht': {
      const regio = data.regio ?? 'nl';
      if (regio !== 'nl' && regio !== 'buitenland') return { fout: 'onbekende regio' };
      const minuten = data.minuten ?? null;
      if (minuten !== null && !(Number.isInteger(minuten) && (minuten as number) >= 1 && (minuten as number) <= MAX_MINUTES)) {
        return { fout: 'ongeldig tijdvak' };
      }
      const dag = data.dag ?? null;
      if (dag !== null && dag !== 'vandaag' && dag !== 'gisteren') return { fout: 'onbekende dag' };
      return { beslissing: { soort, regio, minuten: minuten as number | null, dag: minuten === null ? (dag as Dag | null) : null } };
    }
    case 'geen_match': {
      const zoekvraag = cleanQuery(data.zoekvraag);
      return { beslissing: { soort, onderwerp: cleanTopic(data.onderwerp), ...(zoekvraag ? { zoekvraag } : {}) } };
    }
    case 'achtergrond': {
      // Valt de zoekvraag af (bijvoorbeeld een hele vraagzin), dan de herformulering als die deugt.
      const first = cleanQuery(data.zoekvraag);
      const second = cleanQuery(data.herformulering);
      const zoekvraag = first ?? second;
      if (!zoekvraag) return { fout: 'geen zoekvraag' };
      const herformulering = first ? second : null;
      return {
        beslissing: {
          soort,
          zoekvraag,
          herformulering: herformulering && herformulering.toLowerCase() !== zoekvraag.toLowerCase() ? herformulering : null,
          actueel: data.actueel === true,
        },
      };
    }
    case 'bronnen':
      return sources > 0 ? { beslissing: { soort } } : { fout: 'geen bronnen' };
    default:
      return { fout: 'onbekende soort' };
  }
}

// ---------- tijd ----------

// "2026-11-04" in Nederlandse tijd. Een ongeldige datum geeft een lege tekst: dat is nooit vandaag.
export function amsterdamDay(ms: number) {
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' }) : '';
}

function yesterday(now: number) {
  return amsterdamDay(Date.parse(`${amsterdamDay(now)}T12:00:00Z`) - 24 * 60 * 60 * 1000);
}

export function isToday(iso: string, now = Date.now()) {
  const day = amsterdamDay(Date.parse(iso));
  return day !== '' && day === amsterdamDay(now);
}

// "14.32", in Nederlandse tijd: zo leest de stem het als een tijd.
export function clock(iso: string) {
  return new Date(iso)
    .toLocaleTimeString('nl-NL', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit' })
    .replace(':', '.');
}

// Voor de lijst in de classificatievraag: "vandaag 14.32", "gisteren 20.10", "2 nov".
export function when(iso: string, now = Date.now()) {
  if (!Number.isFinite(Date.parse(iso))) return 'onbekend';
  const day = amsterdamDay(Date.parse(iso));
  if (day === amsterdamDay(now)) return `vandaag ${clock(iso)}`;
  if (day === yesterday(now)) return `gisteren ${clock(iso)}`;
  return new Date(iso).toLocaleDateString('nl-NL', { timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'short' });
}

// Hoe Nova een tijdvak noemt: "in de afgelopen 10 minuten" / "van de afgelopen 10 minuten".
export type Period = { in: string; of: string };

export function minutesPeriod(minutes: number): Period {
  if (minutes === 60) return { in: 'in het afgelopen uur', of: 'van het afgelopen uur' };
  const span = minutes % 60 === 0 ? `${minutes / 60} uur` : minutes === 1 ? 'minuut' : `${minutes} minuten`;
  return { in: `in de afgelopen ${span}`, of: `van de afgelopen ${span}` };
}

// ---------- berichten kiezen ----------

export function inRegion<T extends { region?: Region }>(articles: T[], region: Region): T[] {
  return articles.filter((a) => (a.region ?? 'nl') === region);
}

function newestFirst<T extends { published: string }>(list: T[]) {
  return [...list].sort((a, b) => b.published.localeCompare(a.published));
}

const OVERVIEW_COUNT = 5;
// Een minuut speling voor klokverschil met de NOS. Wat daarna gepubliceerd lijkt, telt niet mee.
const CLOCK_SLACK = 60 * 1000;

// Berichten uit het tijdvak, nieuwste eerst. Nooit iets uit de toekomst.
export function recentStories<T extends { published: string }>(articles: T[], minutes: number, now = Date.now()): T[] {
  const since = now - minutes * 60 * 1000;
  return newestFirst(
    articles.filter((a) => {
      const t = Date.parse(a.published);
      return t >= since && t <= now + CLOCK_SLACK;
    }),
  ).slice(0, OVERVIEW_COUNT);
}

// Wat er in een overzicht komt, en hoe Nova het tijdvak noemt. `period` is undefined bij "het
// nieuwste nieuws". Bij "vandaag" met minder dan 3 berichten (vroeg op de dag): het nieuwste nieuws.
export function overviewSelection<T extends { published: string; region?: Region }>(
  articles: T[],
  b: Extract<Beslissing, { soort: 'overzicht' }>,
  now = Date.now(),
): { stories: T[]; period?: Period; day?: Dag } {
  const pool = inRegion(articles, b.regio).filter((a) => Date.parse(a.published) <= now + CLOCK_SLACK);
  if (b.minuten) return { stories: recentStories(pool, b.minuten, now), period: minutesPeriod(b.minuten) };
  if (b.dag === 'gisteren') {
    const day = yesterday(now);
    const stories = newestFirst(pool.filter((a) => amsterdamDay(Date.parse(a.published)) === day)).slice(0, OVERVIEW_COUNT);
    return { stories, period: { in: 'gisteren', of: 'van gisteren' }, day: 'gisteren' };
  }
  if (b.dag === 'vandaag') {
    const today = newestFirst(pool.filter((a) => isToday(a.published, now)));
    if (today.length >= 3) return { stories: today.slice(0, OVERVIEW_COUNT), period: { in: 'vandaag', of: 'van vandaag' }, day: 'vandaag' };
  }
  return { stories: newestFirst(pool).slice(0, OVERVIEW_COUNT) };
}

// ---------- vaste zinnen ----------

export function sentence(title: string) {
  return /[.!?]$/.test(title) ? title : `${title}.`;
}

// Bij een wissel naar een ander bericht. "van vandaag" alleen als het bericht van vandaag is.
export function announce(article: { region?: Region; published: string }, now = Date.now()) {
  const today = isToday(article.published, now) ? ' van vandaag' : '';
  return article.region === 'buitenland' ? `Dat gaat over buitenlands nieuws${today}.` : `Dat gaat over een ander bericht${today}.`;
}

export function noNews(topic: string | null) {
  return topic ? `Ik heb vandaag geen nieuws over ${topic}.` : 'Daar heb ik vandaag geen nieuws over.';
}

// Een overzicht zonder berichten. Vaste zinnen en letterlijk een titel: geen taalmodel nodig.
export function emptyOverview(
  all: { title: string; publisher: string; published: string }[],
  region: Region,
  sel: { period?: Period; day?: Dag },
) {
  const kind = region === 'buitenland' ? 'buitenlands bericht' : 'bericht';
  // Nova heeft alleen de nieuwste berichten uit de feed: over gisteren kan er dus meer zijn geweest.
  if (sel.day === 'gisteren') return `Ik heb geen ${kind} van gisteren. Ik heb alleen de nieuwste berichten van de NOS.`;
  const latest = newestFirst(all)[0];
  const when = sel.period?.in ?? 'nu';
  const start = `${when.charAt(0).toUpperCase()}${when.slice(1)} is er geen nieuw ${kind} gekomen.`;
  return latest ? `${start} Het nieuwste ${kind} kwam om ${clock(latest.published)} uur: ${sentence(latest.title)}` : start;
}

// ---------- de vraag ----------

export type Candidate = { id: string; title: string; region: Region; when: string; opening: string };

// Alle andere berichten (Nederlands en buitenland samen zijn er zo'n 55), kort: titel, regio, tijd
// en begin. Dat is genoeg om te kiezen; het antwoord komt daarna uit het hele bericht.
const MAX_CANDIDATES = 90;

export function candidates(articles: NewsArticle[], currentId: string, now = Date.now()): Candidate[] {
  return articles
    .filter((a) => a.id !== currentId)
    .slice(0, MAX_CANDIDATES)
    .map((a) => ({
      id: a.id,
      title: a.title,
      region: a.region ?? 'nl',
      when: when(a.published, now),
      opening: a.body.replace(/\s+/g, ' ').slice(0, 90),
    }));
}

// Staat het onderwerp toch in een bericht? Dan zegt Nova niet "geen nieuws": het model kan een
// bericht gemist hebben. Alle woorden van 4 letters of meer moeten in hetzelfde bericht staan:
// "verkiezingen in Bhutan" telt niet omdat er een bericht over andere verkiezingen is.
export function topicMentioned(topic: string | null, articles: { title: string; body: string }[]) {
  return mentioning(topic, articles).length > 0;
}

// De berichten waarin alle woorden van het onderwerp staan, in de volgorde van de lijst. Een woord
// telt als het als woord begint ("Oekraïne" in "Oekraïners", niet "oorlog" in "voorloggen").
// Afkortingen in hoofdletters (VS, EU, VN) tellen ook, en dan precies: anders werd "VS
// verkiezingen" een bericht over verkiezingen in Bhutan (review van 17 november 2026).
export function mentioning<T extends { title: string; body: string }>(topic: string | null, articles: T[]): T[] {
  const parts = (topic ?? '').split(/[^\p{L}\p{N}]+/u);
  const words = parts.filter((w) => w.length >= 4).map((w) => w.toLowerCase());
  const acronyms = parts.filter((w) => /^\p{Lu}{2,3}$/u.test(w));
  if (!words.length && !acronyms.length) return [];
  const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tests = [
    ...words.map((w) => new RegExp(`(^|[^\\p{L}])${escape(w)}`, 'u')),
    ...acronyms.map((w) => new RegExp(`(^|[^\\p{L}])${escape(w)}(?=[^\\p{L}]|$)`, 'u')),
  ];
  return articles.filter((a) => {
    const text = `${a.title} ${a.body}`;
    const lower = text.toLowerCase();
    return tests.every((re, i) => re.test(i < words.length ? lower : text));
  });
}

// Woorden van 4 letters of meer die niets over het onderwerp zeggen.
const FILLER = new Set(
  ('waarom wanneer welke welk hoeveel vertel vertellen uitleg uitleggen leggen iets meer deze dit dat zijn waren heeft hebben ' +
    'wordt worden werd gaat gaan gebeurt gebeurde gebeurd eigenlijk precies alsjeblieft graag weten zeggen nieuws bericht ' +
    'kunnen kun kunt mijn jouw over omdat want maar daar daarover hierover waarover gewoon allemaal echt even toch nou ' +
    'zeker misschien vandaag gisteren laatste nieuwe nieuw andere ander zitten zit staat staan komt komen kwam doen doet ' +
    'deed iemand mensen dingen ding heel veel weinig erover ervan eraan vind vindt denk denkt weet tussen sinds tijdens eens alles beetje hier waar').split(' '),
);

// Het vangnet bij "onzeker": gaat de vraag over iets anders dan het bericht in beeld? Dan een korte
// zoekopdracht van de inhoudswoorden ("oorlog Oekraïne"). Een woord telt als bekend als het begin
// ervan (6 letters) in het bericht of de laatste uitleg staat: "Oekraïne" en "Oekraïense" zijn dan
// hetzelfde. Minstens de helft onbekend: zoeken. Geen inhoudswoorden ("hoe zit dat?"): niet.
export function offTopicQuery(question: string | undefined, current: { title: string; body: string }, previous: Previous[]): string | null {
  // Gaat de vraag over de gebruiker zelf ("mijn adres is …")? Dan nooit iets daaruit naar de zoekdienst.
  if (PERSONAL.test(question ?? '')) return null;
  const words = [...new Set((question ?? '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 && !FILLER.has(w.toLowerCase())))];
  if (!words.length) return null;
  const known = `${current.title} ${current.body} ${previous.at(-1)?.spoken ?? ''}`.toLowerCase();
  const unknown = words.filter((w) => !known.includes(w.toLowerCase().slice(0, 6)));
  if (unknown.length * 2 < words.length) return null;
  return cleanQuery(words.slice(0, 8).join(' '));
}

// `sources`: de achtergrondbronnen die het antwoord noemt (lib/ai.ts, citedSources).
type Answer = { spoken: string; mode: 'ai' | 'fallback'; attempts: unknown[]; sources?: unknown[] };

const NO_SUPPORT = 'Ik heb artikelen van de NOS gevonden, maar die geven geen duidelijk antwoord op deze vraag.';

export type QuestionDeps<A extends Answer> = {
  // De beslissing. Gooit niet: een fout komt terug als { fout }.
  classify: (list: Candidate[]) => Promise<{ result: Classification; attempts: unknown[] }>;
  // De vraag beantwoorden uit één bericht, met de achtergrond uit dit gesprek als die er is.
  answer: (article: NewsArticle, previous: Previous[], sources: BackgroundSource[]) => Promise<A>;
  // De bronnen die in dit gesprek al zijn opgehaald (ondertekend teruggekregen van de pagina).
  sources?: BackgroundSource[];
  // Zoeken bij de NOS (lib/background.ts). Ontbreekt dit (geen TAVILY_API_KEY), dan wordt een
  // achtergrondvraag beantwoord uit het bericht in beeld, zoals voorheen.
  background?: (request: SearchRequest) => Promise<BackgroundResult>;
  // Het zoeken begint: de pagina kan "Ik zoek de achtergrond erbij" laten zien.
  onSearch?: () => void;
  // De vraag zelf, voor het vangnet bij "onzeker" (offTopicQuery). Gaat nooit in zijn geheel naar
  // de zoekdienst: alleen de inhoudswoorden.
  question?: string;
  // De aanvraag is afgebroken (ander bericht gekozen): tussen de stappen stoppen.
  signal?: AbortSignal;
  // Een kort overzicht van deze berichten.
  overview: (stories: NewsArticle[], period: Period | undefined) => Promise<A>;
  // Een vaste zin, zonder taalmodel.
  fixed: (spoken: string) => A;
};

export type QuestionResult<A> = {
  article: NewsArticle;
  answer: A;
  switchedFrom: string | null;
  overview: boolean;
  // Wat er besloten is, voor de metingen (geen tekst): een soort, of "fout".
  decision: Soort | 'fout';
  // De achtergrond in het gesprek na deze vraag: leeg na een wissel naar een ander bericht.
  sources: BackgroundSource[];
  // Er is gezocht: hoe het ging (alleen getallen en codes).
  search: BackgroundResult['timing'] | null;
};

export async function answerQuestion<A extends Answer>(
  current: NewsArticle,
  previous: Previous[],
  articles: NewsArticle[],
  deps: QuestionDeps<A>,
  now = Date.now(),
): Promise<QuestionResult<A>> {
  const list = candidates(articles, current.id, now);
  const known = deps.sources ?? [];
  const classified = await deps.classify(list).catch((err) => {
    // Afgebroken (ander bericht gekozen): niet verder, geen antwoord meer.
    if (deps.signal?.aborted) throw err;
    return { result: { fout: err instanceof Error ? err.message : String(err) } as Classification, attempts: [] as unknown[] };
  });
  deps.signal?.throwIfAborted();
  // Alle modelpogingen tellen mee in de metingen, ook die van de beslissing.
  const withAttempts = (answer: A): A => ({ ...answer, attempts: [...classified.attempts, ...answer.attempts] });
  const here = async (decision: QuestionResult<A>['decision']): Promise<QuestionResult<A>> => ({
    article: current,
    answer: withAttempts(await deps.answer(current, previous, known)),
    switchedFrom: null,
    overview: false,
    decision,
    sources: known,
    search: null,
  });
  const same = { switchedFrom: null, overview: false, sources: known, search: null };
  // Een ander bericht, een nieuw gesprek: de achtergrond van het vorige onderwerp gaat niet mee.
  const switchTo = async (other: NewsArticle, decision: QuestionResult<A>['decision']): Promise<QuestionResult<A>> => {
    const answer = await deps.answer(other, [], []);
    return {
      ...same,
      article: other,
      answer: withAttempts({ ...answer, spoken: `${announce(other, now)} ${answer.spoken}` }),
      switchedFrom: current.id,
      decision,
      sources: [],
    };
  };
  // Zoeken bij de NOS en antwoorden met wat er gevonden is. Lukt het niet: `failed`, met de metingen.
  const searchAndAnswer = async (
    request: SearchRequest,
    decision: QuestionResult<A>['decision'],
    failed: (reason: Failure) => Promise<QuestionResult<A>>,
  ): Promise<QuestionResult<A>> => {
    deps.onSearch?.();
    const found = await deps.background!(request);
    deps.signal?.throwIfAborted();
    if (!found.ok) return { ...(await failed(found.reason)), search: found.timing };
    const sources = mergeSources(found.sources, known);
    const answer = await deps.answer(current, previous, sources);
    deps.signal?.throwIfAborted();
    return { ...same, article: current, answer: withAttempts(supported(answer)), decision, sources, search: found.timing };
  };
  // Een antwoord op een achtergrondvraag moet een opgehaalde bron noemen ("bronnen": [1]). Noemt het
  // er geen (of alleen nummers die niet bestaan), dan zou Nova opgezochte feiten vertellen zonder
  // bron in beeld: dan een vaste zin. Een terugval zonder taalmodel blijft zoals hij is.
  const supported = (answer: A): A =>
    answer.mode === 'ai' && !answer.sources?.length ? { ...deps.fixed(NO_SUPPORT), attempts: answer.attempts } : answer;

  if ('fout' in classified.result) {
    console.error('[vraag] beslissing mislukt, antwoord uit het bericht in beeld:', classified.result.fout.slice(0, 300));
    return here('fout');
  }
  const b = classified.result.beslissing;
  const fixed = async (spoken: string, decision: QuestionResult<A>['decision']): Promise<QuestionResult<A>> => ({
    ...same,
    article: current,
    answer: withAttempts(deps.fixed(spoken)),
    decision,
  });
  switch (b.soort) {
    case 'onzeker':
      // Twijfel, maar de vraag noemt een onderwerp waar het bericht niet over gaat: eerst zoeken.
      // Niets gevonden of mislukt? Dan zoals voorheen uit het bericht in beeld.
      // Het model vult die zoekvraag niet altijd in (17 november 2026): dan de inhoudswoorden van de
      // vraag die niet in het bericht of de laatste uitleg staan.
      if (deps.background) {
        const zoekvraag = b.zoekvraag ?? offTopicQuery(deps.question, current, previous);
        if (zoekvraag) {
          return searchAndAnswer({ zoekvraag, herformulering: null, actueel: false }, b.soort, () => here(b.soort));
        }
      }
      return here(b.soort);
    case 'dit_bericht':
    case 'begrip':
      return here(b.soort);
    // Al opgehaald in dit gesprek: niet opnieuw zoeken. Wel een bron noemen, net als na zoeken.
    case 'bronnen': {
      const answer = await deps.answer(current, previous, known);
      return { ...same, article: current, answer: withAttempts(supported(answer)), decision: b.soort };
    }
    case 'achtergrond':
      if (!deps.background) return here('dit_bericht');
      return searchAndAnswer({ zoekvraag: b.zoekvraag, herformulering: b.herformulering, actueel: b.actueel }, b.soort, (reason) =>
        fixed(noBackground(reason), b.soort),
      );
    case 'ander_bericht': {
      const other = articles.find((a) => a.id === b.id);
      if (!other || other.id === current.id) return here('dit_bericht');
      return switchTo(other, b.soort);
    }
    case 'overzicht': {
      const sel = overviewSelection(articles, b, now);
      const answer = sel.stories.length
        ? await deps.overview(sel.stories, sel.period)
        : deps.fixed(emptyOverview(inRegion(articles, b.regio), b.regio, sel));
      return { ...same, article: current, answer: withAttempts(answer), overview: true, decision: b.soort };
    }
    case 'geen_match': {
      // Staat het onderwerp toch ergens? Dan niet stellig "geen nieuws". In een ander bericht: dat
      // bericht (het nieuwste). Tot 17 november 2026 antwoordde Nova dan uit het bericht in beeld, en
      // dat zei "daar staat niets over in" ("vertel over de oorlog in Oekraïne" bij een ander bericht).
      const found = mentioning(b.onderwerp, articles);
      if (found.some((a) => a.id === current.id)) return here('onzeker');
      const other = newestFirst(found)[0];
      if (other) return switchTo(other, b.soort);
      // Geen bericht van vandaag, maar zoeken staat aan: eerst bij de NOS kijken. De beslissing
      // koos soms "geen nieuws" bij een vraag naar achtergrond ("waarom is er oorlog in Oekraïne?",
      // 17 november 2026). Niets gevonden? Dan wel "geen nieuws".
      if (deps.background && (b.zoekvraag || b.onderwerp)) {
        const zoekvraag = b.zoekvraag ?? cleanQuery(b.onderwerp);
        if (zoekvraag) {
          return searchAndAnswer({ zoekvraag, herformulering: null, actueel: false }, b.soort, (reason) =>
            fixed(reason === 'geen' ? noNews(b.onderwerp) : noBackground(reason), b.soort),
          );
        }
      }
      return { ...same, article: current, answer: withAttempts(deps.fixed(noNews(b.onderwerp))), decision: b.soort };
    }
  }
}
