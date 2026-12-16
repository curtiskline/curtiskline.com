import { defineCollection } from 'astro:content';
import { photoSchema, sectionSchema } from './content/photo-schema.mjs';
import { isYearTag } from './content/year-tag.mjs';
import { getSnapshot } from './lib/snapshot';

/**
 * Both collections load from the published snapshot (see src/lib/snapshot.ts).
 * Any problem with the snapshot fails the build — there is no fallback.
 */
const photos = defineCollection({
  loader: {
    name: 'snapshot-photos',
    async load({ store, parseData, logger }) {
      const snap = await getSnapshot();
      const vocab = new Set(snap.tags);
      store.clear();
      for (const photo of snap.photos) {
        for (const tag of photo.tags ?? []) {
          if (!vocab.has(tag) && !isYearTag(tag)) {
            throw new Error(`Photo "${photo.id}" has unknown tag "${tag}" (not in snapshot.tags and not a 4-digit year).`);
          }
        }
        const data = await parseData({ id: photo.id, data: photo });
        store.set({ id: data.id, data });
      }
      logger.info(`Loaded ${store.keys().length} photo(s) from snapshot ${snap.id}.`);
    },
  },
  schema: photoSchema,
});

const sections = defineCollection({
  loader: {
    name: 'snapshot-sections',
    async load({ store, parseData }) {
      const snap = await getSnapshot();
      store.clear();
      for (const section of snap.sections) {
        const data = await parseData({ id: section.id, data: section });
        store.set({ id: data.id, data });
      }
    },
  },
  schema: sectionSchema,
});

export const collections = { photos, sections };
