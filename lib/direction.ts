// Regie voor het gezicht van Nova (Anam Director Notes, docs: anam.ai/docs/personas/director-notes).
// Nova is een zakelijke nieuwsverteller: neutraal en rustig, ook bij gewoon nieuws. Niet verdrietig
// of dramatisch, en niet lachend. Zonder regie glimlacht ze, net als op de bronfoto's.
//
// Werkt alleen met een Cara 4-avatar; alle avatars van Nova zijn dat (activeVersion cara-4,
// opgevraagd op 8 december 2026). Bij een oudere avatar laat Anam het veld stil weg.
//
// Alleen het beeld: de stem (Eleven Flash v2.5) en het spreektempo blijven zoals ze zijn. Een sterk
// lachende bronfoto is hiermee niet betrouwbaar recht te zetten; dan een neutrale foto maken.
//
// Bij ernstig nieuws (armoede, dakloosheid, geweld, ziekte, overlijden) is neutraal niet genoeg:
// in een test van 9 december 2026 keek Nova bij een bericht over daklozen nog blij. Dan gaat deze
// cue vóór de tekst die Anam uitspreekt. Anam haalt hem zelf uit het transcript, en de ondertiteling
// komt uit onze eigen zinnen, dus hij is nergens te zien of te horen. Na het fragment gaat Nova
// terug naar de neutrale regie. Of het bericht ernstig is, zegt het taalmodel in hetzelfde antwoord
// ("toon" in lib/prompt.ts): geen extra aanroep.
export const SERIOUS_CUE = '[concerned]';

// Geen afhankelijkheden: ook bruikbaar in de tests.

const SPEAKING =
  'Present the news calmly and professionally. Keep a neutral facial expression, with restrained movements. Avoid smiling or appearing amused.';

// Luisteren, wachten op een antwoord en pauzes.
const IDLING =
  'Wait calmly and attentively with a neutral facial expression. Keep the mouth relaxed and closed. Do not smile. Minimal movement: only natural blinking and slight breathing.';

// 0 tot 1: hoe sterk Nova de regie volgt, en hoeveel ze beweegt. Anam raadt 0,5 aan als begin;
// lager is terughoudender. Te testen met ANAM_EXPRESSIVITY, zonder de code te veranderen.
const EXPRESSIVITY = 0.4;

export function directorNotes(env: Record<string, string | undefined> = {}) {
  const set = Number(env.ANAM_EXPRESSIVITY);
  const expressivity = env.ANAM_EXPRESSIVITY?.trim() && set >= 0 && set <= 1 ? set : EXPRESSIVITY;
  return { customStylePrompt: SPEAKING, customIdlingStylePrompt: IDLING, expressivity };
}
