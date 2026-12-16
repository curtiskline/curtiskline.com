import type {
  ApiError,
  BulkBody,
  BulkResponse,
  CreateSectionBody,
  CreateTagBody,
  DeleteTagResponse,
  MeResponse,
  OkResponse,
  PatchPhotoBody,
  PatchSectionBody,
  PatchTagBody,
  PatchTagResponse,
  Photo,
  PublishBlocker,
  PublishResponse,
  PublishStatus,
  Section,
  SuggestResponse,
  Tag,
  UploadMeta,
} from '../shared/api';

/** Typed error for every non-2xx /api response. `blockers` is set for 409 publish_blocked; `details` for errors that carry extras. */
export class ApiRequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
    public blockers?: PublishBlocker[],
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
  /** 401/403: the Access session lapsed (or the request was refused outright). */
  get isAuth() {
    return this.status === 401 || this.status === 403;
  }
}

export type ConnectionProblem = 'auth' | 'network';
const authListeners = new Set<(kind: ConnectionProblem) => void>();
/**
 * Subscribe to "can't talk to the admin" signals: 'auth' for any 401/403, 'network' when fetch itself rejects (Cloudflare Access
 * answers an expired session with a cross-origin redirect, which fetch reports as a network error). Returns an unsubscribe function.
 */
export function onAuthExpired(fn: (kind: ConnectionProblem) => void) {
  authListeners.add(fn);
  return () => void authListeners.delete(fn);
}

/** Turn a failed Response into an ApiRequestError. Tolerates non-JSON bodies (e.g. the Access 403 page). Exported for tests. */
export async function parseError(res: Response): Promise<ApiRequestError> {
  const body = (await res.json().catch(() => null)) as (Partial<ApiError> & { blockers?: PublishBlocker[] }) | null;
  const e = body && typeof body === 'object' ? body.error : undefined;
  return new ApiRequestError(
    res.status,
    typeof e?.code === 'string' ? e.code : res.status === 401 || res.status === 403 ? 'forbidden' : 'error',
    typeof e?.message === 'string' ? e.message : `Request failed (${res.status})`,
    e?.details,
    Array.isArray(body?.blockers) ? body.blockers : undefined,
  );
}

export const TIMEOUT_MS = { json: 20_000, long: 120_000, publish: 30_000 } as const;
export const TIMEOUT_MESSAGE = 'The server took too long to respond. Your change may or may not have been saved: check before retrying.';

/** Per-request budget: uploads and AI suggestions are slow by nature, publish/rollback do real work, everything else should be quick. */
export function timeoutFor(path: string, method = 'GET'): number {
  const m = method.toUpperCase();
  if (m === 'POST' && (path === '/photos' || /^\/photos\/[^/]+\/suggest$/.test(path))) return TIMEOUT_MS.long;
  if (m === 'POST' && (path === '/publish' || path.startsWith('/publish/rollback/'))) return TIMEOUT_MS.publish;
  return TIMEOUT_MS.json;
}

const timeoutListeners = new Set<(info: { path: string; method: string }) => void>();
/** Subscribe to request timeouts (so the app can re-sync server state after a mutation whose outcome is unknown). */
export function onRequestTimeout(fn: (info: { path: string; method: string }) => void) {
  timeoutListeners.add(fn);
  return () => void timeoutListeners.delete(fn);
}

/** Timeouts and dropped connections are worth one quiet retry; anything the server actually answered (4xx/5xx) is not. */
export function isTransientError(e: unknown): boolean {
  return e instanceof ApiRequestError && e.status === 0;
}
export const shouldRetryQuery = (failureCount: number, e: unknown) => failureCount < 1 && isTransientError(e);

