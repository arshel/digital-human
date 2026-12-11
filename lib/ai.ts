import type { NewsArticle } from './articles';
import { citedSources, type BackgroundSource } from './background.ts';
import { DeadlineError, MIN_CALL_MS, newBudget, type Budget } from './budget.ts';
import { readyIn } from './cooldown.ts';
import { fallbackExplanation } from './fallback.ts';
import * as gemini from './gemini.ts';
import * as groq from './groq.ts';
import * as mistral from './mistral.ts';
import { modelQueue, type Priority } from './modelqueue.ts';
import * as openai from './openai.ts';
import {
  buildClassifyPrompt,
  buildOverviewPrompt,
  buildPrompt,
  CLASSIFY_SYSTEM,
  OVERVIEW_SYSTEM,
  PROMPT_VERSION,
  SYSTEM,
  type Action,
  type Previous,
} from './prompt.ts';
import { clock, parseBeslissing, sentence, type Candidate, type Classification, type Period } from './questions.ts';
import { cleanSpoken } from './spoken.ts';
import { pickHardWords, type HardWord } from './words.ts';

// De AI-service. De rest van de app roept alleen generateExplanation() aan en weet niet welk
// model erachter zit. Het antwoord hoort altijd bij precies één bericht: dat kiest de server,
// niet het model. Zo kan een antwoord nooit bij een andere bron terechtkomen.

export type Explanation = {
  spoken: string;
  mode: 'ai' | 'fallback';
  model: string | null;
  promptVersion: string;
  // Elke modelpoging met duur en afloop, voor de metingen. Geen tekst.
  attempts: gemini.Attempt[];
  // Moeilijke woorden in `spoken`, met uitleg (zie lib/words.ts). Leeg bij de terugval.
  words: HardWord[];
  // De achtergrondbronnen die het antwoord gebruikte (lib/background.ts): alleen echt opgehaalde
  // artikelen, gekozen op het nummer dat het model noemt. Meestal leeg.
  sources: BackgroundSource[];
  // Ernstig nieuws: Nova kijkt dan bezorgd in plaats van neutraal (lib/direction.ts). Alleen als het
  // taalmodel dat zegt; de terugval en vaste antwoorden blijven neutraal.
  serious?: boolean;
};

// Op volgorde: OpenAI, Groq, Mistral, Gemini, maar alleen die met een sleutel in .env.local. Faalt de
// eerste (of is die te traag), dan de volgende. Andere volgorde: AI_PROVIDERS=mistral,gemini.
const PROVIDERS = { openai, groq, mistral, gemini };
const KEYS = { openai: 'OPENAI_API_KEY', groq: 'GROQ_API_KEY', mistral: 'MISTRAL_API_KEY', gemini: 'GEMINI_API_KEY' } as const;
type Provider = keyof typeof PROVIDERS;

// De naam van de aanbieder voor in de privacytekst op de pagina: altijd die van het eerste model
// dat echt wordt geprobeerd, zodat de tekst klopt met de instellingen.
const PROVIDER_NAMES: Record<Provider, string> = { openai: 'OpenAI', groq: 'Groq', mistral: 'Mistral', gemini: 'Google Gemini' };
export function aiProviderName(): string {
  return PROVIDER_NAMES[aiProviders()[0]];
}

export function aiProviders(): Provider[] {
  const order = (process.env.AI_PROVIDERS || 'openai,groq,mistral,gemini').split(',').map((p) => p.trim());
  const usable = order.filter((p): p is Provider => p in PROVIDERS && !!process.env[KEYS[p as Provider]]);
  // Geen enkele sleutel: Gemini, zodat de foutmelding zegt welke sleutel ontbreekt.
  return usable.length ? usable : ['gemini'];
}

// Het model dat de basisuitleg maakt: het eerste van de eerste aanbieder. De voorbereiding wacht tot
// dat model niet in de wacht staat (lib/modelqueue.ts): een basisuitleg van een reservemodel zou
// iedereen te horen krijgen.
function primaryModel() {
  const name = aiProviders()[0];
  return `${name}/${PROVIDERS[name].generateJson.models[0]}`;
}

