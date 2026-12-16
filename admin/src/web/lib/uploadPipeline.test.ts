import { describe, expect, it } from 'vitest';
import { averageColorHex, cameraName, fitWithin, isLikelyImage, toIsoDate, uploadFilename } from './uploadPipeline';

describe('fitWithin', () => {
  it('never upscales', () => expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 }));
  it('leaves an image exactly at the cap alone', () => expect(fitWithin(4000, 3000)).toEqual({ width: 4000, height: 3000 }));
  it('scales landscape by the long edge', () => expect(fitWithin(8000, 6000)).toEqual({ width: 4000, height: 3000 }));
  it('scales portrait by the long edge', () => expect(fitWithin(3000, 6000)).toEqual({ width: 2000, height: 4000 }));
  it('keeps at least 1px on extreme panoramas', () => expect(fitWithin(40000, 3)).toEqual({ width: 4000, height: 1 }));
});

describe('averageColorHex', () => {
  it('averages opaque pixels into #rrggbb', () => expect(averageColorHex([255, 0, 0, 255, 0, 0, 255, 255])).toBe('#800080'));
  it('ignores fully transparent pixels', () => expect(averageColorHex([10, 20, 30, 255, 255, 255, 255, 0])).toBe('#0a141e'));
  it('falls back to grey with no data', () => expect(averageColorHex([])).toBe('#808080'));
  it('matches the API colour format', () => expect(averageColorHex([1, 2, 3, 255])).toMatch(/^#[0-9a-f]{6}$/));
});

describe('uploadFilename', () => {
  it('swaps the extension for .jpg', () => expect(uploadFilename('DSC_0025.PNG')).toBe('DSC_0025.jpg'));
  it('strips directories', () => expect(uploadFilename('C:\\pics\\a b.heic')).toBe('a b.jpg'));
  it('handles no extension and dotfiles', () => {
    expect(uploadFilename('shot')).toBe('shot.jpg');
    expect(uploadFilename('.hidden')).toBe('.hidden.jpg');
  });
  it('keeps inner dots', () => expect(uploadFilename('a.b.c.webp')).toBe('a.b.c.jpg'));
});

describe('exif helpers', () => {
  it('cameraName avoids repeating the make', () => {
    expect(cameraName('Canon', 'Canon EOS R5')).toBe('Canon EOS R5');
    expect(cameraName('SONY', 'ILCE-7M4')).toBe('SONY ILCE-7M4');
    expect(cameraName(undefined, undefined)).toBeUndefined();
    expect(cameraName('Leica', '')).toBe('Leica');
  });
  it('toIsoDate rejects invalid dates', () => {
    expect(toIsoDate(new Date('2024-05-01T12:00:00Z'))).toBe('2024-05-01T12:00:00.000Z');
    expect(toIsoDate(new Date('nope'))).toBeUndefined();
    expect(toIsoDate(undefined)).toBeUndefined();
  });
  it('treats EXIF dates before 1990 as missing (unset camera clocks)', () => {
    expect(toIsoDate(new Date('1970-01-01T00:00:00Z'))).toBeUndefined();
    expect(toIsoDate(new Date('1989-12-31T12:00:00Z'))).toBeUndefined();
    expect(toIsoDate(new Date('1990-06-01T12:00:00Z'))).toBe('1990-06-01T12:00:00.000Z');
  });
  it('isLikelyImage checks mime or extension', () => {
    expect(isLikelyImage(new File([''], 'a.HEIC'))).toBe(true);
    expect(isLikelyImage(new File([''], 'a.txt', { type: 'text/plain' }))).toBe(false);
    expect(isLikelyImage(new File([''], 'noext', { type: 'image/webp' }))).toBe(true);
  });
});
