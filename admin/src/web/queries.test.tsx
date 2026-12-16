import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Photo } from '../shared/api';
import { api } from './api';
import { applyBulk, applySectionOrder, makeQueryClient, onRefreshFailed, retagPhotos } from './queries';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const wrapper = (qc: ReturnType<typeof makeQueryClient>) => ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;

const photo = (o: Partial<Photo>): Photo => ({
  id: 'p', key: 'k', section: 's', title: null, caption: null, alt: 'a', date: null, width: 1, height: 1, color: '#000000', featured: false,
  featuredOrder: null, position: null, camera: null, lens: null, tags: [], createdAt: '', updatedAt: '', ...o,
});

describe('query retry policy', () => {
  it('does not retry a 4xx', async () => {
    const f = vi.fn().mockImplementation(() => Promise.resolve(json({ error: { code: 'not_found', message: 'nope' } }, 404)));
    vi.stubGlobal('fetch', f);
    const { result } = renderHook(() => useQuery({ queryKey: ['x'], queryFn: () => api('/x') }), { wrapper: wrapper(makeQueryClient()) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    await new Promise((r) => setTimeout(r, 1300)); // longer than the retry delay
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('retries a dropped connection once after about a second', async () => {
    const f = vi.fn().mockRejectedValueOnce(new TypeError('failed')).mockImplementation(() => Promise.resolve(json({ ok: 1 })));
    vi.stubGlobal('fetch', f);
    const { result } = renderHook(() => useQuery({ queryKey: ['y'], queryFn: () => api('/y') }), { wrapper: wrapper(makeQueryClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true), { timeout: 3000 });
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe('background refresh failures', () => {
  it('keeps the cached data and signals a quiet retry affordance instead of erroring the screen', async () => {
    const qc = makeQueryClient();
    qc.setQueryData(['z'], ['cached']);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(json({ error: { code: 'internal', message: 'down' } }, 500))));
    const seen = vi.fn();
    const off = onRefreshFailed(seen);
    const { result } = renderHook(() => useQuery({ queryKey: ['z'], queryFn: () => api('/z'), staleTime: 0 }), { wrapper: wrapper(qc) });
    await waitFor(() => expect(seen).toHaveBeenCalled());
    expect(result.current.data).toEqual(['cached']);
    expect(typeof seen.mock.calls[0]![0].retry).toBe('function');
    off();
  });

  it('does not signal for an initial load with nothing cached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(json({ error: { code: 'internal', message: 'down' } }, 500))));
    const seen = vi.fn();
    const off = onRefreshFailed(seen);
    const { result } = renderHook(() => useQuery({ queryKey: ['w'], queryFn: () => api('/w') }), { wrapper: wrapper(makeQueryClient()) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(seen).not.toHaveBeenCalled();
    off();
  });
});

describe('local cache transforms', () => {
  const list = [photo({ id: 'a', tags: ['x'], section: 's', featured: true, featuredOrder: 0 }), photo({ id: 'b', tags: ['x', 'y'] }), photo({ id: 'c', section: 'other' })];
  it('applyBulk delete / tags / section / featured', () => {
    expect(applyBulk(list, { op: 'delete', ids: ['a'] }).map((p) => p.id)).toEqual(['b', 'c']);
    expect(applyBulk(list, { op: 'addTags', ids: ['a'], tags: ['z', 'x'] })[0]!.tags).toEqual(['x', 'z']);
    expect(applyBulk(list, { op: 'removeTags', ids: ['b'], tags: ['x'] })[1]!.tags).toEqual(['y']);
    expect(applyBulk(list, { op: 'setSection', ids: ['a'], section: 'other' })[0]).toMatchObject({ section: 'other', position: null });
    expect(applyBulk(list, { op: 'setFeatured', ids: ['a'], featured: false })[0]).toMatchObject({ featured: false, featuredOrder: null });
  });
  it('retagPhotos renames, merges (deduped) and removes', () => {
    expect(retagPhotos(list, 'y', 'x')[1]!.tags).toEqual(['x']);
    expect(retagPhotos(list, 'x', null)[0]!.tags).toEqual([]);
    expect(retagPhotos(list, 'x', 'w')[0]!.tags).toEqual(['w']);
  });
  it('applySectionOrder re-sorts the section in place and leaves other sections alone', () => {
    const l = [photo({ id: 'a' }), photo({ id: 'z', section: 'other' }), photo({ id: 'b' }), photo({ id: 'c' })];
    const out = applySectionOrder(l, 's', ['c', 'a', 'b']);
    expect(out.map((p) => p.id)).toEqual(['c', 'z', 'a', 'b']);
    expect(out[0]!.position).toBe(0);
    const reset = applySectionOrder(out, 's', null);
    expect(reset.filter((p) => p.section === 's').map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(reset.every((p) => p.position === null)).toBe(true);
  });
});
