import { lazy, Suspense, useEffect, useState } from 'react';
import { NavLink, Route, Routes } from 'react-router';
import { NavGuard } from './components/NavGuard';
import { useQueryClient } from '@tanstack/react-query';
import { onAuthExpired, onRequestTimeout, type ConnectionProblem } from './api';
import { PublishBar } from './components/PublishBar';
import { ErrorBoundary, SessionExpired, Spinner, ToastProvider, useToast } from './components/ui';
import { Library } from './pages/Library';
import { invalidateContent, onRefreshFailed, useMe } from './queries';

const Upload = lazy(() => import('./pages/Upload'));
const Sections = lazy(() => import('./pages/Sections'));
const Tags = lazy(() => import('./pages/Tags'));
const Arrange = lazy(() => import('./pages/Arrange'));

const NAV = [
  { to: '/', label: 'Library', end: true },
  { to: '/upload', label: 'Upload' },
  { to: '/arrange', label: 'Arrange' },
  { to: '/sections', label: 'Sections' },
  { to: '/tags', label: 'Tags' },
];

/** Wires the global "something slow or failed in the background" signals to toasts and cache re-syncs. */
function useBackgroundSignals() {
  const qc = useQueryClient();
  const toast = useToast();
  useEffect(() => {
    let last = 0;
    const offRefresh = onRefreshFailed((f) => {
      if (Date.now() - last < 15_000) return; // one nudge, not one per failed list
      last = Date.now();
      toast(`${f.message}. Showing the last loaded data.`, 'error', { label: 'Retry', onClick: f.retry });
    });
    // A mutation timed out: it may or may not have landed, so reconcile every list with the server in the background.
    const offTimeout = onRequestTimeout(() => invalidateContent(qc));
    return () => {
      offRefresh();
      offTimeout();
    };
  }, [qc, toast]);
}

function Shell() {
  const me = useMe();
  useBackgroundSignals();
  return (
    <div className="min-h-screen">
      <NavGuard />
      <header className="sticky top-0 z-30 border-b border-line bg-bg/95 backdrop-blur">
        <div className="flex items-center gap-4 px-4">
          <span className="py-3 text-[15px] font-bold tracking-tight">
            <span className="text-accent">●</span> curtiskline<span className="text-mute">/admin</span>
          </span>
          <nav aria-label="Main" className="-mb-px flex flex-1 gap-1 overflow-x-auto">
            {NAV.map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                end={n.end}
                className={({ isActive }) => `border-b-2 px-3 py-3 text-[13px] font-semibold ${isActive ? 'border-accent text-ink' : 'border-transparent text-mute hover:text-ink'}`}
              >
                {n.label}
              </NavLink>
            ))}
          </nav>
          <span className="hidden truncate text-[12px] text-mute sm:block" title="Signed in">
            {me.data?.email}
          </span>
        </div>
        <PublishBar />
      </header>
      <main>
        <Suspense fallback={<div className="p-10"><Spinner /></div>}>
          <Routes>
            <Route path="/" element={<Library />} />
            <Route path="/upload" element={<Upload />} />
            <Route path="/arrange" element={<Arrange />} />
            <Route path="/sections" element={<Sections />} />
            <Route path="/tags" element={<Tags />} />
            <Route path="*" element={<p className="p-10 text-mute">Page not found.</p>} />
          </Routes>
        </Suspense>
      </main>
    </div>
  );
}

export function App() {
  const [problem, setProblem] = useState<ConnectionProblem | null>(null);
  useEffect(() => onAuthExpired((k) => setProblem((cur) => (cur === 'auth' ? cur : k))), []);
  return (
    <ErrorBoundary>
      <ToastProvider>
        <Shell />
        {problem && <SessionExpired kind={problem} onDismiss={() => setProblem(null)} />}
      </ToastProvider>
    </ErrorBoundary>
  );
}
