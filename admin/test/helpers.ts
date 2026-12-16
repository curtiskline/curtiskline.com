import { env } from 'cloudflare:workers';
import { createApp } from '../src/worker/app';
import { resetAccessCache } from '../src/worker/access';
import type { AdminEnv } from '../src/worker/env';
import type { Deps } from '../src/worker/http';
import { makeJpeg } from './jpeg-builder';

export const TEAM = 'https://team.cloudflareaccess.com';
export const AUD = 'aud-tag-1234';
export const OWNER = 'Owner@Example.com';
export const NOW = new Date('2026-12-16T10:44:00.000Z');

const b64url = (b: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof b === 'string' ? new TextEncoder().encode(b) : new Uint8Array(b);
  let s = '';
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export interface Signer {
  jwks: { keys: Array<Record<string, unknown>> };
  sign(claims: Record<string, unknown>, opts?: { kid?: string; alg?: string; tamper?: boolean }): Promise<string>;
}

export async function makeSigner(kid = 'kid-1'): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<string, unknown>;
  return {
    jwks: { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] },
    async sign(claims, opts = {}) {
      const head = b64url(JSON.stringify({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? kid, typ: 'JWT' }));
      const body = b64url(JSON.stringify(claims));
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return opts.tamper ? `${head}.${b64url(JSON.stringify({ ...claims, email: 'attacker@example.com' }))}.${b64url(sig)}` : `${head}.${body}.${b64url(sig)}`;
    },
  };
}

export const goodClaims = (over: Record<string, unknown> = {}) => ({
  iss: TEAM, aud: [AUD], email: OWNER, exp: Math.floor(NOW.getTime() / 1000) + 600, iat: Math.floor(NOW.getTime() / 1000) - 10, ...over,
});

export const jwksFetch = (signer: Signer): typeof fetch => (async () => Response.json(signer.jwks)) as unknown as typeof fetch;

/** The real bindings (local D1 + R2) plus test vars. ENVIRONMENT=development => loopback auth bypass; use `baseEnv({ ENVIRONMENT: 'production' })` for JWT tests. */
export function baseEnv(over: Partial<AdminEnv> = {}): AdminEnv {
  return {
    DB: env.DB,
    PHOTOS: env.PHOTOS,
    ENVIRONMENT: 'development',
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
    ADMIN_EMAILS: 'owner@example.com',
    IMG_HOST: 'https://img.example.test',
    SITE_ORIGIN: 'https://site.example.test',
    ANTHROPIC_MODEL: 'claude-test-model',
    ASSETS: { fetch: async () => new Response('<!doctype html><title>admin</title>', { headers: { 'content-type': 'text/html' } }) } as unknown as Fetcher,
    ...over,
  };
}

export interface CallInit {
  json?: unknown;
  form?: FormData;
  headers?: Record<string, string>;
  /** `null` omits the Origin header on mutating requests. */
  origin?: string | null;
  /** Override (or with `null` drop) the Content-Length of a multipart upload; by default the real serialized length is sent. */
  contentLength?: string | null;
}

export interface Harness {
  app: ReturnType<typeof createApp>;
  env: AdminEnv;
  /** Calls recorded by the fake fetch (deploy hook, live probe, Anthropic). */
  fetchCalls: { url: string; init?: RequestInit }[];
  call(method: string, path: string, init?: CallInit): Promise<Response>;
  json<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
}

/** Routes of the fake outbound fetch; set `fetchRoutes[urlPrefix] = handler`. Unmatched => 404. */
export type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

export async function makeHarness(opts: { env?: Partial<AdminEnv>; fetchRoutes?: Record<string, FetchHandler>; deps?: Partial<Deps> } = {}): Promise<Harness> {
  resetAccessCache();
  const fetchCalls: Harness['fetchCalls'] = [];
  const routes = opts.fetchRoutes ?? {};
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchCalls.push({ url, init });
    const hit = Object.keys(routes).find((p) => url.startsWith(p));
    return hit ? routes[hit]!(url, init) : new Response('not found', { status: 404 });
  }) as typeof fetch;
  const app = createApp({ fetch: fakeFetch, now: () => NOW, ...opts.deps });
  const e = baseEnv(opts.env);
  const call: Harness['call'] = async (method, path, init = {}) => {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    let body: BodyInit | undefined;
    if (init.form) {
      // Serialize the multipart body ourselves so the request carries a real Content-Length, as a browser's does.
      const serialized = new Response(init.form);
      headers['content-type'] = serialized.headers.get('content-type')!;
      const bytes = await serialized.arrayBuffer();
      body = bytes;
      if (init.contentLength !== null) headers['content-length'] = init.contentLength ?? String(bytes.byteLength);
    } else if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(new TextEncoder().encode(body).byteLength);
    }
    if (method !== 'GET' && method !== 'HEAD' && init.origin !== null) headers.origin = init.origin ?? 'http://localhost';
    return app.fetch(new Request(`http://localhost${path}`, { method, headers, body }), e);
  };
  return {
    app, env: e, fetchCalls, call,
    async json(method, path, body) {
      const res = await call(method, path, body === undefined ? {} : { json: body });
      return { status: res.status, body: (await res.json().catch(() => null)) as never };
    },
  };
}

