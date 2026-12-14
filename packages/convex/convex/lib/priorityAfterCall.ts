// A call's summary landed (transcripts setSummary): what each person on it
// gets. A person in the priority-sessions rollout in the call's team gets the
// call listener (priorityListener listen), which runs once per call and person
// however often the summary lands (its run row carries the call). Everyone
// else gets today's pass (passAfterCall), on every final summary as before.
// Leaf, no function definitions.

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { passAfterCall } from "./priorityPassSchedule";
import { inRollout } from "./prioritySessionGate";

/** The most people on one call a landed summary acts for. */
const CALL_PASS_PEOPLE = 16;

/**
 * Each person the call counts as in (spoke, was filmed, or ran the scribe, as
 * priorityPassInputs passReadsCall reads it): the listener for one in the
 * rollout (it skips a call it already ran on for them), else their pass in
 * the call's team.
 */
export async function afterCallLanded(
  ctx: { db: any; scheduler?: any },
  t: Pick<Doc<"transcripts">, "_id" | "participants" | "recorded_people" | "started_by" | "team_id">,
): Promise<void> {
  if (!ctx.scheduler) return;
  const workspace = `team:${t.team_id}`;
  const people = new Set<string>([...(t.participants ?? []).map((p) => String(p.id)), ...(t.recorded_people ?? []).map(String), String(t.started_by)]);
  for (const id of [...people].slice(0, CALL_PASS_PEOPLE)) {
    const user = ctx.db.normalizeId("users", id);
    if (!user) continue;
    if (!(await inRollout(ctx, user, workspace))) await passAfterCall(ctx, user, workspace);
    else await ctx.scheduler.runAfter(0, (internal as any).priorityListener.listen, { user_id: user, transcript_id: t._id });
  }
}
