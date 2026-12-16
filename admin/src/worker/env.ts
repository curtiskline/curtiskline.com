import type { AccessEnv } from './access';

/** Bindings, vars and secrets of the admin Worker (see wrangler.jsonc). */
export interface AdminEnv extends AccessEnv {
  ASSETS: Fetcher;
  DB: D1Database;
  /** R2 bucket `curtiskline-photos`: originals under `photos/`, publish snapshots under `_site/`. */
  PHOTOS: R2Bucket;
  /** https://img.curtiskline.com (Cloudflare Image Transformations host). */
  IMG_HOST: string;
  /** https://curtiskline.com; `${SITE_ORIGIN}/build.json` reports the snapshot the live site was built from. */
  SITE_ORIGIN: string;
  ANTHROPIC_MODEL: string;
  /** Secret. Unset => POST /photos/:id/suggest answers 503. */
  ANTHROPIC_API_KEY?: string;
  /** Secret. Unset => Publish still succeeds but `buildTriggered` is false. */
  DEPLOY_HOOK_URL?: string;
}
