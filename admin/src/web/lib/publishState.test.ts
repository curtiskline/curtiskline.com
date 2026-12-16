import { describe, expect, it } from 'vitest';
import type { PublishStatus } from '../../shared/api';
import { BUILD_GIVE_UP_MS, derivePublishView, effectiveSnapshotId, type PendingBuild } from './publishState';

const pub = (id: string, note: string | null = null) => ({ id, createdAt: '2026-01-01T00:00:00Z', snapshotKey: `k/${id}`, photoCount: 3, note });
const status = (o: Partial<PublishStatus> = {}): PublishStatus => ({ dirty: false, lastChangeAt: null, blockers: [], latest: pub('A'), live: { snapshotId: 'A', builtAt: 'x' }, history: [], pendingPurge: 0, canPurge: false, ...o });
const pending = (o: Partial<PendingBuild> = {}): PendingBuild => ({ expectedId: 'B', publishedAt: '2026-01-01T00:00:00Z', startedAt: 1000, buildTriggered: true, ...o });

describe('derivePublishView', () => {
  it('loading without data', () => expect(derivePublishView(undefined, null, 0).kind).toBe('loading'));
  it('clean when nothing changed', () => expect(derivePublishView(status(), null, 0).kind).toBe('clean'));
  it('dirty when changes exist', () => expect(derivePublishView(status({ dirty: true }), null, 0)).toEqual({ kind: 'dirty', neverPublished: false }));
  it('flags a never-published library', () => expect(derivePublishView(status({ dirty: true, latest: null, live: null }), null, 0)).toEqual({ kind: 'dirty', neverPublished: true }));
  it('blockers outrank dirty', () => expect(derivePublishView(status({ dirty: true, blockers: [{ photoId: 'a', reason: 'alt' }] }), null, 0)).toEqual({ kind: 'blocked', blockers: 1, dirty: true }));
  it('building until live matches the new snapshot', () => {
    expect(derivePublishView(status(), pending(), 2000)).toEqual({ kind: 'building', elapsedMs: 1000 });
  });
  it('done once live matches', () => expect(derivePublishView(status({ live: { snapshotId: 'B', builtAt: 'x' } }), pending(), 2000).kind).toBe('clean'));
  it('stalls politely after the give-up window', () => expect(derivePublishView(status(), pending(), 1000 + BUILD_GIVE_UP_MS + 1), ).toEqual({ kind: 'stalled' }));
  it('still building at exactly the window edge', () => expect(derivePublishView(status(), pending(), 1000 + BUILD_GIVE_UP_MS).kind).toBe('building'));
  it('reports a missing build hook instead of waiting', () => expect(derivePublishView(status(), pending({ buildTriggered: false }), 2000).kind).toBe('no-hook'));
  it('building survives an unreachable live site', () => expect(derivePublishView(status({ live: null }), pending(), 2000).kind).toBe('building'));
});

describe('derivePublishView: pending never hides reality', () => {
  const blocker = [{ photoId: 'a', reason: 'alt' }];
  it('blockers beat building', () => expect(derivePublishView(status({ blockers: blocker }), pending(), 2000).kind).toBe('blocked'));
  it('blockers beat stalled', () => expect(derivePublishView(status({ blockers: blocker }), pending(), 1000 + BUILD_GIVE_UP_MS + 5).kind).toBe('blocked'));
  it('blockers beat no-hook', () => expect(derivePublishView(status({ blockers: blocker }), pending({ buildTriggered: false }), 2000).kind).toBe('blocked'));
  it('a newer change falls through to dirty', () => {
    const st = status({ dirty: true, lastChangeAt: '2026-01-01T00:05:00Z' });
    expect(derivePublishView(st, pending(), 2000).kind).toBe('dirty');
    expect(derivePublishView(st, pending({ buildTriggered: false }), 2000).kind).toBe('dirty');
  });
  it('an older change (e.g. after a rollback) does not mask building', () => {
    expect(derivePublishView(status({ dirty: true, lastChangeAt: '2025-12-31T00:00:00Z' }), pending(), 2000).kind).toBe('building');
  });
});

describe('effectiveSnapshotId', () => {
  it('uses the restored id for rollbacks', () => expect(effectiveSnapshotId(pub('NEW', 'rollback to OLD'))).toBe('OLD'));
  it('uses own id otherwise', () => expect(effectiveSnapshotId(pub('X'))).toBe('X'));
});
