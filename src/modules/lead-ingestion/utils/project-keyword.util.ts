// Shorter keywords ("gv", "a1") turn up inside ordinary messages too often to
// say anything about which project someone means.
const MIN_KEYWORD_LENGTH = 3;

export interface KeywordProject {
  id: string;
  name: string;
  whatsappKeywords: string[];
}

/** Lowercased letters and digits, single-spaced — so "Green-Valley!" and "green valley" compare equal. */
export function normalizeForMatch(text: string | null | undefined): string {
  return (text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * The project a piece of text is about, going by each project's keywords
 * and its own name. Only whole words count ("green valley" doesn't match
 * "evergreen valleyside"). When several projects match, the longest keyword
 * wins — "green valley phase 2" over "green valley" — and a tie between two
 * different projects is no match at all, rather than a guess.
 */
export function matchProjectByKeyword(text: string | null | undefined, projects: KeywordProject[]): KeywordProject | null {
  const haystack = ` ${normalizeForMatch(text)} `;
  if (haystack.trim() === '') return null;

  let best: { project: KeywordProject; length: number } | null = null;
  let tied = false;

  for (const project of projects) {
    let longest = 0;
    for (const raw of [project.name, ...project.whatsappKeywords]) {
      const keyword = normalizeForMatch(raw);
      if (keyword.length >= MIN_KEYWORD_LENGTH && haystack.includes(` ${keyword} `)) {
        longest = Math.max(longest, keyword.length);
      }
    }
    if (longest === 0) continue;

    if (!best || longest > best.length) {
      best = { project, length: longest };
      tied = false;
    } else if (longest === best.length) {
      tied = true;
    }
  }

  return best && !tied ? best.project : null;
}
