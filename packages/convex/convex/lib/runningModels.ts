import { fleetModels } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { onClaudeAccount } from "./liveStations";

// The models a decision for this user's fleet weighs (fleetModels): the ones
// most of their Claude sessions run, read from the sessions active in the last
// half hour (the fleet a switch moves) plus any parked ones passed in, so a
// model-scoped week ("Fable") moves the fleet only when most of it runs that model.
const RUNNING_MODELS_WINDOW_MS = 30 * 60 * 1000;

export async function runningClaudeModels(
  ctx: { db: any },
  userId: Id<"users">,
  now: number,
  parked: readonly Doc<"conversations">[] = [],
): Promise<string[]> {
  const recent: Doc<"conversations">[] = await ctx.db
    .query("conversations")
    .withIndex("by_user_updated", (q: any) => q.eq("user_id", userId).gt("updated_at", now - RUNNING_MODELS_WINDOW_MS))
    .order("desc")
    .take(100);
  const sessions = new Map<string, Doc<"conversations">>();
  for (const c of [...recent, ...parked]) sessions.set(String(c._id), c);
  // A profile session's subagents name its provider's models too.
  const profiled = new Set([...sessions.values()].filter((c) => !onClaudeAccount(c)).map((c) => String(c._id)));
  const counted = [...sessions.values()].filter((c) => onClaudeAccount(c) && !profiled.has(String(c.parent_conversation_id)));
  return fleetModels(counted.flatMap((c) => (c.agent_type !== "codex" && c.model ? [c.model] : [])));
}
