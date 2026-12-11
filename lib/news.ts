import demoArticles from '@/data/articles.json';
import { feedHasVideo, feedImage, feedUrls, foreignFeedUrls, mergeFeeds, type Region } from './feeds';
import { cachedRead, keepFeeds, type CacheStore, type Kept, type Served } from './newscache.ts';

export type Article = {
  id: string;
  title: string;
  source: string;
  sourceUrl: string;
  published: string;
  topic: string;
  body: string;
  // De afbeelding bij het bericht (de enclosure in de NOS-feed), of null.
  image: string | null;
  // Nederlands nieuws, of buitenlands nieuws (alleen voor vragen, zie lib/feeds.ts).
  region: Region;
  // Er hoort een NOS-video bij (de videofeed); de stream zoekt lib/video.ts op.
  video?: boolean;
};

// `served`: of de lijst vers was, oud maar bruikbaar (verversing op de achtergrond), of dat de
// aanvraag op de NOS moest wachten. Alleen voor de metingen.
export type StorySet = { stories: Article[]; live: boolean; served?: Served<Article[]>['served'] };

// Nederlands nieuws: NOS Binnenland en Politiek (zie lib/feeds.ts; instelbaar met NEWS_FEEDS).
const FEEDS = feedUrls(process.env.NEWS_FEEDS);
const FOREIGN_FEEDS = foreignFeedUrls(process.env.NEWS_FOREIGN_FEEDS);
const FEED_SOURCE = 'NOS';
// De NOS-feed zelf is tot 60 seconden oud (cache-control: max-age=60). Vaker ophalen heeft dus geen
// zin; minder vaak maakt vragen als "wat is er de afgelopen 10 minuten gebeurd?" onbetrouwbaar.
// Ook na een mislukte poging: zo vaak hooguit opnieuw.
const CACHE_MS = 60 * 1000;
// Is de NOS even onbereikbaar (alle feeds in een timeout, gezien op 17 november 2026), dan de laatste
// goede lijst zolang die niet ouder is dan dit. Anders zag de pagina een minuut lang "geen nieuws".
// Tot die leeftijd krijgt een aanvraag ook meteen de vorige lijst terwijl de nieuwe wordt opgehaald.
const STALE_MS = 30 * 60 * 1000;
const MAX_BODY = 6000;

// Alleen server-side: haalt de NOS-feeds op en houdt ze een minuut vast (lib/newscache.ts: daarna
// krijgt een aanvraag meteen de vorige lijst, en komt de nieuwe op de achtergrond). De pagina houdt
// het bericht in beeld vast op id, dus nieuwe berichten verschuiven een lopend gesprek niet.
// Mislukt een feed, dan zijn vorige resultaat (tot STALE_MS oud); is er geen Nederlands nieuws, dan
// de demo-artikelen (live: false).
// Op globalThis en met één lopende verversing: in de ontwikkelserver heeft elke route een eigen
// kopie van deze module, en /api/news en /api/explain moeten dezelfde berichten zien.
const store = globalThis as typeof globalThis & {
  __novaNewsCache?: { list: CacheStore<Article[]>; feeds: Kept<Article>; seen: Map<string, Article> };
};
const news = (store.__novaNewsCache ??= { list: { snapshot: null, loading: null }, feeds: new Map(), seen: new Map() });

// Berichten die de server eerder liet zien, ook als ze intussen uit de feed zijn (de feed houdt
// alleen de nieuwste 20 per rubriek). Zo kan iemand doorvragen over een bericht dat nog in beeld
// staat. Begrensd: de oudste gaan eruit.
const MAX_SEEN = 300;

function remember(pool: Article[]) {
  for (const a of pool) {
    news.seen.delete(a.id);
    news.seen.set(a.id, a);
  }
  while (news.seen.size > MAX_SEEN) news.seen.delete(news.seen.keys().next().value!);
}

export function seenArticle(id: string): Article | null {
  return news.seen.get(id) ?? null;
}

const ENTITIES: Record<string, string> = {
  nbsp: ' ', quot: '"', apos: "'", lt: '<', gt: '>',
  eacute: 'é', egrave: 'è', euml: 'ë', iuml: 'ï', ouml: 'ö', uuml: 'ü', auml: 'ä', ccedil: 'ç',
  hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', euro: '€',
};

function decode(s: string) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name] ?? m)
    .replace(/&amp;/g, '&');
}

