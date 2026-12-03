// Lokale vergelijking van de planning met nepvertragingen. Geen echte aanroepen: fetch is vervangen
// door een nep die na een vaste (kleine) tijd antwoordt. Dit meet dus hoe Nova wacht en hoeveel
// aanroepen ze doet, niet hoe snel Groq, Gemini, Tavily of Anam echt zijn.
//
//   node scripts/latency-sim.ts            de huidige code (lib/)
//   node scripts/latency-sim.ts <map>      een andere versie van lib/, bijvoorbeeld een kopie van vóór
//                                          een wijziging (imports met .ts, zie tests/)
//
// Scenario's:
//   A  Groq-quotum op: elke Groq-aanroep geeft na 80 ms een 429 (Retry-After 20 s), Gemini
//      antwoordt na 600 ms. Twee vragen na elkaar (beslissing + antwoord).
//   B  Groq hangt, Gemini traag: Groq antwoordt nooit (alleen de eigen timeout stopt het), Gemini
//      antwoordt na 5 s. Eén vraag. Duurt in de oude versie ongeveer een minuut.
//   C  Nieuwslijst van 61 s oud, de NOS antwoordt na 700 ms (alleen nieuwe code; de oude planning
//      is nagebootst met dezelfde functie zonder bruikbare oude lijst).
//   D  Wachtrij: 5 gebruikers tegelijk en daarna 1 voorbereiding, elke aanroep 300 ms, 200 ms rust
//      voor voorbereiding (alleen nieuwe code).

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = path.resolve(process.argv[2] ?? 'lib');
const isNew = !process.argv[2];
const only = process.env.SCENARIOS ?? 'ABCD';

process.env.AI_PROVIDERS = 'groq,gemini';
process.env.GROQ_API_KEY = 'sim';
process.env.GEMINI_API_KEY = 'sim';
process.env.NOVA_TEST_LOG = '0';
for (const key of ['GROQ_MODELS', 'GEMINI_MODELS', 'GEMINI_MODEL', 'CLASSIFY_MODELS', 'OPENAI_API_KEY', 'MISTRAL_API_KEY']) delete process.env[key];

const load = (file: string) => import(pathToFileURL(path.join(dir, file)).href);
const ai = await load('ai.ts');

const article = {
  id: 'a1', shortTitle: 'Test', title: 'Testbericht', publisher: 'NOS', url: 'https://nos.nl/artikel/1',
  published: '2026-11-24T08:00:00.000Z', updated: null, retrieved: null,
  body: 'De gemeente bouwt een nieuwe brug. De brug is volgend jaar klaar. Dat kost tien miljoen euro.',
  image: null, region: 'nl', keyFacts: [], conditions: [], uncertainties: [], version: 'v1',
};

type Rule = { groq: 'quota' | 'hang' | number; gemini: number };
let calls = { groq: 0, gemini: 0 };
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });
function useFetch(rule: Rule) {
  calls = { groq: 0, gemini: 0 };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const signal = init.signal ?? undefined;
    const classify = String(init.body).includes('soort');
    const content = classify ? '{"soort":"dit_bericht"}' : '{"spoken":"De brug is volgend jaar klaar.","woorden":[]}';
    if (String(url).includes('api.groq.com')) {
      calls.groq++;
      if (rule.groq === 'quota') {
        await sleep(80, signal);
        return new Response('{}', { status: 429, headers: { 'retry-after': '20' } });
      }
      if (rule.groq === 'hang') await sleep(10 * 60_000, signal);
      else await sleep(rule.groq, signal);
      return Response.json({ choices: [{ message: { content } }] });
    }
    if (String(url).includes('generativelanguage')) {
      calls.gemini++;
      await sleep(rule.gemini, signal);
      return Response.json({ candidates: [{ content: { parts: [{ text: content }] } }] });
    }
    throw new Error(`geen nep voor ${url}`);
  }) as typeof fetch;
}

async function question() {
  const started = Date.now();
  const budget = isNew ? (await load('budget.ts')).newBudget() : undefined;
  const reserveMs = isNew ? (await load('budget.ts')).ANSWER_RESERVE_MS : undefined;
  const options = isNew ? { budget, reserveMs } : undefined;
  await ai.classifyQuestion(article, [], [], 'Wanneer is de brug klaar?', [], Date.now(), options);
  const answer = await ai.generateExplanation({ article, action: 'question', previous: [], question: 'Wanneer is de brug klaar?', budget });
  return { ms: Date.now() - started, mode: answer.mode as string, groq: calls.groq, gemini: calls.gemini };
}

const label = isNew ? 'nieuw' : 'oud';
const rows: string[] = [];
const row = (scenario: string, what: string, value: string) => rows.push(`${label.padEnd(6)} ${scenario.padEnd(3)} ${what.padEnd(40)} ${value}`);

// Echte console.error van de terugval niet in de uitvoer.
const quiet = console.error;
console.error = () => {};

if (only.includes('A')) {
  useFetch({ groq: 'quota', gemini: 600 });
  for (const n of [1, 2]) {
    calls = { groq: 0, gemini: 0 };
    const r = await question();
    row('A', `vraag ${n}`, `${r.ms} ms, ${r.mode}, Groq ${r.groq}x, Gemini ${r.gemini}x`);
  }
}

if (only.includes('B')) {
  useFetch({ groq: 'hang', gemini: 5000 });
  const r = await question();
  row('B', 'vraag', `${r.ms} ms, ${r.mode}, Groq ${r.groq}x, Gemini ${r.gemini}x`);
}

if (isNew && only.includes('C')) {
  const { cachedRead } = await load('newscache.ts');
  for (const [name, maxAgeMs] of [['oude planning (nagebootst)', 0], ['nieuwe planning', 30 * 60_000]] as const) {
    const store = { snapshot: { value: 'lijst', live: true, fetchedAt: 0, checkedAt: 0, started: 0 }, loading: null };
    const tasks: Promise<unknown>[] = [];
    let t = 61_000;
    const started = Date.now();
    await cachedRead(store, {
      load: async () => (await sleep(700), { value: 'nieuw', live: true, fetchedAt: t }),
      freshMs: 60_000,
      maxAgeMs,
      now: () => t,
      defer: (task: Promise<unknown>) => tasks.push(task),
    });
    const waited = Date.now() - started;
    await Promise.all(tasks);
    t += 1;
    row('C', name, `aanvraag ${waited} ms, verversing ${tasks.length ? 'op de achtergrond' : 'in het antwoordpad'}`);
  }
}

if (isNew && only.includes('D')) {
  const { createModelQueue } = await load('modelqueue.ts');
  const queue = createModelQueue({ userSlots: 3, quietMs: 200 });
  const started = Date.now();
  const log: string[] = [];
  const job = (name: string) => async () => {
    log.push(`${name}@${Date.now() - started}`);
    await sleep(300);
  };
  const users = Array.from({ length: 5 }, (_, i) => {
    let waited = 0;
    return queue.run(job(`gebruiker ${i + 1}`), { onWait: (ms: number) => (waited = ms) }).then(() => waited);
  });
  const prep = queue.run(job('voorbereiding'), { priority: 'prep' });
  const waits = await Promise.all(users);
  await prep;
  row('D', 'wachten per gebruiker (ms)', waits.join(', '));
  row('D', 'startvolgorde (ms na begin)', log.join(', '));
}

console.error = quiet;
console.log(rows.join('\n'));
