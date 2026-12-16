import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MAX_ALT, type Photo, type PatchPhotoBody, type SuggestResponse } from '../../shared/api';
import { ApiRequestError, endpoints } from '../api';
import { isoToLocalInput, localInputToIso } from '../lib/text';
import { createTagAndInvalidate, invalidateContent, putPhoto, removePhotos, useSections, useTags } from '../queries';
import { Field } from './Field';
import { TagInput } from './TagInput';
import { Thumb } from './Thumb';
import { Button, ConfirmDialog, Spinner, errorMessage, unguarded, useDirtyGuard, useToast } from './ui';

interface Form {
  alt: string;
  title: string;
  caption: string;
  date: string;
  section: string;
  tags: string[];
  featured: boolean;
  camera: string;
  lens: string;
}

export const formOf = (p: Photo): Form => ({
  alt: p.alt,
  title: p.title ?? '',
  caption: p.caption ?? '',
  date: isoToLocalInput(p.date),
  section: p.section,
  tags: p.tags,
  featured: p.featured,
  camera: p.camera ?? '',
  lens: p.lens ?? '',
});

/** Only the fields that differ from the saved photo, shaped for PATCH. */
export function diffForm(orig: Form, f: Form): PatchPhotoBody {
  const out: PatchPhotoBody = {};
  if (f.alt !== orig.alt) out.alt = f.alt;
  if (f.title !== orig.title) out.title = f.title;
  if (f.caption !== orig.caption) out.caption = f.caption;
  if (f.date !== orig.date) out.date = localInputToIso(f.date);
  if (f.section !== orig.section) out.section = f.section;
  if (f.tags.join('|') !== orig.tags.join('|')) out.tags = f.tags;
  if (f.featured !== orig.featured) out.featured = f.featured;
  if (f.camera !== orig.camera) out.camera = f.camera;
  if (f.lens !== orig.lens) out.lens = f.lens;
  return out;
}

const sameField = <K extends keyof Form>(k: K, a: Form[K], b: Form[K]) => (k === 'tags' ? (a as string[]).join('|') === (b as string[]).join('|') : a === b);

/**
 * Three-way merge when the server copy of the photo changes under an open form: fields the user has touched (differ from the
 * previous server value) keep the user's value; untouched fields take the new server value.
 */
export function rebaseForm(prevServer: Form, nextServer: Form, current: Form, sent?: Form): Form {
  const out = { ...nextServer } as Record<string, unknown>;
  for (const k of Object.keys(current) as (keyof Form)[]) {
    // Untouched = still the old server value, or exactly what we just sent (the server may have normalised it, e.g. trimmed).
    const touched = !sameField(k, current[k], prevServer[k]) && !(sent && sameField(k, current[k], sent[k]));
    if (touched) out[k] = current[k];
  }
  return out as unknown as Form;
}

/** What "Accept all" applies: only non-empty suggested alt/title, and tags only when there are new ones. */
export function applySuggestion(f: Form, s: SuggestResponse): Form {
  const next = { ...f };
  if (s.alt.trim()) next.alt = s.alt.trim();
  if (s.title.trim()) next.title = s.title.trim();
  const added = s.tags.filter((t) => !f.tags.includes(t));
  if (added.length) next.tags = [...new Set([...f.tags, ...added])].sort();
  return next;
}

const inputCls = 'w-full text-[13px]';

export function suggestErrorText(e: unknown): string {
  if (e instanceof ApiRequestError) {
    if (e.status === 503) return 'AI suggestions are not set up: the API key is not configured on the server.';
    if (e.status === 502) return `The AI service failed: ${e.message}. Try again in a moment.`;
  }
  return errorMessage(e);
}