// Feedtekst naar platte alinea's. Werkt voor CDATA en voor HTML als entities.
function plain(raw: string) {
  const html = decode(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
  return decode(
    html
      .replace(/<(script|style|figure|iframe)[\s\S]*?<\/\1>/gi, '')
      .replace(/<\/(p|h\d|li|blockquote|div)>|<br\s*\/?>/gi, '\n\n')
      .replace(/<[^>]+>/g, ''),
  )
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
}

function tag(xml: string, name: string) {
  return xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
}

export function parseFeed(xml: string, source: string, region: Region = 'nl'): Article[] {
  return [...xml.matchAll(/<item[\s>][\s\S]*?<\/item>/g)].flatMap(([item]) => {
    const title = plain(tag(item, 'title'));
    const link = plain(tag(item, 'link'));
    const date = new Date(plain(tag(item, 'pubDate')));
    const body = plain(tag(item, 'content:encoded') || tag(item, 'description')).slice(0, MAX_BODY);
    if (!title || !link || !body || isNaN(date.getTime())) return [];

    const slug = (plain(tag(item, 'guid')) || link).split(/[/?#]/).filter(Boolean).pop() ?? link;
    return [{
      id: slug.replace(/[^a-z0-9-]/gi, '').slice(0, 60) || String(date.getTime()),
      title,
      source,
      sourceUrl: link,
      published: date.toISOString(),
      topic: plain(tag(item, 'category')) || 'Nieuws',
      body,
      image: feedImage(item),
      region,
      video: feedHasVideo(item),
    }];
  });
}

async function fetchPool() {
  const feeds = [
    ...FEEDS.map((url) => ({ url, region: 'nl' as const })),
    ...FOREIGN_FEEDS.map((url) => ({ url, region: 'buitenland' as const })),
  ];
  const results = await Promise.all(
    feeds.map(async ({ url, region }) => {
      try {
        const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
        if (!res.ok) throw new Error(`${url}: ${res.status}`);
        return { url, items: parseFeed(await res.text(), FEED_SOURCE, region) };
      } catch (err) {
        console.error('[news] NOS-feed niet gelezen:', err instanceof Error ? err.message : err);
        return { url, items: null };
      }
    }),
  );
  const now = Date.now();
  const { lists, fetchedAt, failed, reused } = keepFeeds(results, news.feeds, now, STALE_MS);
  if (reused) console.error(`[news] ${failed} NOS-feed(s) niet bereikbaar, ${reused} vorige lijst(en) blijven staan`);
  // Nederlandse feeds eerst: staat een bericht ook in Buitenland, dan blijft het Nederlands nieuws.
  const pool = mergeFeeds(lists);
  if (pool.some((a) => a.region === 'nl')) {
    remember(pool);
    return { value: pool, live: true, fetchedAt };
  }
  console.error('[news] geen bruikbare Nederlandse NOS-berichten, terugval op demo-artikelen');
  const demo: Article[] = demoArticles.map((a) => ({ ...a, image: null, region: 'nl' as const }));
  return { value: demo, live: false, fetchedAt: now };
}

// Zoveel verhalen noemt de opening. De rest van de feed staat erachter, zodat je
// ook naar ander nieuws kunt vragen.
export const OPENING_COUNT = 3;

// Alle berichten uit de feed. Vooraan de drie voor de opening: de nieuwste, met voorkeur
// voor berichten met genoeg tekst om over door te vragen. Daarna de rest, nieuwste eerst.
// (De nummering van een lopend gesprek bewaakt de pagina zelf, in refreshArticles.)
// Helemaal achteraan het buitenlandse nieuws, nieuwste eerst: alleen voor vragen, niet voor de
// opening of de lijst.
// `defer`: houdt een verversing op de achtergrond vast tot ze klaar is (after() in een route).
export async function getStories(defer?: (task: Promise<unknown>) => void): Promise<StorySet> {
  const { value: pool, live, served } = await cachedRead(news.list, { load: fetchPool, freshMs: CACHE_MS, maxAgeMs: STALE_MS, defer });
  const newest = (list: Article[]) => [...list].sort((a, b) => b.published.localeCompare(a.published));
  const recent = newest(pool.filter((a) => a.region === 'nl'));
  const foreign = newest(pool.filter((a) => a.region === 'buitenland'));

  const rich = recent.slice(0, 12).filter((a) => a.body.length >= 400);
  const opening = [...rich, ...recent.filter((a) => !rich.includes(a))].slice(0, OPENING_COUNT);
  return { stories: [...opening, ...recent.filter((a) => !opening.includes(a)), ...foreign], live, served };
}
