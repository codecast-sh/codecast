// The agent and account a trigger's runs launch on, as the backend holds them: what a write may set (the refusal the
// CLI and the apps share, contracts/triggerAgent) and what a daemon too old to honor them is told. A pin is a choice
// about who pays, so a run never starts on another account because a machine could not read it.
import { type Infer, v } from "convex/values";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { OLD_DAEMON_PIN_ERROR, PIN_NEVER_FALLS_BACK, TRIGGER_PROFILE_FIELDS, definitionGoneReason, isPinFailure, type TriggerAgentChoice, type TriggerDefinitionLimits, type TriggerPins, runSummaryForOthers, triggerAgentRefusal, triggerClientOf, triggerHasNewProfile, triggerHasPin, triggerNeedsNewDaemon, triggerProfileFieldOf, triggerRefusalOf, triggerRunsInSession } from "@codecast/shared/contracts/triggerAgent";
import type { Doc, Id } from "../_generated/dataModel";
import { heldKeysFor, workspaceKey } from "./access";
import { type TaskCtx, patchTask, rewriterOf } from "./agentTaskRows";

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
export function refusePinInSession(t: TriggerPins & {
  originating_conversation_id?: unknown;
  role_id?: unknown;
  project_id?: unknown;
  project_spawn?: boolean | null;
}): void {
  if (!triggerHasPin(t)) return;
  if (triggerRunsInSession(t)) {
    throw new Error("A trigger that runs inside a session keeps the account that session runs on, so it takes no --account or --profile: add --spawn to start a fresh session for each run, or remove the pin");
  }
}

/** A trigger as another person sees it: which account or profile pays for its runs is its owner's business (a
 *  conversation keeps the same to its owner), so the names go, a bare `pinned` says there is one, and a failed run's
 *  summary that names them is worded without. The owner's own row is returned as it is. Every path that returns a
 *  trigger or one of its edit snapshots goes through this. */
export function pinsForViewer<T extends TriggerPins & { last_run_summary?: string | null }>(row: T, isOwn: boolean): T & { pinned?: true } {
  if (isOwn) return row;
  const rest: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const field of PIN_FIELDS) delete rest[field];
  const summary = runSummaryForOthers(row.last_run_summary, row);
  const hidden = { ...rest, ...(row.last_run_summary ? { last_run_summary: summary } : {}) };
  return (triggerHasPin(row) ? { ...hidden, pinned: true } : hidden) as unknown as T & { pinned?: true };
}

/** Every field a trigger row holds a pin in: the account, and one profile per client. */
export const PIN_FIELDS = ["cc_account", ...TRIGGER_PROFILE_FIELDS] as const;
type PinField = (typeof PIN_FIELDS)[number];

/** The pins a write carries, with "" (the edit's way to clear one) read as none. */
export function pinsOf(args: TriggerPins): { [K in PinField]?: string } {
  const out: { [K in PinField]?: string } = {};
  for (const field of PIN_FIELDS) if (args[field]?.trim()) out[field] = args[field]!.trim();
  return out;
}

/** The pin fields a write may carry: `profile` is `--profile`, whose kind follows the agent the trigger runs. */
export const PIN_ARGS = { cc_account: v.optional(v.string()), claude_profile: v.optional(v.string()), codex_profile: v.optional(v.string()), opencode_profile: v.optional(v.string()), profile: v.optional(v.string()) };
export type PinArgs = TriggerPins & { profile?: string };

/** `profile` and a named client's profile in one write are two answers to one question, so neither is picked. */
function refuseTwoProfiles(args: PinArgs): void {
  const named = args.profile === undefined ? undefined : TRIGGER_PROFILE_FIELDS.find((f) => args[f] !== undefined);
  if (named) throw new Error(`Pass profile or ${named}, not both`);
}

/** A create's `profile` (`--profile <id>`) as the field of the client the trigger runs: claude's, opencode's or codex's
 *  own, by the agent it names or the definition it runs as. A client with no profiles gets claude's, which the refusal
 *  then says is for claude runs. */
export async function withProfileField<T extends PinArgs & { agent_type?: string | null; agent_definition?: string | null }>(ctx: { db: any }, userId: Id<"users">, args: T): Promise<Omit<T, "profile">> {
  refuseTwoProfiles(args);
  const { profile: given, ...rest } = args;
  const profile = given?.trim();
  if (!profile) return rest;
  const agent = args.agent_type || (args.agent_definition ? await definitionClientOf(ctx, userId, args.agent_definition) : undefined);
  return { ...rest, [triggerProfileFieldOf(agent)]: profile };
}

