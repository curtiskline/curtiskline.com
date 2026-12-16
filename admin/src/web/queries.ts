import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { endpoints } from './api';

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

/** Any content change can alter the publish status (dirty flag, blockers) and the counts shown for sections/tags. */
export function invalidateContent(qc: QueryClient, what: { photos?: boolean; sections?: boolean; tags?: boolean } = { photos: true, sections: true, tags: true }) {
  const jobs: Promise<unknown>[] = [qc.invalidateQueries({ queryKey: keys.publish })];
  if (what.photos) jobs.push(qc.invalidateQueries({ queryKey: keys.photos }));
  if (what.sections) jobs.push(qc.invalidateQueries({ queryKey: keys.sections }));
  if (what.tags) jobs.push(qc.invalidateQueries({ queryKey: keys.tags }));
  return Promise.all(jobs);
}

/** Mutation helper that invalidates the content caches on success. */
export function useContentMutation<V, R>(fn: (v: V) => Promise<R>, what?: Parameters<typeof invalidateContent>[1]) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => invalidateContent(qc, what) });
}

/** Every mutation that changes server state also bumps the publish status (dirty flag, blockers), so tag creation goes through here. */
export async function createTagAndInvalidate(qc: QueryClient, slug: string, group?: Parameters<typeof endpoints.createTag>[0]['group']) {
  const tag = await endpoints.createTag({ slug, group });
  await invalidateContent(qc, { tags: true });
  return tag;
}

let pendingTimer: ReturnType<typeof setTimeout> | undefined;
/** Debounced invalidation for bursts (uploads): at most one refetch round per ~1.5 s, safe to call outside any component. */
export function scheduleInvalidateContent(qc: QueryClient) {
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => void invalidateContent(qc), 1500);
}
