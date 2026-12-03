import { createHmac, timingSafeEqual } from 'node:crypto';

// Achtergrond opzoeken bij de NOS, voor een vraag als "Hoe is die oorlog begonnen?". Alleen
// server-side: TAVILY_API_KEY blijft hier. Zoeken met Tavily Search (alleen nos.nl), de tekst van
// hooguit twee artikelen ophalen met Tavily Extract, en daar korte fragmenten van maken voor het
// taalmodel. Docs: docs.tavily.com/documentation/api-reference/endpoint/search en …/extract.
//
// Wanneer: alleen als de beslissing bij een vraag "achtergrond" kiest (lib/questions.ts). Dat is
// dezelfde modelaanroep die er al was; zoeken kost geen extra taalmodelaanroep.
//
// Geen database en geen cache: de opgehaalde bronnen gaan mee in het gesprek in de pagina, net als
// de eerdere uitleg (`previous`). De server ondertekent ze (signSources), zodat de browser geen
// eigen tekst als NOS-artikel kan terugsturen. Na een refresh zoekt Nova gewoon opnieuw.
//
// Instellen (.env.local, en in Vercel onder Settings → Environment Variables):
//   TAVILY_API_KEY=tvly-...            zonder sleutel staat zoeken uit en werkt Nova zoals voorheen
//   NOVA_SEARCH_TIMEOUT_MS=4000        per zoekopdracht
//   NOVA_EXTRACT_TIMEOUT_MS=6000       voor het ophalen van de artikelen samen
//   NOVA_BACKGROUND_DEADLINE_MS=10000  alles samen (zoeken, herformulering, ophalen, herkansingen)

const SEARCH_URL = 'https://api.tavily.com/search';
const EXTRACT_URL = 'https://api.tavily.com/extract';

// Een opgehaald NOS-artikel, zoals het taalmodel en de pagina het krijgen. `text` zijn fragmenten
// uit het artikel (geen volledig artikel), `published` en `updated` alleen als bekend: nooit
// geraden. `image`: de hoofdfoto van het artikel, alleen van de beeldbank van de NOS; alleen voor in
// beeld, niet voor het model. `sig`: de handtekening van de server (signSources).
export type BackgroundSource = {
  url: string;
  title: string;
  published: string | null;
  updated: string | null;
  fetched: string;
  image: string | null;
  text: string;
  sig?: string;
};

// Wat de pagina bij een antwoord laat zien: zonder tekst en handtekening.
export type SourceMeta = Omit<BackgroundSource, 'text' | 'sig'>;

export type Failure = 'geen' | 'timeout' | 'limiet' | 'fout';

// Voor de metingen: alleen getallen en korte codes, nooit de zoekvraag zelf.
export type SearchTiming = {
  searchMs: number;
  extractMs: number;
  searches: number;
  candidates: number;
  extracted: number;
  failed: number;
  outcome: 'ok' | Failure;
};

export type BackgroundResult = ({ ok: true; sources: BackgroundSource[] } | { ok: false; reason: Failure }) & { timing: SearchTiming };

export type SearchRequest = { zoekvraag: string; herformulering: string | null; actueel: boolean };

export type SearchOptions = {
  key: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  searchTimeoutMs?: number;
  extractTimeoutMs?: number;
  deadlineMs?: number;
  // Vóór elke echte aanroep naar Tavily, ook een herkansing: false is "limiet bereikt" (route).
  allow?: () => boolean;
  now?: () => number;
};

const MAX_ARTICLES = 2;
// In het gesprek: de nieuwste bronnen eerst, zodat de aanvraag niet blijft groeien.
export const MAX_SOURCES = 4;
// Per bron naar het taalmodel. Twee bronnen samen zijn zo'n 1500 tokens: past ruim binnen de
// minuutlimiet van Groq (lib/groq.ts).
export const MAX_SOURCE_TEXT = 2500;
// Minder tekst dan dit is geen bruikbaar artikel (een fotopagina, een video met een onderschrift).
const MIN_SOURCE_TEXT = 400;
// Tavily geeft elk resultaat een relevantiescore (0 tot 1). Daaronder gaat het vrijwel nooit over de vraag.
const MIN_SCORE = 0.15;
// Ondertekende bronnen gelden een halve dag; daarna zoekt Nova opnieuw.
const MAX_SOURCE_AGE_MS = 12 * 60 * 60 * 1000;

