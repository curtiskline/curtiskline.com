/**
 * Photo id / R2 key naming. MUST stay identical to scripts/ingest.mjs:
 *   id  = `${kebab(filename stem)}-${first 8 hex of sha256(content)}`
 *   key = `photos/${section}/${year | 'undated'}/${id}.jpg`
 * (ingest hashes the pre-downscale original; the admin hashes the stripped upload, the only bytes it has.)
 */

/** Same transformation as `kebab` in scripts/ingest.mjs. */
export function kebab(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}

/** `DSC_0025.JPG` -> `dsc-0025` (path::basename + extname semantics of ingest.mjs; falls back to `photo`). */
export function filenameStem(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  // Capped so `${stem}-${hash8}` always fits PhotoIdSchema (max 200) with room to spare.
  return kebab(stem).slice(0, 80).replace(/-+$/, '') || 'photo';
}

export async function hash8(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest).slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function photoId(filename: string, hash: string): string {
  return `${filenameStem(filename)}-${hash}`;
}

/** `date` is an ISO string; the folder is its UTC year (ingest uses the local year of the EXIF Date, which differs only around New Year). */
export function photoKey(section: string, date: string | null | undefined, id: string): string {
  const year = date && !Number.isNaN(Date.parse(date)) ? String(new Date(date).getUTCFullYear()) : 'undated';
  return `photos/${section}/${year}/${id}.jpg`;
}

/** Cloudflare Image Transformations URL; same format as src/lib/cfImage.ts in the site. */
export function cfImageUrl(imgHost: string, key: string, width: number): string {
  const params = [`width=${width}`, 'quality=82', 'fit=scale-down', 'format=auto', 'onerror=redirect'].join(',');
  return `${imgHost.replace(/\/+$/, '')}/cdn-cgi/image/${params}/${key.replace(/^\/+/, '')}`;
}

/** `2026-12-16T10:44:00.123Z` -> `20261216T104400Z` */
export function compactIso(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}
