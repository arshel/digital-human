# Nova — digitale nieuwsverteller (prototype)

Webprototype voor de minor Digital Humans: een AI-presentator die nieuws uitlegt aan laaggeletterde jongvolwassenen van 18 tot en met 24 jaar. Doel van het prototype: testen of deze groep nieuws beter begrijpt. Na de uitleg moet iemand kunnen vertellen wat er is gebeurd, wie erbij betrokken zijn, waarom het belangrijk is en wat nog onzeker is.

De pagina opent direct op de presentator, met de titel van het eerste bericht, het label "AI-presentator" en één knop: **Start**. Pas daarna starten geluid, het taalmodel en (in de echte modus) de Anam-stream. Nova vertelt kort de kern en stopt. Daarna kiest de gebruiker zelf: **Leg makkelijker uit**, **Wat betekent dit?**, **Vertel meer**, **Nog een keer**, **Stel een vraag** (typen of inspreken) of **Volgend bericht**, plus **Pauze/Verder** en **Ondertiteling aan/uit**. Geen account.

Terug naar de versie van vóór dit prototype (LiveAvatar + browserstem): `git checkout voor-did-prototype`. De D-ID-versie staat in commit `6bcb8b7`.

## Starten

```bash
npm install
cp .env.example .env.local     # vul GROQ_API_KEY in (en voor Anam: zie hieronder)
npm run dev                    # http://localhost:3000
```

Standaard draait de **ontwikkelmodus** (`AVATAR_MODE=simulated`): Anam wordt niet aangeroepen, de antwoordtekst staat in beeld, en een gele balk meldt dat de avatar gesimuleerd is. Heeft de browser een Nederlandse stem, dan leest die voor.

### Echte Anam-stream

1. Zet `ANAM_API_KEY` in `.env.local` (lab.anam.ai → API keys).
2. Zet `ANAM_AVATAR_ID` (de avatar "Nova (foto)", gemaakt van de foto via `POST /v1/avatars`) en `ANAM_VOICE_ID` (de Nederlandse stem "Peter").
3. Zet `AVATAR_MODE=anam` en herstart `npm run dev`.

Het beeld en de wachtvideo vóór Start staan in `public/anam/`: gewone bestanden van dezelfde avatar, zodat het beeld bij Start niet verspringt. Een andere avatar: vervang die twee bestanden (of zet `ANAM_POSTER_URL` en `ANAM_IDLE_VIDEO_URL`). Alle variabelen staan met uitleg in [.env.example](.env.example).

### Achtergrond bij de NOS (optioneel)

Vraagt iemand iets als "Hoe is die oorlog begonnen?" en staat het antwoord niet in het bericht, dan zoekt Nova eerdere artikelen op nos.nl op ([lib/background.ts](lib/background.ts)): Tavily Search (alleen `nos.nl`, `search_depth: fast`, 3 resultaten), daarna de tekst van hooguit twee artikelen met Tavily Extract. Nova antwoordt uit fragmenten van die artikelen en toont ze met link en datum onder het antwoord en in het Bron-paneel. Er komt geen extra taalmodelaanroep bij: de beslissing die er per vraag al was, kiest ook "achtergrond" en maakt de zoekvraag.

1. Maak een sleutel op app.tavily.com (begint met `tvly-`).
2. Zet `TAVILY_API_KEY` in `.env.local`. Op Vercel: Project → Settings → Environment Variables (Production en Preview), daarna opnieuw deployen.
3. Live controleren (kost een paar credits): `node --env-file=.env.local scripts/background-live.ts "begin oorlog Rusland Oekraïne"`.

Zonder sleutel werkt Nova zoals voorheen. Opgehaalde bronnen blijven alleen in het lopende gesprek (ondertekend door de server, geen database); na een refresh zoekt Nova opnieuw. Plan voor opslag later: [reports/databaseplan-achtergrond.md](reports/databaseplan-achtergrond.md).

### Tests

```bash
npm test          # met nagemaakte Anam-SDK en microfoon: geen sessie, geen kosten
npm run typecheck
```

## Structuur

