import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sessionAvatarId, VIDEO_SIZE } from '@/lib/greenscreen';
import { readScript, saveScript, scriptHash, spokenText, TIKTOK_DIR } from '@/lib/tiktok';

// Nova spreekt het script uit als MP4, gemaakt door Anam zelf (Avatar Videos API, gecontroleerd in
// anam.ai/docs op 3 december 2026): POST /v1/avatar-videos met script, avatar en stem, daarna
// GET /v1/avatar-videos/{id} tot status "completed"; content.url is dan een MP4.
// Dezelfde avatar en stem als het prototype, in de greenscreenversie en staand (768x1152), zodat
// de pagina Nova vrijstaand voor de nieuwsafbeelding kan zetten. Geen taalmodel van Anam: het
// script wordt letterlijk uitgesproken.
// Kost Anam-tegoed. Een Idempotency-Key per tekst en avatar: nog een keer klikken geeft dezelfde
// opdracht terug, geen tweede video. ANAM_API_KEY blijft hier op de server.
// Alleen in de ontwikkelserver.

const API = 'https://api.anam.ai/v1/avatar-videos';
const notFound = () => new Response(null, { status: 404 });
const auth = () => ({ authorization: `Bearer ${process.env.ANAM_API_KEY}` });

export async function POST() {
  if (process.env.NODE_ENV !== 'development') return notFound();
  const script = await readScript();
  // Alleen de greenscreenversie: met de gewone avatar valt er niets vrijstaand te zetten.
  const avatarId = process.env.NOVA_GREENSCREEN === 'aan' ? sessionAvatarId(true, process.env, process.env.NOVA_TIKTOK_VARIANT) : undefined;
  const voiceId = process.env.ANAM_VOICE_ID;
  if (!script) return Response.json({ error: 'Maak eerst een script.' }, { status: 409 });
  if (!process.env.ANAM_API_KEY || !avatarId || !voiceId) {
    return Response.json({ error: 'Nodig in .env.local: ANAM_API_KEY, ANAM_VOICE_ID en NOVA_GREENSCREEN=aan met een greenscreen-avatar.' }, { status: 500 });
  }
  const hash = scriptHash(script);
  const res = await fetch(API, {
    method: 'POST',
    headers: { ...auth(), 'content-type': 'application/json', 'idempotency-key': `nova-tiktok-${hash}-${avatarId.slice(0, 12)}` },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      script: spokenText(script),
      avatarId,
      voiceId,
      languageCode: 'nl',
      videoWidth: VIDEO_SIZE.staand.width,
      videoHeight: VIDEO_SIZE.staand.height,
      metadata: { project: 'nova-tiktok', scriptHash: hash },
    }),
  }).catch((err) => {
    console.error('[tiktok] avatar-video mislukt:', err);
    return null;
  });
  const data = await res?.json().catch(() => null);
  if (!res?.ok || !data?.id) {
    console.error('[tiktok] avatar-video mislukt:', res?.status, JSON.stringify(data).slice(0, 400));
    const hint = res?.status === 403 ? ' Je Anam-sleutel of abonnement heeft geen toegang tot avatar-video’s: gebruik de live-opname.' : '';
    return Response.json({ error: `Anam kon de video niet starten (${res?.status ?? 'geen verbinding'}).${hint}` }, { status: 502 });
  }
  return Response.json({ id: data.id, status: data.status });
}

export async function GET(req: Request) {
  if (process.env.NODE_ENV !== 'development') return notFound();
  const id = new URL(req.url).searchParams.get('id') ?? '';
  if (!/^[\w-]{1,80}$/.test(id)) return Response.json({ error: 'Onbekende video.' }, { status: 400 });
  const res = await fetch(`${API}/${id}`, { headers: auth(), signal: AbortSignal.timeout(15000) }).catch(() => null);
  const video = await res?.json().catch(() => null);
  if (!res?.ok || !video) return Response.json({ error: `Status niet op te halen (${res?.status ?? 'geen verbinding'}).` }, { status: 502 });
  const info = {
    status: video.status as string,
    durationSeconds: video.durationSeconds ?? null,
    // Afgekapt op de maximale duur: dan mist het einde van het script.
    truncated: video.truncated === true || video.completionReason === 'max_duration_reached',
    failure: video.failure?.message ?? null,
  };
  if (info.status !== 'completed' || !video.content?.available) return Response.json(info);

  const file = await fetch(video.content.url, { signal: AbortSignal.timeout(120000) }).catch(() => null);
  if (!file?.ok) return Response.json({ ...info, error: 'De MP4 van Anam is niet te downloaden.' }, { status: 502 });
  await writeFile(path.join(TIKTOK_DIR, 'nova-anam.mp4'), Buffer.from(await file.arrayBuffer()));
  const script = await readScript();
  if (script) await saveScript({ ...script, nova: { file: '/tiktok/nova-anam.mp4', source: 'anam-video', scriptHash: scriptHash(script) } });
  return Response.json({ ...info, file: '/tiktok/nova-anam.mp4' });
}
