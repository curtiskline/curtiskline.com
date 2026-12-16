import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_UPLOAD_BYTES } from '../src/shared/api';
import { app0Jfif, app1Exif, app1Xmp, com, dirtyBefore, makeJpeg } from './jpeg-builder';
import { getMeta, jpegFile, makeHarness, NOW, q, resetData, seed, uploadForm, type Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
  await resetData();
  h = await makeHarness();
});

describe('GET /photos filters', () => {
  beforeEach(() =>
    seed([
      { id: 'a-1', title: 'Temple dawn', alt: 'Temple at dawn', tags: ['interfuse', '2025'], date: '2025-05-18T02:14:56.000Z' },
      { id: 'a-2', alt: '', tags: ['desert'], featured: true, featuredOrder: 0 },
      { id: 'b-1', section: 'travel', caption: 'Dusty road', alt: 'A 100% road_trip', tags: ['desert', 'night'] },
    ]),
  );
  const ids = async (qs: string) => ((await h.json('GET', `/api/photos${qs}`)).body.photos as { id: string }[]).map((p) => p.id).sort();

  it('returns all photos with the documented JSON shape', async () => {
    const { body } = await h.json('GET', '/api/photos');
    expect(body.photos).toHaveLength(3);
    const p = body.photos.find((x: { id: string }) => x.id === 'a-1');
    expect(p).toMatchObject({ id: 'a-1', key: 'photos/burning-man/2025/a-1.jpg', section: 'burning-man', title: 'Temple dawn', caption: null, alt: 'Temple at dawn', date: '2025-05-18T02:14:56.000Z', width: 1200, height: 800, color: '#112233', featured: false, featuredOrder: null, position: null, camera: null, lens: null, tags: ['2025', 'interfuse'] });
    expect(typeof p.createdAt).toBe('string');
    expect(typeof p.updatedAt).toBe('string');
  });
  it('filters by section, tag, missingAlt and featured', async () => {
    expect(await ids('?section=travel')).toEqual(['b-1']);
    expect(await ids('?tag=desert')).toEqual(['a-2', 'b-1']);
    expect(await ids('?tag=2025')).toEqual(['a-1']);
    expect(await ids('?missingAlt=1')).toEqual(['a-2']);
    expect(await ids('?featured=1')).toEqual(['a-2']);
    expect(await ids('?section=burning-man&tag=desert')).toEqual(['a-2']);
  });
  it('searches id/title/caption/alt case-insensitively and escapes LIKE wildcards', async () => {
    expect(await ids('?q=TEMPLE')).toEqual(['a-1']);
    expect(await ids('?q=dusty')).toEqual(['b-1']);
    expect(await ids('?q=b-1')).toEqual(['b-1']);
    expect(await ids('?q=100%25')).toEqual(['b-1']);
    expect(await ids('?q=%25')).toEqual(['b-1']); // a literal % only
    expect(await ids('?q=road_trip')).toEqual(['b-1']);
    expect(await ids('?q=roadXtrip')).toEqual([]);
  });
  it('rejects a bad filter value', async () => {
    expect((await h.json('GET', '/api/photos?missingAlt=yes')).status).toBe(400);
  });
  it('treats SQL in params as data', async () => {
    expect(await ids("?q=' OR 1=1 --")).toEqual([]);
    expect(await ids("?tag=x'; DROP TABLE photos; --")).toEqual([]);
    expect(await ids('')).toHaveLength(3);
  });
});

