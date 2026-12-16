import { beforeEach, describe, expect, it } from 'vitest';
import { allowedEmails, authenticateOperator, DEV_ADMIN_EMAIL, resetAccessCache, verifyAccessJwt } from '../src/worker/access';
import { AUD, NOW, TEAM, baseEnv, goodClaims, jwksFetch, makeHarness, makeSigner, resetData, type Signer } from './helpers';

let signer: Signer;
let other: Signer;
beforeEach(async () => {
  resetAccessCache();
  signer = await makeSigner('kid-1');
  other = await makeSigner('kid-1'); // same kid, different key: a forged token
});
const opts = () => ({ fetch: jwksFetch(signer), now: NOW.getTime() });
const cfg = { teamDomain: TEAM, aud: AUD };
const reqWith = (token: string | null, url = 'https://admin.example.test/api/me') => new Request(url, { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
const env = { ENVIRONMENT: 'production', CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, ADMIN_EMAILS: 'owner@example.com' };

describe('verifyAccessJwt', () => {
  it('accepts a valid token and lower-cases the email', async () => {
    expect((await verifyAccessJwt(await signer.sign(goodClaims()), cfg, opts())).email).toBe('owner@example.com');
  });
  it('accepts aud as a plain string', async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ aud: AUD })), cfg, opts())).resolves.toBeTruthy();
  });
  it('rejects the wrong audience', async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ aud: ['someone-else'] })), cfg, opts())).rejects.toThrow('bad_audience');
  });
  it('rejects the wrong issuer', async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ iss: 'https://evil.cloudflareaccess.com' })), cfg, opts())).rejects.toThrow('bad_issuer');
  });
  it('rejects an expired token', async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ exp: Math.floor(NOW.getTime() / 1000) - 5 })), cfg, opts())).rejects.toThrow('expired');
  });
  it('rejects a token that is not valid yet', async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ nbf: Math.floor(NOW.getTime() / 1000) + 3600 })), cfg, opts())).rejects.toThrow('not_yet_valid');
  });
  it('rejects a bad signature (signed by another key, or payload tampered)', async () => {
    await expect(verifyAccessJwt(await other.sign(goodClaims()), cfg, opts())).rejects.toThrow('bad_signature');
    await expect(verifyAccessJwt(await signer.sign(goodClaims(), { tamper: true }), cfg, opts())).rejects.toThrow('bad_signature');
  });
  it('rejects alg none / HS256 and unknown kid', async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims(), { alg: 'none' }), cfg, opts())).rejects.toThrow('bad_header');
    await expect(verifyAccessJwt(await signer.sign(goodClaims(), { alg: 'HS256' }), cfg, opts())).rejects.toThrow('bad_header');
    await expect(verifyAccessJwt(await signer.sign(goodClaims(), { kid: 'nope' }), cfg, opts())).rejects.toThrow('unknown_key');
  });
  it("accepts type 'app' and an absent type, and rejects any other token type", async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ type: 'app' })), cfg, opts())).resolves.toBeTruthy();
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ type: 'org' })), cfg, opts())).rejects.toThrow('bad_type');
  });
  it('rejects malformed tokens and a missing email claim', async () => {
    await expect(verifyAccessJwt('abc', cfg, opts())).rejects.toThrow('malformed');
    await expect(verifyAccessJwt(await signer.sign(goodClaims({ email: undefined })), cfg, opts())).rejects.toThrow('no_email');
  });
  it('fails closed when not configured or the JWKS is unreachable', async () => {
    await expect(verifyAccessJwt(await signer.sign(goodClaims()), { teamDomain: TEAM, aud: '' }, opts())).rejects.toThrow('not_configured');
    await expect(verifyAccessJwt(await signer.sign(goodClaims()), { teamDomain: 'http://insecure', aud: AUD }, opts())).rejects.toThrow('not_configured');
    resetAccessCache();
    await expect(verifyAccessJwt(await signer.sign(goodClaims()), cfg, { now: NOW.getTime(), fetch: (async () => new Response('no', { status: 500 })) as unknown as typeof fetch })).rejects.toThrow('jwks_unavailable');
  });
});

