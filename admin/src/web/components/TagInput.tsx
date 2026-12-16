import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { isYearTag, slugify } from '../lib/text';

export interface TagInputProps {
  value: string[];
  onChange: (next: string[]) => void;
  /** Vocabulary slugs (years are always accepted in addition). */
  vocabulary: string[];
  /** When provided, a typed slug that is not in the vocabulary offers "Create tag". Must resolve once the tag exists. */
  onCreate?: (slug: string) => Promise<void>;
  label?: string;
  disabled?: boolean;
}

type Option = { kind: 'existing' | 'create' | 'year'; slug: string };

/** Autocomplete chips limited to the controlled vocabulary + 4-digit years, with an inline create affordance. */
export function TagInput({ value, onChange, vocabulary, onCreate, label = 'Tags', disabled }: TagInputProps) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const refocus = useRef(false);
  // The input is disabled while a tag is being created; focus can only return once it is enabled again.
  useEffect(() => {
    if (!busy && refocus.current) {
      refocus.current = false;
      inputRef.current?.focus();
    }
  }, [busy]);

  const options = useMemo<Option[]>(() => {
    const q = slugify(text);
    const taken = new Set(value);
    if (!q) return [];
    const out: Option[] = [];
    if (isYearTag(q) && !taken.has(q)) out.push({ kind: 'year', slug: q });
    const matches = vocabulary.filter((s) => !taken.has(s) && s.includes(q));
    matches.sort((a, b) => Number(b.startsWith(q)) - Number(a.startsWith(q)) || a.localeCompare(b));
    out.push(...matches.slice(0, 8).map((slug) => ({ kind: 'existing' as const, slug })));
    if (onCreate && !isYearTag(q) && !vocabulary.includes(q) && !taken.has(q)) out.push({ kind: 'create', slug: q });
    return out;
  }, [text, value, vocabulary, onCreate]);

  const add = async (o: Option) => {
    setError(null);
    if (o.kind === 'create') {
      if (!onCreate) return;
      setBusy(true);
      try {
        await onCreate(o.slug);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not create tag');
        refocus.current = true;
        setBusy(false);
        return;
      }
      refocus.current = true;
      setBusy(false);
    }
    onChange([...value, o.slug].sort());
    setText('');
    setActive(0);
    if (o.kind !== 'create') inputRef.current?.focus();
  };

  const remove = (slug: string) => onChange(value.filter((t) => t !== slug));

  return (
    <div>
      <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-mute" htmlFor={`${listId}-in`}>
        {label}
      </label>
      <div
        className="flex flex-wrap items-center gap-1.5 rounded-md border border-line bg-bg p-1.5 focus-within:border-accent"
        onClick={() => inputRef.current?.focus()}
      >
        {value.map((t) => (
          <span key={t} className="inline-flex items-center gap-1 rounded bg-raised py-0.5 pl-2 pr-0.5 text-[12px]">
            {t}
            <button
              type="button"
              disabled={disabled}
              aria-label={`Remove tag ${t}`}
              className="grid h-5 w-5 place-items-center rounded text-mute hover:bg-line hover:text-ink"
              onClick={(e) => {
                e.stopPropagation();
                remove(t);
              }}
            >
              ×
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          id={`${listId}-in`}
          role="combobox"
          aria-expanded={open && options.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && options[active] ? `${listId}-${active}` : undefined}
          autoComplete="off"
          disabled={disabled || busy}
          value={text}
          placeholder={value.length ? '' : 'Add a tag or year'}
          className="min-w-[8ch] flex-1 border-0 bg-transparent p-1 text-[13px] outline-none focus-visible:outline-none"
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 120)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, options.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter' || e.key === ',') {
              if (text.trim()) e.preventDefault();
              const o = options[active];
              if (o) void add(o);
            } else if (e.key === 'Escape' && open) {
              e.stopPropagation();
              setOpen(false);
            } else if (e.key === 'Backspace' && !text && value.length) {
              remove(value[value.length - 1]!);
            }
          }}
        />
      </div>
      {open && options.length > 0 && (
        <ul id={listId} role="listbox" aria-label={`${label} suggestions`} className="mt-1 max-h-48 overflow-auto rounded-md border border-line bg-raised py-1 shadow-xl">
          {options.map((o, i) => (
            <li
              key={`${o.kind}-${o.slug}`}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={`cursor-pointer px-3 py-1.5 text-[13px] ${i === active ? 'bg-line' : ''} ${o.kind === 'create' ? 'text-accent' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                void add(o);
              }}
              onMouseEnter={() => setActive(i)}
            >
              {o.kind === 'create' ? `Create tag “${o.slug}”` : o.kind === 'year' ? `${o.slug} (year)` : o.slug}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="mt-1 text-[12px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
