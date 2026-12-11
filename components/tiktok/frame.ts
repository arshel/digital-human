import type { Cue } from './timing.ts';

// Eén beeld van de TikTok-video (1080x1920) op een canvas, voor tijdstip t in de Nova-opname.
// Alles wat verandert (fotopaneel, actieve kaart, ondertitel) volgt uit de tijden in `cues`, dus
// uit de stem. Opmaak naar de ontwerpafbeelding van het team (3 december 2026): blauw-paarse
// studio, header "Nova · Jouw AI-nieuwspresentator", drie fotokaarten met een gloeiende rand om de
// actieve, de nieuwsfoto als groot paneel naast Nova, "Nova legt het uit" en grote witte tekst met
// een lichtblauwe streep. Statusbalk, zoeken, navigatie en de knoppen rechts komen van TikTok zelf.
//
// TikTok legt eigen knoppen en tekst over de video: bovenin de tabs, rechts de knoppen (vanaf
// ongeveer de helft van de hoogte), onderin de beschrijving. Tekst en kaarten blijven daarbuiten
// (SAFE); alleen Nova, het fotopaneel en de achtergrond lopen door tot de rand.

export const W = 1080;
export const H = 1920;
export const SAFE = { top: 250, left: 48, right: 1032, textRight: 930, bottom: 1590 };

const INK = '#101b37';
const GLOW = '#4aa8ff';
const NIGHT = '14, 20, 58';
const FONT = '"Avenir Next", Montserrat, "Segoe UI", Arial, Helvetica, sans-serif';
const FADE = 0.8; // seconden voor een wissel

export type FrameStory = { cardTitle: string; publisher: string; published: string; imageCredit: string; img: HTMLImageElement | null };
export type FrameInput = {
  t: number;
  cues: Cue[];
  starts: number[]; // begin van elk deel: opening, berichten, afsluiting
  stories: FrameStory[];
  nova: CanvasImageSource | null;
  novaSize: { width: number; height: number } | null;
  // Adres van de website voor de eindkaart (NOVA_WEBSITE), of null.
  website: string | null;
};

// De nieuwsfoto is het grootste beeld: over de volle breedte en 16:9, zoals de foto's uit de feed,
// dus er valt niets van af. Nova staat linksvoor, kleiner, met haar gezicht boven de ondertitel; haar
// onderkant loopt zacht weg (NOVA.fade, deel van haar hoogte).
const NOVA = { top: 760, height: 1000, centerX: 255, fade: 0.25 };
const HEADER = { y: 282 };
const CARDS = { top: 348, height: 272, gap: 22 };
const PANEL = { x: SAFE.left, y: 662, w: SAFE.right - SAFE.left, h: Math.round(((SAFE.right - SAFE.left) * 9) / 16) };
// De ondertitel groeit naar boven (hooguit 3 regels); het label erboven schuift mee.
const LOWER = { textBottom: 1514, source: 1534 };

// Tussenlaag om Nova's onderkant te laten weglopen; één keer gemaakt.
let novaLayer: HTMLCanvasElement | null = null;

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const ease = (v: number) => v * v * (3 - 2 * v);

function cover(ctx: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number, zoom = 1) {
  const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight) * zoom;
  const sw = w / scale;
  const sh = h / scale;
  ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) * 0.45, sw, sh, x, y, w, h);
}

function glow(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}

function studio(ctx: CanvasRenderingContext2D) {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#1c2a6b');
  g.addColorStop(0.45, '#3a4598');
  g.addColorStop(1, '#141c4a');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  glow(ctx, 60, 1100, 620, 'rgba(232, 176, 230, 0.55)');
  glow(ctx, 980, 120, 700, 'rgba(120, 170, 255, 0.45)');
  glow(ctx, 900, 1450, 500, 'rgba(150, 140, 240, 0.35)');
}

