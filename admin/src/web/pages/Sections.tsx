import { DndContext, KeyboardSensor, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import * as Dialog from '@radix-ui/react-dialog';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { Section } from '../../shared/api';
import { endpoints } from '../api';
import { reorder } from '../components/SortableGrid';
import { Button, ConfirmDialog, Empty, LoadError, PageHeader, Spinner, errorMessage, useToast } from '../components/ui';
import { plural, slugify } from '../lib/text';
import { invalidateContent, putSection, removeSection, reorderSectionsInCache, useSections } from '../queries';

export default function Sections() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useSections();
  const [order, setOrder] = useState<string[] | null>(null);
  const [edit, setEdit] = useState<Section | null>(null);
  const [del, setDel] = useState<Section | null>(null);
  const [busy, setBusy] = useState(false);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  useEffect(() => setOrder(null), [q.data]);

  const server = q.data ?? [];
  const byId = new Map(server.map((s) => [s.id, s]));
  const list = (order ?? server.map((s) => s.id)).map((id) => byId.get(id)).filter((s): s is Section => !!s);

  const reordering = useRef(false);
  const onDragEnd = async (e: DragEndEvent) => {
    if (!e.over || reordering.current) return; // one reorder in flight at a time
    const ids = reorder(list.map((s) => s.id), String(e.active.id), String(e.over.id));
    if (ids.join() === list.map((s) => s.id).join()) return;
    reordering.current = true;
    setOrder(ids);
    try {
      await endpoints.reorderSections(ids);
      reorderSectionsInCache(qc, ids); // the list is already in the new order; the refetch only confirms it
      toast('Section order saved');
    } catch (err) {
      setOrder(null); // drop the optimistic order ourselves: a refetch may return identical data (same reference) or be slow
      toast(`Order not saved: ${errorMessage(err)}`, 'error');
    } finally {
      reordering.current = false;
    }
    invalidateContent(qc, { sections: true });
  };

  const remove = async () => {
    if (!del) return;
    setBusy(true);
    try {
      await endpoints.deleteSection(del.id);
      removeSection(qc, del.id);
      toast(`Section “${del.title}” deleted`);
      setDel(null);
      invalidateContent(qc, { sections: true });
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl p-4">
      <PageHeader title="Sections" />
      <CreateSection />
      {q.isError && !q.data ? (
        <LoadError error={q.error} onRetry={() => void q.refetch()} />
      ) : q.isPending ? (
        <Spinner />
      ) : list.length === 0 ? (
        <Empty>No sections yet.</Empty>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={list.map((s) => s.id)} strategy={verticalListSortingStrategy}>
            <ul className="mt-4 divide-y divide-line rounded-lg border border-line">
              {list.map((s) => (
                <Row key={s.id} s={s} onEdit={() => setEdit(s)} onDelete={() => setDel(s)} />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      )}
      <p className="mt-2 text-[12px] text-mute">Drag a row (or focus it and press space, then arrow keys) to change the order on the site.</p>
      {edit && <EditSection s={edit} onClose={() => setEdit(null)} />}
      <ConfirmDialog open={!!del} title={`Delete “${del?.title}”?`} confirmLabel="Delete section" danger busy={busy} onCancel={() => setDel(null)} onConfirm={remove}>
        <p>The empty section will be removed.</p>
      </ConfirmDialog>
    </div>
  );
}

function Row({ s, onEdit, onDelete }: { s: Section; onEdit: () => void; onDelete: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: s.id });
  const blocked = s.photoCount > 0;
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={`flex items-center gap-3 bg-surface px-3 py-2.5 ${isDragging ? 'relative z-10 shadow-xl' : ''}`}>
      <button type="button" {...attributes} {...listeners} aria-label={`Reorder ${s.title}`} className="cursor-grab rounded px-1.5 py-1 text-mute hover:bg-raised">
        ⠿
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="font-semibold">{s.title}</span>
          <span className="text-[12px] text-mute">{s.id} · {plural(s.photoCount, 'photo')}</span>
        </div>
        {s.description && <p className="truncate text-[12px] text-mute">{s.description}</p>}
      </div>
      <Button variant="quiet" onClick={onEdit}>
        Edit
      </Button>
      <span className="flex flex-col items-end">
        <Button variant="danger" disabled={blocked} onClick={onDelete} aria-describedby={blocked ? `why-${s.id}` : undefined}>
          Delete
        </Button>
        {blocked && (
          <span id={`why-${s.id}`} className="mt-0.5 text-[11px] text-mute">
            Move its {plural(s.photoCount, 'photo')} first
          </span>
        )}
      </span>
    </li>
  );
}

function CreateSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const id = slugTouched ? slug : slugify(title);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      putSection(qc, await endpoints.createSection({ id, title, description }));
      toast(`Section “${title}” created`);
      setTitle('');
      setSlug('');
      setSlugTouched(false);
      setDescription('');
      invalidateContent(qc, { sections: true });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="grid gap-2 rounded-lg border border-line p-3 sm:grid-cols-[1fr_1fr_auto]" aria-label="New section">
      <input aria-label="New section title" placeholder="New section title" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={100} />
      <input aria-label="New section slug" placeholder="slug" value={id} onChange={(e) => (setSlugTouched(true), setSlug(e.target.value))} required pattern="[a-z0-9]+(-[a-z0-9]+)*" title="lowercase letters, digits, single hyphens" />
      <Button type="submit" variant="primary" disabled={busy || !title.trim() || !id}>
        {busy && <Spinner />}Add section
      </Button>
      <input className="sm:col-span-3" aria-label="New section description" placeholder="Description (optional)" value={description} onChange={(e) => setDescription(e.target.value)} />
    </form>
  );
}

function EditSection({ s, onClose }: { s: Section; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [title, setTitle] = useState(s.title);
  const [description, setDescription] = useState(s.description ?? '');
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      putSection(qc, await endpoints.patchSection(s.id, { title, description }));
      toast('Section saved');
      invalidateContent(qc, { sections: true });
      onClose();
    } catch (err) {
      toast(errorMessage(err), 'error');
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open onOpenChange={(o) => !o && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/70" />
        <Dialog.Content className="rise fixed left-1/2 top-1/4 z-50 w-[min(92vw,28rem)] -translate-x-1/2 rounded-lg border border-line bg-surface p-5">
          <Dialog.Title className="text-base font-semibold">Edit section</Dialog.Title>
          <Dialog.Description className="mt-1 text-[12px] text-mute">Slug: {s.id} (cannot be changed)</Dialog.Description>
          <form onSubmit={save} className="mt-3 space-y-3">
            <input aria-label="Title" className="w-full" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={100} />
            <textarea aria-label="Description" rows={3} className="w-full" value={description} onChange={(e) => setDescription(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={busy || !title.trim()}>
                {busy && <Spinner />}Save
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
