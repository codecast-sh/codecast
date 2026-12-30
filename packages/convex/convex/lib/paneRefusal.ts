import { isClosedSession } from "@codecast/shared/contracts";
import { Id } from "../_generated/dataModel";

// A daemon wrote a message into a session's terminal TMUX_PASTE_WRITE_CAP
// times, it never appeared at the prompt, and no write got an Enter: the
// agent provably never had it. The pane is deaf (a wedged TUI, a machine too
// loaded to draw the paste before the check gives up). On 2026-11-11 the
// Union roles on a laptop at load 170-200 went deaf this way and stayed deaf:
// each message was cancelled, its notice landed in the deaf session itself,
// and its sender was told it "stays queued".
//
// An unattended seat (a role's standing session, a workspace anchor, a session
// a run started) has no person watching its pane, so it recovers itself: one
// restart in a fresh pane and the message sent again as a new row (a fresh write budget; never
// a duplicate, since nothing was submitted). At most once per window, so a
// pane that stays deaf after a restart is not restarted in a loop: the next
// refusal marks the session's error and tells the sender instead.
export const PANE_RECOVERY_WINDOW_MS = 30 * 60_000;

export const PANE_REFUSED_ERROR = "Its terminal is not taking input, and a restart did not fix it. Its machine may be overloaded: move it to another machine.";

export type PaneRefusalPlan = { kind: "recover" } | { kind: "give_up"; markError: boolean };

export function planPaneRefusal(
  conv: { standing_role_id?: unknown; anchor_id?: unknown; inbox_killed_at?: number; inbox_closed_at?: number; inbox_dismissed_at?: number; pane_recovered_at?: number },
  now: number,
  runWorker = false,
): PaneRefusalPlan {
  const unattended = runWorker || !!(conv.standing_role_id || conv.anchor_id);
  if (!unattended || conv.inbox_killed_at || isClosedSession(conv)) return { kind: "give_up", markError: false };
  if (conv.pane_recovered_at && now - conv.pane_recovered_at < PANE_RECOVERY_WINDOW_MS) return { kind: "give_up", markError: true };
  return { kind: "recover" };
}

// A session a run started (its reviewer, its fixer): a child of the run's own log. A session that launches or hosts a
// run holds a workflow_run_id too, and is a person's, so that field says nothing here; nor is one a person took over.
// ct-121974's reviewer never got its brief and read as working, so its run waited on it until its owner looked.
export async function isRunWorker(ctx: { db: any }, conv: { parent_conversation_id?: unknown; inbox_adopted_at?: number }): Promise<boolean> {
  if (!conv.parent_conversation_id || conv.inbox_adopted_at) return false;
  return !!(await ctx.db.get(conv.parent_conversation_id))?.is_workflow_primary;
}

// The pane took a message again: whatever error the refusal wrote is no longer true.
export async function clearPaneRefused(ctx: { db: any }, conversationId: Id<"conversations">): Promise<void> {
  const conv = await ctx.db.get(conversationId);
  if (!conv?.pane_refused_at) return;
  await ctx.db.patch(conversationId, {
    pane_refused_at: undefined,
    ...(conv.session_error === PANE_REFUSED_ERROR ? { session_error: undefined } : {}),
  });
}
