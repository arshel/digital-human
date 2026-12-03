import { getArticles, meta, NEWS_MODE } from '@/lib/articles';
import { after } from 'next/server';
import { aiProviderName, aiProviders, generateExplanation } from '@/lib/ai';
import { AVATAR_MODE, DEV_TOOLS } from '@/lib/config';
import { greenscreenConfig } from '@/lib/greenscreen';
import { warmCores } from '@/lib/corecache';
import { PROMPT_VERSION } from '@/lib/prompt';
import { searchEnabled } from '@/lib/background';

// Wat de pagina nodig heeft vóór "Start": de berichten (zonder brontekst), de modi en het
// stilstaande beeld van de presentator. Geen stream. Met ?voorbereiden=1 (de pagina vóór Start) zet
// deze route op de achtergrond de basisuitleg van het eerste bericht klaar (één keer per artikel-
// en promptversie), zodat Start niet op het taalmodel wacht. Zonder (de lijst verversen tijdens een
// gesprek) niet: dan is die uitleg waarschijnlijk niet nodig. Het volgende bericht zet /api/explain
// klaar tijdens het luisteren: alles tegelijk zou de minuutlimiet van Groq meteen opmaken.
export async function GET(req: Request) {
  // after(): na het versturen van dit antwoord, en de server houdt het werk vast tot het klaar is.
  // Ook voor de verversing van de NOS-feeds, als de lijst al bruikbaar was (lib/news.ts).
  const { articles, live } = await getArticles((task) => after(task));
  if (live && new URL(req.url).searchParams.get('voorbereiden') === '1') {
    // Lage voorrang (lib/modelqueue.ts); gelijktijdige aanvragen delen één generatie (lib/corecache.ts).
    after(() =>
      warmCores(articles.slice(0, 1), `${PROMPT_VERSION}/${aiProviders()[0]}`, (article, priority) =>
        generateExplanation({ article, action: 'core', previous: [], priority }),
      ),
    );
  }
  return Response.json({
    newsMode: NEWS_MODE,
    avatarMode: AVATAR_MODE,
    devTools: DEV_TOOLS,
    promptVersion: PROMPT_VERSION,
    // Welke AI-aanbieder de vragen krijgt, voor de privacytekst bij het vragenvak en in de hulp.
    aiProvider: aiProviderName(),
    // Achtergrond opzoeken bij de NOS (lib/background.ts): ook voor de privacytekst.
    backgroundSearch: searchEnabled(),
    // Het beeld en de wachtvideo van de Anam-avatar zelf (public/anam): gewone bestanden, geen
    // stream en geen kosten, met dezelfde uitsnede als de stream. Zo verspringt het beeld niet als
    // Nova na Start begint.
    poster: process.env.ANAM_POSTER_URL || '/anam/nova.webp',
    idleVideo: AVATAR_MODE === 'anam' ? process.env.ANAM_IDLE_VIDEO_URL || '/anam/nova-idle.mp4' : null,
    // Nova vrijstaand voor de nieuwsafbeelding (lib/greenscreen.ts). null: de gewone weergave.
    greenscreen: greenscreenConfig(process.env, AVATAR_MODE),
    // Zijn het demo-artikelen (feed onbereikbaar), dan geen berichten: die tonen we niet als nieuws.
    articles: live ? articles.map(meta) : [],
  });
}
