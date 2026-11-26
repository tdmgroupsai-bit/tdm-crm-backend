/**
 * Capitalises each word and tidies spacing — "  KANADIA   indore " becomes
 * "Kanadia Indore". Matches Postgres `initcap` (a word starts after any
 * character that isn't a letter or digit), which the migration used on the
 * locations already saved.
 */
export function toTitleCase(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (_match, before: string, letter: string) => before + letter.toUpperCase());
}
