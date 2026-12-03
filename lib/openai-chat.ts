// Aanbieders met de chat-API in OpenAI-vorm (Groq, Mistral), met dezelfde functie-vorm als
// lib/gemini.ts. Alleen server-side importeren: leest de sleutel uit process.env.

import { cooldownFor, ProviderError } from './cooldown.ts';
import { callSignal, errorCode, firstAnswer, type Attempt, type GenerateOptions, type Message, type ProviderDeps } from './gemini.ts';

type Options = {
  name: string;
  url: string;
  keyEnv: string;
  models: string[];
  // Per model. Deze aanbieders antwoorden normaal binnen een paar seconden; duurt het langer,
  // dan liever door naar de volgende aanbieder dan blijven wachten.
  timeoutMs: number;
  extra?: (model: string) => Record<string, unknown>;
} & ProviderDeps;

export function chatProvider({ name, url, keyEnv, models, timeoutMs, extra, fetch: fetchFn, now = () => Date.now() }: Options) {
  const generateJson = async (
    system: string,
    messages: Message[],
    attempts: Attempt[] = [],
    options: GenerateOptions = {},
  ): Promise<{ text: string; model: string }> => {
    const key = process.env[keyEnv];
    if (!key) throw new Error(`${keyEnv} ontbreekt in .env.local`);
    return firstAnswer(name, models, attempts, options, now, timeoutMs, call);

    async function call(model: string, timeout: number) {
      const res = await (fetchFn ?? fetch)(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        signal: callSignal(options.signal, timeout),
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: system }, ...messages],
          temperature: options.temperature ?? 0.4,
          max_tokens: 2048,
          response_format: { type: 'json_object' },
          ...extra?.(model),
        }),
      });
      // Alleen status en foutcode: de tekst van de aanbieder kan de vraag herhalen (serverlog). Bij
      // een 429 of 503 gaat het model in de wacht, zo lang als de aanbieder zegt (Retry-After).
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new ProviderError(`${res.status}${errorCode(body)}`, cooldownFor(res.status, res.headers, body, now()) ?? 0);
      }
      const data = await res.json().catch(() => {
        throw new ProviderError(`geen geldige JSON van ${name}`);
      });
      const text = data.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text) throw new ProviderError(`geen tekst (finish_reason: ${data.choices?.[0]?.finish_reason ?? 'onbekend'})`);
      return text;
    }
  };
  // De modellen op volgorde, voor de wachtrij (lib/modelqueue.ts: wacht de voorbereiding op het eerste?).
  return Object.assign(generateJson, { models });
}

export function modelList(env: string | undefined, fallback: string) {
  return (env || fallback)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
}
