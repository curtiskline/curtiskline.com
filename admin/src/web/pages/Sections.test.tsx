import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeQueryClient } from '../queries';
import Sections from './Sections';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sec = (o = {}) => ({ id: 'camping', title: 'Camping', description: 'Old description', cover: null, order: 1, photoCount: 0, ...o });

describe('Sections edit dialog', () => {
  it('closes and shows the new description as soon as the PATCH resolves, while every refetch hangs', async () => {
    let getSections = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return Promise.resolve(json(sec({ description: 'Brand new description' })));
      if (url === '/api/sections' && getSections++ === 0) return Promise.resolve(json({ sections: [sec()] }));
      return new Promise<Response>(() => {}); // every later GET (sections, publish status) never answers
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <Sections />
      </QueryClientProvider>,
    );
    await screen.findByText('Old description');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const desc = await screen.findByLabelText('Description');
    await user.clear(desc);
    await user.type(desc, 'Brand new description');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 1000 });
    expect(await screen.findByText('Brand new description')).toBeTruthy();
    // The refetch was started (in the background) and is still pending: the UI did not wait for it.
    expect(fetchMock.mock.calls.filter(([u, i]) => u === '/api/sections' && !i?.method).length).toBeGreaterThan(1);
  });
});