// Vierpuntige ster, zoals in het logo en bij "Nova legt het uit".
function sparkle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string | CanvasGradient) {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.quadraticCurveTo(x + r * 0.15, y - r * 0.15, x + r, y);
  ctx.quadraticCurveTo(x + r * 0.15, y + r * 0.15, x, y + r);
  ctx.quadraticCurveTo(x - r * 0.15, y + r * 0.15, x - r, y);
  ctx.quadraticCurveTo(x - r * 0.15, y - r * 0.15, x, y - r);
  ctx.fill();
}

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number, maxLines: number) {
  const lines: string[] = [];
  for (const word of text.split(/\s+/)) {
    const line = lines.length ? `${lines[lines.length - 1]} ${word}` : word;
    if (lines.length && ctx.measureText(line).width <= width) lines[lines.length - 1] = line;
    else lines.push(word);
  }
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = `${lines[maxLines - 1].replace(/\s*\S+$/, '')}…`;
  }
  return lines;
}

// Een label met helemaal ronde uiteinden.
function pill(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, fill: string | CanvasGradient, stroke?: string) {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, h / 2);
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

function nlDate(iso: string) {
  return new Date(iso).toLocaleDateString('nl-NL', { timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'long', year: 'numeric' });
}

export function drawFrame(ctx: CanvasRenderingContext2D, input: FrameInput) {
  const { t, cues, starts, stories } = input;
  const n = stories.length;
  // Het deel dat nu loopt (vóór de eerste zin: de opening).
  let part = 0;
  for (let p = 0; p < starts.length; p++) if (t >= starts[p]) part = p;
  const since = t - (Number.isFinite(starts[part]) ? starts[part] : 0);
  const fade = ease(clamp(since / FADE));
  const active = part >= 1 && part <= n ? part - 1 : -1;
  const previous = part >= 2 && part - 2 < n ? part - 2 : -1;

  ctx.clearRect(0, 0, W, H);
  ctx.textAlign = 'left';
  studio(ctx);
  // Achter alles: dezelfde nieuwsfoto, vervaagd en donker, zodat het hele beeld gevuld is.
  const backdrop = (index: number, alpha: number) => {
    const img = stories[index].img;
    if (!img || alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha * 0.55;
    ctx.filter = 'blur(36px)';
    cover(ctx, img, -60, -60, W + 120, H + 120);
    ctx.restore();
  };
  if (previous >= 0 && fade < 1) backdrop(previous, active >= 0 ? 1 : 1 - fade);
  if (active >= 0) backdrop(active, fade);
  ctx.fillStyle = `rgba(${NIGHT}, 0.35)`;
  ctx.fillRect(0, 0, W, H);

  // Lichtbalk achter het fotopaneel.
  const bar = ctx.createLinearGradient(0, 0, W, 0);
  bar.addColorStop(0, 'rgba(120, 190, 255, 0)');
  bar.addColorStop(0.4, 'rgba(140, 200, 255, 0.9)');
  bar.addColorStop(1, 'rgba(180, 160, 255, 0.9)');
  ctx.fillStyle = bar;
  ctx.shadowColor = GLOW;
  ctx.shadowBlur = 28;
  ctx.fillRect(0, PANEL.y + PANEL.h * 0.35, W, 8);
  ctx.shadowBlur = 0;

  // Fotopaneel: de afbeelding van het bericht, rustig overvloeiend, met een trage zoom. Bij de
  // afsluiting de eindkaart met de website; bij de opening geen paneel.
  const frame = (alpha: number, fill: () => void) => {
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.roundRect(PANEL.x, PANEL.y, PANEL.w, PANEL.h, 26);
    ctx.save();
    ctx.clip();
    fill();
    ctx.restore();
    ctx.strokeStyle = 'rgba(160, 205, 255, 0.55)';
    ctx.lineWidth = 3;
    ctx.shadowColor = GLOW;
    ctx.shadowBlur = 24;
    ctx.stroke();
    ctx.restore();
  };
  const photo = (index: number, alpha: number, age: number) => {
    const img = stories[index].img;
    if (img) frame(alpha, () => cover(ctx, img, PANEL.x, PANEL.y, PANEL.w, PANEL.h, 1 + 0.04 * clamp(age / 14)));
  };
  const endCard = (alpha: number) =>
    frame(alpha, () => {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.1)';
      ctx.fillRect(PANEL.x, PANEL.y, PANEL.w, PANEL.h);
      // Rechts van Nova, die linksvoor staat.
      const cx = (PANEL.x + 400 + PANEL.x + PANEL.w) / 2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      sparkle(ctx, cx, PANEL.y + 150, 34, '#bfe1ff');
      ctx.fillStyle = '#fff';
      ctx.font = `600 40px ${FONT}`;
      ctx.fillText('Meer nieuws, makkelijk uitgelegd', cx, PANEL.y + 240, PANEL.w - 440);
      ctx.font = `bold 58px ${FONT}`;
      ctx.fillText(input.website ?? '', cx, PANEL.y + 320, PANEL.w - 440);
      ctx.textAlign = 'left';
    });
  const closing = part === n + 1 && !!input.website;
  if (previous >= 0 && fade < 1) photo(previous, active >= 0 ? 1 : 1 - fade, t - starts[part - 1]);
  if (active >= 0) photo(active, fade, since);
  if (closing) endCard(fade);

  // Nova, vrijstaand, met de onderkant weglopend in het donker.
  if (input.nova && input.novaSize) {
    const w = Math.round((NOVA.height * input.novaSize.width) / input.novaSize.height);
    novaLayer ??= document.createElement('canvas');
    novaLayer.width = w;
    novaLayer.height = NOVA.height;
    const nova = novaLayer.getContext('2d')!;
    nova.drawImage(input.nova, 0, 0, w, NOVA.height);
    const out = nova.createLinearGradient(0, NOVA.height * (1 - NOVA.fade), 0, NOVA.height);
    out.addColorStop(0, 'rgba(0, 0, 0, 0)');
    out.addColorStop(1, 'rgba(0, 0, 0, 1)');
    nova.globalCompositeOperation = 'destination-out';
    nova.fillStyle = out;
    nova.fillRect(0, 0, w, NOVA.height);
    ctx.drawImage(novaLayer, NOVA.centerX - w / 2, NOVA.top);
  }
  const bottom = ctx.createLinearGradient(0, 1260, 0, H);
  bottom.addColorStop(0, `rgba(${NIGHT}, 0)`);
  bottom.addColorStop(0.45, `rgba(${NIGHT}, 0.62)`);
  bottom.addColorStop(0.8, `rgba(${NIGHT}, 1)`);
  ctx.fillStyle = bottom;
  ctx.fillRect(0, 1080, W, H - 1080);

  // Header: logo, naam en het label dat Nova een AI-presentator is. Altijd in beeld.
  const star = ctx.createLinearGradient(SAFE.left, HEADER.y - 30, SAFE.left + 56, HEADER.y + 30);
  star.addColorStop(0, '#bfe1ff');
  star.addColorStop(1, '#6f8dff');
  sparkle(ctx, SAFE.left + 28, HEADER.y, 30, star);
  ctx.fillStyle = '#fff';
  ctx.font = `bold 60px ${FONT}`;
  ctx.textBaseline = 'middle';
  ctx.fillText('Nova', SAFE.left + 76, HEADER.y + 2);
  const labelX = SAFE.left + 96 + ctx.measureText('Nova').width;
  ctx.font = `500 28px ${FONT}`;
  const label = 'Jouw AI-nieuwspresentator';
  pill(ctx, labelX, HEADER.y - 27, ctx.measureText(label).width + 48, 54, 'rgba(255, 255, 255, 0.14)', 'rgba(255, 255, 255, 0.4)');
  ctx.fillStyle = '#fff';
  ctx.fillText(label, labelX + 24, HEADER.y + 1);

  // Drie fotokaarten; de kaart van het bericht dat Nova bespreekt krijgt een gloeiende rand.
  const cardW = (SAFE.right - SAFE.left - CARDS.gap * (n - 1)) / n;
  stories.forEach((s, i) => {
    const x = SAFE.left + i * (cardW + CARDS.gap);
    const y = CARDS.top;
    const lit = i === active ? fade : i === previous ? 1 - fade : 0;
    ctx.globalAlpha = active < 0 ? 1 : 0.75 + 0.25 * lit;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, cardW, CARDS.height, 24);
    ctx.clip();
    if (s.img) cover(ctx, s.img, x, y, cardW, CARDS.height);
    else {
      ctx.fillStyle = '#2b3a85';
      ctx.fillRect(x, y, cardW, CARDS.height);
    }
    const shade = ctx.createLinearGradient(0, y, 0, y + CARDS.height);
    shade.addColorStop(0, `rgba(${NIGHT}, 0.85)`);
    shade.addColorStop(0.6, `rgba(${NIGHT}, 0.3)`);
    shade.addColorStop(1, `rgba(${NIGHT}, 0.05)`);
    ctx.fillStyle = shade;
    ctx.fillRect(x, y, cardW, CARDS.height);
    ctx.restore();
    ctx.strokeStyle = lit > 0 ? GLOW : 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = lit > 0 ? 3 + 4 * lit : 2;
    ctx.shadowColor = GLOW;
    ctx.shadowBlur = 30 * lit;
    ctx.beginPath();
    ctx.roundRect(x, y, cardW, CARDS.height, 24);
    ctx.stroke();
    ctx.shadowBlur = 0;
    // Nummer op de plek van het pictogram in het ontwerp.
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x + 40, y + 42, 19, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = `bold 24px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.fillText(String(i + 1), x + 40, y + 43);
    ctx.textAlign = 'left';
    // Een lang woord ("verkeersmaatregelen") moet op één regel passen: dan een kleinere letter.
    let size = 31;
    do ctx.font = `bold ${size}px ${FONT}`;
    while (size-- > 22 && Math.max(...s.cardTitle.split(/\s+/).map((w) => ctx.measureText(w).width)) > cardW - 40);
    ctx.textBaseline = 'top';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
    ctx.shadowBlur = 8;
    wrap(ctx, s.cardTitle, cardW - 40, 3).forEach((line, l) => ctx.fillText(line, x + 20, y + 76 + l * 37, cardW - 40));
    ctx.shadowBlur = 0;
    ctx.textBaseline = 'middle';
    ctx.globalAlpha = 1;
  });

  // Ondertitel: grote witte tekst met een lichtblauwe streep, op de donkere onderkant. Nooit
  // afgekapt: de stukken zijn kort genoeg voor hooguit 3 regels (chunks in timing.ts).
  const cue = cues.find((c) => t >= c.start && t < c.end);
  ctx.font = `bold 58px ${FONT}`;
  const lines = cue ? wrap(ctx, cue.text, SAFE.textRight - SAFE.left - 40, 3) : [];
  const lineH = 68;
  const textTop = LOWER.textBottom - Math.max(2, lines.length) * lineH;
  if (lines.length) {
    ctx.fillStyle = '#7fd0ff';
    ctx.beginPath();
    ctx.roundRect(SAFE.left, LOWER.textBottom - lines.length * lineH + 4, 8, lines.length * lineH - 12, 4);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'top';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
    ctx.shadowBlur = 14;
    lines.forEach((line, l) => ctx.fillText(line, SAFE.left + 34, LOWER.textBottom - (lines.length - l) * lineH));
    ctx.shadowBlur = 0;
  }

  // "Nova legt het uit", vlak boven de ondertitel.
  ctx.font = `bold 38px ${FONT}`;
  const pillText = 'Nova legt het uit';
  const pillW = ctx.measureText(pillText).width + 112;
  const pillY = textTop - 90;
  const pillFill = ctx.createLinearGradient(SAFE.left, 0, SAFE.left + pillW, 0);
  pillFill.addColorStop(0, '#d6ecff');
  pillFill.addColorStop(1, '#eadcff');
  pill(ctx, SAFE.left, pillY, pillW, 72, pillFill);
  sparkle(ctx, SAFE.left + 46, pillY + 36, 19, '#3f6bff');
  ctx.fillStyle = INK;
  ctx.textBaseline = 'middle';
  ctx.fillText(pillText, SAFE.left + 82, pillY + 38);

  // Bron en datum van het bericht (bij opening en afsluiting: van alle drie).
  const shown = active >= 0 ? [stories[active]] : stories;
  const publishers = [...new Set(shown.map((s) => s.publisher))].join(', ');
  const dates = [...new Set(shown.map((s) => nlDate(s.published)))].join(' / ');
  const credit = active >= 0 && stories[active].img ? `  •  Beeld: ${stories[active].imageCredit}` : '';
  ctx.font = `500 30px ${FONT}`;
  const source = `Bron: ${publishers}  •  ${dates}${credit}`;
  pill(ctx, SAFE.left, LOWER.source, ctx.measureText(source).width + 48, 54, `rgba(${NIGHT}, 0.6)`, 'rgba(255, 255, 255, 0.25)');
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(source, SAFE.left + 24, LOWER.source + 28);
}
