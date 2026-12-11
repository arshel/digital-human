"use client";

import "./tiktok.css";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnamPresenter, defaultDeps } from "@/components/presenter/anam";
import { GreenScreenRenderer, sourceSize, type Source } from "@/components/presenter/greenscreen";
import { drawFrame, H, W } from "@/components/tiktok/frame";
import { buildCues, findPauses, partStarts, type Cue } from "@/components/tiktok/timing";
import type { KeySettings } from "@/lib/greenscreen";
import { splitSentences } from "@/lib/spoken";
import type { TiktokScript } from "@/lib/tiktok";

// Drie stappen: script controleren, Nova laten opnemen, video exporteren. Alle state staat hier.

type Candidate = { id: string; title: string; publisher: string; published: string };
type Data = { newsMode: string; script: TiktokScript | null; novaStale: boolean; candidates: Candidate[] };
type Busy = null | "script" | "anam" | "live" | "file" | "export";
type Result = { mp4: string | null; raw: string; error: string | null; url: string; type: string };

const WORDS_PER_SECOND = 2.5; // schatting vóór de opname; daarna telt de echte stem

function recorderType(prefer: "mp4" | "webm") {
  const mp4 = ["video/mp4;codecs=avc1.640028,mp4a.40.2", "video/mp4"];
  const webm = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  return (prefer === "mp4" ? [...mp4, ...webm] : [...webm, ...mp4]).find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
}

function record(stream: MediaStream, type: string, bits: number) {
  const recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: bits, audioBitsPerSecond: 192000 });
  const parts: Blob[] = [];
  recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
  const done = new Promise<Blob>((resolve) => (recorder.onstop = () => resolve(new Blob(parts, { type: recorder.mimeType }))));
  recorder.start(1000);
  return { stop: () => (recorder.state !== "inactive" && recorder.stop(), done) };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function parts(script: TiktokScript) {
  return [script.opening, ...script.stories.map((s) => s.spoken), script.closing];
}