describe('GET/PATCH/DELETE /photos/:id', () => {
  beforeEach(() =>
    seed([
      { id: 'p1', title: 'T', alt: 'old alt', tags: ['desert'] },
      { id: 'p2', tags: [], featured: true, featuredOrder: 0 },
    ]),
  );

  it('GET returns the photo or 404', async () => {
    expect((await h.json('GET', '/api/photos/p1')).body.title).toBe('T');
    expect((await h.json('GET', '/api/photos/zzz')).status).toBe(404);
  });

  it('PATCH updates fields, normalises blanks to null, replaces tags, bumps change_seq', async () => {
    const r = await h.json('PATCH', '/api/photos/p1', {
      title: '  New title ', caption: '', alt: ' A new alt ', date: '2024-01-02T03:04:05Z', camera: 'X100', lens: 'Fixed', tags: ['night', 'night', '2024'],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ title: 'New title', caption: null, alt: 'A new alt', date: '2024-01-02T03:04:05.000Z', camera: 'X100', lens: 'Fixed', tags: ['2024', 'night'] });
    expect(Number(await getMeta('change_seq'))).toBeGreaterThan(0);
    expect((await h.json('PATCH', '/api/photos/p1', { title: null })).body.title).toBeNull();
  });

  it('PATCH rejects unknown tags, unknown sections, unknown fields, bad dates and missing photos', async () => {
    const t = await h.json('PATCH', '/api/photos/p1', { tags: ['nope'] });
    expect(t.status).toBe(400);
    expect(t.body.error.code).toBe('unknown_tag');
    expect((await h.json('PATCH', '/api/photos/p1', { section: 'ghost' })).status).toBe(400);
    expect((await h.json('PATCH', '/api/photos/p1', { r2_key: 'photos/evil.jpg' })).status).toBe(400);
    expect((await h.json('PATCH', '/api/photos/p1', { date: 'not a date' })).status).toBe(400);
    expect((await h.json('PATCH', '/api/photos/zzz', { alt: 'x' })).status).toBe(404);
    expect((await q('SELECT tag FROM photo_tags WHERE photo_id = ?1', 'p1')).map((r) => r.tag)).toEqual(['desert']); // failed patch changed nothing
  });

  it('PATCH featured appends to the carousel order and un-features cleanly', async () => {
    const on = await h.json('PATCH', '/api/photos/p1', { featured: true });
    expect(on.body).toMatchObject({ featured: true, featuredOrder: 1 });
    expect((await h.json('PATCH', '/api/photos/p1', { featured: true })).body.featuredOrder).toBe(1); // idempotent
    expect((await h.json('PATCH', '/api/photos/p1', { featured: false })).body).toMatchObject({ featured: false, featuredOrder: null });
  });

  it('PATCH section resets position and clears the cover of the old section', async () => {
    await env.DB.batch([
      env.DB.prepare("UPDATE photos SET position = 3 WHERE id = 'p1'"),
      env.DB.prepare("UPDATE sections SET cover_photo_id = 'p1' WHERE id = 'burning-man'"),
    ]);
    const r = await h.json('PATCH', '/api/photos/p1', { section: 'travel' });
    expect(r.body).toMatchObject({ section: 'travel', position: null });
    expect((await q('SELECT cover_photo_id FROM sections WHERE id = ?1', 'burning-man'))[0]!.cover_photo_id).toBeNull();
  });

  it('DELETE removes the row and tags, queues the R2 key, clears the cover, and does NOT touch R2', async () => {
    await env.PHOTOS.put('photos/burning-man/2025/p1.jpg', 'x');
    await env.DB.prepare("UPDATE sections SET cover_photo_id = 'p1' WHERE id = 'burning-man'").run();
    const r = await h.json('DELETE', '/api/photos/p1');
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(await q('SELECT 1 FROM photos WHERE id = ?1', 'p1')).toHaveLength(0);
    expect(await q('SELECT 1 FROM photo_tags WHERE photo_id = ?1', 'p1')).toHaveLength(0);
    expect(await q('SELECT r2_key FROM pending_r2_deletes')).toEqual([{ r2_key: 'photos/burning-man/2025/p1.jpg' }]);
    expect((await q('SELECT cover_photo_id FROM sections WHERE id = ?1', 'burning-man'))[0]!.cover_photo_id).toBeNull();
    expect(await env.PHOTOS.head('photos/burning-man/2025/p1.jpg')).not.toBeNull();
    expect(Number(await getMeta('change_seq'))).toBeGreaterThan(0);
    expect((await h.json('DELETE', '/api/photos/p1')).status).toBe(404);
  });
});