```
data/test-articles.json        vaste testselectie: 3 NOS-berichten, brontekst + hulpnotities
lib/articles.ts                berichten per modus (test of live), artikelversie (hash)
lib/news.ts, lib/feeds.ts      NOS Binnenland en Politiek (plus Buitenland voor vragen) voor NEWS_MODE=live (1 min cache)
lib/newscache.ts               nieuwslijst meteen teruggeven, verversen op de achtergrond (max 30 min oud)
lib/prompt.ts                  systeemprompt, PROMPT_VERSION, opdracht per knop
lib/ai.ts                      generateExplanation(): Groq, Mistral of Gemini, of de terugval
lib/groq.ts, lib/mistral.ts    taalmodellen via de chat-API in OpenAI-vorm (lib/openai-chat.ts)
lib/gemini.ts                  Gemini (REST, modellenlijst), als reserve
lib/corecache.ts               basisuitleg vooraf klaarzetten, met lage voorrang
lib/modelqueue.ts              wachtrij voor het taalmodel: gebruikers voor voorbereiding (per serverproces)
lib/cooldown.ts, lib/budget.ts model in de wacht na een 429/503; één deadline per vraag
scripts/latency-sim.ts         vergelijking van de planning met nepvertragingen (geen echte aanroepen)
lib/fallback.ts                regelgebaseerde terugval: alleen zinnen uit de bron
lib/spoken.ts                  gesproken tekst schoonmaken, zinnen splitsen
lib/validate.ts                validatie van /api/explain
lib/testlog.ts                 logs/answers.jsonl (metadata, geen gespreksinhoud)
app/api/news                   berichten (zonder brontekst), modi, beeld vóór Start
app/api/explain                uitleg bij één bericht en één knop
app/api/anam/session           kortlevend Anam-token, pas na Start
app/api/timing                 metingen per klik: serverlog en logs/timing.jsonl (lib/timinglog.ts; productie standaard uit)
app/page.tsx                   state, bediening, panelen, ontwikkelpaneel
components/presenter/          gesimuleerde en Anam-presentator achter één interface
public/anam/                   beeld en wachtvideo van de avatar
tests/                         node --test
app/tiktok, app/api/tiktok     tijdelijke opnamepagina voor TikTok-video's (alleen npm run dev)
lib/tiktok.ts, components/tiktok/  script, timing op de stem en opmaak van de video
```

## Hoe een antwoord ontstaat

1. De pagina vraagt `/api/news`: titels, bron, datum en versie van de berichten. Geen brontekst, geen stream.
2. Na **Start** (of een knop, of een ingesproken vraag) stuurt de pagina `articleId`, `action` (`core`, `simpler`, `meaning`, `personal`, `more`, `question`), eventueel de vraag, en de laatste uitleg bij **dit** bericht naar `/api/explain`.
3. De server zoekt het bericht op in de eigen gegevens. Het model kiest niet welk bericht het is, en bron, datum en link komen nooit uit het model.
4. Het taalmodel (Qwen via Groq; Mistral of Gemini als reserve) krijgt de systeemprompt, de brontekst, de hulpnotities en de opdracht voor die knop, en geeft `{"spoken": "..."}` terug. De server haalt markdown, URL's, emoji en regieaanwijzingen weg.
5. De pagina laat de presentator die tekst letterlijk uitspreken en toont dezelfde tekst als ondertiteling.

**Nova vrijstaand** (lib/greenscreen.ts, standaard uit): de nieuwsafbeelding vult het presentatorvak en Nova staat ervoor, zoals bij het journaal. Daarvoor is een greenscreenversie van Nova nodig; de browser maakt het groen doorzichtig in een WebGL-canvas (components/presenter/greenscreen.ts, naar het voorbeeld van Anam). Positie en grootte stel je in voor computer en telefoon. Werkt WebGL niet, dan vraagt de pagina de gewone Anam-avatar en blijft alles zoals nu. Testen zonder Anam: `npm run dev` en open `/greenscreen-test`.

