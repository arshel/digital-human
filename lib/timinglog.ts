import { TIMING_STEPS } from '../components/presenter/types.ts';
import { ACTIONS } from './prompt.ts';

// Metingen per klik (components/presenter/timing.ts) als één regel in logs/timing.jsonl en in de
// serverlog. Alleen gevalideerde technische metadata: getallen, korte codes, het cyclusnummer van de
// pagina en de requestId van /api/explain. Nooit vraag-, antwoord- of zoektekst: elk veld wordt hier
// opnieuw opgebouwd, alles wat niet in deze lijst staat valt weg.
//
// Tijden in ms na de klik. Elke stap staat in de regel; ontbrekend is null (bijvoorbeeld geen
// SESSION_READY, of de verbinding bestond al). 'transcript' (eerste transcriptstuk van Anam) en
// 'audio' (werkelijk gemeten geluid, nu nergens gemeten) zijn aparte velden.
//
// Opslaan: in de ontwikkelserver standaard aan (uit met NOVA_TEST_LOG=0, zoals het testlog). In
// productie standaard uit; aan met NOVA_TIMING_LOG=aan.

// Versie van dit regelformaat. 1 (1 december 2026): eerste versie met losse verbindingsstappen.
export const TIMING_RECORD = 1;

const STEPS = ['text', ...TIMING_STEPS] as const;
type Step = (typeof STEPS)[number];
const CACHE = ['ready', 'pending', 'miss', 'none'] as const;
const NEWS_CACHE = ['vers', 'oud', 'gewacht', 'vast'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 3_600_000 ? Math.round(v) : null);
const code = (v: unknown, max = 48) => (typeof v === 'string' ? v.replace(/[^\w:.\-/]/g, '').slice(0, max) || null : null);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null => (list.includes(v as T) ? (v as T) : null);
const record = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export type TimingRecord = {
  record: number;
  cycle: number;
  requestId: string | null;
  action: string | null;
  steps: Record<Step, number | null>;
  stream: string | null;
  video: string | null;
  closed: string[];
  replaced: boolean;
  server: {
    timingVersion: number | null;
    cache: string | null;
    newsCache: string | null;
    articleMs: number | null;
    generateMs: number | null;
    queueMs: number | null;
    classifyMs: number | null;
    answerFullMs: number | null;
    deadlineMs: number | null;
    deadlineHit: boolean | null;
    attempts: { provider: string | null; model: string | null; ms: number | null; result: string | null }[];
    search: Record<string, number | string | null> | null;
  } | null;
};

// Uit wat de pagina stuurt (TimingReport) een veilige regel, of null als het geen meting is.
export function timingRecord(body: unknown): TimingRecord | null {
  const b = record(body);
  const cycle = typeof b.cycle === 'number' && Number.isInteger(b.cycle) && b.cycle >= 1 && b.cycle <= 1_000_000 ? b.cycle : null;
  if (cycle === null) return null;
  const steps = record(b.steps);
  const server = b.server && typeof b.server === 'object' ? record(b.server) : null;
  const search = server?.search && typeof server.search === 'object' ? record(server.search) : null;
  const requestId = typeof server?.requestId === 'string' && UUID.test(server.requestId) ? server.requestId.toLowerCase() : null;
  return {
    record: TIMING_RECORD,
    cycle,
    requestId,
    action: oneOf(ACTIONS, b.action),
    steps: Object.fromEntries(STEPS.map((s) => [s, num(steps[s])])) as Record<Step, number | null>,
    stream: code(b.stream),
    video: typeof b.video === 'string' && /^\d{1,5}x\d{1,5}$/.test(b.video) ? b.video : null,
    closed: Array.isArray(b.closed) ? b.closed.slice(0, 4).map((c) => code(c) ?? '?') : [],
    replaced: b.replaced === true,
    server: server && {
      timingVersion: typeof server.timingVersion === 'number' && Number.isInteger(server.timingVersion) ? server.timingVersion : null,
      cache: oneOf(CACHE, server.cache),
      newsCache: oneOf(NEWS_CACHE, server.newsCache),
      articleMs: num(server.articleMs),
      generateMs: num(server.generateMs),
      queueMs: num(server.queueMs),
      classifyMs: num(server.classifyMs),
      answerFullMs: num(server.answerFullMs),
      deadlineMs: num(server.deadlineMs),
      deadlineHit: typeof server.deadlineHit === 'boolean' ? server.deadlineHit : null,
      attempts: Array.isArray(server.attempts)
        ? server.attempts.slice(0, 8).map((a) => {
            const at = record(a);
            return { provider: code(at.provider, 16), model: code(at.model), ms: num(at.ms), result: code(at.result, 16) };
          })
        : [],
      search: search && {
        searchMs: num(search.searchMs),
        extractMs: num(search.extractMs),
        searches: num(search.searches),
        candidates: num(search.candidates),
        extracted: num(search.extracted),
        failed: num(search.failed),
        outcome: code(search.outcome, 16),
      },
    },
  };
}

// Mag deze server metingen bewaren? Productie alleen met NOVA_TIMING_LOG=aan.
export function timingLogEnabled(env: Record<string, string | undefined> = process.env) {
  return env.NODE_ENV !== 'production' || env.NOVA_TIMING_LOG === 'aan';
}

const sec = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(2)}s`);
const span = (from: number | null, to: number | null) => (from === null || to === null ? '-' : `${Math.round(to - from)}ms`);

// Eén leesbare regel voor de serverlog, met de belangrijkste tussentijden.
export function timingLine(r: TimingRecord) {
  const s = r.steps;
  const server = r.server;
  const connecting = s['connect-start'] !== null || s.connected !== null;
  const parts = [
    `[timing r${r.record}] #${r.cycle} ${r.action ?? '?'}`,
    `req ${r.requestId?.slice(0, 8) ?? '-'}`,
    `cache ${server?.cache ?? '-'}`,
    `nieuws ${server?.newsCache ?? '-'}`,
    `server ${server?.generateMs ?? '-'}ms (wachtrij ${server?.queueMs ?? '-'}ms, antwoord volledig ${server?.answerFullMs ?? '-'}ms)`,
    `tekst binnen ${sec(s.text)}`,
    connecting
      ? [
          `verbinden ${sec(s['connect-start'])}`,
          `token ${span(s['token-start'], s['token-end'])}`,
          `sdk-start ${span(s['sdk-start'], s['sdk-started'])}`,
          `SESSION_READY ${sec(s['session-ready'])}`,
          `WebRTC ${sec(s['connection-established'])}`,
          `eerste beeld ${sec(s['first-frame'])}`,
          `verbonden ${sec(s.connected)}${r.stream ? ` (${r.stream})` : ''}`,
        ].join(' · ')
      : 'verbinding bestond al',
    `tekst verstuurd ${sec(s['speak-sent'])} (na antwoord ${span(s.text, s['speak-sent'])})`,
    `afgegeven ${sec(s['speak-accepted'])}`,
    `eerste transcript ${sec(s.transcript)}${r.video ? ` (${r.video})` : ''}`,
    `gemeten geluid ${s.audio === null ? 'niet gemeten' : sec(s.audio)}`,
  ];
  if (server?.deadlineHit) parts.push('DEADLINE GERAAKT');
  if (r.closed.length) parts.push(`gesloten: ${r.closed.join(', ')}`);
  if (r.replaced) parts.push('VERVANGEN door nieuwere klik');
  return parts.join(' · ');
}
