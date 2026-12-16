// A person parks an open decision (the snoozeDecision side effect): until a time (snoozed_until), or until a task,
// plan or another decision finishes (parked_on), with an optional note on what it waits for (park_note; shared
// contracts decisionPark). The park is theirs alone: it sits on their queue row, takes the decision out of their
// queue, count, bell and digest (lib/decisionRing parkedNow, queueRowWaits), and leaves it waiting for everyone else.
// It comes back at its time (wakeSnoozed) or when its thing finishes (lib/decisionParkWake), whichever is first;
// readers also compare the time with now, so a late wake never hides it. The note stays after it comes back.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { findDecision, userMayRead } from "./lib/decisionAccess";
import { settleDecisionWaiting } from "./lib/decisionRing";
import { canAccessPlan, canAccessTask } from "./lib/access";
import { taskByRef } from "./lib/taskGraph";
import { cleanParkNote, parkTargetFinished, parseParkRef, type ParkedOn, type ParkRequest } from "@codecast/shared/contracts/decisionPark";

type Ctx = { db: any; scheduler?: any };

/** A park as a client sends it: the web hands the picked thing whole (store snoozeDecision paints it), the CLI its short
 *  id; the server reads only the id. A `note` key, even an empty one, sets or clears the note when it comes back. */
export type ParkWire = Omit<ParkRequest, "note" | "on"> & { note?: string | null; on?: string | { ref?: string } };

export type ParkResult = { snoozed_until: number | null; parked_on: ParkedOn | null; park_note: string | null };

/** The thing a park waits on, checked: one the person can read that has not finished, and not the decision itself. */
async function resolveParkOn(ctx: Ctx, userId: Id<"users">, decision: Doc<"session_decisions">, raw: string): Promise<ParkedOn | { error: string }> {
  const parsed = parseParkRef(raw);
  if (!parsed.ok) return { error: parsed.error };
  const { kind, ref } = parsed;
  let row: any = null;
  let readable = false;
  if (kind === "task") {
    row = await taskByRef(ctx as any, ref);
    readable = !!row && (await canAccessTask(ctx as any, userId, row));
  } else if (kind === "plan") {
    row = await ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
    readable = !!row && (await canAccessPlan(ctx as any, userId, row));
  } else {
    row = await findDecision(ctx, ref);
    readable = !!row && (await userMayRead(ctx as any, userId, row));
    if (row && String(row._id) === String(decision._id)) return { error: "A decision cannot wait on itself" };
  }
  if (!row || !readable) return { error: `${ref} not found` };
  if (parkTargetFinished(kind, row.status)) return { error: `${ref} is already ${row.status}: nothing would bring this back` };
  const title = kind === "decision" ? row.question : row.title;
  return { kind, id: String(row._id), ref, ...(title ? { title: String(title).slice(0, 120) } : {}) };
}

/** Park (or, with no time and no thing, bring back) this person's open decision. A new park replaces the last one,
 *  note included; bringing it back keeps the note unless the request names one. */
export async function snoozeCore(ctx: Ctx, userId: Id<"users">, decisionId: string, until: number | null, wire: ParkWire = {}): Promise<ParkResult | { error: string }> {
  const onRef = typeof wire.on === "string" ? wire.on : wire.on?.ref;
  const park: ParkRequest = { ...("note" in wire ? { note: wire.note ?? "" } : {}), ...(onRef ? { on: onRef } : {}) };
  const row = await findDecision(ctx, decisionId);
  if (!row) return { error: "Decision not found" };
  const queued = (await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).collect())
    .find((r: Doc<"decision_inbox">) => String(r.user_id) === String(userId) && r.status === "pending");
  if (!queued || row.status !== "pending") return { error: "Only an open decision in your queue can be parked" };
  const timed = until !== null && until > Date.now();
  let on: ParkedOn | null = null;
  if (park.on) {
    const got = await resolveParkOn(ctx, userId, row, park.on);
    if ("error" in got) return got;
    on = got;
  }
  if (!timed && !on) {
    // Bringing it back keeps the note, unless the request names one ("" clears it: an undo of a first park).
    const kept = park.note !== undefined ? cleanParkNote(park.note) : queued.park_note;
    await ctx.db.patch(queued._id, { snoozed_until: undefined, parked_on: undefined, park_note: kept });
    return { snoozed_until: null, parked_on: null, park_note: kept ?? null };
  }
  const note = cleanParkNote(park.note);
  await ctx.db.patch(queued._id, { snoozed_until: timed ? until! : undefined, parked_on: on ?? undefined, park_note: note });
  if (timed) await ctx.scheduler.runAt(until!, internal.decisionSnooze.wakeSnoozed, { inbox_id: queued._id, until: until! });
  // The bell stops saying it waits on them; a staged push or text re-checks the park before it goes.
  await settleDecisionWaiting(ctx, row.conversation_id, [userId]);
  return { snoozed_until: timed ? until! : null, parked_on: on, park_note: note ?? null };
}

/** A park's time: brings the row back if this is still the park that was set (a later park schedules its own),
 *  clearing a wait on a thing too, since whichever comes first ends the park. */
export const wakeSnoozed = internalMutation({
  args: { inbox_id: v.id("decision_inbox"), until: v.number() },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.inbox_id);
    if (row && row.snoozed_until === args.until) await ctx.db.patch(row._id, { snoozed_until: undefined, parked_on: undefined });
  },
});
