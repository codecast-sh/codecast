// The agent and account a trigger's runs launch on, as the backend holds them: what a write may set (the refusal the
// CLI and the apps share, contracts/triggerAgent) and what a daemon too old to honor them is told. A pin is a choice
// about who pays, so a run never starts on another account because a machine could not read it.
import { isHostedAgentType } from "@codecast/shared/contracts";
import { OLD_DAEMON_PIN_ERROR, type TriggerDefinitionLimits, runSummaryForOthers, triggerAgentRefusal } from "@codecast/shared/contracts/triggerAgent";
import type { Doc, Id } from "../_generated/dataModel";
import { heldKeysFor, workspaceKey } from "./access";
import { type TaskCtx, patchTask, projectRunsInline } from "./agentTaskRows";

/** Throws the reason this agent, mode and pin cannot run. A hosted routine's agent is not a local client, and a row
 *  that sets none of them has nothing to check. */
export function refuseTaskAgent(choice: { agent_type?: string | null; mode?: string | null; cc_account?: string | null; claude_profile?: string | null; existing?: boolean; definition?: TriggerDefinitionLimits | null }): void {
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

/** A trigger as another person sees it: which account or profile pays for its runs is its owner's business (a
 *  conversation keeps the same to its owner), so the names go, a bare `pinned` says there is one, and a failed run's
 *  summary that names them is worded without. The owner's own row is returned as it is. Every path that returns a
 *  trigger or one of its edit snapshots goes through this. */
export function pinsForViewer<T extends { cc_account?: string | null; claude_profile?: string | null; last_run_summary?: string | null }>(row: T, isOwn: boolean): T & { pinned?: true } {
  if (isOwn) return row;
  const { cc_account: _account, claude_profile: _profile, ...rest } = row;
  const summary = runSummaryForOthers(row.last_run_summary, row);
  const hidden = { ...rest, ...(row.last_run_summary ? { last_run_summary: summary } : {}) };
  return (_account || _profile ? { ...hidden, pinned: true } : hidden) as unknown as T & { pinned?: true };
}

/** The pins a write carries, with "" (the edit's way to clear one) read as none. */
export function pinsOf(args: { cc_account?: string | null; claude_profile?: string | null }): { cc_account?: string; claude_profile?: string } {
  return {
    ...(args.cc_account?.trim() ? { cc_account: args.cc_account.trim() } : {}),
    ...(args.claude_profile?.trim() ? { claude_profile: args.claude_profile.trim() } : {}),
  };
}

/** A daemon that did not say it honors pins and the newer clients claimed this trigger: the run is not started and the
 *  failure is on the trigger's log. The schedule is left alone, because the trigger is any machine's to run and another
 *  machine on a newer codecast must still find it due; the note is written once, not on every poll of the old one. */
export async function refuseOldDaemonClaim(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<null> {
  const summary = `Failed: ${OLD_DAEMON_PIN_ERROR}`;
  if (task.last_run_summary !== summary || task.last_run_failed !== true) await patchTask(ctx, task, { last_run_summary: summary, last_run_failed: true });
  return null;
}

// The client a trigger's `--as` definition names, read when the run is claimed. A trigger that names a definition and
// no agent stores no agent_type, so what runs follows the definition as it is now, edited or not.
/** The definition `name` the user can see (their personal one first, as `agent_definitions.resolve` orders them): the
 *  client it names and what it limits, or undefined when it does not exist. */
export async function definitionOf(ctx: { db: any }, userId: Id<"users">, name: string): Promise<(TriggerDefinitionLimits & { agent?: string }) | undefined> {
  const personal = workspaceKey({ type: "personal", userId });
  const keys = await heldKeysFor(ctx as any, userId);
  for (const key of [personal, ...[...keys].filter((k) => k !== personal)]) {
    const row: any | null = await ctx.db
      .query("agent_definitions")
      .withIndex("by_workspace_name", (q: any) => q.eq("workspace", key).eq("name", name))
      .first();
    if (row) return { name, agent: row.agent ?? undefined, mode: row.mode, tools: row.tools, disallowed_tools: row.disallowed_tools, subagents: row.subagents };
  }
  return undefined;
}

/** The `agent` of the definition `name`, or undefined when it names none or does not exist. */
export async function definitionClientOf(ctx: { db: any }, userId: Id<"users">, name: string): Promise<string | undefined> {
  return (await definitionOf(ctx, userId, name))?.agent;
}

/** refuseTaskAgent with the trigger's definition read in: a read-only mode or tool limits the definition carries must
 *  hold on the client the run lands on, which the definition may name itself when the trigger names none. */
export async function refuseTaskAgentFor(
  ctx: { db: any },
  userId: Id<"users">,
  choice: { agent_type?: string | null; mode?: string | null; cc_account?: string | null; claude_profile?: string | null; agent_definition?: string | null; existing?: boolean },
): Promise<void> {
  const definition = choice.agent_definition ? await definitionOf(ctx, userId, choice.agent_definition) : undefined;
  refuseTaskAgent({ ...choice, agent_type: choice.agent_type || definition?.agent, definition });
}
