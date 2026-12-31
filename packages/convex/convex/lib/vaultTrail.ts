// A secret's trail (secret_events) as its readers see it: who, from which
// session, machine and trigger. secrets.ts decides who may read it.
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessConversation } from "./access";
import { claimMachineName } from "./deployClaim";
import { wordOf, type sessionLeftOut } from "./searchSelf";

export async function trailRows(ctx: any, userId: Id<"users">, evs: Doc<"secret_events">[], names: Map<string, string | undefined>, leftOut: ReturnType<typeof sessionLeftOut>) {
  const decisions = new Map<string, string | undefined>();
  for (const id of new Set(evs.map((e) => e.decision_id).filter(Boolean).map(String))) {
    decisions.set(id, ((await ctx.db.get(id as Id<"session_decisions">)) as any)?.short_id);
  }
  const convs = new Map<string, any>();
  for (const id of new Set(evs.map((e) => e.conversation_id).filter(Boolean).map(String))) {
    const c: any = await ctx.db.get(id as Id<"conversations">);
    // A session the viewer cannot open is named as a session, never by its title.
    // Nor by the title of one an agent is not told of (hiddenSessions).
    if (c) convs.set(id, (await canAccessConversation(ctx, userId, c)) ? { short_id: c.short_id, title: wordOf(c, "title", leftOut) } : { short_id: c.short_id });
  }
  const machines = new Map<string, string>();
  for (const e of evs) {
    const key = e.device_id && e.actor_user_id && `${e.actor_user_id}:${e.device_id}`;
    if (!key || machines.has(key)) continue;
    machines.set(key, claimMachineName(await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", e.actor_user_id).eq("device_id", e.device_id)).first(), e.device_id!));
  }
  return evs.map((e) => ({
    _id: String(e._id),
    kind: e.kind,
    at: e.at,
    purpose: e.purpose,
    detail: e.detail,
    actor_name: e.actor_user_id ? names.get(String(e.actor_user_id)) : undefined,
    conversation_id: e.conversation_id ? String(e.conversation_id) : undefined,
    session_short_id: e.conversation_id ? convs.get(String(e.conversation_id))?.short_id : undefined,
    session_title: e.conversation_id ? convs.get(String(e.conversation_id))?.title : undefined,
    decision_short_id: e.decision_id ? decisions.get(String(e.decision_id)) : undefined,
    machine: machines.get(`${e.actor_user_id}:${e.device_id}`),
    trigger: e.trigger,
    unknown_session: e.unknown_session,
  }));
}

/** The trigger a read names, when it is the caller's own. */
export async function callersTrigger(ctx: any, userId: Id<"users">, ref?: string): Promise<string | undefined> {
  if (!ref || !/^tr-\d+$/.test(ref)) return undefined;
  const task: Doc<"agent_tasks"> | null = await ctx.db.query("agent_tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
  return task && String(task.user_id) === String(userId) ? ref : undefined;
}
