import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { AnamPresenter, connectMessage, type AnamDeps } from '../components/presenter/anam.ts';
import type { TimingEvent } from '../components/presenter/types.ts';

// De Anam-presentator met een nagemaakte SDK: geen netwerk, geen Anam-minuten. De nabootsing
// volgt @anam-ai/js-sdk 4.29: een talk-stream met correlationId, transcriptgebeurtenissen met
// die id terug, interruptPersona() en stopStreaming().

type Listener = (...args: unknown[]) => void;
type Chunk = { correlationId: string; text: string; end: boolean };

function setup({ sessionStatus = 200, micDenied = false, speedRejected = false, skipEvents = [] as string[] } = {}) {
  const calls = { session: 0, create: 0, stream: 0, chunks: [] as Chunk[], interrupt: 0, stop: 0, options: [] as unknown[], mic: 0, micStopped: 0, attach: 0, detach: 0, data: [] as unknown[], audioIn: [] as unknown[] };
  const listening: string[] = [];
  const heard: string[] = [];
  const states: string[] = [];
  const sentences: number[] = [];
  const timings: TimingEvent[] = [];
  const clients: { listeners: Record<string, Listener> }[] = [];
  let hold: Promise<void> | null = null;
  // Elke meting een tik later: zo is de volgorde in de tijd te controleren.
  let clock = 0;

  const deps: AnamDeps = {
    fetch: (async () => {
      calls.session++;
      return new Response(JSON.stringify(sessionStatus === 200 ? { sessionToken: 'tok' } : { error: 'De avatar kan nu niet starten.' }), { status: sessionStatus });
    }) as typeof fetch,
    loadSdk: async () =>
      ({
        AnamEvent: { MESSAGE_STREAM_EVENT_RECEIVED: 'MESSAGE_STREAM_EVENT_RECEIVED', CONNECTION_CLOSED: 'CONNECTION_CLOSED', VIDEO_PLAY_STARTED: 'VIDEO_PLAY_STARTED', PERSONA_CONFIG_UPDATE_APPLIED: 'PERSONA_CONFIG_UPDATE_APPLIED', SERVER_WARNING: 'SERVER_WARNING', SESSION_READY: 'SESSION_READY', CONNECTION_ESTABLISHED: 'CONNECTION_ESTABLISHED' },
        createClient: (_token: string, options: unknown) => {
          calls.create++;
          calls.options.push(options);
          const client = {
            listeners: {} as Record<string, Listener>,
            addListener(event: string, cb: Listener) {
              this.listeners[event] = cb;
            },
            async streamToVideoElement(_id: string, audio?: unknown) {
              calls.stream++;
              calls.audioIn.push(audio);
              await new Promise((r) => setTimeout(r, 5));
              if (hold) await hold;
              // Zoals de echte SDK: sessie klaar, WebRTC verbonden, eerste beeld.
              for (const event of ['SESSION_READY', 'CONNECTION_ESTABLISHED', 'VIDEO_PLAY_STARTED']) {
                if (!skipEvents.includes(event)) this.listeners[event]?.();
              }
            },
            getActiveSessionId: () => 'test-session',
            sendDataMessage(message: string) {
              const data = JSON.parse(message);
              calls.data.push(data);
              if (speedRejected) { this.listeners.SERVER_WARNING?.('Invalid voice generation options'); return; }
              this.listeners.PERSONA_CONFIG_UPDATE_APPLIED?.({ changedFields: { 'voice_generation_options.speed': { after: data.data.voiceGenerationOptions.speed } } });
            },
            createTalkMessageStream: (correlationId: string) => ({
              streamMessageChunk: async (text: string, end: boolean) => {
                calls.chunks.push({ correlationId, text, end });
              },
            }),
            interruptPersona: () => {
              calls.interrupt++;
            },
            stopStreaming: async () => {
              calls.stop++;
            },
          };
          clients.push(client);
          return client;
        },
      }) as never,
    now: () => ++clock,
    debug: () => {},
    // Stille geluidsstroom naar Anam; de microfoon wordt er alleen tijdens luisteren op aangesloten.
    audio: () => ({ stream: { id: 'stil' } as unknown as MediaStream, attach: () => void calls.attach++, detach: () => void calls.detach++, close: () => {} }),
    microphone: async () => {
      calls.mic++;
      if (micDenied) throw Object.assign(new Error('geweigerd'), { name: 'NotAllowedError' });
      return { getTracks: () => [{ stop: () => void calls.micStopped++ }] } as unknown as MediaStream;
    },
  };

  const video = { id: '' };
  const presenter = new AnamPresenter(video as unknown as HTMLVideoElement, { onState: (s) => states.push(s), onSentence: (i) => sentences.push(i), onTiming: (e) => timings.push(e), onListening: (s) => listening.push(s), onHeard: (t) => heard.push(t) }, deps);
  // Anam vertelt wat de persona uitspreekt, met de correlationId van het fragment.
  const say = (content: string, extra: { endOfSpeech?: boolean; interrupted?: boolean; correlationId?: string; id?: string } = {}, client = clients.at(-1)) =>
    client?.listeners.MESSAGE_STREAM_EVENT_RECEIVED({
      id: 'persona::m',
      role: 'persona',
      content,
      endOfSpeech: false,
      interrupted: false,
      correlationId: calls.chunks.at(-1)?.correlationId,
      ...extra,
    });
  const holdConnect = () => {
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    return () => {
      hold = null;
      release();
    };
  };
  // Wat Anam van de gebruiker verstaat.
  const hear = (content: string, endOfSpeech = false) =>
    clients.at(-1)?.listeners.MESSAGE_STREAM_EVENT_RECEIVED({ id: 'user::1', role: 'user', content, endOfSpeech, interrupted: false });
  return { presenter, calls, states, sentences, timings, video, clients, say, hear, holdConnect, listening, heard };
}

