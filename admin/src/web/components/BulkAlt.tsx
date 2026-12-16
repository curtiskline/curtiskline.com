import * as Dialog from '@radix-ui/react-dialog';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { BulkBody, Photo } from '../../shared/api';
import { ApiRequestError, endpoints } from '../api';
import { plural } from '../lib/text';
import { applyBulkInCache, invalidateContent, putPhoto, useTags } from '../queries';
import { TagInput } from './TagInput';
import { suggestErrorText } from './PhotoEditor';
import { Thumb } from './Thumb';
import { Button, Spinner, errorMessage, useToast } from './ui';

type Item = { photo: Photo; state: 'queued' | 'running' | 'ready' | 'error' | 'saved' | 'save-error'; alt: string; tags: string[]; accepted: boolean; altSaved?: boolean; error?: string };
const CONCURRENCY = 2;

/** Run AI suggestions sequentially (2 at a time) over photos missing alt text, review them, then save the accepted ones. */
export function BulkAlt({ photos, onClose }: { photos: Photo[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const vocab = (useTags().data ?? []).filter((t) => !t.isYear).map((t) => t.slug);
  const [items, setItems] = useState<Item[]>(() => photos.map((photo) => ({ photo, state: 'queued', alt: '', tags: [], accepted: true })));
  const [phase, setPhase] = useState<'intro' | 'running' | 'review' | 'saving'>('intro');
  const [fatal, setFatal] = useState<string | null>(null);
  const cancelled = useRef(false);

  const patch = (id: string, p: Partial<Item>) => setItems((l) => l.map((i) => (i.photo.id === id ? { ...i, ...p } : i)));

  const start = async () => {
    cancelled.current = false;
    setFatal(null);
    setPhase('running');
    const queue = items.filter((i) => i.state === 'queued' || i.state === 'error').map((i) => i.photo.id);
    const next = () => queue.shift();
    const worker = async () => {
      for (let id = next(); id && !cancelled.current; id = next()) {
        patch(id, { state: 'running', error: undefined });
        try {
          const s = await endpoints.suggest(id);
          patch(id, { state: 'ready', alt: s.alt, tags: s.tags });
        } catch (e) {
          patch(id, { state: 'error', error: suggestErrorText(e) });
          if (e instanceof ApiRequestError && (e.status === 503 || e.isAuth)) {
            cancelled.current = true;
            setFatal(suggestErrorText(e));
          }
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // Anything still queued after a cancel stays queued; show the review list either way.
    setPhase('review');
  };

  const cancel = () => {
    cancelled.current = true;
  };

  // Retryable: anything that failed to save stays accepted and is offered again.
  const accepted = items.filter((i) => (i.state === 'ready' || i.state === 'save-error') && i.accepted && (i.alt.trim() || i.altSaved));
  const save = async () => {
    setPhase('saving');
    let ok = 0;
    for (const it of accepted) {
      try {
        // Alt via PATCH, tags via the bulk addTags op: never replaces the photo's tag set from a stale snapshot.
        if (!it.altSaved) {
          putPhoto(qc, await endpoints.patchPhoto(it.photo.id, { alt: it.alt }));
          patch(it.photo.id, { altSaved: true });
        }
        const add = it.tags.filter((t) => !it.photo.tags.includes(t));
        if (add.length) {
          const body: BulkBody = { op: 'addTags', ids: [it.photo.id], tags: add };
          await endpoints.bulk(body);
          applyBulkInCache(qc, body);
        }
        patch(it.photo.id, { state: 'saved', error: undefined });
        ok++;
      } catch (e) {
        patch(it.photo.id, { state: 'save-error', error: errorMessage(e) });
      }
    }
    invalidateContent(qc);
    const failed = accepted.length - ok;
    toast(`Saved alt text for ${plural(ok, 'photo')}${failed ? `; ${failed} failed, press Save again to retry` : ''}`, failed ? 'error' : 'ok');
    setPhase('review');
    if (!failed) onClose();
  };

  const running = phase === 'running';
  const doneCount = items.filter((i) => i.state !== 'queued' && i.state !== 'running').length;
  const total = items.length; // the dialog's own snapshot; the library list behind it keeps changing

  return (
    <Dialog.Root open onOpenChange={(o) => !o && !running && phase !== 'saving' && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/75" />
        <Dialog.Content className="fixed inset-2 z-50 mx-auto flex max-w-3xl flex-col rounded-lg border border-line bg-surface sm:inset-y-6">
          <div className="border-b border-line p-4">
            <Dialog.Title className="text-base font-semibold">Suggest alt text for {plural(total, 'photo')}</Dialog.Title>
            <Dialog.Description className="mt-1 text-[13px] text-mute">
              {phase === 'intro' ? 'Runs one AI request per photo, two at a time. Nothing is saved until you review and confirm.' : `${doneCount} of ${total} processed`}
            </Dialog.Description>
          </div>

          {fatal && (
            <p role="alert" className="mx-4 mt-3 rounded border border-danger/50 bg-danger/10 p-2 text-[13px] text-danger">
              {fatal}
            </p>
          )}

          <ul className="flex-1 divide-y divide-line overflow-y-auto">
            {items.map((i) => (
              <li key={i.photo.id} className="flex gap-3 p-3">
                <Thumb photo={i.photo} aspect="aspect-[4/3]" className="w-28 shrink-0 rounded" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  {i.state === 'queued' && <p className="text-mute">{phase === 'intro' ? 'Waiting to start' : 'Queued (not run)'}</p>}
                  {i.state === 'running' && (
                    <p className="flex items-center gap-2 text-mute">
                      <Spinner /> Thinking…
                    </p>
                  )}
                  {i.state === 'error' && <p className="text-danger">{i.error}</p>}
                  {i.state === 'saved' && <p className="text-accent">Saved</p>}
                  {i.state === 'save-error' && <p className="text-danger">Not saved: {i.error}</p>}
                  {(i.state === 'ready' || i.state === 'save-error') && (
                    <>
                      <textarea
                        aria-label={`Suggested alt text for ${i.photo.id}`}
                        rows={2}
                        className="w-full text-[13px]"
                        value={i.alt}
                        disabled={!i.accepted}
                        onChange={(e) => patch(i.photo.id, { alt: e.target.value })}
                      />
                      <TagInput label="Tags to add" value={i.tags} vocabulary={vocab} disabled={!i.accepted} onChange={(t) => patch(i.photo.id, { tags: t })} />
                      <label className="flex items-center gap-2 text-[12px] text-mute">
                        <input type="checkbox" checked={i.accepted} onChange={(e) => patch(i.photo.id, { accepted: e.target.checked })} />
                        {i.accepted ? 'Accept' : 'Skipped'}
                      </label>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>

          <div className="flex items-center justify-end gap-2 border-t border-line p-3">
            {phase === 'intro' && (
              <>
                <Button onClick={onClose}>Close</Button>
                <Button variant="primary" onClick={start}>
                  Start
                </Button>
              </>
            )}
            {running && <Button onClick={cancel}>Cancel remaining</Button>}
            {(phase === 'review' || phase === 'saving') && (
              <>
                {items.some((i) => i.state === 'queued' || i.state === 'error') && (
                  <Button onClick={start} disabled={phase === 'saving'}>
                    Run remaining
                  </Button>
                )}
                <Button onClick={onClose} disabled={phase === 'saving'}>
                  Close
                </Button>
                <Button variant="primary" onClick={save} disabled={accepted.length === 0 || phase === 'saving'}>
                  {phase === 'saving' && <Spinner />}Save {accepted.length} accepted
                </Button>
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
