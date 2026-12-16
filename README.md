# curtiskline.com

Personal site and photo gallery for **[curtiskline.com](https://curtiskline.com)**.

Astro static site, deployed to a Cloudflare Worker. Photos are managed in a private admin tool, [`admin/`](admin/README.md), at admin.curtiskline.com. Photos live in R2 and are resized
at the edge by Cloudflare Image Transformations — the repo contains no gallery photos,
only their metadata.

```
curtiskline.com                    →  Worker (static assets)  →  Astro dist/
img.curtiskline.com                →  R2 bucket (public custom domain)
img.curtiskline.com/cdn-cgi/image/ →  Image Transformations at the edge
```

**Stack:** Astro 5 (`output: 'static'`, no adapter) · SCSS · PhotoSwipe 5 · Zod · Cloudflare Workers + R2

No jQuery, no icon webfonts, no UI framework. The only client-side JS is a small
scroll script, the gallery filter, and the lightbox (dynamically imported on gallery
routes only).

---

## Quick start

Developed on Node 26 (CI uses 26; no `engines` pin; Astro 5 needs 18.20+ / 20.3+ / 22+).

```bash
npm install     # if sharp/esbuild binaries fail, allow install scripts: npm approve-scripts
npm run dev     # local dev server
npm run build   # → dist/  (this is what the Worker serves)
npm run preview # serve the built output
```

| Script | What it does |
|---|---|
| `npm run dev` | Astro dev server |
| `npm run build` | Static build to `dist/` |
| `npm run preview` | Preview the built site |
| `node scripts/gen-assets.mjs` | Regenerate favicon set + `og.jpg` into `public/` |

---

## Layout

```
src/
├─ layouts/       BaseLayout (head, meta, scroll script) · GalleryLayout (nav, filter, grid)
├─ pages/         index.astro · 404.astro · gallery/{index,[section],tag/[tag]}.astro
├─ components/    PhotoGrid · PhotoCard · FilterBar · Carousel · Icon (inline SVGs)
├─ content/       photo-schema.mjs (Zod) · year-tag.mjs
├─ lib/           cfImage.ts (transform URLs) · gallery.ts (sort/group helpers) · snapshot.ts (snapshot loader)
├─ scripts/       lightbox.ts (PhotoSwipe + deep links) · filter.ts (URL-synced tags)
└─ styles/        ported HTML5 UP SASS

scripts/          gen-assets.mjs
admin/            admin Worker + React SPA (own package.json) — see admin/README.md
.github/workflows/ci.yml   CI: admin typecheck/test/build, site build
public/           favicons, og.jpg, robots.txt, homepage images
```

## Content source (snapshot)

Photo metadata is no longer in git. The [admin tool](admin/README.md) keeps it in D1 and, on Publish,
writes a JSON snapshot to R2 (`https://img.curtiskline.com/_site/snapshot.json`) and
triggers a rebuild. `src/content.config.ts` loads both the `photos` and `sections`
collections from that snapshot (`src/lib/snapshot.ts`). The build **fails** if the
snapshot can't be fetched, isn't valid JSON, has the wrong `version`, or a photo uses
a tag that isn't in `snapshot.tags` (4-digit years excepted).

For local dev / offline builds:

```bash
SNAPSHOT_FILE=./snapshot.json npm run build    # read a local file (wins over the URL)
SNAPSHOT_URL=https://example/snap.json npm run dev   # override the default URL
```

`SNAPSHOT_FILE` takes precedence; otherwise `SNAPSHOT_URL` (default above) is fetched
with `cache: 'no-store'` and a cache-busting query param. Each build also emits
`/build.json` (`snapshotId`, `publishedAt`, `builtAt`) so the admin can tell when a
publish is live.

---

## Deploying

Cloudflare Workers Builds is connected to this repo and deploys `main` automatically
(`npm run build` → `wrangler deploy`, serving `./dist`). **Just push to `main`.**

The Worker name in `wrangler.jsonc` is `curtiskline-github-io` and must stay that way —
it's the Worker the apex domain is routed to. It does not follow a repo rename.

Verify a push actually deployed — the repo connection has silently dropped before,
leaving pushes with no build and the previous version still live:

```bash
npx wrangler deployments list --name curtiskline-github-io
```

The newest entry should be newer than your push. If it isn't, check
**Workers & Pages → curtiskline-github-io → Settings → Builds** for a disconnected
repo or a failed build.

---

## Docs

- [`admin/README.md`](admin/README.md) — the admin tool: architecture, auth, local dev, deploy,
  secrets, publish/rollback model.
- **[`docs/REBUILD-STATUS.md`](docs/REBUILD-STATUS.md)** — what's actually built, live
  infrastructure and IDs, decisions made along the way, gotchas, what's left. **Start here.**
- [`docs/REBUILD-HANDOFF.md`](docs/REBUILD-HANDOFF.md) — the original rebuild plan:
  why Astro, why Cloudflare, the gallery UX spec and cost budget.

---

## Credits

Design based on [Highlights](https://html5up.net/highlights) by
[HTML5 UP](https://html5up.net) / [@ajlkn](https://twitter.com/ajlkn), used under the
[CCA 3.0 license](https://html5up.net/license) (see `LICENSE.txt`). The original
template's jQuery, Font Awesome webfonts, and demo content have been replaced; the
visual design is retained.