// Eén stap met het taalmodel (beslissing, antwoord, overzicht): via de wachtrij, en binnen het
// tijdsbudget van de vraag. Zonder budget (de basisuitleg, die meerdere gebruikers kunnen delen)
// een eigen budget vanaf het moment dat de stap echt begint, niet vanaf het wachten in de rij.
// Ook gebruikt door lib/tiktok.ts (het script voor een TikTok-video).
export async function generateJson(system: string, messages: gemini.Message[], attempts: gemini.Attempt[], options: gemini.GenerateOptions = {}) {
  const { budget } = options;
  return modelQueue()
    .run(
      async () => {
        const step = { ...options, budget: budget ?? newBudget() };
        const errors: string[] = [];
        for (const name of aiProviders()) {
          gemini.stopIfAborted(options.signal);
          if (step.budget.deadline - (options.reserveMs ?? 0) - Date.now() < MIN_CALL_MS) throw new DeadlineError();
          try {
            return await PROVIDERS[name].generateJson(system, messages, attempts, step);
          } catch (err) {
            gemini.stopIfAborted(options.signal);
            if (err instanceof DeadlineError) throw err;
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
        throw new Error(errors.join('\n'));
      },
      {
        priority: options.priority,
        signal: options.signal,
        deadline: budget ? budget.deadline - (options.reserveMs ?? 0) : Infinity,
        ready: () => readyIn(primaryModel()),
        onWait: (ms) => {
          if (budget) budget.queueMs += ms;
        },
      },
    )
    .catch((err) => {
      if (err instanceof DeadlineError && budget) budget.hit = true;
      throw err;
    });
}

// Het JSON-antwoord van het model. Bij een fout nooit de tekst zelf in de melding: die kan de vraag
// of persoonlijke gegevens herhalen, en foutmeldingen komen in de serverlog.
function parseAnswer(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // hieronder
  }
  throw new Error(`geen geldig JSON-object (${text.length} tekens)`);
}

export async function generateExplanation({
  article,
  action,
  previous,
  question,
  sources = [],
  simulateFailure = false,
  signal,
  budget,
  priority,
}: {
  article: NewsArticle;
  action: Action;
  previous: Previous[];
  question?: string;
  // Achtergrond die in dit gesprek is opgezocht (lib/background.ts).
  sources?: BackgroundSource[];
  // De gebruiker koos intussen iets anders: stoppen, geen terugval.
  signal?: AbortSignal;
  // Het tijdsbudget van de hele vraag (lib/budget.ts). Is het op, dan de terugval.
  budget?: Budget;
  // Voorrang in de wachtrij: 'prep' voor het klaarzetten van een basisuitleg (lib/corecache.ts).
  priority?: Priority | (() => Priority);
  // Alleen in ontwikkelmodus: test de terugval zonder Gemini echt te laten falen.
  simulateFailure?: boolean;
}): Promise<Explanation> {
  const attempts: gemini.Attempt[] = [];
  try {
    if (simulateFailure) throw new Error('gesimuleerde Gemini-fout (ontwikkelmodus)');
    const { text, model } = await generateJson(
      SYSTEM,
      [{ role: 'user', content: buildPrompt(article, action, previous, question, sources) }],
      attempts,
      { signal, budget, priority },
    );
    const parsed = parseAnswer(text);
    const spoken = typeof parsed.spoken === 'string' ? cleanSpoken(parsed.spoken) : '';
    if (!spoken) throw new Error('onbruikbaar antwoord: geen "spoken"');
    const words = pickHardWords(parsed.woorden, spoken, cleanSpoken);
    return {
      spoken,
      mode: 'ai',
      model,
      promptVersion: PROMPT_VERSION,
      attempts,
      words,
      sources: citedSources(parsed.bronnen, sources),
      serious: parsed.toon === 'ernstig',
    };
  } catch (err) {
    gemini.stopIfAborted(signal);
    console.error('[ai] taalmodel niet gebruikt, terugval op regels:', err instanceof Error ? err.message : err);
    return {
      spoken: cleanSpoken(fallbackExplanation(article, action, question)),
      mode: 'fallback',
      model: null,
      promptVersion: PROMPT_VERSION,
      attempts,
      words: [],
      sources: [],
    };
  }
}

// De beslissing bij een vraag (lib/questions.ts). Een ander model dan voor het antwoord: Groq telt
// de minuutlimiet per model, dus zo delen beslissing en antwoord die niet. gpt-oss-120b koos in
// een test van 3 november 2026 vaker het juiste bericht dan qwen. Temperatuur 0: dezelfde vraag,
// dezelfde beslissing. Gooit niet: een fout komt terug als { fout }, met de pogingen.
const CLASSIFY_MODELS = (process.env.CLASSIFY_MODELS || 'openai/gpt-oss-120b,openai/gpt-oss-20b').split(',').map((m) => m.trim());

export async function classifyQuestion(
  current: NewsArticle,
  previous: Previous[],
  list: Candidate[],
  question: string,
  sources: BackgroundSource[] = [],
  now = Date.now(),
  { signal, budget, reserveMs }: Pick<gemini.GenerateOptions, 'signal' | 'budget' | 'reserveMs'> = {},
): Promise<{ result: Classification; attempts: gemini.Attempt[] }> {
  const attempts: gemini.Attempt[] = [];
  const nowLabel = new Date(now).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', dateStyle: 'full', timeStyle: 'short' });
  try {
    const { text } = await generateJson(
      CLASSIFY_SYSTEM,
      [{ role: 'user', content: buildClassifyPrompt(current, previous, list, question, nowLabel, sources) }],
      attempts,
      { prefer: CLASSIFY_MODELS, temperature: 0, signal, budget, reserveMs },
    );
    return { result: parseBeslissing(text, new Set(list.map((c) => c.id)), sources.length), attempts };
  } catch (err) {
    gemini.stopIfAborted(signal);
    return { result: { fout: err instanceof Error ? err.message : String(err) }, attempts };
  }
}

// Een vaste zin zonder taalmodel ("Ik heb vandaag geen nieuws over Gaza."). mode 'ai': dit is een
// volledig antwoord, dus geen terugvalmelding in beeld. model null laat in het testlog zien dat er
// geen taalmodel aan te pas kwam.
export function fixedAnswer(spoken: string): Explanation {
  return { spoken: cleanSpoken(spoken), mode: 'ai', model: null, promptVersion: PROMPT_VERSION, attempts: [], words: [], sources: [] };
}

// Een kort overzicht van berichten, voor een algemene vraag als "Wat gebeurde er vandaag?"
// (lib/questions.ts kiest de berichten). Alleen uit titels en het begin van de tekst. Lukt het
// taalmodel niet, dan de titels zelf: die komen letterlijk uit de bron.
export async function generateOverview(
  stories: NewsArticle[],
  question: string,
  period?: Period,
  { signal, budget }: Pick<gemini.GenerateOptions, 'signal' | 'budget'> = {},
): Promise<Explanation> {
  const foreign = stories.length > 0 && stories.every((a) => a.region === 'buitenland');
  const attempts: gemini.Attempt[] = [];
  const list = stories.map((a) => ({
    title: a.title,
    publisher: a.publisher,
    opening: a.body.replace(/\s+/g, ' ').slice(0, 200),
    time: period ? clock(a.published) : undefined,
  }));
  try {
    const { text, model } = await generateJson(OVERVIEW_SYSTEM, [{ role: 'user', content: buildOverviewPrompt(list, question, period, foreign) }], attempts, {
      signal,
      budget,
    });
    const parsed = parseAnswer(text);
    const spoken = typeof parsed.spoken === 'string' ? cleanSpoken(parsed.spoken) : '';
    if (!spoken) throw new Error('onbruikbaar overzicht: geen "spoken"');
    return { spoken, mode: 'ai', model, promptVersion: PROMPT_VERSION, attempts, words: pickHardWords(parsed.woorden, spoken, cleanSpoken), sources: [] };
  } catch (err) {
    gemini.stopIfAborted(signal);
    console.error('[ai] overzicht zonder taalmodel:', err instanceof Error ? err.message : err);
    return {
      spoken: cleanSpoken(fallbackOverview(stories, period, foreign)),
      mode: 'fallback',
      model: null,
      promptVersion: PROMPT_VERSION,
      attempts,
      words: [],
      sources: [],
    };
  }
}

export function fallbackOverview(stories: NewsArticle[], period?: Period, foreign = false) {
  if (!stories.length) return 'Er is nu geen ander nieuws.';
  const publisher = stories[0].publisher;
  const titles = stories.map((a) => (period ? `Om ${clock(a.published)} uur: ${sentence(a.title)}` : sentence(a.title)));
  const kind = foreign ? 'buitenlandse nieuws' : 'nieuws';
  const intro = period
    ? `Dit is het ${kind} van de ${publisher} ${period.of}.`
    : `Dit zijn de nieuwste ${foreign ? 'buitenlandse ' : ''}berichten van de ${publisher}.`;
  return `${intro} ${titles.join(' ')} Vraag gerust meer over een van deze berichten.`;
}
