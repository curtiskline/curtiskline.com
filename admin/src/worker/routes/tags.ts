import { Hono } from 'hono';
import { CreateTagBodySchema, PatchTagBodySchema, YEAR_TAG_RE, type Tag, type TagGroup } from '../../shared/api';
import { bumpChange } from '../db';
import { AppError, jsonBody, type HonoEnv } from '../http';

export const tagRoutes = new Hono<HonoEnv>();

async function tagCount(db: D1Database, slug: string): Promise<number> {
  return (await db.prepare('SELECT COUNT(*) AS n FROM photo_tags WHERE tag = ?1').bind(slug).first<{ n: number }>())?.n ?? 0;
}

async function getTag(db: D1Database, slug: string): Promise<Tag | null> {
  const r = await db.prepare('SELECT slug, grp FROM tags WHERE slug = ?1').bind(slug).first<{ slug: string; grp: TagGroup | null }>();
  if (!r) return null;
  return { slug: r.slug, group: r.grp, count: await tagCount(db, slug), isYear: false };
}

// GET /tags: vocabulary + year tags in use.
tagRoutes.get('/tags', async (c) => {
  const db = c.env.DB;
  const [vocab, years] = await db.batch([
    db.prepare('SELECT t.slug, t.grp, (SELECT COUNT(*) FROM photo_tags pt WHERE pt.tag = t.slug) AS n FROM tags t ORDER BY t.slug'),
    db.prepare('SELECT tag, COUNT(*) AS n FROM photo_tags WHERE tag NOT IN (SELECT slug FROM tags) GROUP BY tag ORDER BY tag'),
  ]);
  const tags: Tag[] = [
    ...(vocab!.results as { slug: string; grp: TagGroup | null; n: number }[]).map((r) => ({ slug: r.slug, group: r.grp, count: r.n, isYear: false })),
    ...(years!.results as { tag: string; n: number }[]).filter((r) => YEAR_TAG_RE.test(r.tag)).map((r) => ({ slug: r.tag, group: null, count: r.n, isYear: true })),
  ];
  return c.json({ tags });
});

tagRoutes.post('/tags', async (c) => {
  const db = c.env.DB;
  const body = await jsonBody(c, CreateTagBodySchema);
  if (YEAR_TAG_RE.test(body.slug)) throw new AppError(400, 'bad_request', 'Years are valid tags automatically and are not added to the vocabulary');
  if (await getTag(db, body.slug)) throw new AppError(409, 'duplicate', `Tag "${body.slug}" already exists`);
  await db.batch([db.prepare('INSERT INTO tags (slug, grp) VALUES (?1, ?2)').bind(body.slug, body.group ?? null), bumpChange(db)]);
  return c.json((await getTag(db, body.slug))!, 201);
});

tagRoutes.patch('/tags/:slug', async (c) => {
  const db = c.env.DB;
  const slug = c.req.param('slug');
  const body = await jsonBody(c, PatchTagBodySchema);
  const current = await getTag(db, slug);
  if (!current) throw new AppError(404, 'not_found', 'Tag not found');
  const now = c.get('deps').now().toISOString();
  const target = body.slug ?? slug;

  if (target === slug) {
    const group = body.group === undefined ? current.group : body.group;
    await db.batch([db.prepare('UPDATE tags SET grp = ?1 WHERE slug = ?2').bind(group, slug), bumpChange(db)]);
    return c.json({ tag: (await getTag(db, slug))!, merged: false });
  }
  if (YEAR_TAG_RE.test(target)) throw new AppError(400, 'bad_request', 'A tag cannot be renamed to a year');

  const existing = await getTag(db, target);
  if (existing) {
    // MERGE into the existing tag: repoint (duplicates ignored), drop the old rows; the target keeps its own group.
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO photo_tags (photo_id, tag) SELECT photo_id, ?2 FROM photo_tags WHERE tag = ?1').bind(slug, target),
      db.prepare('DELETE FROM photo_tags WHERE tag = ?1').bind(slug),
      db.prepare('DELETE FROM tags WHERE slug = ?1').bind(slug),
      bumpChange(db),
    ]);
    return c.json({ tag: (await getTag(db, target))!, merged: true });
  }
  const group = body.group === undefined ? current.group : body.group;
  await db.batch([
    db.prepare('INSERT INTO tags (slug, grp, created_at) SELECT ?2, ?3, created_at FROM tags WHERE slug = ?1').bind(slug, target, group),
    db.prepare('UPDATE photo_tags SET tag = ?2 WHERE tag = ?1').bind(slug, target),
    db.prepare('DELETE FROM tags WHERE slug = ?1').bind(slug),
    bumpChange(db),
  ]);
  return c.json({ tag: (await getTag(db, target))!, merged: false });
});

tagRoutes.delete('/tags/:slug', async (c) => {
  const db = c.env.DB;
  const slug = c.req.param('slug');
  const inVocab = await db.prepare('SELECT 1 AS x FROM tags WHERE slug = ?1').bind(slug).first();
  const affected = await tagCount(db, slug);
  if (!inVocab && affected === 0) throw new AppError(404, 'not_found', 'Tag not found');
  await db.batch([
    db.prepare('DELETE FROM photo_tags WHERE tag = ?1').bind(slug),
    db.prepare('DELETE FROM tags WHERE slug = ?1').bind(slug),
    bumpChange(db),
  ]);
  return c.json({ affected });
});
