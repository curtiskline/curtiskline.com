import { Hono } from 'hono';
import { CreateSectionBodySchema, PatchSectionBodySchema, SectionOrderBodySchema, type Section } from '../../shared/api';
import { bumpChange, jsonList } from '../db';
import { AppError, jsonBody, type HonoEnv } from '../http';

export const sectionRoutes = new Hono<HonoEnv>();

interface SectionRow {
  id: string;
  title: string;
  description: string | null;
  cover_photo_id: string | null;
  sort_order: number;
  photo_count: number;
}

const SELECT = `SELECT s.id, s.title, s.description, s.cover_photo_id, s.sort_order,
  (SELECT COUNT(*) FROM photos p WHERE p.section_id = s.id) AS photo_count FROM sections s`;

const toSection = (r: SectionRow): Section => ({
  id: r.id,
  title: r.title,
  description: r.description,
  cover: r.cover_photo_id,
  order: r.sort_order,
  photoCount: r.photo_count,
});

async function getSection(db: D1Database, id: string): Promise<Section> {
  const r = await db.prepare(`${SELECT} WHERE s.id = ?1`).bind(id).first<SectionRow>();
  if (!r) throw new AppError(404, 'not_found', 'Section not found');
  return toSection(r);
}

sectionRoutes.get('/sections', async (c) => {
  const r = await c.env.DB.prepare(`${SELECT} ORDER BY s.sort_order, s.id`).all<SectionRow>();
  return c.json({ sections: r.results.map(toSection) });
});

// PUT /sections/order (registered before :id routes; different method anyway).
sectionRoutes.put('/sections/order', async (c) => {
  const db = c.env.DB;
  const { ids } = await jsonBody(c, SectionOrderBodySchema);
  const all = await db.prepare('SELECT id FROM sections').all<{ id: string }>();
  const existing = new Set(all.results.map((s) => s.id));
  if (new Set(ids).size !== ids.length || ids.length !== existing.size || ids.some((i) => !existing.has(i))) {
    throw new AppError(400, 'bad_request', 'ids must list every section exactly once');
  }
  await db.batch([
    db
      .prepare('UPDATE sections SET sort_order = (SELECT CAST(j.key AS INTEGER) + 1 FROM json_each(?1) j WHERE j.value = sections.id)')
      .bind(jsonList(ids)),
    bumpChange(db),
  ]);
  return c.json({ ok: true as const });
});

sectionRoutes.post('/sections', async (c) => {
  const db = c.env.DB;
  const body = await jsonBody(c, CreateSectionBodySchema);
  if (await db.prepare('SELECT 1 AS x FROM sections WHERE id = ?1').bind(body.id).first()) throw new AppError(409, 'duplicate', `Section "${body.id}" already exists`);
  await db.batch([
    db
      .prepare('INSERT INTO sections (id, title, description, sort_order) VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM sections))')
      .bind(body.id, body.title, body.description ?? null),
    bumpChange(db),
  ]);
  return c.json(await getSection(db, body.id), 201);
});

sectionRoutes.patch('/sections/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const body = await jsonBody(c, PatchSectionBodySchema);
  await getSection(db, id);
  const set: string[] = [];
  const binds: unknown[] = [];
  if (body.title !== undefined) (set.push('title = ?'), binds.push(body.title));
  if (body.description !== undefined) (set.push('description = ?'), binds.push(body.description));
  if (body.cover !== undefined) {
    if (body.cover !== null) {
      const ok = await db.prepare('SELECT 1 AS x FROM photos WHERE id = ?1 AND section_id = ?2').bind(body.cover, id).first();
      if (!ok) throw new AppError(400, 'bad_request', 'cover must be a photo in this section');
    }
    set.push('cover_photo_id = ?');
    binds.push(body.cover);
  }
  if (set.length) await db.batch([db.prepare(`UPDATE sections SET ${set.join(', ')} WHERE id = ?`).bind(...binds, id), bumpChange(db)]);
  return c.json(await getSection(db, id));
});

sectionRoutes.delete('/sections/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const s = await getSection(db, id);
  if (s.photoCount > 0) throw new AppError(409, 'not_empty', `Section still has ${s.photoCount} photo(s); move or delete them first`);
  await db.batch([db.prepare('DELETE FROM sections WHERE id = ?1').bind(id), bumpChange(db)]);
  return c.json({ ok: true as const });
});
