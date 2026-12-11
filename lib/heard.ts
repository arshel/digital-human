// Berichten die je al gehoord hebt, zodat Nova na het verversen van de pagina niet opnieuw met
// hetzelfde bericht begint. Alleen in deze browser (localStorage) en alleen de id's. De pagina
// geeft ze mee aan /api/news, zodat de server de basisuitleg van het juiste bericht klaarzet.
//
// Alleen bij live nieuws: in de testselectie krijgt elke deelnemer dezelfde berichten.
//
// Geen browser- of serverafhankelijkheden: ook bruikbaar in app/page.tsx en de tests.

export const HEARD_KEY = 'nova-gehoord';
const MAX_HEARD = 50;
const ID = /^[a-z0-9-]{1,60}$/i;

// Uit de opslag of de adresbalk: alleen geldige id's, de nieuwste achteraan.
export function parseHeard(raw: string | null | undefined): string[] {
  return (raw ?? '').split(',').filter((id) => ID.test(id)).slice(-MAX_HEARD);
}

// Een bericht erbij (of naar achteren als het er al in stond); de oudste gaan eruit.
export function addHeard(heard: string[], id: string): string[] {
  if (!ID.test(id)) return heard;
  return [...heard.filter((h) => h !== id), id].slice(-MAX_HEARD);
}

// Waar Nova begint: het eerste Nederlandse bericht dat je nog niet hoorde. Alles al gehoord (of
// geen Nederlands nieuws), dan gewoon het eerste.
export function firstUnheard(articles: { id: string; region?: string }[], heard: string[]): number {
  const found = articles.findIndex((a) => a.region !== 'buitenland' && !heard.includes(a.id));
  return found >= 0 ? found : 0;
}
