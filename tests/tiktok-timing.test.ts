import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCues, chunks, findPauses, partStarts, sentenceSpans } from '../components/tiktok/timing.ts';

const RATE = 8000;

// Spraak als ruis, met stiltes ertussen: [seconden geluid, seconden stilte, ...].
function signal(pattern: number[]) {
  const total = pattern.reduce((a, b) => a + b, 0);
  const out = new Float32Array(Math.round(total * RATE));
  let at = 0;
  pattern.forEach((sec, i) => {
    const n = Math.round(sec * RATE);
    if (i % 2 === 0) for (let j = 0; j < n; j++) out[at + j] = (Math.sin(j * 0.37) + Math.sin(j * 0.11)) * 0.3;
    at += n;
  });
  return out;
}

test('vindt het begin en einde van de spraak en de pauzes', () => {
  const { speech, pauses } = findPauses(signal([0.5, 0.4, 2, 0.5, 1.5, 0.1, 1, 0.6]), RATE);
  assert.ok(Math.abs(speech.start - 0) < 0.03);
  assert.ok(Math.abs(speech.end - 6) < 0.03);
  // 0,4 en 0,5 s tellen als pauze, 0,1 s niet (korter dan 0,15 s).
  assert.equal(pauses.length, 2);
  assert.ok(Math.abs(pauses[0].start - 0.5) < 0.03 && Math.abs(pauses[0].end - 0.9) < 0.03);
});

test('zinsgrenzen vallen op de echte pauzes, ook als het tempo afwijkt', () => {
  // Drie zinnen van gelijke lengte, maar de eerste wordt langzaam uitgesproken.
  const sentences = ['Een twee drie vier vijf.', 'Zes zeven acht negen.', 'Tien elf twaalf dertien.'];
  const speech = { start: 0.2, end: 7 };
  const pauses = [
    { start: 1.5, end: 1.6 }, // komma: kort
    { start: 3.4, end: 3.9 },
    { start: 5.3, end: 5.7 },
  ];
  const spans = sentenceSpans(sentences, speech, pauses);
  assert.deepEqual(spans, [
    { start: 0.2, end: 3.4 },
    { start: 3.9, end: 5.3 },
    { start: 5.7, end: 7 },
  ]);
});

test('zonder pauzes: verdeling naar het aantal tekens', () => {
  const spans = sentenceSpans(['Kort.', 'Een veel langere zin hier.'], { start: 0, end: 3.1 }, []);
  assert.equal(spans[0].start, 0);
  assert.ok(Math.abs(spans[0].end - 0.5) < 0.01);
  assert.equal(spans[1].end, 3.1);
});

test('ondertitels in gelijke stukken van hooguit 6 woorden', () => {
  assert.deepEqual(chunks('een twee drie'), ['een twee drie']);
  assert.deepEqual(chunks('a b c d e f g h i j k l').map((c) => c.split(' ').length), [6, 6]);
  assert.deepEqual(chunks('a b c d e f g h i').map((c) => c.split(' ').length), [5, 4]);
  assert.deepEqual(chunks('a b c d e f g h i j k l m').map((c) => c.split(' ').length), [5, 5, 3]);
});

test('ondertitels per deel en het begin van elk deel', () => {
  const parts = ['Hoi, ik ben Nova.', 'Eerste bericht. Nog een zin.', 'Tot ziens.'];
  const cues = buildCues(parts, { start: 0, end: 6 }, [
    { start: 1, end: 1.4 },
    { start: 2.6, end: 3 },
    { start: 4.4, end: 4.8 },
  ]);
  assert.deepEqual(cues.map((c) => c.part), [0, 1, 1, 2]);
  assert.deepEqual(partStarts(cues, 3), [0, 1.4, 4.8]);
  assert.equal(cues.at(-1)!.end, 6);
});

test('een lange zin vóór een korte trekt de grens niet naar de langere pauze daarna', () => {
  // Uit een echte proef: lange zin, "Dat meldt de NOS.", dan een lange pauze voor het volgende bericht.
  const sentences = ['Dat komt door nieuwe regels van de Nationale Hypotheekgarantie, vanaf 1 januari 2027.', 'Dat meldt de NOS.', 'En tot slot.'];
  const speech = { start: 31.1, end: 39.6 };
  const pauses = [
    { start: 36.38, end: 36.8 },
    { start: 37.86, end: 38.61 },
  ];
  assert.deepEqual(
    sentenceSpans(sentences, speech, pauses).map((s) => s.start),
    [31.1, 36.8, 38.61],
  );
});
