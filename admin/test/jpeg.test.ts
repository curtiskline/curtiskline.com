import { describe, expect, it } from 'vitest';
import { hasJpegMagic, JpegError, MAX_EDGE, stripJpeg } from '../src/worker/jpeg';
import { app0Jfif, app0Jfxx, app1Exif, app1Xmp, app2Icc, app2Mpf, app14Adobe, com, dirtyBefore, dht, dqt, iccProfile, makeJpeg, seg, sof, sos, text } from './jpeg-builder';

const JFIF_DEFAULT = Uint8Array.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const kind = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof JpegError) return e.kind;
    throw e;
  }
  return null;
};
const find = (hay: Uint8Array, needle: number[]) => {
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((n, k) => hay[i + k] === n)) return i;
  return -1;
};
const strip = (before: number[][]) => stripJpeg(makeJpeg({ before }));

describe('hasJpegMagic', () => {
  it('accepts FF D8 FF and rejects other data', () => {
    expect(hasJpegMagic(makeJpeg())).toBe(true);
    expect(hasJpegMagic(new TextEncoder().encode('GIF89a....'))).toBe(false);
    expect(hasJpegMagic(new Uint8Array([0xff, 0xd8]))).toBe(false);
  });
});

describe('stripJpeg: structure and dimensions', () => {
  it('reads width/height from SOF0/1/2 and never confuses DHT for a frame header', () => {
    expect(stripJpeg(makeJpeg({ width: 2774, height: 2763 }))).toMatchObject({ width: 2774, height: 2763 });
    expect(stripJpeg(makeJpeg({ width: 640, height: 480, sofMarker: 0xc2 }))).toMatchObject({ width: 640, height: 480 });
    expect(stripJpeg(makeJpeg({ width: 10, height: 20, sofMarker: 0xc1 }))).toMatchObject({ width: 10, height: 20 });
  });

  it('preserves entropy-coded data including FF00 stuffing and RST markers, and handles multiple scans', () => {
    const entropy = [0x01, 0xff, 0x00, 0x02, 0xff, 0xd3, 0x03, 0xff, 0xff, 0x00, 0x04];
    expect(stripJpeg(makeJpeg({ entropy })).bytes).toEqual(makeJpeg({ entropy, before: [app0Jfif()] }));
    expect(stripJpeg(makeJpeg({ before: [app1Exif()], secondScan: true })).bytes).toEqual(makeJpeg({ secondScan: true }));
  });

  it('drops anything appended after EOI', () => {
    const r = stripJpeg(makeJpeg({ trailer: [...new TextEncoder().encode('HIDDEN-PAYLOAD')] }));
    expect(text(r.bytes)).not.toContain('HIDDEN-PAYLOAD');
    expect([r.bytes.at(-2), r.bytes.at(-1)]).toEqual([0xff, 0xd9]);
  });

  it('accepts fill bytes (FF FF) before a marker', () => {
    const j = makeJpeg({ before: [] });
    expect(stripJpeg(Uint8Array.from([...j.subarray(0, 2), 0xff, 0xff, ...j.subarray(2)]))).toMatchObject({ width: 300, height: 200 });
  });

  it('rejects non-JPEG, truncated and malformed input as "malformed"', () => {
    const ok = makeJpeg();
    for (const bad of [new TextEncoder().encode('not a jpeg'), ok.subarray(0, ok.length - 2), ok.subarray(0, 12)]) expect(kind(() => stripJpeg(bad))).toBe('malformed');
    expect(() => stripJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]))).toThrow(/frame header/);
    expect(() => stripJpeg(makeJpeg({ width: 0 }))).toThrow(/zero width/);
    const noSof = Uint8Array.from([0xff, 0xd8, ...sos(), 1, 2, 3, 0xff, 0xd9]);
    expect(() => stripJpeg(noSof)).toThrow(/before a frame header/);
    expect(() => stripJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0xff, 0xd9]))).toThrow(/Invalid segment length/);
    expect(() => stripJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]))).toThrow(JpegError);
  });

  it('rejects a second frame header', () => {
    const j = Uint8Array.from([0xff, 0xd8, ...sof(500, 400), ...sof(8, 8), ...sos(), 5, 0xff, 0xd9]);
    expect(() => stripJpeg(j)).toThrow(/Multiple frame headers/);
  });
});

