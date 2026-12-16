# curtiskline.com — Rebuild Status & Working Notes

**Updated:** 2026-12-16
**Companion to:** [`REBUILD-HANDOFF.md`](./REBUILD-HANDOFF.md) — that doc is the *plan* (why Astro, why Cloudflare, the UX spec). **This doc is what was actually built, the decisions made along the way, and how to keep working on it.**

> Read this first when picking the project up on a new machine. Claude Code's per-machine memory does **not** sync across computers; everything you need is captured here and in the repo.

---

## 1. TL;DR — where things stand

All five phases from the handoff are **built, committed, and on `main`**, and the **cutover is complete** — `curtiskline.com` is served by the Cloudflare Worker, GitHub Pages is deleted, and the repo has been renamed to `curtiskline.com`. Since then, photo metadata moved out of git into an **admin tool** (D1 + a Worker at `admin.curtiskline.com`, see [`admin/README.md`](../admin/README.md)). What's left is content: four empty sections and the accent-contrast decision (§7).

| Phase | Status |
|---|---|
| 1 — Scaffold (Astro homepage, jQuery-free) | ✅ done |
| 2 — Pipeline (R2 + `cfImage`) + infra provisioned | ✅ done, live (ingest CLI since replaced by the admin) |
| 3 — Gallery core (routes, grid, PhotoSwipe) | ✅ done |
| 4 — Filters, tag routes, homepage carousel | ✅ done |
| 5 — Favicon/OG/sitemap/robots/404 + perf | ✅ done |
| Admin tool (upload, edit, publish from D1 → R2 snapshot) | ✅ built; deploy per `admin/README.md` |
| Cutover (deploy → flip DNS → retire Pages) | ✅ done |

**Live:** https://curtiskline.com — all routes 200, custom 404, gallery images load from the transform CDN.
**Worker preview:** https://curtiskline-github-io.prime-561.workers.dev (still valid; useful for testing a deploy before checking the apex).

---

## 2. Live infrastructure (Cloudflare)

Everything is on the Cloudflare account that manages the domain. **`wrangler` must be logged into this account** (`wrangler login`) to touch any of it.