export const searchEnabled = () => !!process.env.TAVILY_API_KEY;

export function timeouts(env: Record<string, string | undefined> = process.env) {
  const ms = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 500 && n <= 30000 ? n : fallback;
  };
  return {
    searchTimeoutMs: ms(env.NOVA_SEARCH_TIMEOUT_MS, 4000),
    extractTimeoutMs: ms(env.NOVA_EXTRACT_TIMEOUT_MS, 6000),
    deadlineMs: ms(env.NOVA_BACKGROUND_DEADLINE_MS, 10000),
  };
}

// ---------- welke adressen ----------

// nos.nl of een echt subdomein daarvan (www.nos.nl), via https. Niet nos.nl.example.com of
// mijnnos.nl.
export function isNosUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && (host === 'nos.nl' || host.endsWith('.nos.nl'));
}

// Tavily geeft nos.nl soms als http://, ook naast dezelfde pagina met https (gezien 17 november
// 2026). De NOS is alleen via https: dan hetzelfde adres met https, zonder #.
export function nosHttps(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:') url.protocol = 'https:';
    url.hash = '';
    return isNosUrl(url.href) ? url.href : null;
  } catch {
    return null;
  }
}

// Een foto van de NOS-beeldbank (images.cdn.nos.nl), dezelfde als in de RSS-feed. Andere adressen
// niet: de pagina laat dit zien.
export function nosImage(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 500) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'images.cdn.nos.nl' && !url.username && !url.port ? url.href : null;
  } catch {
    return null;
  }
}

// Een redactioneel artikel of liveblog van de NOS: nos.nl/artikel/2512345-…, ook onder een
// programma (nos.nl/nieuwsuur/artikel/…). Niet: overzichtspagina's, zoeken, video's, downloads,
// en andere subdomeinen zoals over.nos.nl (bedrijfsinformatie, geen journalistiek).
export function isNosArticle(value: string): boolean {
  if (!isNosUrl(value)) return false;
  const url = new URL(value);
  if (url.hostname !== 'nos.nl' && url.hostname !== 'www.nos.nl') return false;
  if (/\.(pdf|docx?|xlsx?|pptx?|zip|jpe?g|png|gif|webp|mp3|mp4|m3u8)$/i.test(url.pathname)) return false;
  return /^\/(?:[a-z0-9-]+\/)*(?:artikel|liveblog)\/\d+(?:-[^/]*)?\/?$/i.test(url.pathname);
}

// ---------- tekst ----------

