'use client';
import { useEffect, useRef, useState } from 'react';
import { SPEED_STOPS, SpeedCommit, speedStop } from './presenter/speech-speed';

// Spreektempo in drie standen, naast de afspeelknoppen. Een native schuifregelaar (toetsenbord,
// schermlezer, aanraken), met de standen eronder om ook direct aan te tikken. Een nieuwe stand
// geldt voor de volgende antwoorden; het lopende antwoord loopt gewoon door.
export function SpeechSpeed({ value, onCommit }: { value: number; onCommit: (value: number) => Promise<void> }) {
  const [index, setIndex] = useState(() => speedStop(value));
  const [note, setNote] = useState<{ text: string; problem: boolean } | null>(null);
  const pointer = useRef(false);
  const current = useRef(index);
  const confirmed = useRef(index);
  const version = useRef(0);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  const control = useRef<SpeedCommit | null>(null);
  if (!control.current) {
    control.current = new SpeedCommit((next) => {
      const stop = speedStop(next);
      if (stop === confirmed.current) return;
      const mine = ++version.current;
      clearTimeout(noteTimer.current);
      setNote(null);
      commitRef.current(SPEED_STOPS[stop].value).then(
        () => {
          confirmed.current = stop;
          if (mine !== version.current) return;
          setNote({ text: 'Voor volgende antwoorden', problem: false });
          noteTimer.current = setTimeout(() => setNote(null), 4000);
        },
        () => {
          if (mine !== version.current) return;
          // Niet doen alsof het gelukt is: terug naar de stand die wel geldt.
          current.current = confirmed.current;
          setIndex(confirmed.current);
          setNote({ text: 'Tempo wijzigen lukt nu niet', problem: true });
        },
      );
    });
  }

  useEffect(() => {
    const stop = speedStop(value);
    confirmed.current = stop;
    current.current = stop;
    setIndex(stop);
  }, [value]);
  useEffect(() => () => {
    control.current?.cancel();
    clearTimeout(noteTimer.current);
    version.current++;
  }, []);

  function change(next: number, now = false) {
    current.current = next;
    setIndex(next);
    const speed = SPEED_STOPS[next].value;
    if (now) control.current?.flush(speed);
    else if (!pointer.current) control.current?.schedule(speed);
  }
  function release() {
    pointer.current = false;
    control.current?.flush(SPEED_STOPS[current.current].value);
  }

  return (
    <div className="speech-speed">
      <label className="speech-speed-title" htmlFor="speech-speed">Spreektempo</label>
      <div className="speech-speed-track">
        <span className="speech-speed-rail" aria-hidden="true">
          {SPEED_STOPS.map((stop, i) => (
            <i key={stop.label} className={i === index ? 'is-on' : undefined} />
          ))}
        </span>
        <input
          id="speech-speed"
          type="range"
          min={0}
          max={SPEED_STOPS.length - 1}
          step={1}
          value={index}
          aria-valuetext={SPEED_STOPS[index].label}
          onChange={(e) => change(Number(e.target.value))}
          onPointerDown={(e) => {
            pointer.current = true;
            control.current?.cancel();
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerUp={release}
          onPointerCancel={release}
          onBlur={() => control.current?.flush(SPEED_STOPS[current.current].value)}
        />
      </div>
      <p className={`speech-speed-note${note?.problem ? ' is-problem' : ''}`} role="status">
        {note?.text}
      </p>
      {/* Om aan te tikken; voor toetsenbord en schermlezer doet de schuifregelaar hetzelfde. */}
      <div className="speech-speed-stops" aria-hidden="true">
        {SPEED_STOPS.map((stop, i) => (
          <span key={stop.label} className={i === index ? 'is-on' : undefined} onClick={() => change(i, true)}>
            {stop.label}
          </span>
        ))}
      </div>
    </div>
  );
}
