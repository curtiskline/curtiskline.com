import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError, TIMEOUT_MESSAGE, api, isTransientError, onAuthExpired, onRequestTimeout, parseError, shouldRetryQuery, timeoutFor } from './api';

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
afterEach(() => vi.unstubAllGlobals());

describe('parseError', () => {
  it('reads the { error } envelope', async () => {
    const e = await parseError(json({ error: { code: 'duplicate', message: 'exists', details: { a: 1 } } }, 409));
    expect(e).toBeInstanceOf(ApiRequestError);
    expect([e.status, e.code, e.message, e.details]).toEqual([409, 'duplicate', 'exists', { a: 1 }]);
  });
  it('keeps publish_blocked blockers', async () => {
    const e = await parseError(json({ error: { code: 'publish_blocked', message: '2 photos' }, blockers: [{ photoId: 'a', reason: 'x' }] }, 409));
    expect(e.blockers).toEqual([{ photoId: 'a', reason: 'x' }]);
  });
  it('survives non-JSON bodies', async () => {
    const e = await parseError(new Response('Forbidden', { status: 403 }));
    expect([e.code, e.message, e.isAuth]).toEqual(['forbidden', 'Request failed (403)', true]);
  });
});

describe('api()', () => {
  it('sends JSON and returns the parsed body', async () => {
    const f = vi.fn().mockResolvedValue(json({ ok: true }, 200));
    vi.stubGlobal('fetch', f);
    await expect(api('/x', { method: 'POST', json: { a: 1 } })).resolves.toEqual({ ok: true });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('/api/x');
    expect(init.body).toBe('{"a":1}');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
  });
  it('does not set a content-type for FormData', async () => {
    const f = vi.fn().mockResolvedValue(json({}, 201));
    vi.stubGlobal('fetch', f);
    await api('/photos', { method: 'POST', body: new FormData() });
    expect(new Headers(f.mock.calls[0]![1].headers).has('content-type')).toBe(false);
  });
  it('throws a typed error on failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: { code: 'not_configured', message: 'no key' } }, 503)));
    await expect(api('/x')).rejects.toMatchObject({ status: 503, code: 'not_configured', message: 'no key' });
  });
  it('signals session expiry on 401/403 only', async () => {
    const listener = vi.fn();
    const off = onAuthExpired(listener);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 403 })));
    await expect(api('/me')).rejects.toBeInstanceOf(ApiRequestError);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith('auth');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: { code: 'internal', message: 'x' } }, 500)));
    await expect(api('/me')).rejects.toBeInstanceOf(ApiRequestError);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });
  it('maps network failures to status 0 and signals them (an Access redirect looks like this)', async () => {
    const listener = vi.fn();
    const off = onAuthExpired(listener);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('failed')));
    await expect(api('/x')).rejects.toMatchObject({ status: 0, code: 'network' });
    expect(listener).toHaveBeenCalledWith('network');
    off();
  });
});

const hang = () => vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_res, rej) => init.signal?.addEventListener('abort', () => rej(init.signal!.reason))));

describe('timeouts', () => {
  it('picks the budget per request kind', () => {
    expect(timeoutFor('/sections')).toBe(20_000);
    expect(timeoutFor('/sections/x', 'PATCH')).toBe(20_000);
    expect(timeoutFor('/photos', 'POST')).toBe(120_000);
    expect(timeoutFor('/photos/abc/suggest', 'POST')).toBe(120_000);
    expect(timeoutFor('/publish', 'POST')).toBe(30_000);
    expect(timeoutFor('/publish/rollback/2026', 'POST')).toBe(30_000);
    expect(timeoutFor('/publish/status')).toBe(20_000);
    expect(timeoutFor('/photos')).toBe(20_000); // the list GET is not an upload
  });

  it('turns a stalled request into code "timeout" without the session/network overlay signal', async () => {
    const auth = vi.fn();
    const off = onAuthExpired(auth);
    vi.stubGlobal('fetch', hang());
    const err = (await api('/sections', { timeoutMs: 20 }).catch((e) => e)) as ApiRequestError;
    expect(err).toBeInstanceOf(ApiRequestError);
    expect([err.status, err.code, err.message]).toEqual([0, 'timeout', TIMEOUT_MESSAGE]);
    expect(auth).not.toHaveBeenCalled();
    off();
  });

  it('tells the app a MUTATION timed out (outcome unknown) but not a GET', async () => {
    const seen = vi.fn();
    const off = onRequestTimeout(seen);
    vi.stubGlobal('fetch', hang());
    await api('/sections', { timeoutMs: 10 }).catch(() => {});
    expect(seen).not.toHaveBeenCalled();
    await api('/sections/a', { method: 'PATCH', json: {}, timeoutMs: 10 }).catch(() => {});
    expect(seen).toHaveBeenCalledWith({ path: '/sections/a', method: 'PATCH' });
    off();
  });

  it('a caller abort is not reported as a timeout or a network problem', async () => {
    const auth = vi.fn();
    const off = onAuthExpired(auth);
    vi.stubGlobal('fetch', hang());
    const ac = new AbortController();
    const p = api('/x', { signal: ac.signal }).catch((e) => e);
    ac.abort();
    const e = await p;
    expect(e).not.toBeInstanceOf(ApiRequestError);
    expect(auth).not.toHaveBeenCalled();
    off();
  });

  it('retries only transient (status 0) failures, once', () => {
    expect(isTransientError(new ApiRequestError(0, 'timeout', 'x'))).toBe(true);
    expect(isTransientError(new ApiRequestError(404, 'not_found', 'x'))).toBe(false);
    expect(isTransientError(new ApiRequestError(500, 'internal', 'x'))).toBe(false);
    expect(shouldRetryQuery(0, new ApiRequestError(0, 'network', 'x'))).toBe(true);
    expect(shouldRetryQuery(1, new ApiRequestError(0, 'network', 'x'))).toBe(false);
    expect(shouldRetryQuery(0, new ApiRequestError(400, 'bad_request', 'x'))).toBe(false);
    expect(shouldRetryQuery(0, new Error('boom'))).toBe(false);
  });
});
