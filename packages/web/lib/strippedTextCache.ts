// stripSystemTags' cache (components/conversation/classify.ts), keyed by a
// row's whole text. It lives here, with no imports, so the store can drop the
// rows it evicts (evictInactiveMessages) without pulling the classifier into
// its module graph: the cache then holds only text the store still holds.
export const STRIPPED_TEXT_CACHE = new Map<string, string>();

export function forgetStrippedText(rows: readonly { content?: string }[]): void {
  for (const row of rows) if (row.content) STRIPPED_TEXT_CACHE.delete(row.content);
}
