import { Hono } from 'hono';
import {
  BulkBodySchema,
  MAX_UPLOAD_BYTES,
  PatchPhotoBodySchema,
  PhotoListQuerySchema,
  UploadMetaSchema,
  type Photo,
} from '../../shared/api';
import { bumpChange, fetchPhotos, jsonList, requirePhoto, sectionExists, tagAllowedSql, validateTags } from '../db';
import { AppError, jsonBody, query, type HonoEnv } from '../http';
import { hasJpegMagic, JpegError, stripJpeg } from '../jpeg';
import { hash8, photoId, photoKey } from '../naming';
import { suggestForPhoto } from '../suggest';
import { vocabularySlugs } from '../db';

export const photoRoutes = new Hono<HonoEnv>();

const IDS = 'SELECT value FROM json_each(?1)';

// GET /photos ---------------------------------------------------------------------------------------------------------
photoRoutes.get('/photos', async (c) => {
  const q = query(c, PhotoListQuerySchema);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (q.section) (where.push('p.section_id = ?'), binds.push(q.section));
  if (q.tag) (where.push('EXISTS (SELECT 1 FROM photo_tags t WHERE t.photo_id = p.id AND t.tag = ?)'), binds.push(q.tag));
  if (q.missingAlt) where.push("TRIM(p.alt) = ''");
  if (q.featured) where.push('p.featured = 1');
  if (q.q) {
    // instr() rather than LIKE: literal substring match, and production D1 rejects LIKE patterns over 50 bytes.
    where.push('(instr(lower(p.id), lower(?)) > 0 OR instr(lower(p.title), lower(?)) > 0 OR instr(lower(p.caption), lower(?)) > 0 OR instr(lower(p.alt), lower(?)) > 0)');
    binds.push(q.q, q.q, q.q, q.q);
  }
  return c.json({ photos: await fetchPhotos(c.env.DB, where.join(' AND '), binds) });
});