export function TiktokMaker({ keySettings, poster, website }: { keySettings: KeySettings; poster: string | null; website: string | null }) {
  const [data, setData] = useState<Data | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [cues, setCues] = useState<Cue[]>([]);
  const [previewAt, setPreviewAt] = useState<number | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const liveVideo = useRef<HTMLVideoElement>(null);
  const images = useRef<(HTMLImageElement | null)[]>([]);
  const posterImg = useRef<HTMLImageElement | null>(null);

  const script = data?.script ?? null;
  const novaUrl = script?.nova ? `${script.nova.file}?v=${script.nova.scriptHash}-${script.createdAt}` : null;
  const words = script ? parts(script).join(" ").split(/\s+/).length : 0;

  const load = useCallback(async () => {
    const res = await fetch("/api/tiktok/script", { cache: "no-store" });
    const next: Data = await res.json();
    setData(next);
    setPicked((p) => (p.length ? p : next.script?.stories.map((s) => s.id) ?? next.candidates.slice(0, 3).map((c) => c.id)));
  }, []);

  useEffect(() => {
    load().catch(() => setError("De server is niet bereikbaar. Draait npm run dev?"));
  }, [load]);

  // Afbeeldingen van de berichten en het stilstaande beeld van Nova.
  useEffect(() => {
    images.current = (script?.stories ?? []).map((s) => {
      if (!s.image) return null;
      const img = new Image();
      img.src = s.image;
      return img;
    });
  }, [script]);
  useEffect(() => {
    if (!poster) return;
    const img = new Image();
    img.src = poster;
    posterImg.current = img;
  }, [poster]);

  // Tijden van zinnen en beeldwissels: uit de audio van de opname, of geschat zonder opname.
  useEffect(() => {
    if (!script) return;
    if (!novaUrl) {
      setCues(buildCues(parts(script), { start: 0.6, end: 0.6 + words / WORDS_PER_SECOND }, []));
      return;
    }
    let cancelled = false;
    (async () => {
      const buffer = await (await fetch(novaUrl)).arrayBuffer();
      const audio = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(buffer);
      const { speech, pauses } = findPauses(audio.getChannelData(0), audio.sampleRate);
      if (!cancelled) setCues(buildCues(parts(script), speech, pauses));
    })().catch((err) => {
      console.error(err);
      if (!cancelled) setError("De audio van de Nova-opname is niet te lezen.");
    });
    return () => {
      cancelled = true;
    };
  }, [script, novaUrl, words]);

  const starts = useMemo(() => partStarts(cues, (script?.stories.length ?? 0) + 2), [cues, script]);

  // Tekenlus: elk animatieframe één beeld. Nova gaat eerst door de bestaande greenscreen-renderer
  // (WebGL) en wordt meteen gekopieerd: een WebGL-canvas is na het tonen leeg.
  const drawState = useRef({ cues, starts, previewAt });
  drawState.current = { cues, starts, previewAt };
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx || !script) return;
    const gl = document.createElement("canvas");
    const copy = document.createElement("canvas");
    const copyCtx = copy.getContext("2d")!;
    const renderer = new GreenScreenRenderer(gl, keySettings, (reason) => setError(`Greenscreen werkt niet: ${reason}`));
    let source: Source | null = null;
    renderer.start(() => source);
    renderer.stop();
    let last = "";
    let frame = 0;
    const tick = () => {
      const v = video.current;
      const hasVideo = !!novaUrl && !!v && v.readyState >= 2;
      source = hasVideo ? v : posterImg.current;
      const size = sourceSize(source);
      const key = `${hasVideo ? v.currentTime : "poster"}/${size?.width}`;
      if (size && key !== last) {
        renderer.draw();
        copy.width = size.width;
        copy.height = size.height;
        copyCtx.drawImage(gl, 0, 0);
        last = key;
      }
      const { cues, starts, previewAt } = drawState.current;
      const t = hasVideo ? v.currentTime : previewAt !== null ? (performance.now() - previewAt) / 1000 : 0;
      drawFrame(ctx, {
        t,
        cues,
        starts,
        nova: size ? copy : null,
        novaSize: size,
        website,
        stories: script.stories.map((s, i) => ({ ...s, img: images.current[i]?.complete && images.current[i]!.naturalWidth ? images.current[i] : null })),
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      renderer.destroy();
    };
  }, [script, novaUrl, keySettings, website]);

  async function run(kind: Busy, job: () => Promise<void>) {
    setBusy(kind);
    setError("");
    try {
      await job();
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      setStatus("");
    }
  }

  async function json(res: Response) {
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) throw new Error(body.error ?? `Fout ${res.status}`);
    return body;
  }

  const makeScript = () =>
    run("script", async () => {
      setStatus("Het taalmodel schrijft het script…");
      await json(await fetch("/api/tiktok/script", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: picked }) }));
      await load();
    });

  // Anam maakt de MP4 zelf. Nog een keer klikken met dezelfde tekst geeft dezelfde opdracht terug.
  const anamVideo = () =>
    run("anam", async () => {
      setStatus("Anam start de video…");
      const { id } = await json(await fetch("/api/tiktok/render", { method: "POST" }));
      for (;;) {
        await wait(4000);
        const info = await json(await fetch(`/api/tiktok/render?id=${encodeURIComponent(id)}`, { cache: "no-store" }));
        if (info.status === "failed" || info.status === "cancelled") throw new Error(`Anam: ${info.failure ?? info.status}`);
        if (info.file) {
          if (info.truncated) setError("Let op: Anam heeft de video afgekapt. Maak het script korter.");
          break;
        }
        setStatus(`Anam maakt de video… (${info.status})`);
      }
      await load();
    });

  // Terugval: een gewone Anam-sessie, Nova spreekt het hele script in één keer uit, wij nemen de
  // stream op. Dezelfde AnamPresenter als het prototype, met de sessieroute voor staand.
  const liveRecording = () =>
    run("live", async () => {
      if (!script || !liveVideo.current) return;
      let state = "";
      const presenter = new AnamPresenter(
        liveVideo.current,
        { onState: (s) => (state = s), onSentence: () => {} },
        { ...defaultDeps(), fetch: (input, init) => fetch(input === "/api/anam/session" ? "/api/tiktok/session" : input, init) },
      );
      try {
        setStatus("Verbinden met Anam…");
        if (!(await presenter.connect())) throw new Error("Verbinden afgebroken.");
        const stream = liveVideo.current.srcObject as MediaStream;
        if (!stream.getAudioTracks().length) throw new Error("De Anam-stream heeft geen geluid.");
        const recording = record(stream, recorderType("webm"), 8_000_000);
        await wait(1000);
        setStatus("Nova spreekt het script uit…");
        await presenter.speak(splitSentences(parts(script).join(" ")));
        while (state !== "ready" && state !== "error" && state !== "disconnected") await wait(200);
        await wait(1200);
        const blob = await recording.stop();
        if (state !== "ready") throw new Error("De verbinding viel weg tijdens de opname.");
        setStatus("Opname opslaan…");
        await json(await fetch("/api/tiktok/upload?kind=nova&source=live", { method: "POST", headers: { "content-type": blob.type }, body: blob }));
      } finally {
        await presenter.disconnect();
      }
      await load();
    });

  const ownFile = (file: File) =>
    run("file", async () => {
      setStatus("Bestand opslaan…");
      await json(await fetch("/api/tiktok/upload?kind=nova&source=bestand", { method: "POST", headers: { "content-type": file.type }, body: file }));
      await load();
    });

  const preview = async () => {
    const v = video.current;
    if (novaUrl && v) {
      v.currentTime = 0;
      await v.play();
    } else setPreviewAt(performance.now());
  };

  // Exporteren: de opname van Nova speelt één keer af, het canvas en haar geluid gaan samen in een
  // MediaRecorder. Daarna maakt FFmpeg op de server er een nette MP4 van. Houd dit tabblad in beeld.
  const exportVideo = () =>
    run("export", async () => {
      const v = video.current;
      if (!v || !canvas.current || !novaUrl) return;
      v.pause();
      v.currentTime = 0;
      await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
      const audio = (v as HTMLVideoElement & { captureStream(): MediaStream }).captureStream().getAudioTracks();
      const stream = new MediaStream([...canvas.current.captureStream(30).getVideoTracks(), ...audio]);
      const recording = record(stream, recorderType("mp4"), 12_000_000);
      setStatus("Opnemen… houd dit tabblad in beeld.");
      await wait(300);
      await v.play();
      await new Promise((r) => v.addEventListener("ended", r, { once: true }));
      await wait(700);
      const blob = await recording.stop();
      setStatus("FFmpeg maakt de MP4…");
      const body = await json(await fetch("/api/tiktok/upload?kind=export", { method: "POST", headers: { "content-type": blob.type }, body: blob }));
      setResult({ ...body, url: URL.createObjectURL(blob), type: blob.type });
    });

  const uncleared = script?.stories.filter((s) => s.image && !s.imageCleared) ?? [];

  return (
    <main className="tt">
      <header>
        <h1>Nova voor TikTok</h1>
        <p>
          Tijdelijke opnamepagina. Nieuws: <b>{data?.newsMode ?? "…"}</b>
          {data?.newsMode === "test" && " (vaste testselectie: zet NEWS_MODE=live voor het nieuws van vandaag)"}
        </p>
      </header>

      {(status || error) && <p className={error ? "tt-error" : "tt-status"} role="status">{error || status}</p>}

      <div className="tt-grid">
        <div className="tt-steps">
          <section>
            <h2>1. Berichten en script</h2>
            <ul className="tt-candidates">
              {data?.candidates.map((c) => (
                <li key={c.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={picked.includes(c.id)}
                      disabled={!picked.includes(c.id) && picked.length >= 3}
                      onChange={(e) => setPicked((p) => (e.target.checked ? [...p, c.id] : p.filter((id) => id !== c.id)))}
                    />
                    <span>{c.title}</span>
                    <small>
                      {c.publisher}, {new Date(c.published).toLocaleString("nl-NL", { dateStyle: "medium", timeStyle: "short" })}
                    </small>
                  </label>
                </li>
              ))}
            </ul>
            <button className="tt-btn" onClick={makeScript} disabled={!!busy || picked.length !== 3}>
              {script ? "Nieuw script voor deze drie" : "Script maken"}
            </button>

            {script && (
              <div className="tt-script">
                <p className="tt-meta">
                  {words} woorden, ongeveer {Math.round(words / WORDS_PER_SECOND)} seconden · model {script.model ?? "?"} · prompt {script.promptVersion}
                </p>
                <p>
                  <b>Opening.</b> {script.opening}
                </p>
                {script.stories.map((s, i) => (
                  <div key={s.id} className="tt-story">
                    {s.image && <img src={s.image} alt="" />}
                    <div>
                      <p>
                        <b>
                          {i + 1}. {s.cardTitle}
                        </b>{" "}
                        <a href={s.url} target="_blank" rel="noreferrer">
                          {s.publisher}, {new Date(s.published).toLocaleDateString("nl-NL")}
                        </a>
                      </p>
                      <p>{s.spoken}</p>
                      {s.image && !s.imageCleared && <p className="tt-warn">Beeldrechten nog niet bevestigd (zie README).</p>}
                    </div>
                  </div>
                ))}
                <p>
                  <b>Afsluiting.</b> {script.closing}
                </p>
                <p className="tt-meta">
                  Aanpassen: bewerk <code>public/tiktok/script.json</code> en klik{" "}
                  <button className="tt-link" onClick={() => load()}>
                    Vernieuwen
                  </button>
                  .
                </p>
              </div>
            )}
          </section>

          <section>
            <h2>2. Nova opnemen</h2>
            {script?.nova && (
              <p className="tt-meta">
                Opname: <code>{script.nova.file}</code> ({script.nova.source})
              </p>
            )}
            {data?.novaStale && <p className="tt-warn">Het script is veranderd na deze opname. Neem Nova opnieuw op.</p>}
            <div className="tt-row">
              <button className="tt-btn" onClick={anamVideo} disabled={!!busy || !script}>
                Anam maakt de video
              </button>
              <button className="tt-btn tt-secondary" onClick={liveRecording} disabled={!!busy || !script}>
                Live opnemen (terugval)
              </button>
              <label className="tt-btn tt-secondary">
                Eigen bestand
                <input type="file" accept="video/*" hidden disabled={!!busy || !script} onChange={(e) => e.target.files?.[0] && ownFile(e.target.files[0])} />
              </label>
            </div>
            <p className="tt-meta">Beide Anam-knoppen kosten Anam-tegoed (ongeveer één minuut).</p>
          </section>

          <section>
            <h2>3. Video</h2>
            <div className="tt-row">
              <button className="tt-btn tt-secondary" onClick={preview} disabled={!!busy || !script}>
                {novaUrl ? "Afspelen" : "Voorbeeld zonder stem"}
              </button>
              <button className="tt-btn" onClick={exportVideo} disabled={!!busy || !novaUrl}>
                Exporteren als MP4
              </button>
            </div>
            {uncleared.length > 0 && <p className="tt-warn">{uncleared.length} afbeelding(en) zonder bevestigde beeldrechten. Niet publiceren voordat dat geregeld is.</p>}
            {starts.length > 0 && cues.length > 0 && (
              <p className="tt-meta">
                {novaUrl ? "Gemeten op de stem" : "Geschat"}: {cues.length} ondertitels, wissels op{" "}
                {starts
                  .slice(1)
                  .map((s) => `${s.toFixed(1)} s`)
                  .join(", ")}
              </p>
            )}
            {result && (
              <p className="tt-result">
                {result.mp4 ? (
                  <>
                    Klaar: <code>{result.mp4}</code>
                  </>
                ) : (
                  <>Geen MP4: {result.error}</>
                )}{" "}
                <a href={result.url} download={`nova-tiktok.${result.type.includes("mp4") ? "mp4" : "webm"}`}>
                  Opname downloaden
                </a>
              </p>
            )}
          </section>
        </div>

        <div className="tt-preview">
          <canvas ref={canvas} width={W} height={H} />
          {novaUrl && <video ref={video} src={novaUrl} playsInline preload="auto" />}
          <video ref={liveVideo} playsInline autoPlay className="tt-hidden" />
        </div>
      </div>
    </main>
  );
}
