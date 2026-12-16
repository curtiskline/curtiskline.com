import type { Context } from 'hono';
import { z } from 'zod';
import type { VerifyOptions } from './access';
import type { AdminEnv } from './env';

export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Test seams (all optional in production). */
export interface Deps {
  /** Used for the deploy hook, the live /build.json probe and the Anthropic API. */
  fetch: typeof fetch;
  now: () => Date;
  /** JWKS fetching + clock for JWT verification. */
  verify?: VerifyOptions;
}

export const defaultDeps: Deps = { fetch: (...a) => fetch(...a), now: () => new Date() };

export type HonoEnv = { Bindings: AdminEnv; Variables: { operator: string; requestId: string; deps: Deps } };
export type Ctx = Context<HonoEnv>;

export async function jsonBody<S extends z.ZodType>(c: Ctx, schema: S): Promise<z.output<S>> {
  const raw = await c.req.json().catch(() => undefined);
  const r = schema.safeParse(raw);
  if (!r.success) throw new AppError(400, 'bad_request', r.error.issues[0] ? `${r.error.issues[0].path.join('.') || 'body'}: ${r.error.issues[0].message}` : 'Invalid request body');
  return r.data;
}

export function query<S extends z.ZodType>(c: Ctx, schema: S): z.output<S> {
  const entries = Object.fromEntries([...new URL(c.req.url).searchParams].filter(([, v]) => v !== ''));
  const r = schema.safeParse(entries);
  if (!r.success) throw new AppError(400, 'bad_request', r.error.issues[0]?.message ?? 'Invalid query');
  return r.data;
}