// Markdown van Tavily Extract naar platte tekst: afbeeldingen weg, links naar hun tekst.
export function plainText(markdown: string) {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/[*_`>|]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// Een foutpagina, cookiemuur of lege pagina is geen artikel, ook al kwam er tekst terug.
const NOT_AN_ARTICLE = /pagina (?:is )?niet gevonden|page not found|\b404\b|access denied|er ging iets mis|something went wrong|schakel javascript in|enable javascript|toestemming voor cookies/i;

// De fragmenten van één artikel, of null als het geen bruikbaar artikel is. Tavily Extract met een
// `query` geeft de relevantste stukken, gescheiden door "[...]".
export function passages(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw
    .split(/\[\s*(?:\.\.\.|…)\s*\]/)
    .map(plainText)
    .filter((p) => p.length >= 80);
  const text = parts.join('\n…\n');
  if (text.length < MIN_SOURCE_TEXT || NOT_AN_ARTICLE.test(text.slice(0, 400))) return null;
  if (text.length <= MAX_SOURCE_TEXT) return text;
  // Afkappen na een hele zin.
  const cut = text.slice(0, MAX_SOURCE_TEXT);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'));
  return end > MAX_SOURCE_TEXT / 2 ? cut.slice(0, end + 1) : cut;
}

// " | NOS" en dergelijke achter de titel weg.
export function cleanTitle(title: unknown) {
  if (typeof title !== 'string') return null;
  const clean = title.replace(/\s*[|–-]\s*NOS(?: Nieuws)?\s*$/i, '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 200) : null;
}

// Een datum alleen als die echt te lezen is; anders null.
export function isoDate(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// ---------- Tavily ----------

class SearchError extends Error {
  readonly reason: Failure;
  // Tavily antwoordde wel, met een foutstatus: opnieuw proberen helpt dan niet.
  readonly http: boolean;
  constructor(reason: Failure, message: string, http = false) {
    super(message);
    this.reason = reason;
    this.http = http;
  }
}

// Eén keer opnieuw bij een netwerkfout of timeout (niet bij een HTTP-status van Tavily). Op 17
// november 2026 liep de dev-server een paar keer vast op een verbinding die stil was weggevallen,
// terwijl een nieuwe verbinding binnen een halve seconde antwoordde.
// `deadline`: het tijdstip (Date.now) waarop alles samen klaar moet zijn (findBackground).
type Budget = SearchOptions & { deadline: number };

async function post(url: string, body: Record<string, unknown>, timeoutMs: number, opts: Budget) {
  try {
    return await postOnce(url, body, timeoutMs, opts);
  } catch (err) {
    // Een herkansing alleen bij een netwerkfout of timeout, en als er nog tijd is.
    if (!(err instanceof SearchError) || err.http || opts.deadline - Date.now() < 1000) throw err;
    console.error(`[achtergrond] ${err.message}, nog één keer`);
    return postOnce(url, body, timeoutMs, opts);
  }
}

// Een fout van de verbinding (niet van Tavily): afgebroken door de gebruiker gaat ongewijzigd door,
// de rest wordt "timeout" of "fout", met alleen de soort en de netwerkcode voor de serverlog.
function transportError(err: unknown, opts: SearchOptions): never {
  if (opts.signal?.aborted) throw opts.signal.reason ?? err;
  const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
  const cause = err instanceof Error && err.cause && typeof err.cause === 'object' ? (err.cause as { code?: unknown }).code : undefined;
  throw new SearchError(timeout ? 'timeout' : 'fout', `${err instanceof Error ? err.name : 'fout'}${cause ? ` (${String(cause)})` : ''}`);
}

async function postOnce(url: string, body: Record<string, unknown>, timeoutMs: number, opts: Budget) {
  const remaining = opts.deadline - Date.now();
  if (remaining < 300) throw new SearchError('timeout', 'totale tijd op', true);
  // Eigen limiet (per bezoeker en in totaal): telt elke echte aanroep, ook een herkansing.
  if (opts.allow && !opts.allow()) throw new SearchError('limiet', 'eigen limiet', true);
  const doFetch = opts.fetch ?? fetch;
  const timeout = AbortSignal.timeout(Math.min(timeoutMs, remaining));
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  let text: string;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.key}` },
      body: JSON.stringify(body),
      signal,
    });
    // Ook het lezen van het antwoord kan vastlopen of afbreken: dat is een fout van de verbinding.
    text = res.ok ? await res.text() : '';
  } catch (err) {
    transportError(err, opts);
  }
  // 429: te veel aanvragen; 432 en 433: het tegoed of de limiet van het plan is op.
  if (res.status === 429 || res.status === 432 || res.status === 433) throw new SearchError('limiet', String(res.status), true);
  if (res.status === 401 || res.status === 403) console.error('[achtergrond] Tavily weigert TAVILY_API_KEY (status', res.status, '): controleer de sleutel');
  if (!res.ok) throw new SearchError('fout', String(res.status), true);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new SearchError('fout', 'geen json', true);
  }
}

type Candidate = { url: string; title: string; published: string | null; score: number };

// Zoeken op nos.nl. Voor achtergrond zonder datumfilter (anders vallen oude artikelen weg); voor
// nieuwe ontwikkelingen als nieuws van de afgelopen maand.
async function search(query: string, actueel: boolean, opts: Budget & { searchTimeoutMs: number }): Promise<Candidate[]> {
  const data = await post(
    SEARCH_URL,
    {
      query,
      include_domains: ['nos.nl'],
      topic: actueel ? 'news' : 'general',
      ...(actueel ? { time_range: 'month' } : {}),
      search_depth: 'fast',
      max_results: 3,
      include_answer: false,
      include_raw_content: false,
      include_published_date: true,
    },
    opts.searchTimeoutMs,
    opts,
  );
  const results = Array.isArray(data.results) ? data.results : [];
  const seen = new Set<string>();
  const list: Candidate[] = [];
  for (const r of results as Record<string, unknown>[]) {
    const url = r && typeof r.url === 'string' ? nosHttps(r.url) : null;
    if (!url || !isNosArticle(url)) continue;
    const score = typeof r.score === 'number' ? r.score : 0;
    const title = cleanTitle(r.title);
    if (seen.has(url) || !title || score < MIN_SCORE) continue;
    seen.add(url);
    list.push({ url, title, published: isoDate(r.published_date), score });
  }
  return list;
}