export function PhotoEditor({ photo, position, total, detached, onPrev, onNext, onClose }: { photo: Photo; position: number; total: number; /** The photo no longer matches the list filters (e.g. alt was just saved under "missing alt"). */ detached?: boolean; onPrev?: () => void; onNext?: () => void; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const sections = useSections();
  const tags = useTags();
  const orig = useMemo(() => formOf(photo), [photo]);
  const [form, setForm] = useState<Form>(orig);
  const [suggestion, setSuggestion] = useState<SuggestResponse | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const panelRef = useRef<HTMLElement>(null);

  // Library keys this component by photo id, so one instance only ever edits one photo. `mounted` stops late responses from acting after it is gone.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    panelRef.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);

  // The server copy changed under us (a bulk op, BulkAlt, or our own save resolving): rebase instead of overwriting what the user typed.
  const baseRef = useRef(orig);
  const sentRef = useRef<Form | undefined>(undefined);
  useEffect(() => {
    if (baseRef.current === orig) return;
    const prev = baseRef.current;
    baseRef.current = orig;
    setForm((f) => rebaseForm(prev, orig, f, sentRef.current));
  }, [orig]);

  const patch = useMemo(() => diffForm(orig, form), [orig, form]);
  const dirty = Object.keys(patch).length > 0;
  useDirtyGuard(dirty);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));

  const [advance, setAdvance] = useState(false);
  const photoId = photo.id;
  const save = useMutation({
    mutationFn: () => endpoints.patchPhoto(photoId, patch),
    onSuccess: (saved) => {
      // Write the server's copy straight into the cache (rebase + "Save & next" key off it), then reconcile counts in the background.
      putPhoto(qc, saved);
      invalidateContent(qc);
      toast('Saved');
    },
    onError: (e) => {
      setAdvance(false);
      toast(`Not saved: ${errorMessage(e)}`, 'error');
    },
  });
  const del = useMutation({
    mutationFn: () => endpoints.deletePhoto(photoId),
    onSuccess: () => {
      removePhotos(qc, [photoId]);
      toast('Photo deleted');
      if (mounted.current) {
        setConfirmDelete(false);
        // The photo is gone: moving on must not ask "discard changes?" about edits to it.
        unguarded((onNext ?? onPrev ?? onClose) as () => void);
      }
      invalidateContent(qc);
    },
    onError: (e) => toast(errorMessage(e), 'error'),
  });
  const suggest = useMutation({
    mutationFn: () => endpoints.suggest(photoId),
    onSuccess: (s) => {
      if (mounted.current) setSuggestion(s);
    },
  });

  // "Save & next": move on once the save has landed and the form is clean again (navigating earlier would trip the unsaved guard).
  useEffect(() => {
    if (advance && !dirty && !save.isPending) {
      setAdvance(false);
      onNext?.();
    }
  }, [advance, dirty, save.isPending, onNext]);

  const saveRef = useRef((_next = false) => {});
  saveRef.current = (next = false) => {
    if (save.isPending) return;
    if (!dirty) return void (next && onNext?.());
    if (next) setAdvance(true);
    sentRef.current = form;
    save.mutate();
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRef.current();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        saveRef.current(true);
        return;
      }
      // A dialog (delete confirm, nav guard, ...) owns the keyboard: arrows/Escape must not move the editor underneath it.
      if (document.querySelector('[role=dialog], [role=alertdialog]')) return;
      const t = e.target as HTMLElement;
      const typing = t.matches?.('input, textarea, select, [contenteditable]');
      if (e.key === 'Escape' && !typing) onClose();
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === 'ArrowLeft') onPrev?.();
        if (e.key === 'ArrowRight') onNext?.();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onPrev, onNext, onClose]);

  const vocab = useMemo(() => (tags.data ?? []).filter((t) => !t.isYear).map((t) => t.slug), [tags.data]);
  const missingAlt = form.alt.trim() === '';

  const addTags = (list: string[]) => set('tags', [...new Set([...form.tags, ...list])].sort());

  return (
    <aside ref={panelRef} tabIndex={-1} role="complementary" aria-label={`Edit photo ${photo.id}`} className="flex h-full flex-col bg-surface outline-none">
      <div className="flex items-center gap-1 border-b border-line px-3 py-2">
        <Button variant="quiet" onClick={onPrev} disabled={!onPrev} aria-label="Previous photo">
          ←
        </Button>
        <Button variant="quiet" onClick={onNext} disabled={!onNext} aria-label="Next photo">
          →
        </Button>
        <span className="text-[12px] text-mute" title={detached ? 'Saved. This photo no longer matches the current filters; Previous/Next still use its old neighbours.' : undefined}>
          {detached ? `${position} (left list)` : `${position} of ${total}`}
        </span>
        <span className="ml-auto flex items-center gap-2">
          {dirty && (
            <span className="flex items-center gap-1.5 text-[12px] text-warn" aria-live="polite">
              <span className="h-1.5 w-1.5 rounded-full bg-warn" /> Unsaved
            </span>
          )}
          <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => saveRef.current()} title="Save (Ctrl/Cmd+S)">
            {save.isPending && !advance && <Spinner />}Save
          </Button>
          {onNext && (
            <Button variant="ghost" disabled={!dirty || save.isPending} onClick={() => saveRef.current(true)} title="Save and open the next photo (Ctrl/Cmd+Enter)">
              {save.isPending && advance && <Spinner />}Save &amp; next
            </Button>
          )}
          <Button variant="quiet" onClick={onClose} aria-label="Close editor">
            ✕
          </Button>
        </span>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <Thumb photo={photo} big aspect="aspect-[3/2]" className="rounded-md" />
        <p className="truncate text-[11px] text-mute" title={photo.id}>
          {photo.id} · {photo.width}×{photo.height}
        </p>

        <Field
          label="Alt text"
          hint={
            <span className={form.alt.length > MAX_ALT * 0.9 ? 'text-warn' : ''}>
              {form.alt.length}/{MAX_ALT}
            </span>
          }
        >
          {(id) => (
            <>
              <textarea
                id={id}
                rows={3}
                maxLength={MAX_ALT}
                value={form.alt}
                aria-invalid={missingAlt}
                aria-describedby={`${id}-w`}
                onChange={(e) => set('alt', e.target.value)}
                className={`${inputCls} ${missingAlt ? 'border-warn' : ''}`}
              />
              {missingAlt && (
                <p id={`${id}-w`} className="mt-1 text-[12px] text-warn">
                  Alt text is required to publish.
                </p>
              )}
            </>
          )}
        </Field>

        <div>
          <Button onClick={() => suggest.mutate()} disabled={suggest.isPending}>
            {suggest.isPending ? <Spinner label="Asking the AI" /> : '✦'} Suggest with AI
          </Button>
          {suggest.isError && (
            <p role="alert" className="mt-2 rounded border border-danger/50 bg-danger/10 p-2 text-[12px] text-danger">
              {suggestErrorText(suggest.error)}
            </p>
          )}
          {suggestion && (
            <SuggestionPanel
              s={suggestion}
              form={form}
              onAlt={() => set('alt', suggestion.alt)}
              onTitle={() => set('title', suggestion.title)}
              onTags={() => addTags(suggestion.tags)}
              onAll={() => setForm((f) => applySuggestion(f, suggestion))}
              onDismiss={() => setSuggestion(null)}
            />
          )}
        </div>

        <Field label="Title">{(id) => <input id={id} className={inputCls} value={form.title} onChange={(e) => set('title', e.target.value)} />}</Field>
        <Field label="Caption">{(id) => <textarea id={id} rows={2} className={inputCls} value={form.caption} onChange={(e) => set('caption', e.target.value)} />}</Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Section">
            {(id) => (
              <select id={id} className={inputCls} value={form.section} onChange={(e) => set('section', e.target.value)}>
                {(sections.data ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
                {!sections.data?.some((s) => s.id === form.section) && <option value={form.section}>{form.section}</option>}
              </select>
            )}
          </Field>
          <Field label="Date taken">{(id) => <input id={id} type="datetime-local" className={inputCls} value={form.date} onChange={(e) => set('date', e.target.value)} />}</Field>
        </div>

        <TagInput
          value={form.tags}
          onChange={(t) => set('tags', t)}
          vocabulary={vocab}
          onCreate={async (slug) => {
            await createTagAndInvalidate(qc, slug);
            toast(`Tag “${slug}” created`);
          }}
        />

        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={form.featured} onChange={(e) => set('featured', e.target.checked)} />
          Featured on the homepage carousel
        </label>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Camera">{(id) => <input id={id} className={`${inputCls} text-mute`} value={form.camera} onChange={(e) => set('camera', e.target.value)} />}</Field>
          <Field label="Lens">{(id) => <input id={id} className={`${inputCls} text-mute`} value={form.lens} onChange={(e) => set('lens', e.target.value)} />}</Field>
        </div>

        <div className="border-t border-line pt-4">
          <Button variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete photo
          </Button>
        </div>
      </div>

      <ConfirmDialog open={confirmDelete} title="Delete this photo?" confirmLabel="Delete permanently" danger busy={del.isPending} onCancel={() => setConfirmDelete(false)} onConfirm={() => del.mutate()}>
        <div className="flex items-center gap-3">
          <Thumb photo={photo} aspect="aspect-[4/3]" className="w-24 shrink-0 rounded" />
          <p className="font-medium text-ink">{photo.title || photo.id}</p>
        </div>
        <p>1 photo will be deleted. This is permanent: it cannot be undone.</p>
      </ConfirmDialog>
    </aside>
  );
}

