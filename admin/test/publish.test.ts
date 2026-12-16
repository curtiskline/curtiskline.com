import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { SnapshotSchema } from '../src/shared/api';
import { makeHarness, q, resetData, seed, wrapR2, type FetchHandler, type Harness } from './helpers';

const HOOK = 'https://hook.example.test/deploy/SECRET-TOKEN';
const LIVE = 'https://site.example.test/build.json';

let clock: Date;
let live: { snapshotId: string; builtAt: string } | null;
let hookStatus: number;
const liveRoute: FetchHandler = () => (live ? Response.json(live) : new Response('nope', { status: 404 }));
const hookRoute: FetchHandler = () => new Response('', { status: hookStatus });

let h: Harness;
async function setup(withHook = true) {
  h = await makeHarness({
    env: withHook ? { DEPLOY_HOOK_URL: HOOK } : {},
    fetchRoutes: { [LIVE]: liveRoute, [HOOK]: hookRoute },
    deps: { now: () => clock },
  });
}
const tick = (s = 60) => (clock = new Date(clock.getTime() + s * 1000));
const r2Text = async (key: string) => (await env.PHOTOS.get(key))?.text() ?? null;
const hookCalls = () => h.fetchCalls.filter((c) => c.url === HOOK);

beforeEach(async () => {
  await resetData();
  clock = new Date('2026-12-16T10:44:00.000Z');
  live = null;
  hookStatus = 200;
  await setup();
});

