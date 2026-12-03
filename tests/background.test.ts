import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_SOURCE_TEXT,
  citedSources,
  findBackground,
  isNosArticle,
  isNosUrl,
  mergeSources,
  noBackground,
  passages,
  signSources,
  timeouts,
  verifySources,
  type BackgroundSource,
} from '../lib/background.ts';

// Achtergrond bij de NOS met een nep-Tavily: geen netwerk, geen tegoed. Of het echt werkt, laat
// scripts/background-live.ts zien (met een sleutel).

const NOW = Date.parse('2026-11-17T10:00:00Z');
const KEY = 'test-sleutel';

// Een lap artikeltekst zoals Tavily Extract die met een query teruggeeft: stukken met "[...]".
const article = (topic: string) =>
  [
    `# ${topic}\n\nOp 24 februari 2022 viel Rusland Oekraïne binnen. Volgens het Russische leger ging het om een "speciale militaire operatie". Dat schreef de NOS die dag in een liveblog over de eerste uren van de inval.`,
    `Het conflict begon al eerder. In 2014 annexeerde Rusland de Krim, na een omstreden referendum. In het oosten van Oekraïne braken daarna gevechten uit tussen het leger en pro-Russische separatisten.`,
    `![foto](https://cdn.nos.nl/beeld.jpg) Volgens [Oekraïne](https://nos.nl/tag/oekraine) was de inval een aanval op een soeverein land. Westerse landen reageerden met sancties tegen Rusland en steun aan Oekraïne.`,
  ].join(' [...] ');

type Call = { url: string; body: Record<string, unknown> };

