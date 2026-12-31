// The daily edition used to live at /changes, which now lists code changes
// (docs/architecture/changes.md CH13). An old link says it means the edition by
// what it asks for: a day, a week, the risks, or one story.
const EDITION_PARAMS = ["d", "w", "risk", "story"];

/** The edition's address for a /changes link that names a view of it, query and hash kept; null for any other link. */
export function editionHref(href: string): string | null {
  const m = /^(?:https?:\/\/[^/?#]+)?\/changes\/?(\?[^#]*)(#.*)?$/i.exec(href.trim());
  if (!m) return null;
  const query = new URLSearchParams(m[1]);
  return EDITION_PARAMS.some((p) => query.get(p)) ? `/edition${m[1]}${m[2] ?? ""}` : null;
}
