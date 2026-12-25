// The terminal's own dialog (a trust prompt, a setup question, an account
// check), told from the agent's question by the `terminalDialog` mark the
// daemon puts on its card and never by its words. It is stamped on the
// session as its message lands and ends with the next message, the daemon's
// close included. An agent's message is held behind it, so only a person can
// answer (lib/dialogPeople sends it to them), and one person is rung once for
// the same dialog on the same machine while any session still shows it.
import { deviceDisplayName, endedEscalationPatch, fnv1a32, openDialogOf } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { HEARTBEAT_ALIVE_MS, NEEDS_INPUT_AUQ_CHECK_DELAY_MS } from "../inboxFilters";
import { isPersonAnswer } from "./askAnswer";
import { personTurnStampPatch } from "./userSend";

type Db = { db: any };
type Message = { role?: string; timestamp?: number; tool_calls?: Array<{ name: string; input?: unknown }> };

export function dialogIn(message: Message | null | undefined): { question?: string; options?: Array<{ label?: string }> } | null {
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

/** What openDialogOf reads, as an inbox row carries it. */
export const dialogRowFields = (conv: any) => ({
  dialog_count: (conv.dialog_count ?? null) as number | null,
  dialog_key: (conv.dialog_key ?? null) as string | null,
  dialog_machine: (conv.dialog_machine ?? null) as string | null,
});

/** The stamps of the dialog `message` opens on `conv` at `messageCount`. */
async function dialogStamps(ctx: Db, conv: any, messageCount: number, message: Message, dialog: NonNullable<ReturnType<typeof dialogIn>>): Promise<Record<string, unknown>> {
  const device = conv.owner_device_id
    ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", conv.owner_device_id)).first()
    : null;
  const same = [dialog.question ?? "", ...(dialog.options ?? []).map((o) => o.label ?? "")].join("\n");
  return {
    dialog_count: messageCount,
    dialog_key: `${conv.owner_device_id ?? conv._id}:${fnv1a32(same).toString(16)}`,
    dialog_machine: device ? deviceDisplayName(device) : undefined,
    dialog_at: message.timestamp ?? Date.now(),
    dialog_route: undefined,
  };
}

/** The stamps of the wait that stands, moved to `messageCount`: what landed is
 *  older than what the session shows, so it ended nothing. The marks of who was told about it carry the count too. */
function carriedStamps(conv: any, messageCount: number): Record<string, unknown> {
  const from = conv.message_count ?? 0;
  const moved = (key: unknown) => (typeof key === "string" && key.startsWith(`${from}:`) ? `${messageCount}${key.slice(String(from).length)}` : key);
  const marks = ["needs_input_notified_key", "hand_wake_notified_key"].filter((k) => moved(conv[k]) !== conv[k]);
  return {
    ...(conv.dialog_count != null ? { dialog_count: messageCount } : {}),
    ...(conv.wait_up_count != null && from <= conv.wait_up_count ? { wait_up_count: messageCount } : {}),
    ...Object.fromEntries(marks.map((k) => [k, moved(conv[k])])),
  };
}

/** The conversation's wait stamps once `messages` bring it to `messageCount`:
 *  what ended comes off, and a dialog the newest message opens goes on. */
export async function waitStampsPatch(ctx: Db, conv: any, messageCount: number, messages: Message[]): Promise<Record<string, unknown>> {
  const newest = messages.reduce<Message | undefined>((a, b) => (a && (a.timestamp ?? Infinity) > (b.timestamp ?? Infinity) ? a : b), undefined);
  if (openDialogOf(conv) && conv.dialog_at != null && (newest?.timestamp ?? Infinity) <= conv.dialog_at) return carriedStamps(conv, messageCount);
  const dialog = dialogIn(newest);
  return { ...endedEscalationPatch(conv, messageCount), ...(dialog ? await dialogStamps(ctx, conv, messageCount, newest!, dialog) : {}) };
}

const CLOSED_AT_TERMINAL = new Set(["Closed in the terminal", "Timed out in the terminal"]);

/** The daemon learns that a dialog left the screen a minute or more after it
 *  did, or at its next start. When the session has said something since, that
 *  close belongs right behind its card: as the newest message it would read as
 *  the reply to a question the agent asked in between. It is stored there and
 *  moves nothing else. Null for every other batch. */
export async function writeLateDialogClose(ctx: Db, conv: any, messages: Array<Message & { message_uuid?: string; content?: string; tool_results?: Array<{ tool_use_id: string; content: string }> }>) {
  const [close] = messages;
  const result = close?.tool_results?.[0];
  if (messages.length !== 1 || !close.message_uuid || close.content || !result?.tool_use_id.startsWith("interactive-prompt-") || !CLOSED_AT_TERMINAL.has(result.content)) return null;
  const byUuid = (uuid: string) => ctx.db.query("messages").withIndex("by_conversation_uuid", (q: any) => q.eq("conversation_id", conv._id).eq("message_uuid", uuid)).first();
  const [card, stored, newest] = await Promise.all([
    byUuid(result.tool_use_id), byUuid(close.message_uuid),
    ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id)).order("desc").first(),
  ]);
  if (!card || stored || newest._id === card._id) return null;
  const id: Id<"messages"> = await ctx.db.insert("messages", { conversation_id: conv._id, message_uuid: close.message_uuid, role: "user", content: "", tool_results: [result], timestamp: card.timestamp });
  const count = (conv.message_count ?? 0) + 1;
  await ctx.db.patch(conv._id, {
    message_count: count, ...carriedStamps(conv, count), transcript_revision: (conv.transcript_revision ?? 0) + 1,
    ...(isPersonAnswer(result) ? personTurnStampPatch(conv, close.timestamp ?? Date.now()) : {}),
  });
  return { inserted: 1, ids: [id] };
}

