// The time a card is good until (shared/contracts/decisionUntil.ts), on an ask and an edit: what the row stores, and
// telling whoever holds the card when an edit gives them less time than they last saw. What happens once the time passes
// is tellPassed.ts, run by the 15 minute sweep in hiddenCards.ts.
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { untilSooner, untilTime } from "@codecast/shared/contracts/decisionUntil";
import { emitNotification } from "../notificationRouter";
import { sessionLabel } from "./decisionRing";
import { fireRoleNeedsInput } from "./roleRouteUp";
import { normalizeTimezone } from "./teamDay";

type Ctx = { db: any; scheduler?: any };

/** What `cast decide --until` sends: the time and, optionally, what happens without an answer. */
export const untilInput = v.object({ at: v.number(), then: v.optional(v.string()) });

const quoted = (question: string) => (question.length > 120 ? `${question.slice(0, 117)}...` : question);

/** An edit or a re-ask left less time to answer than the card showed (`before` is the row as it was): tell each person
 *  who had it and still does, in their own time zone, and the lead who holds it. Somebody it reaches only now is asked
 *  with the new time, and a card nobody was asked yet has nobody to tell. Called last, on the card as it now stands. */
export async function tellSooner(ctx: Ctx, before: Doc<"session_decisions">, now: number): Promise<void> {
  const row: Doc<"session_decisions"> | null = await ctx.db.get(before._id);
  const next = row?.until;
  if (!row || !next || !untilSooner(before.until, next)) return;
  const conv: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  const reading = row.status === "checking" ? " Its words changed too, so it is back in the queue once they are read; it can be answered from its page now." : "";
  const queued: Doc<"decision_inbox">[] = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).collect();
  for (const { user_id: userId } of queued.filter((i) => i.status === "pending" && i.created_at < now)) {
    const zone = normalizeTimezone((await ctx.db.get(userId))?.timezone);
    const was = before.until ? `, moved from ${untilTime(before.until.at, zone)}` : "";
    await emitNotification(ctx as any, {
      event_type: "decision_time_moved",
      // No actor account: an agent's edit runs as its person, and a notice from oneself is dropped.
      actor_name: sessionLabel(conv),
      entity_type: "conversation",
      entity_id: String(row.conversation_id),
      conversation_id: row.conversation_id,
      decision_id: String(row._id),
      message: `needs an answer by ${untilTime(next.at, zone)}${was}: "${quoted(row.question)}"${reading}`,
      link: `/decisions/${row.short_id ?? row._id}`,
      recipient_ids: [userId],
    });
  }
  // The lead heard of it when it was asked; one still on its first read has not been asked of anybody.
  const asked = before.status === "pending" || before.held_delivery?.announce === false;
  if (asked && row.holder?.kind === "role") {
    await fireRoleNeedsInput(ctx as any, row.holder.id as Id<"org_roles">, {
      short_id: conv?.short_id ?? String(row.conversation_id).slice(0, 7),
      title: (conv?.title ?? "").slice(0, 80),
      why: "decision",
      since: now,
      decision: row.short_id ?? String(row._id),
      state: `Now needs an answer by ${untilTime(next.at, "UTC")}${row.status === "checking" ? ", once its new words are read" : ""}: ${row.question.split("\n")[0].slice(0, 150)}`,
    }, `decision-until:${row._id}:${next.at}:${now}`);
  }
}
