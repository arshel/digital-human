import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { aiProviders, classifyQuestion, fixedAnswer, generateExplanation, generateOverview, type Explanation } from '@/lib/ai';
import { getArticles, pickArticle } from '@/lib/articles';
import { findBackground, signSources, sourceMeta, timeouts, verifySources, type BackgroundResult, type BackgroundSource } from '@/lib/background';
import { ANSWER_RESERVE_MS, beforeAnswer, newBudget, questionDeadlineMs } from '@/lib/budget';
import { coreExplanation, warmCores, type CacheState } from '@/lib/corecache';
import { DEV_TOOLS } from '@/lib/config';
import { fallbackExplanation } from '@/lib/fallback';
import { modelQueue, type Priority } from '@/lib/modelqueue';
import { PROMPT_VERSION } from '@/lib/prompt';
import { answerQuestion, inRegion, type QuestionResult } from '@/lib/questions';
import { limitedTotal, rateLimited, tooMany } from '@/lib/ratelimit';
import { cleanSpoken, splitSentences } from '@/lib/spoken';
import { logLine } from '@/lib/testlog';
import { validateExplain } from '@/lib/validate';

// De enige route naar het taalmodel. Het antwoord hoort altijd bij het bericht dat de client noemt, en
// bron, datum en versie komen uit de gevalideerde artikelgegevens op de server, nooit uit het model.
//
// Een vraag kan achtergrond bij de NOS opzoeken (lib/background.ts). Daarom komt het antwoord op
// een vraag als NDJSON: eerst eventueel {"status":"zoeken"} zodra het zoeken begint, dan het
// antwoord zelf. Alle andere knoppen: gewone JSON, zoals altijd.

// Zoeken kost tegoed bij Tavily. Per bezoeker hooguit zoveel achtergrondvragen per minuut, en
// apart de echte aanroepen naar Tavily (één vraag kan herformuleren en herkansen): per bezoeker en
// voor alle bezoekers samen (per serverinstantie).
const SEARCHES_PER_MINUTE = 6;
const TAVILY_CALLS_PER_MINUTE = 12;
const TAVILY_CALLS_TOTAL_PER_MINUTE = 120;

// Versie van de meetvelden in het testlog en in `timing`. 2 (24 november 2026): `answerMs` heet nu
// `answerFullMs` (het was altijd de volledige generatie, niet het eerste token), en nieuw zijn
// `queueMs`, `classifyMs`, `deadlineMs`, `deadlineHit` en `newsCache`. Regels zonder timingVersion
// zijn versie 1.
const TIMING_VERSION = 2;

// Houdt werk na het antwoord vast tot het klaar is (verversen van de NOS-feeds, lib/news.ts).
const keepAlive = (task: Promise<unknown>) => after(task);