/** An open question landed: the needs-input check runs shortly. A dialog's
 *  card the daemon sent again updates a message already here, which stamps
 *  nothing on the way in, so an unstamped one is stamped now. */
export async function scheduleAskCheck(ctx: Db & { scheduler: any }, conversationId: Id<"conversations">): Promise<void> {
  const conv = await ctx.db.get(conversationId);
  if (conv && !openDialogOf(conv)) {
    const newest = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conversationId)).order("desc").first();
    const dialog = dialogIn(newest);
    if (dialog) await ctx.db.patch(conversationId, await dialogStamps(ctx, conv, conv.message_count ?? 0, newest, dialog));
  }
  await ctx.scheduler.runAfter(NEEDS_INPUT_AUQ_CHECK_DELAY_MS, internal.notifications.checkNeedsInput, { conversation_id: conversationId });
}

const alertsFor = (ctx: Db, userId: Id<"users">, key: string) =>
  ctx.db.query("dialog_alerts").withIndex("by_user_dialog", (q: any) => q.eq("user_id", userId).eq("dialog_key", key));

/** The session is alive and still shows the dialog the row was written for. */
async function stillShows(ctx: Db, row: any): Promise<boolean> {
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv || conv.inbox_killed_at || openDialogOf(conv)?.key !== row.dialog_key || conv.dialog_at !== row.dialog_at) return false;
  const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  return !!session && Date.now() - session.last_heartbeat < HEARTBEAT_ALIVE_MS;
}

/** This person was already rung for the dialog `conv` shows, and a session
 *  covered by that alert still shows it. Rows of sessions past it are swept. */
export async function dialogAlertStands(ctx: Db, userId: Id<"users">, conv: any): Promise<boolean> {
  const dialog = openDialogOf(conv);
  if (!dialog) return false;
  let stands = false;
  for (const row of await alertsFor(ctx, userId, dialog.key).take(100)) {
    if (await stillShows(ctx, row)) stands = true;
    else await ctx.db.delete(row._id);
  }
  return stands;
}

/** This person is covered for the dialog `conv` shows: rung, or their alert for
 *  the same one still stands. */
export async function recordDialogAlert(ctx: Db, userId: Id<"users">, conv: any): Promise<void> {
  const dialog = openDialogOf(conv);
  if (!dialog) return;
  const rows = await alertsFor(ctx, userId, dialog.key).take(100);
  if (rows.some((r: any) => String(r.conversation_id) === String(conv._id) && r.dialog_at === conv.dialog_at)) return;
  await ctx.db.insert("dialog_alerts", { user_id: userId, dialog_key: dialog.key, conversation_id: conv._id, dialog_at: conv.dialog_at });
}
