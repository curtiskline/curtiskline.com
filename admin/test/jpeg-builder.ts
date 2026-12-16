/** Build tiny synthetic JPEGs (structure only, not decodable pixels) for the JPEG walker and the upload route. */
const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

export const seg = (marker: number, payload: number[]): number[] => [0xff, marker, ...u16(payload.length + 2), ...payload];

export const app0Jfif = () => seg(0xe0, [...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
export const app0Jfxx = () => seg(0xe0, [...ascii('JFXX\0'), 0x10, 1, 2, 3]);
export const app1Exif = (text = 'GPS-SECRET-LOCATION') => seg(0xe1, [...ascii('Exif\0\0'), ...ascii(text)]);
export const app1Xmp = (text = 'XMP-SECRET') => seg(0xe1, [...ascii('http://ns.adobe.com/xap/1.0/\0'), ...ascii(text)]);
/** A minimal but structurally valid ICC payload: 128-byte header with 'acsp' at profile offset 36. */
export const iccProfile = (size = 160): number[] => {
  const p = new Array(size).fill(0);
  p.splice(36, 4, ...ascii('acsp'));
  return p;
};
export const app2Icc = (opts: { seq?: number; total?: number; profile?: number[] } = {}) =>
  seg(0xe2, [...ascii('ICC_PROFILE\0'), opts.seq ?? 1, opts.total ?? 1, ...(opts.profile ?? iccProfile())]);
export const app2Mpf = () => seg(0xe2, [...ascii('MPF\0'), 7, 7, 7]);
export const app13Iptc = () => seg(0xed, [...ascii('Photoshop 3.0\0'), ...ascii('IPTC-SECRET')]);
export const app14Adobe = () => seg(0xee, [...ascii('Adobe'), 0, 100, 0, 0, 0, 0, 1]);
export const app5Other = () => seg(0xe5, ascii('OTHER-APP-SEGMENT'));
export const com = (text = 'COMMENT-SECRET') => seg(0xfe, ascii(text));
export const dqt = () => seg(0xdb, [0, ...new Array(64).fill(8)]);
export const dht = () => seg(0xc4, [0x00, ...new Array(16).fill(0)]);
export const sof = (width: number, height: number, marker = 0xc0) => seg(marker, [8, ...u16(height), ...u16(width), 1, 1, 0x11, 0]);
export const sos = () => seg(0xda, [1, 1, 0, 0, 63, 0]);

export interface JpegParts {
  width?: number;
  height?: number;
  /** Segments placed between SOI and DQT. */
  before?: number[][];
  /** Entropy-coded payload. Includes a stuffed FF00 and an RST marker to exercise the scanner. */
  entropy?: number[];
  /** Raw bytes appended after EOI. */
  trailer?: number[];
  sofMarker?: number;
  /** Extra scan (progressive-style): DHT + SOS + data after the first scan. */
  secondScan?: boolean;
}

export function makeJpeg(p: JpegParts = {}): Uint8Array {
  const entropy = p.entropy ?? [0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78];
  const bytes = [
    0xff, 0xd8,
    ...(p.before ?? [app0Jfif()]).flat(),
    ...dqt(),
    ...sof(p.width ?? 300, p.height ?? 200, p.sofMarker),
    ...dht(),
    ...sos(),
    ...entropy,
    ...(p.secondScan ? [...dht(), ...sos(), 0x9a, 0xbc] : []),
    0xff, 0xd9,
    ...(p.trailer ?? []),
  ];
  return Uint8Array.from(bytes);
}

/** All metadata-bearing segments at once. */
export const dirtyBefore = () => [
  app0Jfif(), app1Exif(), app1Xmp(), app2Icc(), app2Mpf(), app13Iptc(), app14Adobe(), app5Other(), com(), app0Jfxx(),
];

export const text = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