function tavily(handlers: { search?: (body: Record<string, unknown>, n: number) => unknown; extract?: (body: Record<string, unknown>) => unknown }) {
  const calls: Call[] = [];
  let searches = 0;
  const fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    const result = url.endsWith('/search') ? handlers.search?.(body, searches++) : handlers.extract?.(body);
    if (result instanceof Response) return result;
    if (typeof result === 'function') return (result as (s: AbortSignal) => Promise<Response>)(init.signal!);
    return Response.json(result ?? {});
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const RESULTS = {
  results: [
    { url: 'https://nos.nl/artikel/2418536-rusland-valt-oekraine-binnen', title: 'Rusland valt Oekraïne binnen | NOS', score: 0.82, published_date: '2022-02-24T05:00:00Z', content: 'zoekfragment' },
    { url: 'https://nos.nl/artikel/2002123-krim-geannexeerd', title: 'Rusland neemt de Krim in', score: 0.71, published_date: 'Tue, 18 Mar 2014 12:00:00 GMT', content: 'zoekfragment' },
    { url: 'https://nos.nl.voorbeeld.com/artikel/1-nep', title: 'Nep', score: 0.99, content: 'nep' },
  ],
};

const PHOTO = 'https://images.cdn.nos.nl/2/2/j/R/foto-1280x720.webp';
const EXTRACTED = (body: Record<string, unknown>) => ({
  results: (body.urls as string[]).map((url) => ({ url, raw_content: article(url), images: ['https://voorbeeld.com/reclame.jpg', PHOTO] })),
  failed_results: [],
});

const opts = (fetch: typeof globalThis.fetch, extra = {}) => ({ key: KEY, fetch, now: () => NOW, ...extra });

describe('adressen', () => {
  it('alleen nos.nl en echte subdomeinen', () => {
    assert.ok(isNosUrl('https://nos.nl/artikel/1'));
    assert.ok(isNosUrl('https://www.nos.nl/artikel/1'));
    assert.ok(isNosUrl('https://over.nos.nl/organisatie'));
    for (const bad of ['https://nos.nl.voorbeeld.com/artikel/1', 'https://mijnnos.nl/artikel/1', 'http://nos.nl/artikel/1', 'https://nos.nl:8443/artikel/1', 'https://iemand@nos.nl/artikel/1', 'geen adres']) {
      assert.equal(isNosUrl(bad), false, bad);
    }
  });

  it('alleen redactionele artikelen: geen overzicht, video, download of bedrijfspagina', () => {
    assert.ok(isNosArticle('https://nos.nl/artikel/2418536-rusland-valt-oekraine-binnen'));
    assert.ok(isNosArticle('https://nos.nl/liveblog/2418000-oorlog-in-oekraine'));
    assert.ok(isNosArticle('https://nos.nl/nieuwsuur/artikel/2400000-achtergrond'));
    for (const bad of [
      'https://nos.nl/nieuws/buitenland',
      'https://nos.nl/zoeken/?q=oekraine',
      'https://nos.nl/video/2418537-beelden-van-de-inval',
      'https://nos.nl/artikel/2418536.pdf',
      'https://over.nos.nl/artikel/123-persbericht',
      'https://nos.nl/collectie/13901',
    ]) {
      assert.equal(isNosArticle(bad), false, bad);
    }
  });
});

describe('zoeken en ophalen', () => {
  it('een historische vraag: alleen NOS, de afgesproken instellingen, twee artikelen met fragmenten', async () => {
    const t = tavily({ search: () => RESULTS, extract: EXTRACTED });
    const r = await findBackground({ zoekvraag: 'begin oorlog Rusland Oekraïne', herformulering: null, actueel: false }, opts(t.fetch));
    assert.equal(r.ok, true);
    const search = t.calls[0];
    assert.equal(search.url, 'https://api.tavily.com/search');
    assert.deepEqual(search.body.include_domains, ['nos.nl']);
    assert.equal(search.body.topic, 'general');
    assert.equal(search.body.search_depth, 'fast');
    assert.equal(search.body.max_results, 3);
    assert.equal(search.body.include_answer, false);
    assert.equal(search.body.include_raw_content, false);
    assert.equal(search.body.time_range, undefined, 'geen datumfilter: oude artikelen tellen mee');
    assert.equal(search.body.start_date, undefined);
    const extract = t.calls[1];
    assert.equal(extract.url, 'https://api.tavily.com/extract');
    assert.deepEqual(extract.body.urls, ['https://nos.nl/artikel/2418536-rusland-valt-oekraine-binnen', 'https://nos.nl/artikel/2002123-krim-geannexeerd'], 'het nepdomein valt af, ook met de hoogste score');
    assert.equal(t.calls.length, 2, 'één zoekactie, één keer ophalen');
    if (!r.ok) return;
    const [first, second] = r.sources;
    assert.equal(first.title, 'Rusland valt Oekraïne binnen', '" | NOS" weg');
    assert.equal(first.published, '2022-02-24T05:00:00.000Z');
    assert.equal(second.published, '2014-03-18T12:00:00.000Z');
    assert.equal(first.updated, null, 'geen wijzigingsdatum bekend: niet geraden');
    assert.equal(first.fetched, new Date(NOW).toISOString());
    assert.equal(extract.body.include_images, true);
    assert.equal(first.image, PHOTO, 'alleen een foto van de NOS-beeldbank');
    assert.match(first.text, /24 februari 2022/);
    assert.doesNotMatch(first.text, /https?:|!\[/, 'geen adressen of afbeeldingen naar het model');
    assert.doesNotMatch(first.text, /zoekfragment/, 'zoekfragmenten zijn geen artikeltekst');
    assert.equal(r.timing.searches, 1);
    assert.equal(r.timing.extracted, 2);
    assert.equal(r.timing.outcome, 'ok');
  });

  it('nieuwe ontwikkelingen: nieuws van de afgelopen maand', async () => {
    const t = tavily({ search: () => RESULTS, extract: EXTRACTED });
    await findBackground({ zoekvraag: 'Oekraïne laatste nieuws', herformulering: null, actueel: true }, opts(t.fetch));
    assert.equal(t.calls[0].body.topic, 'news');
    assert.equal(t.calls[0].body.time_range, 'month');
  });

  it('niets gevonden: één herformulering, niet meer, en niet ophalen', async () => {
    const t = tavily({ search: () => ({ results: [{ url: 'https://nos.nl/nieuws/buitenland', title: 'Buitenland', score: 0.9 }] }) });
    const r = await findBackground({ zoekvraag: 'eerste', herformulering: 'tweede', actueel: false }, opts(t.fetch));
    assert.deepEqual(r, { ok: false, reason: 'geen', timing: { ...r.timing, outcome: 'geen' } });
    assert.deepEqual(t.calls.map((c) => c.body.query), ['eerste', 'tweede']);
    assert.equal(t.calls.some((c) => c.url.endsWith('/extract')), false);
    assert.match(noBackground('geen'), /geen achtergrond/);
  });

  it('de herformulering vindt wel iets: daarmee verder', async () => {
    const t = tavily({ search: (_, n) => (n === 0 ? { results: [] } : RESULTS), extract: EXTRACTED });
    const r = await findBackground({ zoekvraag: 'eerste', herformulering: 'tweede', actueel: false }, opts(t.fetch));
    assert.equal(r.ok, true);
    assert.equal(t.calls[2].body.query, 'tweede', 'de passages bij de zoekvraag die werkte');
  });

  it('http-adressen van Tavily: als https, en dubbele één keer', async () => {
    const url = 'nos.nl/artikel/2611461-oorlog-oekraine';
    const t = tavily({
      search: () => ({ results: [{ url: `https://nos.nl/collectie/13965`, title: 'Oorlog', score: 0.6 }, { url: `http://${url}`, title: 'A', score: 0.5 }, { url: `https://${url}#kop`, title: 'A', score: 0.5 }] }),
      extract: EXTRACTED,
    });
    await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.deepEqual(t.calls[1].body.urls, [`https://${url}`]);
  });

  it('één bruikbaar artikel: één herformulering erbij, de beste twee van beide', async () => {
    const one = { results: [{ url: 'https://nos.nl/artikel/1-zwak', title: 'Zwak', score: 0.4 }] };
    const two = { results: [{ url: 'https://nos.nl/artikel/2-sterk', title: 'Sterk', score: 0.7 }, { url: 'https://nos.nl/artikel/3-matig', title: 'Matig', score: 0.3 }] };
    const t = tavily({ search: (_, n) => (n === 0 ? one : two), extract: EXTRACTED });
    const r = await findBackground({ zoekvraag: 'eerste', herformulering: 'tweede', actueel: false }, opts(t.fetch));
    assert.equal(r.timing.searches, 2);
    assert.deepEqual(t.calls[2].body.urls, ['https://nos.nl/artikel/2-sterk', 'https://nos.nl/artikel/1-zwak']);
    assert.equal(t.calls[2].body.query, 'tweede', 'de zoekvraag van het beste artikel');
    assert.equal(t.calls.filter((c) => c.url.endsWith('/search')).length, 2, 'nooit een derde zoekactie');
  });

  it('te lage score telt niet als resultaat', async () => {
    const t = tavily({ search: () => ({ results: [{ ...RESULTS.results[0], score: 0.05 }] }) });
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.equal(r.ok ? 'ok' : r.reason, 'geen');
  });

  it('mislukte extractie: failed_results, lege tekst of een foutpagina zijn geen artikel', async () => {
    const t = tavily({
      search: () => RESULTS,
      extract: () => ({
        results: [{ url: 'https://nos.nl/artikel/2418536-rusland-valt-oekraine-binnen', raw_content: `Pagina niet gevonden. ${'x '.repeat(400)}` }],
        failed_results: [{ url: 'https://nos.nl/artikel/2002123-krim-geannexeerd', error: 'timeout' }],
      }),
    });
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.equal(r.ok ? 'ok' : r.reason, 'fout');
    assert.equal(r.timing.failed, 2);
    assert.match(noBackground('fout'), /lukt nu niet/);
  });

  it('één artikel gelukt: alleen dat', async () => {
    const t = tavily({
      search: () => RESULTS,
      extract: () => ({
        results: [{ url: 'https://nos.nl/artikel/2002123-krim-geannexeerd', raw_content: article('Krim') }],
        failed_results: [{ url: 'https://nos.nl/artikel/2418536-rusland-valt-oekraine-binnen', error: 'blocked' }],
      }),
    });
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(r.sources.map((s) => s.title), ['Rusland neemt de Krim in']);
  });

  it('timeout: kort melden, niet blijven wachten', async () => {
    const hang = () => (signal: AbortSignal) =>
      new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const t = tavily({ search: hang });
    const started = Date.now();
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, { key: KEY, fetch: t.fetch, searchTimeoutMs: 50 });
    assert.equal(r.ok ? 'ok' : r.reason, 'timeout');
    assert.ok(Date.now() - started < 1000);
  });

  it('verbinding hangt: één keer opnieuw, dan lukt het', async () => {
    let first = true;
    const t = tavily({
      search: () => {
        if (!first) return RESULTS;
        first = false;
        return (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      },
      extract: EXTRACTED,
    });
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, { key: KEY, fetch: t.fetch, searchTimeoutMs: 50 });
    assert.equal(r.ok, true);
    assert.equal(t.calls.filter((c) => c.url.endsWith('/search')).length, 2);
  });

  it('timeout tijdens het lezen van het antwoord: één herkansing, net als bij de verbinding', async () => {
    let n = 0;
    const t = tavily({
      search: () => {
        if (n++ > 0) return RESULTS;
        const body = new ReadableStream({ start: (c) => c.error(new DOMException('te traag', 'TimeoutError')) });
        return new Response(body, { status: 200 });
      },
      extract: EXTRACTED,
    });
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.equal(r.ok, true);
    assert.equal(t.calls.filter((c) => c.url.endsWith('/search')).length, 2);
  });

  it('echt ongeldige JSON van Tavily: fout, geen herkansing', async () => {
    const t = tavily({ search: () => new Response('<html>kapot</html>', { status: 200 }) });
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.equal(r.ok ? 'ok' : r.reason, 'fout');
    assert.equal(t.calls.length, 1);
  });

  it('afbreken tijdens het lezen van het antwoord: doorgeven, niet als fout', async () => {
    const controller = new AbortController();
    const t = tavily({
      search: () => {
        const body = new ReadableStream({
          start: (c) => {
            controller.abort(new DOMException('ander bericht', 'AbortError'));
            c.error(controller.signal.reason);
          },
        });
        return new Response(body, { status: 200 });
      },
    });
    await assert.rejects(findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch, { signal: controller.signal })), {
      name: 'AbortError',
    });
    assert.equal(t.calls.length, 1);
  });

  it('eigen limiet: telt elke echte aanroep, ook een herkansing', async () => {
    let allowed = 0;
    const t = tavily({ search: () => ({ results: [] }) });
    const r = await findBackground(
      { zoekvraag: 'eerste', herformulering: 'tweede', actueel: false },
      opts(t.fetch, { allow: () => allowed++ < 1 }),
    );
    assert.equal(r.ok ? 'ok' : r.reason, 'limiet');
    assert.equal(t.calls.length, 1, 'de tweede zoekactie mocht niet meer');
  });

  it('totale deadline: geen nieuwe aanroep of herkansing als de tijd op is', async () => {
    const hang = () => (signal: AbortSignal) =>
      new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const t = tavily({ search: hang });
    const started = Date.now();
    const r = await findBackground(
      { zoekvraag: 'eerste', herformulering: 'tweede', actueel: false },
      { key: KEY, fetch: t.fetch, searchTimeoutMs: 5000, deadlineMs: 600 },
    );
    assert.equal(r.ok ? 'ok' : r.reason, 'timeout');
    assert.ok(Date.now() - started < 1500, `duurde ${Date.now() - started} ms`);
    assert.equal(t.calls.length, 1, 'geen herkansing en geen herformulering meer');
  });

  it('een foutstatus van Tavily: niet opnieuw', async () => {
    const t = tavily({ search: () => new Response('{}', { status: 429 }) });
    await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.equal(t.calls.length, 1);
  });

  it('rate limit en tegoed op (429, 432, 433): limiet', async () => {
    for (const status of [429, 432, 433]) {
      const t = tavily({ search: () => new Response('{}', { status }) });
      const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
      assert.equal(r.ok ? 'ok' : r.reason, 'limiet', String(status));
    }
    const t = tavily({ search: () => new Response('kapot', { status: 500 }) });
    const r = await findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch));
    assert.equal(r.ok ? 'ok' : r.reason, 'fout');
  });

  it('onderwerpwissel tijdens het zoeken: stoppen, niets meer ophalen', async () => {
    const controller = new AbortController();
    const t = tavily({
      search: () => (signal: AbortSignal) =>
        new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
          controller.abort(new DOMException('ander bericht', 'AbortError'));
        }),
      extract: EXTRACTED,
    });
    await assert.rejects(findBackground({ zoekvraag: 'x y', herformulering: null, actueel: false }, opts(t.fetch, { signal: controller.signal })), {
      name: 'AbortError',
    });
    assert.equal(t.calls.some((c) => c.url.endsWith('/extract')), false);
  });

  it('timeouts instelbaar, met grenzen', () => {
    assert.deepEqual(timeouts({}), { searchTimeoutMs: 4000, extractTimeoutMs: 6000, deadlineMs: 10000 });
    assert.deepEqual(timeouts({ NOVA_SEARCH_TIMEOUT_MS: '2500', NOVA_EXTRACT_TIMEOUT_MS: 'snel', NOVA_BACKGROUND_DEADLINE_MS: '8000' }), {
      searchTimeoutMs: 2500,
      extractTimeoutMs: 6000,
      deadlineMs: 8000,
    });
    assert.equal(timeouts({ NOVA_SEARCH_TIMEOUT_MS: '99999999' }).searchTimeoutMs, 4000);
  });

  it('niet te veel tekst naar het model, afgekapt na een zin', () => {
    const long = Array.from({ length: 80 }, (_, i) => `Dit is zin nummer ${i} met wat extra woorden erbij.`).join(' ');
    const text = passages(long)!;
    assert.ok(text.length <= MAX_SOURCE_TEXT);
    assert.match(text, /\.$/);
    assert.equal(passages('Te kort.'), null);
    assert.equal(passages(undefined), null);
  });
});

