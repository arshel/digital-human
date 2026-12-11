import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateJson } from './ai';
import { newBudget } from './budget';
import type { NewsArticle } from './articles';
import { PROMPT_VERSION, SYSTEM } from './prompt';
import { cleanSpoken } from './spoken';

// Eén of twee TikTok-video's met Nova: het script. Alleen server-side en alleen in de
// ontwikkelserver (app/tiktok). Het interactieve prototype gebruikt dit niet.
//
// De systeemprompt blijft SYSTEM uit lib/prompt.ts, ongewijzigd. Voor de video komt er alleen een
// tijdelijk blok achter (VIDEO_RULES) en een eigen antwoordformaat. Het script komt in
// public/tiktok/script.json: controleren en zo nodig bijwerken vóór de opname.

export const TIKTOK_DIR = path.join(process.cwd(), 'public', 'tiktok');
const SCRIPT_FILE = path.join(TIKTOK_DIR, 'script.json');
export const TIKTOK_PROMPT_VERSION = `${PROMPT_VERSION}+tiktok-1`;

export type TiktokStory = {
  id: string;
  // Kort, voor de nieuwskaart bovenin. Uit de titel, door het taalmodel ingekort.
  cardTitle: string;
  title: string;
  publisher: string;
  url: string;
  published: string;
  // Pad onder /tiktok of null. Eigen beeld: zet het bestand in public/tiktok en het pad hier.
  image: string | null;
  imageSource: string | null;
  imageCredit: string;
  // Pas op true als vaststaat dat dit beeld op TikTok mag. Zie de README, "TikTok-video".
  imageCleared: boolean;
  spoken: string;
};

export type TiktokScript = {
  createdAt: string;
  newsMode: string;
  promptVersion: string;
  model: string | null;
  opening: string;
  stories: TiktokStory[];
  closing: string;
  // De Nova-opname bij dit script (/api/tiktok/render of de live-opname). scriptHash: van welke tekst.
  nova: { file: string; source: 'anam-video' | 'live' | 'bestand'; scriptHash: string } | null;
};

// Tijdelijk, alleen voor de video. Waar dit botst met SYSTEM (vragen, één bericht, het
// antwoordformaat), geldt dit blok. SYSTEM zelf verandert niet.
const VIDEO_RULES = `Tijdelijk, alleen voor deze video
Je maakt nu de tekst voor één korte nieuwsvideo voor TikTok. Waar dit blok afwijkt van de regels hierboven, geldt dit blok. Alle andere regels blijven gelden.
- De video duurt ongeveer 60 seconden. Gebruik in totaal 135 tot 155 woorden. Spreek in een natuurlijk tempo: maak de tekst niet langer om sneller te praten.
- Begin met een korte opening van hooguit 22 woorden. Begroet de kijker, zeg dat je Nova bent, een AI-presentator, en noem in een paar woorden de drie onderwerpen.
- Behandel daarna de drie berichten hieronder één voor één, in deze volgorde. Elk deel gaat over één bericht en gebruikt alleen de brontekst van dat bericht.
- Elk deel is ongeveer 35 tot 40 woorden: wat er gebeurde, wie erbij betrokken zijn en waarom het ertoe doet. Is iets belangrijks nog onzeker, zeg dat kort. Noem de nieuwsbron één keer per bericht.
- Begin het tweede en derde deel met een korte, natuurlijke overgang, zoals "Dan het tweede bericht." of "En tot slot."
- Stel geen vragen aan de kijker en wacht niet op antwoorden. Vraag niet om te reageren, te liken of te volgen.
- Sluit af met één of twee korte, vriendelijke zinnen, zonder vraag.
- Geef per bericht ook een kaarttitel voor in beeld: hooguit 5 woorden, alleen op basis van de titel van het bericht.

Antwoordformaat voor deze video (in plaats van het formaat hierboven)
- Geef alleen één geldig JSON-object terug: {"opening":"...","berichten":[{"id":"...","kaarttitel":"...","spoken":"..."}],"afsluiting":"..."}
- Gebruik de ids van de berichten hieronder, in dezelfde volgorde.
- In "opening", "spoken" en "afsluiting" staat alleen tekst die hardop wordt uitgesproken. Geen markdown, emoji, internetadressen of regieaanwijzingen.`;

function nlDate(iso: string) {
  return new Date(iso).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', dateStyle: 'long', timeStyle: 'short' });
}

function list(title: string, items: string[]) {
  return items.length ? `${title}\n${items.map((i) => `- ${i}`).join('\n')}` : '';
}

// Dezelfde opbouw als buildPrompt in lib/prompt.ts, maar voor drie berichten.
export function buildVideoPrompt(articles: NewsArticle[]) {
  return articles
    .map((a, i) =>
      [
        `BERICHT ${i + 1}\nid: ${a.id}\nBron: ${a.publisher}\nGepubliceerd: ${nlDate(a.published)}\nTitel: ${a.title}\n\nBRONTEKST\n${a.body}`,
        list('HULPNOTITIES (door het projectteam samengevat uit de brontekst; bij verschil geldt de brontekst)\nKernfeiten:', a.keyFacts),
        list('Voorwaarden en status:', a.conditions),
        list('Onzeker of onbekend:', a.uncertainties),
      ]
        .filter(Boolean)
        .join('\n\n'),
    )
    .join('\n\n---\n\n');
}

