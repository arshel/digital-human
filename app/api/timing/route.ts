import { logLine } from '@/lib/testlog';
import { timingLine, timingLogEnabled, timingRecord } from '@/lib/timinglog';

// Metingen per klik (cyclus) van pagina, server en presentator: één regel in de serverlog en in
// logs/timing.jsonl. Alleen gevalideerde technische metadata (lib/timinglog.ts), geen vraag- of
// antwoordtekst. In productie standaard uit (404); aan met NOVA_TIMING_LOG=aan.
//
// Een cyclus zonder "eerste transcript" is nooit gaan spreken (vervangen door een nieuwere klik).

export async function POST(req: Request) {
  if (!timingLogEnabled()) return new Response(null, { status: 404 });
  const entry = timingRecord(await req.json().catch(() => null));
  if (!entry) return new Response(null, { status: 400 });
  console.log(timingLine(entry));
  await logLine('timing', entry);
  return new Response(null, { status: 204 });
}
