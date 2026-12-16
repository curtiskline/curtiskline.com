/**
 * Strict JPEG re-emitter (pure TypeScript, no Workers APIs).
 *
 * Uploaded files end up in a PUBLIC bucket, so the Worker never copies a segment it has not fully understood. The output is
 * REBUILT from a whitelist; nothing else survives:
 *
 *   SOI
 *   one synthesized 18-byte JFIF APP0 (version 1.1; density units/X/Y carried over from a valid source JFIF header, else 1:1 aspect; no thumbnail)
 *   APP2 ICC_PROFILE   only a single-chunk (1 of 1) profile, <= 64 KB, with the "acsp" signature at profile offset 36
 *   APP14 Adobe        only the exact standard 12-byte payload
 *   DQT / DHT / DRI / SOF0 / SOF1 / SOF2 / SOS   each structurally validated (exact lengths), so no junk can ride inside them
 *   entropy-coded data + RSTn
 *   EOI                anything after it is discarded
 *
 * Dropped silently: every source APP0 (JFIF/JFXX thumbnails), APP1 (EXIF/XMP), APP13, COM, all other APPn, bad or extra ICC / Adobe segments.
 * Rejected (JpegError kind "unsupported", HTTP 422): any other marker (other SOFs, DAC, DNL, DHP, EXP, JPGn, TEM, reserved), 12-bit data,
 * and dimensions over 12000 px per edge or 100 megapixels. Malformed structure is kind "malformed" (HTTP 400).
 *
 * Width/height come from the SOF marker, never from the client.
 */

export type JpegErrorKind = 'malformed' | 'unsupported';

export class JpegError extends Error {
  constructor(
    message: string,
    public kind: JpegErrorKind = 'malformed',
  ) {
    super(message);
  }
}

export interface StrippedJpeg {
  bytes: Uint8Array;
  width: number;
  height: number;
  /** Marker codes (e.g. 0xe1) of segments that were dropped, in file order. */
  removed: number[];
}

export const MAX_EDGE = 12000;
export const MAX_PIXELS = 100_000_000;
const MAX_ICC_BYTES = 64 * 1024;

const EOI = 0xd9;
const SOS = 0xda;

