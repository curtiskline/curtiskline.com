import { QueryCache, QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BulkBody, Photo, PatchTagResponse, Section, Tag } from '../shared/api';
import { endpoints, shouldRetryQuery } from './api';

export const keys = {
  me: ['me'] as const,
  photos: ['photos'] as const,
  sections: ['sections'] as const,
  tags: ['tags'] as const,
  publish: ['publish'] as const,
};

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: endpoints.me, staleTime: Infinity });
export const usePhotos = () => useQuery({ queryKey: keys.photos, queryFn: endpoints.photos, staleTime: 30_000 });
export const useSections = () => useQuery({ queryKey: keys.sections, queryFn: endpoints.sections, staleTime: 30_000 });
export const useTags = () => useQuery({ queryKey: keys.tags, queryFn: endpoints.tags, staleTime: 30_000 });

// ---- Client + background-refresh failure signal ------------------------------------------------------------------------
type RefreshFailure = { message: string; retry: () => void };
const refreshListeners = new Set<(f: RefreshFailure) => void>();
/** Subscribe to "a list that is already on screen failed to refresh" (the UI keeps the cached data and offers a retry). */
export function onRefreshFailed(fn: (f: RefreshFailure) => void) {
  refreshListeners.add(fn);
  return () => void refreshListeners.delete(fn);
}

/**
 * Queries retry once after ~1 s, for network/timeout failures only (never for answers like 4xx). Mutations never retry on their own.
 * A refetch that fails while cached data exists is reported through onRefreshFailed instead of blanking anything.
 */
export function makeQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (_e, query) => {
        if (query.state.data === undefined) return; // initial load: the page shows its own error state
        refreshListeners.forEach((fn) => fn({ message: "Couldn't refresh", retry: () => void query.fetch().catch(() => {}) }));
      },
    }),
    defaultOptions: {
      queries: { retry: shouldRetryQuery, retryDelay: 1000, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
}

/**
 * Any content change can alter the publish status (dirty flag, blockers) and the counts shown for sections/tags.
 * NEVER awaited: the mutation already succeeded, and a slow or failing refetch must not keep a dialog or button busy. Cache
 * writes (below) make the UI correct immediately; this just reconciles with the server in the background.
 */
export function invalidateContent(qc: QueryClient, what: { photos?: boolean; sections?: boolean; tags?: boolean } = { photos: true, sections: true, tags: true }): void {
  const jobs: Promise<unknown>[] = [qc.invalidateQueries({ queryKey: keys.publish })];
  if (what.photos) jobs.push(qc.invalidateQueries({ queryKey: keys.photos }));
  if (what.sections) jobs.push(qc.invalidateQueries({ queryKey: keys.sections }));
  if (what.tags) jobs.push(qc.invalidateQueries({ queryKey: keys.tags }));
  void Promise.allSettled(jobs);
}

/** Mutation helper that reconciles the content caches in the background on success. */
export function useContentMutation<V, R>(fn: (v: V) => Promise<R>, what?: Parameters<typeof invalidateContent>[1]) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => invalidateContent(qc, what) });
}

// ---- Cache writes (pure list transforms + setQueryData wrappers) -------------------------------------------------------
const bySlug = (a: Tag, b: Tag) => a.slug.localeCompare(b.slug);
/** Vocabulary sorted by slug, then year tags (the order GET /tags returns). */
export const sortTags = (l: Tag[]) => [...l.filter((t) => !t.isYear).sort(bySlug), ...l.filter((t) => t.isYear).sort(bySlug)];

export const upsertBy = <T>(list: T[] | undefined, item: T, same: (a: T) => boolean): T[] | undefined => (list ? (list.some(same) ? list.map((x) => (same(x) ? item : x)) : [...list, item]) : list);

export const putPhoto = (qc: QueryClient, photo: Photo) => qc.setQueryData<Photo[]>(keys.photos, (l) => upsertBy(l, photo, (p) => p.id === photo.id));
export const removePhotos = (qc: QueryClient, ids: string[]) => {
  const gone = new Set(ids);
  qc.setQueryData<Photo[]>(keys.photos, (l) => l?.filter((p) => !gone.has(p.id)));
};
export const putSection = (qc: QueryClient, s: Section) => qc.setQueryData<Section[]>(keys.sections, (l) => upsertBy(l, s, (x) => x.id === s.id));
export const removeSection = (qc: QueryClient, id: string) => qc.setQueryData<Section[]>(keys.sections, (l) => l?.filter((s) => s.id !== id));
export const putTag = (qc: QueryClient, t: Tag) => qc.setQueryData<Tag[]>(keys.tags, (l) => (l ? sortTags(upsertBy(l, t, (x) => x.slug === t.slug)!) : l));

