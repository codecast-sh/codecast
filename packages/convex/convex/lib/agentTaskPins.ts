// The agent and account a trigger's runs launch on, as the backend holds them: what a write may set (the refusal the
// CLI and the apps share, contracts/triggerAgent) and what a daemon too old to honor them is told. A pin is a choice
// about who pays, so a run never starts on another account because a machine could not read it.
import { isHostedAgentType } from "@codecast/shared/contracts";
import { OLD_DAEMON_PIN_ERROR, triggerAgentRefusal } from "@codecast/shared/contracts/triggerAgent";
import type { Doc } from "../_generated/dataModel";
import { type TaskCtx, patchTask, projectRunsInline } from "./agentTaskRows";

/** Throws the reason this agent, mode and pin cannot run. A hosted routine's agent is not a local client, and a row
 *  that sets none of them has nothing to check. */
export function refuseTaskAgent(choice: { agent_type?: string | null; mode?: string | null; cc_account?: string | null; claude_profile?: string | null }): void {
  if (isHostedAgentType(choice.agent_type)) return;
  const refusal = triggerAgentRefusal(choice);
  if (refusal) throw new Error(refusal);
}

/** A trigger that runs inside a session (bound with --for, a project's main session, a role's seat) is a turn of that
 *  session, which keeps the account and profile it already runs on: a pin there would be stored and ignored. Throws
 *  when the trigger has one. */
export function refusePinInSession(t: {
  cc_account?: string | null;
  claude_profile?: string | null;
  originating_conversation_id?: unknown;
  role_id?: unknown;
  project_id?: unknown;
  project_spawn?: boolean | null;
}): void {
  if (!t.cc_account && !t.claude_profile) return;
  const inSession = !!t.originating_conversation_id || !!t.role_id || projectRunsInline({ project_id: t.project_id as never, project_spawn: t.project_spawn ?? undefined });
  if (inSession) {
    throw new Error("A trigger that runs inside a session keeps the account that session runs on, so it takes no --account or --profile: add --spawn to start a fresh session for each run, or remove the pin");
  }
}

/** The pins a write carries, with "" (the edit's way to clear one) read as none. */
export function pinsOf(args: { cc_account?: string | null; claude_profile?: string | null }): { cc_account?: string; claude_profile?: string } {
  return {
    ...(args.cc_account?.trim() ? { cc_account: args.cc_account.trim() } : {}),
    ...(args.claude_profile?.trim() ? { claude_profile: args.claude_profile.trim() } : {}),
  };
}

/** A daemon that did not say it honors pins and the newer clients claimed this trigger: the run is not started, the
 *  failure is on the trigger's log, and the next try is `retry` (an hour out, on the trigger's cadence). Returns the
 *  claim's answer, which is none. */
export async function refuseOldDaemonClaim(ctx: TaskCtx, task: Doc<"agent_tasks">, retry: Record<string, unknown>): Promise<null> {
  await patchTask(ctx, task, { ...retry, last_run_summary: `Failed: ${OLD_DAEMON_PIN_ERROR}`, last_run_failed: true });
  return null;
}