/** What an edit's pin arguments set on the row: `""` clears one, and `profile` (`--profile`) sets the profile of the
 *  client the trigger will run (the agent this edit names, else the stored one, else the definition's) and clears the
 *  profiles of the others, so changing the agent and the profile in one edit leaves nothing of the old client behind.
 *  An edit of the agent alone keeps the old client's profile, which the refusal then names. */
export async function pinPatchOf(ctx: { db: any }, task: Pick<Doc<"agent_tasks">, "user_id" | "agent_type" | "agent_definition">, args: PinArgs & { agent_type?: string; agent_definition?: string }): Promise<{ [K in PinField]?: string | undefined }> {
  refuseTwoProfiles(args);
  const patch: { [K in PinField]?: string | undefined } = {};
  for (const field of PIN_FIELDS) if (args[field] !== undefined) patch[field] = args[field]!.trim() || undefined;
  if (args.profile === undefined) return patch;
  const definition = args.agent_definition !== undefined ? args.agent_definition : task.agent_definition;
  const agent = (args.agent_type !== undefined ? args.agent_type : task.agent_type) || (definition ? await definitionClientOf(ctx, task.user_id, definition) : undefined);
  for (const field of TRIGGER_PROFILE_FIELDS) patch[field] = undefined;
  patch[triggerProfileFieldOf(agent)] = args.profile.trim() || undefined;
  return patch;
}

/** The pins a row holds, as the snapshot of an edit keeps them. */
export const pinSnapshotOf = (t: TriggerPins): { [K in PinField]?: string } => Object.fromEntries(PIN_FIELDS.map((f) => [f, t[f] ?? undefined]));

/** The keys of an edit that change what a run launches on or as, which the refusal and a parked run read. */
export const PIN_AND_AGENT_KEYS: readonly string[] = ["agent_type", "mode", ...PIN_FIELDS, "agent_definition"];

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

/** Whether a run parked at a limit is still the one the trigger starts, and what its claim then carries (undefined: not
 *  the same run, start fresh on the trigger's settings as they are now). `cc_pin_fixed` on the run's conversation says
 *  whose pin it holds: true is the trigger's, kept only while it equals the trigger's pin now, and undefined is a run
 *  that never had one. false is a person's: they moved the run off the pin (a switch, a profile pick), so it resumes
 *  on the account and profile its own conversation holds, which the returned override puts on the claim in place of the
 *  trigger's. A client that is not claude never resumes. A run whose conversation has not synced yet is the trigger's own. */
async function parkedRunKept(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "user_id" | "parked_run_session_uuid" | "cc_account" | "claude_profile">, client: string | null): Promise<Record<string, unknown> | undefined> {
  const uuid = task.parked_run_session_uuid;
  if (!uuid || (client !== "claude" && client !== null)) return undefined;
  const conv = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", uuid)).filter((q: any) => q.eq(q.field("user_id"), task.user_id)).first();
  if (!conv) return {};
  // A run holds an account or a profile, never both (the daemon refuses a claim that carries both). A profile on the
  // conversation wins: it is what a person's pick left there, and an account beside it is only a restart's own pin.
  const own = conv.claude_profile ? { cc_account: undefined, claude_profile: conv.claude_profile as string } : { cc_account: conv.cc_account || undefined, claude_profile: undefined };
  if (conv.cc_pin_fixed === false) return own;
  const same = (conv.cc_account || undefined) === (task.cc_account || undefined) && (conv.claude_profile || undefined) === (task.claude_profile || undefined);
  if (conv.cc_pin_fixed === true) return same ? {} : undefined;
  if (!task.cc_account && !task.claude_profile) return {};
  return conv.cc_account && conv.cc_account_auto !== true ? own : undefined;
}

/** Why a Codex profile run parked at a limit cannot be taken up, in the words of the trigger's log. A pin is never moved to
 *  another profile or machine to get around it, and nothing in them names the profile, so what a non-owner reads names none. */
const parkedThreadRefusal = (why: string): { parked_run_refusal: string } => ({ parked_run_refusal: `${why}, so it was not continued and nothing was started in its place. ${PIN_NEVER_FALLS_BACK}` });

