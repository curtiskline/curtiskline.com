import { describe, expect, it } from 'vitest';
import type { Photo } from '../../shared/api';
import { applySuggestion, diffForm, formOf, rebaseForm } from './PhotoEditor';

const photo = (o: Partial<Photo> = {}): Photo => ({
  id: 'p1', key: 'k', section: 'a', title: null, caption: null, alt: 'old alt', date: null, width: 1, height: 1, color: '#000000',
  featured: false, featuredOrder: null, position: null, camera: null, lens: null, tags: ['x'], createdAt: '', updatedAt: '', ...o,
});

describe('rebaseForm', () => {
  const prev = formOf(photo());
  it('keeps what the user typed and takes new server values for untouched fields', () => {
    const next = formOf(photo({ section: 'b', featured: true, alt: 'server alt' }));
    const current = { ...prev, alt: 'my alt', title: 'my title' };
    const out = rebaseForm(prev, next, current);
    expect(out.alt).toBe('my alt');
    expect(out.title).toBe('my title');
    expect(out.section).toBe('b');
    expect(out.featured).toBe(true);
  });
  it('compares tags by content', () => {
    const next = formOf(photo({ tags: ['x', 'y'] }));
    expect(rebaseForm(prev, next, { ...prev }).tags).toEqual(['x', 'y']);
    expect(rebaseForm(prev, next, { ...prev, tags: ['z'] }).tags).toEqual(['z']);
  });
  it('after a save, fields equal to what was sent take the (possibly normalised) server value, later typing survives', () => {
    const sent = { ...prev, alt: 'abc  ', title: 'T' };
    const next = formOf(photo({ alt: 'abc', title: 'T' })); // server trimmed alt
    const out = rebaseForm(prev, next, { ...sent, title: 'T more' }, sent);
    expect(out.alt).toBe('abc');
    expect(out.title).toBe('T more');
    expect(Object.keys(diffForm(next, formOf(photo({ alt: 'abc', title: 'T' }))))).toEqual([]);
  });
});

describe('applySuggestion (Accept all)', () => {
  const f = formOf(photo({ title: 'Keep me', tags: ['x'] }));
  it('never blanks alt or title with empty suggestions', () => {
    const out = applySuggestion(f, { alt: '', title: '  ', tags: [] });
    expect(out).toEqual(f);
  });
  it('applies non-empty fields and only adds new tags', () => {
    const out = applySuggestion(f, { alt: 'New alt', title: '', tags: ['x', 'y'] });
    expect(out.alt).toBe('New alt');
    expect(out.title).toBe('Keep me');
    expect(out.tags).toEqual(['x', 'y']);
  });
  it('leaves the tag array untouched when nothing is new', () => {
    expect(applySuggestion(f, { alt: 'a', title: 't', tags: ['x'] }).tags).toBe(f.tags);
  });
});
