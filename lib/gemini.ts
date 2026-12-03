import { callTimeout, MIN_CALL_MS, type Budget } from './budget.ts';
import { cooldownFor, coolDown, ProviderError, readyIn } from './cooldown.ts';
import type { Priority } from './modelqueue.ts';

// Het enige bestand dat Gemini kent. Alleen server-side importeren: leest de key uit
// process.env. Een andere provider (OpenAI, Claude) = een bestand met dezelfde
// functie-vorm, en de import in lib/ai.ts omzetten.

export type Message = { role: 'user' | 'assistant'; content: string };

// Eén poging bij één model, voor de metingen: hoe lang, en hoe het afliep ('ok', 'timeout', of de
// HTTP-status). Geen tekst.
export type Attempt = { provider: string; model: string; ms: number; result: string };

// Voor foutmeldingen: alleen een korte technische code uit het foutbericht van de aanbieder
// ("RESOURCE_EXHAUSTED", "invalid_request_error"), nooit de tekst zelf. Die kan de vraag of
// modeluitvoer herhalen, en foutmeldingen komen in de serverlog.
export function errorCode(body: string) {
  try {
    const error = (JSON.parse(body) as { error?: Record<string, unknown> }).error ?? {};
    const code = [error.status, error.code, error.type].find((v) => typeof v === 'string' || typeof v === 'number');
    return code === undefined ? '' : ` ${String(code).replace(/[^\w.-]/g, '').slice(0, 40)}`;
  } catch {
    return '';
  }
}

// Afgebroken door de gebruiker (ander bericht gekozen): meteen stoppen, geen volgend model.
export function stopIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('afgebroken', 'AbortError');
}

// 'ok', 'timeout', de HTTP-status of 'error'. Daarnaast zonder aanroep: 'cooldown' (het model staat in
// de wacht na een 429 of 503, lib/cooldown.ts) en 'overgeslagen' (liep in dit vraagpad al vast).
export function attemptResult(err: unknown) {
  if (err instanceof Error && (err.name === 'TimeoutError' || /timeout|timed out/i.test(err.message))) return 'timeout';
  const status = err instanceof Error ? err.message.match(/^(\d{3})\b/) : null;
  return status ? status[1] : 'error';
}

