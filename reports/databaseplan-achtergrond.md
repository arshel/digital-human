# Databaseplan: achtergrond bij de NOS bewaren (voor later)

17 november 2026. Status: **alleen een plan**. Er is niets gebouwd: geen database, geen migraties en geen Supabase-dependency.

## Waarom

Nu leven opgehaalde NOS-artikelen alleen in het lopende gesprek ([lib/background.ts](../lib/background.ts)). De pagina stuurt ze, ondertekend door de server, bij de volgende vraag terug. Dat werkt zonder opslag, maar heeft vier nadelen:

- Twee bezoekers die dezelfde achtergrondvraag stellen, kosten elk een zoekactie plus het ophalen van de artikelen.
- Na een refresh of een nieuwe sessie is alles weg.
- We weten niet welke artikelen vaak gebruikt worden, of hoe oud ze zijn.
- Een gewijzigd NOS-artikel (correctie, update) merken we niet op.

Een database lost dat op. De gesprekken van gebruikers blijven daarbij buiten de opslag.

## Uitgangspunten

- **Geen gebruikersdata.** We bewaren geen vragen, geen antwoorden en geen sessie- of IP-gegevens. Wel bewaren we wat publiek is: NOS-artikelen, en zoekopdrachten in genormaliseerde vorm (zie hieronder).
- **Zoekopdrachten zijn afgeleid van vragen.** Daarom bewaren we de zoekopdracht alleen als hash plus genormaliseerde tekst, kort, en verwijderen we die na de bewaartermijn. Wil het team ook dat niet, dan alleen de hash: dan werkt hergebruik nog, maar is het niet te inspecteren.
- **De handtekening blijft.** Ook met een database gaat de broninhoud via de server naar het model, en niet via de browser. De pagina krijgt dan alleen id's van bronnen.
- **De database is een versneller, geen voorwaarde.** Valt Supabase weg, dan zoekt Nova zoals nu.

## Tabellen (PostgreSQL / Supabase)

### `nos_articles`: één rij per NOS-artikel

| kolom | type | uitleg |
| --- | --- | --- |
| `id` | `uuid` pk | |
| `url` | `text` unique | genormaliseerd: https, zonder `#` en zonder trackingparameters |
| `nos_id` | `text` | het nummer uit `/artikel/2418536-…` |
| `title` | `text` | |
| `published_at` | `timestamptz` null | alleen als bekend, nooit geraden |
| `modified_at` | `timestamptz` null | idem; later uit JSON-LD `dateModified` van de pagina |
| `content` | `text` | de opgeschoonde tekst van het hele artikel (niet alleen fragmenten), zodat we per vraag nieuwe passages kunnen kiezen |
| `content_hash` | `text` | sha-256 van `content`, om wijzigingen te zien |
| `fetched_at` | `timestamptz` | laatste geslaagde ophaling |
| `check_after` | `timestamptz` | wanneer opnieuw controleren (zie hercontrole) |
| `status` | `text` | `ok`, `gone` (404/410), `not_article` (bleek geen redactioneel artikel) |
| `fail_count` | `int` | mislukte ophalingen op rij |

Indexen: `url` (unique), `check_after` (voor de hercontrole), `published_at`.

### `nos_article_versions`: eerdere versies (optioneel, fase 3)

`article_id`, `content_hash`, `content`, `fetched_at`. Een rij komt erbij als `content_hash` verandert. Zo is achteraf na te gaan waarop een antwoord gebaseerd was, net als `articleVersion` voor de RSS-berichten.

### `search_queries`: zoekopdrachten en hun resultaat

| kolom | type | uitleg |
| --- | --- | --- |
| `id` | `uuid` pk | |
| `query_hash` | `text` | sha-256 van de genormaliseerde zoekopdracht plus `actueel` |
| `query_norm` | `text` null | kleine letters, zonder leestekens, woorden gesorteerd; mag leeg blijven (zie uitgangspunten) |
| `actueel` | `boolean` | nieuws van de afgelopen maand, of achtergrond zonder datumfilter |
| `searched_at` | `timestamptz` | |
| `expires_at` | `timestamptz` | zie bewaartermijnen |
| `outcome` | `text` | `ok`, `geen` |

Unique op (`query_hash`, `actueel`). Mislukte zoekacties (timeout, limiet) slaan we niet op: die moeten gewoon opnieuw.

### `search_results`: welke artikelen een zoekopdracht gaf

`query_id` → `search_queries`, `article_id` → `nos_articles`, `rank`, `score`. Primary key (`query_id`, `article_id`).

### Geen tabel voor gesprekken

Bewust niet. Wat een gebruiker vroeg en welke bronnen daarbij hoorden, blijft in de pagina, zoals nu.

## Bewaartermijnen

| wat | termijn | waarom |
| --- | --- | --- |
| zoekopdracht, achtergrond (`actueel = false`) | 30 dagen | geschiedenis verandert weinig, en dit scheelt de meeste zoekacties |
| zoekopdracht, actueel (`actueel = true`) | 2 uur | nieuwe ontwikkelingen moeten nieuw zijn |
| zoekopdracht zonder resultaat (`geen`) | 1 dag | de NOS kan intussen iets publiceren |
| artikeltekst (`nos_articles.content`) | 90 dagen na het laatste gebruik | daarna verwijderen; de metadata (url, titel, datums) mag blijven |
| artikelversies | 1 jaar | voor verantwoording achteraf; kan korter als het team dat wil |
| artikelen met status `gone` | tekst meteen weg | een verwijderd NOS-artikel gebruiken we niet meer |