// ---- data helpers ----------------------------------------------------------------------------------------------------

export async function resetData(): Promise<void> {
  await env.DB.batch(
    ['photo_tags', 'publishes', 'pending_r2_deletes', 'meta', 'photos', 'tags', 'sections'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  let cursor: string | undefined;
  do {
    const page = await env.PHOTOS.list({ cursor });
    if (page.objects.length) await env.PHOTOS.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export interface SeedPhoto {
  id: string;
  section?: string;
  alt?: string;
  title?: string | null;
  caption?: string | null;
  date?: string | null;
  tags?: string[];
  featured?: boolean;
  featuredOrder?: number | null;
  position?: number | null;
  key?: string;
  /** Do not create the R2 original (default: an object is put at the photo's key). */
  noOriginal?: boolean;
  camera?: string | null;
  lens?: string | null;
}

/** Sections `burning-man` (order 1) and `travel` (order 2); tags interfuse/desert/night/art + groups. Photos optional. */
export async function seed(photos: SeedPhoto[] = []): Promise<void> {
  const db = env.DB;
  const stmts = [
    db.prepare("INSERT INTO sections (id, title, description, sort_order) VALUES ('burning-man', 'Burning Man', 'Dust and fire', 1)"),
    db.prepare("INSERT INTO sections (id, title, description, sort_order) VALUES ('travel', 'Travel', NULL, 2)"),
    db.prepare("INSERT INTO tags (slug, grp) VALUES ('interfuse', 'event'), ('desert', 'subject'), ('night', 'mood'), ('art', 'subject'), ('nevada', 'place')"),
  ];
  for (const p of photos) {
    const section = p.section ?? 'burning-man';
    stmts.push(
      db
        .prepare(
          'INSERT INTO photos (id, r2_key, section_id, title, caption, alt, taken_at, width, height, color, featured, featured_order, position, camera, lens) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)',
        )
        .bind(p.id, p.key ?? `photos/${section}/2025/${p.id}.jpg`, section, p.title ?? null, p.caption ?? null, p.alt ?? `Alt for ${p.id}`, p.date ?? null, 1200, 800, '#112233', p.featured ? 1 : 0, p.featuredOrder ?? null, p.position ?? null, p.camera ?? null, p.lens ?? null),
      ...(p.tags ?? []).map((t) => db.prepare('INSERT INTO photo_tags (photo_id, tag) VALUES (?1, ?2)').bind(p.id, t)),
    );
  }
  await db.batch(stmts);
  for (const p of photos) if (!p.noOriginal) await env.PHOTOS.put(p.key ?? `photos/${p.section ?? 'burning-man'}/2025/${p.id}.jpg`, `img-${p.id}`);
}

export const jpegFile = (over: Parameters<typeof makeJpeg>[0] = {}, name = 'DSC_0025.JPG') =>
  new File([makeJpeg(over) as unknown as ArrayBuffer], name, { type: 'image/jpeg' });

export function uploadForm(file: File, meta: Record<string, unknown> = {}): FormData {
  const f = new FormData();
  f.set('file', file);
  f.set('meta', JSON.stringify({ filename: file.name, section: 'burning-man', color: '#080808', ...meta }));
  return f;
}

export const getMeta = async (key: string) => (await env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind(key).first<{ value: string }>())?.value ?? null;
export const q = <T = Record<string, unknown>>(sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).all<T>().then((r) => r.results);

/** The real R2 binding with some methods replaced (methods are re-bound to the real binding so workerd accepts them). */
export function wrapR2(overrides: Record<string, (...a: any[]) => unknown>): R2Bucket {
  return new Proxy(env.PHOTOS, {
    get(t, k) {
      if (typeof k === 'string' && k in overrides) return overrides[k];
      const v = (t as any)[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}
