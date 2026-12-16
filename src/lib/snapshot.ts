import { readFile } from 'node:fs/promises';

export const DEFAULT_SNAPSHOT_URL = 'https://img.curtiskline.com/_site/snapshot.json';

export interface Snapshot {
  version: 1;
  id: string;
  publishedAt: string;
  sections: ({ id: string } & Record<string, unknown>)[];
  tags: string[];
  photos: ({ id: string; tags?: string[] } & Record<string, unknown>)[];
}

let cached: Promise<Snapshot> | undefined;

async function fetchSnapshot(): Promise<Snapshot> {
  const file = process.env.SNAPSHOT_FILE;
  let text: string;
  let source: string;
  if (file) {
    source = `SNAPSHOT_FILE=${file}`;
    try {
      text = await readFile(file, 'utf-8');
    } catch (e) {
      throw new Error(`Cannot read snapshot (${source}): ${(e as Error).message}`);
    }
  } else {
    const base = process.env.SNAPSHOT_URL || DEFAULT_SNAPSHOT_URL;
    const url = new URL(base);
    url.searchParams.set('cb', Date.now().toString());
    source = base;
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
    } catch (e) {
      throw new Error(`Cannot fetch snapshot from ${source}: ${(e as Error).message}`);
    }
  }
  let json: any;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`Snapshot from ${source} is not valid JSON: ${(e as Error).message}`);
  }
  if (!json || json.version !== 1) {
    throw new Error(`Snapshot from ${source} has unsupported version ${JSON.stringify(json?.version)} (expected 1).`);
  }
  for (const k of ['sections', 'tags', 'photos'] as const) {
    if (!Array.isArray(json[k])) throw new Error(`Snapshot from ${source} is missing array "${k}".`);
  }
  return json as Snapshot;
}

/** Fetched once per build and shared by both collections and build.json. */
export function getSnapshot(): Promise<Snapshot> {
  return (cached ??= fetchSnapshot());
}
