import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { MAX_UPLOAD_BYTES } from '../../shared/api';
import { ApiRequestError, endpoints } from '../api';
import { Field } from '../components/Field';
import { TagInput } from '../components/TagInput';
import { Button, PageHeader, Spinner, errorMessage, useDirtyGuard } from '../components/ui';
import { isLikelyImage, processImage } from '../lib/uploadPipeline';
import { plural } from '../lib/text';
import { scheduleInvalidateContent, useSections, useTags } from '../queries';

type Status = 'queued' | 'processing' | 'uploading' | 'done' | 'duplicate' | 'error';
interface Row {
  key: number;
  file: File;
  status: Status;
  error?: string;
  photoId?: string;
  /** Target section and batch tags are captured when the file is added, so changing the form mid-batch never re-targets queued files. */
  section: string;
  tags: string[];
}
const CONCURRENCY = 2;
const LABEL: Record<Status, string> = { queued: 'Queued', processing: 'Processing', uploading: 'Uploading', done: 'Done', duplicate: 'Already in library', error: 'Failed' };

export default function Upload() {
  const qc = useQueryClient();
  const sections = useSections();
  const tags = useTags();
  const [rows, setRows] = useState<Row[]>([]);
  const [section, setSection] = useState('');
  const [batchTags, setBatchTags] = useState<string[]>([]);
  const [over, setOver] = useState(false);
  const nextKey = useRef(1);
  const started = useRef(new Set<number>());
  const effectiveSection = section || sections.data?.[0]?.id || '';
  const input = useRef<HTMLInputElement>(null);

  const patch = useCallback((key: number, p: Partial<Row>) => setRows((l) => l.map((r) => (r.key === key ? { ...r, ...p } : r))), []);

  const runRow = useCallback(
    async (row: Row) => {
      patch(row.key, { status: 'processing', error: undefined });
      try {
        const img = await processImage(row.file);
        if (img.blob.size > MAX_UPLOAD_BYTES) throw new Error('Still over 25 MB after resizing');
        patch(row.key, { status: 'uploading' });
        const bt = row.tags;
        const photo = await endpoints.upload(img.blob, img.filename, {
          filename: img.filename,
          section: row.section,
          color: img.color,
          ...(img.date ? { date: img.date } : {}),
          ...(img.camera ? { camera: img.camera } : {}),
          ...(img.lens ? { lens: img.lens } : {}),
          ...(bt.length ? { tags: bt } : {}),
        });
        patch(row.key, { status: 'done', photoId: photo.id });
      } catch (e) {
        // Only code "duplicate" means the same content is already stored; other 409s (e.g. "conflict") are transient and retryable.
        if (e instanceof ApiRequestError && e.status === 409 && e.code === 'duplicate') patch(row.key, { status: 'duplicate', error: 'This photo is already in the library.' });
        else patch(row.key, { status: 'error', error: errorMessage(e) });
      }
      // Outside any effect, so it still runs if the user has navigated away from this page meanwhile.
      scheduleInvalidateContent(qc);
    },
    [patch, qc],
  );

  // Pump: keep up to CONCURRENCY rows in flight.
  useEffect(() => {
    const active = rows.filter((r) => r.status === 'processing' || r.status === 'uploading').length;
    let slots = CONCURRENCY - active;
    for (const r of rows) {
      if (slots <= 0) break;
      if (r.status === 'queued' && !started.current.has(r.key)) {
        started.current.add(r.key);
        slots--;
        void runRow(r);
      }
    }
  }, [rows, runRow]);

  const busy = rows.some((r) => r.status === 'queued' || r.status === 'processing' || r.status === 'uploading');
  // Decision: the queue lives in this page. Leaving cancels files that have not started yet; in-flight ones finish. The prompt says so.
  useDirtyGuard(busy, 'Uploads are still running. If you leave, files that have not started yet are cancelled (the ones already uploading will finish).');

  const add = (files: FileList | File[]) => {
    if (!effectiveSection) return; // no target section yet: refuse rather than upload with section ""
    const list = Array.from(files);
    setRows((l) => [
      ...l,
      ...list.map((file): Row => {
        const key = nextKey.current++;
        const base = { key, file, section: effectiveSection, tags: batchTags };
        if (!isLikelyImage(file)) return { ...base, status: 'error', error: 'Not a supported image type (use JPEG, PNG, WebP or HEIC).' };
        return { ...base, status: 'queued' };
      }),
    ]);
  };
  const retry = (r: Row) => {
    started.current.delete(r.key);
    patch(r.key, { status: 'queued', error: undefined });
  };

  const done = rows.filter((r) => r.status === 'done');
  const ids = done.map((r) => r.photoId!).join(',');
  const vocab = (tags.data ?? []).filter((t) => !t.isYear).map((t) => t.slug);

  return (
    <div className="mx-auto max-w-3xl p-4">
      <PageHeader title="Upload" />
      <div className="mb-4 grid gap-4 sm:grid-cols-2">
        <Field label="Section">
          {(id) => (
            <select id={id} className="w-full" value={effectiveSection} onChange={(e) => setSection(e.target.value)}>
              {(sections.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          )}
        </Field>
        <TagInput label="Tags for every photo in this batch (optional)" value={batchTags} onChange={setBatchTags} vocabulary={vocab} />
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(!!effectiveSection);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          add(e.dataTransfer.files);
        }}
        className={`grid place-items-center rounded-lg border-2 border-dashed px-4 py-14 text-center transition-colors ${over ? 'border-accent bg-accent/10' : 'border-line'}`}
      >
        <p className="text-base font-medium">{effectiveSection ? 'Drop photos here' : 'Loading sections…'}</p>
        <p className="mt-1 text-[12px] text-mute">JPEG, PNG, WebP or HEIC. Resized to 4000 px and stripped of location data in your browser before upload.</p>
        <input ref={input} type="file" multiple accept="image/*,.heic,.heif" className="sr-only" aria-label="Choose photos" onChange={(e) => e.target.files && (add(e.target.files), (e.target.value = ''))} />
        <Button className="mt-4" variant="primary" disabled={!effectiveSection} onClick={() => input.current?.click()}>
          Choose files
        </Button>
      </div>

      {rows.length > 0 && (
        <>
          <ul className="mt-5 divide-y divide-line rounded-lg border border-line" aria-label="Upload progress">
            {rows.map((r) => (
              <li key={r.key} className="flex items-center gap-3 px-3 py-2">
                <span className="min-w-0 flex-1 truncate">{r.file.name}</span>
                <span className={`flex items-center gap-1.5 text-[12px] ${r.status === 'error' ? 'text-danger' : r.status === 'done' ? 'text-accent' : r.status === 'duplicate' ? 'text-warn' : 'text-mute'}`}>
                  {(r.status === 'processing' || r.status === 'uploading') && <Spinner label={LABEL[r.status]} />}
                  {LABEL[r.status]}
                </span>
                {r.error && <span className="hidden max-w-[40%] truncate text-[12px] text-mute sm:inline" title={r.error}>{r.error}</span>}
                {r.status === 'error' && (
                  <Button variant="ghost" onClick={() => retry(r)} className="!py-0.5">
                    Retry
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-center gap-3" aria-live="polite">
            <span className="text-mute">
              {plural(done.length, 'photo')} uploaded{busy ? '…' : ''}
            </span>
            {!busy && done.length > 0 && (
              <>
                <Link className="rounded-md bg-accent px-3 py-1.5 text-[13px] font-semibold text-accent-ink" to={`/?ids=${ids}`}>
                  Review these photos
                </Link>
                <Link className="text-accent underline underline-offset-2" to={`/?ids=${ids}&missingAlt=1`}>
                  Only those missing alt
                </Link>
              </>
            )}
            {!busy && (
              <Button variant="quiet" onClick={() => setRows([])}>
                Clear list
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
