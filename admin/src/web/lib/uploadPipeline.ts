import exifr from 'exifr';

/** Long-edge cap for uploaded images. Anything smaller is never upscaled. */
export const MAX_EDGE = 4000;
export const JPEG_QUALITY = 0.9;
export const SAMPLE_SIZE = 16;
export const MIN_EXIF_YEAR = 1990;
export const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];

export interface Dimensions {
  width: number;
  height: number;
}

/** Scale so the long edge is at most `maxEdge`; never upscale; always at least 1px per side. */
export function fitWithin(width: number, height: number, maxEdge = MAX_EDGE): Dimensions {
  const long = Math.max(width, height);
  if (long <= maxEdge) return { width, height };
  const scale = maxEdge / long;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

/** Average RGBA pixel data (ignoring fully transparent pixels) into a `#rrggbb` string. Empty data gives mid-grey. */
export function averageColorHex(data: ArrayLike<number>): string {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    if ((data[i + 3] ?? 255) === 0) continue;
    r += data[i] ?? 0;
    g += data[i + 1] ?? 0;
    b += data[i + 2] ?? 0;
    n++;
  }
  if (n === 0) return '#808080';
  return `#${hex2(r / n)}${hex2(g / n)}${hex2(b / n)}`;
}

/** The upload is always re-encoded as JPEG, so the sent filename gets a .jpg extension. The server only uses it for the id stem. */
export function uploadFilename(original: string): string {
  const base = original.split(/[\\/]/).pop() ?? original;
  const dot = base.lastIndexOf('.');
  const stem = (dot > 0 ? base.slice(0, dot) : base).trim() || 'photo';
  return `${stem.slice(0, 200)}.jpg`;
}

/** Combine EXIF make+model without repeating the make ("Canon" + "Canon EOS R5" -> "Canon EOS R5"). */
export function cameraName(make?: unknown, model?: unknown): string | undefined {
  const mk = typeof make === 'string' ? make.trim() : '';
  const md = typeof model === 'string' ? model.trim() : '';
  if (!md) return mk || undefined;
  if (!mk || md.toLowerCase().startsWith(mk.toLowerCase())) return md;
  return `${mk} ${md}`;
}

/** EXIF date to ISO string, or undefined if missing/invalid. */
export function toIsoDate(d: unknown): string | undefined {
  const date = d instanceof Date ? d : typeof d === 'string' ? new Date(d) : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  // Cameras with an unset clock write 1970/1980-ish dates; treat anything before 1990 as "no date".
  if (date.getUTCFullYear() < MIN_EXIF_YEAR) return undefined;
  return date.toISOString();
}

export function isLikelyImage(file: File): boolean {
  return ACCEPTED_TYPES.includes(file.type) || /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name);
}

export interface ProcessedImage {
  blob: Blob;
  filename: string;
  width: number;
  height: number;
  color: string;
  date?: string;
  camera?: string;
  lens?: string;
}

export class DecodeError extends Error {}

async function readExif(file: File): Promise<{ date?: string; camera?: string; lens?: string }> {
  try {
    const t = await exifr.parse(file, { pick: ['DateTimeOriginal', 'Make', 'Model', 'LensModel'] });
    if (!t) return {};
    const lens = typeof t.LensModel === 'string' && t.LensModel.trim() ? t.LensModel.trim() : undefined;
    return { date: toIsoDate(t.DateTimeOriginal), camera: cameraName(t.Make, t.Model), lens };
  } catch {
    return {}; // unreadable EXIF is not fatal
  }
}

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}
function ctxOf(c: AnyCanvas) {
  const ctx = c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new DecodeError('Canvas is not available in this browser');
  return ctx;
}
/** Safari/iOS keeps canvas backing stores alive until GC; zeroing the size frees them promptly during big batches. */
function releaseCanvas(c: AnyCanvas) {
  c.width = 0;
  c.height = 0;
}
function toJpeg(c: AnyCanvas): Promise<Blob> {
  if ('convertToBlob' in c) return c.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new DecodeError('JPEG encoding failed'))), 'image/jpeg', JPEG_QUALITY));
}

/**
 * Decode (honouring EXIF orientation), downscale to MAX_EDGE, and ALWAYS re-encode to JPEG: re-encoding through a canvas is
 * what drops GPS and every other EXIF block. EXIF is read first from the untouched original.
 */
export async function processImage(file: File): Promise<ProcessedImage> {
  const exif = await readExif(file);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new DecodeError(
      /hei[cf]/i.test(file.type + file.name) ? 'This browser cannot decode HEIC. Export it as JPEG first.' : 'This file could not be decoded as an image.',
    );
  }
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = makeCanvas(width, height);
    const ctx = ctxOf(canvas);
    ctx.fillStyle = '#ffffff'; // flatten transparency (PNG/WebP) instead of letting it go black
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await toJpeg(canvas);

    const small = makeCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
    const sctx = ctxOf(small);
    sctx.drawImage(bitmap, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const color = averageColorHex(sctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data);
    releaseCanvas(canvas);
    releaseCanvas(small);
    return { blob, filename: uploadFilename(file.name), width, height, color, ...exif };
  } finally {
    bitmap.close();
  }
}