describe('stripJpeg: whitelist rebuild', () => {
  it('always synthesizes ONE 18-byte JFIF APP0 right after SOI, with a 1:1 default when the source has none', () => {
    for (const before of [[], [app0Jfif()], [app0Jfxx()], [app1Exif()]]) {
      const out = strip(before).bytes;
      expect([...out.subarray(0, 2)]).toEqual([0xff, 0xd8]);
      expect([...out.subarray(2, 20)]).toEqual([...JFIF_DEFAULT]);
      expect(text(out).match(/JFIF\0/g)).toHaveLength(1);
    }
  });

  it('carries over valid source density, and ignores a JFIF thumbnail / junk', () => {
    const src = seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 2, 0x00, 0x48, 0x00, 0x48, 2, 2, ...new Array(12).fill(0x41)]); // 72 dpi + a 2x2 "thumbnail"
    const out = strip([src]).bytes;
    expect([...out.subarray(2, 20)]).toEqual([0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 2, 0, 0x48, 0, 0x48, 0, 0]);
    expect(text(out)).not.toContain('AAAA');
    const badDensity = seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 9, 0, 0, 0, 0, 0, 0]);
    expect([...strip([badDensity]).bytes.subarray(2, 20)]).toEqual([...JFIF_DEFAULT]);
  });

  it('drops EXIF, XMP, IPTC, COM, JFXX, MPF and unknown APPn', () => {
    const r = strip(dirtyBefore());
    const out = text(r.bytes);
    for (const secret of ['GPS-SECRET-LOCATION', 'XMP-SECRET', 'IPTC-SECRET', 'COMMENT-SECRET', 'OTHER-APP-SEGMENT', 'Exif', 'JFXX', 'MPF']) expect(out).not.toContain(secret);
    expect(out).toContain('ICC_PROFILE\0');
    expect(out).toContain('Adobe');
    expect(r.removed).toEqual([0xe0, 0xe1, 0xe1, 0xe2, 0xed, 0xe5, 0xfe, 0xe0]);
    expect(strip([app2Mpf(), com('hello')]).removed).toEqual([0xe2, 0xfe]);
  });

  it('keeps Adobe APP14 only with the exact standard 12-byte payload', () => {
    expect(find(strip([app14Adobe()]).bytes, [0x41, 0x64, 0x6f, 0x62, 0x65])).toBeGreaterThan(0);
    const long = seg(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 1, 0x4a, 0x55, 0x4e, 0x4b]);
    const short = seg(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100]);
    expect(text(strip([long]).bytes)).not.toContain('JUNK');
    expect(find(strip([long]).bytes, [0x41, 0x64, 0x6f, 0x62, 0x65])).toBe(-1);
    expect(find(strip([short]).bytes, [0x41, 0x64, 0x6f, 0x62, 0x65])).toBe(-1);
    expect(strip([app14Adobe(), app14Adobe()]).removed).toEqual([0xee]); // a duplicate is dropped
  });

  it('keeps a valid single-chunk ICC profile and silently drops anything else', () => {
    const iccMarker = [0x49, 0x43, 0x43, 0x5f];
    expect(find(strip([app2Icc()]).bytes, iccMarker)).toBeGreaterThan(0);
    expect(find(strip([app2Icc({ seq: 1, total: 2 })]).bytes, iccMarker)).toBe(-1); // multi-chunk
    expect(find(strip([app2Icc({ seq: 2, total: 2 })]).bytes, iccMarker)).toBe(-1);
    expect(find(strip([app2Icc({ profile: iccProfile(100) })]).bytes, iccMarker)).toBe(-1); // shorter than a header
    const noAcsp = iccProfile();
    noAcsp.splice(36, 4, 0, 0, 0, 0);
    expect(find(strip([app2Icc({ profile: noAcsp })]).bytes, iccMarker)).toBe(-1);
    expect(find(strip([app2Icc({ profile: iccProfile(65_000) })]).bytes, iccMarker)).toBeGreaterThan(0); // fits in one segment
    expect(strip([app2Icc(), app2Icc()]).removed).toEqual([0xe2]);
  });

  it('rejects junk hidden inside DQT / DHT / DRI / SOF / SOS segments (exact-length validation)', () => {
    const base = (seg1: number[]) => Uint8Array.from([0xff, 0xd8, ...seg1, ...dqt(), ...sof(10, 10), ...dht(), ...sos(), 1, 0xff, 0xd9]);
    expect(kind(() => stripJpeg(base(seg(0xdb, [0, ...new Array(64).fill(1), 0x4a, 0x55, 0x4e, 0x4b]))))).toBe('malformed'); // DQT with trailing junk
    expect(kind(() => stripJpeg(base(seg(0xc4, [0, ...new Array(16).fill(0), 0x4a]))))).toBe('malformed'); // DHT with trailing junk
    expect(kind(() => stripJpeg(base(seg(0xdd, [0, 5, 6, 7]))))).toBe('malformed'); // DRI longer than 2
    expect(() => stripJpeg(base(seg(0xdd, [0, 5])))).not.toThrow();
    const longSos = Uint8Array.from([0xff, 0xd8, ...dqt(), ...sof(10, 10), ...seg(0xda, [1, 1, 0, 0, 63, 0, 9, 9, 9]), 1, 0xff, 0xd9]);
    expect(kind(() => stripJpeg(longSos))).toBe('malformed');
    const longSof = Uint8Array.from([0xff, 0xd8, ...dqt(), ...seg(0xc0, [8, 0, 10, 0, 10, 1, 1, 0x11, 0, 9, 9]), ...sos(), 1, 0xff, 0xd9]);
    expect(kind(() => stripJpeg(longSof))).toBe('malformed');
  });
});