Opruimen: een dagelijkse taak (Supabase `pg_cron`, of een Vercel Cron Job die een beveiligde route aanroept) verwijdert verlopen rijen.

Juridisch: we bewaren hier NOS-teksten. Laat vóór fase 2 checken of dat binnen het gebruik van NOS-content valt, bijvoorbeeld als tijdelijke cache voor een onderzoeksprototype.

## Hercontrole van verouderde informatie

`check_after` hangt af van de leeftijd van het artikel:

- **Jonger dan 2 dagen:** na 1 uur. Liveblogs en net verschenen artikelen veranderen nog.
- **Jonger dan 30 dagen:** na 1 dag.
- **Ouder:** na 30 dagen.

Is een artikel bij gebruik over `check_after` heen, dan gebruikt Nova de bewaarde tekst meteen, zodat er geen extra wachttijd is. Na het antwoord haalt de server het artikel opnieuw op (`after()` in de route, zoals nu de basisuitleg wordt klaargezet). Komt er een andere `content_hash` uit, dan volgt een nieuwe versie. Bij 404/410 wordt de status `gone`. Na 3 mislukte pogingen op rij volgt geen hercontrole meer tot het artikel weer gevonden wordt.

Liveblogs (`/liveblog/`) controleren we altijd opnieuw voordat ze voor een actuele vraag worden gebruikt.

## Koppeling met de zoekfunctie

`findBackground` in [lib/background.ts](../lib/background.ts) krijgt een optionele opslaglaag, met dezelfde vorm als de andere afhankelijkheden (zoals de nep-Tavily in de tests):

```
store?: {
  findQuery(hash, actueel): Promise<{ outcome; articles: StoredArticle[] } | null>
  saveQuery(hash, actueel, outcome, articleIds): Promise<void>
  findArticles(urls): Promise<StoredArticle[]>
  saveArticle(article): Promise<StoredArticle>
}
```

De volgorde per vraag:

1. Zoek de zoekopdracht op in `search_queries`. Gevonden en niet verlopen? Sla het zoeken over.
2. Anders: Tavily Search, zoals nu, met dezelfde controle op domein en artikel. Sla de zoekopdracht en de resultaten op.
3. Kijk welke artikelen al in `nos_articles` staan. Alleen de ontbrekende haal je op met Tavily Extract. Die staan dan zonder `query` volledig in de database.
4. Kies de passages per vraag lokaal uit de bewaarde tekst. Tavily Extract hoeft dan niet per vraag opnieuw. Een eenvoudige woordmatch is genoeg om mee te beginnen; embeddings (pgvector) pas als dat te zwak blijkt.
5. Daarna verandert er niets: dezelfde bronnen naar het model, dezelfde bronverwijzingen.

De pagina krijgt dan alleen id's van `nos_articles` terug in plaats van ondertekende tekst. De server haalt de tekst zelf op. De aanvraag wordt daardoor kleiner, en de handtekening is alleen nog nodig voor de id's (of helemaal niet, als id's niet te raden zijn).

Metingen erbij in de testlog (`logs/answers.jsonl`): `cache: query-hit | article-hit | miss`, zodat zichtbaar wordt hoeveel zoekacties de database bespaart. Snelheidswinst claimen we pas na meting.

## Implementatiestappen

1. **Afspraken.** Bevestig de bewaartermijnen en of `query_norm` bewaard mag worden. Laat het NOS-gebruik checken.
2. **Supabase-project** in de EU-regio (Frankfurt), apart voor test en productie. Service-role-sleutel alleen op de server (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` in Vercel). Row Level Security aan, zonder publieke policies: alleen de server leest en schrijft.
3. **Migraties** voor de tabellen hierboven in `supabase/migrations/`. Pas in deze stap, niet eerder.
4. **Opslaglaag** `lib/background-store.ts` met de interface hierboven. Een nep-versie in de tests (zoals de nep-Tavily nu) en een Supabase-versie.
5. **`findBackground` uitbreiden** met de optionele `store`. Zonder `store` blijft alles zoals het is. Tests voor: query-hit, article-hit, verlopen zoekopdracht, actueel na 2 uur, en een database die niet bereikbaar is (dan gewoon zoeken).
6. **Hercontrole** in `after()`, met een test voor een gewijzigde hash en voor een 404.
7. **Opruimtaak** (cron) met een test op de termijnen.
8. **Meten** in een kleine test (vaste set vragen, twee keer gesteld): zoekacties, extracties en tijd tot het antwoord, met en zonder database.
9. **Pagina**: bron-id's in plaats van ondertekende tekst (aparte stap, na 8).

## Wat we bewust niet doen

- Geen Redis, SQLite of losse vectordatabase. Is semantisch zoeken later nodig, dan pgvector in dezelfde Postgres.
- Geen opslag van gesprekken, vragen of antwoorden.
- Geen eigen crawler van nos.nl: alleen artikelen die bij een echte vraag gevonden zijn.
