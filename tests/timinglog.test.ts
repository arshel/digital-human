import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CycleTiming } from '../components/presenter/timing.ts';
import { timingLine, timingLogEnabled, timingRecord } from '../lib/timinglog.ts';

// De opgeslagen meting (logs/timing.jsonl): alleen gevalideerde technische metadata met cyclus- en
// requestId, elke stap aanwezig (null als die ontbrak), en het eerste transcript los van gemeten geluid.

const REQUEST = '3F2504E0-4F89-41D3-9A0C-0305E82C3301';

function startCycle() {
  const t = new CycleTiming();
  t.start(7, 'core', 1000);
  t.event({ step: 'connect-start', at: 1001 });
  t.event({ step: 'token-start', at: 1002 });
  t.event({ step: 'token-end', at: 1400 });
  t.event({ step: 'sdk-start', at: 1410 });
  t.event({ step: 'sdk-started', at: 1700 });
  t.event({ step: 'connection-established', at: 2100 });
  t.event({ step: 'first-frame', at: 2300, detail: '720x1280' });
  t.event({ step: 'connected', at: 2310, detail: 'anam/720x1280' });
  t.text(7, 1250, { requestId: REQUEST, cache: 'ready', generateMs: 1, timingVersion: 2 });
  t.event({ step: 'speak-sent', at: 2320, cycle: 7 });
  t.event({ step: 'speak-accepted', at: 2330, cycle: 7 });
  return t;
}

describe('opgeslagen Start-meting', () => {
  it('bewaart elke stap met cyclus- en requestId; wat ontbreekt is null', () => {
    const t = startCycle();
    assert.equal(t.event({ step: 'transcript', at: 3100, cycle: 7, detail: '720x1280' }), 'done');
    const r = timingRecord(t.flush());
    assert.ok(r);
    assert.equal(r.cycle, 7);
    assert.equal(r.requestId, REQUEST.toLowerCase());
    assert.equal(r.action, 'core');
    assert.equal(r.steps['token-start'], 2);
    assert.equal(r.steps['token-end'], 400);
    assert.equal(r.steps['first-frame'], 1300);
    assert.equal(r.steps['session-ready'], null, 'SESSION_READY kwam niet: null, geen gat in de regel');
    assert.equal(r.steps.transcript, 2100);
    assert.equal(r.steps.audio, null, 'geen gemeten geluid');
    assert.match(timingLine(r), /eerste transcript 2\.10s .* gemeten geluid niet gemeten/);
  });

  it('een laat event van de vorige cyclus komt niet in de meting van de nieuwe', () => {
    const t = startCycle();
    const replaced = timingRecord(t.start(8, 'question', 5000));
    assert.equal(replaced?.replaced, true);
    assert.equal(replaced?.steps.transcript, null, 'cyclus 7 is nooit gaan spreken');
    t.event({ step: 'transcript', at: 5100, cycle: 7 }); // te laat, van cyclus 7
    t.event({ step: 'speak-sent', at: 5200, cycle: 8 });
    t.event({ step: 'transcript', at: 5900, cycle: 8 });
    const r = timingRecord(t.flush());
    assert.equal(r?.cycle, 8);
    assert.equal(r?.steps.transcript, 900);
    assert.equal(r?.steps['speak-sent'], 200);
    assert.equal(r?.requestId, null, 'het antwoord van de server kwam nog niet');
  });

  it('laat alles weg wat geen technische metadata is', () => {
    const r = timingRecord({
      cycle: 3,
      action: 'question',
      question: 'Waar woon ik?',
      steps: { text: 120.6, transcript: -5, audio: Number.NaN, 'speak-sent': 'snel', onbekend: 50 },
      stream: 'anam/720x1280 <script>',
      video: '720 x 1280',
      closed: ['idle', { tekst: 'x' }],
      server: {
        requestId: 'geen-uuid',
        cache: 'ready',
        newsCache: 'raar',
        spoken: 'Het geheime antwoord.',
        attempts: [{ provider: 'groq', model: 'qwen/qwen3.8-27b', ms: 812, result: 'ok', text: 'geheim' }],
        search: { searchMs: 300, outcome: 'ok', query: 'mijn adres' },
      },
    });
    assert.ok(r);
    const json = JSON.stringify(r);
    for (const secret of ['Waar woon ik', 'geheim', 'mijn adres', 'onbekend', '<script>']) assert.ok(!json.includes(secret), secret);
    assert.equal(r.steps.text, 121);
    assert.equal(r.steps.transcript, null);
    assert.equal(r.steps.audio, null);
    assert.equal(r.steps['speak-sent'], null);
    assert.equal(r.video, null);
    assert.equal(r.requestId, null);
    assert.equal(r.server?.newsCache, null);
    assert.deepEqual(r.server?.attempts, [{ provider: 'groq', model: 'qwen/qwen3.8-27b', ms: 812, result: 'ok' }]);
    assert.deepEqual(r.closed, ['idle', '?']);
  });

  it('geen meting zonder geldig cyclusnummer', () => {
    for (const body of [null, 'tekst', {}, { cycle: 0 }, { cycle: 1.5 }, { cycle: '1' }]) assert.equal(timingRecord(body), null);
  });

  it('productie bewaart standaard niets', () => {
    assert.equal(timingLogEnabled({ NODE_ENV: 'development' }), true);
    assert.equal(timingLogEnabled({ NODE_ENV: 'production' }), false);
    assert.equal(timingLogEnabled({ NODE_ENV: 'production', NOVA_TIMING_LOG: 'aan' }), true);
  });
});
