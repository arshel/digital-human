// Het antwoord van /api/explain lezen. Een vraag komt als NDJSON: eerst eventueel
// {"status":"zoeken"} (Nova zoekt achtergrond bij de NOS), dan het antwoord. De knoppen geven gewone
// JSON. Geeft het laatste object dat geen status is, of null.

export async function readExplain(res: Response, onStatus: (status: string) => void): Promise<Record<string, unknown> | null> {
  if (!res.headers.get('content-type')?.includes('ndjson') || !res.body) {
    return res.json().catch(() => null);
  }
  let last: Record<string, unknown> | null = null;
  const take = (line: string) => {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (!value || typeof value !== 'object') return;
    const obj = value as Record<string, unknown>;
    if (typeof obj.status === 'string' && Object.keys(obj).length === 1) onStatus(obj.status);
    else last = obj;
  };
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += value;
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      take(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
    if (done) break;
  }
  take(buffer);
  return last;
}
