import { describe, expect, it } from 'vitest';
import { SnapshotSchema } from '../src/shared/api';
import { buildSnapshot, serializeSnapshot, type SnapshotPhotoRow } from '../src/worker/snapshot';

const photo = (over: Partial<SnapshotPhotoRow> = {}): SnapshotPhotoRow => ({
  id: 'p', r2_key: 'photos/burning-man/2025/p.jpg', section_id: 'burning-man', title: null, caption: null, alt: 'An alt', taken_at: null,
  width: 100, height: 50, color: '#000000', featured: 0, featured_order: null, position: null, camera: null, lens: null, tags: [], ...over,
});
const sections = [
  { id: 'travel', title: 'Travel', description: null, cover_photo_id: null, sort_order: 2 },
  { id: 'burning-man', title: 'Burning Man', description: 'Dust', cover_photo_id: 'b', sort_order: 1 },
];
const at = new Date('2026-12-16T10:44:00.000Z');

describe('buildSnapshot', () => {
  const snap = buildSnapshot({
    id: '20261216T104400Z', publishedAt: at, sections, vocabulary: ['night', 'art', 'night'],
    photos: [
      photo({ id: 'z', tags: ['night'] }),
      photo({ id: 'b', title: 'Temple', caption: 'Cap', taken_at: '2025-05-18T02:14:56Z', featured: 1, featured_order: 3, position: 2, camera: 'Z6', lens: '35mm', tags: ['2025', 'art', 'art'] }),
      photo({ id: 'a', title: '  ', caption: '', camera: '', section_id: 'travel' }),
    ],
  });

  it('has the documented top-level shape', () => {
    expect(snap.version).toBe(1);
    expect(snap.id).toBe('20261216T104400Z');
    expect(snap.publishedAt).toBe('2026-12-16T10:44:00.000Z');
    expect(snap.tags).toEqual(['art', 'night']);
    expect(SnapshotSchema.safeParse(snap).success).toBe(true);
  });
  it('sorts photos by id and sections by order, with 1-based order carried through', () => {
    expect(snap.photos.map((p) => p.id)).toEqual(['a', 'b', 'z']);
    expect(snap.sections).toEqual([
      { id: 'burning-man', title: 'Burning Man', description: 'Dust', cover: 'b', order: 1 },
      { id: 'travel', title: 'Travel', order: 2 },
    ]);
  });
  it('emits every field for a fully populated photo, tags deduped + sorted, date normalised', () => {
    expect(snap.photos[1]).toEqual({
      id: 'b', key: 'photos/burning-man/2025/p.jpg', section: 'burning-man', title: 'Temple', caption: 'Cap', alt: 'An alt', tags: ['2025', 'art'],
      date: '2025-05-18T02:14:56.000Z', width: 100, height: 50, color: '#000000', featured: true, order: 3, position: 2, camera: 'Z6', lens: '35mm',
    });
  });
  it('omits null / empty optional fields', () => {
    expect(snap.photos[0]).toEqual({ id: 'a', key: 'photos/burning-man/2025/p.jpg', section: 'travel', alt: 'An alt', tags: [], width: 100, height: 50, color: '#000000', featured: false });
    for (const k of ['title', 'caption', 'date', 'camera', 'lens', 'order', 'position']) expect(snap.photos[0]).not.toHaveProperty(k);
  });
  it('drops a cover that is not in the section, and an order on a non-featured photo', () => {
    const s = buildSnapshot({ id: 'x', publishedAt: at, vocabulary: [], sections: [{ ...sections[1]!, cover_photo_id: 'a' }], photos: [photo({ id: 'a', section_id: 'travel', featured_order: 4 })] });
    expect(s.sections[0]).not.toHaveProperty('cover');
    expect(s.photos[0]).not.toHaveProperty('order');
  });
  it('serialises deterministically', () => {
    expect(serializeSnapshot(snap)).toBe(serializeSnapshot(JSON.parse(serializeSnapshot(snap))));
    expect(serializeSnapshot(snap).endsWith('}\n')).toBe(true);
  });
});
