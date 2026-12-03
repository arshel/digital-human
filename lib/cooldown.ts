// Welke modellen tijdelijk niet beschikbaar zijn, per aanbieder en model ("groq/qwen/…"). Gedeeld
// door alle aanvragen van dit serverproces: de beslissing, het antwoord en de voorbereiding. Een
// model in de wacht proberen we niet: dat kost alleen een aanroep die meteen weer 429 geeft.
//
// Alleen in het geheugen van dit proces. Elke serverinstantie leert het zelf, met één 429 per model.

// Zonder bruikbare wachttijd van de aanbieder. De limieten van Groq en Gemini tellen per minuut:
// na een halve minuut is er meestal weer ruimte, en anders kost dat één aanroep van een tiende seconde.
export const DEFAULT_COOLDOWN_MS = 30_000;
// Begrensd: een daglimiet geeft een Retry-After van uren. Elke tien minuten één poging is goedkoop,
// en zo merken we het als het quotum eerder terug is (of als GROQ_MODELS is aangepast).
export const MAX_COOLDOWN_MS = 10 * 60_000;
const MIN_COOLDOWN_MS = 1_000;

const store = globalThis as typeof globalThis & { __novaCooldown?: Map<string, number> };
const until = (store.__novaCooldown ??= new Map());

export function readyIn(id: string, now = Date.now()) {
  const end = until.get(id);
  if (end === undefined) return 0;
  if (end > now) return end - now;
  until.delete(id);
  return 0;
}

export function coolDown(id: string, ms: number, now = Date.now()) {
  const end = now + Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, ms));
  if ((until.get(id) ?? 0) < end) until.set(id, end);
}

export function clearCooldowns() {
  until.clear();
}

// De wachttijd die de aanbieder noemt, in ms, of null. Eerst de Retry-After-header (seconden of een
// datum), dan wat Gemini en Groq in de foutmelding zetten ("retryDelay": "10s", "try again in
// 1m2.5s", "retry in 450ms"). Alleen het getal wordt gelezen: de melding zelf komt nergens in.
export function retryAfterMs(headers: Headers | null, body: string, now = Date.now()): number | null {
  const header = headers?.get('retry-after')?.trim();
  if (header) {
    if (/^\d+(\.\d+)?$/.test(header)) return Number(header) * 1000;
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  const delay = body.match(/"retryDelay"\s*:\s*"([\d.]+)s"/)?.[1];
  if (delay) return Number(delay) * 1000;
  const text = body.match(/(?:try again|retry) in (?:(\d+)m)?([\d.]+)(ms|s)\b/i);
  if (text) return (Number(text[1] ?? 0) * 60 + Number(text[2]) / (text[3] === 'ms' ? 1000 : 1)) * 1000;
  return null;
}

// Hoe lang een model in de wacht gaat na deze HTTP-status, of null (geen cooldown). 429: quotum op.
// 503: overbelast (stond al op een halve minuut in lib/gemini.ts).
export function cooldownFor(status: number, headers: Headers | null, body: string, now = Date.now()): number | null {
  if (status !== 429 && status !== 503) return null;
  return retryAfterMs(headers, body, now) ?? DEFAULT_COOLDOWN_MS;
}

// Een mislukte aanroep, met de cooldown die erbij hoort (0: geen).
export class ProviderError extends Error {
  cooldownMs: number;
  constructor(message: string, cooldownMs = 0) {
    super(message);
    this.cooldownMs = cooldownMs;
  }
}
