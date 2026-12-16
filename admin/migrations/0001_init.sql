-- curtiskline-admin: source of truth for gallery metadata.
-- Originals live in R2 (curtiskline-photos); the public site is built from a
-- JSON snapshot of these tables written to R2 on Publish.

CREATE TABLE sections (
  id             TEXT PRIMARY KEY,              -- slug, e.g. "burning-man"
  title          TEXT NOT NULL,
  description    TEXT,
  cover_photo_id TEXT REFERENCES photos(id) ON DELETE SET NULL,
  sort_order     INTEGER NOT NULL DEFAULT 0
);

-- Controlled tag vocabulary. 4-digit years are valid tags without a row here.
CREATE TABLE tags (
  slug       TEXT PRIMARY KEY,                  -- lowercase kebab-case
  grp        TEXT,                              -- optional grouping: event | place | subject | mood
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE photos (
  id             TEXT PRIMARY KEY,              -- stable slug, e.g. "dsc-0025-05cb43e3"
  r2_key         TEXT NOT NULL UNIQUE,          -- e.g. "photos/burning-man/2025/dsc-0025-05cb43e3.jpg"
  section_id     TEXT NOT NULL REFERENCES sections(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  title          TEXT,
  caption        TEXT,
  alt            TEXT NOT NULL DEFAULT '',      -- empty = "needs alt"; blocks Publish
  taken_at       TEXT,                          -- ISO 8601, from EXIF DateTimeOriginal
  width          INTEGER NOT NULL CHECK (width > 0),
  height         INTEGER NOT NULL CHECK (height > 0),
  color          TEXT NOT NULL,                 -- "#rrggbb" grid placeholder
  featured       INTEGER NOT NULL DEFAULT 0 CHECK (featured IN (0, 1)),
  featured_order INTEGER,                       -- homepage carousel order (NULL = unordered)
  position       INTEGER,                       -- manual order within section (NULL = by date)
  camera         TEXT,
  lens           TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX photos_section ON photos(section_id);
CREATE INDEX photos_featured ON photos(featured) WHERE featured = 1;

-- tag is either tags.slug or a 4-digit year (validated in the API, so no FK).
CREATE TABLE photo_tags (
  photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (photo_id, tag)
);
CREATE INDEX photo_tags_tag ON photo_tags(tag);

-- One row per Publish. snapshot_key is the dated copy kept for rollback.
CREATE TABLE publishes (
  id           TEXT PRIMARY KEY,                -- snapshot id (also embedded in the snapshot + site /build.json)
  created_at   TEXT NOT NULL,
  snapshot_key TEXT NOT NULL,
  photo_count  INTEGER NOT NULL,
  note         TEXT,                            -- e.g. "rollback to <id>"
  change_seq   INTEGER NOT NULL DEFAULT 0       -- meta.change_seq read in the same batch as the snapshot data; "dirty" = current seq > this
);

-- R2 originals of deleted photos. Purged only once a publish that no longer
-- references them is confirmed live, so the live site never 404s an image.
CREATE TABLE pending_r2_deletes (
  r2_key     TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
);

-- key/value: "change_seq" (integer, incremented in SQL by every mutation; compared
-- with publishes.change_seq to show "unpublished changes") and "last_change_at"
-- (SQL time of the last mutation, display only).
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
