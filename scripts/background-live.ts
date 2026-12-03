import { findBackground } from '../lib/background.ts';

// Echte integratietest van het zoeken bij de NOS (lib/background.ts), met TAVILY_API_KEY uit
// .env.local. Kost Tavily-tegoed: per vraag één zoekactie (1 credit) en het ophalen van hooguit twee
// artikelen. Toont alleen titels, adressen, datums, lengtes en tijden; nooit de sleutel.
//   node --env-file=.env.local scripts/background-live.ts ["zoekvraag"]

const key = process.env.TAVILY_API_KEY;
if (!key) {
  console.error('TAVILY_API_KEY ontbreekt in .env.local');
  process.exit(1);
}
const query = process.argv[2] ?? 'begin oorlog Rusland Oekraïne';
const result = await findBackground({ zoekvraag: query, herformulering: null, actueel: false }, { key });
console.log(`zoekvraag: ${query}`);
console.log(`uitkomst: ${result.ok ? 'ok' : result.reason}`, JSON.stringify(result.timing));
if (result.ok) {
  for (const s of result.sources) {
    console.log(`- ${s.title}\n  ${s.url}\n  gepubliceerd ${s.published ?? 'onbekend'} · ${s.text.length} tekens\n  begin: ${s.text.slice(0, 160).replace(/\s+/g, ' ')}…`);
  }
}
