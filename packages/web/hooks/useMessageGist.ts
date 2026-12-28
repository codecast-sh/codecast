import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { GIST_VERSION, gistFallback, needsGist } from "@codecast/shared/contracts/messageGist";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { serverMessageId } from "../lib/pendingBanner";
import { useWatchEffect } from "./useWatchEffect";

/** A row counts as read once it has stayed on screen this long: scrolling past asks for nothing. */
const DWELL_MS = 400;
/** Rows that settle together share one call. */
const GATHER_MS = 100;
/** How many messages one call carries (convex GIST_BATCH). */
const BATCH = 12;
/** A message that got no line (the model was down, the hour's budget spent) is asked for again after this. */
const RETRY_MS = 5 * 60 * 1000;

type Client = NonNullable<ReturnType<typeof useConvex>>;
const askedAt = new Map<string, number>();
const waiting = new Map<string, { client: Client; ids: Set<string> }>();
let timer: ReturnType<typeof setTimeout> | null = null;

function flush() {
  timer = null;
  for (const [conversation_id, { client, ids }] of waiting) {
    const all = [...ids];
    for (let i = 0; i < all.length; i += BATCH) {
      client
        .action((api as any).messageGists.forMessages, { conversation_id, message_ids: all.slice(i, i + BATCH) })
        .then((rows: Array<{ message_id: string; gist: string }>) => {
          if (rows.length) useInboxStore.getState().syncTable("messageGists", rows.map((r) => ({ _id: r.message_id, conversation_id, gist: r.gist, version: GIST_VERSION, _cachedAt: Date.now() })));
        })
        // The row keeps its first sentence.
        .catch((error: unknown) => console.warn("[messageGists] not written", error));
    }
  }
  waiting.clear();
}

function ask(client: Client, conversationId: string, messageId: string) {
  if (Date.now() - (askedAt.get(messageId) ?? 0) < RETRY_MS) return;
  askedAt.set(messageId, Date.now());
  const entry = waiting.get(conversationId) ?? { client, ids: new Set<string>() };
  entry.ids.add(messageId);
  waiting.set(conversationId, entry);
  timer ??= setTimeout(flush, GATHER_MS);
}

/** What a message says, in a sentence or two: the summary the server wrote for
 *  it, else its first sentence. A body short enough for the row is shown whole
 *  and asks for nothing, and so does a row that names no message (the
 *  site's films, a message still being sent).
 *  Relative imports only: the phone uses this too. */
export function useMessageGist(body: string, rowId?: string, conversationId?: string): string {
  const messageId = rowId && serverMessageId(rowId);
  const client = useConvex() as Client | undefined;
  const gist = useInboxStore((s) => {
    const kept = messageId ? (s as any).messageGists?.[messageId] : undefined;
    return kept?.version === GIST_VERSION ? (kept.gist as string) : undefined;
  });
  const wanted = !gist && !!client && isConvexId(messageId ?? "") && isConvexId(conversationId ?? "") && needsGist(body);
  useWatchEffect(() => {
    if (!wanted) return;
    const dwell = setTimeout(() => ask(client!, conversationId!, messageId!), DWELL_MS);
    return () => clearTimeout(dwell);
  }, [wanted, client, conversationId, messageId]);
  return gist ?? gistFallback(body);
}