export function reorderSectionsInCache(qc: QueryClient, ids: string[]) {
  qc.setQueryData<Section[]>(keys.sections, (l) => {
    if (!l) return l;
    const by = new Map(l.map((s) => [s.id, s]));
    return ids.flatMap((id, i) => (by.has(id) ? [{ ...by.get(id)!, order: i + 1 }] : []));
  });
}

/** Apply a tag rename/merge/delete to the photos list: old slug becomes the new one (deduped) or disappears. */
export function retagPhotos(photos: Photo[], from: string, to: string | null): Photo[] {
  return photos.map((p) => (p.tags.includes(from) ? { ...p, tags: [...new Set(p.tags.flatMap((t) => (t === from ? (to ? [to] : []) : [t])))].sort() } : p));
}
export const retagPhotosInCache = (qc: QueryClient, from: string, to: string | null) => qc.setQueryData<Photo[]>(keys.photos, (l) => l && retagPhotos(l, from, to));

export function applyPatchTagResult(qc: QueryClient, oldSlug: string, r: PatchTagResponse) {
  qc.setQueryData<Tag[]>(keys.tags, (l) => {
    if (!l) return l;
    const rest = l.filter((t) => t.slug !== oldSlug && t.slug !== r.tag.slug);
    return sortTags([...rest, r.tag]);
  });
  if (r.tag.slug !== oldSlug) retagPhotosInCache(qc, oldSlug, r.tag.slug);
}

export function removeTagFromCache(qc: QueryClient, slug: string) {
  qc.setQueryData<Tag[]>(keys.tags, (l) => l?.filter((t) => t.slug !== slug));
  retagPhotosInCache(qc, slug, null);
}

/** Local effect of a bulk op on the photo list (the response only carries a count). */
export function applyBulk(photos: Photo[], body: BulkBody): Photo[] {
  const ids = new Set(body.ids);
  switch (body.op) {
    case 'delete':
      return photos.filter((p) => !ids.has(p.id));
    case 'addTags':
      return photos.map((p) => (ids.has(p.id) ? { ...p, tags: [...new Set([...p.tags, ...body.tags])].sort() } : p));
    case 'removeTags':
      return photos.map((p) => (ids.has(p.id) ? { ...p, tags: p.tags.filter((t) => !body.tags.includes(t)) } : p));
    case 'setSection':
      return photos.map((p) => (ids.has(p.id) && p.section !== body.section ? { ...p, section: body.section, position: null } : p));
    case 'setFeatured':
      return photos.map((p) => (ids.has(p.id) ? { ...p, featured: body.featured, featuredOrder: body.featured ? p.featuredOrder : null } : p));
  }
}
export const applyBulkInCache = (qc: QueryClient, body: BulkBody) => qc.setQueryData<Photo[]>(keys.photos, (l) => l && applyBulk(l, body));

/** The list order the API returns within a section: manual position first (nulls last), then capture date, then id. */
const sectionCmp = (a: Photo, b: Photo) =>
  (a.position ?? Infinity) - (b.position ?? Infinity) || (a.date ?? '\uffff').localeCompare(b.date ?? '\uffff') || a.id.localeCompare(b.id);

export const applySectionOrder = (photos: Photo[], section: string, ids: string[] | null): Photo[] => {
  const pos = ids ? new Map(ids.map((id, i) => [id, i])) : null;
  const updated = photos.filter((p) => p.section === section).map((p) => ({ ...p, position: pos ? (pos.get(p.id) ?? p.position) : null }));
  updated.sort(sectionCmp);
  // Put the re-sorted section photos back into the slots the section occupied, so other sections keep their place.
  let i = 0;
  return photos.map((p) => (p.section === section ? updated[i++]! : p));
};
export const applyFeaturedOrder = (photos: Photo[], ids: string[]): Photo[] => {
  const pos = new Map(ids.map((id, i) => [id, i]));
  return photos.map((p) => (pos.has(p.id) ? { ...p, featured: true, featuredOrder: pos.get(p.id)! } : { ...p, featured: false, featuredOrder: null }));
};

/** Every mutation that changes server state also bumps the publish status (dirty flag, blockers), so tag creation goes through here. */
export async function createTagAndInvalidate(qc: QueryClient, slug: string, group?: Parameters<typeof endpoints.createTag>[0]['group']) {
  const tag = await endpoints.createTag({ slug, group });
  putTag(qc, tag);
  invalidateContent(qc, { tags: true });
  return tag;
}

let pendingTimer: ReturnType<typeof setTimeout> | undefined;
/** Debounced invalidation for bursts (uploads): at most one refetch round per ~1.5 s, safe to call outside any component. */
export function scheduleInvalidateContent(qc: QueryClient) {
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => invalidateContent(qc), 1500);
}
