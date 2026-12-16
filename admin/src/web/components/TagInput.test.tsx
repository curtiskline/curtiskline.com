import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TagInput } from './TagInput';

afterEach(cleanup);

function Harness({ initial = [], onCreate }: { initial?: string[]; onCreate?: (s: string) => Promise<void> }) {
  const [v, setV] = useState(initial);
  return (
    <>
      <TagInput value={v} onChange={setV} vocabulary={['desert', 'portrait', 'night-sky']} onCreate={onCreate} />
      <output data-testid="value">{v.join(',')}</output>
    </>
  );
}
const value = () => screen.getByTestId('value').textContent;

describe('TagInput', () => {
  it('suggests vocabulary matches and adds one with Enter', async () => {
    const u = userEvent.setup();
    render(<Harness />);
    await u.type(screen.getByRole('combobox'), 'des');
    expect(screen.getByRole('option', { name: 'desert' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'portrait' })).toBeNull();
    await u.keyboard('{Enter}');
    expect(value()).toBe('desert');
  });

  it('accepts a 4-digit year without a vocabulary entry', async () => {
    const u = userEvent.setup();
    render(<Harness />);
    await u.type(screen.getByRole('combobox'), '2019{Enter}');
    expect(value()).toBe('2019');
  });

  it('refuses unknown tags when creation is not offered', async () => {
    const u = userEvent.setup();
    render(<Harness />);
    await u.type(screen.getByRole('combobox'), 'zzz{Enter}');
    expect(value()).toBe('');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('offers inline create, calls onCreate, then adds the chip', async () => {
    const u = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(<Harness onCreate={onCreate} />);
    await u.type(screen.getByRole('combobox'), 'Golden Hour');
    await u.click(screen.getByRole('option', { name: /Create tag “golden-hour”/ }));
    await waitFor(() => expect(value()).toBe('golden-hour'));
    expect(onCreate).toHaveBeenCalledWith('golden-hour');
  });

  it('returns focus to the input after "Create tag"', async () => {
    const u = userEvent.setup();
    render(<Harness onCreate={() => new Promise((r) => setTimeout(r, 20))} />);
    await u.type(screen.getByRole('combobox'), 'sunrise');
    await u.click(screen.getByRole('option', { name: /Create tag/ }));
    await waitFor(() => expect(value()).toBe('sunrise'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')));
  });

  it('keeps the tag out and shows the error if creation fails', async () => {
    const u = userEvent.setup();
    render(<Harness onCreate={() => Promise.reject(new Error('already exists'))} />);
    await u.type(screen.getByRole('combobox'), 'newtag{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('already exists');
    expect(value()).toBe('');
  });

  it('removes a chip by its button and with Backspace', async () => {
    const u = userEvent.setup();
    render(<Harness initial={['desert', 'portrait']} />);
    await u.click(screen.getByRole('button', { name: 'Remove tag desert' }));
    expect(value()).toBe('portrait');
    await u.click(screen.getByRole('combobox'));
    await u.keyboard('{Backspace}');
    expect(value()).toBe('');
  });

  it('does not suggest tags already applied', async () => {
    const u = userEvent.setup();
    render(<Harness initial={['desert']} />);
    await u.type(screen.getByRole('combobox'), 'des');
    expect(screen.queryByRole('option')).toBeNull();
  });
});
