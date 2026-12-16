/**
 * Pure snapshot builder: D1 rows in, the JSON the Astro site builds from out. No I/O so it is trivially testable.
 * Format is a contract with the site build: see SnapshotSchema in src/shared/api.ts.
 */
import { SnapshotSchema, YEAR_TAG_RE, type Snapshot, type SnapshotPhoto, type SnapshotSection } from '../shared/api';

export interface SnapshotSectionRow {
  id: string;
  title: string;
  description: string | null;
  cover_photo_id: string | null;
  sort_order: number;
}
export interface SnapshotPhotoRow {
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
  tags: string[];
}

const nonEmpty = (s: string | null | undefined): string | undefined => (s && s.trim() !== '' ? s : undefined);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildSnapshot(input: {
  id: string;
  publishedAt: Date;
  sections: SnapshotSectionRow[];
  photos: SnapshotPhotoRow[];
  /** Controlled vocabulary slugs (years are implicit). */
  vocabulary: string[];
}): Snapshot {
  const photoSection = new Map(input.photos.map((p) => [p.id, p.section_id]));

  const sections: SnapshotSection[] = [...input.sections]
    .sort((a, b) => a.sort_order - b.sort_order || cmp(a.id, b.id))
    .map((s) => {
      const out: SnapshotSection = { id: s.id, title: s.title, order: s.sort_order };
      const description = nonEmpty(s.description);
      if (description) out.description = description;
      // Only a cover that really lives in this section is emitted.
      if (s.cover_photo_id && photoSection.get(s.cover_photo_id) === s.id) out.cover = s.cover_photo_id;
      return out;
    });

  const photos: SnapshotPhoto[] = [...input.photos]
    .sort((a, b) => cmp(a.id, b.id))
    .map((p) => {
      const out: SnapshotPhoto = { id: p.id, key: p.r2_key, section: p.section_id } as SnapshotPhoto;
      const title = nonEmpty(p.title);
      if (title) out.title = title;
      const caption = nonEmpty(p.caption);
      if (caption) out.caption = caption;
      out.alt = p.alt;
      out.tags = [...new Set(p.tags)].sort(cmp);
      if (p.taken_at && !Number.isNaN(Date.parse(p.taken_at))) out.date = new Date(p.taken_at).toISOString();
      out.width = p.width;
      out.height = p.height;
      out.color = p.color;
      out.featured = p.featured === 1;
      if (p.featured === 1 && p.featured_order !== null) out.order = p.featured_order;
      if (p.position !== null) out.position = p.position;
      const camera = nonEmpty(p.camera);
      if (camera) out.camera = camera;
      const lens = nonEmpty(p.lens);
      if (lens) out.lens = lens;
      return out;
    });

  return {
    version: 1,
    id: input.id,
    publishedAt: input.publishedAt.toISOString(),
    sections,
    tags: [...new Set(input.vocabulary)].sort(cmp),
    photos,
  };
}

/** Stable serialisation (2-space indent + trailing newline) so R2 objects and diffs are predictable. */
export function serializeSnapshot(s: Snapshot): string {
  return JSON.stringify(s, null, 2) + '\n';
}

const MAX_PROBLEMS = 50;

/**
 * Everything the site build would reject, checked BEFORE any R2 write. Mirrors src/content/photo-schema.mjs and src/content.config.ts
 * (photo schema; every tag in the snapshot vocabulary or a 4-digit year; alt required) plus referential integrity
 * (every photo's section exists, every cover is a photo in that section). Returns human-readable problems (empty = valid).
 */
export function validateForSite(snapshot: unknown): string[] {
  const problems: string[] = [];
  const parsed = SnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 10)) problems.push(`schema: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    return problems;
  }
  const snap = parsed.data;
  const vocab = new Set(snap.tags);
  const sectionIds = new Set<string>();
  for (const s of snap.sections) {
    if (sectionIds.has(s.id)) problems.push(`duplicate section "${s.id}"`);
    sectionIds.add(s.id);
  }
  const photoSection = new Map<string, string>();
  for (const p of snap.photos) {
    if (photoSection.has(p.id)) problems.push(`duplicate photo id "${p.id}"`);
    photoSection.set(p.id, p.section);
    if (p.alt.trim() === '') problems.push(`photo "${p.id}" has no alt text`);
    if (!sectionIds.has(p.section)) problems.push(`photo "${p.id}" is in unknown section "${p.section}"`);
    for (const t of p.tags) if (!vocab.has(t) && !YEAR_TAG_RE.test(t)) problems.push(`photo "${p.id}" has unknown tag "${t}"`);
    if (p.date !== undefined && Number.isNaN(Date.parse(p.date))) problems.push(`photo "${p.id}" has an invalid date`);
  }
  for (const s of snap.sections) {
    if (s.cover !== undefined && photoSection.get(s.cover) !== s.id) problems.push(`section "${s.id}" cover "${s.cover}" is not a photo in that section`);
  }
  return problems.slice(0, MAX_PROBLEMS);
}
