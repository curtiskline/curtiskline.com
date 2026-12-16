/** D1 helpers shared by the routes. All SQL is parameterised; id lists are passed as ONE JSON bind and expanded with json_each(). */
import { YEAR_TAG_RE, type Photo } from '../shared/api';
import { AppError } from './http';

export interface PhotoRow {
  id: string;
  r2_key: string;
  section_id: string;
  title: string | null;
  caption: string | null;
  alt: string;
  taken_at: string | null;
  width: number;
  height: number;
  color: string;
  featured: number;
  featured_order: number | null;
  position: number | null;
  camera: string | null;
  lens: string | null;
  created_at: string;
  updated_at: string;
}

export const PHOTO_COLUMNS =
  'p.id, p.r2_key, p.section_id, p.title, p.caption, p.alt, p.taken_at, p.width, p.height, p.color, p.featured, p.featured_order, p.position, p.camera, p.lens, p.created_at, p.updated_at';

export function toPhoto(r: PhotoRow, tags: string[]): Photo {
  return {
    id: r.id,
    key: r.r2_key,
    section: r.section_id,
    title: r.title,
    caption: r.caption,
    alt: r.alt,
    date: r.taken_at,
    width: r.width,
    height: r.height,
    color: r.color,
    featured: r.featured === 1,
    featuredOrder: r.featured_order,
    position: r.position,
    camera: r.camera,
    lens: r.lens,
    tags: [...tags].sort(),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Photos matching `where` (an SQL fragment over alias `p`) with their tags; two queries total. */
export async function fetchPhotos(db: D1Database, where: string, binds: unknown[]): Promise<Photo[]> {
  const w = where ? `WHERE ${where}` : '';
  const [rows, tagRows] = await db.batch([
    db
      .prepare(`SELECT ${PHOTO_COLUMNS} FROM photos p ${w} ORDER BY p.section_id, p.position IS NULL, p.position, p.taken_at IS NULL, p.taken_at, p.id`)
      .bind(...binds),
    db.prepare(`SELECT pt.photo_id, pt.tag FROM photo_tags pt JOIN photos p ON p.id = pt.photo_id ${w}`).bind(...binds),
  ]);
  const byPhoto = new Map<string, string[]>();
  for (const t of (tagRows!.results as { photo_id: string; tag: string }[])) {
    const list = byPhoto.get(t.photo_id);
    if (list) list.push(t.tag);
    else byPhoto.set(t.photo_id, [t.tag]);
  }
  return (rows!.results as unknown as PhotoRow[]).map((r) => toPhoto(r, byPhoto.get(r.id) ?? []));
}

export async function fetchPhoto(db: D1Database, id: string): Promise<Photo | null> {
  return (await fetchPhotos(db, 'p.id = ?', [id]))[0] ?? null;
}

export async function requirePhoto(db: D1Database, id: string): Promise<Photo> {
  const p = await fetchPhoto(db, id);
  if (!p) throw new AppError(404, 'not_found', 'Photo not found');
  return p;
}

/**
 * Marks "something changed since the last publish". Include in EVERY mutating batch.
 * `change_seq` is a monotonic integer incremented in SQL (never a client-side timestamp); `last_change_at` is SQL time, display only.
 */
export function bumpChange(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO meta (key, value) VALUES ('change_seq', '1'), ('last_change_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ON CONFLICT(key) DO UPDATE SET value = CASE meta.key WHEN 'change_seq' THEN CAST(meta.value AS INTEGER) + 1 ELSE excluded.value END`,
  );
}

export async function getMeta(db: D1Database, key: string): Promise<string | null> {
  const r = await db.prepare('SELECT value FROM meta WHERE key = ?1').bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

export async function sectionExists(db: D1Database, id: string): Promise<boolean> {
  return (await db.prepare('SELECT 1 AS x FROM sections WHERE id = ?1').bind(id).first()) !== null;
}

export async function vocabularySlugs(db: D1Database): Promise<string[]> {
  const r = await db.prepare('SELECT slug FROM tags ORDER BY slug').all<{ slug: string }>();
  return r.results.map((x) => x.slug);
}

/** Dedupe and verify every tag is in the vocabulary or is a 4-digit year; 400 listing the unknown ones. */
export async function validateTags(db: D1Database, tags: string[]): Promise<string[]> {
  const unique = [...new Set(tags)];
  if (unique.length === 0) return unique;
  const vocab = new Set(await vocabularySlugs(db));
  const unknown = unique.filter((t) => !vocab.has(t) && !YEAR_TAG_RE.test(t));
  if (unknown.length) throw new AppError(400, 'unknown_tag', `Unknown tag(s): ${unknown.join(', ')}. Add them to the vocabulary first.`);
  return unique;
}

export const jsonList = (xs: unknown[]) => JSON.stringify(xs);

/** Escape `%`, `_` and `\` for a LIKE ... ESCAPE '\' pattern. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** SQL predicate: tag value `v` (a column/expression) is in the vocabulary or is a 4-digit year (19xx/20xx). Use inside the write batch so a concurrently deleted tag cannot be re-attached. */
export const tagAllowedSql = (v: string) => `(EXISTS (SELECT 1 FROM tags tg WHERE tg.slug = ${v}) OR ${v} GLOB '19[0-9][0-9]' OR ${v} GLOB '20[0-9][0-9]')`;
