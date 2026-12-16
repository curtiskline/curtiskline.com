/**
 * Cloudflare Access JWT verification (defense in depth behind the Cloudflare Access application for admin.curtiskline.com; adapted from the showcard admin).
 * Verifies the `Cf-Access-Jwt-Assertion` header: RS256 signature against the team's JWKS
 * (`<team domain>/cdn-cgi/access/certs`), `iss` = team domain, `aud` contains our application AUD, `exp` / `nbf`.
 * WebCrypto only (no dependencies). Fails closed: anything unexpected is a rejection.
 */

export const ACCESS_HEADER = "Cf-Access-Jwt-Assertion";

export interface AccessConfig {
  /** e.g. https://example.cloudflareaccess.com (no trailing slash needed) */
  teamDomain: string;
  aud: string;
}

export class AccessError extends Error {}

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  n?: string;
  e?: string;
}

const JWKS_TTL_MS = 5 * 60_000;
/** Minimum gap between refetches triggered by an unknown `kid` (key rotation) so bad tokens can't hammer the endpoint. */
const JWKS_REFETCH_MIN_MS = 30_000;
const CLOCK_LEEWAY_S = 60;

interface CacheEntry {
  keys: Jwk[];
  fetchedAt: number;
  teamDomain: string;
}
let jwksCache: CacheEntry | null = null;
const keyCache = new Map<string, CryptoKey>();

/** Test hook. */
export function resetAccessCache(): void {
  jwksCache = null;
  keyCache.clear();
}

const normalizeDomain = (d: string) => d.trim().replace(/\/+$/, "");

async function loadJwks(teamDomain: string, fetchFn: typeof fetch, nowMs: number, force: boolean): Promise<Jwk[]> {
  const c = jwksCache;
  if (c && c.teamDomain === teamDomain) {
    const age = nowMs - c.fetchedAt;
    if (!force && age < JWKS_TTL_MS) return c.keys;
    if (force && age < JWKS_REFETCH_MIN_MS) return c.keys;
  }
  let res: Response;
  try {
    res = await fetchFn(`${teamDomain}/cdn-cgi/access/certs`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(3000) });
  } catch {
    if (c && c.teamDomain === teamDomain) return c.keys; // keep serving the last good set through a blip
    throw new AccessError("jwks_unavailable");
  }
  if (!res.ok) {
    await res.body?.cancel();
    if (c && c.teamDomain === teamDomain) return c.keys;
    throw new AccessError("jwks_unavailable");
  }
  const body = (await res.json().catch(() => null)) as { keys?: Jwk[] } | null;
  if (!body || !Array.isArray(body.keys)) throw new AccessError("jwks_invalid");
  jwksCache = { keys: body.keys, fetchedAt: nowMs, teamDomain };
  keyCache.clear();
  return body.keys;
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new AccessError("bad_encoding");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new AccessError("bad_encoding");
  }
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new AccessError("bad_json");
  }
}

async function importKey(jwk: Jwk): Promise<CryptoKey> {
  const id = `${jwk.kid}:${jwk.n}:${jwk.e}`;
  const hit = keyCache.get(id);
  if (hit) return hit;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  keyCache.set(id, key);
  return key;
}

export interface VerifyOptions {
  fetch?: typeof fetch;
  /** Current time, ms since epoch. */
  now?: number;
}

/** Verify an Access JWT. Returns the authenticated email (lower-cased). Throws AccessError on any problem. */
export async function verifyAccessJwt(token: string, config: AccessConfig, opts: VerifyOptions = {}): Promise<{ email: string; claims: Record<string, unknown> }> {
  const teamDomain = normalizeDomain(config.teamDomain);
  if (!teamDomain.startsWith("https://") || !config.aud) throw new AccessError("not_configured");
  const fetchFn = opts.fetch ?? fetch;
  const nowMs = opts.now ?? Date.now();

  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p === "")) throw new AccessError("malformed");
  const [h, p, s] = parts as [string, string, string];
  const header = parseJson(b64urlToBytes(h)) as { alg?: string; kid?: string } | null;
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string") throw new AccessError("bad_header");

  let keys = await loadJwks(teamDomain, fetchFn, nowMs, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await loadJwks(teamDomain, fetchFn, nowMs, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) throw new AccessError("unknown_key");

  let ok: boolean;
  try {
    const key = await importKey(jwk);
    ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    ok = false;
  }
  if (!ok) throw new AccessError("bad_signature");

  const claims = parseJson(b64urlToBytes(p)) as Record<string, unknown> | null;
  if (!claims || typeof claims !== "object") throw new AccessError("bad_claims");
  if (typeof claims.iss !== "string" || normalizeDomain(claims.iss) !== teamDomain) throw new AccessError("bad_issuer");
  const aud = claims.aud;
  if (!(typeof aud === "string" ? aud === config.aud : Array.isArray(aud) && aud.includes(config.aud))) throw new AccessError("bad_audience");
  const nowS = Math.floor(nowMs / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= nowS) throw new AccessError("expired");
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > nowS + CLOCK_LEEWAY_S)) throw new AccessError("not_yet_valid");
  // Cloudflare Access application tokens carry `type: "app"`; an identity token or anything else is not an application token. Absent is tolerated.
  if (claims.type !== undefined && claims.type !== "app") throw new AccessError("bad_type");
  if (typeof claims.email !== "string" || !claims.email.includes("@")) throw new AccessError("no_email");
  return { email: claims.email.toLowerCase(), claims };
}

export interface AccessEnv {
  ENVIRONMENT?: string;
  /** https://<team>.cloudflareaccess.com */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Application Audience (AUD) tag of the Access application protecting this host. */
  CF_ACCESS_AUD?: string;
  /** Comma-separated operator emails allowed in (case-insensitive). Empty or unset denies everyone. */
  ADMIN_EMAILS?: string;
}

export const DEV_ADMIN_EMAIL = "dev@localhost";

export type DenyReason = "dev_non_loopback" | "missing_header" | "not_configured" | "email_not_allowed" | string;

/** Parse the ADMIN_EMAILS var. */
export function allowedEmails(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(/[,\s;]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")));
}

/**
 * Authenticate an operator request. Returns the verified, allow-listed email, or null (the caller answers 403).
 * Local-dev bypass: ENVIRONMENT=development (passed with `wrangler dev --var`; never written to wrangler.jsonc) AND a loopback hostname.
 * Fails closed: no header, no team domain / AUD / allowlist configured, a bad token, or an email outside ADMIN_EMAILS all deny.
 */
export async function authenticateOperator(request: Request, env: AccessEnv, opts: VerifyOptions = {}): Promise<string | null> {
  if (env.ENVIRONMENT === "development") {
    const host = new URL(request.url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" ? DEV_ADMIN_EMAIL : null;
  }
  const token = request.headers.get(ACCESS_HEADER);
  if (!token || !env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return null;
  const allow = allowedEmails(env.ADMIN_EMAILS);
  if (allow.size === 0) {
    console.log(JSON.stringify({ event: "admin.access.denied", reason: "no_allowlist" }));
    return null;
  }
  try {
    const { email } = await verifyAccessJwt(token, { teamDomain: env.CF_ACCESS_TEAM_DOMAIN, aud: env.CF_ACCESS_AUD }, opts);
    if (!allow.has(email)) {
      console.log(JSON.stringify({ event: "admin.access.denied", reason: "email_not_allowed" }));
      return null;
    }
    return email;
  } catch (err) {
    console.log(JSON.stringify({ event: "admin.access.denied", reason: err instanceof AccessError ? err.message : "error" }));
    return null;
  }
}
