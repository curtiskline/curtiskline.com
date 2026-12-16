import * as Dialog from '@radix-ui/react-dialog';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { BulkBody, Photo, Section, Tag } from '../../shared/api';
import { endpoints } from '../api';
import { plural } from '../lib/text';
import { applyBulkInCache, createTagAndInvalidate, invalidateContent } from '../queries';
import { TagInput } from './TagInput';
import { Button, ConfirmDialog, Spinner, errorMessage, useToast } from './ui';

type Dlg = null | 'add' | 'remove' | 'section' | 'delete';

export function BulkBar({ selected, hidden = 0, photos, sections, tags, onClear }: { selected: Photo[]; /** How many selected photos are currently hidden by the library filters. */ hidden?: number; photos: Photo[]; sections: Section[]; tags: Tag[]; onClear: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [dlg, setDlg] = useState<Dlg>(null);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState<string[]>([]);
  const [section, setSection] = useState('');
  const ids = selected.map((p) => p.id);
  const vocab = useMemo(() => tags.filter((t) => !t.isYear).map((t) => t.slug), [tags]);
  const selectedTags = useMemo(() => [...new Set(selected.flatMap((p) => p.tags))].sort(), [selected]);
  void photos;

  const run = async (body: BulkBody, done: string) => {
    setBusy(true);
    try {
      const r = await endpoints.bulk(body);
      toast(`${done} (${plural(r.affected, 'photo')})`);
      applyBulkInCache(qc, body); // the response is only a count; apply the obvious effect locally, reconcile in the background
      invalidateContent(qc);
      setDlg(null);
      setPick([]);
      if (body.op === 'delete') onClear();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const close = () => !busy && (setDlg(null), setPick([]));
  const n = selected.length;

  return (
    <>
      <div role="toolbar" aria-label="Bulk actions" className="rise fixed inset-x-2 bottom-3 z-30 mx-auto flex max-w-4xl flex-wrap items-center gap-2 rounded-lg border border-line bg-raised p-2 shadow-2xl">
        <span className="px-2 font-semibold">
          {n} selected{hidden > 0 ? ` (${hidden} hidden by filters)` : ''}
        </span>
        <Button onClick={() => setDlg('add')}>Add tags</Button>
        <Button onClick={() => setDlg('remove')} disabled={selectedTags.length === 0}>
          Remove tags
        </Button>
        <Button
          onClick={() => {
            setSection(sections[0]?.id ?? '');
            setDlg('section');
          }}
        >
          Move to section
        </Button>
        <Button onClick={() => run({ op: 'setFeatured', ids, featured: true }, 'Featured')}>Feature</Button>
        <Button onClick={() => run({ op: 'setFeatured', ids, featured: false }, 'Unfeatured')}>Unfeature</Button>
        <Button variant="danger" onClick={() => setDlg('delete')}>
          Delete
        </Button>
        <Button variant="quiet" className="ml-auto" onClick={onClear}>
          Clear
        </Button>
      </div>

      <Dialog.Root open={dlg === 'add' || dlg === 'remove'} onOpenChange={(o) => !o && close()}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/70" />
          <Dialog.Content className="rise fixed left-1/2 top-24 z-50 w-[min(92vw,28rem)] -translate-x-1/2 rounded-lg border border-line bg-surface p-5">
            <Dialog.Title className="text-base font-semibold">{dlg === 'add' ? 'Add tags' : 'Remove tags'} · {plural(n, 'photo')}{hidden > 0 ? ` (${hidden} hidden by filters)` : ''}</Dialog.Title>
            <Dialog.Description className="sr-only">Choose tags to {dlg === 'add' ? 'add to' : 'remove from'} the selected photos.</Dialog.Description>
            <div className="mt-3 min-h-40">
              <TagInput
                value={pick}
                onChange={setPick}
                vocabulary={dlg === 'remove' ? selectedTags : vocab}
                onCreate={
                  dlg === 'add'
                    ? async (slug) => {
                        await createTagAndInvalidate(qc, slug);
                      }
                    : undefined
                }
              />
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button onClick={close} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" disabled={busy || pick.length === 0} onClick={() => run({ op: dlg === 'add' ? 'addTags' : 'removeTags', ids, tags: pick }, dlg === 'add' ? 'Tags added' : 'Tags removed')}>
                {busy && <Spinner />}
                {dlg === 'add' ? 'Add' : 'Remove'}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={dlg === 'section'} onOpenChange={(o) => !o && close()}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/70" />
          <Dialog.Content className="rise fixed left-1/2 top-1/3 z-50 w-[min(92vw,24rem)] -translate-x-1/2 rounded-lg border border-line bg-surface p-5">
            <Dialog.Title className="text-base font-semibold">Move {plural(n, 'photo')} to section{hidden > 0 ? ` (${hidden} hidden by filters)` : ''}</Dialog.Title>
            <Dialog.Description className="sr-only">Pick the destination section.</Dialog.Description>
            <select aria-label="Destination section" className="mt-3 w-full" value={section} onChange={(e) => setSection(e.target.value)}>
              {sections.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
            <p className="mt-2 text-[12px] text-mute">Moved photos lose any manual position in their old section.</p>
            <div className="mt-4 flex justify-end gap-2">
              <Button onClick={close} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" disabled={busy || !section} onClick={() => run({ op: 'setSection', ids, section }, 'Moved')}>
                {busy && <Spinner />}Move
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog open={dlg === 'delete'} title={`Delete ${plural(n, 'photo')}?`} confirmLabel={`Delete ${n}`} danger busy={busy} onCancel={close} onConfirm={() => run({ op: 'delete', ids }, 'Deleted')}>
        <p>
          {plural(n, 'photo')} will be deleted. This is permanent: it cannot be undone.
        </p>
        {hidden > 0 && <p className="text-warn">{plural(hidden, 'of them is', 'of them are')} not visible under the current filters.</p>}
      </ConfirmDialog>
    </>
  );
}