export async function api<T>(path: string, init: RequestInit & { json?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const { json, timeoutMs, signal: callerSignal, ...rest } = init;
  const method = rest.method ?? 'GET';
  const headers = new Headers(rest.headers);
  if (json !== undefined) {
    headers.set('content-type', 'application/json');
    rest.body = JSON.stringify(json);
  }
  const timeout = AbortSignal.timeout(timeoutMs ?? timeoutFor(path, method));
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { ...rest, headers, signal });
  } catch (e) {
    if (callerSignal?.aborted) throw e; // the caller cancelled: not a connectivity problem
    if (timeout.aborted) {
      // Slow, not unreachable: no "session expired" overlay. The change may have landed, so let the app re-sync.
      if (method.toUpperCase() !== 'GET') timeoutListeners.forEach((fn) => fn({ path, method }));
      throw new ApiRequestError(0, 'timeout', TIMEOUT_MESSAGE);
    }
    authListeners.forEach((fn) => fn('network'));
    throw new ApiRequestError(0, 'network', 'Network error: could not reach the server');
  }
  if (!res.ok) {
    const err = await parseError(res);
    if (err.isAuth) authListeners.forEach((fn) => fn('auth'));
    throw err;
  }
  // The body can stall too; it is covered by the same signal.
  try {
    return (await res.json()) as T;
  } catch (e) {
    if (timeout.aborted) throw new ApiRequestError(0, 'timeout', TIMEOUT_MESSAGE);
    throw e;
  }
}

export function photoQueryString(q: Record<string, string | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
}

const enc = encodeURIComponent;
const send = (method: string, json?: unknown): RequestInit & { json?: unknown } => ({ method, json });

export const endpoints = {
  me: () => api<MeResponse>('/me'),
  photos: () => api<{ photos: Photo[] }>('/photos').then((r) => r.photos),
  patchPhoto: (id: string, body: PatchPhotoBody) => api<Photo>(`/photos/${enc(id)}`, send('PATCH', body)),
  deletePhoto: (id: string) => api<OkResponse>(`/photos/${enc(id)}`, send('DELETE')),
  bulk: (body: BulkBody) => api<BulkResponse>('/photos/bulk', send('POST', body)),
  suggest: (id: string) => api<SuggestResponse>(`/photos/${enc(id)}/suggest`, send('POST')),
  upload: (file: Blob, filename: string, meta: UploadMeta) => {
    const fd = new FormData();
    fd.set('file', file, filename);
    fd.set('meta', JSON.stringify(meta));
    return api<Photo>('/photos', { method: 'POST', body: fd });
  },
  sectionOrder: (id: string, ids: string[]) => api<OkResponse>(`/sections/${enc(id)}/photo-order`, send('PUT', { ids })),
  resetSectionOrder: (id: string) => api<OkResponse>(`/sections/${enc(id)}/photo-order`, send('DELETE')),
  featuredOrder: (ids: string[]) => api<OkResponse>('/featured-order', send('PUT', { ids })),
  sections: () => api<{ sections: Section[] }>('/sections').then((r) => r.sections),
  createSection: (body: CreateSectionBody) => api<Section>('/sections', send('POST', body)),
  patchSection: (id: string, body: PatchSectionBody) => api<Section>(`/sections/${enc(id)}`, send('PATCH', body)),
  deleteSection: (id: string) => api<OkResponse>(`/sections/${enc(id)}`, send('DELETE')),
  reorderSections: (ids: string[]) => api<OkResponse>('/sections/order', send('PUT', { ids })),
  tags: () => api<{ tags: Tag[] }>('/tags').then((r) => r.tags),
  createTag: (body: CreateTagBody) => api<Tag>('/tags', send('POST', body)),
  patchTag: (slug: string, body: PatchTagBody) => api<PatchTagResponse>(`/tags/${enc(slug)}`, send('PATCH', body)),
  deleteTag: (slug: string) => api<DeleteTagResponse>(`/tags/${enc(slug)}`, send('DELETE')),
  publishStatus: () => api<PublishStatus>('/publish/status'),
  purge: () => api<{ purged: number }>('/publish/purge', send('POST')),
  publish: () => api<PublishResponse>('/publish', send('POST')),
  rollback: (id: string) => api<PublishResponse>(`/publish/rollback/${enc(id)}`, send('POST')),
};