// POST /photos/bulk (declared before /photos/:id routes) ---------------------------------------------------------------
photoRoutes.post('/photos/bulk', async (c) => {
  const body = await jsonBody(c, BulkBodySchema);
  const db = c.env.DB;
  const now = c.get('deps').now().toISOString();
  const ids = [...new Set(body.ids)]; // order matters for setFeatured: new carousel entries are appended in this order
  const idsJson = jsonList(ids);

  const found = await db.prepare(`SELECT COUNT(*) AS n FROM photos WHERE id IN (${IDS})`).bind(idsJson).first<{ n: number }>();
  const affected = found?.n ?? 0;
  if (affected !== ids.length) throw new AppError(404, 'not_found', `${ids.length - affected} of the given photo ids do not exist`);

  const stmts: D1PreparedStatement[] = [];
  switch (body.op) {
    case 'addTags': {
      const tags = await validateTags(db, body.tags);
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO photo_tags (photo_id, tag) SELECT p.value, t.value FROM json_each(?1) p, json_each(?2) t
             WHERE p.value IN (SELECT id FROM photos) AND ${tagAllowedSql('t.value')}`,
          )
          .bind(idsJson, jsonList(tags)),
      );
      break;
    }
    case 'removeTags':
      stmts.push(
        db
          .prepare(`DELETE FROM photo_tags WHERE photo_id IN (${IDS}) AND tag IN (SELECT value FROM json_each(?2))`)
          .bind(idsJson, jsonList([...new Set(body.tags)])),
      );
      break;
    case 'setSection':
      if (!(await sectionExists(db, body.section))) throw new AppError(400, 'bad_request', `Unknown section "${body.section}"`);
      stmts.push(
        db.prepare(`UPDATE sections SET cover_photo_id = NULL WHERE id != ?2 AND cover_photo_id IN (${IDS})`).bind(idsJson, body.section),
        db
          .prepare(`UPDATE photos SET section_id = ?2, position = NULL, updated_at = ?3 WHERE id IN (${IDS}) AND section_id != ?2`)
          .bind(idsJson, body.section, now),
      );
      break;
    case 'setFeatured':
      stmts.push(
        body.featured
          ? db
              .prepare(
                `UPDATE photos SET featured = 1, featured_order = COALESCE(featured_order, (SELECT COALESCE(MAX(featured_order), -1) + 1 FROM photos) + (SELECT CAST(j.key AS INTEGER) FROM json_each(?1) j WHERE j.value = photos.id)), updated_at = ?2 WHERE id IN (${IDS})`,
              )
              .bind(idsJson, now)
          : db.prepare(`UPDATE photos SET featured = 0, featured_order = NULL, updated_at = ?2 WHERE id IN (${IDS})`).bind(idsJson, now),
      );
      break;
    case 'delete':
      stmts.push(...deleteStatements(db, idsJson, now));
      break;
  }
  stmts.push(bumpChange(db));
  await db.batch(stmts);
  return c.json({ affected });
});

/** Row removal + R2 deletion queue (the object is purged only after a publish that no longer references it goes live). */
function deleteStatements(db: D1Database, idsJson: string, now: string): D1PreparedStatement[] {
  return [
    db
      .prepare(`INSERT OR REPLACE INTO pending_r2_deletes (r2_key, deleted_at) SELECT r2_key, ?2 FROM photos WHERE id IN (${IDS})`)
      .bind(idsJson, now),
    db.prepare(`UPDATE sections SET cover_photo_id = NULL WHERE cover_photo_id IN (${IDS})`).bind(idsJson),
    db.prepare(`DELETE FROM photo_tags WHERE photo_id IN (${IDS})`).bind(idsJson),
    db.prepare(`DELETE FROM photos WHERE id IN (${IDS})`).bind(idsJson),
  ];
}

// POST /photos (multipart upload) -------------------------------------------------------------------------------------
const BODY_OVERHEAD = 64 * 1024; // multipart framing + the meta part

photoRoutes.post('/photos', async (c) => {
  const db = c.env.DB;
  // Size gate BEFORE the body is read: a numeric Content-Length is mandatory.
  const lengthHeader = c.req.header('content-length');
  if (lengthHeader === undefined || !/^\d+$/.test(lengthHeader)) throw new AppError(411, 'length_required', 'Content-Length is required');
  if (Number(lengthHeader) > MAX_UPLOAD_BYTES + BODY_OVERHEAD) throw new AppError(413, 'too_large', 'File exceeds the 25 MB limit');
  const ctype = c.req.header('content-type') ?? '';
  if (!ctype.toLowerCase().startsWith('multipart/form-data')) throw new AppError(400, 'bad_request', 'Expected multipart/form-data');
  const form = await c.req.formData().catch(() => null);
  if (!form) throw new AppError(400, 'bad_request', 'Malformed multipart body');
  const file = form.get('file');
  const metaRaw = form.get('meta');
  if (!(file instanceof File)) throw new AppError(400, 'bad_request', 'Missing "file" part');
  if (typeof metaRaw !== 'string') throw new AppError(400, 'bad_request', 'Missing "meta" part');
  if (file.size > MAX_UPLOAD_BYTES) throw new AppError(413, 'too_large', 'File exceeds the 25 MB limit');

  let metaJson: unknown;
  try {
    metaJson = JSON.parse(metaRaw);
  } catch {
    throw new AppError(400, 'bad_request', '"meta" is not valid JSON');
  }
  const parsed = UploadMetaSchema.safeParse(metaJson);
  if (!parsed.success) throw new AppError(400, 'bad_request', `meta.${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`);
  const meta = parsed.data;

  const original = new Uint8Array(await file.arrayBuffer());
  if (!hasJpegMagic(original)) throw new AppError(415, 'unsupported_media_type', 'Only JPEG files are accepted');
  let stripped;
  try {
    stripped = stripJpeg(original);
  } catch (e) {
    if (e instanceof JpegError) throw new AppError(e.kind === 'unsupported' ? 422 : 400, e.kind === 'unsupported' ? 'unsupported_jpeg' : 'bad_jpeg', `Invalid JPEG: ${e.message}`);
    throw e;
  }

  if (!(await sectionExists(db, meta.section))) throw new AppError(400, 'bad_request', `Unknown section "${meta.section}"`);
  const tags = await validateTags(db, meta.tags ?? []);
  const date = meta.date ? new Date(meta.date).toISOString() : null;

  const id = photoId(meta.filename, await hash8(stripped.bytes));
  const key = photoKey(meta.section, date, id);
  const exists = await db.prepare('SELECT 1 AS x FROM photos WHERE id = ?1 OR r2_key = ?2').bind(id, key).first();
  if (exists) throw new AppError(409, 'duplicate', `A photo with id "${id}" already exists`);

  // R2 first, then D1. A pre-existing object (or a queued delete of the same content) is never destroyed by a failed attempt.
  const existedBefore = (await c.env.PHOTOS.head(key)) !== null;
  const wasPending = (await db.prepare('SELECT 1 AS x FROM pending_r2_deletes WHERE r2_key = ?1').bind(key).first()) !== null;
  // Claim the key away from the purge job BEFORE writing (a purge only deletes keys whose queue row still exists).
  if (wasPending) await db.prepare('DELETE FROM pending_r2_deletes WHERE r2_key = ?1').bind(key).run();
  const restorePending = () =>
    wasPending ? db.prepare('INSERT OR IGNORE INTO pending_r2_deletes (r2_key, deleted_at) VALUES (?1, ?2)').bind(key, c.get('deps').now().toISOString()).run() : Promise.resolve();
  try {
    await c.env.PHOTOS.put(key, stripped.bytes, { httpMetadata: { contentType: 'image/jpeg' } });
  } catch (e) {
    await restorePending();
    console.error('admin.upload.r2_put_failed', { message: e instanceof Error ? e.message : 'error' });
    throw new AppError(502, 'storage_error', 'Could not store the image');
  }

  const now = c.get('deps').now().toISOString();
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO photos (id, r2_key, section_id, alt, taken_at, width, height, color, camera, lens, created_at, updated_at)
           VALUES (?1, ?2, ?3, '', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
        )
        .bind(id, key, meta.section, date, stripped.width, stripped.height, meta.color.toLowerCase(), meta.camera?.trim() || null, meta.lens?.trim() || null, now),
      // Conditional on the tag still existing, inside the same batch (a concurrently deleted tag is not re-attached).
      db
        .prepare(`INSERT OR IGNORE INTO photo_tags (photo_id, tag) SELECT ?1, j.value FROM json_each(?2) j WHERE ${tagAllowedSql('j.value')}`)
        .bind(id, jsonList(tags)),
      bumpChange(db),
    ]);
  } catch (e) {
    // Only delete what this request created: not a pre-existing object, not a queued-delete original, and never a key a photos row uses.
    const used = await db.prepare('SELECT 1 AS x FROM photos WHERE r2_key = ?1').bind(key).first().catch(() => ({ x: 1 }));
    if (!existedBefore && !wasPending && !used) await c.env.PHOTOS.delete(key).catch(() => undefined);
    await restorePending();
    const msg = e instanceof Error ? e.message : '';
    if (/UNIQUE/i.test(msg)) throw new AppError(409, 'duplicate', `A photo with id "${id}" already exists`);
    if (/FOREIGN KEY|constraint/i.test(msg)) throw new AppError(409, 'conflict', 'The section changed while uploading; reload and try again');
    throw e;
  }
  // A purge that raced this upload may have removed the object between our put and the insert: put it again (we still hold the bytes).
  if ((await c.env.PHOTOS.head(key)) === null) await c.env.PHOTOS.put(key, stripped.bytes, { httpMetadata: { contentType: 'image/jpeg' } });
  return c.json((await requirePhoto(db, id)) satisfies Photo, 201);
});

// GET/PATCH/DELETE /photos/:id ----------------------------------------------------------------------------------------
photoRoutes.get('/photos/:id', async (c) => c.json(await requirePhoto(c.env.DB, c.req.param('id'))));

photoRoutes.patch('/photos/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const body = await jsonBody(c, PatchPhotoBodySchema);
  const current = await requirePhoto(db, id);
  const now = c.get('deps').now().toISOString();

  const set: string[] = [];
  const binds: unknown[] = [];
  const add = (col: string, v: unknown) => (set.push(`${col} = ?`), binds.push(v));
  const extra: D1PreparedStatement[] = [];

  for (const [field, col] of [['title', 'title'], ['caption', 'caption'], ['camera', 'camera'], ['lens', 'lens']] as const) {
    if (body[field] !== undefined) add(col, body[field]);
  }
  if (body.alt !== undefined) add('alt', body.alt);
  if (body.date !== undefined) add('taken_at', body.date === null ? null : new Date(body.date).toISOString());
  if (body.section !== undefined && body.section !== current.section) {
    if (!(await sectionExists(db, body.section))) throw new AppError(400, 'bad_request', `Unknown section "${body.section}"`);
    add('section_id', body.section);
    set.push('position = NULL');
    extra.push(db.prepare('UPDATE sections SET cover_photo_id = NULL WHERE cover_photo_id = ?1').bind(id));
  }
  if (body.featured !== undefined) {
    if (body.featured) {
      set.push('featured = 1', 'featured_order = COALESCE(featured_order, (SELECT COALESCE(MAX(featured_order), -1) + 1 FROM photos))');
    } else set.push('featured = 0', 'featured_order = NULL');
  }
  if (body.tags !== undefined) {
    const tags = await validateTags(db, body.tags);
    extra.push(
      db.prepare('DELETE FROM photo_tags WHERE photo_id = ?1').bind(id),
      db
        .prepare(`INSERT OR IGNORE INTO photo_tags (photo_id, tag) SELECT ?1, j.value FROM json_each(?2) j WHERE ${tagAllowedSql('j.value')}`)
        .bind(id, jsonList(tags)),
    );
  }
  if (set.length === 0 && extra.length === 0) return c.json(current);

  set.push('updated_at = ?');
  binds.push(now);
  // Placeholders in `set` are positional `?`; the WHERE id goes last.
  await db.batch([
    ...extra.slice(0, extra.length), // cover clearing / tag replacement first; none depend on the photo row update
    db.prepare(`UPDATE photos SET ${set.join(', ')} WHERE id = ?`).bind(...binds, id),
    bumpChange(db),
  ]);
  return c.json(await requirePhoto(db, id));
});

photoRoutes.delete('/photos/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  await requirePhoto(db, id);
  const now = c.get('deps').now().toISOString();
  await db.batch([...deleteStatements(db, jsonList([id]), now), bumpChange(db)]);
  return c.json({ ok: true as const });
});

// POST /photos/:id/suggest --------------------------------------------------------------------------------------------
photoRoutes.post('/photos/:id/suggest', async (c) => {
  const db = c.env.DB;
  const photo = await requirePhoto(db, c.req.param('id'));
  const section = await db.prepare('SELECT title FROM sections WHERE id = ?1').bind(photo.section).first<{ title: string }>();
  const result = await suggestForPhoto({
    photo,
    sectionTitle: section?.title ?? photo.section,
    vocabulary: await vocabularySlugs(db),
    imgHost: c.env.IMG_HOST,
    apiKey: c.env.ANTHROPIC_API_KEY,
    model: c.env.ANTHROPIC_MODEL,
    fetchFn: c.get('deps').fetch,
  });
  return c.json(result);
});

