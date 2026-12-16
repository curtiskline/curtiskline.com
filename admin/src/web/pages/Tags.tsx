import * as Dialog from '@radix-ui/react-dialog';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { TAG_GROUPS, type Tag, type TagGroup } from '../../shared/api';
import { endpoints } from '../api';
import { Button, ConfirmDialog, LoadError, PageHeader, Spinner, errorMessage, useToast } from '../components/ui';
import { plural, slugify } from '../lib/text';
import { applyPatchTagResult, createTagAndInvalidate, invalidateContent, removeTagFromCache, useTags } from '../queries';

export default function Tags() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useTags();
  const [rename, setRename] = useState<Tag | null>(null);
  const [del, setDel] = useState<Tag | null>(null);
  const [busy, setBusy] = useState(false);
  const [slug, setSlug] = useState('');
  const [group, setGroup] = useState<TagGroup | ''>('');

  const all = q.data ?? [];
  const vocab = all.filter((t) => !t.isYear);
  const years = all.filter((t) => t.isYear);
  const refresh = () => invalidateContent(qc, { tags: true, photos: true });

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await createTagAndInvalidate(qc, slugify(slug), group || null);
      toast(`Tag “${slugify(slug)}” added`);
      setSlug('');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  const setGroupOf = async (t: Tag, g: string) => {
    try {
      applyPatchTagResult(qc, t.slug, await endpoints.patchTag(t.slug, { group: (g || null) as TagGroup | null }));
      refresh();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };
  const remove = async () => {
    if (!del) return;
    setBusy(true);
    try {
      const r = await endpoints.deleteTag(del.slug);
      removeTagFromCache(qc, del.slug);
      toast(`Tag “${del.slug}” deleted from ${plural(r.affected, 'photo')}`);
      setDel(null);
      refresh();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const groups: (TagGroup | null)[] = [...TAG_GROUPS, null];

  return (
    <div className="mx-auto max-w-3xl p-4">
      <PageHeader title="Tags" />
      <form onSubmit={add} className="mb-6 flex flex-wrap items-center gap-2 rounded-lg border border-line p-3" aria-label="Add tag">
        <input aria-label="New tag" placeholder="new-tag" value={slug} onChange={(e) => setSlug(e.target.value)} />
        <select aria-label="Group for new tag" value={group} onChange={(e) => setGroup(e.target.value as TagGroup | '')}>
          <option value="">No group</option>
          {TAG_GROUPS.map((g) => (
            <option key={g}>{g}</option>
          ))}
        </select>
        <Button type="submit" variant="primary" disabled={busy || !slugify(slug)}>
          Add tag
        </Button>
        {slug && slugify(slug) !== slug && <span className="text-[12px] text-mute">Saved as “{slugify(slug)}”</span>}
      </form>

      {q.isError && !q.data && <LoadError error={q.error} onRetry={() => void q.refetch()} />}
      {q.isPending && <Spinner />}
      {groups.map((g) => {
        const items = vocab.filter((t) => t.group === g);
        if (items.length === 0) return null;
        return (
          <section key={g ?? 'none'} className="mb-6" aria-label={g ?? 'Ungrouped'}>
            <h2 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-mute">{g ?? 'Ungrouped'}</h2>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {items.map((t) => (
                <li key={t.slug} className="flex flex-wrap items-center gap-2 px-3 py-1.5">
                  <Link to={`/?tags=${t.slug}`} className="font-medium hover:text-accent">
                    {t.slug}
                  </Link>
                  <span className="mr-auto text-[12px] text-mute">{plural(t.count, 'photo')}</span>
                  <select aria-label={`Group for ${t.slug}`} value={t.group ?? ''} onChange={(e) => setGroupOf(t, e.target.value)}>
                    <option value="">No group</option>
                    {TAG_GROUPS.map((x) => (
                      <option key={x}>{x}</option>
                    ))}
                  </select>
                  <Button variant="quiet" onClick={() => setRename(t)}>
                    Rename / merge
                  </Button>
                  <Button variant="danger" onClick={() => setDel(t)}>
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}

      <section aria-label="Year tags">
        <h2 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-mute">Years (automatic)</h2>
        <p className="mb-2 text-[12px] text-mute">Any 4-digit year is a valid tag. These are the years currently on photos; they are not managed here.</p>
        <div className="flex flex-wrap gap-1.5">
          {years.length === 0 && <span className="text-mute">None in use.</span>}
          {years.map((t) => (
            <Link key={t.slug} to={`/?tags=${t.slug}`} className="rounded bg-raised px-2 py-0.5 text-[12px] hover:bg-line">
              {t.slug} <span className="text-mute">{t.count}</span>
            </Link>
          ))}
        </div>
      </section>

      {rename && <RenameDialog tag={rename} existing={vocab} onClose={() => setRename(null)} onDone={(r) => {
        applyPatchTagResult(qc, rename.slug, r);
        refresh();
      }} />}
      <ConfirmDialog open={!!del} title={`Delete tag “${del?.slug}”?`} confirmLabel="Delete tag" danger busy={busy} onCancel={() => setDel(null)} onConfirm={remove}>
        <p>
          It will be removed from {plural(del?.count ?? 0, 'photo')} and from the vocabulary. This is permanent.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function RenameDialog({ tag, existing, onClose, onDone }: { tag: Tag; existing: Tag[]; onClose: () => void; onDone: (r: Awaited<ReturnType<typeof endpoints.patchTag>>) => void }) {
  const toast = useToast();
  const [value, setValue] = useState(tag.slug);
  const [busy, setBusy] = useState(false);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const target = slugify(value);
  const into = target !== tag.slug ? existing.find((t) => t.slug === target) : undefined;

  const go = async () => {
    setBusy(true);
    try {
      const r = await endpoints.patchTag(tag.slug, { slug: target });
      toast(r.merged ? `Merged “${tag.slug}” into “${target}”` : `Renamed to “${target}”`);
      onDone(r);
      onClose();
    } catch (e) {
      toast(errorMessage(e), 'error');
      setBusy(false);
      setConfirmMerge(false);
    }
  };

  return (
    <>
      <Dialog.Root open={!confirmMerge} onOpenChange={(o) => !o && !busy && onClose()}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/70" />
          <Dialog.Content className="rise fixed left-1/2 top-1/4 z-50 w-[min(92vw,26rem)] -translate-x-1/2 rounded-lg border border-line bg-surface p-5">
            <Dialog.Title className="text-base font-semibold">Rename “{tag.slug}”</Dialog.Title>
            <Dialog.Description className="mt-1 text-[12px] text-mute">Type an existing tag to merge into it.</Dialog.Description>
            <form
              className="mt-3 space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                into ? setConfirmMerge(true) : void go();
              }}
            >
              <input aria-label="New name" className="w-full" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
              {into && (
                <p className="rounded border border-warn/50 bg-warn/10 p-2 text-[12px] text-warn">“{target}” already exists. This will merge the two tags.</p>
              )}
              <div className="flex justify-end gap-2">
                <Button onClick={onClose}>Cancel</Button>
                <Button type="submit" variant={into ? 'danger' : 'primary'} disabled={busy || !target || target === tag.slug}>
                  {into ? 'Merge…' : 'Rename'}
                </Button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <ConfirmDialog open={confirmMerge} title={`Merge “${tag.slug}” into “${target}”?`} confirmLabel="Merge tags" danger busy={busy} onCancel={() => setConfirmMerge(false)} onConfirm={go}>
        <p>
          {plural(tag.count, 'photo')} tagged “{tag.slug}” will be re-tagged “{target}” (photos already carrying both keep one). “{tag.slug}” is removed. “{target}” keeps its own group. This cannot be undone.
        </p>
      </ConfirmDialog>
    </>
  );
}