// De beste artikelen uit één of twee zoekacties: op score, zonder dubbele, hooguit MAX_ARTICLES.
function best(list: Candidate[]) {
  const seen = new Set<string>();
  return [...list]
    .sort((a, b) => b.score - a.score)
    .filter((c) => !seen.has(c.url) && seen.add(c.url))
    .slice(0, MAX_ARTICLES);
}

async function extract(
  candidates: Candidate[],
  query: string,
  opts: Budget & { extractTimeoutMs: number },
  fetched: string,
): Promise<{ sources: BackgroundSource[]; failed: number }> {
  const data = await post(
    EXTRACT_URL,
    {
      urls: candidates.map((c) => c.url),
      query,
      chunks_per_source: 3,
      extract_depth: 'basic',
      format: 'markdown',
      include_published_date: true,
      // De hoofdfoto, voor in beeld bij het antwoord.
      include_images: true,
      // Tavily wacht per artikel; iets korter dan onze eigen grens, zodat er een antwoord komt.
      timeout: Math.min(60, Math.max(1, Math.floor(opts.extractTimeoutMs / 1000) - 1)),
    },
    opts.extractTimeoutMs,
    opts,
  );
  // Ook bij status 200 kan een artikel mislukt zijn (failed_results), of leeg of een foutpagina zijn.
  const results = Array.isArray(data.results) ? (data.results as Record<string, unknown>[]) : [];
  const sources: BackgroundSource[] = [];
  // De volgorde van Tavily is niet gegarandeerd: in de volgorde van de zoekresultaten, op adres.
  for (const c of candidates) {
    const r = results.find((x) => x && typeof x.url === 'string' && x.url.split('#')[0] === c.url);
    const text = r ? passages(r.raw_content) : null;
    if (!r || !text) continue;
    const image = Array.isArray(r.images) ? (r.images.map(nosImage).find(Boolean) ?? null) : null;
    sources.push({ url: c.url, title: c.title, published: c.published ?? isoDate(r.published_date), updated: null, fetched, image, text });
  }
  return { sources, failed: candidates.length - sources.length };
}

// Zoeken, zo nodig één keer met de herformulering, en de tekst ophalen. Gooit alleen als de
// gebruiker de vraag afbreekt (opts.signal); al het andere komt terug als { ok: false }.
export async function findBackground(req: SearchRequest, options: SearchOptions): Promise<BackgroundResult> {
  const settings = { ...timeouts(), ...options };
  // De totale deadline in echte tijd (Date.now), ook als de tests de klok van `now` vastzetten.
  const opts = { ...settings, deadline: Date.now() + settings.deadlineMs };
  const now = opts.now ?? Date.now;
  const timing: SearchTiming = { searchMs: 0, extractMs: 0, searches: 0, candidates: 0, extracted: 0, failed: 0, outcome: 'ok' };
  const fail = (reason: Failure): BackgroundResult => ({ ok: false, reason, timing: { ...timing, outcome: reason } });
  // Ook bij een fout: hoe lang het duurde, in de stap waar het misging.
  let step: 'search' | 'extract' = 'search';
  let stepStart = now();
  try {
    const searchStart = stepStart;
    let query = req.zoekvraag;
    timing.searches++;
    let found = best(await search(query, req.actueel, opts));
    // Te weinig (geen of één bruikbaar artikel): één keer met de herformulering, en de beste van beide.
    if (found.length < MAX_ARTICLES && req.herformulering) {
      timing.searches++;
      const more = await search(req.herformulering, req.actueel, opts);
      // De passages bij de zoekvraag die het beste artikel opleverde.
      if (more.length && (!found.length || more[0].score > found[0].score)) query = req.herformulering;
      found = best([...found, ...more]);
    }
    timing.searchMs = now() - searchStart;
    timing.candidates = found.length;
    if (!found.length) return fail('geen');

    step = 'extract';
    const extractStart = (stepStart = now());
    const { sources, failed } = await extract(found, query, opts, new Date(now()).toISOString());
    timing.extractMs = now() - extractStart;
    timing.extracted = sources.length;
    timing.failed = failed;
    // Gevonden, maar geen bruikbare tekst: dan konden we de informatie niet ophalen.
    if (!sources.length) return fail('fout');
    return { ok: true, sources, timing };
  } catch (err) {
    if (step === 'search') timing.searchMs = now() - stepStart;
    else timing.extractMs = now() - stepStart;
    if (err instanceof SearchError) {
      console.error(`[achtergrond] ${step === 'search' ? 'zoeken' : 'ophalen'} mislukt na ${now() - stepStart} ms: ${err.message}`);
      return fail(err.reason);
    }
    throw err;
  }
}

