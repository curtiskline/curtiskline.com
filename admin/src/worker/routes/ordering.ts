import { Hono } from 'hono';
import { OrderBodySchema } from '../../shared/api';
import { bumpChange, jsonList } from '../db';
import { AppError, jsonBody, type HonoEnv } from '../http';

export const orderingRoutes = new Hono<HonoEnv>();

function assertUnique(ids: string[]) {
  if (new Set(ids).size !== ids.length) throw new AppError(400, 'bad_request', 'ids contains duplicates');
}

// PUT /sections/:id/photo-order: position 0..n-1 for the listed photos (all must be in the section); other photos of the section go back to date order (NULL).
orderingRoutes.put('/sections/:id/photo-order', async (c) => {
  const db = c.env.DB;
  const section = c.req.param('id');
  const { ids } = await jsonBody(c, OrderBodySchema);
  assertUnique(ids);
  const exists = await db.prepare('SELECT 1 AS x FROM sections WHERE id = ?1').bind(section).first();
  if (!exists) throw new AppError(404, 'not_found', 'Section not found');
  const idsJson = jsonList(ids);
  const ok = await db
    .prepare('SELECT COUNT(*) AS n FROM photos WHERE section_id = ?2 AND id IN (SELECT value FROM json_each(?1))')
    .bind(idsJson, section)
    .first<{ n: number }>();
  if ((ok?.n ?? 0) !== ids.length) throw new AppError(400, 'bad_request', 'Every id must be a photo in this section');
  const now = c.get('deps').now().toISOString();
  await db.batch([
    db.prepare('UPDATE photos SET position = NULL WHERE section_id = ?1').bind(section),
    db
      .prepare('UPDATE photos SET position = (SELECT CAST(j.key AS INTEGER) FROM json_each(?1) j WHERE j.value = photos.id) WHERE section_id = ?2 AND id IN (SELECT value FROM json_each(?1))')
      .bind(idsJson, section),
    bumpChange(db),
  ]);
  return c.json({ ok: true as const });
});

// DELETE /sections/:id/photo-order: back to date order.
orderingRoutes.delete('/sections/:id/photo-order', async (c) => {
  const db = c.env.DB;
  const section = c.req.param('id');
  const exists = await db.prepare('SELECT 1 AS x FROM sections WHERE id = ?1').bind(section).first();
  if (!exists) throw new AppError(404, 'not_found', 'Section not found');
  await db.batch([db.prepare('UPDATE photos SET position = NULL WHERE section_id = ?1').bind(section), bumpChange(db)]);
  return c.json({ ok: true as const });
});

// PUT /featured-order: exactly these photos are featured, in this order; everything else is un-featured.
orderingRoutes.put('/featured-order', async (c) => {
  const db = c.env.DB;
  const { ids } = await jsonBody(c, OrderBodySchema);
  assertUnique(ids);
  const idsJson = jsonList(ids);
  const ok = await db.prepare('SELECT COUNT(*) AS n FROM photos WHERE id IN (SELECT value FROM json_each(?1))').bind(idsJson).first<{ n: number }>();
  if ((ok?.n ?? 0) !== ids.length) throw new AppError(400, 'bad_request', 'Every id must be an existing photo');
  const now = c.get('deps').now().toISOString();
  await db.batch([
    db.prepare('UPDATE photos SET featured = 0, featured_order = NULL WHERE featured = 1 OR featured_order IS NOT NULL').bind(),
    db
      .prepare('UPDATE photos SET featured = 1, featured_order = (SELECT CAST(j.key AS INTEGER) FROM json_each(?1) j WHERE j.value = photos.id) WHERE id IN (SELECT value FROM json_each(?1))')
      .bind(idsJson),
    bumpChange(db),
  ]);
  return c.json({ ok: true as const });
});
