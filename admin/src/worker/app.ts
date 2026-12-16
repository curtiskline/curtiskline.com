import { Hono } from 'hono';
import { authenticateOperator } from './access';
import { AppError, defaultDeps, type Deps, type HonoEnv } from './http';
import { orderingRoutes } from './routes/ordering';
import { photoRoutes } from './routes/photos';
import { publishRoutes } from './routes/publish';
import { sectionRoutes } from './routes/sections';
import { tagRoutes } from './routes/tags';

/**
 * CSP for the SPA: first-party scripts and styles only, images from the Worker itself, the image host (previews through the
 * Image Transformations CDN) and blob:/data: (client-side previews), no third-party scripts, no framing.
 */
export function buildCsp(imgHost: string | undefined): string {
  let imgOrigin = '';
  try {
    if (imgHost) imgOrigin = new URL(imgHost).origin;
  } catch {
    /* ignore a malformed var: the CSP just omits it */
  }
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' ${imgOrigin} blob: data:`.replace(/\s+/g, ' ').trim(),
    "font-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; ');
}

export function withSecurityHeaders(res: Response, requestId: string, api: boolean, imgHost: string | undefined): Response {
  const out = new Response(res.body, res); // copy: asset responses have immutable headers
  out.headers.set('Content-Security-Policy', buildCsp(imgHost));
  out.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  out.headers.set('X-Content-Type-Options', 'nosniff');
  out.headers.set('X-Frame-Options', 'DENY');
  out.headers.set('Referrer-Policy', 'no-referrer');
  out.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  out.headers.set('Strict-Transport-Security', 'max-age=31536000');
  out.headers.set('X-Request-Id', requestId);
  if (api || !out.headers.has('Cache-Control')) out.headers.set('Cache-Control', 'no-store');
  return out;
}

const forbidden = () => new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

export function createApp(deps: Partial<Deps> = {}) {
  const d: Deps = { ...defaultDeps, ...deps };
  const app = new Hono<HonoEnv>();

  // 1. Request id + security headers on every response (403s and static assets included).
  // 2. Authenticate EVERY request (assets too): Access may be misconfigured, the Worker must still fail closed.
  // 3. CSRF: the Access session is a cookie, so a mutating request must carry an Origin equal to our own origin.
  app.use('*', async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set('requestId', requestId);
    c.set('deps', d);
    const api = new URL(c.req.url).pathname.startsWith('/api/');
    const imgHost = c.env.IMG_HOST;
    const email = await authenticateOperator(c.req.raw, c.env, d.verify);
    if (!email) return withSecurityHeaders(forbidden(), requestId, true, imgHost);
    c.set('operator', email);
    const m = c.req.method;
    // Reads of the API are never legitimately cross-site (the SPA is same-origin); refuse them so a foreign page cannot probe it with the user's session.
    if (api && (m === 'GET' || m === 'HEAD') && c.req.header('sec-fetch-site') === 'cross-site') {
      return withSecurityHeaders(Response.json({ error: { code: 'forbidden', message: 'Cross-site request refused', requestId } }, { status: 403 }), requestId, true, imgHost);
    }
    if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') {
      const origin = c.req.header('origin');
      if (!origin || origin !== new URL(c.req.url).origin) {
        return withSecurityHeaders(Response.json({ error: { code: 'forbidden', message: 'Cross-origin request refused', requestId } }, { status: 403 }), requestId, true, imgHost);
      }
    }
    await next();
    c.res = withSecurityHeaders(c.res, requestId, api, imgHost);
  });

  app.onError((err, c) => {
    const requestId = c.get('requestId');
    if (err instanceof AppError) {
      return c.json({ error: { code: err.code, message: err.message, ...(err.extra ? { details: err.extra } : {}), requestId } }, err.status as 400);
    }
    // Never log request bodies, headers or secrets: the message only.
    console.error('admin.error', { requestId, message: err instanceof Error ? err.message : 'unknown' });
    return c.json({ error: { code: 'internal', message: 'Internal error', requestId } }, 500);
  });

  const api = new Hono<HonoEnv>();
  api.get('/me', (c) => c.json({ email: c.get('operator') }));
  api.route('/', photoRoutes);
  api.route('/', orderingRoutes);
  api.route('/', sectionRoutes);
  api.route('/', tagRoutes);
  api.route('/', publishRoutes);
  api.all('*', (c) => c.json({ error: { code: 'not_found', message: 'No such API route', requestId: c.get('requestId') } }, 404));
  app.route('/api', api);

  // Everything else is the SPA (single-page-application fallback is handled by the assets binding).
  app.all('*', (c) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.text('Method not allowed', 405);
    return c.env.ASSETS.fetch(c.req.raw);
  });
  return app;
}
