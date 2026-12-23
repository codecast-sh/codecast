// The terminal's own dialog (a trust prompt, a setup question, an account
// check), told from the agent's question by the `terminalDialog` mark the
// daemon puts on its card and never by its words. It is stamped on the
// session as its message lands and ends with the next message, the daemon's
// close included. An agent's message is held behind it, so only a person can
// answer: performNeedsInputCheck sends it past an agent owner to the
// session's people, and one person is rung once for the same dialog on the
// same machine while one still stands. A leaf module.
import { deviceDisplayName, endedEscalationPatch, fnv1a32, openDialogOf } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { HEARTBEAT_ALIVE_MS } from "../inboxFilters";

type Db = { db: any };
type Message = { role?: string; timestamp?: number; tool_calls?: Array<{ name: string; input?: unknown }> };

function dialogIn(message: Message | undefined): { question?: string; options?: Array<{ label?: string }> } | null {
  const call = message?.role === "assistant" ? message.tool_calls?.find((tc) => tc.name === "AskUserQuestion") : undefined;
  if (!call) return null;
  try {
    const input: any = typeof call.input === "string" ? JSON.parse(call.input) : call.input;
    const question = input?.questions?.[0];
    return question?.terminalDialog === true ? question : null;
  } catch {
    return null;
  }
}

/** The conversation's wait stamps once `messages` bring it to `messageCount`:
 *  what ended comes off, and a dialog the newest message opens goes on. */
export async function waitStampsPatch(ctx: Db, conv: any, messageCount: number, messages: Message[]): Promise<Record<string, unknown>> {
  const ended = endedEscalationPatch(conv, messageCount);
  const dialog = dialogIn(messages.reduce<Message | undefined>((a, b) => (a && (a.timestamp ?? 0) > (b.timestamp ?? 0) ? a : b), undefined));
  if (!dialog) return ended;
  const device = conv.owner_device_id
    ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", conv.owner_device_id)).first()
    : null;
  const same = [dialog.question ?? "", ...(dialog.options ?? []).map((o) => o.label ?? "")].join("\n");
  return {
    ...ended,
    dialog_count: messageCount,
    dialog_key: `${conv.owner_device_id ?? conv._id}:${fnv1a32(same).toString(16)}`,
    dialog_machine: device ? deviceDisplayName(device) : undefined,
  };
}

/** The alert this person already had for the same dialog on the same machine
 *  still stands: its session is alive and shows it. */
export async function dialogAlertStands(ctx: Db, userId: Id<"users">, conv: any): Promise<boolean> {
  const dialog = openDialogOf(conv);
  if (!dialog) return false;
  const row = await alertRow(ctx, userId, dialog.key);
  if (!row) return false;
  const first = await ctx.db.get(row.conversation_id);
  if (!first || first.inbox_killed_at || openDialogOf(first)?.key !== dialog.key || first.dialog_count !== row.dialog_count) return false;
  const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", first._id)).first();
  return !!session && Date.now() - session.last_heartbeat < HEARTBEAT_ALIVE_MS;
}

/** This person was rung for the dialog `conv` shows. */
export async function recordDialogAlert(ctx: Db, userId: Id<"users">, conv: any): Promise<void> {
  const dialog = openDialogOf(conv);
  if (!dialog) return;
  const row = await alertRow(ctx, userId, dialog.key);
  if (row) await ctx.db.patch(row._id, { conversation_id: conv._id, dialog_count: conv.dialog_count });
  else await ctx.db.insert("dialog_alerts", { user_id: userId, dialog_key: dialog.key, conversation_id: conv._id, dialog_count: conv.dialog_count });
}

const alertRow = (ctx: Db, userId: Id<"users">, key: string) =>
  ctx.db.query("dialog_alerts").withIndex("by_user_dialog", (q: any) => q.eq("user_id", userId).eq("dialog_key", key)).first();
