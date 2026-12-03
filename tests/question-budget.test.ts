import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { NewsArticle } from '../lib/articles.ts';
import { newBudget } from '../lib/budget.ts';
import { clearCooldowns } from '../lib/cooldown.ts';

// De hele keten in lib/ai.ts (wachtrij, aanbieders, terugval) met een nep-fetch en een nepklok voor
// Date: de beslissing en het antwoord delen één deadline, een model met een 429 wordt in het
// antwoord niet opnieuw geprobeerd, en afbreken is iets anders dan een verlopen deadline.

process.env.AI_PROVIDERS = 'groq,gemini';
process.env.GROQ_API_KEY = 'test';
process.env.GEMINI_API_KEY = 'test';
delete process.env.GROQ_MODELS;
delete process.env.GEMINI_MODELS;
delete process.env.GEMINI_MODEL;
const { classifyQuestion, generateExplanation } = await import('../lib/ai.ts');

const article = {
  id: 'a1',
  shortTitle: 'Test',
  title: 'Testbericht',
  publisher: 'NOS',
  url: 'https://nos.nl/artikel/1',
  published: '2026-11-24T08:00:00.000Z',
  updated: null,
  retrieved: null,
  body: 'De gemeente bouwt een nieuwe brug. De brug is volgend jaar klaar. Dat kost tien miljoen euro.',
  image: null,
  region: 'nl',
  keyFacts: [],
  conditions: [],
  uncertainties: [],
  version: 'v1',
} as NewsArticle;

type Handler = (provider: 'groq' | 'gemini', model: string, signal: AbortSignal) => Promise<Response> | Response;
const realFetch = globalThis.fetch;
let calls: string[] = [];
function useFetch(handler: Handler) {
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const gemini = String(url).includes('generativelanguage');
    const model = gemini ? String(url).match(/models\/([^:]+)/)![1] : (JSON.parse(init.body as string) as { model: string }).model;
    calls.push(`${gemini ? 'gemini' : 'groq'}/${model}`);
    return handler(gemini ? 'gemini' : 'groq', model, init.signal!);
  }) as typeof fetch;
}
const reply = (provider: 'groq' | 'gemini', content: string) =>
  Response.json(provider === 'groq' ? { choices: [{ message: { content } }] } : { candidates: [{ content: { parts: [{ text: content }] } }] });
const SPOKEN = '{"spoken":"De brug is volgend jaar klaar.","woorden":[]}';

describe('één tijdsbudget voor de hele vraag', () => {
  beforeEach(() => {
    clearCooldowns();
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  });
  afterEach(() => {
    mock.timers.reset();
    globalThis.fetch = realFetch;
  });

  it('duurt de beslissing te lang, dan geen nieuw budget voor het antwoord maar de terugval', async () => {
    useFetch((provider) => {
      mock.timers.tick(11_000); // de beslissing duurt 11 s
      return reply(provider, '{"soort":"dit_bericht"}');
    });
    const budget = newBudget(12_000);
    const classified = await classifyQuestion(article, [], [], 'Wanneer is de brug klaar?', [], Date.now(), { budget });
    assert.ok('beslissing' in classified.result);
    calls = [];
    const answer = await generateExplanation({ article, action: 'question', previous: [], question: 'Wanneer is de brug klaar?', budget });
    assert.equal(answer.mode, 'fallback');
    assert.deepEqual(calls, [], 'met 1 s over geen aanroep meer');
    assert.equal(budget.hit, true);
  });

  it('de beslissing laat de reserve voor het antwoord over', async () => {
    useFetch((provider) => reply(provider, '{"soort":"dit_bericht"}'));
    const budget = newBudget(7_000);
    const classified = await classifyQuestion(article, [], [], 'Wanneer?', [], Date.now(), { budget, reserveMs: 6_000 });
    assert.ok('fout' in classified.result, 'met 1 s vóór de reserve begint de beslissing niet');
    assert.deepEqual(calls, []);
    useFetch((provider) => reply(provider, SPOKEN));
    const answer = await generateExplanation({ article, action: 'question', previous: [], question: 'Wanneer?', budget });
    assert.equal(answer.mode, 'ai', 'het antwoord heeft zijn 6 s nog');
  });

  it('Groq-quotum op: het antwoord slaat de modellen over die bij de beslissing 429 gaven', async () => {
    useFetch((provider) =>
      provider === 'groq' ? new Response('{}', { status: 429, headers: { 'retry-after': '20' } }) : reply(provider, calls.length <= 4 ? '{"soort":"dit_bericht"}' : SPOKEN),
    );
    const budget = newBudget();
    await classifyQuestion(article, [], [], 'Wanneer?', [], Date.now(), { budget });
    const answer = await generateExplanation({ article, action: 'question', previous: [], question: 'Wanneer?', budget });
    assert.equal(answer.mode, 'ai');
    assert.equal(calls.filter((c) => c.startsWith('groq/')).length, 3, 'drie 429s bij de beslissing, daarna geen Groq-aanroep meer');
    assert.deepEqual(
      answer.attempts.filter((a) => a.provider === 'groq').map((a) => a.result),
      ['cooldown', 'cooldown', 'cooldown'],
    );
  });

  it('afbreken tijdens een aanroep: geen terugval, de fout gaat door', async () => {
    const controller = new AbortController();
    useFetch(
      (_provider, _model, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
          controller.abort();
        }),
    );
    await assert.rejects(
      generateExplanation({ article, action: 'question', previous: [], question: 'Wanneer?', signal: controller.signal, budget: newBudget() }),
      { name: 'AbortError' },
    );
    assert.equal(calls.length, 1, 'geen volgend model of volgende aanbieder');
  });
});