describe('POST /photos (upload)', () => {
  beforeEach(() => seed());

  it('stores a stripped JPEG in R2, inserts the row with empty alt, and names id/key like ingest.mjs', async () => {
    const file = jpegFile({ width: 2774, height: 2763, before: dirtyBefore() }, 'DSC_0025.JPG');
    const res = await h.call('POST', '/api/photos', { form: uploadForm(file, { date: '2025-05-18T02:14:56.000Z', camera: 'Nikon Z6', lens: '35mm', tags: ['interfuse', '2025'], color: '#080808' }) });
    expect(res.status).toBe(201);
    const p = (await res.json()) as any;
    expect(p.id).toMatch(/^dsc-0025-[0-9a-f]{8}$/);
    expect(p.key).toBe(`photos/burning-man/2025/${p.id}.jpg`);
    expect(p).toMatchObject({ section: 'burning-man', alt: '', width: 2774, height: 2763, color: '#080808', date: '2025-05-18T02:14:56.000Z', camera: 'Nikon Z6', lens: '35mm', featured: false, tags: ['2025', 'interfuse'], title: null });

    const obj = await env.PHOTOS.get(p.key);
    expect(obj).not.toBeNull();
    expect(obj!.httpMetadata?.contentType).toBe('image/jpeg');
    const stored = new Uint8Array(await obj!.arrayBuffer());
    const asText = new TextDecoder('latin1').decode(stored);
    for (const secret of ['GPS-SECRET-LOCATION', 'XMP-SECRET', 'IPTC-SECRET', 'COMMENT-SECRET', 'Exif']) expect(asText).not.toContain(secret);
    expect(asText).toContain('ICC_PROFILE');
    // hash8 is of the STRIPPED bytes
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', stored));
    expect(p.id.slice(-8)).toBe([...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(''));
    expect(Number(await getMeta('change_seq'))).toBeGreaterThan(0);
  });

  it('uses the client-independent SOF dimensions, an undated folder without a date, and the kebab filename stem', async () => {
    const file = jpegFile({ width: 111, height: 222 }, 'My Photo__Final (1).JPG');
    const p = (await (await h.call('POST', '/api/photos', { form: uploadForm(file, { width: 9999, height: 9999 }) })).json()) as any;
    expect([p.width, p.height]).toEqual([111, 222]);
    expect(p.id).toMatch(/^my-photo-final-1-[0-9a-f]{8}$/);
    expect(p.key).toBe(`photos/burning-man/undated/${p.id}.jpg`);
  });

  it('the same content (stripped) is a 409 duplicate even if metadata differed; a different file is not', async () => {
    const a = await h.call('POST', '/api/photos', { form: uploadForm(jpegFile({ before: [app0Jfif(), app1Exif('A')] })) });
    expect(a.status).toBe(201);
    const dup = await h.call('POST', '/api/photos', { form: uploadForm(jpegFile({ before: [app0Jfif(), app1Xmp(), com()] })) });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as any).error.code).toBe('duplicate');
    const other = await h.call('POST', '/api/photos', { form: uploadForm(jpegFile({ entropy: [9, 9, 9, 9] })) });
    expect(other.status).toBe(201);
    expect(await q('SELECT 1 FROM photos')).toHaveLength(2);
  });

  it('rejects non-JPEG (magic bytes), broken JPEG, oversize, missing parts and bad meta', async () => {
    const png = new File([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], 'x.jpg', { type: 'image/jpeg' });
    expect((await h.call('POST', '/api/photos', { form: uploadForm(png) })).status).toBe(415);
    const truncated = new File([makeJpeg().subarray(0, 20) as unknown as ArrayBuffer], 'x.jpg', { type: 'image/jpeg' });
    expect((await h.call('POST', '/api/photos', { form: uploadForm(truncated) })).status).toBe(400);
    const big = new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], 'big.jpg', { type: 'image/jpeg' });
    expect((await h.call('POST', '/api/photos', { form: uploadForm(big) })).status).toBe(413);
    const noMeta = new FormData();
    noMeta.set('file', jpegFile());
    expect((await h.call('POST', '/api/photos', { form: noMeta })).status).toBe(400);
    expect((await h.call('POST', '/api/photos', { form: uploadForm(jpegFile(), { color: 'red' }) })).status).toBe(400);
    expect((await h.call('POST', '/api/photos', { form: uploadForm(jpegFile(), { section: 'ghost' }) })).status).toBe(400);
    expect((await h.call('POST', '/api/photos', { form: uploadForm(jpegFile(), { tags: ['nope'] }) })).status).toBe(400);
    expect((await h.call('POST', '/api/photos', { json: { a: 1 } })).status).toBe(400);
    expect(await q('SELECT 1 FROM photos')).toHaveLength(0);
    expect((await env.PHOTOS.list()).objects).toHaveLength(0);
  });

  it('cancels a pending R2 delete when the same photo is re-uploaded', async () => {
    const first = (await (await h.call('POST', '/api/photos', { form: uploadForm(jpegFile()) })).json()) as any;
    await h.json('DELETE', `/api/photos/${first.id}`);
    expect(await q('SELECT 1 FROM pending_r2_deletes')).toHaveLength(1);
    expect((await h.call('POST', '/api/photos', { form: uploadForm(jpegFile()) })).status).toBe(201);
    expect(await q('SELECT 1 FROM pending_r2_deletes')).toHaveLength(0);
  });
});

