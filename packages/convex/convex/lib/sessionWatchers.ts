// The message and needs-input hooks of session watching (sessionWatch.ts):
// who subscribed to a session, and the batch an assistant reply opens. A leaf,
// so the writers that call them (messages, notifications) do not load
// sessionWatch.ts, which reaches conversations.ts.
import type { Doc, Id } from "../_generated/dataModel";
import type { SessionNotifySetting } from "./sessionWatch";
import type { MutationCtx } from "../_generated/server";
import { canAccessConversation } from "./access";
import { deliverSessionNotification, ringForDialog } from "./sessionNotify";
import { internal } from "../_generated/api";

export const WATCH_BATCH_MS = 20_000;

export async function watchersOf(ctx: { db: any }, conversationId: Id<"conversations">, levels: SessionNotifySetting[]) {
  const rows = await ctx.db
    .query("entity_subscriptions")
    .withIndex("by_entity", (q: any) => q.eq("entity_type", "conversation").eq("entity_id", conversationId.toString()))
    .collect();
  return rows.filter((r: any) => levels.includes(r.notify));
}

// The needs-input check calls this once it knows the session is waiting.
// Subscribers asked for every time, so none of the owner's quiet rules
// (pinned, spawned, schedule runs, machine turns, the digest) apply; a dead
// process is not a question, so "stopped"/"unresponsive" ring nobody.
// "all" subscribers already heard the reply itself from the activity batch, so
// they ring here only for a question or a permission prompt. Returns who was
// told, so the owner path below skips them.
export async function notifyNeedsInputWatchers(
  ctx: MutationCtx,
  conv: Doc<"conversations">,
  args: { kind: string; key: string; title: string; message: string },
): Promise<Set<string>> {
  const told = new Set<string>();
  if (args.kind === "stopped" || args.kind === "unresponsive") return told;
  const hard = args.kind === "awaiting_input" || args.kind === "permission_blocked";
  const watchers = await watchersOf(ctx, conv._id, hard ? ["needs_input", "all"] : ["needs_input"]);
  if (watchers.length === 0) return told;
  if (conv.watch_notified_key === args.key) {
    for (const w of watchers) told.add(w.user_id.toString());
    return told;
  }
  await ctx.db.patch(conv._id, { watch_notified_key: args.key });
  const type = args.kind === "permission_blocked" ? "permission_request" : "session_idle";
  const title = args.kind === "permission_blocked" ? `${args.title} · needs permission` : args.title;
  for (const w of watchers) {
    if (!(await canAccessConversation(ctx, w.user_id, conv))) continue;
    if (await deliverSessionNotification(ctx, w.user_id, conv._id, type, title, args.message, { watched: true })) {
      told.add(w.user_id.toString());
    }
  }
  return told;
}

/** The subscribers of a session that shows a terminal dialog, each rung once for
 *  it (ringForDialog). Returns who is covered; one whose settings hold the alert
 *  is not. */
export async function notifyDialogWatchers(ctx: MutationCtx, conv: Doc<"conversations">, title: string, message: string): Promise<Set<string>> {
  const told = new Set<string>();
  for (const w of await watchersOf(ctx, conv._id, ["needs_input", "all"])) {
    if ((await canAccessConversation(ctx, w.user_id, conv)) && (await ringForDialog(ctx, w.user_id, conv, title, message, true))) told.add(w.user_id.toString());
  }
  return told;
}

// Called by the message writers when assistant text lands. Opens a batch when
// none is open and someone subscribed to every message; the flush covers
// everything that landed in the meantime.
export async function noteWatchedActivity(ctx: MutationCtx, conv: Doc<"conversations">): Promise<void> {
  const now = Date.now();
  const due = conv.watch_flush_due_at;
  if (due && due > now) return;
  const watchers = await watchersOf(ctx, conv._id, ["all"]);
  if (watchers.length === 0) return;
  await ctx.db.patch(conv._id, {
    watch_flush_due_at: now + WATCH_BATCH_MS,
    ...(conv.watch_flushed_at ? {} : { watch_flushed_at: now - 60_000 }),
  });
  await ctx.scheduler.runAfter(WATCH_BATCH_MS, internal.sessionWatch.flushWatchedActivity, { conversation_id: conv._id });
}
