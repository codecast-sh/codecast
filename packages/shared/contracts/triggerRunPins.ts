// What a trigger's run carries on its own conversation row: whether the run began that conversation, and the pins it
// keeps. Apart from triggerAgent.ts because only the server asks: the CLI loads that one on every start.

/** Whether `conv` is the conversation the claim in flight began, and not a session that existed before it (a parked run
 *  it resumes included: that run keeps the pins it began with) or the one the trigger was armed from. */
export function beganWithThisRun(
  task: { firing_claimed_at?: number; created_by_conversation_id?: unknown },
  conv: { _id: unknown; _creationTime: number },
): boolean {
  if (task.created_by_conversation_id && String(task.created_by_conversation_id) === String(conv._id)) return false;
  return conv._creationTime >= (task.firing_claimed_at ?? 0);
}

/** The pins a trigger's run carries on its own conversation row, for a spawned run only (an inject trigger has no
 *  run of its own). Every later launch of the run reads its account and profile from that row: a person's reply,
 *  a revived pane, limit recovery. `cc_pin_fixed` tells the account rules (resumePinFor, the switch and the model
 *  room moves) that this pin is a choice about who pays and is never moved to an account with room. */
export function runPinsOf(
  task: { cc_account?: string; claude_profile?: string; codex_profile?: string; opencode_profile?: string; originating_conversation_id?: unknown },
  conv: { cc_account?: string; claude_profile?: string; codex_profile?: string; opencode_profile?: string; cc_pin_fixed?: boolean; cc_account_auto?: boolean },
): Record<string, unknown> {
  // A Codex or OpenCode run is no Claude account's: its profile goes on the row unless the row already has one, which
  // is the one the run launched under and keeps whatever a later edit of the trigger says. cc_pin_fixed is false: no
  // Claude account rule holds the run, and a reader who is not the trigger's owner is told no profile name (pinKeptFrom).
  if (!task.originating_conversation_id && !task.claude_profile && !task.cc_account) {
    const pinned = (["codex_profile", "opencode_profile"] as const).filter((f) => task[f]);
    if (!pinned.length || conv.cc_pin_fixed !== undefined) return {};
    return { ...Object.fromEntries(pinned.filter((f) => !conv[f]).map((f) => [f, task[f]])), cc_pin_fixed: false };
  }
  // The pin a run started with is the pin it keeps: a later edit of the trigger, or taking its pin away, changes the
  // next run and leaves this one on what it was launched under.
  if (conv.cc_pin_fixed !== undefined || task.originating_conversation_id || (!task.cc_account && !task.claude_profile)) return {};
  const patch: Record<string, unknown> = {};
  if (conv.cc_account !== task.cc_account) patch.cc_account = task.cc_account;
  if (conv.claude_profile !== task.claude_profile) patch.claude_profile = task.claude_profile;
  patch.cc_pin_fixed = true;
  if (conv.cc_account_auto === true) patch.cc_account_auto = false;
  return patch;
}
