import * as Dialog from '@radix-ui/react-dialog';
import { Component, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type ErrorInfo, type ReactNode } from 'react';
import { ApiRequestError } from '../api';

export function errorMessage(e: unknown): string {
  if (e instanceof ApiRequestError) return e.message;
  return e instanceof Error ? e.message : 'Something went wrong';
}

// ---- Buttons ----------------------------------------------------------------------------------------------------------
type Variant = 'primary' | 'ghost' | 'danger' | 'quiet';
const base = 'inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-semibold transition-colors disabled:opacity-40 whitespace-nowrap';
const variants: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink hover:brightness-110',
  ghost: 'border border-line text-ink hover:bg-raised',
  danger: 'border border-danger/50 text-danger hover:bg-danger/10',
  quiet: 'text-mute hover:text-ink hover:bg-raised',
};
export const btn = (v: Variant = 'ghost', extra = '') => `${base} ${variants[v]} ${extra}`;

export function Button({ variant = 'ghost', className = '', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return <button type="button" {...p} className={btn(variant, className)} />;
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return (
    <span role="status" aria-label={label} className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-mute border-t-accent" />
  );
}

/** First load failed (nothing cached to show): say so and offer a retry instead of an endless spinner or a misleading empty list. */
export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" className="px-2 py-12 text-center text-mute">
      <p>Could not load: {errorMessage(error)}</p>
      <Button className="mt-3" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-2 py-16 text-center text-mute">{children}</p>;
}

export function Badge({ tone = 'mute', children }: { tone?: 'mute' | 'warn' | 'accent'; children: ReactNode }) {
  const t = { mute: 'bg-black/60 text-ink', warn: 'bg-warn text-black', accent: 'bg-accent text-accent-ink' }[tone];
  return <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${t}`}>{children}</span>;
}

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3">
      <h1 className="mr-auto text-xl font-semibold tracking-tight">{title}</h1>
      {children}
    </div>
  );
}

// ---- Confirm dialog ---------------------------------------------------------------------------------------------------
export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog.Root open={props.open} onOpenChange={(o) => !o && !props.busy && props.onCancel()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/70" />
        <Dialog.Content className="rise fixed left-1/2 top-1/3 z-50 w-[min(92vw,26rem)] -translate-x-1/2 rounded-lg border border-line bg-surface p-5 shadow-2xl">
          <Dialog.Title className="text-base font-semibold">{props.title}</Dialog.Title>
          <Dialog.Description asChild>
            <div className="mt-2 space-y-2 text-[13px] leading-relaxed text-mute">{props.children}</div>
          </Dialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            <Button onClick={props.onCancel} disabled={props.busy}>
              Cancel
            </Button>
            <Button variant={props.danger ? 'danger' : 'primary'} onClick={props.onConfirm} disabled={props.busy}>
              {props.busy && <Spinner />}
              {props.confirmLabel}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ---- Toasts -----------------------------------------------------------------------------------------------------------
type ToastAction = { label: string; onClick: () => void };
type Toast = { id: number; kind: 'ok' | 'error'; text: string; action?: ToastAction };
const ToastCtx = createContext<(text: string, kind?: Toast['kind'], action?: ToastAction) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((text: string, kind: Toast['kind'] = 'ok', action?: ToastAction) => {
    const id = next.current++;
    setItems((l) => [...l.slice(-3), { id, kind, text, action }]);
    setTimeout(() => setItems((l) => l.filter((t) => t.id !== id)), action ? 12000 : kind === 'error' ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div role="status" aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(92vw,22rem)] flex-col gap-2">
        {items.map((t) => (
          <div
            key={t.id}
            className={`rise pointer-events-auto rounded-md border px-3 py-2 text-[13px] shadow-xl ${t.kind === 'error' ? 'border-danger/60 bg-[#2a1816] text-danger' : 'border-line bg-raised text-ink'}`}
          >
            {t.text}
            {t.action && (
              <button
                type="button"
                className="ml-2 font-semibold underline underline-offset-2"
                onClick={() => {
                  t.action!.onClick();
                  setItems((l) => l.filter((x) => x.id !== t.id));
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---- Error boundary + auth expiry ---------------------------------------------------------------------------------------
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('ui.error', error.message, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="mx-auto max-w-md p-10 text-center">
        <h1 className="text-xl font-semibold">Something broke</h1>
        <p className="mt-2 text-mute">{this.state.error.message}</p>
        <Button className="mt-5" variant="primary" onClick={() => location.reload()}>
          Reload
        </Button>
      </main>
    );
  }
}

export function SessionExpired({ kind, onDismiss }: { kind: 'auth' | 'network'; onDismiss: () => void }) {
  const auth = kind === 'auth';
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="sx-t" className="fixed inset-0 z-[70] grid place-items-center bg-black/85 p-6">
      <div className="max-w-sm rounded-lg border border-line bg-surface p-6 text-center">
        <h2 id="sx-t" className="text-lg font-semibold">
          {auth ? 'Session expired' : 'Could not reach the admin'}
        </h2>
        <p className="mt-2 text-mute">
          {auth
            ? 'Your sign-in is no longer valid. Reload the page to sign in again. Unsaved edits on this page will be lost.'
            : "Couldn't reach the admin. Your session may have expired, or the connection dropped. Reload to sign in again, or dismiss this if you are just offline."}
        </p>
        <div className="mt-5 flex justify-center gap-2">
          {!auth && <Button onClick={onDismiss}>Dismiss</Button>}
          <Button variant="primary" autoFocus onClick={() => location.reload()}>
            Reload to sign in
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Warn on tab close / reload while something is dirty. */
export function useBeforeUnload(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);
}

/**
 * Registry of "dirty" things (unsaved editor, unsaved order, uploads in flight). One mechanism covers everything:
 * the router blocker (<NavGuard/>, which sees links, filter changes, Back/Forward) and non-route UI such as tab switches
 * (confirmDiscard). Each entry carries the message the prompt should show.
 */
const dirtyFlags = new Map<symbol, string>();
let bypass = false;
export const DEFAULT_DIRTY_MESSAGE = 'You have unsaved changes. Leave and discard them?';
export function useDirtyGuard(dirty: boolean, message = DEFAULT_DIRTY_MESSAGE) {
  const key = useMemo(() => Symbol('dirty'), []);
  useEffect(() => {
    if (dirty) dirtyFlags.set(key, message);
    else dirtyFlags.delete(key);
    return () => void dirtyFlags.delete(key);
  }, [dirty, key, message]);
  useBeforeUnload(dirty);
}
export const anyDirty = () => !bypass && dirtyFlags.size > 0;
export const dirtyMessage = () => [...dirtyFlags.values()][0] ?? DEFAULT_DIRTY_MESSAGE;
/** Run a navigation that must not be guarded (e.g. moving on after the photo being edited was deleted). */
export function unguarded(fn: () => void) {
  bypass = true;
  try {
    fn();
  } finally {
    bypass = false;
  }
}
export const confirmDiscard = () => !anyDirty() || window.confirm(dirtyMessage());
export const _resetDirtyForTests = () => dirtyFlags.clear();
