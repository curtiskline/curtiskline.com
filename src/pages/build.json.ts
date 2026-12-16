import type { APIRoute } from 'astro';
import { getSnapshot } from '../lib/snapshot';

// Build marker: the admin polls this to learn which snapshot is live.
export const GET: APIRoute = async () => {
  const snap = await getSnapshot();
  return new Response(
    JSON.stringify({ snapshotId: snap.id, publishedAt: snap.publishedAt, builtAt: new Date().toISOString() }),
    { headers: { 'Content-Type': 'application/json' } }
  );
};
