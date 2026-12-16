import { useId, type ReactNode } from 'react';

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-[11px] font-semibold uppercase tracking-wider text-mute">
          {label}
        </label>
        {hint && <span className="text-[11px] text-mute">{hint}</span>}
      </div>
      {children(id)}
    </div>
  );
}
