// The time a card is good until (shared/contracts/decisionUntil.ts), on an ask and an edit: what the row stores, and
// telling whoever holds the card when an edit gives them less time than they last saw. What happens once the time passes
// is tellPassed.ts, run by the 15 minute sweep in hiddenCards.ts.
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { untilSooner, untilTime, type DecisionUntil } from "@codecast/shared/contracts/decisionUntil";
import { emitNotification } from "../notificationRouter";
import { sessionLabel } from "./decisionRing";
import { fireRoleNeedsInput } from "./roleRouteUp";
import { normalizeTimezone } from "./teamDay";

type Ctx = { db: any; scheduler?: any };

/** What `cast decide --until` sends: the time and, optionally, what happens without an answer. */
export const untilInput = v.object({ at: v.number(), then: v.optional(v.string()) });

const quoted = (question: string) => (question.length > 120 ? `${question.slice(0, 117)}...` : question);

/** An edit left less time to answer: tell each person whose queue holds the card, in their own time zone, and the lead
 *  who holds it if one does. A card nobody was asked yet (its first read) has nobody to tell. */
export async function tellSooner(ctx: Ctx, row: Doc<"session_decisions">, next: DecisionUntil | undefined, now: number): Promise<void> {
  if (!next || !untilSooner(row.until, next)) return;
  const conv: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  const queued: Doc<"decision_inbox">[] = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).collect();
  for (const userId of new Set(queued.filter((i) => i.status === "pending").map((i) => i.user_id))) {
    const zone = normalizeTimezone((await ctx.db.get(userId))?.timezone);
    const was = row.until ? `, moved from ${untilTime(row.until.at, zone)}` : "";
    await emitNotification(ctx as any, {
      event_type: "decision_time_moved",
      // No actor account: an agent's edit runs as its person, and a notice from oneself is dropped.
      actor_name: sessionLabel(conv),
      entity_type: "conversation",
      entity_id: String(row.conversation_id),
      conversation_id: row.conversation_id,
      decision_id: String(row._id),
      message: `needs an answer by ${untilTime(next.at, zone)}${was}: "${quoted(row.question)}"`,
      link: `/decisions/${row.short_id ?? row._id}`,
      recipient_ids: [userId],
    });
  }
  if (row.status === "pending" && row.holder?.kind === "role") {
    await fireRoleNeedsInput(ctx as any, row.holder.id as Id<"org_roles">, {
      short_id: conv?.short_id ?? String(row.conversation_id).slice(0, 7),
      title: (conv?.title ?? "").slice(0, 80),
      why: "decision",
      since: now,
      decision: row.short_id ?? String(row._id),
      state: `Now needs an answer by ${untilTime(next.at, "UTC")}: ${row.question.split("\n")[0].slice(0, 150)}`,
    }, `decision-until:${row._id}:${next.at}`);
  }
}
