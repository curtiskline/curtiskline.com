import * as Dialog from '@radix-ui/react-dialog';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { Photo } from '../../shared/api';
import { endpoints } from '../api';
import { SortableGrid } from '../components/SortableGrid';
import { Thumb } from '../components/Thumb';
import { Button, Empty, LoadError, PageHeader, Spinner, confirmDiscard, errorMessage, useDirtyGuard, useToast } from '../components/ui';
import { applyFeaturedOrder, applySectionOrder, invalidateContent, keys, usePhotos, useSections } from '../queries';

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export default function Arrange() {
  const [tab, setTab] = useState<'section' | 'carousel'>('section');
  return (
    <div className="p-4">
      <PageHeader title="Arrange">
        <div role="tablist" aria-label="What to arrange" className="flex rounded-md border border-line p-0.5">
          {(['section', 'carousel'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => t !== tab && confirmDiscard() && setTab(t)} className={`rounded px-3 py-1 text-[13px] font-semibold ${tab === t ? 'bg-raised text-accent' : 'text-mute hover:text-ink'}`}>
              {t === 'section' ? 'Section order' : 'Homepage carousel'}
            </button>
          ))}
        </div>
      </PageHeader>
      {tab === 'section' ? <SectionOrder /> : <Carousel />}
    </div>
  );
}

/** Local ordered list of ids that follows the server list until the user reorders it. */
function useOrder(serverIds: string[]) {
  const [order, setOrder] = useState<string[] | null>(null);
  const key = serverIds.join('|');
  useEffect(() => setOrder(null), [key]);
  const current = order ?? serverIds;
  return { current, set: setOrder, dirty: order !== null && !same(order, serverIds), reset: () => setOrder(null) };
}

function SectionOrder() {
  const qc = useQueryClient();
  const toast = useToast();
  const sections = useSections();
  const photos = usePhotos();
  const [section, setSection] = useState('');
  const sec = section || sections.data?.[0]?.id || '';
  const inSection = useMemo(() => (photos.data ?? []).filter((p) => p.section === sec), [photos.data, sec]);
  const byId = useMemo(() => new Map(inSection.map((p) => [p.id, p])), [inSection]);
  const ord = useOrder(inSection.map((p) => p.id));
  useDirtyGuard(ord.dirty);
  const [busy, setBusy] = useState(false);
  const manual = inSection.some((p) => p.position !== null);

  const run = async (fn: () => Promise<unknown>, ok: string, apply: (l: Photo[]) => Photo[]) => {
    setBusy(true);
    try {
      await fn();
      qc.setQueryData<Photo[]>(keys.photos, (l) => l && apply(l));
      invalidateContent(qc, { photos: true });
      toast(ok);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <select aria-label="Section" value={sec} onChange={(e) => (ord.dirty && !window.confirm('Discard the unsaved order for this section?') ? null : setSection(e.target.value))}>
          {(sections.data ?? []).map((s) => (
            <option key={s.id} value={s.id}>
              {s.title} ({s.photoCount})
            </option>
          ))}
        </select>
        <span className="text-[12px] text-mute">{manual ? 'Manual order' : 'Date order (newest first or as published)'}</span>
        <span className="ml-auto flex gap-2">
          <Button disabled={busy || !manual} onClick={() => window.confirm('Remove the manual order and go back to date order?') && run(() => endpoints.resetSectionOrder(sec), 'Reset to date order', (l) => applySectionOrder(l, sec, null))}>
            Reset to date order
          </Button>
          <Button variant="primary" disabled={!ord.dirty || busy} onClick={() => run(() => endpoints.sectionOrder(sec, ord.current), 'Order saved', (l) => applySectionOrder(l, sec, ord.current))}>
            {busy && <Spinner />}Save order
          </Button>
        </span>
      </div>
      {photos.isError && !photos.data ? <LoadError error={photos.error} onRetry={() => void photos.refetch()} /> : photos.isPending ? <Spinner /> : <SortableGrid photos={ord.current.map((id) => byId.get(id)).filter((p): p is Photo => !!p)} onChange={ord.set} empty={<Empty>This section has no photos.</Empty>} />}
    </>
  );
}

function Carousel() {
  const qc = useQueryClient();
  const toast = useToast();
  const photos = usePhotos();
  const featured = useMemo(
    () => (photos.data ?? []).filter((p) => p.featured).sort((a, b) => (a.featuredOrder ?? 1e9) - (b.featuredOrder ?? 1e9) || a.id.localeCompare(b.id)),
    [photos.data],
  );
  const byId = useMemo(() => new Map((photos.data ?? []).map((p) => [p.id, p])), [photos.data]);
  const ord = useOrder(featured.map((p) => p.id));
  useDirtyGuard(ord.dirty);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const candidates = (photos.data ?? []).filter((p) => !ord.current.includes(p.id) && (!q || [p.id, p.title, p.alt].some((s) => s?.toLowerCase().includes(q.toLowerCase()))));

  const save = async () => {
    setBusy(true);
    try {
      await endpoints.featuredOrder(ord.current);
      qc.setQueryData<Photo[]>(keys.photos, (l) => l && applyFeaturedOrder(l, ord.current));
      invalidateContent(qc, { photos: true });
      toast('Carousel saved');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-mute">{ord.current.length} photos in the homepage carousel</span>
        <span className="ml-auto flex gap-2">
          <Button onClick={() => setAdding(true)}>Add photos</Button>
          <Button variant="primary" disabled={!ord.dirty || busy} onClick={save}>
            {busy && <Spinner />}Save carousel
          </Button>
        </span>
      </div>
      {photos.isError && !photos.data ? (
        <LoadError error={photos.error} onRetry={() => void photos.refetch()} />
      ) : photos.isPending ? (
        <Spinner />
      ) : (
        <SortableGrid
          photos={ord.current.map((id) => byId.get(id)).filter((p): p is Photo => !!p)}
          onChange={ord.set}
          onRemove={(id) => ord.set(ord.current.filter((x) => x !== id))}
          empty={<Empty>No featured photos. Add some to build the carousel.</Empty>}
        />
      )}
      <Dialog.Root open={adding} onOpenChange={setAdding}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/75" />
          <Dialog.Content className="fixed inset-2 z-50 mx-auto flex max-w-4xl flex-col rounded-lg border border-line bg-surface sm:inset-y-6">
            <div className="flex items-center gap-3 border-b border-line p-3">
              <Dialog.Title className="mr-auto text-base font-semibold">Add to carousel</Dialog.Title>
              <Dialog.Description className="sr-only">Pick photos to feature on the homepage.</Dialog.Description>
              <input type="search" aria-label="Search photos" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />
              <Button onClick={() => setAdding(false)}>Done</Button>
            </div>
            <ul className="grid flex-1 grid-cols-3 content-start gap-2 overflow-y-auto p-3 sm:grid-cols-4 md:grid-cols-6">
              {candidates.map((p) => (
                <li key={p.id}>
                  <button type="button" className="block w-full overflow-hidden rounded-md" aria-label={`Add ${p.title || p.id}`} onClick={() => ord.set([...ord.current, p.id])}>
                    <Thumb photo={p} aspect="aspect-square" />
                  </button>
                </li>
              ))}
              {candidates.length === 0 && <li className="col-span-full text-mute">Nothing to add.</li>}
            </ul>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