/** True when the bytes start with the JPEG magic number FF D8 FF. */
export function hasJpegMagic(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

const unsupported = (m: string) => new JpegError(m, 'unsupported');

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
function startsWith(b: Uint8Array, off: number, end: number, text: string): boolean {
  if (end - off < text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[off + i] !== text.charCodeAt(i)) return false;
  return true;
}

/** Exactly-fitting DQT: repeated [Pq<<4|Tq][64 or 128 bytes]. */
function validDqt(b: Uint8Array, s: number, e: number): boolean {
  let p = s;
  if (p >= e) return false;
  while (p < e) {
    const pq = b[p]! >> 4;
    if (pq > 1 || (b[p]! & 0x0f) > 3) return false;
    p += 1 + 64 * (pq + 1);
  }
  return p === e;
}

/** Exactly-fitting DHT: repeated [Tc<<4|Th][16 counts][sum(counts) symbols]. */
function validDht(b: Uint8Array, s: number, e: number): boolean {
  let p = s;
  if (p >= e) return false;
  while (p < e) {
    if (p + 17 > e) return false;
    const tc = b[p]! >> 4;
    if (tc > 1 || (b[p]! & 0x0f) > 3) return false;
    let n = 0;
    for (let i = 1; i <= 16; i++) n += b[p + i]!;
    if (n > 256) return false;
    p += 17 + n;
  }
  return p === e;
}

function validIcc(b: Uint8Array, s: number, e: number): boolean {
  if (!startsWith(b, s, e, 'ICC_PROFILE\0')) return false;
  if (b[s + 12] !== 1 || b[s + 13] !== 1) return false; // seq 1 of 1 only
  const profileStart = s + 14;
  const size = e - profileStart;
  if (size < 128 || size > MAX_ICC_BYTES) return false;
  return startsWith(b, profileStart + 36, e, 'acsp');
}

const validAdobe = (b: Uint8Array, s: number, e: number) => e - s === 12 && startsWith(b, s, e, 'Adobe');

/** Synthesized JFIF APP0: 18 bytes. Density is carried over from a structurally valid source JFIF header. */
function jfif(units: number, x: number, y: number): number[] {
  return [0xff, 0xe0, 0x00, 0x10, ...ascii('JFIF\0'), 1, 1, units, x >> 8, x & 0xff, y >> 8, y & 0xff, 0, 0];
}
function sourceDensity(b: Uint8Array, s: number, e: number): [number, number, number] {
  if (e - s >= 14 && startsWith(b, s, e, 'JFIF\0')) {
    const units = b[s + 7]!;
    const x = (b[s + 8]! << 8) | b[s + 9]!;
    const y = (b[s + 10]! << 8) | b[s + 11]!;
    if (units <= 2 && x > 0 && y > 0) return [units, x, y];
  }
  return [0, 1, 1];
}

/**
 * Parse, validate and re-emit the JPEG (see the file header for the exact rules). Throws `JpegError`.
 */
export function stripJpeg(input: Uint8Array): StrippedJpeg {
  if (!hasJpegMagic(input)) throw new JpegError('Not a JPEG (bad magic bytes)');
  const chunks: [number, number][] = []; // verbatim [start, end) ranges of `input` to copy after the synthesized JFIF
  const removed: number[] = [];
  let density: [number, number, number] | null = null;
  let width = 0;
  let height = 0;
  let sawEoi = false;
  let sawScan = false;
  let haveIcc = false;
  let haveAdobe = false;
  let i = 2;

  while (i < input.length) {
    if (input[i] !== 0xff) throw new JpegError(`Expected a marker at offset ${i}`);
    let j = i + 1;
    while (j < input.length && input[j] === 0xff) j++; // fill bytes
    if (j >= input.length) throw new JpegError('Truncated JPEG (dangling marker prefix)');
    const marker = input[j]!;
    if (marker === 0x00) throw new JpegError(`Invalid marker FF00 at offset ${i}`);
    const segStart = j - 1;
    j++;

    if (marker === 0xd8) throw new JpegError('Unexpected second SOI');
    if (marker === EOI) {
      chunks.push([segStart, j]);
      sawEoi = true;
      break;
    }
    if (marker >= 0xd0 && marker <= 0xd7) {
      chunks.push([segStart, j]); // RSTn
      i = j;
      continue;
    }
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const allowed = marker === 0xdb || marker === 0xc4 || marker === 0xdd || marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === SOS;
    if (!isApp && marker !== 0xfe && !allowed) throw unsupported(`Unsupported JPEG marker FF${marker.toString(16).toUpperCase()}`);

    if (j + 2 > input.length) throw new JpegError('Truncated segment length');
    const len = (input[j]! << 8) | input[j + 1]!;
    if (len < 2) throw new JpegError(`Invalid segment length ${len}`);
    const ps = j + 2; // payload start
    const se = j + len; // segment end
    if (se > input.length) throw new JpegError('Truncated segment');

    if (isApp || marker === 0xfe) {
      let keep = false;
      if (marker === 0xe0) {
        if (density === null && startsWith(input, ps, se, 'JFIF\0')) density = sourceDensity(input, ps, se);
      } else if (marker === 0xe2) {
        if (!haveIcc && validIcc(input, ps, se)) (keep = true), (haveIcc = true);
      } else if (marker === 0xee) {
        if (!haveAdobe && validAdobe(input, ps, se)) (keep = true), (haveAdobe = true);
      }
      if (keep) chunks.push([segStart, se]);
      else removed.push(marker);
      i = se;
      continue;
    }

    switch (marker) {
      case 0xdb:
        if (!validDqt(input, ps, se)) throw new JpegError('Malformed DQT segment');
        break;
      case 0xc4:
        if (!validDht(input, ps, se)) throw new JpegError('Malformed DHT segment');
        break;
      case 0xdd:
        if (se - ps !== 2) throw new JpegError('Malformed DRI segment');
        break;
      case 0xc0:
      case 0xc1:
      case 0xc2: {
        if (width !== 0) throw new JpegError('Multiple frame headers (SOF)');
        if (se - ps < 6) throw new JpegError('SOF segment too short');
        const nf = input[ps + 5]!;
        if (nf < 1 || nf > 4 || se - ps !== 6 + 3 * nf) throw new JpegError('Malformed SOF segment');
        if (input[ps] !== 8) throw unsupported('Only 8-bit JPEG is supported');
        height = (input[ps + 1]! << 8) | input[ps + 2]!;
        width = (input[ps + 3]! << 8) | input[ps + 4]!;
        if (width === 0 || height === 0) throw new JpegError('JPEG has zero width or height');
        if (width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) throw unsupported(`Image too large (${width}x${height}; max ${MAX_EDGE}px per edge and ${MAX_PIXELS / 1e6} megapixels)`);
        break;
      }
      case SOS: {
        if (width === 0) throw new JpegError('Scan found before a frame header (SOF)');
        const ns = input[ps]!;
        if (ns < 1 || ns > 4 || se - ps !== 1 + 2 * ns + 3) throw new JpegError('Malformed SOS segment');
        break;
      }
    }
    chunks.push([segStart, se]);

    if (marker === SOS) {
      sawScan = true;
      // Entropy-coded data: copy verbatim until the next real marker (FF xx, xx not 00 and not RSTn; RSTn are part of the data).
      let k = se;
      while (k < input.length) {
        if (input[k] === 0xff) {
          const n = input[k + 1];
          if (n === undefined) throw new JpegError('Truncated entropy-coded data');
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) {
            k += 2;
            continue;
          }
          if (n === 0xff) {
            k += 1;
            continue;
          }
          break;
        }
        k++;
      }
      chunks.push([se, k]);
      i = k;
      continue;
    }
    i = se;
  }

  if (!sawEoi) throw new JpegError('Truncated JPEG (no EOI marker)');
  if (width === 0) throw new JpegError('No frame header (SOF) found');
  if (!sawScan) throw new JpegError('No image scan (SOS) found');

  const head = [0xff, 0xd8, ...jfif(...(density ?? [0, 1, 1]))];
  let total = head.length;
  for (const [s, e] of chunks) total += e - s;
  const bytes = new Uint8Array(total);
  bytes.set(head, 0);
  let pos = head.length;
  for (const [s, e] of chunks) {
    bytes.set(input.subarray(s, e), pos);
    pos += e - s;
  }
  return { bytes, width, height, removed };
}