/** What a claim carries of a Codex run under a profile that stopped at a usage limit (undefined: the parked id is dropped and
 *  the run starts over, as for a daemon that does not say it takes the thread up). The run continues in its own thread, and
 *  that thread is the only place it can: its conversation must still be the trigger's profile's, on the machine that claims
 *  it. Whatever else it is, the claim says why and the daemon fails the firing with that, leaving the thread as it stands:
 *  a run that did half its work would do it twice on a new thread. The thread stays on the trigger for the whole firing (renewLease
 *  leaves it), and only the firing's end takes it, so a daemon lost for good leaves it for the next one: a retry may put a second
 *  frame into the same thread, which reads its own history. The owner's own edits never get here (parkedRunDroppedBy). */
async function codexParkedKept(ctx: TaskCtx, task: Doc<"agent_tasks">, from: DaemonSays & { device_id?: string }): Promise<Record<string, unknown> | undefined> {
  const uuid = task.parked_run_session_uuid;
  if (!uuid || !from.codex_parked_resume) return undefined;
  const conv = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", uuid)).filter((q: any) => q.eq(q.field("user_id"), task.user_id)).first();
  if (!conv) return parkedThreadRefusal("The run's session is not on the server");
  if ((conv.codex_profile || undefined) !== task.codex_profile) return parkedThreadRefusal("The run's thread now runs under another Codex profile than the trigger's");
  if (from.device_id && conv.owner_device_id && conv.owner_device_id !== from.device_id) return parkedThreadRefusal("The run's thread is on another machine");
  return { parked_run_conversation_id: String(conv._id) };
}

/** The trigger as a claim hands it to the daemon, and what the run it starts or resumes may do. One answer for the first
 *  claim, a retried one and the old-daemon check, so they cannot differ on it. A run parked at a limit is resumed only
 *  while it is still what the trigger starts (parkedRunKept): otherwise the parked session is dropped and the run starts
 *  fresh on the trigger's settings as they are now. */
export async function claimView(ctx: TaskCtx, task: Doc<"agent_tasks">, from: DaemonSays & { device_id?: string } = {}) {
  const definition = task.agent_definition ? await definitionOf(ctx, task.user_id, task.agent_definition) : undefined;
  const agent = task.agent_type ?? definition?.agent;
  const client = triggerClientOf(agent);
  const kept = client === "codex" && task.codex_profile ? await codexParkedKept(ctx, task, from) : await parkedRunKept(ctx, task, client);
  // A row parked before parked_run_at existed gets its mark here, and the claim saves it: once the parked id goes, the mark alone says
  // that this firing is a waiting run's (heldRun).
  const parked_run_at = task.parked_run_at ?? (task.parked_run_session_uuid ? Date.now() : undefined);
  return { row: { ...task, parked_run_at, parked_run_session_uuid: kept ? task.parked_run_session_uuid : undefined, ...kept }, agent, definition };
}

/** What a daemon says of itself when it polls or claims: `run_pins` that it keeps a trigger's account and Claude profile pins,
 *  `profile_pins` that it also knows the Codex and OpenCode ones (a daemon without it would start such a run on the
 *  machine's own login, so it is told what an older one is told), and `codex_profile_runs` that it starts a Codex run in
 *  its profile's app-server (a daemon with `profile_pins` alone knows the pin but refuses the run, and is told so in the
 *  same words). `codex_parked_resume` says it takes up the thread of a Codex profile run parked at a limit, which one without it is
 *  not handed (it starts such a run over, as before). */
export type DaemonSays = { run_pins?: boolean; profile_pins?: boolean; codex_profile_runs?: boolean; codex_parked_resume?: boolean };
export const DAEMON_SAYS_ARGS = { run_pins: v.optional(v.boolean()), profile_pins: v.optional(v.boolean()), codex_profile_runs: v.optional(v.boolean()), codex_parked_resume: v.optional(v.boolean()) };
const honors = (says: DaemonSays, task: TriggerPins): boolean => !!says.run_pins && (!triggerHasNewProfile(task) || !!says.profile_pins) && (!task.codex_profile || !!says.codex_profile_runs);

