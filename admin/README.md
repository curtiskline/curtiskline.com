# curtiskline admin

Private photo-library admin for [curtiskline.com](https://curtiskline.com), at **https://admin.curtiskline.com**.
Upload photos, write alt text, tag and arrange them, then **Publish** to rebuild the public site.

## Architecture

One Cloudflare Worker, `curtiskline-admin` (`wrangler.jsonc`), does everything:

- **Hono API** under `/api` (`src/worker/`): photos, sections, tags, ordering, publish.
- **React SPA** (`src/web/`, built by Vite into `dist/`, served as static assets). Pages: Library, Upload, Arrange, Sections, Tags.
- **D1** `curtiskline-admin` (binding `DB`) is the source of truth for photo metadata (schema in `migrations/`).
- **R2** `curtiskline-photos` (binding `PHOTOS`) holds the originals under `photos/` and the published snapshots under `_site/`. It is the same public bucket served at `img.curtiskline.com`.
- `src/shared/api.ts` is the zod API contract shared by the Worker and the SPA.

`workers_dev` and preview URLs are disabled; the only route is the `admin.curtiskline.com` custom domain.

## Auth

Two layers, both required:

1. A Cloudflare Access self-hosted application `curtiskline-admin` (Zero Trust team `rr0dev`) with one allow policy for the site owner's email; login by one-time PIN or GitHub.
2. The Worker re-verifies the Access JWT on **every** request, static assets included, checks the audience and the allow-listed email (`CF_ACCESS_*` and `ADMIN_EMAILS` vars), and fails closed with 403 (`src/worker/access.ts`). Mutating requests must also carry a same-origin `Origin` header.

Local dev bypasses this only when `ENVIRONMENT=development` is passed on the command line **and** the request host is loopback. Never write it into `wrangler.jsonc` and never expose the dev port beyond loopback.

## Local development

```bash
cd admin
npm ci
npm run db:migrate:local   # applies migrations/ to the local D1 (.wrangler/)
npm run dev                # Worker on :8830 (auth bypass, loopback only) + Vite on :5197
```

Open the Vite URL, http://localhost:5197 (it proxies the API to the Worker). For local secrets put `ANTHROPIC_API_KEY` / `DEPLOY_HOOK_URL` in `admin/.dev.vars` (gitignored). Without `DEPLOY_HOOK_URL`, Publish still writes the snapshot and reports `buildTriggered: false`. The local R2 and D1 are simulated, so nothing you do locally touches production.

## Tests and checks

```bash
npm run typecheck   # tsc for the Worker and the SPA
npm test            # vitest: "worker" project (workerd via @cloudflare/vitest-plugin, local D1 + R2) and "web" project (happy-dom)
npm run build       # vite build -> dist/
```

CI (`.github/workflows/ci.yml`) runs these on pull requests and pushes to `main` when `admin/**` changes. npm prints a warning that workerd's postinstall is not allow-listed; it is harmless, because the workerd binary ships in the platform package and the tests run without it.

## Deploy

Manual; the admin Worker is **not** connected to Workers Builds.

```bash
cd admin
npm run db:migrate:remote   # only when migrations/ changed; run before deploying code that needs it
npm run deploy              # vite build && wrangler deploy
```

`wrangler` must be logged into the Cloudflare account described in `docs/REBUILD-STATUS.md` section 2. The `cf` CLI is bound to the auth profile `kline` for this repo (`cf auth activate kline .`); the machine's default `cf` profile is a different account, so check `cf auth whoami` first.

## Secrets

Set with `wrangler secret put <NAME>` (never in files or the repo):

| Secret | Used for |
|---|---|
| `ANTHROPIC_API_KEY` | AI alt-text and tag suggestions (`POST /api/photos/:id/suggest`; model from the `ANTHROPIC_MODEL` var) |
| `DEPLOY_HOOK_URL` | The Workers Builds deploy hook `admin-publish`, POSTed after Publish and Rollback. The URL is a credential: never log or commit it |

## Publish, rollback and purge

1. **Edit** freely; nothing is public until Publish. Every mutation bumps a change counter, so the UI shows "unpublished changes".
2. **Publish** (`POST /api/publish`) is blocked while any photo has empty alt text, or if the snapshot would fail the site build or reference a missing original. Otherwise it writes `_site/snapshot.json` (what the site build reads) plus a dated copy `_site/snapshots/<id>.json` to R2, records a row in `publishes`, then POSTs the `admin-publish` deploy hook. The last 20 dated snapshots are kept; older ones are deleted because they are publicly readable.
3. The hook rebuilds the public Worker `curtiskline-github-io` from `main`. The Astro build fetches the snapshot (`src/lib/snapshot.ts`) and the site emits `/build.json`; the admin polls it (`GET /api/publish/status`) to know the publish is live.
4. **Rollback** (`POST /api/publish/rollback/:id`) re-points `_site/snapshot.json` at an older dated snapshot and rebuilds. It does not touch D1, so the library stays as is and shows as having unpublished changes. It refuses if the originals that snapshot needs have since been purged.
5. **Purge**: deleting a photo only queues its R2 original in `pending_r2_deletes`. Originals are removed (`POST /api/publish/purge`) only once `/build.json` confirms the live site was built from the latest publish and no live snapshot references them, so the live site never serves a broken image.

## How the upload pipeline strips metadata

Uploaded files land in a public bucket, so metadata is removed twice:

1. **Browser** (`src/web/lib/uploadPipeline.ts`): reads the few EXIF fields it wants (capture date, camera, lens) from the original, then decodes, downscales to at most 4000 px on the long edge and re-encodes to JPEG through a canvas. That drops GPS and all other EXIF.
2. **Worker** (`src/worker/jpeg.ts`, `POST /api/photos`, 25 MB cap): rebuilds the JPEG from a whitelist of segments (quantisation and Huffman tables, frame/scan data, a single valid ICC profile, a synthesized JFIF header) and discards everything else, including EXIF, XMP, comments and thumbnails. Width and height come from the JPEG itself, not from the client.