const source = (n: number, extra: Partial<BackgroundSource> = {}): BackgroundSource => ({
  url: `https://nos.nl/artikel/${n}-titel`,
  title: `Artikel ${n}`,
  published: '2022-02-24T05:00:00.000Z',
  updated: null,
  fetched: new Date(NOW).toISOString(),
  image: null,
  text: `Tekst van artikel ${n}.`,
  ...extra,
});

describe('bronnen in het gesprek', () => {
  it('ondertekend terug: geldig, aangepast of nep valt af', () => {
    const [signed] = signSources([source(1)], KEY);
    assert.deepEqual(verifySources([signed], KEY, NOW), [signed]);
    assert.deepEqual(verifySources([{ ...signed, text: 'Verzonnen tekst.' }], KEY, NOW), [], 'tekst aangepast');
    assert.deepEqual(verifySources([{ ...signed, title: 'Andere titel' }], KEY, NOW), []);
    assert.deepEqual(verifySources([signed], 'andere-sleutel', NOW), [], 'andere sleutel');
    assert.deepEqual(verifySources([signed], undefined, NOW), [], 'zoeken uit: geen bronnen');
    assert.deepEqual(verifySources([source(2)], KEY, NOW), [], 'zonder handtekening');
    assert.deepEqual(verifySources([signed], KEY, NOW + 13 * 3600_000), [], 'ouder dan een halve dag');
    const [elsewhere] = signSources([source(3, { url: 'https://voorbeeld.com/artikel/3' })], KEY);
    assert.deepEqual(verifySources([elsewhere], KEY, NOW), [], 'geen NOS-adres');
    assert.deepEqual(verifySources('kapot', KEY, NOW), []);
    const [photo] = signSources([source(4, { image: 'https://images.cdn.nos.nl/a.webp' })], KEY);
    assert.deepEqual(verifySources([photo], KEY, NOW), [photo]);
    assert.deepEqual(verifySources([{ ...photo, image: 'https://voorbeeld.com/a.webp' }], KEY, NOW), [], 'andere foto: weg');
  });

  it('nieuwe eerst, geen dubbele, hooguit vier', () => {
    const merged = mergeSources([source(5), source(1)], [source(1), source(2), source(3), source(4)]);
    assert.deepEqual(merged.map((s) => s.title), ['Artikel 5', 'Artikel 1', 'Artikel 2', 'Artikel 3']);
  });

  it('bronverwijzingen alleen naar echt opgehaalde artikelen', () => {
    const list = [source(1), source(2)];
    assert.deepEqual(citedSources([2, 1, 2], list).map((s) => s.title), ['Artikel 1', 'Artikel 2']);
    assert.deepEqual(citedSources([3, 0, '1', 'https://nep.nl', 1.5], list), [], 'geen eigen nummers of adressen');
    assert.deepEqual(citedSources(undefined, list), []);
  });
});
