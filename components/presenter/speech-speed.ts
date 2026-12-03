// Spreektempo van Nova. De stem draait op ElevenLabs Flash v2.5 (app/api/anam/session), die
// snelheid 0,7 tot 1,2 aanneemt. De regelaar heeft drie vaste standen; dat zijn ontwerpvoorstellen
// om mee te testen, geen uitkomst van het gebruikersonderzoek.
export const MIN_SPEED = 0.7;
export const MAX_SPEED = 1.2;
export const DEFAULT_SPEED = 1;
export const SPEED_STOPS = [
  { value: 0.85, label: 'Rustiger' },
  { value: 1, label: 'Normaal' },
  { value: 1.15, label: 'Sneller' },
] as const;

// Begrenzen voordat iets naar Anam gaat; op twee decimalen, zonder zwevende afrondingsfouten.
export function speechSpeed(value: number) {
  if (!Number.isFinite(value)) return DEFAULT_SPEED;
  return Math.round(Math.min(MAX_SPEED, Math.max(MIN_SPEED, value)) * 100) / 100;
}

// De stand die het dichtst bij een snelheid ligt.
export function speedStop(value: number) {
  let best = 1;
  SPEED_STOPS.forEach((stop, i) => {
    if (Math.abs(stop.value - value) < Math.abs(SPEED_STOPS[best].value - value)) best = i;
  });
  return best;
}

export function speedLabel(value: number) {
  return SPEED_STOPS[speedStop(value)].label;
}

// Slechts één update na toetsenbordbediening; pointerbediening commit bij loslaten.
export class SpeedCommit {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private commit: (value: number) => void;
  private delay: number;
  constructor(commit: (value: number) => void, delay = 300) { this.commit = commit; this.delay = delay; }
  schedule(value: number) { this.cancel(); this.timer = setTimeout(() => this.commit(value), this.delay); }
  flush(value: number) { this.cancel(); this.commit(value); }
  cancel() { clearTimeout(this.timer); }
}
