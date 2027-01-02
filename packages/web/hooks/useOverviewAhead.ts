import { useConvex, type ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { overviewsToFetch, readAgainst, type AheadHeld, type AheadSession } from "../lib/overviewAhead";
import { resolveOverviewOpen } from "../lib/uiPrefDefaults";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { overviewEnabled } from "../store/overviewRailStore";
import { warmOrder } from "./inboxWarm";
import { dropNarratives } from "./useSessionNarrative";
import { useWatchEffect } from "./useWatchEffect";

// Overviews of the sessions at hand, fetched before anyone opens one, so the
// rail paints with the session. The server writes them as turns end
// (convex/sessionNarratives.ts refresh); a session with none, or one in an
// earlier style, is asked about once. One batched read per round, only for sessions that moved.
// Mounted on the web sync host: the rows replicate to the other windows.

const FIRST_MS = 3_000;
const ROUND_MS = 45_000;

const held = new Map<string, AheadHeld>();

export async function overviewRound(convex: Pick<ConvexReactClient, "query" | "mutation">): Promise<void> {
  const st = useInboxStore.getState();
  if (st.syncRole === "follower" || document.visibilityState !== "visible") return;
  const sessions: AheadSession[] = [];
  for (const { id, session } of warmOrder(st)) {
    const row = st.sessions[id] ?? session;
    if (isConvexId(id) && overviewEnabled(st, id)) sessions.push({ id, count: row?.message_count ?? 0 });
  }
  const now = Date.now();
  const ids = overviewsToFetch(sessions, held, now);
  if (!ids.length) return;
  const counts = new Map(sessions.map((s) => [s.id, s.count]));
  const before = (st as any).sessionNarratives ?? {};
  const rows = (await convex.query((api as any).sessionNarratives.forMany, { conversation_ids: ids })) as Array<{ conversation_id: string; covers: number }> | null;
  // Not signed in yet: no word on any session.
  if (!rows) return;
  const covers = new Map(rows.map((r) => [r.conversation_id, r.covers]));
  for (const id of ids) {
    const h = held.get(id);
    held.set(id, { count: counts.get(id)!, since: h?.count === counts.get(id) ? h!.since : now, covers: covers.get(id), readAt: now, asked: h?.asked });
  }
  const { store, gone } = readAgainst(ids, rows, before, (useInboxStore.getState() as any).sessionNarratives ?? {});
  if (store.length) useInboxStore.getState().syncTable("sessionNarratives", store.map((r) => ({ ...r, _id: r.conversation_id })));
  dropNarratives(gone);
  const without = ids.filter((id) => !covers.get(id) && !held.get(id)!.asked);
  // Someone who put the overview away is written none; these stay unasked for the day they open it again.
  if (!without.length || !resolveOverviewOpen(st.clientState.ui)) return;
  for (const id of without) held.get(id)!.asked = true;
  await convex.mutation((api as any).sessionNarrativeAsk.prepare, { conversation_ids: without });
}

export function OverviewAheadFeeder(): null {
  const convex = useConvex();
  useWatchEffect(() => {
    const run = () => { overviewRound(convex).catch(() => {}); };
    const first = setTimeout(run, FIRST_MS);
    const again = setInterval(run, ROUND_MS);
    return () => { clearTimeout(first); clearInterval(again); };
  }, [convex]);
  return null;
}
