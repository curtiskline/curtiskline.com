import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError, api, onAuthExpired, parseError } from './api';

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
