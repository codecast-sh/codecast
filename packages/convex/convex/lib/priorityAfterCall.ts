// A call's summary landed (transcripts setSummary): each person on it, where
// priorities are on in the call's team, gets the call listener
// (priorityListener listen), which runs once per call and person however often
// the summary lands (its run row carries the call) and decides whether it reads
// the call for them (priorityCallReads listenerReadsCall). It alone starts
// priorities from the call; the daily pass reads the same call for the work the
// person's priorities hold (lib/priorityPass PassCall `listened`).
// Leaf, no function definitions.

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { prioritiesOn } from "./priorityPassSchedule";

/** The most people on one call a landed summary acts for. */
const CALL_PASS_PEOPLE = 16;

/**
 * Each person the call counts as in (spoke, was filmed, or ran the scribe, as
 * priorityCallReads passReadsCall reads it): the listener, which skips a call
 * it already ran on for them.
 */
export async function afterCallLanded(
  ctx: { db: any; scheduler?: any },
  t: Pick<Doc<"transcripts">, "_id" | "participants" | "recorded_people" | "started_by" | "team_id">,
): Promise<void> {
  if (!ctx.scheduler) return;
  if (!(await prioritiesOn(ctx, `team:${t.team_id}`))) return;
  const people = new Set<string>([...(t.participants ?? []).map((p) => String(p.id)), ...(t.recorded_people ?? []).map(String), String(t.started_by)]);
  for (const id of [...people].slice(0, CALL_PASS_PEOPLE)) {
    const user = ctx.db.normalizeId("users", id);
    if (user) await ctx.scheduler.runAfter(0, (internal as any).priorityListener.listen, { user_id: user, transcript_id: t._id });
  }
}
