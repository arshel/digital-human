import { getArticles, NEWS_MODE } from '@/lib/articles';
import { prepareScript, readScript, scriptHash } from '@/lib/tiktok';

// Het script voor de TikTok-video (lib/tiktok.ts). Alleen in de ontwikkelserver.
// GET: het huidige script en de berichten om uit te kiezen. POST { ids }: nieuw script voor die
// drie berichten (standaard de drie van de opening), met de afbeeldingen ernaast.

const notFound = () => new Response(null, { status: 404 });

async function candidates() {
  const { articles, live } = await getArticles();
  return live ? articles.filter((a) => a.region === 'nl').slice(0, 12) : [];
}

export async function GET() {
  if (process.env.NODE_ENV !== 'development') return notFound();
  const [script, list] = await Promise.all([readScript(), candidates()]);
  return Response.json({
    newsMode: NEWS_MODE,
    script,
    // Is de Nova-opname gemaakt van een eerdere versie van de tekst?
    novaStale: !!script?.nova && script.nova.scriptHash !== scriptHash(script),
    candidates: list.map((a) => ({ id: a.id, title: a.title, publisher: a.publisher, published: a.published, image: a.image })),
  });
}

export async function POST(req: Request) {
  if (process.env.NODE_ENV !== 'development') return notFound();
  const body = (await req.json().catch(() => ({}))) as { ids?: unknown };
  const list = await candidates();
  const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
  const chosen = ids.length ? ids.flatMap((id) => list.filter((a) => a.id === id)) : list.slice(0, 3);
  if (chosen.length !== 3) return Response.json({ error: 'Kies precies drie berichten.' }, { status: 400 });
  try {
    return Response.json({ script: await prepareScript(chosen, NEWS_MODE) });
  } catch (err) {
    console.error('[tiktok] script mislukt:', err);
    return Response.json({ error: 'Het taalmodel gaf geen bruikbaar script. Probeer opnieuw.' }, { status: 502 });
  }
}