| Thing | Value |
|---|---|
| CF account | **prime@rr0.dev** (this account manages curtiskline.com; the domain lives here even though Curtis's primary email differs) |
| Account ID | `561879d9155cff5f7d2b079c60fd6423` |
| Zone | curtiskline.com — Zone ID `830be106c1902835a81016a05a41696f` |
| R2 bucket | `curtiskline-photos` (originals live here, EXIF-stripped; also holds the published `_site/snapshot.json` and dated `_site/snapshots/`) |
| Image host | `img.curtiskline.com` — R2 custom domain, **Image Transformations enabled** on the zone |
| Worker (preview) | `curtiskline-github-io.prime-561.workers.dev` (deployed via Workers Builds) |
| Admin Worker | `curtiskline-admin` at **https://admin.curtiskline.com** (Hono API + React SPA; custom domain, `workers_dev` and previews off). Deployed **manually** (`cd admin && npm run deploy`), not via Workers Builds |
| Admin database | D1 `curtiskline-admin` (photo metadata, sections, tag vocabulary, publish history). Migrations: `cd admin && npm run db:migrate:remote` |
| Admin auth | Cloudflare Access self-hosted app `curtiskline-admin` (Zero Trust team `rr0dev`), one allow policy for the site owner, login by one-time PIN or GitHub. The Worker also verifies the Access JWT itself |
| Deploy hook | Workers Builds deploy hook `admin-publish` → rebuilds `curtiskline-github-io` from `main`. The URL is a credential (Worker secret `DEPLOY_HOOK_URL`) |
| Contact form | Formspree `https://formspree.io/f/xwkywnqg` (kept as-is) |

Notes:
- Transformations verified: `format=auto` serves AVIF/WebP; the 400/800/1200/2400 ladder all return 200.
- Image Transformations were enabled **in the dashboard** — the `wrangler` OAuth token lacks the scope to toggle zone settings via API.
- `wrangler.jsonc` sets `name: "curtiskline-github-io"` — this **must** match the Worker that Workers Builds created from the repo name, which is the one the apex is routed to. It previously read `curtiskline-com` (a Worker that never existed); a local `wrangler deploy` would have created a *second*, unrouted Worker. If the repo is ever renamed, the Worker name does **not** follow — leave this field alone unless you also rename the Worker.

**Secrets are NOT in the repo.** The admin Worker's secrets are set with `wrangler secret put`: `ANTHROPIC_API_KEY` (AI alt-text/tag suggestions) and `DEPLOY_HOOK_URL`. Nothing needs a local `.env` any more (the R2 S3 credentials for the old ingest CLI are no longer used and can be revoked).

**CLIs.** `wrangler` must be logged into the account above. The `cf` CLI in this repo directory is bound to the auth profile `kline` for that account (`cf auth activate kline .`); the machine's default `cf` profile is a *different, unrelated* account, so run `cf auth whoami` before any `cf` command here.

---

## 3. Decisions made during the build (deltas from the handoff)

The handoff proposed an approach; these are the concrete choices and course-corrections that aren't obvious from it:

1. **The old compiled CSS had drifted from the SASS source.** `assets/css/main.css` (the live stylesheet) was hand-edited so the header title/tagline were **black**, while the SASS still produced the template default (white). The compiled CSS was the real source of truth. This is preserved as an explicit override at the end of `src/styles/main.scss`. If the look ever seems off vs. the old site, that's the place to check.
2. **Astro scaffolded by hand**, not `npm create astro` — deterministic, no interactive prompts. Static output, no adapter (`wrangler.jsonc` serves `./dist` as static assets; no Worker script).
3. **jQuery → tiny inline script** in `BaseLayout.astro`: `IntersectionObserver` drives the per-section fixed-background cross-fade (`rootMargin: -50% 0 -50%` = "section at viewport center"); the header-title fade is `opacity = 1 - scrollY/headerHeight`; CSS `scroll-behavior: smooth` replaces `jquery.scrolly`.
4. **Font Awesome (3.2 MB webfonts) → 6 inline SVGs** in `Icon.astro` (FA 5.15.4 paths). The loader spinner glyph was neutralized (no font to draw it).
5. **Controlled tag vocabulary** (Curtis's choice). It now lives in D1 (the admin's Tags page) and travels in the snapshot as `snapshot.tags`; the admin API rejects unknown tags and `src/content.config.ts` fails the build on a photo tag that isn't in `snapshot.tags`. **4-digit years are auto-allowed** without listing (`src/content/year-tag.mjs`).
6. **Photo schema** — `src/content/photo-schema.mjs` (plain `.mjs`, `zod`) validates snapshot photos and sections in the Astro content collections (the admin has its own zod contract in `admin/src/shared/api.ts`). `alt`, `width`, `height` are required.
7. **Placeholder color = a single dominant hex** (`color` on each photo), not a base64 LQIP. It was computed with sharp at ingest; the admin now computes it in the browser at upload. Near-black for night photos is correct.
8. **Homepage images were the real perf problem.** The fixed `html` background `bg.jpg` shipped at **2.5 MB** (and `pic01–03` at ~2.4 MB each). That was the 16s Lighthouse LCP. Re-encoded with sharp to 2048–2560px mozjpeg (~10 MB → ~460 KB total), visually identical. This is why `/gallery/` went 74 → ~95.
9. **Fonts moved out of render-blocking CSS.** Raleway is now a preconnected `<link ... display=swap>` in `BaseLayout` (was an `@import` in `main.scss`).
10. **Homepage `#photos` carousel** is the gallery's entry point. It shows `featured: true` photos, falling back to the most-recent when none are flagged.
11. **Deep linking is hand-rolled** (PhotoSwipe v5 dropped v4's history module): `?photo=<id>` via `replaceState` + `popstate`, cold-load open. Lightbox excludes filter-hidden cards via `a.photo-card:not(.is-hidden)`.
12. **`[hidden]{display:none}` normalize added** — the HTML5 UP reset omitted it, so button/element display rules were overriding the UA hidden behavior (broke the filter "Clear" button and grid-hide toggles until fixed).

### Open decisions / known gaps
- **Green button contrast (WCAG AA).** `.button.primary` is light green `#8cd1a8` + white text → fails AA. It's the brand color used site-wide (buttons + active filter chips). **Left as-is on purpose** to preserve the look. Deferred to Curtis: nudge the accent to an AA-passing green, or use dark text on green.
- **Alt text for future photos.** New uploads start with **empty** alt, and the admin refuses to Publish while any photo lacks it (the AI suggestion button drafts one to edit). The build also fails on empty alt.
- Titles/captions are optional and mostly unset.

---

## 4. Repo layout (what lives where)

```
src/
├─ layouts/
│  ├─ BaseLayout.astro        # <html>, head (meta/OG/icons/fonts), no-jQuery script, <main>
│  └─ GalleryLayout.astro     # gallery chrome: nav + FilterBar + PhotoGrid + gallery CSS + lightbox/filter imports
├─ pages/
│  ├─ index.astro             # homepage (single page) + #photos carousel section
│  ├─ 404.astro
│  ├─ build.json.ts           # build marker the admin polls to see a publish is live
│  └─ gallery/
│     ├─ index.astro          # all photos
│     ├─ [section].astro      # getStaticPaths over sections with photos
│     └─ tag/[tag].astro      # getStaticPaths over tags with >=3 photos
├─ components/
│  ├─ Icon.astro              # inline SVG icons (6)
│  ├─ PhotoGrid.astro / PhotoCard.astro
│  ├─ FilterBar.astro
│  └─ Carousel.astro          # homepage scroll-snap carousel (self-contained script+style)
├─ content/
│  ├─ photo-schema.mjs        # Zod schema for snapshot photos + sections
│  └─ year-tag.mjs            # 4-digit years are valid tags
├─ content.config.ts          # `photos` + `sections` collections, both loaded from the snapshot
├─ lib/
│  ├─ snapshot.ts             # fetches/validates the published snapshot (or SNAPSHOT_FILE)
│  ├─ cfImage.ts              # transform URL builder + WIDTHS ladder + cfSrcset
│  └─ gallery.ts              # sort/section/featured/tagIndex/aspectRatio/pswpDimensions
├─ scripts/
│  ├─ lightbox.ts             # PhotoSwipe init, captions (clickable tags), deep linking, fade-in
│  └─ filter.ts               # URL-synced tag filtering (AND, aria-pressed, count, empty state)
└─ styles/                    # ported HTML5 UP SASS (main.scss + libs/)

scripts/
└─ gen-assets.mjs             # generates favicon set + og.jpg into public/

admin/                        # the admin Worker + SPA (own package.json); see admin/README.md
.github/workflows/ci.yml      # typecheck/test/build for admin, build for the site

public/                       # favicons, og.jpg, robots.txt, site.webmanifest,
                              # images/ (bg + pic01-03, optimized), overlay.png, arrow.svg
wrangler.jsonc                # static-assets Worker config (serves ./dist)
astro.config.mjs             # site, static output, @astrojs/sitemap, SASS deprecation silencing
```

Kept from the old site: `LICENSE.txt` + the HTML5 UP footer attribution (CCA 3.0 requires it). `CNAME` was deleted at cutover (a GitHub Pages artifact with no meaning on Cloudflare).

---

## 5. How to work on it (new machine setup)

```bash
git clone https://github.com/curtiskline/curtiskline.com.git
cd curtiskline.com
npm install            # Node 26 used here; Astro 5.18. If sharp/esbuild binaries
                       # don't install, allow install scripts (npm approve-scripts).
npm run dev            # local dev server
npm run build          # -> dist/  (this is what the Worker serves)
```

**Photos** are managed in the admin (https://admin.curtiskline.com), not in this repo: upload, write alt text, tag, arrange, then Publish. Publishing writes a snapshot to R2 and triggers a rebuild of the site, which fetches that snapshot at build time (`src/lib/snapshot.ts`). For an offline build: `SNAPSHOT_FILE=./snapshot.json npm run build`. Details, local dev and deploy of the admin are in [`admin/README.md`](../admin/README.md).

**Regenerating brand assets** (favicon + OG card) after changing `public/favicon.svg` or the OG source photo:
```bash
node scripts/gen-assets.mjs
```

**Deploy:** Workers Builds is connected to the repo and deploys `main` automatically (`npm run build` → `npx wrangler deploy` serving `./dist`). Just push to `main`. Publishing in the admin triggers the same build through a deploy hook. The admin Worker itself is deployed manually (`cd admin && npm run deploy`).

---

## 6. Gotchas (things that bit us / non-obvious)

- **Workers Builds can silently disconnect from the repo.** It happened once: two pushes
  to `main` produced no build at all while the previous version stayed live — no error,
  no failed build, just nothing. Don't assume a push deployed. Check:
  `npx wrangler deployments list --name curtiskline-github-io` — the newest entry should
  be newer than your push (a healthy build lands in ~30s). The `Source` column is *not* a
  useful signal; git-triggered builds and manual uploads both show `Upload` /
  `Unknown (deployment)` authored by the account owner. Compare timestamps, not sources.
- **`wrangler r2 object put/delete` defaults to LOCAL** storage — pass `--remote` to touch the real bucket.
- **The site build needs the snapshot.** An unreachable, invalid, or wrong-`version` snapshot, an unknown tag, or an empty alt fails `npm run build` (no fallback), so a bad publish never replaces the live site. Roll back from the admin.
- **The admin's dev port must stay on loopback.** `npm run dev` in `admin/` enables an auth bypass that is only safe on localhost.
- **Lighthouse mobile is Lantern-simulated** slow-4G; image galleries score lower than they behave in reality. The big real fix was optimizing `bg.jpg`/`pic0x`. CLS is 0 (aspect-ratio boxes), JS is near-zero.
- **`sizes` on grid images must match real column widths** or the browser over-fetches (we had `100vw` on mobile pulling 800w for every card — fixed).
- **SASS deprecation warnings** (`@elseif`, `slash-div`, etc.) are silenced/ignored in `astro.config.mjs`; the ported HTML5 UP libs use old syntax. Fine on current Dart Sass.
- Playwright isn't a dependency; screenshots during the build were done with `playwright-core --no-save` driving system Chrome (it gets pruned by later `npm install`s — reinstall as needed). Not part of the project.

---

## 7. What's left

**Cutover — done (2026-08-11):**
- [x] `curtiskline.com` DNS → the Worker (apex added as a Worker custom domain).
- [x] `CNAME` deleted.
- [x] GitHub Pages deleted. This *required* the repo rename below: Pages cannot be
      disabled on a `<user>.github.io` repo (the API returns 422), and "unpublish"
      leaves the source binding intact, so every push kept triggering a failing
      legacy Jekyll build. Renaming made it an ordinary project site, which deletes.
- [x] Repo renamed `curtiskline.github.io` → **`curtiskline.com`**. Note the Cloudflare
      Worker is still named `curtiskline-github-io` and does **not** follow the rename —
      see §2. Update your remote: `git remote set-url origin
      https://github.com/curtiskline/curtiskline.com.git`.

Still worth doing:
- [ ] Manual pass on the apex that curl can't cover: lightbox, keyboard traversal,
      deep links (`?photo=<id>` cold load), and the `img.curtiskline.com` `onerror`
      fallback (only fully applies on the apex).

**Product / content:**
- [ ] Decide the green-button contrast question (§3).
- [ ] Upload the other sections (`camping`, `travel`, `portraits`, `misc`) via the admin + write alt text.
- [ ] Optionally flag `featured: true` photos to curate the homepage carousel (else it shows most-recent).

---

## 8. Commit history (branch merged to `main`)

```
2c8e41a  Fix homepage Next arrow skipping the Photography section
1cc8dc3  Write real alt text for the 13 Interfuse photos
5064304  Phase 5 (build items): favicon, OG, sitemap, robots, 404, perf
fb3a8fb  Phase 4: tag routes, filter bar, homepage carousel, caption tags
828b411  Ingest 13 Interfuse 2025 photos into burning-man
643941b  Controlled tag vocabulary (schema + ingest enforcement)
204a636  Phase 3: gallery core — routes, grid, PhotoSwipe lightbox
d3a30de  Phase 2: provision R2 + verify transformations
38c148a  Phase 2: photo pipeline — schema, cfImage(), gallery helpers, ingest CLI
82b7be9  Phase 1: rebuild homepage in Astro, jQuery-free
```
