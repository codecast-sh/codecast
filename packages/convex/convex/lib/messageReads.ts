// Reads conversations.ts takes from a session's messages: the newest image
// preview URL, the file changes a fold reads, and one page of a clean thread
// (what a role's thread draws). Leaf module, so
// conversations.ts does not import messages.ts, which reaches the big import
// cycle (ct-92432).
import { cleanRowReducer } from "@codecast/shared/contracts/cleanThreadRows";
import { dedupeReplayedMessages } from "@codecast/shared/contracts/messageReplay";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../functions";
import type { FileChange } from "../fileChanges/extractor";
import { readFoldChanges } from "../fileChangeBodies";
import { approxMessageBytes } from "../userMessagesFilter";
import { storageUrl, type StorageUrlCtx } from "./storageUrl";

/**
 * The changes a fold of the whole conversation reads, with their text, under
 * a byte budget (fileChangeBodies.readFoldChanges). `cast diff` draws its tree
 * from this; the web reads the index and bodies separately (messages.ts).
 */
export async function listConversationFileChanges(
  ctx: QueryCtx,
  conversationId: Id<"conversations">,
): Promise<{ changes: FileChange[]; truncated: boolean }> {
  return readFoldChanges(ctx, conversationId);
}

// Newest displayable image in a message batch → the conversation's inbox
// thumbnail (conversations.image_preview_url). Storage-backed images (pasted
// attachments, tool screenshots) resolve via storageUrl; markdown
// images embedded in prose (`cast image` output) count only when they point at
// our own storage origin — mirroring the web's trusted-origin gate, so a
// third-party URL an agent emits can never become a team-visible thumbnail.
// Scans newest-first and returns the first hit; undefined when the batch
// carries no image.
export const MD_IMAGE_URL_RE = /!\[[^\]]*\]\((https?:\/\/[^)\s]+?)(?:\s+"[^"]*")?\)/g;
export function trustedImageOrigin(): string | null {
  const base = process.env.CONVEX_CLOUD_ORIGIN || process.env.CONVEX_CLOUD_URL || process.env.VITE_CONVEX_URL || "";
  try { return base ? new URL(base).origin : null; } catch { return null; }
}

export async function latestImagePreviewUrl(
  ctx: StorageUrlCtx,
  msgs: Array<{ content?: string; images?: Array<{ storage_id?: string }> }>,
): Promise<string | undefined> {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.images) {
      for (let j = m.images.length - 1; j >= 0; j--) {
        const sid = m.images[j].storage_id;
        if (!sid) continue;
        const url = await storageUrl(ctx, sid);
        if (url) return url;
      }
    }
    if (m.content && m.content.includes("![")) {
      const origin = trustedImageOrigin();
      if (origin) {
        let last: string | undefined;
        for (const match of m.content.matchAll(MD_IMAGE_URL_RE)) {
          try {
            if (new URL(match[1]).origin === origin) last = match[1];
          } catch {}
        }
        if (last) return last;
      }
    }
  }
  return undefined;
}

// How much raw transcript one clean page may walk. Most of it is tool output
// the page throws away, so the walk is bounded in bytes read, like the
// navigator's scan: past the soft figure it stops at the next exchange, past
// the hard one it stops where it is. A person waits on the newest page, so it
// stays small. An older one is asked for when that came back thin, where the
// round trip costs more than the reading, so it walks further (a query may
// read 16 MiB). A walk that holds a result its call must be told of goes on to
// that call, for so much more at most.
export const CLEAN_NEWEST_PAGE_BYTES = { soft: 2_000_000, hard: 4_000_000 };
export const CLEAN_OLDER_PAGE_BYTES = { soft: 5_000_000, hard: 7_000_000 };
const CLEAN_CALL_REACH_BYTES = 2_000_000;
export const CLEAN_PAGE_MAX_DRAWABLE = 60;

/**
 * One page of a conversation as a clean thread draws it (cleanRowReducer),
 * newest first from `before`. `next_before` is where the older page starts,
 * null at the transcript's beginning; `until` is the newest row the page
 * accounts for, drawn or not; `drawable` says about how many rows will show,
 * so a reader whose page came back thin asks for the next at once.
 */
export async function pageCleanRows(
  db: { query: (table: "messages") => any },
  conversationId: Id<"conversations">,
  opts: { before?: number; drawable: number },
): Promise<{ rows: any[]; next_before: number | null; until: number | null; drawable: number }> {
  let reducer = cleanRowReducer<any>();
  const read: any[] = [];
  // A message stored twice is one message, and only the whole page says which
  // copy came first.
  const pageTo = (next_before: number | null) => {
    const once = dedupeReplayedMessages(read.reverse());
    if (once.length < read.length) {
      reducer = cleanRowReducer<any>();
      for (let i = once.length - 1; i >= 0; i--) reducer.push(once[i]);
    }
    return { rows: reducer.rows(), next_before, until, drawable: reducer.drawable };
  };
  const budget = opts.before === undefined ? CLEAN_NEWEST_PAGE_BYTES : CLEAN_OLDER_PAGE_BYTES;
  let bytes = 0;
  let until: number | null = null;
  let last: number | null = null;
  let stopping = false;
  const walk = db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => {
      const b = q.eq("conversation_id", conversationId);
      return opts.before === undefined ? b : b.lt("timestamp", opts.before);
    })
    .order("desc");
  for await (const m of walk) {
    // Rows that share a timestamp stay on one page: the cursor is that timestamp.
    if (stopping && m.timestamp !== last) return pageTo(last);
    until ??= m.timestamp;
    last = m.timestamp;
    bytes += approxMessageBytes(m);
    read.push(m);
    reducer.push(m);
    stopping = bytes >= budget.hard
      || (reducer.atBoundary && (reducer.drawable >= opts.drawable || bytes >= budget.soft));
    if (stopping && bytes < budget.hard + CLEAN_CALL_REACH_BYTES && reducer.awaitsCall) stopping = false;
  }
  return pageTo(null);
}