const LINES = ['Eerste zin hier.', 'Tweede zin hier.', 'Derde zin hier.'];
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));

describe('AnamPresenter', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it('maakt bij snel dubbelklikken maar één sessie, zonder microfoon', async () => {
    assert.deepEqual(await Promise.all([t.presenter.connect(), t.presenter.connect()]), [true, true]);
    await t.presenter.connect();
    assert.equal(t.calls.session, 1);
    assert.equal(t.calls.create, 1);
    assert.deepEqual(t.calls.options[0], { disableInputAudio: false });
    assert.equal((t.calls.audioIn[0] as { id: string }).id, 'stil', 'eigen, stille geluidsstroom: de SDK vraagt zelf geen microfoon');
    assert.equal(t.calls.mic, 0, 'geen microfoon bij het verbinden');
    assert.equal(t.video.id, 'nova-video', 'het video-element krijgt een id voor de SDK');
  });

  it('spreekt precies onze tekst uit, als één talk-stream', async () => {
    await t.presenter.speak(LINES, 0, 1);
    assert.equal(t.calls.chunks.length, 1);
    assert.equal(t.calls.chunks[0].text, LINES.join(' '));
    assert.equal(t.calls.chunks[0].end, true);
    assert.equal(t.states.at(-1), 'loading');
    t.say('Eerste zin ');
    assert.equal(t.states.at(-1), 'speaking');
    t.say('hier. Tweede', { endOfSpeech: false });
    t.say(' zin hier. Derde zin hier.', { endOfSpeech: true });
    assert.equal(t.states.at(-1), 'ready');
  });

  it('ernstig nieuws: de cue gaat vóór de tekst, ook bij opnieuw; gewoon nieuws zonder cue', async () => {
    await t.presenter.speak(LINES, 0, 1, true);
    assert.equal(t.calls.chunks.at(-1)?.text, `[concerned] ${LINES.join(' ')}`);
    await t.presenter.replay();
    assert.equal(t.calls.chunks.at(-1)?.text, `[concerned] ${LINES.join(' ')}`);
    await t.presenter.speak(['Gewoon bericht.'], 0, 2);
    assert.equal(t.calls.chunks.at(-1)?.text, 'Gewoon bericht.');
  });

  it('de zin in beeld volgt wat Anam al heeft uitgesproken', async () => {
    await t.presenter.speak(LINES);
    t.say('Eerste zin');
    assert.equal(t.sentences.at(-1), 0);
    t.say(' hier. Tweede zin');
    assert.equal(t.sentences.at(-1), 1);
    t.say(' hier. Derde');
    assert.equal(t.sentences.at(-1), 2);
  });

  it('ook als Anam het hele transcript tot nu toe stuurt', async () => {
    await t.presenter.speak(LINES);
    t.say('Eerste zin hier.');
    t.say('Eerste zin hier. Tweede zin');
    assert.equal(t.sentences.at(-1), 1);
  });

  it('volgend bericht: oud fragment stopt, en een laat event ervan telt niet', async () => {
    await t.presenter.speak(['Oud bericht.'], 0, 1);
    const old = t.calls.chunks[0].correlationId;
    t.say('Oud');
    t.presenter.stop();
    assert.equal(t.calls.interrupt, 1);
    assert.equal(t.states.at(-1), 'ready');
    await t.presenter.speak(['Nieuw bericht.'], 0, 2);
    t.say(' bericht.', { correlationId: old }); // laat, van het oude fragment
    assert.equal(t.states.at(-1), 'loading', 'het nieuwe is nog niet begonnen');
    t.say('Nieuw', { id: 'persona::nieuw' }); // elk Anam-bericht heeft een eigen id
    assert.equal(t.states.at(-1), 'speaking');
    assert.deepEqual(t.timings.filter((e) => e.step === 'transcript').map((e) => e.cycle), [1, 2]);
  });

  it('gestopt vóór het begint: wordt onderbroken en nooit hoorbaar gemeld', async () => {
    await t.presenter.speak(['Oud bericht.'], 0, 1);
    const old = t.calls.chunks[0].correlationId;
    t.presenter.stop();
    assert.equal(t.calls.interrupt, 1, 'ook een fragment dat nog niet klinkt, wordt onderbroken');
    t.say('Oud bericht.', { correlationId: old });
    assert.notEqual(t.states.at(-1), 'speaking');
  });

  it('pauze is echt, en verder spreekt de rest vanaf de huidige zin', async () => {
    await t.presenter.speak(LINES);
    t.say('Eerste zin hier. Tweede');
    t.presenter.pause();
    assert.equal(t.calls.interrupt, 1);
    assert.equal(t.states.at(-1), 'paused');
    assert.equal(t.presenter.canResume, true);
    t.say(' zin', { interrupted: true }); // laat, van het onderbroken fragment
    assert.equal(t.states.at(-1), 'paused');
    await t.presenter.resume();
    assert.equal(t.calls.chunks.at(-1)?.text, LINES.slice(1).join(' '));
  });

  it('nog een keer spreekt hetzelfde fragment opnieuw', async () => {
    await t.presenter.speak(LINES);
    t.say(LINES.join(' '), { endOfSpeech: true });
    await t.presenter.replay();
    assert.equal(t.calls.chunks.length, 2);
    assert.equal(t.calls.chunks[1].text, LINES.join(' '));
  });

  it('afsluiten tijdens verbinden: de sessie gaat dicht en wordt niet gebruikt', async () => {
    const release = t.holdConnect();
    const connecting = t.presenter.connect();
    await settle();
    await t.presenter.disconnect('hidden');
    assert.equal(t.calls.stop, 1, 'stopStreaming op de sessie in opbouw');
    assert.equal(t.states.at(-1), 'disconnected');
    release();
    assert.equal(await connecting, false);
    assert.ok(!t.states.slice(t.states.indexOf('disconnected')).includes('ready'));
    await t.presenter.speak(['Weer verder.']);
    assert.equal(t.calls.create, 2, 'de volgende klik verbindt opnieuw');
  });

  it('verbinding verbroken midden in een uitleg: verder gaat bij de juiste zin', async () => {
    await t.presenter.speak(LINES);
    t.say('Eerste zin hier. Tweede');
    t.clients.at(-1)?.listeners.CONNECTION_CLOSED('server');
    assert.equal(t.states.at(-1), 'disconnected');
    assert.equal(t.presenter.canResume, true);
    await t.presenter.resume();
    assert.equal(t.calls.create, 2);
    assert.equal(t.calls.chunks.at(-1)?.text, LINES.slice(1).join(' '));
  });

  it('meldt een mislukte start in gewone taal', async () => {
    t = setup({ sessionStatus: 502 });
    await assert.rejects(t.presenter.connect());
    assert.equal(t.states.at(-1), 'error');
  });

  // ---------- als Anam onze correlationId niet teruggeeft (zo bleek in de eerste live proef) ----------

  it('zonder correlationId: het eerste nieuwe bericht hoort bij het fragment', async () => {
    await t.presenter.speak(LINES, 0, 1);
    t.say('Eerste zin hier.', { correlationId: undefined, id: 'persona::1' });
    assert.equal(t.states.at(-1), 'speaking');
    assert.equal(t.sentences.at(-1), 0);
    t.say(' Tweede zin', { correlationId: undefined, id: 'persona::1' });
    assert.equal(t.sentences.at(-1), 1);
    t.say(' hier. Derde zin hier.', { correlationId: undefined, id: 'persona::1', endOfSpeech: true });
    assert.equal(t.states.at(-1), 'ready');
  });

  it('zonder correlationId: een laat event van een gestopt bericht telt niet', async () => {
    await t.presenter.speak(['Oud bericht.'], 0, 1);
    t.say('Oud', { correlationId: undefined, id: 'persona::oud' });
    t.presenter.stop();
    await t.presenter.speak(['Nieuw bericht.'], 0, 2);
    t.say(' bericht.', { correlationId: undefined, id: 'persona::oud' }); // laat
    assert.equal(t.states.at(-1), 'loading');
    t.say('Nieuw', { correlationId: undefined, id: 'persona::nieuw' });
    assert.equal(t.states.at(-1), 'speaking');
    t.say(' bericht.', { correlationId: undefined, id: 'persona::oud' }); // nog later
    assert.equal(t.states.at(-1), 'speaking', 'het oude bericht beëindigt het nieuwe niet');
  });

  it('zonder correlationId: een onderbroken bericht wordt nooit het nieuwe fragment', async () => {
    await t.presenter.speak(['Oud bericht.'], 0, 1);
    t.presenter.stop(); // vóór het begon: nog geen bericht gekoppeld
    await t.presenter.speak(['Nieuw bericht.'], 0, 2);
    t.say('Oud', { correlationId: undefined, id: 'persona::oud', interrupted: true });
    assert.equal(t.states.at(-1), 'loading');
    t.say('Nieuw', { correlationId: undefined, id: 'persona::nieuw' });
    assert.equal(t.states.at(-1), 'speaking');
  });

  it('herkent de verpakte correlationId zoals Anam die live terugstuurt', async () => {
    await t.presenter.speak(LINES, 0, 1);
    const mine = t.calls.chunks[0].correlationId;
    t.say('Eerste', { correlationId: `external::${mine}::5285161a-4c0`, id: 'persona::external::x::1' });
    assert.equal(t.states.at(-1), 'speaking');
    t.say('Oud', { correlationId: 'external::iets-anders::1', id: 'persona::external::y::1' });
    assert.equal(t.sentences.at(-1), 0, 'een ander fragment telt niet');
  });

  // ---------- luisteren ----------

  it('luisteren: microfoon pas na de knop, en uit zodra de vraag af is', async () => {
    await t.presenter.connect();
    await t.presenter.listen();
    assert.equal(t.calls.mic, 1);
    assert.equal(t.calls.attach, 1);
    assert.deepEqual(t.listening, ['on']);
    t.hear('Wat betekent');
    t.hear(' inflatie?', true); // Anam: einde van de vraag
    assert.deepEqual(t.heard, ['Wat betekent inflatie?']);
    assert.deepEqual(t.listening, ['on', 'off']);
    assert.equal(t.calls.detach, 1);
    assert.equal(t.calls.micStopped, 1, 'microfoon helemaal uit, ook het lampje');
  });

  it('luisteren: wat Anam verstaat terwijl we niet luisteren, telt niet', async () => {
    await t.presenter.connect();
    t.hear('Hallo', true);
    assert.deepEqual(t.heard, []);
  });

  it('luisteren: Nova houdt op met praten als je wilt praten', async () => {
    await t.presenter.speak(LINES);
    t.say('Eerste zin');
    await t.presenter.listen();
    assert.equal(t.calls.interrupt, 1);
    assert.equal(t.states.at(-1), 'ready');
  });

  it('luisteren: nog een keer tikken stuurt wat er al verstaan is', async () => {
    await t.presenter.listen();
    t.hear('Wat is een kabinet');
    t.presenter.stopListening();
    assert.deepEqual(t.heard, ['Wat is een kabinet']);
    assert.equal(t.calls.micStopped, 1);
  });

  it('luisteren: geweigerde microfoon wordt in gewone taal gemeld', async () => {
    t = setup({ micDenied: true });
    await t.presenter.listen();
    assert.deepEqual(t.listening, ['denied']);
    assert.equal(t.calls.attach, 0);
  });

  it('afsluiten tijdens luisteren: microfoon uit, niets doorgestuurd', async () => {
    await t.presenter.listen();
    t.hear('Half');
    await t.presenter.disconnect('hidden');
    assert.deepEqual(t.heard, []);
    assert.equal(t.calls.micStopped, 1);
  });
});

