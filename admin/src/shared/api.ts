/**
 * Shared API contract for the curtiskline admin: zod schemas + inferred TypeScript types for every request and
 * response under `/api`. Imported by the Worker (validation) and by the SPA (types, optional runtime parsing).
 *
 * Conventions
 *  - All bodies are JSON except `POST /api/photos`, which is multipart (`file` + `meta`).
 *  - Errors: `{ error: { code, message } }` with the HTTP status in the response (see `ApiErrorSchema`).
 *    Exception: `POST /api/publish` blocked by missing alt text answers 409 with `PublishBlockedSchema`.
 *  - Mutating requests (everything but GET/HEAD) must carry an `Origin` header equal to the page origin (browsers do this).
 *  - Timestamps are ISO 8601 strings. `date` on a photo is the EXIF capture time (nullable); `createdAt`/`updatedAt` are row times.
 *  - Nullable text fields come back as `null` (never `""`); sending `""` for title/caption/camera/lens stores `null`.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------------------------------

/** Lowercase kebab-case slug: `burning-man`, `black-rock-city`. Used for section ids and tag slugs. */
export const SlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens (kebab-case)');

/** A 4-digit year (1900-2099). Years are valid photo tags without a row in the vocabulary. */
export const YEAR_TAG_RE = /^(19|20)\d{2}$/;
export const YearTagSchema = z.string().regex(YEAR_TAG_RE);

/** A tag on a photo: a vocabulary slug or a 4-digit year. Vocabulary membership is checked server-side (400 on unknown). */
export const TagValueSchema = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** Optional grouping of vocabulary tags. */
export const TAG_GROUPS = ['event', 'place', 'subject', 'mood'] as const;
export const TagGroupSchema = z.enum(TAG_GROUPS);
export type TagGroup = z.infer<typeof TagGroupSchema>;

export const PhotoIdSchema = z.string().min(1).max(200);

/** ISO 8601 date-time string (anything `Date.parse` accepts and that round-trips through `toISOString`). */
export const IsoDateSchema = z
  .string()
  .max(40)
  .refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date');

/** `#rrggbb` dominant colour used as the grid placeholder. */
export const ColorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, 'Expected #rrggbb');

/** Section ids per-photo limits. */
export const MAX_ALT = 500;
export const MAX_TITLE = 200;
export const MAX_CAPTION = 2000;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_BULK_IDS = 1000;

// ---------------------------------------------------------------------------------------------------------------------
// Errors + /me
// ---------------------------------------------------------------------------------------------------------------------

export const ApiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string(), requestId: z.string().optional(), details: z.record(z.string(), z.unknown()).optional() }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/** GET /api/me */
export const MeResponseSchema = z.object({ email: z.string() });
export type MeResponse = z.infer<typeof MeResponseSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Photos
// ---------------------------------------------------------------------------------------------------------------------

