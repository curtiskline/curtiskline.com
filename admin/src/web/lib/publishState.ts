import type { Publish, PublishStatus } from '../../shared/api';

/** How long the bar waits for the site build to appear live before it stops polling and says "still building". */
export const BUILD_GIVE_UP_MS = 5 * 60_000;
export const BUILD_POLL_MS = 5_000;

/** A publish (or rollback) the UI is currently waiting to see go live. `expectedId` is the snapshot id build.json must report. */
export interface PendingBuild {
  expectedId: string;
  /** createdAt of the publish row; a later `lastChangeAt` means the library changed again since. */
  publishedAt: string;
  startedAt: number;
  buildTriggered: boolean;
}

/** The snapshot id the live site shows once this publish row has deployed (a rollback row points at the id it restored). */
export function effectiveSnapshotId(p: Pick<Publish, 'id' | 'note'>): string {
  const m = /^rollback to (\S+)$/.exec(p.note ?? '');
  return m ? m[1]! : p.id;
}

export type PublishView =
  | { kind: 'loading' }
  | { kind: 'building'; elapsedMs: number }
  | { kind: 'stalled' }
  | { kind: 'no-hook' }
  | { kind: 'blocked'; blockers: number; dirty: boolean }
  | { kind: 'dirty'; neverPublished: boolean }
  | { kind: 'clean' };

/**
 * Pure derivation of what the publish bar shows. A pending build only drives the view while it is the most relevant fact:
 * once the site is live, or the status reports blockers or a change newer than the pending publish, the normal
 * blocked/dirty/clean views take over so real problems are never hidden behind "building".
 */
export function derivePublishView(status: PublishStatus | undefined, pending: PendingBuild | null, now: number): PublishView {
  if (pending && status) {
    const live = status.live?.snapshotId === pending.expectedId;
    const changedSince = status.dirty && status.lastChangeAt !== null && status.lastChangeAt > pending.publishedAt;
    if (!live && status.blockers.length === 0 && !changedSince) {
      if (!pending.buildTriggered) return { kind: 'no-hook' };
      const elapsedMs = now - pending.startedAt;
      return elapsedMs > BUILD_GIVE_UP_MS ? { kind: 'stalled' } : { kind: 'building', elapsedMs };
    }
  } else if (pending && !status) {
    return pending.buildTriggered ? { kind: 'building', elapsedMs: now - pending.startedAt } : { kind: 'no-hook' };
  }
  if (!status) return { kind: 'loading' };
  if (status.blockers.length > 0) return { kind: 'blocked', blockers: status.blockers.length, dirty: status.dirty };
  if (status.dirty) return { kind: 'dirty', neverPublished: status.latest === null };
  return { kind: 'clean' };
}

export function publishViewLabel(v: PublishView): string {
  switch (v.kind) {
    case 'loading':
      return 'Checking publish status';
    case 'building':
      return 'Building the site';
    case 'stalled':
      return 'Still building. It can take a few minutes; check again shortly';
    case 'no-hook':
      return 'Published, but no build was triggered. The site will update on its next build';
    case 'blocked':
      return `${v.blockers} ${v.blockers === 1 ? 'photo needs' : 'photos need'} alt text before publishing`;
    case 'dirty':
      return v.neverPublished ? 'Nothing published yet' : 'Unpublished changes';
    case 'clean':
      return 'Up to date';
  }
}
