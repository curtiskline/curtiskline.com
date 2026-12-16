import { beforeEach, describe, expect, it } from 'vitest';
import { getMeta, makeHarness, NOW, q, resetData, seed, type Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
  await resetData();
  h = await makeHarness();
});

describe('sections', () => {
  beforeEach(() => seed([{ id: 'p1' }, { id: 'p2' }, { id: 't1', section: 'travel' }]));

  it('GET lists in order with photoCount', async () => {
    expect((await h.json('GET', '/api/sections')).body.sections).toEqual([
      { id: 'burning-man', title: 'Burning Man', description: 'Dust and fire', cover: null, order: 1, photoCount: 2 },
      { id: 'travel', title: 'Travel', description: null, cover: null, order: 2, photoCount: 1 },
    ]);
  });

  it('POST creates at the end, rejects bad slugs and duplicates', async () => {
    const r = await h.json('POST', '/api/sections', { id: 'camping', title: 'Camping', description: 'Tents' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: 'camping', order: 3, photoCount: 0, description: 'Tents' });
    expect((await h.json('POST', '/api/sections', { id: 'camping', title: 'Again' })).status).toBe(409);
    expect((await h.json('POST', '/api/sections', { id: 'Bad Slug', title: 'x' })).status).toBe(400);
    expect((await h.json('POST', '/api/sections', { id: 'ok', title: '' })).status).toBe(400);
    expect(Number(await getMeta('change_seq'))).toBeGreaterThan(0);
  });

  it('PATCH updates title/description and validates the cover is in the section', async () => {
    const r = await h.json('PATCH', '/api/sections/burning-man', { title: 'BRC', description: '', cover: 'p1' });
    expect(r.body).toMatchObject({ title: 'BRC', description: null, cover: 'p1' });
    expect((await h.json('PATCH', '/api/sections/burning-man', { cover: 't1' })).status).toBe(400);
    expect((await h.json('PATCH', '/api/sections/burning-man', { cover: 'ghost' })).status).toBe(400);
    expect((await h.json('PATCH', '/api/sections/burning-man', { cover: null })).body.cover).toBeNull();
    expect((await h.json('PATCH', '/api/sections/ghost', { title: 'x' })).status).toBe(404);
    expect((await h.json('PATCH', '/api/sections/travel', { id: 'renamed' })).status).toBe(400);
  });

  it('PUT /sections/order requires a full permutation and renumbers 1..n', async () => {
    expect((await h.json('PUT', '/api/sections/order', { ids: ['travel', 'burning-man'] })).status).toBe(200);
    expect((await h.json('GET', '/api/sections')).body.sections.map((s: { id: string; order: number }) => [s.id, s.order])).toEqual([['travel', 1], ['burning-man', 2]]);
    expect((await h.json('PUT', '/api/sections/order', { ids: ['travel'] })).status).toBe(400);
    expect((await h.json('PUT', '/api/sections/order', { ids: ['travel', 'travel'] })).status).toBe(400);
    expect((await h.json('PUT', '/api/sections/order', { ids: ['travel', 'ghost'] })).status).toBe(400);
  });

  it('DELETE is 409 while photos remain, 200 when empty', async () => {
    const blocked = await h.json('DELETE', '/api/sections/travel');
    expect(blocked.status).toBe(409);
    await h.json('DELETE', '/api/photos/t1');
    expect((await h.json('DELETE', '/api/sections/travel')).status).toBe(200);
    expect((await h.json('DELETE', '/api/sections/travel')).status).toBe(404);
  });
});