describe('POST /photos/bulk', () => {
  beforeEach(() =>
    seed([
      { id: 'p1', tags: ['desert'], featured: true, featuredOrder: 0 },
      { id: 'p2', tags: ['desert', 'night'] },
      { id: 'p3', tags: [] },
    ]),
  );
  const tagsOf = async (id: string) => (await q('SELECT tag FROM photo_tags WHERE photo_id = ?1 ORDER BY tag', id)).map((r) => r.tag);

  it('addTags / removeTags', async () => {
    expect((await h.json('POST', '/api/photos/bulk', { op: 'addTags', ids: ['p1', 'p2', 'p3'], tags: ['art', 'desert', '2025'] })).body).toEqual({ affected: 3 });
    expect(await tagsOf('p1')).toEqual(['2025', 'art', 'desert']);
    expect(await tagsOf('p3')).toEqual(['2025', 'art', 'desert']);
    await h.json('POST', '/api/photos/bulk', { op: 'removeTags', ids: ['p1', 'p2'], tags: ['desert', 'art'] });
    expect(await tagsOf('p1')).toEqual(['2025']);
    expect(await tagsOf('p2')).toEqual(['2025', 'night']);
    expect(await tagsOf('p3')).toEqual(['2025', 'art', 'desert']);
    expect((await h.json('POST', '/api/photos/bulk', { op: 'addTags', ids: ['p1'], tags: ['nope'] })).status).toBe(400);
  });

  it('setSection moves photos, resets position and clears covers', async () => {
    await env.DB.batch([env.DB.prepare("UPDATE photos SET position = 1 WHERE id = 'p2'"), env.DB.prepare("UPDATE sections SET cover_photo_id = 'p2' WHERE id = 'burning-man'")]);
    await h.json('POST', '/api/photos/bulk', { op: 'setSection', ids: ['p2', 'p3'], section: 'travel' });
    expect((await q('SELECT id, section_id, position FROM photos WHERE id IN (?1, ?2) ORDER BY id', 'p2', 'p3'))).toEqual([
      { id: 'p2', section_id: 'travel', position: null },
      { id: 'p3', section_id: 'travel', position: null },
    ]);
    expect((await q('SELECT cover_photo_id FROM sections WHERE id = ?1', 'burning-man'))[0]!.cover_photo_id).toBeNull();
    expect((await h.json('POST', '/api/photos/bulk', { op: 'setSection', ids: ['p2'], section: 'ghost' })).status).toBe(400);
  });

  it('setFeatured appends in order and clears', async () => {
    await h.json('POST', '/api/photos/bulk', { op: 'setFeatured', ids: ['p2', 'p3'], featured: true });
    expect((await q('SELECT id, featured, featured_order FROM photos ORDER BY id')).map((r) => [r.id, r.featured, r.featured_order])).toEqual([['p1', 1, 0], ['p2', 1, 1], ['p3', 1, 2]]);
    await h.json('POST', '/api/photos/bulk', { op: 'setFeatured', ids: ['p1', 'p2'], featured: false });
    expect((await q('SELECT id, featured, featured_order FROM photos WHERE featured = 0 ORDER BY id')).map((r) => [r.id, r.featured_order])).toEqual([['p1', null], ['p2', null]]);
  });

  it('delete queues R2 deletes for every photo', async () => {
    expect((await h.json('POST', '/api/photos/bulk', { op: 'delete', ids: ['p1', 'p3'] })).body).toEqual({ affected: 2 });
    expect(await q('SELECT id FROM photos')).toEqual([{ id: 'p2' }]);
    expect((await q('SELECT r2_key FROM pending_r2_deletes ORDER BY r2_key')).map((r) => r.r2_key)).toEqual(['photos/burning-man/2025/p1.jpg', 'photos/burning-man/2025/p3.jpg']);
    expect(await q('SELECT 1 FROM photo_tags WHERE photo_id IN (?1, ?2)', 'p1', 'p3')).toHaveLength(0);
  });

  it('is atomic in effect: unknown ids -> 404 and nothing changes; invalid body -> 400', async () => {
    expect((await h.json('POST', '/api/photos/bulk', { op: 'delete', ids: ['p1', 'ghost'] })).status).toBe(404);
    expect(await q('SELECT 1 FROM photos')).toHaveLength(3);
    expect((await h.json('POST', '/api/photos/bulk', { op: 'explode', ids: ['p1'] })).status).toBe(400);
    expect((await h.json('POST', '/api/photos/bulk', { op: 'delete', ids: [] })).status).toBe(400);
  });
});

