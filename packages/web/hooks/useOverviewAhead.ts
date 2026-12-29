import { useConvex, type ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { overviewsToFetch, type AheadHeld, type AheadSession } from "../lib/overviewAhead";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { overviewEnabled } from "../store/overviewRailStore";
import { warmOrder } from "./inboxWarm";
import { useWatchEffect } from "./useWatchEffect";

// Overviews of the sessions at hand, fetched before anyone opens one, so the
// rail paints with the session. The server writes them as turns end
// (convex/sessionNarratives.ts refresh); a session with none, or one in an
// earlier style, is asked about once. One batched read per round, only for sessions that moved.
// Mounted on the web sync host: the rows replicate to the other windows.

const FIRST_MS = 3_000;
const ROUND_MS = 45_000;

const held = new Map<string, AheadHeld>();

async function round(convex: ConvexReactClient): Promise<void> {
  const st = useInboxStore.getState();
  if (st.syncRole === "follower" || document.visibilityState !== "visible") return;
  const sessions: AheadSession[] = [];
  for (const { id, session } of warmOrder(st)) {
    const row = st.sessions[id] ?? session;
    if (isConvexId(id) && overviewEnabled(st, id)) sessions.push({ id, count: row?.message_count ?? 0 });
  }
  const ids = overviewsToFetch(sessions, held);
  if (!ids.length) return;
  const counts = new Map(sessions.map((s) => [s.id, s.count]));
  const rows = (await convex.query((api as any).sessionNarratives.forMany, { conversation_ids: ids })) as Array<{ conversation_id: string; covers: number }>;
  const covers = new Map(rows.map((r) => [r.conversation_id, r.covers]));
  for (const id of ids) held.set(id, { count: counts.get(id)!, covers: covers.get(id), tries: held.get(id)?.count === counts.get(id) ? held.get(id)!.tries + 1 : 1, asked: held.get(id)?.asked });
  if (rows.length) useInboxStore.getState().syncTable("sessionNarratives", rows.map((r) => ({ ...r, _id: r.conversation_id })));
  const without = ids.filter((id) => !covers.get(id) && !held.get(id)!.asked);
  if (!without.length) return;
  for (const id of without) held.get(id)!.asked = true;
  await convex.mutation((api as any).sessionNarrativeAsk.prepare, { conversation_ids: without });
}

export function OverviewAheadFeeder(): null {
  const convex = useConvex();
  useWatchEffect(() => {
    const run = () => { round(convex).catch(() => {}); };
    const first = setTimeout(run, FIRST_MS);
    const again = setInterval(run, ROUND_MS);
    return () => { clearTimeout(first); clearInterval(again); };
  }, [convex]);
  return null;
}
