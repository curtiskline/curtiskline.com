import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { Photo } from '../../shared/api';
import { BulkAlt } from '../components/BulkAlt';
import { BulkBar } from '../components/BulkBar';
import { PhotoEditor } from '../components/PhotoEditor';
import { Thumb } from '../components/Thumb';
import { Badge, Button, Empty, LoadError, Spinner } from '../components/ui';
import { plural } from '../lib/text';
import { usePhotos, useSections, useTags } from '../queries';

export interface LibraryFilters {
  q: string;
  section: string;
  tags: string[];
  missingAlt: boolean;
  featured: boolean;
  ids: string[] | null;
}

export function filterPhotos(photos: Photo[], f: LibraryFilters): Photo[] {
  const q = f.q.trim().toLowerCase();
  const idSet = f.ids ? new Set(f.ids) : null;
  return photos.filter((p) => {
    if (idSet && !idSet.has(p.id)) return false;
    if (f.section && p.section !== f.section) return false;
    if (f.missingAlt && p.alt.trim() !== '') return false;
    if (f.featured && !p.featured) return false;
    if (f.tags.length && !f.tags.every((t) => p.tags.includes(t))) return false;
    if (q && ![p.id, p.title, p.caption, p.alt, ...p.tags].some((s) => s?.toLowerCase().includes(q))) return false;
    return true;
  });
}

