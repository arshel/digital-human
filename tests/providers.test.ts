import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { callTimeout, DeadlineError, newBudget } from '../lib/budget.ts';
import { clearCooldowns, DEFAULT_COOLDOWN_MS, MAX_COOLDOWN_MS, readyIn, retryAfterMs } from '../lib/cooldown.ts';
import { geminiProvider, type Attempt } from '../lib/gemini.ts';
import { chatProvider } from '../lib/openai-chat.ts';

// Aanbieders met een nep-fetch en een nepklok: een 429 zet een model in de wacht (zo lang als de
// aanbieder zegt, anders begrensd), een volgende aanvraag slaat het over, en de deadline van de
// vraag geldt over alle stappen samen. Geen echte aanroepen.

process.env.TEST_CHAT_KEY = 'test';
process.env.GEMINI_API_KEY = 'test';

type Reply = { status: number; headers?: Record<string, string>; body?: string; advance?: number };

function setup(replies: Record<string, Reply[]>) {
  let t = 1_000_000;
  const calls: string[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const model = (JSON.parse(init.body as string) as { model?: string }).model ?? String(_url).match(/models\/([^:]+)/)?.[1] ?? '?';
    calls.push(model);
    const reply = replies[model]?.shift() ?? { status: 200 };
    t += reply.advance ?? 0;
    const body =
      reply.body ??
      (reply.status === 200
        ? JSON.stringify({ choices: [{ message: { content: '{"spoken":"ok"}' } }], candidates: [{ content: { parts: [{ text: '{"spoken":"ok"}' } ] } }] })
        : '{}');
    return new Response(body, { status: reply.status, headers: reply.headers });
  }) as unknown as typeof globalThis.fetch;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const provider = chatProvider({ name: 'Test', url: 'https://test.invalid/chat', keyEnv: 'TEST_CHAT_KEY', models: ['a', 'b'], timeoutMs: 8000, fetch, now: clock.now });
  return { provider, calls, clock, fetch };
}

const results = (attempts: Attempt[]) => attempts.map((a) => `${a.model}:${a.result}`);

describe('cooldown na een 429', () => {
  beforeEach(() => clearCooldowns());

  it('respecteert Retry-After en slaat het model daarna over', async () => {
    const { provider, calls, clock } = setup({ a: [{ status: 429, headers: { 'retry-after': '12' } }] });
    const first: Attempt[] = [];
    assert.equal((await provider('s', [], first)).model, 'b');
    assert.deepEqual(results(first), ['a:429', 'b:ok']);
    assert.equal(readyIn('test/a', clock.now()), 12_000);

    const second: Attempt[] = [];
    assert.equal((await provider('s', [], second)).model, 'b');
    assert.deepEqual(results(second), ['a:cooldown', 'b:ok'], 'geen aanroep naar a');
    assert.deepEqual(calls, ['a', 'b', 'b']);
  });

  it('zonder wachttijd van de aanbieder: een begrensde standaard', async () => {
    const { provider, clock } = setup({ a: [{ status: 429 }] });
    await provider('s', []);
    assert.equal(readyIn('test/a', clock.now()), DEFAULT_COOLDOWN_MS);
  });

  it('een daglimiet (Retry-After van een dag) wordt begrensd', async () => {
    const { provider, clock } = setup({ a: [{ status: 429, headers: { 'retry-after': '86400' } }] });
    await provider('s', []);
    assert.equal(readyIn('test/a', clock.now()), MAX_COOLDOWN_MS);
  });

  it('na de cooldown krijgt het model weer een kans', async () => {
    const { provider, clock } = setup({ a: [{ status: 429, headers: { 'retry-after': '5' } }] });
    await provider('s', []);
    clock.advance(4_999);
    const during: Attempt[] = [];
    await provider('s', [], during);
    assert.equal(during[0].result, 'cooldown');
    clock.advance(100);
    const after: Attempt[] = [];
    assert.equal((await provider('s', [], after)).model, 'a');
    assert.deepEqual(results(after), ['a:ok']);
  });

  it('Gemini: de retryDelay uit de foutmelding, niet meer minstens een minuut', async () => {
    const { fetch, clock } = setup({ 'gemini-x': [{ status: 429, body: '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"7s"}]}}' }] });
    const gemini = geminiProvider({ models: ['gemini-x', 'gemini-y'], fetch, now: clock.now });
    const attempts: Attempt[] = [];
    assert.equal((await gemini('s', [], attempts)).model, 'gemini-y');
    assert.equal(readyIn('gemini/gemini-x', clock.now()), 7_000);
  });

  it('leest de wachttijd uit de melding van Groq, zonder de melding te bewaren', () => {
    assert.equal(retryAfterMs(null, '{"error":{"message":"Please try again in 1m2.5s."}}'), 62_500);
    assert.equal(retryAfterMs(null, 'Please try again in 450ms'), 450);
    assert.equal(retryAfterMs(new Headers({ 'retry-after': 'Wed, 25 Nov 2026 10:00:30 GMT' }), '', Date.parse('Wed, 25 Nov 2026 10:00:00 GMT')), 30_000);
    assert.equal(retryAfterMs(null, 'geen tijd hier'), null);
  });
});