/** A photo as returned by the API. `key` is the R2 object key; build image URLs with `${IMG_HOST}/cdn-cgi/image/<opts>/${key}`. */
export const PhotoSchema = z.object({
  id: z.string(),
  key: z.string(),
  section: z.string(),
  title: z.string().nullable(),
  caption: z.string().nullable(),
  /** Empty string = "needs alt text"; blocks Publish. */
  alt: z.string(),
  date: z.string().nullable(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  color: z.string(),
  featured: z.boolean(),
  /** Homepage carousel order (0-based); null when not featured / unordered. */
  featuredOrder: z.number().int().nullable(),
  /** Manual order within the section (0-based); null = date order. */
  position: z.number().int().nullable(),
  camera: z.string().nullable(),
  lens: z.string().nullable(),
  /** Sorted alphabetically. */
  tags: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Photo = z.infer<typeof PhotoSchema>;

/**
 * GET /api/photos query. `missingAlt=1` => only photos with empty alt; `featured=1` => only featured. `q` matches id/title/caption/alt
 * (case-insensitive literal substring, max 100 chars; `%` and `_` are ordinary characters). Results are ordered by section, manual position, then capture date, then id.
 */
export const PhotoListQuerySchema = z.object({
  section: z.string().max(64).optional(),
  tag: z.string().max(64).optional(),
  q: z.string().max(100).optional(),
  missingAlt: z.enum(['1']).optional(),
  featured: z.enum(['1']).optional(),
});
export type PhotoListQuery = z.infer<typeof PhotoListQuerySchema>;

/** GET /api/photos response. */
export const PhotoListResponseSchema = z.object({ photos: z.array(PhotoSchema) });
export type PhotoListResponse = z.infer<typeof PhotoListResponseSchema>;

const nullableText = (max: number) =>
  z
    .string()
    .max(max)
    .nullable()
    .transform((v) => (v === null || v.trim() === '' ? null : v.trim()));

/**
 * PATCH /api/photos/:id. Every field optional; only the fields present are changed.
 * `tags` REPLACES the whole tag set. Changing `section` resets `position` and clears the old section's cover if it was this photo.
 * `featured: true` appends to the end of the carousel order; `false` removes it.
 */
export const PatchPhotoBodySchema = z
  .object({
    title: nullableText(MAX_TITLE),
    caption: nullableText(MAX_CAPTION),
    alt: z.string().max(MAX_ALT).transform((v) => v.trim()),
    date: IsoDateSchema.nullable(),
    section: SlugSchema,
    tags: z.array(TagValueSchema).max(100),
    featured: z.boolean(),
    camera: nullableText(200),
    lens: nullableText(200),
  })
  .partial()
  .strict();
export type PatchPhotoBody = z.input<typeof PatchPhotoBodySchema>;

/** DELETE /api/photos/:id response. The R2 object is NOT deleted until a later Publish goes live. */
export const OkResponseSchema = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponseSchema>;

/**
 * POST /api/photos (multipart/form-data).
 *   file: the JPEG (already downscaled / re-encoded in the browser; max 25 MB; metadata is stripped again server-side)
 *   meta: JSON string matching `UploadMetaSchema`
 * Responds 201 with a `Photo` (alt = ""). 409 if the same content already exists in the library.
 */
export const UploadMetaSchema = z.object({
  /** Original filename; only used to derive the id stem (`DSC_0025.JPG` -> `dsc-0025-<hash8>`). */
  filename: z.string().min(1).max(255),
  section: SlugSchema,
  /** EXIF capture time read in the browser. Determines the year folder of the R2 key. */
  date: IsoDateSchema.optional(),
  camera: z.string().max(200).optional(),
  lens: z.string().max(200).optional(),
  color: ColorSchema,
  tags: z.array(TagValueSchema).max(100).optional(),
});
export type UploadMeta = z.input<typeof UploadMetaSchema>;

/** POST /api/photos/bulk. A discriminated union on `op`; responds `{ affected }` (number of photos that exist among `ids`). */
const BulkIds = z.array(PhotoIdSchema).min(1).max(MAX_BULK_IDS);
export const BulkBodySchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('addTags'), ids: BulkIds, tags: z.array(TagValueSchema).min(1).max(100) }),
  z.object({ op: z.literal('removeTags'), ids: BulkIds, tags: z.array(TagValueSchema).min(1).max(100) }),
  z.object({ op: z.literal('setSection'), ids: BulkIds, section: SlugSchema }),
  z.object({ op: z.literal('setFeatured'), ids: BulkIds, featured: z.boolean() }),
  z.object({ op: z.literal('delete'), ids: BulkIds }),
]);
export type BulkBody = z.input<typeof BulkBodySchema>;
export const BulkResponseSchema = z.object({ affected: z.number().int() });
export type BulkResponse = z.infer<typeof BulkResponseSchema>;

/** POST /api/photos/:id/suggest response. Nothing is saved; the UI decides what to apply. `tags` are always from the vocabulary (plus the photo's year). */
export const SuggestResponseSchema = z.object({
  alt: z.string(),
  title: z.string(),
  tags: z.array(z.string()),
});
export type SuggestResponse = z.infer<typeof SuggestResponseSchema>;