**Een vraag** (lib/questions.ts): eerst één beslissing. Een taalmodel kiest uit een vaste lijst: over dit bericht, een begrip, een ander bericht (id), een overzicht (Nederland of buitenland, met tijdvak of dag), geen nieuws (onderwerp) of onzeker. De code controleert die JSON streng en doet de rest: welk bericht, welke berichten in een overzicht, welke datum. Een ander bericht: Nova antwoordt uit dát bericht ("Dat gaat over een ander bericht van vandaag.") en de pagina gaat ernaartoe. Geen nieuws: "Ik heb vandaag geen nieuws over Gaza." Dat zegt Nova alleen als het onderwerp ook nergens in de berichten staat. Bij twijfel of een fout antwoordt Nova uit het bericht in beeld. De beslissing gebruikt een ander Groq-model (`CLASSIFY_MODELS`, standaard gpt-oss-120b) dan het antwoord, zodat ze de minuutlimiet niet delen. Een vraag kost zo twee modelaanroepen. Waarom zo: [de review van 4 november 2026](reports/nova-vragen-review-2026-11-04.md). Meten: [evaluation/README.md](evaluation/README.md).

**Volgend bericht** stopt de lopende uitleg, breekt een lopende aanvraag af, wist de context van het vorige bericht en negeert een antwoord dat te laat binnenkomt. Snel dubbelklikken geeft één aanvraag. **Nog een keer** maakt geen nieuwe aanvraag.

### Inhoud vervangen

De testberichten staan in [data/test-articles.json](data/test-articles.json): id, korte titel, oorspronkelijke titel, uitgever, URL, publicatie- en updatedatum, ophaaldatum, brontekst, en hulpnotities (kernfeiten, voorwaarden, onzekerheden). Vervang of voeg toe met dezelfde velden. De artikelversie rekent de server zelf uit. Een test controleert dat elk getal in de hulpnotities ook in de brontekst staat. Met `NEWS_MODE=live` gebruikt Nova het Nederlandse nieuws van vandaag: de NOS-feeds Binnenland en Politiek (zonder hulpnotities). Overzichten van meerdere onderwerpen ("30/10 in Nieuwsuur: …", de Wekdienst) en podcasts vallen af; Economie staat uit. Buitenland wordt gelezen, maar alleen voor vragen: niet in de opening of de lijst (`NEWS_FOREIGN_FEEDS=uit` zet het uit). Andere feeds: `NEWS_FEEDS`. `NEWS_MODE=eval` gebruikt de vier vaste, verzonnen berichten uit [evaluation/context.nl.json](evaluation/context.nl.json), om de vragenset af te spelen.

### Testlog

`logs/answers.jsonl` bewaart per antwoord: request-id, bericht, artikelversie, promptversie, knop, `ai` of `fallback`, model, aantal woorden en gemiddelde woorden per zin. Bewust niet: de vraag van de gebruiker of de tekst van het antwoord. Het staat in `.gitignore`. Op Vercel kan niets naar schijf: daar is er geen testlog.

## Anam: wat de integratie wel en niet kan

Gecontroleerd in oktober 2026, in anam.ai/docs en in de typen van `@anam-ai/js-sdk` (vastgezet op 4.29.1), en in een live proef:

