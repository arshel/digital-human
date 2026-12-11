import { directorNotes } from '@/lib/direction';
import { sessionAvatarId, VIDEO_SIZE } from '@/lib/greenscreen';

// Terugval voor de TikTok-video als avatar-video's niet beschikbaar zijn: een gewone Anam-sessie,
// zoals /api/anam/session, maar altijd de greenscreenversie en staand (768x1152). De pagina neemt
// de stream op terwijl Nova het script uitspreekt. Kost Anam-minuten. Alleen in de ontwikkelserver.
export async function POST() {
  if (process.env.NODE_ENV !== 'development') return new Response(null, { status: 404 });
  const key = process.env.ANAM_API_KEY;
  const avatarId = process.env.NOVA_GREENSCREEN === 'aan' ? sessionAvatarId(true, process.env, process.env.NOVA_TIKTOK_VARIANT) : undefined;
  const voiceId = process.env.ANAM_VOICE_ID;
  if (!key || !avatarId || !voiceId) {
    return Response.json({ error: 'Nodig in .env.local: ANAM_API_KEY, ANAM_VOICE_ID en NOVA_GREENSCREEN=aan met een greenscreen-avatar.' }, { status: 500 });
  }
  const res = await fetch('https://api.anam.ai/v1/auth/session-token', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      personaConfig: { name: 'Nova', avatarId, voiceId, llmId: 'CUSTOMER_CLIENT_V1', languageCode: 'nl', maxSessionLengthSeconds: 300, directorNotes: directorNotes(process.env) },
      sessionOptions: { videoWidth: VIDEO_SIZE.staand.width, videoHeight: VIDEO_SIZE.staand.height },
    }),
  }).catch(() => null);
  if (!res?.ok) {
    if (res) console.error('[tiktok] sessie-token mislukt:', res.status, (await res.text()).slice(0, 300));
    return Response.json({ error: 'De avatar kan nu niet starten.' }, { status: 502 });
  }
  const { sessionToken } = await res.json();
  return Response.json({ sessionToken });
}