it('verbinden mislukt: een bekende Anam-fout geeft een eigen melding', async () => {

  const limit = Object.assign(new Error('Usage limit reached, please upgrade your plan'), { code: 'CLIENT_ERROR_CODE_USAGE_LIMIT_REACHED', statusCode: 429 });
  assert.match(connectMessage(limit), /minuten bij Anam zijn op/);
  assert.equal(connectMessage(new Error('De avatar kan nu niet starten.')), 'De avatar kan nu niet starten.');
  assert.equal(connectMessage(new Error('iets anders')), 'Verbinding mislukt. Probeer opnieuw.');
});

it('spreektempo: voorkeur vóór verbinden, live wijzigen en ongewijzigde waarde dedupliceren zonder sessieherstart', async () => {
  const t = setup();
  await t.presenter.setSpeechSpeed(0.8);
  assert.equal(t.calls.session, 0);
  await t.presenter.connect();
  await t.presenter.setSpeechSpeed(1.2);
  await t.presenter.setSpeechSpeed(1.2);
  assert.equal(t.calls.session, 1);
  assert.equal(t.calls.stop, 0);
  assert.equal(t.calls.interrupt, 0);
  assert.deepEqual(t.calls.data.map((d: any) => d.data.voiceGenerationOptions.speed), [1.2]);
  await t.presenter.speak(['Het gesprek gaat verder.']);
  assert.equal(t.calls.chunks.at(-1)?.text, 'Het gesprek gaat verder.');
});