/** PUT /api/sections/:id/photo-order and PUT /api/featured-order. */
export const OrderBodySchema = z.object({ ids: z.array(PhotoIdSchema).max(5000) });
export type OrderBody = z.infer<typeof OrderBodySchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------------------------------

export const SectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  /** Photo id used as the section cover (must be in the section) or null. */
  cover: z.string().nullable(),
  /** 1-based position in the gallery index. */
  order: z.number().int(),
  photoCount: z.number().int(),
});
export type Section = z.infer<typeof SectionSchema>;

/** GET /api/sections */
export const SectionListResponseSchema = z.object({ sections: z.array(SectionSchema) });
export type SectionListResponse = z.infer<typeof SectionListResponseSchema>;

/** POST /api/sections (201 -> Section; 409 if the id exists). Appended at the end of the order. */
export const CreateSectionBodySchema = z.object({
  id: SlugSchema,
  title: z.string().trim().min(1).max(100),
  description: nullableText(2000).optional(),
});
export type CreateSectionBody = z.input<typeof CreateSectionBodySchema>;

/** PATCH /api/sections/:id. `cover` must be the id of a photo in this section, or null to clear. */
export const PatchSectionBodySchema = z
  .object({
    title: z.string().trim().min(1).max(100),
    description: nullableText(2000),
    cover: PhotoIdSchema.nullable(),
  })
  .partial()
  .strict();
export type PatchSectionBody = z.input<typeof PatchSectionBodySchema>;

/** PUT /api/sections/order: must list every section exactly once; sets order 1..n. */
export const SectionOrderBodySchema = z.object({ ids: z.array(SlugSchema).max(500) });
export type SectionOrderBody = z.infer<typeof SectionOrderBodySchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------------------------------------------------

export const TagSchema = z.object({
  slug: z.string(),
  group: TagGroupSchema.nullable(),
  /** Number of photos carrying the tag. */
  count: z.number().int(),
  /** True for 4-digit year tags found on photos that have no vocabulary row (not editable). */
  isYear: z.boolean(),
});
export type Tag = z.infer<typeof TagSchema>;

/** GET /api/tags: vocabulary (sorted by slug) followed by year tags in use. */
export const TagListResponseSchema = z.object({ tags: z.array(TagSchema) });
export type TagListResponse = z.infer<typeof TagListResponseSchema>;

/** POST /api/tags (201 -> Tag; 400 for a year; 409 if it exists). */
export const CreateTagBodySchema = z.object({ slug: SlugSchema, group: TagGroupSchema.nullable().optional() });
export type CreateTagBody = z.input<typeof CreateTagBodySchema>;

/**
 * PATCH /api/tags/:slug. Renaming to a slug that already exists is a MERGE (photos are repointed, duplicates dropped,
 * the old tag removed; the surviving tag keeps its own group).
 */
export const PatchTagBodySchema = z.object({ slug: SlugSchema.optional(), group: TagGroupSchema.nullable().optional() }).strict();
export type PatchTagBody = z.input<typeof PatchTagBodySchema>;
export const PatchTagResponseSchema = z.object({ tag: TagSchema, merged: z.boolean() });
export type PatchTagResponse = z.infer<typeof PatchTagResponseSchema>;

/** DELETE /api/tags/:slug: removes the tag from every photo; `affected` = photos that carried it. */
export const DeleteTagResponseSchema = z.object({ affected: z.number().int() });
export type DeleteTagResponse = z.infer<typeof DeleteTagResponseSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------------------------------------------------

export const PublishSchema = z.object({
  /** Snapshot id, e.g. `20261216T104400Z`. For a rollback row this is a fresh id and `note` is `rollback to <id>`. */
  id: z.string(),
  createdAt: z.string(),
  snapshotKey: z.string(),
  photoCount: z.number().int(),
  note: z.string().nullable(),
});
export type Publish = z.infer<typeof PublishSchema>;

