/**
 * Publish: D1 -> JSON snapshot in R2 -> deploy hook -> the Astro site rebuilds from the snapshot.
 *
 * R2 layout: `_site/snapshot.json` (what the next site build reads), `_site/snapshots/<id>.json` (dated copies kept for rollback; the 20 most
 * recent are retained, older ones are deleted because they are publicly readable and would expose deleted photos' metadata forever).
 * Photo originals live under `photos/`.
 *
 * Ordering rule for publish and rollback: RESERVE the publishes row first (its primary key is the id, so a concurrent publish loses with 409),
 * then write R2, and delete the reservation again if an R2 write fails.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { SnapshotSchema, type Publish, type PublishBlocker, type PublishResponse, type PublishStatus, type Snapshot } from '../../shared/api';
import { getMeta, jsonList } from '../db';
import { AppError, type Ctx, type Deps, type HonoEnv } from '../http';
import { compactIso } from '../naming';
import { buildSnapshot, serializeSnapshot, validateForSite, type SnapshotPhotoRow, type SnapshotSectionRow } from '../snapshot';
import type { AdminEnv } from '../env';

export const publishRoutes = new Hono<HonoEnv>();

const CURRENT_KEY = '_site/snapshot.json';
const DATED_PREFIX = '_site/snapshots/';
const datedKey = (id: string) => `${DATED_PREFIX}${id}.json`;
const SNAPSHOT_ID_RE = /^\d{8}T\d{6}Z$/;
const JSON_NO_STORE = { contentType: 'application/json', cacheControl: 'no-store' };
const KEEP_PUBLISHES = 20;

interface PublishRow {
  id: string;
  created_at: string;
  snapshot_key: string;
  photo_count: number;
  note: string | null;
  change_seq: number;
}
const toPublish = (r: PublishRow): Publish => ({ id: r.id, createdAt: r.created_at, snapshotKey: r.snapshot_key, photoCount: r.photo_count, note: r.note });

async function loadSnapshotInput(db: D1Database) {
  // ONE batch = one consistent read: the data and the change counter it corresponds to.
  const [sections, photos, tagRows, vocab, seq] = await db.batch([
    db.prepare('SELECT id, title, description, cover_photo_id, sort_order FROM sections'),
    db.prepare('SELECT id, r2_key, section_id, title, caption, alt, taken_at, width, height, color, featured, featured_order, position, camera, lens FROM photos'),
    db.prepare('SELECT photo_id, tag FROM photo_tags'),
    db.prepare('SELECT slug FROM tags'),
    db.prepare("SELECT value FROM meta WHERE key = 'change_seq'"),
  ]);
  const tagsBy = new Map<string, string[]>();
  for (const t of tagRows!.results as { photo_id: string; tag: string }[]) {
    const l = tagsBy.get(t.photo_id);
    if (l) l.push(t.tag);
    else tagsBy.set(t.photo_id, [t.tag]);
  }
  return {
    sections: sections!.results as unknown as SnapshotSectionRow[],
    photos: (photos!.results as unknown as Omit<SnapshotPhotoRow, 'tags'>[]).map((p) => ({ ...p, tags: tagsBy.get(p.id) ?? [] })),
    vocabulary: (vocab!.results as { slug: string }[]).map((r) => r.slug),
    changeSeq: Number((seq!.results[0] as { value: string } | undefined)?.value ?? 0),
  };
}

async function listOriginals(env: AdminEnv): Promise<Set<string>> {
  const present = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: R2Objects = await env.PHOTOS.list({ prefix: 'photos/', cursor, limit: 1000 });
    for (const o of page.objects) present.add(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return present;
}

/** POST the deploy hook. The URL is a secret: never log it or echo it. Returns whether a build was triggered. */
async function triggerBuild(env: AdminEnv, deps: Deps): Promise<boolean> {
  if (!env.DEPLOY_HOOK_URL) return false;
  try {
    const res = await deps.fetch(env.DEPLOY_HOOK_URL, { method: 'POST', signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    if (!res.ok) console.error('admin.publish.hook_failed', { status: res.status });
    return res.ok;
  } catch (e) {
    console.error('admin.publish.hook_failed', { message: e instanceof Error ? e.name : 'error' });
    return false;
  }
}

const LiveSchema = z.object({ snapshotId: z.string().regex(SNAPSHOT_ID_RE), builtAt: z.string() });

async function fetchLive(env: AdminEnv, deps: Deps): Promise<{ snapshotId: string; builtAt: string } | null> {
  try {
    const res = await deps.fetch(`${env.SITE_ORIGIN.replace(/\/+$/, '')}/build.json`, { signal: AbortSignal.timeout(3_000), headers: { 'cache-control': 'no-cache' } });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const parsed = LiveSchema.safeParse(await res.json().catch(() => null));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The snapshot id the live site is supposed to show once the latest publish row has deployed (a rollback row points at the id it restored). */
function effectiveSnapshotId(p: Publish): string {
  const m = /^rollback to (\S+)$/.exec(p.note ?? '');
  return m ? m[1]! : p.id;
}

async function readSnapshot(env: AdminEnv, key: string): Promise<Snapshot | null> {
  const obj = await env.PHOTOS.get(key);
  if (!obj) return null;
  const parsed = SnapshotSchema.safeParse(await obj.json().catch(() => null));
  return parsed.success ? parsed.data : null;
}

async function latestPublish(db: D1Database): Promise<(Publish & { changeSeq: number }) | null> {
  const r = await db.prepare('SELECT id, created_at, snapshot_key, photo_count, note, change_seq FROM publishes ORDER BY created_at DESC, id DESC LIMIT 1').first<PublishRow>();
  return r ? { ...toPublish(r), changeSeq: r.change_seq } : null;
}

const pendingCount = async (db: D1Database) => (await db.prepare('SELECT COUNT(*) AS n FROM pending_r2_deletes').first<{ n: number }>())?.n ?? 0;

/** Reserve the publishes row (id is the PK). A collision means another publish took this second. */
async function reserve(db: D1Database, row: PublishRow): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO publishes (id, created_at, snapshot_key, photo_count, note, change_seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
      .bind(row.id, row.created_at, row.snapshot_key, row.photo_count, row.note, row.change_seq)
      .run();
  } catch (e) {
    if (/UNIQUE|constraint/i.test(e instanceof Error ? e.message : '')) throw new AppError(409, 'too_soon', 'A publish happened in the last second; try again');
    throw e;
  }
}
const release = (db: D1Database, id: string) => db.prepare('DELETE FROM publishes WHERE id = ?1').bind(id).run().catch(() => undefined);

/** Keep the newest 20 publishes rows and exactly the dated snapshots they reference; delete the rest (rows, then objects). Best effort. */
async function enforceRetention(env: AdminEnv): Promise<void> {
  try {
    const db = env.DB;
    await db
      .prepare('DELETE FROM publishes WHERE id NOT IN (SELECT id FROM publishes ORDER BY created_at DESC, id DESC LIMIT ?1)')
      .bind(KEEP_PUBLISHES)
      .run();
    const keep = new Set((await db.prepare('SELECT snapshot_key FROM publishes').all<{ snapshot_key: string }>()).results.map((r) => r.snapshot_key));
    const stale: string[] = [];
    let cursor: string | undefined;
    do {
      const page: R2Objects = await env.PHOTOS.list({ prefix: DATED_PREFIX, cursor, limit: 1000 });
      for (const o of page.objects) if (!keep.has(o.key)) stale.push(o.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    for (let i = 0; i < stale.length; i += 1000) await env.PHOTOS.delete(stale.slice(i, i + 1000));
  } catch (e) {
    console.error('admin.publish.retention_failed', { message: e instanceof Error ? e.message : 'error' });
  }
}

/** Is the latest publish what the live site is built from? Returns the live snapshot id when so. */
async function liveMatchesLatest(env: AdminEnv, deps: Deps): Promise<{ live: { snapshotId: string; builtAt: string } | null; latest: Publish | null; matches: boolean }> {
  const [live, latest] = await Promise.all([fetchLive(env, deps), latestPublish(env.DB)]);
  return { live, latest, matches: !!(live && latest && live.snapshotId === effectiveSnapshotId(latest)) };
}

/**
 * Delete from R2 the originals of photos deleted in the admin, but ONLY when the live site is confirmed to be built from the latest publish
 * (so no image the live site still renders disappears). A key is kept while the live snapshot references it or a photos row uses it.
 * Race-safe: keys are claimed in small batches by re-checking, right before each R2 delete, that the queue row still exists and no photos row
 * uses the key; the queue row is removed only after the R2 delete succeeded. Idempotent. Returns the number of queue entries cleared.
 */
async function purgePending(env: AdminEnv, liveSnapshotId: string): Promise<number> {
  const db = env.DB;
  const pending = (await db.prepare('SELECT r2_key FROM pending_r2_deletes').all<{ r2_key: string }>()).results.map((r) => r.r2_key);
  if (pending.length === 0) return 0;
  const snap = (await readSnapshot(env, datedKey(liveSnapshotId))) ?? (await readSnapshot(env, CURRENT_KEY).then((s) => (s?.id === liveSnapshotId ? s : null)));
  if (!snap) return 0; // cannot prove what the live site references: purge nothing
  const liveKeys = new Set(snap.photos.map((p) => p.key));
  let purged = 0;
  const BATCH = 50;
  for (let i = 0; i < pending.length; i += BATCH) {
    const candidates = pending.slice(i, i + BATCH).filter((k) => !liveKeys.has(k));
    if (candidates.length === 0) continue;
    const json = jsonList(candidates);
    // Re-check at claim time: still queued, and not (re-)used by a photo.
    const claimed = (
      await db
        .prepare(
          `SELECT pd.r2_key FROM pending_r2_deletes pd WHERE pd.r2_key IN (SELECT value FROM json_each(?1))
           AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.r2_key = pd.r2_key)`,
        )
        .bind(json)
        .all<{ r2_key: string }>()
    ).results.map((r) => r.r2_key);
    if (claimed.length) {
      await env.PHOTOS.delete(claimed);
      await db
        .prepare(
          `DELETE FROM pending_r2_deletes WHERE r2_key IN (SELECT value FROM json_each(?1))
           AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.r2_key = pending_r2_deletes.r2_key)`,
        )
        .bind(jsonList(claimed))
        .run();
      purged += claimed.length;
    }
  }
  // Queue entries for keys a photo row uses again are stale: drop the entry, never the object.
  await db.prepare('DELETE FROM pending_r2_deletes WHERE EXISTS (SELECT 1 FROM photos p WHERE p.r2_key = pending_r2_deletes.r2_key)').run();
  return purged;
}

// GET /publish/status (no side effects beyond the /build.json fetch) ---------------------------------------------------
publishRoutes.get('/publish/status', async (c) => {
  const db = c.env.DB;
  const deps = c.get('deps');
  const [hist, blockerRows, lastChangeAt, seqRaw, live, pendingPurge] = await Promise.all([
    db.prepare('SELECT id, created_at, snapshot_key, photo_count, note, change_seq FROM publishes ORDER BY created_at DESC, id DESC LIMIT 20').all<PublishRow>(),
    db.prepare("SELECT id FROM photos WHERE TRIM(alt) = '' ORDER BY id").all<{ id: string }>(),
    getMeta(db, 'last_change_at'),
    getMeta(db, 'change_seq'),
    fetchLive(c.env, deps),
    pendingCount(db),
  ]);
  const history = hist.results.map(toPublish);
  const latest = history[0] ?? null;
  const latestSeq = hist.results[0]?.change_seq ?? 0;
  const blockers: PublishBlocker[] = blockerRows.results.map((x) => ({ photoId: x.id, reason: 'missing_alt' }));
  // Monotonic counter, not timestamps. After a rollback the live site no longer matches D1, so it stays dirty until the next real publish.
  const dirty = !latest || latest.note?.startsWith('rollback to ') === true || Number(seqRaw ?? 0) > latestSeq;
  const canPurge = pendingPurge > 0 && !!latest && !!live && live.snapshotId === effectiveSnapshotId(latest);
  const body: PublishStatus = { dirty, lastChangeAt, blockers, latest, live, history, pendingPurge, canPurge };
  return c.json(body);
});

// POST /publish/purge -------------------------------------------------------------------------------------------------
publishRoutes.post('/publish/purge', async (c) => {
  const { live, latest, matches } = await liveMatchesLatest(c.env, c.get('deps'));
  if (!matches || !live || !latest) throw new AppError(409, 'not_live', 'The latest publish is not live yet; try again once the site has rebuilt');
  return c.json({ purged: await purgePending(c.env, live.snapshotId) });
});

// POST /publish -------------------------------------------------------------------------------------------------------
publishRoutes.post('/publish', async (c) => {
  const db = c.env.DB;
  const deps = c.get('deps');
  const input = await loadSnapshotInput(db);
  const blockers: PublishBlocker[] = input.photos.filter((p) => p.alt.trim() === '').map((p) => ({ photoId: p.id, reason: 'missing_alt' })).sort((a, b) => (a.photoId < b.photoId ? -1 : 1));
  if (blockers.length) {
    return c.json({ error: { code: 'publish_blocked', message: `${blockers.length} photo(s) have no alt text` }, blockers }, 409);
  }
  const now = deps.now();
  const id = compactIso(now);
  const snapshot = buildSnapshot({ id, publishedAt: now, sections: input.sections, photos: input.photos, vocabulary: input.vocabulary });

  // Never write a snapshot the site build would reject, nor one whose originals are missing.
  const problems = validateForSite(snapshot);
  if (problems.length === 0) {
    const present = await listOriginals(c.env);
    for (const p of snapshot.photos) if (!present.has(p.key)) problems.push(`original missing from storage: ${p.key}`);
  }
  if (problems.length) throw new AppError(409, 'invalid_snapshot', `Snapshot is not publishable (${problems.length} problem(s))`, { problems: problems.slice(0, 50) });

  const text = serializeSnapshot(snapshot);
  const row: PublishRow = { id, created_at: now.toISOString(), snapshot_key: datedKey(id), photo_count: snapshot.photos.length, note: null, change_seq: input.changeSeq };
  await reserve(db, row);
  try {
    // Dated copy first, then the pointer the site build reads.
    await c.env.PHOTOS.put(datedKey(id), text, { httpMetadata: JSON_NO_STORE });
    await c.env.PHOTOS.put(CURRENT_KEY, text, { httpMetadata: JSON_NO_STORE });
  } catch (e) {
    await release(db, id);
    await c.env.PHOTOS.delete(datedKey(id)).catch(() => undefined);
    console.error('admin.publish.r2_put_failed', { message: e instanceof Error ? e.message : 'error' });
    throw new AppError(502, 'storage_error', 'Could not write the snapshot');
  }
  const buildTriggered = await triggerBuild(c.env, deps);
  await enforceRetention(c.env);
  const out: PublishResponse = { ...toPublish(row), buildTriggered };
  return c.json(out, 201);
});

// POST /publish/rollback/:id ------------------------------------------------------------------------------------------
// Rollback changes what the SITE shows (it re-points `_site/snapshot.json` at an older dated snapshot and rebuilds); it does NOT touch D1.
// The admin keeps editing the current library, and status reports `dirty` until the next real publish.
publishRoutes.post('/publish/rollback/:id', async (c: Ctx) => {
  const db = c.env.DB;
  const deps = c.get('deps');
  const target = c.req.param('id') ?? '';
  if (!SNAPSHOT_ID_RE.test(target)) throw new AppError(400, 'bad_request', 'Invalid snapshot id');
  const obj = await c.env.PHOTOS.get(datedKey(target));
  if (!obj) throw new AppError(404, 'not_found', 'Snapshot not found');
  const text = await obj.text();
  const snap = SnapshotSchema.safeParse(
    (() => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })(),
  );
  if (!snap.success) throw new AppError(502, 'bad_snapshot', 'The stored snapshot is unreadable');

  // The originals of photos deleted since that snapshot may already have been purged from R2; refuse rather than publish broken images.
  const missingFrom = (present: Set<string>) => snap.data.photos.filter((p) => !present.has(p.key)).map((p) => p.key);
  const imagesMissing = (missing: string[]) =>
    new AppError(409, 'images_missing', `${missing.length} image(s) of that snapshot no longer exist in storage, so it cannot be restored`, { missing: missing.slice(0, 20) });
  let missing = missingFrom(await listOriginals(c.env));
  if (missing.length) throw imagesMissing(missing);

  const now = deps.now();
  const id = compactIso(now);
  const row: PublishRow = {
    id, created_at: now.toISOString(), snapshot_key: datedKey(target), photo_count: snap.data.photos.length, note: `rollback to ${target}`,
    change_seq: Number((await getMeta(db, 'change_seq')) ?? 0),
  };
  await reserve(db, row);
  const previous = await c.env.PHOTOS.get(CURRENT_KEY).then((o) => o?.text() ?? null).catch(() => null);
  const restorePointer = async () => {
    if (previous !== null) await c.env.PHOTOS.put(CURRENT_KEY, previous, { httpMetadata: JSON_NO_STORE });
    else await c.env.PHOTOS.delete(CURRENT_KEY);
  };
  try {
    await c.env.PHOTOS.put(CURRENT_KEY, text, { httpMetadata: JSON_NO_STORE });
  } catch (e) {
    await release(db, id);
    console.error('admin.publish.r2_put_failed', { message: e instanceof Error ? e.message : 'error' });
    throw new AppError(502, 'storage_error', 'Could not write the snapshot');
  }
  // Re-verify AFTER the pointer is written: a purge running concurrently may have removed an original in the meantime.
  missing = missingFrom(await listOriginals(c.env));
  if (missing.length) {
    await restorePointer().catch(() => undefined);
    await release(db, id);
    throw imagesMissing(missing);
  }
  const buildTriggered = await triggerBuild(c.env, deps);
  await enforceRetention(c.env);
  const out: PublishResponse = { ...toPublish(row), buildTriggered };
  return c.json(out, 201);
});