it('een afgewezen tempowijziging meldt een fout en behoudt de bestaande sessie', async () => {
  const t = setup({ speedRejected: true });
  await t.presenter.connect();
  await assert.rejects(t.presenter.setSpeechSpeed(.7), /tempo niet wijzigen/);
  assert.equal(t.calls.session, 1);
  assert.equal(t.calls.stop, 0);
  await t.presenter.speak(['De chat blijft werken.']);
  assert.equal(t.calls.chunks.at(-1)?.text, 'De chat blijft werken.');
});

// Metingen bij Start: elke stap van het verbinden apart, alleen van de verbinding die nu geldt, en het
// eerste transcriptstuk los van gemeten geluid (dat meet deze presentator niet).
describe('AnamPresenter: metingen bij Start', () => {
  const steps = (t: ReturnType<typeof setup>) => t.timings.filter((e) => e.step !== 'closed').map((e) => e.step);

  it('meet de hele keten, in volgorde', async () => {
    const t = setup();
    await t.presenter.speak(LINES, 0, 1);
    t.say('Eerste zin ');
    assert.deepEqual(steps(t), [
      'connect-start',
      'token-start',
      'token-end',
      'sdk-start',
      'session-ready',
      'connection-established',
      'first-frame',
      'sdk-started',
      'connected',
      'speak-sent',
      'speak-accepted',
      'transcript',
    ]);
    const at = t.timings.map((e) => e.at);
    assert.deepEqual(at, [...at].sort((a, b) => a - b), 'de tijden lopen op');
    assert.equal(t.timings.find((e) => e.step === 'transcript')?.cycle, 1);
    assert.ok(!steps(t).includes('audio'), 'het transcript is geen gemeten geluid');
  });

  it('ontbrekende SDK-events: de rest wordt gewoon gemeten', async () => {
    const t = setup({ skipEvents: ['SESSION_READY', 'CONNECTION_ESTABLISHED'] });
    await t.presenter.speak(LINES, 0, 1);
    t.say('Eerste');
    assert.ok(!steps(t).includes('session-ready'));
    assert.ok(!steps(t).includes('connection-established'));
    assert.ok(steps(t).includes('first-frame'));
    assert.equal(steps(t).at(-1), 'transcript');
  });

  it('een mislukte tokenaanvraag staat als code bij het einde van de aanvraag', async () => {
    const t = setup({ sessionStatus: 502 });
    await assert.rejects(t.presenter.connect());
    assert.equal(t.timings.find((e) => e.step === 'token-end')?.detail, 'http-502');
    assert.ok(!steps(t).includes('sdk-start'));
  });

  it('late events van een vorige verbinding tellen niet', async () => {
    const t = setup();
    await t.presenter.speak(LINES, 0, 1);
    const old = t.clients[0];
    await t.presenter.disconnect('idle');
    await t.presenter.speak(LINES, 0, 2);
    const before = t.timings.length;
    old.listeners.SESSION_READY?.();
    old.listeners.CONNECTION_ESTABLISHED?.();
    old.listeners.VIDEO_PLAY_STARTED?.();
    t.say('Eerste', {}, old as never);
    assert.equal(t.timings.length, before, 'niets van de oude verbinding');
    t.say('Eerste');
    assert.deepEqual(t.timings.slice(before).map((e) => [e.step, e.cycle]), [['transcript', 2]]);
  });
});