export async function POST(req: Request) {
  if (rateLimited(req, 'explain', 20)) return tooMany();

  const body: unknown = await req.json().catch(() => null);
  const valid = validateExplain(body);
  if (typeof valid === 'string') return Response.json({ error: `Ongeldige aanvraag: ${valid}` }, { status: 400 });

  // Foutsimulatie voor ontwikkelaars (knoppen in het ontwikkelpaneel). Nooit in een echte test.
  const simulate = DEV_TOOLS ? req.headers.get('x-nova-simulate') : null;
  if (simulate === 'server-error') return Response.json({ error: 'Gesimuleerde serverfout.' }, { status: 503 });

  // Eén deadline voor de hele vraag (lib/budget.ts): beslissing, zoeken en antwoord delen die.
  const requestStart = Date.now();
  const budget = newBudget(questionDeadlineMs(), requestStart);
  const news = await getArticles(keepAlive);
  const article = pickArticle(valid.articleId, news);
  const articleMs = Date.now() - requestStart;
  // Hoe de nieuwslijst er kwam (lib/newscache.ts): vers, oud met verversing op de achtergrond, of
  // gewacht op de NOS. 'vast' in de test- en evaluatiemodus.
  const newsCache = news.served ?? 'vast';
  if (!article) return Response.json({ error: 'Dit bericht is niet (meer) beschikbaar.' }, { status: 404 });

  if (valid.action !== 'question') {
    try {
      return Response.json(await respond());
    } catch (err) {
      // De pagina koos intussen iets anders: niemand wacht meer op dit antwoord.
      if (req.signal.aborted) return new Response(null, { status: 499 });
      throw err;
    }
  }
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const encoder = new TextEncoder();
  // De pagina kan intussen weg zijn (ander bericht gekozen): dan gaat schrijven mis, en dat is goed.
  const send = (value: unknown) => writer.write(encoder.encode(`${JSON.stringify(value)}\n`)).catch(() => {});
  (async () => {
    try {
      await send(await respond(() => send({ status: 'zoeken' })));
    } catch (err) {
      if (!req.signal.aborted) console.error('[explain] vraag mislukt:', err instanceof Error ? err.message : err);
      await send({ error: 'Nova kan nu geen antwoord geven. Probeer opnieuw.' });
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  return new Response(stream.readable, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } });

  async function respond(onSearch?: () => void) {
    if (!article || typeof valid === 'string') throw new Error('onbereikbaar');
    // Opgezochte achtergrond uit dit gesprek: alleen ondertekend door deze server. Niet bij de kern
    // van een bericht: dat is het begin van een nieuw gesprek.
    const key = process.env.TAVILY_API_KEY;
    const known = valid.action === 'core' ? [] : verifySources(valid.sources, key);
    let sources: BackgroundSource[] = known;
    let search: BackgroundResult['timing'] | null = null;
    // De volledige generatie van het antwoord (de laatste antwoordstap), zonder wachten in de rij.
    // Het antwoord komt in één keer: er is geen apart eerste token. Heette tot timingVersion 2 answerMs.
    let answerFullMs: number | null = null;
    // De beslissing bij een vraag, zonder wachten in de rij.
    let classifyMs: number | null = null;
    // Hoe lang een stap duurde, min het wachten in de rij (dat staat apart in budget.queueMs).
    const timed = async <T,>(work: () => Promise<T>, done: (ms: number) => void) => {
      const started = Date.now();
      const queued = budget.queueMs;
      try {
        return await work();
      } finally {
        done(Date.now() - started - (budget.queueMs - queued));
      }
    };

    // De basisuitleg staat meestal al klaar (zie lib/corecache.ts). Al het andere: nu vragen. Die is
    // gedeeld (meerdere gebruikers, of de voorbereiding): daarom zonder signal en budget van deze
    // aanvraag; ai.ts geeft hem een eigen budget vanaf het moment dat hij echt begint.
    const cacheKey = `${PROMPT_VERSION}/${aiProviders()[0]}`;
    const makeCore = (a: typeof article, priority: () => Priority) => generateExplanation({ article: a, action: 'core', previous: [], priority });
    const isCore = valid.action === 'core' && valid.previous.length === 0 && !simulate;
    const generateStart = Date.now();
    // Een vraag over ander nieuws van vandaag wordt beantwoord uit dát bericht (lib/questions.ts);
    // `answered` is dan dat bericht, en daar horen bron, datum en versie van het antwoord bij.
    let answered = article;
    let switchedFrom: string | null = null;
    // Een algemene vraag ("Wat gebeurde er vandaag?"): een overzicht. En wat er besloten is (lib/questions.ts).
    let overview = false;
    let decision: QuestionResult<Explanation>['decision'] | null = null;
    const answer = await modelQueue().foreground<Explanation & { cache: CacheState | 'none' }>(async () => {
      // Wacht deze gebruiker langer dan zijn deadline op de gedeelde uitleg (rij vol, of de
      // voorbereiding staat nog te wachten), dan de terugval. De generatie loopt door voor anderen.
      if (isCore) {
        return coreExplanation(article, cacheKey, makeCore, {
          signal: req.signal,
          deadline: budget.deadline,
          onDeadline: () => {
            budget.hit = true;
            return {
              spoken: cleanSpoken(fallbackExplanation(article, 'core')),
              mode: 'fallback',
              model: null,
              promptVersion: PROMPT_VERSION,
              attempts: [],
              words: [],
              sources: [],
            };
          },
        });
      }
      const ask = (target: typeof article, previous: typeof valid.previous, withSources: BackgroundSource[]) =>
        timed(
          () =>
            generateExplanation({
              article: target,
              action: valid.action,
              previous,
              question: valid.question,
              sources: withSources,
              simulateFailure: simulate === 'gemini-error',
              // Kiest de gebruiker intussen iets anders, dan stopt ook het taalmodel.
              signal: req.signal,
              budget,
            }),
          (ms) => (answerFullMs = ms),
        );
      if (valid.action !== 'question' || !valid.question) {
        return { ...(await ask(article, valid.previous, known)), cache: 'none' as const };
      }
      const result = await answerQuestion(article, valid.previous, news.articles, {
        // De beslissing laat ANSWER_RESERVE_MS over voor het antwoord.
        classify: (list) =>
          timed(
            () => classifyQuestion(article, valid.previous, list, valid.question!, known, Date.now(), { signal: req.signal, budget, reserveMs: ANSWER_RESERVE_MS }),
            (ms) => (classifyMs = ms),
          ),
        answer: ask,
        overview: (stories, period) => timed(() => generateOverview(stories, valid.question!, period, { signal: req.signal, budget }), (ms) => (answerFullMs = ms)),
        fixed: fixedAnswer,
        sources: known,
        question: valid.question,
        background: key
          ? async (request) => {
              if (rateLimited(req, 'nos-search', SEARCHES_PER_MINUTE)) {
                const timing = { searchMs: 0, extractMs: 0, searches: 0, candidates: 0, extracted: 0, failed: 0, outcome: 'limiet' as const };
                return { ok: false, reason: 'limiet', timing };
              }
              // req.signal: kiest de gebruiker intussen iets anders, dan stopt het zoeken. Zoeken en
              // ophalen samen hooguit hun eigen deadline, en nooit de reserve voor het antwoord.
              return findBackground(request, {
                key,
                signal: req.signal,
                deadlineMs: beforeAnswer(timeouts().deadlineMs, budget),
                allow: () =>
                  !rateLimited(req, 'tavily-calls', TAVILY_CALLS_PER_MINUTE) && !limitedTotal('tavily-calls-totaal', TAVILY_CALLS_TOTAL_PER_MINUTE),
              });
            }
          : undefined,
        onSearch,
        signal: req.signal,
      });
      answered = result.article;
      switchedFrom = result.switchedFrom;
      overview = result.overview;
      decision = result.decision;
      sources = result.sources;
      search = result.search;
      return { ...result.answer, cache: 'none' as const };
    });
    const generateMs = Date.now() - generateStart;
    // Modelpogingen alleen als ze bij deze aanvraag hoorden (niet bij een eerdere voorbereiding).
    const attempts = answer.cache === 'ready' || answer.cache === 'pending' ? [] : answer.attempts;
    const requestId = randomUUID();

    // Terwijl de gebruiker luistert: de basisuitleg van het volgende bericht klaarzetten (de knop
    // "Volgend bericht"; het enige dat waarschijnlijk nodig is). Niet in het antwoordpad: after()
    // draait na het versturen van dit antwoord, en de server houdt het werk vast tot het klaar is.
    // Met lage voorrang (lib/modelqueue.ts): pas als er even geen gebruikersaanvraag loopt en het
    // model niet in de wacht staat, zodat het de minuutlimiet niet opmaakt vlak voor een echte vraag.
    if (isCore) {
      after(async () => {
        const { articles, live } = await getArticles(keepAlive);
        // Het volgende Nederlandse bericht: buitenlands nieuws staat niet in de rij (lib/news.ts).
        const home = inRegion(articles, 'nl');
        const i = home.findIndex((a) => a.id === article.id);
        if (live && home.length > 1) await warmCores([home[(i + 1) % home.length]], cacheKey, makeCore);
      });
    }
    const timing = {
      timingVersion: TIMING_VERSION,
      cache: answer.cache,
      newsCache,
      articleMs,
      generateMs,
      queueMs: budget.queueMs,
      classifyMs,
      answerFullMs,
      deadlineMs: budget.deadline - requestStart,
      deadlineHit: budget.hit,
      attempts,
      search,
    };

    await logLine('answers', {
      requestId,
      articleId: answered.id,
      articleVersion: answered.version,
      switchedFrom,
      overview,
      decision,
      promptVersion: answer.promptVersion,
      action: valid.action,
      mode: answer.mode,
      model: answer.model,
      // Alleen getallen en codes: zie `timing` hieronder. De zoekvraag nooit (die komt uit de vraag).
      ...timing,
      sources: sources.length,
      cited: answer.sources.length,
      hardWords: answer.words.length,
      words: answer.spoken.split(/\s+/).length,
      // Taalniveau volgen zonder de tekst zelf te bewaren: richtlijn is ongeveer 10 woorden per zin.
      wordsPerSentence: Math.round((answer.spoken.split(/\s+/).length / splitSentences(answer.spoken).length) * 10) / 10,
    });

    return {
      requestId,
      articleId: answered.id,
      articleVersion: answered.version,
      // Ging de vraag over een ander bericht van vandaag, dan staat hier het bericht in beeld.
      switchedFrom,
      // Een overzicht van het nieuws in plaats van een antwoord uit dit bericht.
      overview,
      promptVersion: answer.promptVersion,
      mode: answer.mode,
      spoken: answer.spoken,
      words: answer.words,
      // Ernstig nieuws: Nova kijkt bezorgd (lib/direction.ts).
      serious: answer.serious === true,
      // De achtergrond die het antwoord gebruikte, om te tonen (titel, adres, datums).
      cited: answer.sources.map(sourceMeta),
      // Alle achtergrond in dit gesprek, ondertekend: de pagina stuurt die bij de volgende vraag mee.
      sources: key ? signSources(sources, key) : [],
      // Voor de metingen (app/api/timing): geen tekst.
      timing,
    };
  }
}
