import { stripMentionContext, stripPastedContent } from "./machineMessages";

// Cached: this runs seven regex passes over the full message body and is called
// from renderItem/first-in-sequence logic for every visible row on every feed
// render. Message content strings are identity-stable in the store, so a small
// insertion-order LRU keyed by the string dedupes the work; a streaming row's
// growing content just misses once per tick.
const STRIP_SYSTEM_TAGS_CACHE = new Map<string, string>();

/** A message's words with the tags the harness wraps around them taken off. */
export function stripSystemTags(content: string): string {
  const hit = STRIP_SYSTEM_TAGS_CACHE.get(content);
  if (hit !== undefined) return hit;
  const out = stripMentionContext(stripPastedContent(content))
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<task-reminder>[\s\S]*?<\/task-reminder>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .replace(/<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .replace(/<\/?(?:command-(?:name|message|args)|antml:[a-z_]+)[^>]*>/g, '')
    .replace(/^\s*Caveat:.*$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  if (STRIP_SYSTEM_TAGS_CACHE.size > 2000) {
    STRIP_SYSTEM_TAGS_CACHE.delete(STRIP_SYSTEM_TAGS_CACHE.keys().next().value!);
  }
  STRIP_SYSTEM_TAGS_CACHE.set(content, out);
  return out;
}