describe('het tijdsbudget van een vraag', () => {
  beforeEach(() => clearCooldowns());

  it('een model dat in dit vraagpad vastliep, wordt niet nog eens geprobeerd', async () => {
    const { provider, calls, clock } = setup({ a: [{ status: 504 }] });
    const budget = newBudget(25_000, clock.now());
    await provider('s', [], [], { budget });
    const next: Attempt[] = [];
    await provider('s', [], next, { budget });
    assert.deepEqual(results(next), ['a:overgeslagen', 'b:ok']);
    assert.deepEqual(calls, ['a', 'b', 'b']);
    assert.equal(readyIn('test/a', clock.now()), 0, 'geen cooldown voor anderen: dat was een 504, geen 429');
  });

  it('de tweede stap krijgt wat er over is, geen nieuw volledig budget', async () => {
    const { provider, calls, clock } = setup({ a: [{ status: 200, advance: 9_000 }] });
    const budget = newBudget(10_000, clock.now());
    await provider('s', [], [], { budget }); // de beslissing: 9 s
    await assert.rejects(provider('s', [], [], { budget }), DeadlineError);
    assert.equal(budget.hit, true);
    assert.deepEqual(calls, ['a'], 'geen aanroep meer met minder dan 1,5 s');
  });

  it('elke aanroep is begrensd door de deadline en de reserve voor het antwoord', () => {
    const budget = newBudget(10_000, 0);
    assert.equal(callTimeout(8_000, budget, 0), 8_000);
    assert.equal(callTimeout(8_000, budget, 5_000), 5_000);
    assert.equal(callTimeout(8_000, budget, 0, 6_000), 4_000, 'de beslissing laat 6 s over');
    assert.throws(() => callTimeout(8_000, budget, 3_000, 6_000), DeadlineError);
  });

  it('afbreken tijdens een aanroep: geen volgend model, en geen deadline-fout', async () => {
    const calls: string[] = [];
    const fetch = ((_url: string, init: RequestInit) => {
      calls.push('x');
      return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
    }) as unknown as typeof globalThis.fetch;
    const provider = chatProvider({ name: 'Test', url: 'https://test.invalid/chat', keyEnv: 'TEST_CHAT_KEY', models: ['a', 'b'], timeoutMs: 8000, fetch });
    const controller = new AbortController();
    const running = provider('s', [], [], { signal: controller.signal, budget: newBudget(25_000) });
    controller.abort();
    await assert.rejects(running, (err: Error) => err.name === 'AbortError');
    assert.equal(calls.length, 1);
  });
});