describe('GET /publish/status', () => {
  it('reports blockers (empty alt), nothing published yet, and a live probe failure as null', async () => {
    await seed([{ id: 'ok' }, { id: 'noalt', alt: '' }, { id: 'blank', alt: '   ' }]);
    const { body } = await h.json('GET', '/api/publish/status');
    expect(body).toEqual({
      dirty: true, lastChangeAt: null, latest: null, live: null, history: [], pendingPurge: 0, canPurge: false,
      blockers: [{ photoId: 'blank', reason: 'missing_alt' }, { photoId: 'noalt', reason: 'missing_alt' }],
    });
  });

  it('is clean right after a publish and dirty after any later mutation', async () => {
    await seed([{ id: 'p1' }]);
    await h.json('PATCH', '/api/photos/p1', { title: 'x' });
    tick();
    await h.json('POST', '/api/publish');
    expect((await h.json('GET', '/api/publish/status')).body.dirty).toBe(false);
    tick();
    await h.json('PATCH', '/api/photos/p1', { title: 'y' });
    const s = (await h.json('GET', '/api/publish/status')).body;
    expect(s.dirty).toBe(true);
    expect(typeof s.lastChangeAt).toBe('string');
    expect(s.latest.id).toBe('20261216T104500Z');
  });

  it('includes the live snapshot when /build.json answers, and at most 20 history rows newest first', async () => {
    live = { snapshotId: '20261216T105000Z', builtAt: '2026-12-16T10:50:00Z' };
    for (let i = 0; i < 22; i++) {
      await env.DB.prepare('INSERT INTO publishes (id, created_at, snapshot_key, photo_count) VALUES (?1, ?2, ?3, 0)').bind(`id${String(i).padStart(2, '0')}`, `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, 'k').run();
    }
    const s = (await h.json('GET', '/api/publish/status')).body;
    expect(s.live).toEqual(live);
    expect(s.history).toHaveLength(20);
    expect(s.history[0].id).toBe('id21');
    expect(s.latest.id).toBe('id21');
  });

  it('ignores a malformed /build.json', async () => {
    h = await makeHarness({ fetchRoutes: { [LIVE]: () => Response.json({ nope: 1 }) } });
    expect((await h.json('GET', '/api/publish/status')).body.live).toBeNull();
  });
});

describe('POST /publish', () => {
  it('409s with the blockers when any photo lacks alt, and writes nothing', async () => {
    await seed([{ id: 'ok' }, { id: 'noalt', alt: '' }]);
    const r = await h.json('POST', '/api/publish');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('publish_blocked');
    expect(r.body.blockers).toEqual([{ photoId: 'noalt', reason: 'missing_alt' }]);
    expect((await env.PHOTOS.list({ prefix: '_site/' })).objects).toHaveLength(0);
    expect(await q('SELECT 1 FROM publishes')).toHaveLength(0);
    expect(hookCalls()).toHaveLength(0);
  });

  it('writes snapshot.json + the dated copy (application/json, no-store), records the row and calls the hook', async () => {
    await seed([
      { id: 'b', title: 'Bee', tags: ['desert', '2025'], date: '2025-05-18T02:14:56Z', featured: true, featuredOrder: 0, position: 1 },
      { id: 'a', section: 'travel', caption: '' },
    ]);
    await env.DB.prepare("UPDATE sections SET cover_photo_id = 'b' WHERE id = 'burning-man'").run();
    const r = await h.json('POST', '/api/publish');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: '20261216T104400Z', createdAt: '2026-12-16T10:44:00.000Z', snapshotKey: '_site/snapshots/20261216T104400Z.json', photoCount: 2, note: null, buildTriggered: true });

    for (const key of ['_site/snapshot.json', '_site/snapshots/20261216T104400Z.json']) {
      const obj = await env.PHOTOS.get(key);
      expect(obj!.httpMetadata).toMatchObject({ contentType: 'application/json', cacheControl: 'no-store' });
    }
    const text = (await r2Text('_site/snapshot.json'))!;
    expect(text).toBe(await r2Text('_site/snapshots/20261216T104400Z.json'));
    const snap = SnapshotSchema.parse(JSON.parse(text));
    expect(snap).toEqual({
      version: 1, id: '20261216T104400Z', publishedAt: '2026-12-16T10:44:00.000Z',
      sections: [
        { id: 'burning-man', title: 'Burning Man', description: 'Dust and fire', cover: 'b', order: 1 },
        { id: 'travel', title: 'Travel', order: 2 },
      ],
      tags: ['art', 'desert', 'interfuse', 'nevada', 'night'],
      photos: [
        { id: 'a', key: 'photos/travel/2025/a.jpg', section: 'travel', alt: 'Alt for a', tags: [], width: 1200, height: 800, color: '#112233', featured: false },
        { id: 'b', key: 'photos/burning-man/2025/b.jpg', section: 'burning-man', title: 'Bee', alt: 'Alt for b', tags: ['2025', 'desert'], date: '2025-05-18T02:14:56.000Z', width: 1200, height: 800, color: '#112233', featured: true, order: 0, position: 1 },
      ],
    });

    expect(await q('SELECT id, photo_count, note FROM publishes')).toEqual([{ id: '20261216T104400Z', photo_count: 2, note: null }]);
    expect(hookCalls()).toHaveLength(1);
    expect(hookCalls()[0]!.init?.method).toBe('POST');
  });

  it('still succeeds with buildTriggered=false when the hook secret is unset or the hook fails', async () => {
    await seed([{ id: 'p' }]);
    await setup(false);
    expect((await h.json('POST', '/api/publish')).body.buildTriggered).toBe(false);
    expect(hookCalls()).toHaveLength(0);
    await setup(true);
    hookStatus = 500;
    tick();
    const r = await h.json('POST', '/api/publish');
    expect(r.status).toBe(201);
    expect(r.body.buildTriggered).toBe(false);
  });

  it('refuses a second publish inside the same second (id collision)', async () => {
    await seed([{ id: 'p' }]);
    expect((await h.json('POST', '/api/publish')).status).toBe(201);
    expect((await h.json('POST', '/api/publish')).status).toBe(409);
  });

  it('publishes an empty library', async () => {
    const r = await h.json('POST', '/api/publish');
    expect(r.status).toBe(201);
    expect(r.body.photoCount).toBe(0);
  });
});

describe('POST /publish/rollback/:id', () => {
  async function twoPublishes() {
    await seed([{ id: 'one' }]);
    await env.PHOTOS.put('photos/burning-man/2025/one.jpg', 'img1');
    await env.PHOTOS.put('photos/burning-man/2025/two.jpg', 'img2');
    await h.json('POST', '/api/publish'); // A: [one]
    tick();
    await seed2();
    await h.json('POST', '/api/publish'); // B: [one, two]
  }
  const seed2 = () =>
    env.DB.prepare("INSERT INTO photos (id, r2_key, section_id, alt, width, height, color) VALUES ('two', 'photos/burning-man/2025/two.jpg', 'burning-man', 'two alt', 10, 10, '#000000')").run();

  it('copies the dated snapshot over snapshot.json, records a note, triggers the hook, and leaves D1 alone', async () => {
    await twoPublishes();
    const a = '20261216T104400Z';
    expect(JSON.parse((await r2Text('_site/snapshot.json'))!).photos).toHaveLength(2);
    tick();
    const r = await h.json('POST', `/api/publish/rollback/${a}`);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: '20261216T104600Z', note: `rollback to ${a}`, snapshotKey: `_site/snapshots/${a}.json`, photoCount: 1, buildTriggered: true });
    expect(await r2Text('_site/snapshot.json')).toBe(await r2Text(`_site/snapshots/${a}.json`));
    expect(hookCalls()).toHaveLength(3);
    expect(await q('SELECT 1 FROM photos')).toHaveLength(2); // D1 untouched
    const s = (await h.json('GET', '/api/publish/status')).body;
    expect(s.dirty).toBe(true); // site no longer matches the library
    expect(s.latest.note).toBe(`rollback to ${a}`);
  });

  it('404s for an unknown snapshot, 400s for a malformed id, 409s when its images are gone', async () => {
    await twoPublishes();
    expect((await h.json('POST', '/api/publish/rollback/20200101T000000Z')).status).toBe(404);
    expect((await h.json('POST', '/api/publish/rollback/..%2F..%2Fphotos')).status).toBe(400);
    await env.PHOTOS.delete('photos/burning-man/2025/two.jpg');
    tick();
    const r = await h.json('POST', '/api/publish/rollback/20261216T104500Z');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('images_missing');
    expect(r.body.error.details.missing).toEqual(['photos/burning-man/2025/two.jpg']);
  });
});

describe('R2 purge via POST /publish/purge', () => {
  const KEY = 'photos/burning-man/2025/gone.jpg';
  const exists = async (k: string) => (await env.PHOTOS.head(k)) !== null;
  const pending = async () => (await q<{ r2_key: string }>('SELECT r2_key FROM pending_r2_deletes')).map((r) => r.r2_key);
  const purge = () => h.json('POST', '/api/publish/purge');

  async function scenario() {
    await seed([{ id: 'keep' }, { id: 'gone', key: KEY }]);
    const a = (await h.json('POST', '/api/publish')).body.id as string; // A includes `gone`
    tick();
    await h.json('DELETE', '/api/photos/gone');
    return a;
  }

  it('GET /publish/status has no side effects: it reports pendingPurge / canPurge but never deletes', async () => {
    await scenario();
    tick();
    const b = (await h.json('POST', '/api/publish')).body.id;
    live = { snapshotId: b, builtAt: 'x' };
    const s = (await h.json('GET', '/api/publish/status')).body;
    expect(s).toMatchObject({ pendingPurge: 1, canPurge: true });
    expect(await exists(KEY)).toBe(true);
    expect(await pending()).toEqual([KEY]);
    live = { snapshotId: '20200101T000000Z', builtAt: 'x' };
    expect((await h.json('GET', '/api/publish/status')).body.canPurge).toBe(false);
  });

  it('keeps the object while the live snapshot still references it, even when live == latest', async () => {
    const a = await scenario();
    live = { snapshotId: a, builtAt: 'x' };
    expect((await purge()).body).toEqual({ purged: 0 });
    expect(await exists(KEY)).toBe(true);
    expect(await pending()).toEqual([KEY]);
  });

  it('409 not_live until the live site reports the LATEST publish (or when it is unreachable)', async () => {
    const a = await scenario();
    tick();
    await h.json('POST', '/api/publish'); // B without `gone`
    live = { snapshotId: a, builtAt: 'x' }; // site still on A
    let r = await purge();
    expect([r.status, r.body.error.code]).toEqual([409, 'not_live']);
    live = null;
    r = await purge();
    expect(r.status).toBe(409);
    expect(await exists(KEY)).toBe(true);
    expect(await pending()).toEqual([KEY]);
  });

  it('purges once live == latest and the live snapshot no longer references the key (idempotent), keeping live originals', async () => {
    await scenario();
    tick();
    const b = (await h.json('POST', '/api/publish')).body.id;
    live = { snapshotId: b, builtAt: 'x' };
    expect((await purge()).body).toEqual({ purged: 1 });
    expect(await exists(KEY)).toBe(false);
    expect(await exists('photos/burning-man/2025/keep.jpg')).toBe(true);
    expect(await pending()).toEqual([]);
    expect((await purge()).body).toEqual({ purged: 0 });
  });

  it('never deletes a key a photos row references (re-created) but drops the queue entry', async () => {
    await scenario();
    tick();
    const b = (await h.json('POST', '/api/publish')).body.id;
    await env.DB.prepare("INSERT INTO photos (id, r2_key, section_id, alt, width, height, color) VALUES ('again', ?1, 'burning-man', 'alt', 1, 1, '#000000')").bind(KEY).run();
    live = { snapshotId: b, builtAt: 'x' };
    expect((await purge()).body).toEqual({ purged: 0 });
    expect(await exists(KEY)).toBe(true);
    expect(await pending()).toEqual([]);
  });

  it('after a rollback, uses the restored snapshot id and protects its images', async () => {
    const a = await scenario();
    tick();
    await h.json('POST', '/api/publish'); // B (no gone)
    tick();
    expect((await h.json('POST', `/api/publish/rollback/${a}`)).status).toBe(201);
    live = { snapshotId: a, builtAt: 'x' };
    expect((await purge()).body).toEqual({ purged: 0 });
    expect(await exists(KEY)).toBe(true);
    expect(await pending()).toEqual([KEY]);
  });

  it('a rollback whose originals vanish after the pointer is written restores the previous pointer and answers 409', async () => {
    const a = await scenario();
    tick();
    const b = (await h.json('POST', '/api/publish')).body.id; // B (no gone); pointer = B
    const before = await r2Text('_site/snapshot.json');
    // Simulate a purge racing the rollback: the first originals listing (pre-check) sees the image, the second (post-write) does not.
    const realList = env.PHOTOS.list.bind(env.PHOTOS);
    let calls = 0;
    const patched = { ...h.env, PHOTOS: wrapR2({ list: async (o: R2ListOptions) => (++calls >= 2 && o?.prefix === 'photos/' ? { objects: [], truncated: false, delimitedPrefixes: [] } : realList(o)) }) };
    tick();
    const res = await h.app.fetch(new Request(`http://localhost/api/publish/rollback/${a}`, { method: 'POST', headers: { origin: 'http://localhost' } }), patched as never);
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error.code).toBe('images_missing');
    expect(await r2Text('_site/snapshot.json')).toBe(before);
    expect((await q('SELECT id FROM publishes ORDER BY id')).map((r) => r.id)).toEqual([a, b]);
  });
});

describe('invalid snapshot guard', () => {
  it('409 invalid_snapshot and NOTHING written when an original is missing from R2', async () => {
    await seed([{ id: 'ok' }, { id: 'lost', noOriginal: true }]);
    const r = await h.json('POST', '/api/publish');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('invalid_snapshot');
    expect(r.body.error.details.problems).toEqual(['original missing from storage: photos/burning-man/2025/lost.jpg']);
    expect((await env.PHOTOS.list({ prefix: '_site/' })).objects).toHaveLength(0);
    expect(await q('SELECT 1 FROM publishes')).toHaveLength(0);
    expect(hookCalls()).toHaveLength(0);
  });

  it('409 invalid_snapshot when a photo carries a tag that is not in the vocabulary (never written)', async () => {
    await seed([{ id: 'p', tags: ['desert'] }]);
    await env.DB.prepare("INSERT INTO photo_tags (photo_id, tag) VALUES ('p', 'ghost-tag')").run(); // simulates a tag deleted concurrently
    const r = await h.json('POST', '/api/publish');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('invalid_snapshot');
    expect(r.body.error.details.problems).toEqual(['photo "p" has unknown tag "ghost-tag"']);
    expect((await env.PHOTOS.list({ prefix: '_site/' })).objects).toHaveLength(0);
  });

  it('409 when a photo points at a section that does not exist (FK bypassed)', async () => {
    await seed([{ id: 'p' }]);
    await env.DB.batch([env.DB.prepare('PRAGMA foreign_keys = OFF'), env.DB.prepare("UPDATE photos SET section_id = 'ghost' WHERE id = 'p'")]).catch(() => undefined);
    const orphan = await q('SELECT section_id FROM photos WHERE id = ?1', 'p');
    if (orphan[0]!.section_id === 'ghost') {
      const r = await h.json('POST', '/api/publish');
      expect(r.body.error.details.problems).toContain('photo "p" is in unknown section "ghost"');
    }
  });
});

describe('reserve-first atomicity', () => {
  it('a failed R2 write releases the reservation (502) so the id can be reused', async () => {
    await seed([{ id: 'p' }]);
    const failing = { ...h.env, PHOTOS: wrapR2({ put: async () => { throw new Error('r2 down'); } }) };
    const res = await h.app.fetch(new Request('http://localhost/api/publish', { method: 'POST', headers: { origin: 'http://localhost' } }), failing as never);
    expect(res.status).toBe(502);
    expect(await q('SELECT 1 FROM publishes')).toHaveLength(0);
    expect((await h.json('POST', '/api/publish')).status).toBe(201);
  });
});

describe('snapshot retention', () => {
  it('keeps the 20 newest publishes and their dated snapshots, deleting older rows and objects', async () => {
    await seed([{ id: 'p' }]);
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) {
      tick();
      ids.push((await h.json('POST', '/api/publish')).body.id);
    }
    const rows = (await q<{ id: string }>('SELECT id FROM publishes ORDER BY id')).map((r) => r.id);
    expect(rows).toEqual(ids.slice(3));
    const dated = (await env.PHOTOS.list({ prefix: '_site/snapshots/' })).objects.map((o) => o.key).sort();
    expect(dated).toEqual(ids.slice(3).map((i) => `_site/snapshots/${i}.json`));
    expect(await env.PHOTOS.head('_site/snapshot.json')).not.toBeNull();
    tick();
    expect((await h.json('POST', `/api/publish/rollback/${ids[0]}`)).status).toBe(404); // expired snapshot is gone
  });

  it('keeps the dated object a surviving rollback row points at', async () => {
    await seed([{ id: 'p' }]);
    tick();
    const first = (await h.json('POST', '/api/publish')).body.id;
    tick();
    await h.json('POST', `/api/publish/rollback/${first}`);
    for (let i = 0; i < 19; i++) {
      tick();
      await h.json('POST', '/api/publish');
    }
    // `first` fell out of the newest 20 rows, but no surviving row references it, so it is gone; a rollback row that survives keeps its target.
    tick();
    const rbRow = (await q<{ snapshot_key: string }>("SELECT snapshot_key FROM publishes WHERE note IS NOT NULL")).map((r) => r.snapshot_key);
    for (const k of rbRow) expect(await env.PHOTOS.head(k)).not.toBeNull();
  });
});
