// A `cast send` wire tag carries only the sender's 7-char short id (the prefix
// of its conversation's Convex id). Resolve it to the session's title from the
// shared store when that session is synced; fall back to the short id. Lives
// beside messageNavigator.ts (which must stay store-free) so web and mobile
// inject the same resolver.
import { useInboxStore } from "../store/inboxStore";
import { LRUCache } from "./lruCache";

const shortTitlesByCollection = new WeakMap<object, Map<string, string>>();
const titlesByCollection = new WeakMap<object, LRUCache<string, string | null>>();

export function resolveSessionTitle(shortId: string): string | null {
  const s = useInboxStore.getState();
  for (const coll of [s.sessions, s.conversations] as Record<string, { title?: string }>[]) {
    // Wire tags use seven-character IDs. A transcript can name many senders;
    // index that common prefix once rather than enumerate the table per sender.
    if (shortId.length === 7) {
      let shortTitles = shortTitlesByCollection.get(coll);
      if (!shortTitles) {
        shortTitles = new Map();
        for (const id in coll) {
          const title = coll[id].title;
          const prefix = id.slice(0, 7);
          if (title && !shortTitles.has(prefix)) shortTitles.set(prefix, title);
        }
        shortTitlesByCollection.set(coll, shortTitles);
      }
      const title = shortTitles.get(shortId);
      if (title !== undefined) return title;
      continue;
    }
    let titles = titlesByCollection.get(coll);
    if (!titles) titlesByCollection.set(coll, titles = new LRUCache(512));
    const cached = titles.get(shortId);
    if (cached !== undefined) {
      if (cached !== null) return cached;
      continue;
    }
    let title: string | null = null;
    for (const key in coll) {
      if (key.startsWith(shortId) && coll[key].title) {
        title = coll[key].title!;
        break;
      }
    }
    titles.set(shortId, title);
    if (title !== null) return title;
  }
  return null;
}