describe('ordering', () => {
  beforeEach(() =>
    seed([
      { id: 'a', date: '2025-01-01T00:00:00Z' },
      { id: 'b', date: '2025-01-02T00:00:00Z' },
      { id: 'c', date: '2025-01-03T00:00:00Z' },
      { id: 't', section: 'travel' },
    ]),
  );
  const pos = async () => Object.fromEntries((await q<{ id: string; position: number | null }>('SELECT id, position FROM photos')).map((r) => [r.id, r.position]));

  it('PUT /sections/:id/photo-order sets positions, nulls unlisted, and feeds the list order', async () => {
    expect((await h.json('PUT', '/api/sections/burning-man/photo-order', { ids: ['c', 'a'] })).status).toBe(200);
    expect(await pos()).toEqual({ a: 1, b: null, c: 0, t: null });
    const list = (await h.json('GET', '/api/photos?section=burning-man')).body.photos.map((p: { id: string }) => p.id);
    expect(list).toEqual(['c', 'a', 'b']);
    expect(Number(await getMeta('change_seq'))).toBeGreaterThan(0);
  });
  it('rejects foreign / unknown / duplicate ids and unknown sections', async () => {
    expect((await h.json('PUT', '/api/sections/burning-man/photo-order', { ids: ['a', 't'] })).status).toBe(400);
    expect((await h.json('PUT', '/api/sections/burning-man/photo-order', { ids: ['a', 'zzz'] })).status).toBe(400);
    expect((await h.json('PUT', '/api/sections/burning-man/photo-order', { ids: ['a', 'a'] })).status).toBe(400);
    expect((await h.json('PUT', '/api/sections/ghost/photo-order', { ids: [] })).status).toBe(404);
    expect(await pos()).toEqual({ a: null, b: null, c: null, t: null });
  });
  it('DELETE /sections/:id/photo-order resets to date order, only for that section', async () => {
    await env.DB.prepare('UPDATE photos SET position = 5').run();
    await h.json('DELETE', '/api/sections/burning-man/photo-order');
    expect(await pos()).toEqual({ a: null, b: null, c: null, t: 5 });
  });
  it('PUT /featured-order features exactly the given ids in order and un-features the rest', async () => {
    await env.DB.prepare("UPDATE photos SET featured = 1, featured_order = 0 WHERE id = 'a'").run();
    expect((await h.json('PUT', '/api/featured-order', { ids: ['t', 'c'] })).status).toBe(200);
    expect((await q('SELECT id, featured, featured_order FROM photos ORDER BY id')).map((r) => [r.id, r.featured, r.featured_order])).toEqual([
      ['a', 0, null], ['b', 0, null], ['c', 1, 1], ['t', 1, 0],
    ]);
    expect((await h.json('PUT', '/api/featured-order', { ids: ['zzz'] })).status).toBe(400);
    expect((await h.json('PUT', '/api/featured-order', { ids: [] })).status).toBe(200);
    expect(await q('SELECT 1 FROM photos WHERE featured = 1')).toHaveLength(0);
  });
});