/** Why a daemon that did not say it honors pins may not start this trigger, as the summary its log gets, or null. */
function oldDaemonRefusal(task: Doc<"agent_tasks">, { row, agent, definition }: Awaited<ReturnType<typeof claimView>>): string | null {
  if (task.originating_conversation_id) return null;
  const named = triggerClientOf(agent);
  const limited = triggerAgentRefusal({ agent_type: named === null ? "claude" : agent, storedAgent: task.agent_type, mode: task.mode, ...pinsOf(row), existing: true, definition });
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
export async function dueFor(ctx: TaskCtx, task: Doc<"agent_tasks">, says: DaemonSays): Promise<"run" | "tell" | "skip"> {
  if (honors(says, task)) return "run";
  const refusal = oldDaemonRefusal(task, await claimView(ctx, task));
  return !refusal ? "run" : saysRefusal(task, refusal) ? "skip" : "tell";
}

/** A claim by a daemon that did not say it honors pins, of a trigger the newer clients made (its agent, possibly the one its
 *  definition names now, its pin or the pin of the run it resumes, or limits its client cannot hold): the run is not started
 *  and the failure is on the trigger's log. The schedule is left alone, because the trigger is any machine's to run and
 *  another one on a newer codecast must still find it due. The note is written once, not on every poll of the old one. */
export async function refusedForOldDaemon(ctx: TaskCtx, task: Doc<"agent_tasks">, says: DaemonSays, view: Awaited<ReturnType<typeof claimView>>): Promise<boolean> {
  const summary = honors(says, task) ? null : oldDaemonRefusal(task, view);
  if (!summary) return false;
  if (!saysRefusal(task, summary)) await patchTask(ctx, task, { last_run_summary: summary, last_run_failed: true });
  return true;
}

/** What a copy of a trigger says of its original: which one it is, and the pin the person reviewed (none for a copy that is
 *  to run unpinned). */
export const copyOfValidator = v.object({ task_id: v.id("agent_tasks"), cc_account: v.optional(v.string()), claude_profile: v.optional(v.string()), codex_profile: v.optional(v.string()), opencode_profile: v.optional(v.string()) });

/** What the web's create says of the pin: the one the person picked, or for a copy that keeps its original's, `copy_of`. */
export const CREATE_PIN_ARGS = { cc_account: v.optional(v.string()), claude_profile: v.optional(v.string()), codex_profile: v.optional(v.string()), opencode_profile: v.optional(v.string()), copy_of: v.optional(copyOfValidator) };

/** A copy of a trigger, with the pin the person reviewed. The pin is taken only while the original, their own, still has
 *  exactly that one, read in the transaction that writes the copy: a pin is a choice about who pays, so one that moved or
 *  went is reviewed again. The definition must be the one the original runs as, since it may be what makes it read-only:
 *  a copy that cannot see it, or would find another of the same name, is refused. What the copy is must be runnable. */
export async function copiedWithPins<T extends { agent_type?: string | null; mode?: string | null; agent_definition?: string | null }>(ctx: { db: any }, userId: Id<"users">, args: T, from: Infer<typeof copyOfValidator> | undefined): Promise<T> {
  const original = from ? await ctx.db.get(from.task_id) : null;
  const reviewed = pinsOf(from ?? {});
  if (triggerHasPin(reviewed)) {
    const now: TriggerPins = original && String(original.user_id) === String(userId) ? pinsOf(original) : {};
    if (PIN_FIELDS.some((field) => now[field] !== reviewed[field])) {
      throw new Error("What the original trigger runs on changed after you reviewed this copy, so nothing was set. Check what the copy runs on and set it again");
    }
  }
  if (from && args.agent_definition) {
    const mine = await definitionOf(ctx, userId, args.agent_definition);
    const theirs = original?.agent_definition === args.agent_definition && String(original.user_id) !== String(userId) ? await definitionOf(ctx, original.user_id, args.agent_definition) : mine;
    if (!mine || theirs?.id !== mine.id) throw new Error(`The agent definition "${args.agent_definition}" this trigger runs as is not one you have, so a copy would run without its limits. Nothing was set`);
  }
  // One of them at most: a pin picked for the copy is not the original's, so a request with both says two things about who pays.
  const picked = pinsOf(args as TriggerPins);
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
  choice: TriggerPins & { agent_type?: string | null; mode?: string | null; agent_definition?: string | null; existing?: boolean },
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
  prompt: "prompt", agent_type: "agent", model: "model", agent_definition: "agent definition", cc_account: "account", claude_profile: "profile", codex_profile: "profile", opencode_profile: "profile", project_path: "checkout", mode: "permissions",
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
export function failureForArmingSession(task: TriggerPins, detail: string | undefined): string | undefined {
  return detail && isPinFailure(detail) ? "the account or profile this trigger is pinned to was not available" : runSummaryForOthers(detail, task);
}
