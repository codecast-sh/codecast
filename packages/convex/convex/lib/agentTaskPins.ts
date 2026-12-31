// The agent and account a trigger's runs launch on, as the backend holds them: what a write may set (the refusal the
// CLI and the apps share, contracts/triggerAgent) and what a daemon too old to honor them is told. A pin is a choice
// about who pays, so a run never starts on another account because a machine could not read it.
import { type Infer, v } from "convex/values";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { OLD_DAEMON_PIN_ERROR, definitionGoneReason, isPinFailure, type TriggerAgentChoice, type TriggerDefinitionLimits, runSummaryForOthers, triggerAgentRefusal, triggerClientOf, triggerNeedsNewDaemon, triggerRefusalOf, triggerRunsInSession } from "@codecast/shared/contracts/triggerAgent";
import type { Doc, Id } from "../_generated/dataModel";
import { heldKeysFor, workspaceKey } from "./access";
import { type TaskCtx, parkedRunKept, patchTask, rewriterOf } from "./agentTaskRows";

/** Throws the reason this agent, mode and pin cannot run. A hosted routine's agent is not a local client, and a row
 *  that sets none of them has nothing to check. */
export function refuseTaskAgent(choice: TriggerAgentChoice, plain = false): void {
  if (isHostedAgentType(choice.agent_type)) return;
  const refusal = triggerRefusalOf(choice); // an app's person reads the plain sentence, the command line the one that names its flags
  if (refusal) throw new Error(plain ? refusal.plain : refusal.cli);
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
  if (triggerRunsInSession(t)) {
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

// The client a trigger's `--as` definition names, read when the run is claimed. A trigger that names a definition and
// no agent stores no agent_type, so what runs follows the definition as it is now, edited or not.
/** The definition `name` the user can see (their personal one first, as `agent_definitions.resolve` orders them): the
 *  client it names and what it limits, or undefined when it does not exist. */
export async function definitionOf(ctx: { db: any }, userId: Id<"users">, name: string): Promise<(TriggerDefinitionLimits & { id: string; agent?: string }) | undefined> {
  const personal = workspaceKey({ type: "personal", userId });
  const keys = await heldKeysFor(ctx as any, userId);
  for (const key of [personal, ...[...keys].filter((k) => k !== personal)]) {
    const row: any | null = await ctx.db
      .query("agent_definitions")
      .withIndex("by_workspace_name", (q: any) => q.eq("workspace", key).eq("name", name))
      .first();
    if (row) return { id: String(row._id), name, agent: row.agent ?? undefined, mode: row.mode, tools: row.tools, disallowed_tools: row.disallowed_tools, subagents: row.subagents };
  }
  return undefined;
}

/** The `agent` of the definition `name`, or undefined when it names none or does not exist. */
export async function definitionClientOf(ctx: { db: any }, userId: Id<"users">, name: string): Promise<string | undefined> {
  return (await definitionOf(ctx, userId, name))?.agent;
}

/** The trigger as a claim hands it to the daemon, and what the run it starts or resumes may do. One answer for the first
 *  claim, a retried one and the old-daemon check, so they cannot differ on it. A run parked at a limit is resumed only
 *  while it is still what the trigger starts (parkedRunKept): otherwise the parked session is dropped and the run starts
 *  fresh on the trigger's settings as they are now. */
export async function claimView(ctx: TaskCtx, task: Doc<"agent_tasks">) {
  const definition = task.agent_definition ? await definitionOf(ctx, task.user_id, task.agent_definition) : undefined;
  const agent = task.agent_type ?? definition?.agent;
  const kept = await parkedRunKept(ctx, task, triggerClientOf(agent));
  return { row: { ...task, parked_run_session_uuid: kept ? task.parked_run_session_uuid : undefined, ...kept }, agent, definition };
}

/** Why a daemon that did not say it honors pins may not start this trigger, as the summary its log gets, or null. */
function oldDaemonRefusal(task: Doc<"agent_tasks">, { row, agent, definition }: Awaited<ReturnType<typeof claimView>>): string | null {
  if (task.originating_conversation_id) return null;
  const named = triggerClientOf(agent);
  const limited = triggerAgentRefusal({ agent_type: named === null ? "claude" : agent, storedAgent: task.agent_type, mode: task.mode, cc_account: row.cc_account, claude_profile: row.claude_profile, existing: true, definition });
  // An older daemon writes the run's script by the stored agent: exactly `codex` is Codex and all else is Claude. A Codex
  // run it is told of any other way (the definition's agent, a stored "Codex") it starts wrong, or on Claude.
  const misread = named === "codex" && task.agent_type !== "codex";
  if (misread || !!limited || triggerNeedsNewDaemon({ ...row, agent_type: agent })) return `Failed: ${OLD_DAEMON_PIN_ERROR}`;
  // An older daemon would run without the definition, and without the read-only mode it set.
  return task.agent_definition && !definition ? `Failed: ${definitionGoneReason(task.agent_definition)}` : null;
}

const saysRefusal = (task: Doc<"agent_tasks">, summary: string): boolean => task.last_run_summary === summary && task.last_run_failed === true;

/** What a due trigger is to the daemon that polls. "run" is handed out. A daemon that did not say it honors pins starts only
 *  the first few rows it is given, so one it may not start is never among them: "tell" is handed out behind the rest,
 *  once, so that its claim puts the reason on the trigger's log, and "skip" has it there already. */
export async function dueFor(ctx: TaskCtx, task: Doc<"agent_tasks">, runPins: boolean | undefined): Promise<"run" | "tell" | "skip"> {
  if (runPins) return "run";
  const refusal = oldDaemonRefusal(task, await claimView(ctx, task));
  return !refusal ? "run" : saysRefusal(task, refusal) ? "skip" : "tell";
}

/** A claim by a daemon that did not say it honors pins, of a trigger the newer clients made (its agent, possibly the one its
 *  definition names now, its pin or the pin of the run it resumes, or limits its client cannot hold): the run is not started
 *  and the failure is on the trigger's log. The schedule is left alone, because the trigger is any machine's to run and
 *  another one on a newer codecast must still find it due. The note is written once, not on every poll of the old one. */
export async function refusedForOldDaemon(ctx: TaskCtx, task: Doc<"agent_tasks">, runPins: boolean | undefined, view: Awaited<ReturnType<typeof claimView>>): Promise<boolean> {
  const summary = runPins ? null : oldDaemonRefusal(task, view);
  if (!summary) return false;
  if (!saysRefusal(task, summary)) await patchTask(ctx, task, { last_run_summary: summary, last_run_failed: true });
  return true;
}

/** What a copy of a trigger says of its original: which one it is, and the pin the person reviewed (none for a copy that is
 *  to run unpinned). */
export const copyOfValidator = v.object({ task_id: v.id("agent_tasks"), cc_account: v.optional(v.string()), claude_profile: v.optional(v.string()) });

/** What the web's create says of the pin: the one the person picked, or for a copy that keeps its original's, `copy_of`. */
export const CREATE_PIN_ARGS = { cc_account: v.optional(v.string()), claude_profile: v.optional(v.string()), copy_of: v.optional(copyOfValidator) };

/** A copy of a trigger, with the pin the person reviewed. The pin is taken only while the original, their own, still has
 *  exactly that one, read in the transaction that writes the copy: a pin is a choice about who pays, so one that moved or
 *  went is reviewed again. The definition must be the one the original runs as, since it may be what makes it read-only:
 *  a copy that cannot see it, or would find another of the same name, is refused. What the copy is must be runnable. */
export async function copiedWithPins<T extends { agent_type?: string | null; mode?: string | null; agent_definition?: string | null }>(ctx: { db: any }, userId: Id<"users">, args: T, from: Infer<typeof copyOfValidator> | undefined): Promise<T> {
  const original = from ? await ctx.db.get(from.task_id) : null;
  const reviewed = pinsOf(from ?? {});
  if (reviewed.cc_account || reviewed.claude_profile) {
    const now = original && String(original.user_id) === String(userId) ? pinsOf(original) : {};
    if (now.cc_account !== reviewed.cc_account || now.claude_profile !== reviewed.claude_profile) {
      throw new Error("What the original trigger runs on changed after you reviewed this copy, so nothing was set. Check what the copy runs on and set it again");
    }
  }
  if (from && args.agent_definition) {
    const mine = await definitionOf(ctx, userId, args.agent_definition);
    const theirs = original?.agent_definition === args.agent_definition && String(original.user_id) !== String(userId) ? await definitionOf(ctx, original.user_id, args.agent_definition) : mine;
    if (!mine || theirs?.id !== mine.id) throw new Error(`The agent definition "${args.agent_definition}" this trigger runs as is not one you have, so a copy would run without its limits. Nothing was set`);
  }
  // One of them at most: a pin picked for the copy is not the original's, so a request with both says two things about who pays.
  const picked = pinsOf(args as { cc_account?: string; claude_profile?: string });
  if (Object.keys(picked).length && Object.keys(reviewed).length) throw new Error("A copy keeps its original's pin or takes another one, not both. Nothing was set");
  const copy = { ...args, ...reviewed };
  await refuseTaskAgentFor(ctx, userId, copy, true);
  return copy;
}

/** refuseTaskAgent with the trigger's definition read in: a read-only mode or tool limits the definition carries must
 *  hold on the client the run lands on, which the definition may name itself when the trigger names none. */
export async function refuseTaskAgentFor(
  ctx: { db: any },
  userId: Id<"users">,
  choice: { agent_type?: string | null; mode?: string | null; cc_account?: string | null; claude_profile?: string | null; agent_definition?: string | null; existing?: boolean },
  plain = false,
): Promise<void> {
  const definition = choice.agent_definition ? await definitionOf(ctx, userId, choice.agent_definition) : undefined;
  refuseTaskAgent({ ...choice, agent_type: choice.agent_type || definition?.agent, storedAgent: choice.agent_type, definition }, plain);
}

// What a trigger runs and where are one account's (ct-96220): the precheck is
// a shell command its daemon runs, the home and target are the sessions it
// lands in, and the prompt, agent, checkout and permissions are what a run
// starts with. The event it waits for is read as that account too: a channel,
// mail or messages the editor may not see. Anyone who may manage a trigger
// still pauses, cancels, runs, reschedules and retitles it; a person changing
// what it runs must be the account rewriterOf names. The server's own rewrites
// of a role's routines (a prompt brought up to date) are not a person's and pass.
const RUN_FIELD_WORDS: Record<string, string> = {
  watch: "watch priority", precheck: "precheck", precheck_mode: "precheck", originating_conversation_id: "the session it runs in", target_conversation_id: "the thread it posts to",
  prompt: "prompt", agent_type: "agent", model: "model", agent_definition: "agent definition", cc_account: "account", claude_profile: "profile", project_path: "checkout", mode: "permissions",
  created_device_id: "machine", event_filter: "event",
};

export async function assertMayRewrite(ctx: TaskCtx, task: Doc<"agent_tasks">, changed: string[], userId: Id<"users">): Promise<void> {
  const words = [...new Set(changed.map((k) => RUN_FIELD_WORDS[k]).filter(Boolean))];
  if (!words.length) return;
  const rewriter = await rewriterOf(ctx, task);
  if (String(rewriter.userId) === String(userId)) return;
  const what = words.join(", ");
  throw new Error(rewriter.seat
    ? `Only the account running this role's session can change its ${what}: it runs on that machine`
    : `Only the trigger's owner can change its ${what}: it runs on their machine`);
}

/** A failed run's detail as the arming session reads it, which a team may see: a pin failure names the owner's
 *  account or profile and the accounts they saved, so it says only that the pin was not available. Any other failure keeps
 *  its words, without the pin's name. The trigger's own
 *  log keeps the names (only its owner reads it, `runSummaryForOthers` scrubs it for everyone else). */
export function failureForArmingSession(task: Pick<Doc<"agent_tasks">, "cc_account" | "claude_profile">, detail: string | undefined): string | undefined {
  return detail && isPinFailure(detail) ? "the account or profile this trigger is pinned to was not available" : runSummaryForOthers(detail, task);
}