describe('tags', () => {
  beforeEach(() =>
    seed([
      { id: 'p1', tags: ['desert', 'art', '2025'] },
      { id: 'p2', tags: ['desert', '2025', '2024'] },
      { id: 'p3', tags: ['night'] },
    ]),
  );
  const tagsOf = async (id: string) => (await q('SELECT tag FROM photo_tags WHERE photo_id = ?1 ORDER BY tag', id)).map((r) => r.tag);

  it('GET returns the vocabulary with counts and groups, then year tags flagged isYear', async () => {
    const { tags } = (await h.json('GET', '/api/tags')).body;
    expect(tags).toEqual([
      { slug: 'art', group: 'subject', count: 1, isYear: false },
      { slug: 'desert', group: 'subject', count: 2, isYear: false },
      { slug: 'interfuse', group: 'event', count: 0, isYear: false },
      { slug: 'nevada', group: 'place', count: 0, isYear: false },
      { slug: 'night', group: 'mood', count: 1, isYear: false },
      { slug: '2024', group: null, count: 1, isYear: true },
      { slug: '2025', group: null, count: 2, isYear: true },
    ]);
  });

  it('POST creates (201), rejects years, bad slugs, bad groups and duplicates', async () => {
    expect(await h.json('POST', '/api/tags', { slug: 'sunset', group: 'mood' })).toMatchObject({ status: 201, body: { slug: 'sunset', group: 'mood', count: 0, isYear: false } });
    expect((await h.json('POST', '/api/tags', { slug: 'plain' })).body.group).toBeNull();
    expect((await h.json('POST', '/api/tags', { slug: '2026' })).status).toBe(400);
    expect((await h.json('POST', '/api/tags', { slug: 'Bad_Slug' })).status).toBe(400);
    expect((await h.json('POST', '/api/tags', { slug: 'x', group: 'weird' })).status).toBe(400);
    expect((await h.json('POST', '/api/tags', { slug: 'sunset' })).status).toBe(409);
  });

  it('PATCH changes group, and renames by repointing photo_tags', async () => {
    expect((await h.json('PATCH', '/api/tags/desert', { group: 'place' })).body).toMatchObject({ merged: false, tag: { slug: 'desert', group: 'place', count: 2 } });
    expect((await h.json('PATCH', '/api/tags/desert', { group: null })).body.tag.group).toBeNull();
    const r = await h.json('PATCH', '/api/tags/desert', { slug: 'playa-desert' });
    expect(r.body).toEqual({ merged: false, tag: { slug: 'playa-desert', group: null, count: 2, isYear: false } });
    expect(await tagsOf('p1')).toEqual(['2025', 'art', 'playa-desert']);
    expect(await q('SELECT 1 FROM tags WHERE slug = ?1', 'desert')).toHaveLength(0);
    expect((await h.json('PATCH', '/api/tags/ghost', { group: 'mood' })).status).toBe(404);
    expect((await h.json('PATCH', '/api/tags/art', { slug: '2030' })).status).toBe(400);
    expect((await h.json('PATCH', '/api/tags/art', { slug: 'Not Kebab' })).status).toBe(400);
  });

  it('PATCH to an existing slug MERGES: repoints, dedupes, deletes the old tag, keeps the target group', async () => {
    await h.json('POST', '/api/photos/bulk', { op: 'addTags', ids: ['p1'], tags: ['night'] }); // p1 has desert + night; p2 desert; p3 night
    const r = await h.json('PATCH', '/api/tags/night', { slug: 'desert' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ merged: true, tag: { slug: 'desert', group: 'subject', count: 3 } });
    expect(await tagsOf('p1')).toEqual(['2025', 'art', 'desert']); // no duplicate desert
    expect(await tagsOf('p3')).toEqual(['desert']);
    expect(await q('SELECT 1 FROM tags WHERE slug = ?1', 'night')).toHaveLength(0);
    expect(await q('SELECT 1 FROM photo_tags WHERE tag = ?1', 'night')).toHaveLength(0);
  });

  it('DELETE removes the tag from all photos and reports how many were affected', async () => {
    expect((await h.json('DELETE', '/api/tags/desert')).body).toEqual({ affected: 2 });
    expect(await tagsOf('p1')).toEqual(['2025', 'art']);
    expect(await q('SELECT 1 FROM tags WHERE slug = ?1', 'desert')).toHaveLength(0);
    expect((await h.json('DELETE', '/api/tags/interfuse')).body).toEqual({ affected: 0 });
    expect((await h.json('DELETE', '/api/tags/desert')).status).toBe(404);
    expect(Number(await getMeta('change_seq'))).toBeGreaterThan(0);
  });
});
