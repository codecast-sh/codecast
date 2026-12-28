// Feeds the store's `cleanThreads` (lib/cleanThreadCache): the newest page when
// a role's thread opens or is warmed, an older one as the reader scrolls up.
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { shareTokenArg } from "../lib/shareTokenScope";
import { withNewestPage, withOlderPage, type CleanPage, type CleanThreadRow } from "../lib/cleanThreadCache";

/** One read of listCleanMessages, over HTTP or the socket. */
export type CleanRead = (query: any, args: any) => Promise<CleanPage | null>;

// Rows that fill a screen. A role can work for hours without a word to its
// person, so a page may come back thin; the next is asked for at once, up to
// this many times, and each shows as it lands.
const ENOUGH_ROWS = 12;
const MAX_PAGES = 10;

const running = new Map<string, Promise<boolean>>();

export const cleanThreadOf = (id: string): CleanThreadRow | undefined =>
  (useInboxStore.getState() as any).cleanThreads?.[id];

async function walk(read: CleanRead, id: string, older: boolean): Promise<boolean> {
  const viewer = useInboxStore.getState().currentUser?._id;
  let shown = 0;
  let newest = !older;
  for (let i = 0; i < MAX_PAGES && shown < ENOUGH_ROWS; i++) {
    const before = newest ? undefined : cleanThreadOf(id)?.before;
    if (before === null || (!newest && before === undefined)) break;
    const page = await read((api as any).conversations.listCleanMessages, {
      conversation_id: id, ...(before === undefined ? {} : { before }), ...shareTokenArg(id),
    });
    // Refused, or the window changed hands while it loaded.
    if (!page || useInboxStore.getState().currentUser?._id !== viewer) return false;
    const held = cleanThreadOf(id);
    const next = before === undefined ? withNewestPage(id, held, page, Date.now()) : withOlderPage(held, before, page);
    if (!next) break;
    useInboxStore.getState().syncTable("cleanThreads", [next]);
    shown += page.drawable;
    // What an earlier visit held already continues below the newest page.
    if (newest && next.rows.length > page.rows.length) break;
    newest = false;
  }
  return true;
}

/** Bring the thread's newest rows in (or, `older`, the ones before what is held). One walk per thread and direction at a time. */
export function syncCleanThread(read: CleanRead, id: string, older = false): Promise<boolean> {
  const key = `${id}:${older ? "older" : "newest"}`;
  const held = running.get(key);
  if (held) return held;
  const run = walk(read, id, older).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}