- **Alleen onze tekst.** De persona wordt per sessie samengesteld op de server (`/api/anam/session`): ons gezicht, een Nederlandse stem en **geen taalmodel van Anam** (`llmId: CUSTOMER_CLIENT_V1`, "Disable LLM"). Nova zegt alleen wat onze server schrijft, via een talk-stream. Een persona uit Anam Lab wordt niet gebruikt.
- **Sleutels.** `ANAM_API_KEY` blijft op de server. De browser krijgt na Start alleen een kortlevend sessietoken.
- **Avatar en stem.** Avatar "Nova (foto)", gemaakt van de foto met het model Cara 4. Stem "Peter – Dutch e-learning narrator" (ElevenLabs, via Anam), de enige Nederlandse stem die we in de catalogus vonden.
- **Snelheid.** In de live proef: verbonden in 0,6 tot 1,5 s, Nova hoorbaar 2,1 s na Start en 1,3 s na een knop (waarvan ongeveer 0,7 s tekst). Bij D-ID was dat 11 tot 16 s.
- **Fragmenten.** Elk fragment krijgt een eigen correlationId. Anam stuurt die terug in de transcriptgebeurtenissen, verpakt als `external::<id>::…`. Zo is een laat event van een oud fragment zeker te herkennen. Komt er geen id mee, dan hoort het eerste nieuwe Anam-bericht bij het fragment.
- **Pauze.** Echt: `interruptPersona()` stopt meteen, en **Verder** spreekt de rest uit vanaf de zin waar Nova was.
- **Ondertiteling.** De zin in beeld volgt wat Anam al heeft uitgesproken (het transcript van de persona). In de live proef liep dat goed gelijk met de stem.
- **Vraag inspreken.** De SDK krijgt een eigen, stille geluidsstroom en vraagt dan zelf nooit om de microfoon. Pas als de gebruiker op **Spreek je vraag in** tikt, vraagt de browser toestemming en sluiten we de microfoon op die stroom aan, tot Anam het einde van de vraag meldt (of na 20 seconden, of bij nog een tik). Daarna gaat de microfoon helemaal uit. Anam maakt van de stem tekst; die tekst gaat als gewone vraag naar onze server. Wij bewaren de stem en de vraag niet.
- **Beeld vóór Start.** Het stilstaande beeld en de wachtvideo van dezelfde avatar, met dezelfde uitsnede als de stream. Bij het eerste echte beeld van Anam vloeit de wachtvideo in 0,45 s over in het live beeld, zonder harde wissel. Een klein verschil blijft: de wachtvideo is een scherp bestand, het live beeld een gecomprimeerde WebRTC-stream (Anam heeft geen instelling voor kwaliteit of resolutie). De log toont de resolutie van de stream (`[timing r1] … eerste transcript … (BxH)`). Onder 60rem heeft het beeldvak een vaste maat (`app/stage-stable.css`), zodat Nova niet krimpt of verschuift als na Start tekst verschijnt.
- **Opruimen.** De verbinding sluit bij het verlaten van de pagina, bij een verborgen tabblad en na 2 minuten stilstand. Die timer loopt alleen als Nova klaar of gepauzeerd is, nooit tijdens genereren, verbinden, spreken of luisteren. Een sessie duurt hooguit 15 minuten. Een verbinding die nog wordt opgebouwd als er wordt afgesloten, gaat meteen dicht zodra hij klaar is.
- **Metingen.** Per klik één regel `[timing r1]` in de serverlog en in `logs/timing.jsonl`, met het cyclusnummer van de pagina en de `requestId` van het antwoord. In de regel staan:
  - de cachestatus (`ready`, `pending` of `miss`) en elke modelpoging;
  - tekst binnen;
  - bij een nieuwe verbinding: de tokenaanvraag (begin en einde), de sessiestart van de SDK, `SESSION_READY`, `CONNECTION_ESTABLISHED` (WebRTC) en `VIDEO_PLAY_STARTED` (eerste beeld);
  - tekst verstuurd en het eerste transcriptstuk;
  - waarom een verbinding dicht ging.

  Elke stap staat er, met `null` als die ontbrak. Het eerste transcriptstuk is het begin van spreken volgens Anam, geen gemeten geluid; `audio` is apart en wordt nu niet gemeten. Alleen gevalideerde getallen en codes (`lib/timinglog.ts`), nooit tekst. In productie staat opslaan uit; aan met `NOVA_TIMING_LOG=aan`.

### Kosten

Anam rekent per minuut sessie. In de ontwikkelmodus wordt Anam niet aangeroepen; de echte stream start pas na **Start**. Een openbare deployment kan door iedereen met de link minuten verbruiken: zet er bescherming op (Vercel Authentication) of houd de link voor jezelf.

## TikTok-video (tijdelijk)

Voor één of twee video's voor sociale media: Nova presenteert drie berichten in ongeveer 60 seconden, verticaal (1080 × 1920, MP4). Alleen in de ontwikkelserver: `npm run dev` en open **/tiktok**. Het interactieve prototype op `/` verandert niet; de systeemprompt ook niet.

