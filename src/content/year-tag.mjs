const YEAR_RE = /^(19|20)\d{2}$/;

/** 4-digit years are always valid tags without being listed in the vocabulary. */
export function isYearTag(tag) {
  return YEAR_RE.test(tag);
}