describe('authenticateOperator', () => {
  it('returns the email for a valid token whose email is allow-listed (case-insensitive)', async () => {
    expect(await authenticateOperator(reqWith(await signer.sign(goodClaims())), env, opts())).toBe('owner@example.com');
  });
  it('denies a valid token whose email is not allow-listed', async () => {
    expect(await authenticateOperator(reqWith(await signer.sign(goodClaims({ email: 'intruder@example.com' }))), env, opts())).toBeNull();
  });
  it('denies when the header is missing', async () => {
    expect(await authenticateOperator(reqWith(null), env, opts())).toBeNull();
  });
  it('denies everyone when ADMIN_EMAILS is empty or unset', async () => {
    const t = await signer.sign(goodClaims());
    expect(await authenticateOperator(reqWith(t), { ...env, ADMIN_EMAILS: '' }, opts())).toBeNull();
    expect(await authenticateOperator(reqWith(t), { ...env, ADMIN_EMAILS: undefined }, opts())).toBeNull();
  });
  it('denies when the team domain or AUD var is missing', async () => {
    const t = await signer.sign(goodClaims());
    expect(await authenticateOperator(reqWith(t), { ...env, CF_ACCESS_AUD: undefined }, opts())).toBeNull();
    expect(await authenticateOperator(reqWith(t), { ...env, CF_ACCESS_TEAM_DOMAIN: undefined }, opts())).toBeNull();
  });
  it('bypasses only in development on a loopback host', async () => {
    const dev = { ENVIRONMENT: 'development' };
    expect(await authenticateOperator(reqWith(null, 'http://localhost:8830/api/me'), dev)).toBe(DEV_ADMIN_EMAIL);
    expect(await authenticateOperator(reqWith(null, 'http://127.0.0.1:8830/api/me'), dev)).toBe(DEV_ADMIN_EMAIL);
    expect(await authenticateOperator(reqWith(null, 'https://admin.curtiskline.com/api/me'), dev)).toBeNull();
    for (const e of ['production', 'staging', undefined, 'Development ']) {
      expect(await authenticateOperator(reqWith(null, 'http://localhost:8830/api/me'), { ...env, ENVIRONMENT: e })).toBeNull();
    }
  });
});

describe('allowedEmails', () => {
  it('splits on commas, spaces and semicolons, lower-cases, and ignores junk', () => {
    expect([...allowedEmails(' A@x.com, b@y.com; c@z.com  junk ')]).toEqual(['a@x.com', 'b@y.com', 'c@z.com']);
  });
});

describe('app-level access + CSRF + headers', () => {
  beforeEach(resetData);

  async function prodHarness() {
    return makeHarness({ env: { ENVIRONMENT: 'production' }, deps: { verify: { fetch: jwksFetch(signer), now: NOW.getTime() } } });
  }
  const url = 'https://admin.example.test';

  it('answers 403 to everything (assets included) without a valid token, and 200 /api/me with one', async () => {
    const h = await prodHarness();
    for (const path of ['/api/me', '/', '/assets/index.js', '/api/photos']) {
      const res = await h.app.fetch(new Request(`${url}${path}`), h.env);
      expect(res.status).toBe(403);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
    const ok = await h.app.fetch(new Request(`${url}/api/me`, { headers: { 'Cf-Access-Jwt-Assertion': await signer.sign(goodClaims()) } }), h.env);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ email: 'owner@example.com' });
    const forged = await h.app.fetch(new Request(`${url}/api/me`, { headers: { 'Cf-Access-Jwt-Assertion': await other.sign(goodClaims()) } }), h.env);
    expect(forged.status).toBe(403);
    const wrongEmail = await h.app.fetch(new Request(`${url}/api/me`, { headers: { 'Cf-Access-Jwt-Assertion': await signer.sign(goodClaims({ email: 'x@y.com' })) } }), h.env);
    expect(wrongEmail.status).toBe(403);
  });

  it('fails closed when AUD / team domain are not configured in production', async () => {
    const h = await makeHarness({ env: { ENVIRONMENT: 'production', CF_ACCESS_AUD: '' }, deps: { verify: { fetch: jwksFetch(signer), now: NOW.getTime() } } });
    const res = await h.app.fetch(new Request(`${url}/api/me`, { headers: { 'Cf-Access-Jwt-Assertion': await signer.sign(goodClaims()) } }), h.env);
    expect(res.status).toBe(403);
  });

  it('does not honour the dev bypass on a non-loopback host', async () => {
    const h = await makeHarness({ env: { ENVIRONMENT: 'development' } });
    expect((await h.app.fetch(new Request(`${url}/api/me`), h.env)).status).toBe(403);
    expect((await h.app.fetch(new Request('http://localhost/api/me'), h.env)).status).toBe(200);
  });

  it('rejects mutating requests without a matching Origin (CSRF) but allows safe methods', async () => {
    const h = await makeHarness();
    for (const origin of [null, 'https://evil.example', 'http://localhost:9999']) {
      const res = await h.call('POST', '/api/sections', { json: { id: 'x', title: 'X' }, origin });
      expect(res.status).toBe(403);
    }
    expect((await h.call('POST', '/api/sections', { json: { id: 'x', title: 'X' } })).status).toBe(201);
    expect((await h.call('GET', '/api/sections')).status).toBe(200);
    expect((await h.call('DELETE', '/api/sections/x', { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('sets security headers, a CSP that allows the image host, and no-store on the API', async () => {
    const h = await makeHarness();
    const res = await h.call('GET', '/api/me');
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain("img-src 'self' https://img.example.test blob: data:");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/https:\/\/(?!img\.example\.test)/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const page = await h.call('GET', '/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toBe(csp);
  });

  it('returns JSON 404 for unknown API routes and validates input with 400', async () => {
    const h = await makeHarness();
    expect((await h.json('GET', '/api/nope')).status).toBe(404);
    const bad = await h.json('POST', '/api/sections', { id: 'Not Kebab', title: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('bad_request');
  });

  it('baseEnv() helper keeps the real bindings', () => {
    expect(baseEnv().DB).toBeTruthy();
  });
});