export const PublishBlockerSchema = z.object({ photoId: z.string(), reason: z.string() });
export type PublishBlocker = z.infer<typeof PublishBlockerSchema>;

/** GET /api/publish/status. `live` is read from `${SITE_ORIGIN}/build.json` and is null if the site is unreachable. */
export const PublishStatusSchema = z.object({
  /** True when there are unpublished changes (or nothing has been published, or the last action was a rollback). */
  dirty: z.boolean(),
  lastChangeAt: z.string().nullable(),
  blockers: z.array(PublishBlockerSchema),
  latest: PublishSchema.nullable(),
  live: z.object({ snapshotId: z.string(), builtAt: z.string() }).nullable(),
  history: z.array(PublishSchema),
  /** Deleted photos whose R2 originals are still queued for deletion. */
  pendingPurge: z.number().int(),
  /** True when `POST /api/publish/purge` would do something: the live site is built from the latest publish and pendingPurge > 0. */
  canPurge: z.boolean(),
});
export type PublishStatus = z.infer<typeof PublishStatusSchema>;

/** POST /api/publish and POST /api/publish/rollback/:id response. `buildTriggered` is false when the deploy hook is unset or failed. */
export const PublishResponseSchema = PublishSchema.extend({ buildTriggered: z.boolean() });
export type PublishResponse = z.infer<typeof PublishResponseSchema>;

/** POST /api/publish/purge response: number of queue entries cleared (R2 originals deleted). 409 `not_live` if the live site is not yet built from the latest publish. */
export const PurgeResponseSchema = z.object({ purged: z.number().int() });
export type PurgeResponse = z.infer<typeof PurgeResponseSchema>;

/**
 * POST /api/publish answers 409 `invalid_snapshot` (nothing written) when the snapshot would be rejected by the site build or an original is
 * missing from R2: `error.details.problems` is a string[] (max 50). Rollback answers 409 `images_missing` (`details.missing`).
 */
export const InvalidSnapshotSchema = z.object({
  error: z.object({ code: z.literal('invalid_snapshot'), message: z.string(), details: z.object({ problems: z.array(z.string()) }) }),
});
export type InvalidSnapshot = z.infer<typeof InvalidSnapshotSchema>;

/** POST /api/publish answers 409 with this when photos still lack alt text. */
export const PublishBlockedSchema = z.object({
  error: z.object({ code: z.literal('publish_blocked'), message: z.string() }),
  blockers: z.array(PublishBlockerSchema),
});
export type PublishBlocked = z.infer<typeof PublishBlockedSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Snapshot (written to R2 `_site/snapshot.json`; consumed by the Astro site build)
// ---------------------------------------------------------------------------------------------------------------------

export const SnapshotSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  cover: z.string().optional(),
  order: z.number().int(),
});
export const SnapshotPhotoSchema = z.object({
  id: z.string(),
  key: z.string(),
  section: z.string(),
  title: z.string().optional(),
  caption: z.string().optional(),
  alt: z.string().min(1),
  tags: z.array(z.string()),
  date: z.string().optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  color: ColorSchema,
  featured: z.boolean(),
  /** Homepage carousel order (featured_order). */
  order: z.number().int().optional(),
  /** In-section manual position. */
  position: z.number().int().optional(),
  camera: z.string().optional(),
  lens: z.string().optional(),
});
export const SnapshotSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  publishedAt: z.string(),
  sections: z.array(SnapshotSectionSchema),
  /** Full controlled vocabulary, sorted. 4-digit years are implicitly valid and not listed. */
  tags: z.array(z.string()),
  /** Sorted by id. */
  photos: z.array(SnapshotPhotoSchema),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;
export type SnapshotPhoto = z.infer<typeof SnapshotPhotoSchema>;
export type SnapshotSection = z.infer<typeof SnapshotSectionSchema>;
