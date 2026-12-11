import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readScript, saveScript, scriptHash, TIKTOK_DIR } from '@/lib/tiktok';

// Opnames uit de browser naar schijf. Alleen in de ontwikkelserver.
// ?kind=nova&source=live|bestand  Nova zelf (live-opname of een eigen bestand), naast het script.
// ?kind=export                    de samengestelde video. FFmpeg maakt er een nette MP4 van
//                                 (H.264/AAC, 1080x1920, vaste 30 fps) in tiktok-export/.

const EXPORT_DIR = path.join(process.cwd(), 'tiktok-export');

function ext(type: string) {
  return type.includes('mp4') ? 'mp4' : type.includes('quicktime') ? 'mov' : 'webm';
}

function ffmpeg(input: string, output: string) {
  const args = [
    '-y', '-i', input,
    '-vf', 'fps=30,scale=1080:1920:flags=lanczos:out_range=tv,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-profile:v', 'high',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
    '-movflags', '+faststart', output,
  ];
  return new Promise<string | null>((resolve) => {
    const child = spawn(process.env.FFMPEG_PATH || 'ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    child.stderr.on('data', (d) => (log = (log + d).slice(-2000)));
    child.on('error', () => resolve('FFmpeg is niet gevonden. Installeer FFmpeg (of zet FFMPEG_PATH) en exporteer opnieuw.'));
    child.on('close', (code) => resolve(code === 0 ? null : `FFmpeg faalde: ${log.slice(-400)}`));
  });
}

export async function POST(req: Request) {
  if (process.env.NODE_ENV !== 'development') return new Response(null, { status: 404 });
  const url = new URL(req.url);
  const kind = url.searchParams.get('kind');
  const type = req.headers.get('content-type') ?? '';
  const data = Buffer.from(await req.arrayBuffer());
  if (!data.length) return Response.json({ error: 'Lege opname.' }, { status: 400 });

  if (kind === 'nova') {
    const source = url.searchParams.get('source') === 'bestand' ? 'bestand' : 'live';
    const name = `nova-${source}.${ext(type)}`;
    await mkdir(TIKTOK_DIR, { recursive: true });
    await writeFile(path.join(TIKTOK_DIR, name), data);
    const script = await readScript();
    if (script) await saveScript({ ...script, nova: { file: `/tiktok/${name}`, source, scriptHash: scriptHash(script) } });
    return Response.json({ file: `/tiktok/${name}` });
  }

  if (kind === 'export') {
    await mkdir(EXPORT_DIR, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const raw = path.join(EXPORT_DIR, `nova-tiktok-${stamp}-opname.${ext(type)}`);
    const mp4 = path.join(EXPORT_DIR, `nova-tiktok-${stamp}.mp4`);
    await writeFile(raw, data);
    const error = await ffmpeg(raw, mp4);
    return Response.json({ raw: path.relative(process.cwd(), raw), mp4: error ? null : path.relative(process.cwd(), mp4), error });
  }

  return Response.json({ error: 'Onbekende opname.' }, { status: 400 });
}