function SuggestionPanel({ s, form, onAlt, onTitle, onTags, onAll, onDismiss }: { s: SuggestResponse; form: Form; onAlt: () => void; onTitle: () => void; onTags: () => void; onAll: () => void; onDismiss: () => void }) {
  const newTags = s.tags.filter((t) => !form.tags.includes(t));
  const rows: { name: string; cur: string; sug: string; same: boolean; accept: () => void }[] = [
    { name: 'Alt text', cur: form.alt, sug: s.alt, same: s.alt === form.alt, accept: onAlt },
    { name: 'Title', cur: form.title, sug: s.title, same: s.title === form.title, accept: onTitle },
    { name: 'Tags', cur: form.tags.join(', '), sug: s.tags.join(', '), same: newTags.length === 0, accept: onTags },
  ];
  return (
    <div className="rise mt-3 space-y-3 rounded-md border border-accent/40 bg-bg p-3" aria-label="AI suggestions">
      {rows.map((r) => (
        <div key={r.name}>
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-mute">{r.name}</span>
            <Button variant="quiet" className="!py-0.5" disabled={r.same || !r.sug} onClick={r.accept} aria-label={`Accept suggested ${r.name.toLowerCase()}`}>
              {r.same ? 'Same' : 'Accept'}
            </Button>
          </div>
          <p className="mt-0.5 text-[12px] text-mute line-through decoration-line">{r.cur || '(empty)'}</p>
          <p className="text-[13px] text-accent">{r.sug || '(none)'}</p>
        </div>
      ))}
      <div className="flex gap-2">
        <Button variant="primary" onClick={onAll}>
          Accept all
        </Button>
        <Button variant="quiet" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
      <p className="text-[11px] text-mute">Accepting fills the form only. Nothing is saved until you press Save.</p>
    </div>
  );
}