// Nova draait op Gemini 3.1 Flash Lite. Dat model staat vooraan en doet het werk, zodat
// het taalniveau en de toon in een gebruikerstest niet per antwoord verschillen.
// De rest staat erachter voor als het eerste op is (429) of overbelast (503): elk model
// heeft een eigen quotum. Een antwoord van een ander Gemini-model is nog altijd beter dan
// de regelgebaseerde terugval, maar het is niet de Nova waarop je test.
export const models = (process.env.GEMINI_MODELS || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite,gemini-3.6-flash,gemini-3.8-flash,gemini-3.5-flash')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

// Alles samen mag niet langer duren dan dit; daarna valt lib/ai.ts terug op de regels. Binnen een
// vraag geldt bovendien de deadline van de hele vraag (lib/budget.ts), als die eerder valt.
const TOTAL_BUDGET_MS = 30000;

// Per model. Stond op 10 seconden, maar dan kapten we een traag antwoord van Google er zelf
// uit en telde dat als mislukt, terwijl het model gewoon aan het werk was. Liever één keer
// langer wachten dan de regelgebaseerde terugval, want die schrijft hoorbaar slechter.
// Gevolg: bij een trage eerste poging blijft er tijd over voor één ander model, niet meer.
const MODEL_BUDGET_MS = 20000;

// Geeft ook terug welk model antwoordde, zodat het testlog laat zien of er is teruggevallen.
// Voorkeur voor een aanroep: eerst deze modellen (als de aanbieder ze heeft), en een andere
// temperatuur. De beslissing bij een vraag gebruikt dit (lib/ai.ts).
export type GenerateOptions = {
  prefer?: string[];
  temperature?: number;
  // De gebruiker brak af: meteen stoppen, geen volgend model en geen terugval.
  signal?: AbortSignal;
  // Het tijdsbudget van de hele vraag (lib/budget.ts), en hoeveel daarvan over moet blijven voor
  // een volgende stap (de beslissing laat ruimte voor het antwoord).
  budget?: Budget;
  reserveMs?: number;
  // Voorrang in de wachtrij voor het taalmodel (lib/modelqueue.ts). Een functie: de voorbereiding
  // van een basisuitleg krijgt voorrang zodra een gebruiker erop wacht (lib/corecache.ts).
  priority?: Priority | (() => Priority);
};

// Voor de tests: een nep-fetch en een nepklok.
export type ProviderDeps = { fetch?: typeof fetch; now?: () => number };

export function preferred(models: string[], prefer: string[] = []) {
  return [...prefer.filter((m) => models.includes(m)), ...models.filter((m) => !prefer.includes(m))];
}

// De modellen van één aanbieder op volgorde, tot er één antwoordt. Slaat over wat in de wacht staat
// (lib/cooldown.ts, voor alle aanvragen) of in dit vraagpad al vastliep (budget.failed), en begint
// niets meer als de gebruiker afbrak of de tijd op is. Een 429 of 503 zet het model in de wacht; een
// timeout of andere 5xx alleen voor de rest van dit vraagpad (dat kan een toevallig trage aanroep zijn).
export async function firstAnswer(
  name: string,
  modelList: string[],
  attempts: Attempt[],
  options: GenerateOptions,
  now: () => number,
  timeoutMs: number,
  call: (model: string, timeoutMs: number) => Promise<string>,
  totalMs = Infinity,
): Promise<{ text: string; model: string }> {
  const provider = name.toLowerCase();
  const end = now() + totalMs;
  const errors: string[] = [];
  for (const model of preferred(modelList, options.prefer)) {
    stopIfAborted(options.signal);
    const id = `${provider}/${model}`;
    const cooling = readyIn(id, now()) > 0;
    if (cooling || options.budget?.failed.has(id)) {
      attempts.push({ provider, model, ms: 0, result: cooling ? 'cooldown' : 'overgeslagen' });
      continue;
    }
    if (end - now() < MIN_CALL_MS) break;
    const timeout = callTimeout(Math.min(timeoutMs, end - now()), options.budget, now(), options.reserveMs);
    const started = now();
    try {
      const text = await call(model, timeout);
      attempts.push({ provider, model, ms: now() - started, result: 'ok' });
      return { text, model };
    } catch (err) {
      const result = attemptResult(err);
      attempts.push({ provider, model, ms: now() - started, result });
      stopIfAborted(options.signal);
      if (err instanceof ProviderError && err.cooldownMs > 0) coolDown(id, err.cooldownMs, now());
      else if (result === 'timeout' || result.startsWith('5')) options.budget?.failed.add(id);
      errors.push(`${model}: ${err instanceof Error ? err.message : err}`);
    }
  }
  throw new Error(`${name} gaf geen antwoord\n${errors.join('\n')}`);
}

// De gebruiker en de timeout samen: wat het eerst komt.
export function callSignal(abort: AbortSignal | undefined, timeoutMs: number) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return abort ? AbortSignal.any([abort, timeout]) : timeout;
}

export function geminiProvider({ models: modelList, fetch: fetchFn, now = () => Date.now() }: { models: string[] } & ProviderDeps) {
  const generateJson = (
    system: string,
    messages: Message[],
    attempts: Attempt[] = [],
    options: GenerateOptions = {},
  ): Promise<{ text: string; model: string }> => {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('GEMINI_API_KEY ontbreekt in .env.local');
    return firstAnswer('Gemini', modelList, attempts, options, now, MODEL_BUDGET_MS, (model, timeoutMs) => call(model, timeoutMs), TOTAL_BUDGET_MS);

    async function call(model: string, timeoutMs: number) {
      const res = await (fetchFn ?? fetch)(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key! },
        // Begrensd per model, zodat er binnen het totaalbudget tijd overblijft voor het volgende.
        signal: callSignal(options.signal, timeoutMs),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: {
            temperature: options.temperature ?? 0.4,
            maxOutputTokens: 2048,
            responseMimeType: 'application/json',
          },
        }),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        // Google zegt hoe lang we moeten wachten ("retryDelay": "10s"); zonder dat een halve minuut.
        // Stond op minstens een minuut, ook als Google 10 s noemde.
        throw new ProviderError(`${res.status}${errorCode(body)}`, cooldownFor(res.status, res.headers, body, now()) ?? 0);
      }

      // Een parsefout zou een stuk van de tekst in de foutmelding zetten: dan alleen dit.
      const data = await res.json().catch(() => {
        throw new ProviderError('geen geldige JSON van Gemini');
      });
      const text = data.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? '').join('');
      if (!text) throw new ProviderError(`geen tekst (finishReason: ${data.candidates?.[0]?.finishReason ?? 'onbekend'})`);
      return text;
    }
  };
  return Object.assign(generateJson, { models: modelList });
}

export const generateJson = geminiProvider({ models });
