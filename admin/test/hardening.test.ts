import { env } from 'cloudflare:workers';
import { z } from 'zod';
import { beforeEach, describe, expect, it } from 'vitest';
import { makeJpeg, seg } from './jpeg-builder';
import { filenameStem } from '../src/worker/naming';
import { PhotoIdSchema } from '../src/shared/api';
import { goodClaims, jpegFile, makeHarness, makeSigner, NOW, q, resetData, seed, uploadForm, wrapR2, getMeta, jwksFetch, type Harness } from './helpers';
import { resetAccessCache, verifyAccessJwt } from '../src/worker/access';

let h: Harness;
beforeEach(async () => {
  await resetData();
  h = await makeHarness();
});

/** D1 whose Nth batch() (default: the first) first runs `before` (simulates another request's write landing between validation and the write batch). */
function wrapDb(before: () => Promise<unknown>, nth = 1): D1Database {
  let n = 0;
  return new Proxy(env.DB, {
    get(t, k) {
      if (k === 'batch') return async (stmts: D1PreparedStatement[]) => (++n === nth && (await before()), t.batch(stmts));
      const v = (t as any)[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

describe('upload hardening', () => {
  beforeEach(() => seed());

  it('411 without a numeric Content-Length; 413 over the cap before the body is read', async () => {
    const none = await h.call('POST', '/api/photos', { form: uploadForm(jpegFile()), contentLength: null });
    expect(none.status).toBe(411);
    const junk = await h.call('POST', '/api/photos', { form: uploadForm(jpegFile()), contentLength: 'abc' });
    expect(junk.status).toBe(411);
    const huge = await h.call('POST', '/api/photos', { form: uploadForm(jpegFile()), contentLength: String(26 * 1024 * 1024 + 70_000) });
    expect(huge.status).toBe(413);
    expect(await q('SELECT 1 FROM photos')).toHaveLength(0);
  });

  it('422 for a JPEG with unsupported markers or dimensions, 400 for a structurally broken one', async () => {
    const progressiveArithmetic = jpegFile({ sofMarker: 0xc9 });
    expect((await h.call('POST', '/api/photos', { form: uploadForm(progressiveArithmetic) })).status).toBe(422);
    expect((await h.call('POST', '/api/photos', { form: uploadForm(jpegFile({ width: 20000, height: 10 })) })).status).toBe(422);
    const dnl = new File([Uint8Array.from([...makeJpeg().subarray(0, 2), ...seg(0xdc, [0, 5])]) as unknown as ArrayBuffer], 'x.jpg');
    expect((await h.call('POST', '/api/photos', { form: uploadForm(dnl) })).status).toBe(422);
    expect((await h.call('POST', '/api/photos', { form: uploadForm(new File([makeJpeg().subarray(0, 30) as unknown as ArrayBuffer], 'x.jpg')) })).status).toBe(400);
    expect((await env.PHOTOS.list()).objects).toHaveLength(0);
  });

  it('truncates the filename stem to 80 chars so ids always fit PhotoIdSchema', async () => {
    const stem = filenameStem(`${'a'.repeat(300)}.jpg`);
    expect(stem).toHaveLength(80);
    expect(filenameStem(`${'ab-'.repeat(60)}.jpg`).endsWith('-')).toBe(false);
    const r = await h.call('POST', '/api/photos', { form: uploadForm(jpegFile({}, `${'b'.repeat(250)}.JPG`)) });
    const p = (await r.json()) as any;
    expect(r.status).toBe(201);
    expect(PhotoIdSchema.safeParse(p.id).success).toBe(true);
    expect(p.id).toHaveLength(80 + 1 + 8);
  });

  it('section deleted concurrently: clean 409 (not 500), the object this request created is removed', async () => {
    const h2 = await makeHarness({ env: { DB: wrapDb(() => env.DB.prepare("DELETE FROM sections WHERE id = 'travel'").run()) } });
    const r = await h2.call('POST', '/api/photos', { form: uploadForm(jpegFile(), { section: 'travel' }) });
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).error.code).toBe('conflict');
    expect((await env.PHOTOS.list({ prefix: 'photos/' })).objects).toHaveLength(0);
    expect(await q('SELECT 1 FROM photos')).toHaveLength(0);
  });

  it('a failed insert never destroys a pre-existing object, and restores a queued delete', async () => {
    // Pre-existing object (no photos row, not queued): the failed attempt must leave it alone.
    const first = (await (await h.call('POST', '/api/photos', { form: uploadForm(jpegFile()) })).json()) as any;
    await h.json('DELETE', `/api/photos/${first.id}`); // object stays, key queued in pending_r2_deletes
    const h2 = await makeHarness({ env: { DB: wrapDb(() => env.DB.prepare("DELETE FROM sections WHERE id = 'burning-man'").run().catch(() => undefined) ) } });
    // burning-man has no photos now, so the section really is deleted by the "concurrent" request.
    const r = await h2.call('POST', '/api/photos', { form: uploadForm(jpegFile()) });
    expect(r.status).toBe(409);
    expect(await env.PHOTOS.head(first.key)).not.toBeNull();
    expect((await q('SELECT r2_key FROM pending_r2_deletes')).map((x) => x.r2_key)).toEqual([first.key]);
  });

  it('writes R2 before D1: an R2 failure leaves no row and no queue change', async () => {
    const h2 = await makeHarness({ env: { PHOTOS: wrapR2({ put: async () => { throw new Error('boom'); } }) } });
    const r = await h2.call('POST', '/api/photos', { form: uploadForm(jpegFile()) });
    expect(r.status).toBe(502);
    expect(await q('SELECT 1 FROM photos')).toHaveLength(0);
  });

  it('re-puts the object if a purge removed it between the put and the insert', async () => {
    let heads = 0;
    const realHead = env.PHOTOS.head.bind(env.PHOTOS);
    const h2 = await makeHarness({ env: { PHOTOS: wrapR2({ head: async (k: string) => (++heads === 2 ? null : realHead(k)) }) } });
    const r = await h2.call('POST', '/api/photos', { form: uploadForm(jpegFile()) });
    expect(r.status).toBe(201);
    expect(await env.PHOTOS.head(((await r.json()) as any).key)).not.toBeNull();
  });

  it('does not attach a tag deleted between validation and the write batch (upload, PATCH, bulk addTags)', async () => {
    await seed2();
    const killArt = () => env.DB.prepare("DELETE FROM tags WHERE slug = 'art'").run();
    const h2 = await makeHarness({ env: { DB: wrapDb(killArt) } });
    const up = await h2.call('POST', '/api/photos', { form: uploadForm(jpegFile(), { tags: ['art', 'desert'] }) });
    expect(((await up.json()) as any).tags).toEqual(['desert']);
    await env.DB.prepare("INSERT OR IGNORE INTO tags (slug) VALUES ('art')").run();
    const h3 = await makeHarness({ env: { DB: wrapDb(killArt, 2) } }); // batch 1 = requirePhoto read, batch 2 = the write
    const patch = await h3.json('PATCH', '/api/photos/p1', { tags: ['art', 'night'] });
    expect(patch.body.tags).toEqual(['night']);
    await env.DB.prepare("INSERT OR IGNORE INTO tags (slug) VALUES ('art')").run();
    const h4 = await makeHarness({ env: { DB: wrapDb(killArt) } });
    await h4.json('POST', '/api/photos/bulk', { op: 'addTags', ids: ['p1'], tags: ['art', '2024'] });
    expect((await q('SELECT tag FROM photo_tags WHERE photo_id = ?1 ORDER BY tag', 'p1')).map((r) => r.tag)).toEqual(['2024', 'night']); // years are always fine
  });
  const seed2 = () => env.DB.batch([env.DB.prepare("INSERT INTO photos (id, r2_key, section_id, alt, width, height, color) VALUES ('p1','photos/burning-man/2025/p1.jpg','burning-man','a',1,1,'#000000')")]);
});

describe('search uses instr (literal, case-insensitive) and caps q at 100', () => {
  beforeEach(() => seed([{ id: 'p1', title: 'Fire 100% Dance', alt: 'x_y' }, { id: 'p2' }]));
  const ids = async (qs: string) => ((await h.json('GET', `/api/photos?q=${encodeURIComponent(qs)}`)).body.photos ?? []).map((p: { id: string }) => p.id);
  it('matches literally and case-insensitively', async () => {
    expect(await ids('fire 100%')).toEqual(['p1']);
    expect(await ids('X_Y')).toEqual(['p1']);
    expect(await ids('%')).toEqual(['p1']);
    expect(await ids('_')).toEqual(['p1']);
    expect(await ids('\\')).toEqual([]);
  });
  it('accepts 100 chars and rejects 101', async () => {
    expect((await h.json('GET', `/api/photos?q=${'a'.repeat(100)}`)).status).toBe(200);
    expect((await h.json('GET', `/api/photos?q=${'a'.repeat(101)}`)).status).toBe(400);
  });
});

describe('change_seq', () => {
  it('is incremented by every mutation, stored on the publish row, and drives dirty (not timestamps)', async () => {
    await seed([{ id: 'p1' }]);
    expect(await getMeta('change_seq')).toBeNull();
    await h.json('PATCH', '/api/photos/p1', { title: 'a' });
    await h.json('PATCH', '/api/photos/p1', { title: 'b' }); // same millisecond is irrelevant now
    expect(await getMeta('change_seq')).toBe('2');
    expect(Number(await getMeta('last_change_at') ? 1 : 0)).toBe(1);
    const pub = await h.json('POST', '/api/publish');
    expect((await q('SELECT change_seq FROM publishes WHERE id = ?1', pub.body.id))[0]!.change_seq).toBe(2);
    expect((await h.json('GET', '/api/publish/status')).body.dirty).toBe(false);
    await h.json('PATCH', '/api/photos/p1', { title: 'c' });
    expect((await h.json('GET', '/api/publish/status')).body.dirty).toBe(true);
  });
  it('every mutating route bumps it', async () => {
    await seed([{ id: 'p1' }, { id: 'p2' }]);
    const seq = async () => Number(await getMeta('change_seq'));
    const steps: [string, string, unknown][] = [
      ['PATCH', '/api/photos/p1', { alt: 'z' }], ['POST', '/api/photos/bulk', { op: 'setFeatured', ids: ['p1'], featured: true }], ['PUT', '/api/featured-order', { ids: ['p2'] }],
      ['PUT', '/api/sections/burning-man/photo-order', { ids: ['p1'] }], ['DELETE', '/api/sections/burning-man/photo-order', undefined], ['POST', '/api/sections', { id: 'n', title: 'N' }],
      ['PATCH', '/api/sections/n', { title: 'M' }], ['PUT', '/api/sections/order', { ids: ['n', 'burning-man', 'travel'] }], ['POST', '/api/tags', { slug: 'new-tag' }],
      ['PATCH', '/api/tags/new-tag', { group: 'mood' }], ['DELETE', '/api/tags/new-tag', undefined], ['DELETE', '/api/sections/n', undefined], ['DELETE', '/api/photos/p2', undefined],
    ];
    let last = await seq();
    for (const [m, path, body] of steps) {
      expect((await h.json(m, path, body)).status, `${m} ${path}`).toBeLessThan(300);
      const now = await seq();
      expect(now, `${m} ${path}`).toBeGreaterThan(last);
      last = now;
    }
  });
});

describe('small hardening', () => {
  it('refuses cross-site reads of /api (Sec-Fetch-Site: cross-site) but allows same-origin / none', async () => {
    expect((await h.call('GET', '/api/me', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await h.call('GET', '/api/me', { headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
    expect((await h.call('GET', '/api/me', { headers: { 'sec-fetch-site': 'none' } })).status).toBe(200);
    expect((await h.call('GET', '/api/me')).status).toBe(200);
  });

  it('the JWKS fetch carries a timeout signal', async () => {
    resetAccessCache();
    const signer = await makeSigner();
    let seenSignal: AbortSignal | null | undefined;
    const spy = (async (_u: string, init?: RequestInit) => ((seenSignal = init?.signal), Response.json(signer.jwks))) as unknown as typeof fetch;
    await verifyAccessJwt(await signer.sign(goodClaims()), { teamDomain: 'https://team.cloudflareaccess.com', aud: 'aud-tag-1234' }, { fetch: spy, now: NOW.getTime() });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    void jwksFetch;
  });

  it('ignores a build.json whose snapshotId is not a snapshot id', async () => {
    const hh = await makeHarness({ fetchRoutes: { 'https://site.example.test/build.json': () => Response.json({ snapshotId: '../../etc', builtAt: 'x' }) } });
    expect((await hh.json('GET', '/api/publish/status')).body.live).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Contract test: a snapshot published from a realistic library passes an independent copy of the SITE's rules
// (src/content/photo-schema.mjs + the vocabulary/year check in src/content.config.ts), mirrored here rather than imported.
// ---------------------------------------------------------------------------------------------------------------------------------
describe('site contract', () => {
  const sitePhoto = z.object({
    id: z.string(), key: z.string(), section: z.string(), title: z.string().optional(), caption: z.string().optional(), alt: z.string().min(1),
    tags: z.array(z.string()).default([]), date: z.coerce.date().optional(), width: z.number().int().positive(), height: z.number().int().positive(),
    color: z.string().regex(/^#[0-9a-f]{6}$/i), featured: z.boolean().default(false), camera: z.string().optional(), lens: z.string().optional(),
    order: z.number().optional(), position: z.number().optional(),
  });
  const siteSection = z.object({ id: z.string(), title: z.string(), description: z.string().optional(), cover: z.string().optional(), order: z.number().default(0) });
  const YEAR = /^(19|20)\d{2}$/;

  it('an uploaded + edited + published library satisfies the site rules', async () => {
    await seed([
      { id: 'a', title: 'A', caption: 'cap', tags: ['desert', '2025'], date: '2025-05-18T02:14:56Z', featured: true, featuredOrder: 0, position: 1, camera: 'Z6', lens: '35mm' },
      { id: 'b', section: 'travel', alt: 'plain', tags: [] },
    ]);
    await h.json('PATCH', '/api/sections/burning-man', { cover: 'a' });
    const up = (await (await h.call('POST', '/api/photos', { form: uploadForm(jpegFile({ width: 400, height: 300 }), { date: '2024-01-02T03:04:05Z', tags: ['night', '2024'] }) })).json()) as any;
    await h.json('PATCH', `/api/photos/${up.id}`, { alt: 'Uploaded night shot' });
    const pub = await h.json('POST', '/api/publish');
    expect(pub.status).toBe(201);
    const snap = JSON.parse((await (await env.PHOTOS.get('_site/snapshot.json'))!.text()));

    expect(snap.version).toBe(1);
    expect(typeof snap.id).toBe('string');
    const vocab = new Set<string>(snap.tags);
    const sections = snap.sections.map((s: unknown) => siteSection.parse(s));
    const sectionIds = new Set(sections.map((s: { id: string }) => s.id));
    expect(snap.photos.length).toBe(3);
    for (const raw of snap.photos) {
      const p = sitePhoto.parse(raw);
      for (const t of p.tags) expect(vocab.has(t) || YEAR.test(t), `tag ${t}`).toBe(true);
      expect(sectionIds.has(p.section)).toBe(true);
      expect(await env.PHOTOS.head(p.key)).not.toBeNull();
    }
    for (const s of sections) if (s.cover) expect(snap.photos.find((p: { id: string }) => p.id === s.cover).section).toBe(s.id);
    expect(snap.photos.map((p: { id: string }) => p.id)).toEqual([...snap.photos.map((p: { id: string }) => p.id)].sort());
  });
});
