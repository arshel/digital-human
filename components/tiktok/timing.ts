import { splitSentences } from '../../lib/spoken.ts';

// Wanneer zegt Nova welke zin? Gemeten op de audio van de Nova-opname zelf: de stem pauzeert kort
// na elke zin. We zoeken de stiltes en kiezen daaruit de zinsgrenzen, zo dat elke zin ongeveer zo
// lang duurt als zijn aantal tekens doet verwachten (het tempo meten we op de opname zelf), en dat
// er geen lange stilte midden in een zin valt. Ondertiteling en beeldwissels volgen dus de echte
// stem, niet een geschat tempo.

export type Span = { start: number; end: number };
// part: 0 de opening, 1 tot en met n de berichten, n + 1 de afsluiting.
export type Cue = Span & { part: number; text: string };

const WINDOW = 0.02; // seconden per meting
const MIN_PAUSE = 0.15;
const SILENT = 0.06; // fractie van het spreekvolume (ongeveer -24 dB)

export function findPauses(samples: Float32Array, rate: number): { speech: Span; pauses: Span[] } {
  const size = Math.max(1, Math.round(rate * WINDOW));
  const rms: number[] = [];
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += samples[j] * samples[j];
    rms.push(Math.sqrt(sum / size));
  }
  // Spreekvolume: het 90e percentiel, zodat een enkele piek de drempel niet bepaalt.
  const level = [...rms].sort((a, b) => a - b)[Math.floor(rms.length * 0.9)] ?? 0;
  const silent = rms.map((r) => r < level * SILENT);
  const first = silent.indexOf(false);
  const last = silent.lastIndexOf(false);
  if (first < 0) return { speech: { start: 0, end: 0 }, pauses: [] };
  const pauses: Span[] = [];
  let from = -1;
  for (let i = first; i <= last + 1; i++) {
    if (i <= last && silent[i]) {
      if (from < 0) from = i;
    } else if (from >= 0) {
      if ((i - from) * WINDOW >= MIN_PAUSE) pauses.push({ start: from * WINDOW, end: i * WINDOW });
      from = -1;
    }
  }
  return { speech: { start: first * WINDOW, end: (last + 1) * WINDOW }, pauses };
}

const SKIP = 2; // kosten per seconde stilte die midden in een zin zou vallen

// Eén keuze voor alle grenzen tegelijk (dynamisch programmeren), zodat één afwijkende zin de
// rest niet meetrekt. Zijn er minder stiltes dan grenzen, dan verdelen naar het aantal tekens.
export function sentenceSpans(sentences: string[], speech: Span, pauses: Span[]): Span[] {
  const n = sentences.length;
  const m = pauses.length;
  const len = sentences.map((s) => Math.max(1, s.length));
  const chars = len.reduce((a, b) => a + b, 0);
  if (m < n - 1) {
    let at = speech.start;
    return len.map((l) => ({ start: at, end: (at += ((speech.end - speech.start) * l) / chars) }));
  }
  const dur = (p: Span) => p.end - p.start;
  const rate = Math.max(0.01, (speech.end - speech.start - pauses.reduce((t, p) => t + dur(p), 0)) / chars);
  const from = (k: number) => (k < 0 ? speech.start : pauses[k].end);
  const to = (j: number) => (j === m ? speech.end : pauses[j].start);
  const cost = (i: number, k: number, j: number) => {
    let skipped = 0;
    for (let p = k + 1; p < j; p++) skipped += dur(pauses[p]);
    const expected = len[i] * rate;
    const talk = to(j) - from(k) - skipped;
    return talk <= 0 ? Infinity : (talk - expected) ** 2 / expected + SKIP * skipped;
  };
  // best[i][j]: zin i eindigt bij stilte j (j === m: het einde van de spraak).
  const best = sentences.map(() => new Array<number>(m + 1).fill(Infinity));
  const prev = sentences.map(() => new Array<number>(m + 1).fill(-1));
  for (let i = 0; i < n; i++) {
    for (let j = i === n - 1 ? m : i; j <= (i === n - 1 ? m : m - (n - 1 - i)); j++) {
      for (let k = i === 0 ? -1 : i - 1; k < j; k++) {
        if (i === 0 && k > -1) break;
        const c = (i === 0 ? 0 : best[i - 1][k]) + cost(i, k, j);
        if (c < best[i][j]) [best[i][j], prev[i][j]] = [c, k];
      }
    }
  }
  const spans: Span[] = [];
  let j = m;
  for (let i = n - 1; i >= 0; i--) {
    const k = prev[i][j];
    spans.unshift({ start: from(k), end: to(j) });
    j = k;
  }
  return spans;
}

// Hooguit `max` woorden per ondertitel (zo past het in twee regels), in gelijke stukken: 12 woorden worden 6 en 6, niet 8 en 4.
export function chunks(sentence: string, max = 6): string[] {
  const words = sentence.split(/\s+/).filter(Boolean);
  const count = Math.ceil(words.length / max);
  const size = Math.ceil(words.length / count);
  const out: string[] = [];
  for (let i = 0; i < words.length; i += size) out.push(words.slice(i, i + size).join(' '));
  return out;
}

// De delen van het script (opening, berichten, afsluiting) als ondertitels met tijden.
export function buildCues(parts: string[], speech: Span, pauses: Span[]): Cue[] {
  const sentences = parts.flatMap((text, part) => splitSentences(text).map((s) => ({ s, part })));
  const spans = sentenceSpans(sentences.map((x) => x.s), speech, pauses);
  return sentences.flatMap(({ s, part }, i) => {
    const { start, end } = spans[i];
    const pieces = chunks(s);
    const total = pieces.reduce((n, p) => n + p.length, 0);
    let at = start;
    return pieces.map((text) => {
      const cue = { start: at, end: at + ((end - start) * text.length) / total, part, text };
      at = cue.end;
      return cue;
    });
  });
}

// Wanneer elk deel begint: daar wisselen beeld en actieve nieuwskaart.
export function partStarts(cues: Cue[], count: number): number[] {
  return Array.from({ length: count }, (_, part) => cues.find((c) => c.part === part)?.start ?? Infinity);
}
