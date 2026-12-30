// A close stops the triggers that inject into its session
// (cancelTasksBoundToConversation). A message that brings the session back
// restores them as a restore by hand does, except one-time triggers whose time
// has passed, and tells the session in the same wake what came back and what
// did not. A machine wake (origin "scheduler") and a delivery that outlived the
// close are not messages to a closed session: they leave the close's time on
// the row, so the next message does it.
import type { Doc, Id } from "../_generated/dataModel";
import { formatSessionMessage, isHostedAgentType, triggerEventLabel } from "@codecast/shared/contracts";
import { insertEnqueuedPendingMessage, type PendingMessageDeliveryAllocation } from "../pendingMessageWrites";
import { SYSTEM_SENDER } from "../sendAttribution";
import { restoreTasksCanceledOnKill, type TaskCtx } from "./agentTaskRows";

// Listed one by one in the note; a session can hold hundreds.
const NOTE_ROWS = 40;

type StoppedConversation = Pick<Doc<"conversations">, "_id" | "user_id" | "agent_type"> & Partial<Pick<Doc<"conversations">, "inbox_killed_at" | "triggers_stopped_at">>;

const utc = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const handleOf = (t: Doc<"agent_tasks">) => t.short_id ?? String(t._id);
const nameOf = (t: Doc<"agent_tasks">) => JSON.stringify((t.display_title?.trim() || t.title).replace(/\s+/g, " ").slice(0, 100));

function section(head: string, rows: Doc<"agent_tasks">[], when: (t: Doc<"agent_tasks">) => string): string | null {
  if (!rows.length) return null;
  const lines = rows.slice(0, NOTE_ROWS).map((t) => `- ${handleOf(t)} ${nameOf(t)}, ${when(t)}`);
  if (rows.length > NOTE_ROWS) lines.push(`- and ${rows.length - NOTE_ROWS} more`);
  return [head, ...lines].join("\n");
}

const nextRun = (t: Doc<"agent_tasks">) =>
  t.schedule_type === "event" ? (t.event_filter ? `on ${triggerEventLabel(t.event_filter)}` : "on its event") : t.run_at ? `next ${utc(t.run_at)}` : "no time set";

/** What the woken session reads; null when the close stopped nothing it has to hear of. */
export function closedTriggersNote(closedAt: number, r: Record<"armed" | "paused" | "overdue", Doc<"agent_tasks">[]>, hosted: boolean): string | null {
  if (!r.armed.length && !r.paused.length && !r.overdue.length) return null;
  return [
    `This session was closed at ${utc(closedAt)}, which stopped its triggers. A message has now brought it back.`,
    section("Armed again:", r.armed, nextRun),
    section("Paused again, as they were before the close:", r.paused, nextRun),
    section("Still stopped, because their one time passed while the session was closed. They will not run by themselves:", r.overdue, (t) => (t.run_at ? `was due ${utc(t.run_at)}` : "was due at once")),
    r.overdue.length && !hosted
      ? `Decide which of these are still wanted. This arms them again, and each then runs within about a minute: cast trigger resume ${r.overdue.map(handleOf).join(" ")}`
      : null,
  ].filter(Boolean).join("\n\n");
}

/** The close's time on a row a machine wake is about to un-kill, so the next message still finds it. */
export function keepStoppedTime(conversation: Pick<StoppedConversation, "inbox_killed_at" | "triggers_stopped_at">): { triggers_stopped_at?: number } {
  return conversation.inbox_killed_at && !conversation.triggers_stopped_at ? { triggers_stopped_at: conversation.inbox_killed_at } : {};
}

/** Call before a message to `conversation` is inserted; the returned fields go
 *  into the patch that un-kills it. The note takes its place ahead of the
 *  message. `held`: the caller releases held rows once its own message has its
 *  place, so a person's message is not put ahead of the note. */
export async function restoreTriggersOnMessage(
  ctx: TaskCtx,
  conversation: StoppedConversation,
  wake: { origin?: string | null },
  allocate: (clientId: string) => Promise<PendingMessageDeliveryAllocation | null>,
  opts: { held?: boolean } = {},
): Promise<{ triggers_stopped_at?: number | undefined }> {
  if (wake.origin === "scheduler") return keepStoppedTime(conversation);
  // The earlier of the two when a second close followed a machine wake.
  const closedAt = conversation.triggers_stopped_at ?? conversation.inbox_killed_at;
  if (!closedAt) return {};
  const restored = await restoreTasksCanceledOnKill(ctx, conversation.user_id, conversation._id, { leaveOverdue: true });
  // What an earlier close left stopped was told then.
  restored.overdue = restored.overdue.filter((t) => t.canceled_on_kill_at! >= closedAt);
  const note = closedTriggersNote(closedAt, restored, isHostedAgentType(conversation.agent_type));
  if (note) {
    const clientId = `closed-triggers:${conversation._id}:${conversation.inbox_killed_at ?? closedAt}`;
    const delivery = await allocate(clientId);
    const now = Date.now();
    await insertEnqueuedPendingMessage(ctx as Parameters<typeof insertEnqueuedPendingMessage>[0], {
      conversationId: conversation._id,
      fromUserId: conversation.user_id as Id<"users">,
      ownerUserId: conversation.user_id,
      content: formatSessionMessage("unknown", note, { name: SYSTEM_SENDER, intent: "inform" }),
      clientId,
      // The queue goes by this time: a tie with the message would leave the order open.
      createdAt: now - 1,
      held: opts.held,
      ...(delivery ? { delivery } : {}),
    });
  }
  return conversation.triggers_stopped_at ? { triggers_stopped_at: undefined } : {};
}
