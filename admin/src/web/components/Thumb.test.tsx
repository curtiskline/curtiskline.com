import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Thumb } from './Thumb';

const p = (key: string) => ({ id: 'i', key, alt: 'alt', title: null, color: '#123456', width: 10, height: 10 });
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Thumb', () => {
  it('falls back to the colour block, retries once after a few seconds, then settles', () => {
    const { container } = render(<Thumb photo={p('a.jpg')} />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    act(() => void vi.advanceTimersByTime(4100));
    expect(container.querySelector('img')).not.toBeNull(); // retry
    fireEvent.error(container.querySelector('img')!);
    act(() => void vi.advanceTimersByTime(20000));
    expect(container.querySelector('img')).toBeNull(); // settled on the colour block
  });
  it('resets the failed state when the photo key changes', () => {
    const { container, rerender } = render(<Thumb photo={p('a.jpg')} />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    rerender(<Thumb photo={p('b.jpg')} />);
    expect(container.querySelector('img')).not.toBeNull();
  });
});