describe('stripJpeg: rejected markers and sizes ("unsupported")', () => {
  const withMarker = (marker: number, payload = [0, 0]) => Uint8Array.from([0xff, 0xd8, ...dqt(), ...sof(10, 10), ...seg(marker, payload), ...sos(), 1, 0xff, 0xd9]);

  it('rejects every non-whitelisted marker', () => {
    // other SOFs, DAC, DNL, DHP, EXP, JPGn, TEM, reserved
    for (const m of [0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf, 0xcc, 0xdc, 0xde, 0xdf, 0xf0, 0xf5, 0xfd, 0x01, 0x02, 0x60, 0xbf]) {
      expect(kind(() => stripJpeg(withMarker(m))), `marker ${m.toString(16)}`).toBe('unsupported');
    }
  });
  it('rejects a non-baseline/progressive frame (SOF3) and 12-bit data', () => {
    expect(kind(() => stripJpeg(makeJpeg({ sofMarker: 0xc3 })))).toBe('unsupported');
    const twelve = Uint8Array.from([0xff, 0xd8, ...dqt(), ...seg(0xc1, [12, 0, 10, 0, 10, 1, 1, 0x11, 0]), ...sos(), 1, 0xff, 0xd9]);
    expect(kind(() => stripJpeg(twelve))).toBe('unsupported');
  });
  it('accepts RSTn outside data and DRI', () => {
    expect(() => stripJpeg(withMarker(0xdd))).not.toThrow();
  });
  it('rejects oversized dimensions (edge > 12000 or > 100 megapixels) and accepts the limits', () => {
    expect(kind(() => stripJpeg(makeJpeg({ width: MAX_EDGE + 1, height: 10 })))).toBe('unsupported');
    expect(kind(() => stripJpeg(makeJpeg({ width: 10, height: MAX_EDGE + 1 })))).toBe('unsupported');
    expect(kind(() => stripJpeg(makeJpeg({ width: 12000, height: 8334 })))).toBe('unsupported'); // 100,008,000 px
    expect(stripJpeg(makeJpeg({ width: 12000, height: 8333 }))).toMatchObject({ width: 12000, height: 8333 });
  });
});
