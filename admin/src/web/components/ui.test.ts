import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anyDirty, confirmDiscard, dirtyMessage, unguarded, useDirtyGuard } from './ui';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('dirty guard registry', () => {
  it('reports dirty with the registered message and clears on unmount', () => {
    const h = renderHook(() => useDirtyGuard(true, 'Uploads running'));
    expect(anyDirty()).toBe(true);
    expect(dirtyMessage()).toBe('Uploads running');
    h.unmount();
    expect(anyDirty()).toBe(false);
  });
  it('a clean entry does not count', () => {
    renderHook(() => useDirtyGuard(false));
    expect(anyDirty()).toBe(false);
  });
  it('unguarded() bypasses the guard only for the duration of the call', () => {
    renderHook(() => useDirtyGuard(true));
    let inside = true;
    unguarded(() => {
      inside = anyDirty();
    });
    expect(inside).toBe(false);
    expect(anyDirty()).toBe(true);
  });
  it('confirmDiscard prompts only when dirty and honours the answer', () => {
    const confirm = vi.fn().mockReturnValue(false);
    vi.stubGlobal('confirm', confirm);
    expect(confirmDiscard()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    renderHook(() => useDirtyGuard(true));
    expect(confirmDiscard()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