// Het model kiest geen berichten en geen bronnen: ids, titels, bron en datum komen uit onze
// gegevens. Klopt de JSON niet (ander id, lege tekst), dan een fout: geen terugval die iets verzint.
export function parseVideoScript(text: string, articles: NewsArticle[]) {
  const parsed = JSON.parse(text);
  const opening = cleanSpoken(String(parsed.opening ?? ''));
  const closing = cleanSpoken(String(parsed.afsluiting ?? ''));
  const items: { id?: unknown; kaarttitel?: unknown; spoken?: unknown }[] = Array.isArray(parsed.berichten) ? parsed.berichten : [];
  if (!opening || !closing || items.length !== articles.length) throw new Error(`Onbruikbaar script: ${text.slice(0, 300)}`);
  const stories = articles.map((a, i) => {
    const item = items[i];
    const spoken = cleanSpoken(String(item.spoken ?? ''));
    if (item.id !== a.id || !spoken) throw new Error(`Bericht ${i + 1} klopt niet: ${JSON.stringify(item).slice(0, 200)}`);
    const cardTitle = String(item.kaarttitel ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || a.shortTitle;
    return { id: a.id, cardTitle, spoken };
  });
  return { opening, closing, stories };
}

// Met een website (NOVA_WEBSITE) verwijst Nova er in de afsluiting naar; het adres zelf staat in
// beeld op de eindkaart (SYSTEM: nooit een internetadres uitspreken).
const WEBSITE_RULE = '\n- Zeg in de afsluiting dat er meer nieuws, makkelijk uitgelegd, op de website van Nova staat. Noem het internetadres niet: dat staat in beeld.';

export async function generateVideoScript(articles: NewsArticle[]) {
  const rules = VIDEO_RULES + (process.env.NOVA_WEBSITE ? WEBSITE_RULE : '');
  // Eigen, ruimer tijdsbudget: drie berichten tegelijk duren langer dan één antwoord, en hier wacht
  // geen gebruiker op een gesprek.
  const { text, model } = await generateJson(`${SYSTEM}\n\n${rules}`, [{ role: 'user', content: buildVideoPrompt(articles) }], [], {
    budget: newBudget(90_000),
  });
  return { ...parseVideoScript(text, articles), model };
}

// De afbeelding uit de feed naast het script, zodat de pagina die zelf serveert (een canvas met
// een afbeelding van een andere site mag niet worden opgenomen) en je hem kunt vervangen.
async function saveImage(url: string | null, n: number) {
  if (!url) return null;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) }).catch(() => null);
  const type = res?.headers.get('content-type') ?? '';
  if (!res?.ok || !type.startsWith('image/')) return null;
  const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
  await writeFile(path.join(TIKTOK_DIR, `beeld-${n}.${ext}`), Buffer.from(await res.arrayBuffer()));
  return `/tiktok/beeld-${n}.${ext}`;
}

export async function prepareScript(articles: NewsArticle[], newsMode: string): Promise<TiktokScript> {
  await mkdir(TIKTOK_DIR, { recursive: true });
  const generated = await generateVideoScript(articles);
  const stories: TiktokStory[] = await Promise.all(
    articles.map(async (a, i) => ({
      id: a.id,
      cardTitle: generated.stories[i].cardTitle,
      title: a.title,
      publisher: a.publisher,
      url: a.url,
      published: a.published,
      image: await saveImage(a.image, i + 1),
      imageSource: a.image,
      imageCredit: a.publisher,
      imageCleared: false,
      spoken: generated.stories[i].spoken,
    })),
  );
  const script: TiktokScript = {
    createdAt: new Date().toISOString(),
    newsMode,
    promptVersion: TIKTOK_PROMPT_VERSION,
    model: generated.model,
    opening: generated.opening,
    stories,
    closing: generated.closing,
    nova: null,
  };
  await saveScript(script);
  return script;
}

export async function readScript(): Promise<TiktokScript | null> {
  const text = await readFile(SCRIPT_FILE, 'utf8').catch(() => null);
  return text ? JSON.parse(text) : null;
}

export async function saveScript(script: TiktokScript) {
  await mkdir(TIKTOK_DIR, { recursive: true });
  await writeFile(SCRIPT_FILE, `${JSON.stringify(script, null, 2)}\n`);
}

// Wat Nova uitspreekt, in delen. Een witregel tussen de delen geeft de stem een korte adempauze.
export function spokenText(script: Pick<TiktokScript, 'opening' | 'stories' | 'closing'>) {
  return [script.opening, ...script.stories.map((s) => s.spoken), script.closing].join('\n\n');
}

export function scriptHash(script: Pick<TiktokScript, 'opening' | 'stories' | 'closing'>) {
  return createHash('sha256').update(spokenText(script)).digest('hex').slice(0, 12);
}
