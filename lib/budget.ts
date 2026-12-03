// Eén tijdsbudget voor de hele vraag: de beslissing, het zoeken bij de NOS, het ophalen en het
// antwoord delen dezelfde deadline, in plaats van elk een eigen volledig budget. Is de tijd op, dan
// begint Nova geen nieuwe aanroep meer en valt het antwoord terug op de regels (lib/fallback.ts).
//
// Apart van afbreken door de gebruiker: dat is een AbortSignal (er wacht niemand meer, dus ook geen
// terugval). Een overschreden deadline is een DeadlineError: er wacht wél iemand.

// Hele vraag, instelbaar met NOVA_QUESTION_DEADLINE_MS. Normaal duurt een vraag een paar seconden
// (beslissing en antwoord bij Groq elk ongeveer een seconde, zoeken en ophalen samen onder de twee).
// De lange uitschieters kwamen van aanbieders die blijven hangen: Groq mag per model 8 s, Gemini 20 s
// per model en 30 s samen. Met 25 s heeft één trage Gemini-poging nog ruimte als de stappen ervoor
// snel waren, maar wacht niemand meer een halve minuut of langer op een antwoord.
export const QUESTION_DEADLINE_MS = 25_000;
// Zoveel blijft er altijd over voor het antwoord: de beslissing en het zoeken mogen dit niet opmaken.
// Genoeg voor een antwoord van Groq (meestal 1 à 3 s) plus één volgend model na een snelle fout.
export const ANSWER_RESERVE_MS = 6_000;
// Met minder tijd dan dit begint Nova geen modelaanroep meer: die zou bijna zeker afgekapt worden,
// en de tokens tellen dan toch mee voor de minuutlimiet.
export const MIN_CALL_MS = 1_500;

export type Budget = {
  // Tijdstip (Date.now) waarop alles klaar moet zijn.
  deadline: number;
  // Modellen die in dit vraagpad al vastliepen (timeout of 5xx): niet nog eens proberen. Een 429
  // staat in lib/cooldown.ts, voor alle aanvragen.
  failed: Set<string>;
  // Opgeteld wachten in de wachtrij voor het taalmodel (lib/modelqueue.ts), voor de metingen.
  queueMs: number;
  // De deadline is ergens geraakt.
  hit: boolean;
};

export class DeadlineError extends Error {
  constructor(message = 'totale tijd op') {
    super(message);
    this.name = 'DeadlineError';
  }
}

export function questionDeadlineMs(env: Record<string, string | undefined> = process.env) {
  const value = Number(env.NOVA_QUESTION_DEADLINE_MS);
  return Number.isFinite(value) && value >= 2000 && value <= 120_000 ? value : QUESTION_DEADLINE_MS;
}

export function newBudget(ms = questionDeadlineMs(), now = Date.now()): Budget {
  return { deadline: now + ms, failed: new Set(), queueMs: 0, hit: false };
}

// De tijd voor één aanroep: de eigen grens van de stap, maar nooit voorbij de deadline (min
// `reserveMs`: de beslissing laat ANSWER_RESERVE_MS over voor het antwoord). Is er te weinig over,
// dan een DeadlineError in plaats van een aanroep.
export function callTimeout(own: number, budget: Budget | undefined, now = Date.now(), reserveMs = 0) {
  if (!budget) return own;
  const left = budget.deadline - reserveMs - now;
  if (left < MIN_CALL_MS) {
    budget.hit = true;
    throw new DeadlineError();
  }
  return Math.min(own, left);
}

// Hoeveel een stap vóór het antwoord (zoeken) mag gebruiken: wat er over is min de reserve.
export function beforeAnswer(own: number, budget: Budget, now = Date.now()) {
  return Math.max(0, Math.min(own, budget.deadline - now - ANSWER_RESERVE_MS));
}
