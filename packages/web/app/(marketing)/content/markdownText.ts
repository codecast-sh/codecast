/** Text helpers for the site's markdown bodies (see SiteMarkdown.tsx). */

/** The anchor id of a heading; chapter rails and guide links use the same ids. */
export function headingId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

/** The `## ` headings of a markdown body, in order. */
export function markdownSections(md: string): { id: string; title: string }[] {
  return [...md.matchAll(/^## (.+)$/gm)].map((m) => {
    const title = m[1].replace(/`/g, "");
    return { id: headingId(title), title };
  });
}

const WORDS_PER_MINUTE = 220;

export function readingMinutes(md: string): number {
  return Math.max(1, Math.round(md.split(/\s+/).filter(Boolean).length / WORDS_PER_MINUTE));
}

/**
 * A post's body and its end notes: everything after the last `---` line is
 * small print (sources, how the screenshots were made).
 */
export function splitNotes(md: string): { body: string; notes: string } {
  const m = /\n---[ \t]*\n(?![\s\S]*\n---[ \t]*\n)/.exec(md);
  if (!m) return { body: md, notes: "" };
  return { body: md.slice(0, m.index), notes: md.slice(m.index + m[0].length).trim() };
}