// ---------- in het gesprek ----------

// Nieuwe bronnen voor, bekende erachter, zonder dubbele; hooguit MAX_SOURCES.
export function mergeSources(fresh: BackgroundSource[], known: BackgroundSource[]) {
  const seen = new Set<string>();
  return [...fresh, ...known].filter((s) => !seen.has(s.url) && seen.add(s.url)).slice(0, MAX_SOURCES);
}

export function sourceMeta({ url, title, published, updated, fetched, image }: BackgroundSource): SourceMeta {
  return { url, title, published, updated, fetched, image };
}

// De handtekening: een HMAC met een sleutel afgeleid van TAVILY_API_KEY. Zo is er geen extra
// geheim nodig, en zonder sleutel zijn er ook geen bronnen.
function signature(s: BackgroundSource, key: string) {
  const secret = createHmac('sha256', key).update('nova-achtergrond-v1').digest();
  return createHmac('sha256', secret)
    .update(JSON.stringify([s.url, s.title, s.published, s.updated, s.fetched, s.image, s.text]))
    .digest('base64url');
}

export function signSources(sources: BackgroundSource[], key: string): BackgroundSource[] {
  return sources.map((s) => ({ ...sourceMeta(s), text: s.text, sig: signature(s, key) }));
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : null);
const optionalDate = (v: unknown) => (v === null ? null : typeof v === 'string' && isoDate(v) === v ? v : undefined);

// Wat de browser terugstuurt: alleen bronnen met een geldige handtekening, op een NOS-adres, en
// niet ouder dan een halve dag. De rest valt stil af: dan zoekt Nova zo nodig opnieuw.
export function verifySources(list: unknown, key: string | undefined, now = Date.now()): BackgroundSource[] {
  if (!key || !Array.isArray(list)) return [];
  const ok: BackgroundSource[] = [];
  for (const item of list.slice(0, MAX_SOURCES)) {
    if (!item || typeof item !== 'object') continue;
    const v = item as Record<string, unknown>;
    const url = str(v.url, 500);
    const title = str(v.title, 200);
    const text = str(v.text, MAX_SOURCE_TEXT);
    const fetched = str(v.fetched, 40);
    const published = optionalDate(v.published);
    const updated = optionalDate(v.updated);
    const sig = str(v.sig, 100);
    const image = v.image === null ? null : nosImage(v.image);
    if (!url || !isNosArticle(url) || !title || !text || !fetched || !sig || published === undefined || updated === undefined) continue;
    if (v.image !== null && !image) continue;
    const age = now - Date.parse(fetched);
    if (!(age >= -60_000 && age <= MAX_SOURCE_AGE_MS)) continue;
    const source = { url, title, published, updated, fetched, image, text };
    const expected = Buffer.from(signature(source, key));
    const given = Buffer.from(sig);
    if (expected.length === given.length && timingSafeEqual(expected, given)) ok.push({ ...source, sig });
  }
  return ok;
}

// Wat Nova zegt als het niet lukt. Vaste zinnen: geen taalmodel, dus ook geen feiten die niet
// zijn opgezocht.
export function noBackground(reason: Failure) {
  return reason === 'geen'
    ? 'Ik heb bij de NOS geen achtergrond over deze vraag gevonden. Daarom kan ik er nu niets zeker over zeggen.'
    : 'Het lukt nu niet om de achtergrond bij de NOS op te halen. Probeer het straks nog eens.';
}

// De nummers die het taalmodel noemt ("bronnen": [1, 2]) naar echt opgehaalde bronnen. Andere
// nummers of tekst vallen af: het model kan geen eigen bron of adres toevoegen.
export function citedSources(value: unknown, sources: BackgroundSource[]): BackgroundSource[] {
  if (!Array.isArray(value)) return [];
  const picked = new Set<number>();
  for (const n of value) if (Number.isInteger(n) && n >= 1 && n <= sources.length) picked.add(n - 1);
  return [...picked].sort((a, b) => a - b).map((i) => sources[i]);
}