export function Library() {
  const [sp, setSp] = useSearchParams();
  const photos = usePhotos();
  const sections = useSections();
  const tags = useTags();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectMode, setSelectMode] = useState(false);
  const [bulkAlt, setBulkAlt] = useState(false);
  const anchor = useRef<string | null>(null);

  const filters: LibraryFilters = {
    q: sp.get('q') ?? '',
    section: sp.get('section') ?? '',
    tags: (sp.get('tags') ?? '').split(',').filter(Boolean),
    missingAlt: sp.get('missingAlt') === '1',
    featured: sp.get('featured') === '1',
    ids: sp.get('ids') ? sp.get('ids')!.split(',') : null,
  };
  const openId = sp.get('photo');

  const update = (patch: Record<string, string | null>, replace = true) =>
    setSp(
      (cur) => {
        const n = new URLSearchParams(cur);
        for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k);
        return n;
      },
      { replace },
    );

  const all = photos.data ?? [];
  const list = useMemo(() => filterPhotos(all, filters), [all, sp]); // eslint-disable-line react-hooks/exhaustive-deps
  const missingAltInList = list.filter((p) => p.alt.trim() === '');
  const totalMissing = all.filter((p) => p.alt.trim() === '').length;
  const vocab = (tags.data ?? []).filter((t) => !t.isYear);
  const years = (tags.data ?? []).filter((t) => t.isYear);

  const openIndex = openId ? list.findIndex((p) => p.id === openId) : -1;
  const openPhoto = openId ? all.find((p) => p.id === openId) : undefined;
  // Remember the open photo's neighbours while it is in the list: saving alt under "missing alt" drops it from the list,
  // and Previous/Next must keep working from where it was.
  const nav = useRef<{ id: string; index: number; prev?: string; next?: string }>({ id: '', index: 0 });
  if (openId && openIndex >= 0) nav.current = { id: openId, index: openIndex, prev: list[openIndex - 1]?.id, next: list[openIndex + 1]?.id };
  const detached = !!openPhoto && openIndex < 0 && nav.current.id === openId;
  const prevId = openIndex >= 0 ? list[openIndex - 1]?.id : detached ? nav.current.prev : undefined;
  const nextId = openIndex >= 0 ? list[openIndex + 1]?.id : detached ? nav.current.next : undefined;
  // Unsaved-edit prompts for all of this come from <NavGuard/> (router blocker), so navigating is just navigating.
  const go = (id: string | null) => update({ photo: id }, false);

  const onCardClick = (e: React.MouseEvent, p: Photo) => {
    const toggle = () =>
      setSelected((s) => {
        const n = new Set(s);
        n.has(p.id) ? n.delete(p.id) : n.add(p.id);
        return n;
      });
    if (e.shiftKey && anchor.current) {
      const a = list.findIndex((x) => x.id === anchor.current);
      const b = list.findIndex((x) => x.id === p.id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSelected((s) => new Set([...s, ...list.slice(lo, hi + 1).map((x) => x.id)]));
        return;
      }
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey || selectMode || selectedPhotos.length > 0) {
      anchor.current = p.id;
      toggle();
      return;
    }
    go(p.id);
  };

  // Selection only ever means photos that still exist; deleted ids are pruned so the bar never shows "0 selected" or sends empty id lists.
  useEffect(() => {
    if (!photos.data) return;
    const exist = new Set(photos.data.map((p) => p.id));
    setSelected((s) => (s.size && [...s].some((id) => !exist.has(id)) ? new Set([...s].filter((id) => exist.has(id))) : s));
  }, [photos.data]);
  const selectedPhotos = all.filter((p) => selected.has(p.id));
  const visibleIds = new Set(list.map((p) => p.id));
  const hiddenSelected = selectedPhotos.filter((p) => !visibleIds.has(p.id)).length;
  const active = filters.q || filters.section || filters.tags.length || filters.missingAlt || filters.featured || filters.ids;
  const clear = () => setSp({}, { replace: true });

  if (photos.isPending) return <div className="p-10"><Spinner /></div>;
  if (photos.isError && !photos.data) return <LoadError error={photos.error} onRetry={() => void photos.refetch()} />;

  return (
    <div className="flex items-start">
      <section className="min-w-0 flex-1 p-4" aria-label="Photo library">
        <div className="mb-3 flex flex-wrap items-center gap-2" role="search">
          <input type="search" maxLength={100} aria-label="Search photos" placeholder="Search title, alt, tags…" className="w-full sm:w-64" value={filters.q} onChange={(e) => update({ q: e.target.value || null })} />
          <select aria-label="Filter by section" value={filters.section} onChange={(e) => update({ section: e.target.value || null })}>
            <option value="">All sections</option>
            {(sections.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.title} ({s.photoCount})
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by tag"
            value=""
            onChange={(e) => e.target.value && update({ tags: [...new Set([...filters.tags, e.target.value])].join(',') })}
          >
            <option value="">+ Tag filter</option>
            {vocab.map((t) => (
              <option key={t.slug} value={t.slug}>
                {t.slug} ({t.count})
              </option>
            ))}
            {years.length > 0 && (
              <optgroup label="Years">
                {years.map((t) => (
                  <option key={t.slug} value={t.slug}>
                    {t.slug} ({t.count})
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <Toggle on={filters.missingAlt} onClick={() => update({ missingAlt: filters.missingAlt ? null : '1' })}>
            Missing alt{totalMissing ? ` (${totalMissing})` : ''}
          </Toggle>
          <Toggle on={filters.featured} onClick={() => update({ featured: filters.featured ? null : '1' })}>
            Featured
          </Toggle>
          <Toggle on={selectMode} onClick={() => setSelectMode((m) => !m)}>
            Select
          </Toggle>
          {active && (
            <Button variant="quiet" onClick={clear}>
              Clear filters
            </Button>
          )}
        </div>

        {(filters.tags.length > 0 || filters.ids) && (
          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            {filters.tags.map((t) => (
              <button key={t} type="button" className="rounded bg-raised px-2 py-0.5 text-[12px] hover:bg-line" aria-label={`Remove tag filter ${t}`} onClick={() => update({ tags: filters.tags.filter((x) => x !== t).join(',') || null })}>
                {t} ×
              </button>
            ))}
            {filters.ids && (
              <button type="button" className="rounded bg-raised px-2 py-0.5 text-[12px] hover:bg-line" onClick={() => update({ ids: null })}>
                Only {plural(filters.ids.length, 'selected photo')} ×
              </button>
            )}
          </div>
        )}

        <div className="mb-3 flex items-center gap-3 text-[12px] text-mute" aria-live="polite">
          <span>
            {list.length === all.length ? plural(all.length, 'photo') : `${list.length} of ${all.length} photos`}
          </span>
          {filters.missingAlt && missingAltInList.length > 0 && (
            <Button variant="primary" onClick={() => setBulkAlt(true)}>
              ✦ Suggest alt text for {missingAltInList.length}
            </Button>
          )}
        </div>

        {list.length === 0 ? (
          <Empty>{all.length === 0 ? 'No photos yet. Upload some to get started.' : 'No photos match these filters.'}</Empty>
        ) : (
          <ul className={`grid gap-2 ${openPhoto ? 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6'}`}>
            {list.map((p) => {
              const sel = selected.has(p.id);
              const noAlt = p.alt.trim() === '';
              return (
                <li key={p.id} className="group relative">
                  <button
                    type="button"
                    onClick={(e) => onCardClick(e, p)}
                    aria-pressed={sel || undefined}
                    aria-label={`${noAlt ? 'No alt text. ' : ''}${p.title || p.id}`}
                    className={`block w-full overflow-hidden rounded-md text-left outline-offset-2 ${sel ? 'ring-2 ring-accent' : p.id === openId ? 'ring-2 ring-ink' : ''}`}
                  >
                    <Thumb photo={p} className="transition-transform duration-200 group-hover:scale-[1.02]" />
                  </button>
                  <div className="pointer-events-none absolute left-1.5 top-1.5 flex gap-1">
                    {noAlt && <Badge tone="warn">No alt</Badge>}
                    {p.featured && <Badge tone="accent">★</Badge>}
                  </div>
                  <label className={`absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded bg-black/60 ${selectMode || sel || selectedPhotos.length ? 'flex' : 'hidden group-hover:grid group-focus-within:grid'}`}>
                    <span className="sr-only">Select {p.title || p.id}</span>
                    <input
                      type="checkbox"
                      checked={sel}
                      onChange={() => {
                        anchor.current = p.id;
                        setSelected((s) => {
                          const n = new Set(s);
                          n.has(p.id) ? n.delete(p.id) : n.add(p.id);
                          return n;
                        });
                      }}
                    />
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        {selectedPhotos.length > 0 && <div className="h-20" />}
      </section>

      {openPhoto && (
        <div className="fixed inset-0 z-40 lg:sticky lg:inset-auto lg:top-[5.5rem] lg:z-0 lg:h-[calc(100vh-5.5rem)] lg:w-[460px] lg:shrink-0 lg:border-l lg:border-line">
          <PhotoEditor
            key={openPhoto.id}
            photo={openPhoto}
            position={(openIndex >= 0 ? openIndex : nav.current.index) + 1}
            total={list.length}
            detached={detached}
            onPrev={prevId ? () => go(prevId) : undefined}
            onNext={nextId ? () => go(nextId) : undefined}
            onClose={() => go(null)}
          />
        </div>
      )}

      {selectedPhotos.length > 0 && <BulkBar selected={selectedPhotos} hidden={hiddenSelected} photos={all} sections={sections.data ?? []} tags={tags.data ?? []} onClear={() => setSelected(new Set())} />}
      {bulkAlt && <BulkAlt photos={missingAltInList} onClose={() => setBulkAlt(false)} />}
    </div>
  );
}

function Toggle({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={`rounded-md border px-3 py-1.5 text-[13px] font-semibold transition-colors ${on ? 'border-accent bg-accent/15 text-accent' : 'border-line text-mute hover:text-ink'}`}>
      {children}
    </button>
  );
}
