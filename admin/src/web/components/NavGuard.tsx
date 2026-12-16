import { useBlocker } from 'react-router';
import { anyDirty, ConfirmDialog, dirtyMessage } from './ui';

/**
 * Router-level guard for every in-app navigation (links, filter changes that drop ?photo=, prev/next, Back/Forward).
 * Only blocks when the path or the open photo changes, so typing in the search box never prompts.
 */
export function NavGuard() {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!anyDirty()) return false;
    if (currentLocation.pathname !== nextLocation.pathname) return true;
    return new URLSearchParams(currentLocation.search).get('photo') !== new URLSearchParams(nextLocation.search).get('photo');
  });
  const open = blocker.state === 'blocked';
  return (
    <ConfirmDialog
      open={open}
      title="Leave without saving?"
      confirmLabel="Leave and discard"
      danger
      onCancel={() => blocker.state === 'blocked' && blocker.reset()}
      onConfirm={() => blocker.state === 'blocked' && blocker.proceed()}
    >
      <p>{open ? dirtyMessage() : ''}</p>
    </ConfirmDialog>
  );
}
