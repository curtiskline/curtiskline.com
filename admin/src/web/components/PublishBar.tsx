import * as Popover from '@radix-ui/react-popover';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { Publish, PublishResponse } from '../../shared/api';
import { ApiRequestError, endpoints } from '../api';
import { BUILD_GIVE_UP_MS, BUILD_POLL_MS, derivePublishView, effectiveSnapshotId, publishViewLabel, type PendingBuild } from '../lib/publishState';
import { keys } from '../queries';
import { Button, ConfirmDialog, Spinner, errorMessage, useToast } from './ui';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function PublishBar() {
  const qc = useQueryClient();
  const toast = useToast();
  const [pending, setPending] = useState<PendingBuild | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [confirm, setConfirm] = useState<'publish' | Publish | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const status = useQuery({ queryKey: keys.publish, queryFn: endpoints.publishStatus, refetchInterval: pending && now - pending.startedAt <= BUILD_GIVE_UP_MS ? BUILD_POLL_MS : false });

  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pending]);

  useEffect(() => {
    if (!pending) return;
    if (status.data?.live?.snapshotId === pending.expectedId) {
      toast('Published: the site build is live', 'ok');
      setPending(null);
    }
  }, [status.data, pending, toast]);

  const view = derivePublishView(status.data, pending, now);

  // Once the latest publish is observed live, ask the server to purge originals of deleted photos (once per snapshot; failures are quiet and retried on a later status read).
  const purged = useRef<string | null>(null);
  useEffect(() => {
    const st = status.data;
    if (!st?.latest || !st.live || !st.canPurge || st.pendingPurge <= 0) return;
    if (st.live.snapshotId !== effectiveSnapshotId(st.latest) || purged.current === st.live.snapshotId) return;
    purged.current = st.live.snapshotId;
    endpoints.purge().then(
      () => void qc.invalidateQueries({ queryKey: keys.publish }),
      () => {
        purged.current = null; // retry on the next observation
      },
    );
  }, [status.data, qc]);

  const begin = (res: PublishResponse) => {
    setPending({ expectedId: effectiveSnapshotId(res), publishedAt: res.createdAt, startedAt: Date.now(), buildTriggered: res.buildTriggered });
    setNow(Date.now());
    void qc.invalidateQueries({ queryKey: keys.publish });
    if (!res.buildTriggered) toast('Saved, but the site build was not triggered. It will pick this up on its next build.', 'error');
  };

  const publish = useMutation({
    mutationFn: endpoints.publish,
    onSuccess: (r) => {
      setConfirm(null);
      begin(r);
    },
    onError: (e) => {
      setConfirm(null);
      void qc.invalidateQueries({ queryKey: keys.publish });
      if (e instanceof ApiRequestError && e.code === 'invalid_snapshot') {
        const probs = Array.isArray(e.details?.problems) ? (e.details.problems as string[]).slice(0, 5).join('; ') : '';
        toast(`Publish refused, nothing was published: ${e.message}${probs ? `. ${probs}` : ''}`, 'error');
      } else toast(e instanceof ApiRequestError && e.code === 'publish_blocked' ? `${e.message}. Fix the missing alt text first.` : errorMessage(e), 'error');
    },
  });

  const rollback = useMutation({
    mutationFn: (id: string) => endpoints.rollback(id),
    onSuccess: (r) => {
      setConfirm(null);
      setHistoryOpen(false);
      begin(r);
    },
    onError: (e) => {
      if (e instanceof ApiRequestError && e.code === 'images_missing') {
        const n = Array.isArray(e.details?.missing) ? (e.details.missing as unknown[]).length : undefined;
        setRollbackError(`${e.message}${n ? ` (e.g. ${n} listed)` : ''}. Photos deleted after that publish had their image files removed when a later publish went live, so that version can no longer be restored.`);
      } else setRollbackError(errorMessage(e));
    },
  });

  const s = status.data;
  const busy = view.kind === 'building';
  const canPublish = !!s && ['dirty', 'stalled', 'no-hook'].includes(view.kind) && !publish.isPending;
  const tone = view.kind === 'clean' ? 'bg-accent' : view.kind === 'blocked' ? 'bg-warn' : view.kind === 'building' ? 'bg-accent pulse-dot' : view.kind === 'dirty' ? 'bg-warn' : 'bg-mute';

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-surface px-4 py-2 text-[13px]" data-testid="publish-bar">
      <span className={`h-2 w-2 shrink-0 rounded-full ${tone}`} aria-hidden />
      <span aria-live="polite" className="font-medium">
        {status.isError && !status.data ? `Could not read publish status: ${errorMessage(status.error)}` : publishViewLabel(view)}
      </span>
      {view.kind === 'blocked' && (
        <Link className="text-accent underline underline-offset-2" to="/?missingAlt=1">
          Review photos missing alt
        </Link>
      )}
      {busy && <Spinner label="Building" />}
      {s?.live && <span className="hidden text-mute sm:inline">Live: {when(s.live.builtAt)}</span>}
      {s && !s.live && <span className="hidden text-mute sm:inline">Live site unreachable</span>}

      <span className="ml-auto flex items-center gap-2">
        <Popover.Root open={historyOpen} onOpenChange={setHistoryOpen}>
          <Popover.Trigger asChild>
            <Button variant="quiet" disabled={!s}>
              History
            </Button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content align="end" sideOffset={6} className="rise z-50 w-[min(92vw,26rem)] rounded-lg border border-line bg-surface p-2 shadow-2xl">
              <p className="px-2 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wider text-mute">Recent publishes</p>
              {(s?.history.length ?? 0) === 0 && <p className="px-2 py-3 text-mute">Nothing published yet.</p>}
              <ul className="max-h-80 overflow-auto">
                {s?.history.map((h) => {
                  const isLive = s.live?.snapshotId === effectiveSnapshotId(h) && h.id === s.latest?.id;
                  return (
                    <li key={h.id} className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-raised">
                      <div className="min-w-0 flex-1">
                        <div className="truncate">
                          {when(h.createdAt)} {isLive && <span className="ml-1 text-accent">live</span>}
                        </div>
                        <div className="truncate text-[12px] text-mute">
                          {h.photoCount} photos{h.note ? ` · ${h.note}` : ''}
                        </div>
                      </div>
                      {!isLive && !h.note?.startsWith('rollback to ') && (
                        <Button
                          variant="ghost"
                          disabled={rollback.isPending}
                          onClick={() => {
                            setRollbackError(null);
                            setConfirm(h);
                          }}
                        >
                          Roll back
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        <Button variant="primary" disabled={!canPublish} onClick={() => setConfirm('publish')}>
          Publish
        </Button>
      </span>

      <ConfirmDialog
        open={confirm === 'publish'}
        title="Publish to curtiskline.com?"
        confirmLabel="Publish"
        busy={publish.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => publish.mutate()}
      >
        <p>This snapshots the library and starts a site build. It is usually live within a couple of minutes.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={typeof confirm === 'object' && confirm !== null}
        title="Roll back the live site?"
        confirmLabel="Roll back"
        danger
        busy={rollback.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => typeof confirm === 'object' && confirm && rollback.mutate(confirm.id)}
      >
        <p>
          The site will show the library as it was on {typeof confirm === 'object' && confirm ? when(confirm.createdAt) : ''}. Your current library is not changed, and it will show as unpublished until you publish again.
        </p>
        {rollbackError && (
          <p role="alert" className="rounded border border-danger/50 bg-danger/10 p-2 text-danger">
            {rollbackError}
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