**Nodig in `.env.local`:** een taalmodelsleutel (zoals voor het prototype), `ANAM_API_KEY`, `ANAM_VOICE_ID`, en `NOVA_GREENSCREEN=aan` met een greenscreen-avatar (`ANAM_GREENSCREEN_AVATAR_ID` of `NOVA_GREENSCREEN_VARIANTS`; kies er een met `NOVA_TIKTOK_VARIANT=colbert-frontaal`). Voor het nieuws van vandaag: `NEWS_MODE=live`. Daarnaast [FFmpeg](https://ffmpeg.org) op je computer (`brew install ffmpeg`, `winget install ffmpeg`), en Chrome.

**Zo maak je een video**

1. **Berichten en script.** Vink drie berichten aan (standaard de drie van de opening) en klik **Script maken**. Het script komt van hetzelfde taalmodel met dezelfde `SYSTEM`-prompt; alleen voor de video komt er een tijdelijk blok achter (`VIDEO_RULES` in [lib/tiktok.ts](lib/tiktok.ts)): eerst een kort overzicht, dan elk bericht apart, geen vragen aan de kijker, ongeveer 60 seconden, een korte afsluiting. Titels, bron, datum en link komen uit onze gegevens, niet uit het model. Controleer de tekst op de pagina. Aanpassen: bewerk `public/tiktok/script.json` en klik **Vernieuwen**.
2. **Nova opnemen.** **Anam maakt de video** laat Anam zelf een MP4 maken van Nova die het script uitspreekt (Avatar Videos API: dezelfde avatar en stem, greenscreen, staand 768 × 1152). Dat is de eerste keus: geen browseropname, geen haperende verbinding. Geeft Anam een 403 (je abonnement of sleutel heeft geen avatar-video's), gebruik dan **Live opnemen (terugval)**: een gewone Anam-sessie met de bestaande `AnamPresenter`, waarvan de pagina het beeld en geluid opneemt. Met **Eigen bestand** kun je ook een greenscreenopname van Nova gebruiken die je al hebt. Beide Anam-knoppen kosten Anam-tegoed; nog een keer klikken met dezelfde tekst start bij **Anam maakt de video** geen tweede video.
3. **Video.** De pagina meet op de audio van de opname wanneer elke zin begint (de stem pauzeert na elke zin). Daarop lopen de ondertiteling, de actieve nieuwskaart en de wissel van de afbeelding. **Afspelen** toont het resultaat. **Exporteren als MP4** speelt het één keer af en neemt het beeld op; laat dat tabblad in beeld. De MP4 staat daarna in `tiktok-export/` (H.264/AAC, 1080 × 1920, 30 fps). De ruwe opname staat ernaast.

**Beeldrechten.** De afbeeldingen komen uit de NOS-feed. Die zijn meestal van persbureaus (ANP, Reuters) en mogen niet zomaar op TikTok. Vervang ze daarom door beeld dat wel mag (eigen foto's, of rechtenvrij beeld zoals Pexels of Unsplash). Zet het bestand in `public/tiktok/`, zet het pad in `image`, de maker in `imageCredit` en `imageCleared` op `true`. De pagina waarschuwt zolang dat niet zo is. Gebruik geen afbeelding van een andere site (`https://…`): dan blokkeert de browser de opname.

**Opmaak.** Naar de ontwerpafbeelding van het team; de beelden tekent [components/tiktok/frame.ts](components/tiktok/frame.ts) in een canvas. Bovenin staan "Nova" en het label "Jouw AI-nieuwspresentator" (altijd in beeld) en drie fotokaarten; de actieve kaart krijgt een gloeiende rand. Daaronder de nieuwsfoto, groot en over de volle breedte in 16:9, zodat er niets van afvalt. Nova staat er linksvoor, vrijstaand via de bestaande greenscreen-renderer. Onderin "Nova legt het uit", de ondertiteling in grote witte letters met een lichtblauwe streep, en bron en datum. Bij de afsluiting verschijnt een eindkaart met de website (`NOVA_WEBSITE`). Is die ingesteld, dan verwijst Nova er in een nieuw script ook naar, zonder het adres uit te spreken. Uit het ontwerp weggelaten: statusbalk, zoeken, navigatie en de knoppen rechts, want die levert TikTok zelf. De pictogrammen op de kaarten zijn nummers. Tekst en kaarten blijven buiten de randen waar TikTok eigen knoppen en tekst neerlegt (`SAFE`). Maten en kleuren staan bovenin dat bestand.

**Wat het niet doet:** geen automatische publicatie, geen dagelijkse run, geen database. `public/tiktok/` en `tiktok-export/` staan in `.gitignore`.

## Taal en journalistiek

De regels staan in `SYSTEM` in [lib/prompt.ts](lib/prompt.ts), gegroepeerd als rol, taal, opbouw, gesprek, journalistieke zorgvuldigheid, presentatie, veiligheid en antwoordformaat. Verander je de inhoud, verhoog dan `PROMPT_VERSION`. De opdracht per knop staat in `TASKS`. De basisuitleg is 35 tot 50 woorden (was 60 tot 90; dat voelde in de demo te lang): een instelbaar startpunt (`NOVA_CORE_WORDS`), geen onderzoeksuitkomst. De beslissing bij een vraag staat in `CLASSIFY_SYSTEM`, het overzicht in `OVERVIEW_SYSTEM` (zie [lib/questions.ts](lib/questions.ts)).

Valt het taalmodel weg (geen sleutel, quotum, time-out), dan kiest de terugval in [lib/fallback.ts](lib/fallback.ts) zinnen uit de bron. Ze verzint niets, maar herschrijft ook niet. De interface meldt het dan: "De AI werkt nu niet".

## Onderbouwing van de belangrijkste keuzes

| Keuze | Bron |
| --- | --- |
| Uitleg pas als de gebruiker erom vraagt (Leg makkelijker uit, Wat betekent dit?, Vertel meer), zelf herhalen, zelf door naar het volgende bericht, geen vraag na elk antwoord | Interviews: vrijwillige verdieping, controle over herhaling (ontwerphypothese, nog te testen) |
| Verzonnen voorbeelden als voorbeeld aangekondigd, volwassen toon, geen complimenten of straattaal | Interviews: herkenbare voorbeelden, volwassen aanspreektoon; factsheet: "neem de lezer serieus" |
| A2, ongeveer 10 woorden per zin, actief, gewone woorden, steeds hetzelfde woord, geen beeldspraak, moeilijke woorden meteen uitgelegd, getallen in cijfers | Factsheet Eenvoudige taal (Stichting Lezen en Schrijven), vertaald naar spraak zonder zinnen mechanisch af te kappen |
| Belangrijkste eerst, één bericht tegelijk, drie berichten in de test | Factsheet: boodschap bovenaan, niet meer dan 3 onderwerpen |
| Verdana/Helvetica, 18–20 px, regelafstand 1,5, links uitgelijnd, elke zin op een eigen regel | Factsheet (Vorm), als webvertaling, niet als letterlijk voorschrift |
| Alleen feiten uit de bron, zeggen wat onzeker is, toeschrijven, voorstel/besluit/geldt benoemen, geen eigen mening, geen verzonnen wederhoor, bron en datum zichtbaar, "Bekijk bron" | NVJ-code: zorgvuldig, onafhankelijk, bronvermelding, onzekerheid, fouten erkennen |
| Bron, datum en link uit de servergegevens, nooit uit het model; antwoord altijd aan één bericht gekoppeld | NVJ-code (controleerbaar), en geen verzonnen links |
| AI-label altijd in beeld, Nova doet niet alsof ze een mens is | NVJ-code (transparantie); doelgroeponderzoek: laag vertrouwen in AI-nieuws |
| Vragen niet bewaard, geen account, geen persoonlijke gegevens vragen | NVJ-code (privacy) |

De voorkeur voor het uiterlijk van de avatar verschilde in de interviews. De huidige presentator is een tijdelijke, ondersteunde standaard, geen gekozen eindbeeld.

Doelgroep: we houden **18–24 jaar** aan, zoals in ons doelgroeponderzoek. Het interviewdocument noemt 18–26 jaar en bevat iemand van 26. Dat verschil is bewust niet stilzwijgend aangepast. Het interviewdocument zelf staat niet in deze repository; de inzichten hier komen uit de samenvatting in de opdracht.

## Bekende beperkingen

- **Zinslengte.** Qwen houdt zich meestal aan korte zinnen (ongeveer 7 tot 8 woorden), maar een reserve-model zoals gpt-oss schrijft langere (12 tot 17). Volg dat in `wordsPerSentence` en `model` in het testlog.
- **Minuutlimiet van Groq.** De gratis tier geeft per model 8000 tokens per minuut, ongeveer 2 antwoorden. Daarna neemt het volgende model het over (gpt-oss, dan Gemini). Voor een gebruikerstest: de betaalde Developer-tier van Groq.
- **Spraakherkenning door Anam.** Een ingesproken vraag gaat naar Anam om er tekst van te maken. Vermeld dat in de uitleg voor deelnemers.
- **Rate limit en voorbereide basisuitleg** staan in het geheugen van één serverproces: genoeg voor een lokaal prototype, niet voor productie.
- **Brontekst in de repository.** `data/test-articles.json` bevat de feedtekst van drie NOS-berichten. Is de repository openbaar, overweeg dan dat bestand lokaal te houden.
- **Bekende kwetsbaarheden in Next.js 15.5.25** (`npm audit`) bestonden al. We houden de frameworkversie bewust gelijk; los dit op met de kleinste veilige stap (`npm audit fix` zonder `--force`).

### Automatische review na Claude Code

De projecthook in `.claude/settings.json` start na een afgeronde Claude Code-beurt een Codex-review op de achtergrond. Heropen na het toevoegen van de hook de Claude Code-sessie in VS Code en accepteer een eventuele hookcontrole van Claude Code. Er is geen commit of push nodig. De hook reageert op een afgeronde beurt, niet op iedere bestandswijziging.

Het script `scripts/claude-review.py` maakt een tijdelijke bronkopie zonder verborgen bestanden, `.env.local` en logs. Het draait tests en typecheck op die kopie met Node 26.4.0, en start daarna Codex CLI in alleen-lezenmodus. Het gebruikt de bestaande Codex-aanmelding, geen Nova-API-sleutels. Codex-reviews verbruiken wel het beschikbare Codex-quotum. De reviewopdracht verbiedt het uitvoeren van scripts en externe aanroepen door de reviewer. `node_modules` wordt voor de voorafgaande checks gedeeld; de modelreview is geen extra OS-isolatie van leesrechten op de computer.

Het eindrapport staat in `.codex-review/latest.txt` (gitignored). Gelijke bronmomentopnames worden overgeslagen en gelijktijdige reviews worden voorkomen. Wijzigt Claude de code tijdens een review, dan beoordeelt het rapport de eerdere momentopname; de volgende afgeronde beurt kan de nieuwe versie beoordelen. De Codex-reviewer wijzigt geen applicatiecode. De hook wekt Claude niet en start geen automatische herstel- of herreviewronde. Per afgeronde beurt wordt hooguit één gewijzigde bronmomentopname beoordeeld. Het rapport en een eventuele vervolgopdracht staan in `.codex-review/latest.txt` en `.codex-review/claude-next.txt`; herstelwerk begint alleen op verzoek van de gebruiker. Bij een handmatige review buiten Claude wordt alleen de vervolgopdracht klaargezet; die kan de bestaande VS Code-chat niet zelfstandig injecteren. Heropen na wijziging van de hook je Claude Code-sessie.

Via **Terminal → Run Task → Nova: Codex-review** kun je de controle ook handmatig starten. De taak **Nova: reviewkoppeling testen zonder Codex** voert alleen de lokale checks uit. Testen van de koppeling zelf: `python3 tests/claude-review.test.py`. Een fout of timeout is geen geslaagde review; de laatste succesvolle review kan dan nog een oudere versie betreffen. Technische foutstatus staat in `.codex-review/status.txt`.
