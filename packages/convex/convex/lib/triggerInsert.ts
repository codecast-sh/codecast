// Creating a trigger (insertTask) and arming a role's event trigger, with the
// checks a new trigger passes. A leaf, so the role route up (lib/roleRouteUp)
// and the other writers arm triggers without loading agentTasks.ts.
import { type TaskCtx, followArmedTrigger, projectQuiet, patchTask, scheduleProjectFire } from "./agentTaskRows";
import { armedTriggerKindFor } from "../dormancy";
import { type HostedRoutine, hostedRoutineRefusal, hostedOwnerRefusal, hostedHomeStamp, hostedWallCadence } from "../assistant/routines";
import type { Doc, Id } from "../_generated/dataModel";
import { isHostedAgentType, isChatTriggerEvent, isPageTriggerEvent, projectChannelRefusal, normalizeRepository, DEPLOY_LIVE_EVENT, DEPLOY_FAILED_EVENT } from "@codecast/shared/contracts";
import { sourceFilterAdmits } from "@codecast/shared/contracts/ingest";
import type { EventFilter } from "./eventFilterValidator";
import { canAccessProject } from "./access";
import { makePermanent, parseWorkspaceKey, workspaceGrantsAccess } from "./accessKeys";
import { mainSessionRefusal, mainSessionFor } from "./projectMainSession";
import { nextShortId } from "../counters";
import { internal } from "../_generated/api";
import { type RoleEventSpec, findRoleEventTrigger } from "./orgRoutine";
import { createDataContext } from "../data";
import { triggerSourceName } from "./ingestScope";
import { canAccessChannel } from "../chatAccess";
import { type PinArgs, pinsOf, refusePinInSession, refuseTaskAgentFor, withProfileField } from "./agentTaskPins";

export const DEFAULT_MAX_RETRIES = 3;

export const DEFAULT_MAX_RUNTIME_MS = 10 * 60 * 1000;

// Every path that creates or arms a routine (create, an edit to its home or
// schedule, resume, activate, run now on a paused one) refuses one a hosted
// conversation does not allow: a routine its owner did not set, or one the
// owner's plan does not cover (assistant/routines.ts). Arming paths pass the
// status the routine is moving to.
export async function assertRoutineAllowed(ctx: TaskCtx, routine: HostedRoutine & HostedThreads) {
  const refusal = await hostedRoutineRefusal(ctx, routine) ?? await hostedThreadRefusal(ctx, routine);
  if (refusal) throw new Error(refusal);
}

export type HostedThreads = {
  target_conversation_id?: Id<"conversations"> | string | null;
  created_by_conversation_id?: Id<"conversations"> | string | null;
};

// A hosted conversation's transcript is written by its turn engine alone
// (messages.refuseHostedTranscriptWrite), so a trigger never names one as the
// thread its results are posted to, and names one as its creator (whose run
// outcomes it is woken with) only when the trigger's owner owns it.
export async function hostedThreadRefusal(ctx: TaskCtx, routine: HostedThreads & { user_id: Id<"users"> }): Promise<string | null> {
  const target = routine.target_conversation_id ? await ctx.db.get(routine.target_conversation_id as Id<"conversations">) : null;
  if (target && isHostedAgentType(target.agent_type)) {
    return "A run's result cannot be posted into a hosted assistant conversation";
  }
  return hostedOwnerRefusal(ctx, routine.user_id, [routine.created_by_conversation_id]);
}

export interface NewTaskArgs extends PinArgs {
  title: string;
  prompt: string;
  context_summary?: string;
  originating_conversation_id?: string;
  target_conversation_id?: string;
  created_by_conversation_id?: string;
  created_by_session_uuid?: string;
  project_path?: string;
  agent_type?: string;
  model?: string;
  agent_definition?: string;
  /** The saved Claude account or the profile (of the client the run is) a spawned run launches on (agentTaskPins). */
  created_device_id?: string;
  schedule_type: "once" | "recurring" | "event";
  run_at?: number;
  interval_ms?: number;
  event_filter?: EventFilter;
  mode?: string;
  max_runtime_ms?: number;
  max_retries?: number;
  watch?: boolean;
  precheck?: string;
  precheck_mode?: "changes" | "state";
  wake_creator?: boolean;
  /** The org role whose routine this is. */
  role_id?: Id<"org_roles">;
  /** The project this trigger feeds; with project_spawn its runs spawn, else they are turns in its main session. */
  project_id?: Id<"projects">;
  project_spawn?: boolean;
  /** Created paused (org-hire.md H8): a routine a person activates later. Never for event triggers. */
  status?: "scheduled" | "paused";
  /** The weekdays (0 is Sunday) a hosted routine runs on, at run_at's time
   *  of day (assistant/routines.ts hostedWallCadence). */
  weekdays?: number[];
  /** A description written for the person (a hosted routine's summary, as
   *  its approval card showed it). Given, it is the row's display_summary
   *  and no distillation runs. */
  display_summary?: string;
}

export function assertWatchFits(task: Pick<NewTaskArgs, "watch" | "schedule_type" | "interval_ms" | "precheck" | "project_id" | "project_spawn">, hosted: boolean) {
  if (!task.watch) return;
  if (hosted) throw new Error("A hosted session has no machine to run a watch precheck. Use --spawn or choose a session on a machine.");
  if (task.schedule_type !== "recurring" || !task.interval_ms || !Number.isFinite(task.interval_ms) || task.interval_ms <= 0 || !task.precheck?.trim()) {
    throw new Error("--watch requires --every and a nonempty --precheck. Use --no-watch to remove the watch first.");
  }
  if (task.project_id && !task.project_spawn) throw new Error("A project watch needs --spawn to run its precheck.");
}

export async function insertTask(ctx: TaskCtx, userId: Id<"users">, given: NewTaskArgs, opts: { plain?: boolean } = {}) {
  const args: NewTaskArgs = await withProfileField(ctx, userId, given); // `--profile`: the profile of the client the run is
  // Every row any writer inserts passes the one check a client's limits are held to: the one stored Codex run that keeps
  // going unfenced (agent_type exactly "codex", mode propose) is never one made from here on.
  await refuseTaskAgentFor(ctx, userId, args, opts.plain);
  const hosted = !!(await hostedHomeStamp(ctx, args.originating_conversation_id));
  assertWatchFits(args, hosted);
  assertPrecheckModeFits(args.schedule_type, args.precheck?.trim() ? args.precheck_mode : undefined);
  if (args.schedule_type === "recurring" && !args.interval_ms) {
    throw new Error("interval_ms required for recurring tasks");
  }
  if (args.schedule_type === "event" && !args.event_filter) {
    throw new Error("event_filter required for event tasks");
  }

  if (args.status === "paused" && args.schedule_type === "event") {
    throw new Error("An event trigger cannot be created paused");
  }

  const now = Date.now();
  // A row created paused carries no run_at: activation (applyActivate) sets
  // the first run one interval out, so nothing fires until a person acts.
  const paused = args.status === "paused";
  // A routine said as a time of day keeps it; its first run is the first slot
  // on or after the one asked for (a weekdays routine asked for on a Saturday
  // starts Monday).
  const wall = await hostedWallCadence(ctx, { user_id: userId, hosted, schedule_type: args.schedule_type, interval_ms: args.interval_ms, run_at: args.run_at || now, weekdays: args.weekdays });
  const run_at = args.schedule_type === "event" || paused ? undefined : (wall?.run_at ?? (args.run_at || now));
  await assertRoutineAllowed(ctx, {
    user_id: userId,
    originating_conversation_id: args.originating_conversation_id,
    target_conversation_id: args.target_conversation_id,
    created_by_conversation_id: args.created_by_conversation_id,
    schedule_type: args.schedule_type,
    interval_ms: args.interval_ms,
    status: paused ? "paused" : "scheduled",
  });

  const event_filter = await storedEventFilter(ctx, userId, args.project_path, args.event_filter);
  const project = args.project_id ? await ctx.db.get(args.project_id) : null;
  if (args.project_id && !(project && (await canAccessProject(ctx as any, userId, project)))) throw new Error("Project not found");
  if (project) await requireProjectMayWatch(ctx, project, event_filter);
  // A project trigger's inline runs are found at each firing, so it binds no session.
  const projectInline = !!project && !args.project_spawn;
  if (project && projectInline) {
    if (args.mode === "propose") throw new Error("A project trigger's runs are turns in its main session, with that session's permissions, so it cannot be read-only: use --spawn for read-only runs");
    const refusal = mainSessionRefusal(await mainSessionFor(ctx, project), userId);
    if (refusal) throw new Error(`${refusal}. Its runner can add this source, or --spawn runs fresh sessions instead`);
  }
  refusePinInSession({ ...pinsOf(args), originating_conversation_id: projectInline ? undefined : args.originating_conversation_id, role_id: args.role_id, project_id: project?._id, project_spawn: args.project_spawn });
  const short_id = await nextShortId(ctx.db, "tr");

  const taskId = await ctx.db.insert("agent_tasks", {
    user_id: userId,
    short_id,
    title: args.title,
    prompt: args.prompt,
    context_summary: args.context_summary,
    originating_conversation_id: args.originating_conversation_id && !projectInline
      ? args.originating_conversation_id as Id<"conversations">
      : undefined,
    hosted_home: hosted || undefined,
    target_conversation_id: args.target_conversation_id
      ? args.target_conversation_id as Id<"conversations">
      : undefined,
    created_by_conversation_id: args.created_by_conversation_id
      ? args.created_by_conversation_id as Id<"conversations">
      : undefined,
    created_by_session_uuid: args.created_by_session_uuid,
    project_path: args.project_path,
    // A definition (`--as`) may name the client, which a stored "claude" would override at every run.
    agent_type: args.agent_type || (args.agent_definition ? undefined : "claude"),
    model: args.model || undefined,
    agent_definition: args.agent_definition || undefined,
    ...pinsOf(args),
    created_device_id: args.created_device_id,
    schedule_type: args.schedule_type,
    run_at,
    interval_ms: args.interval_ms,
    cadence: wall?.cadence,
    event_filter,
    // Permissive by default: a schedule can act unless it explicitly opts into
    // safe (read-only) mode. Only an explicit "propose" restricts. Existing
    // tasks keep their stored mode, so nothing already armed changes.
    mode: (args.mode === "propose" ? "propose" : "apply") as "propose" | "apply",
    max_runtime_ms: args.max_runtime_ms || DEFAULT_MAX_RUNTIME_MS,
    watch: args.watch || undefined,
    precheck: args.precheck?.trim() || undefined,
    precheck_mode: args.precheck?.trim() ? args.precheck_mode : undefined,
    wake_creator: args.wake_creator || undefined,
    role_id: args.role_id,
    ...(project ? { project_id: project._id, ...(args.project_spawn ? { project_spawn: true } : {}) } : {}),
    status: paused ? ("paused" as const) : ("scheduled" as const),
    retry_count: 0,
    max_retries: args.max_retries ?? DEFAULT_MAX_RETRIES,
    run_count: 0,
    created_at: now,
    touched_at: now,
    ...(args.display_summary ? { display_summary: args.display_summary, summary_for_person: true } : {}),
  });
  // A schedule that names a session (it injects into it, or it made the schedule) is something outside the session.
  for (const named of [args.originating_conversation_id, args.target_conversation_id, args.created_by_conversation_id]) {
    if (named) await makePermanent(ctx, named, "schedule");
  }
  if (args.originating_conversation_id && !projectInline) {
    await followArmedTrigger(ctx, args.originating_conversation_id as Id<"conversations">, "none", armedTriggerKindFor([await ctx.db.get(taskId)]));
  }
  if (project && !paused) {
    // Born into a quiet project, it waits with the project's others.
    const row = await ctx.db.get(taskId);
    if (row && projectQuiet(project.status)) await patchTask(ctx, row, { status: "paused", paused_by_project_id: project._id });
    else if (row) await scheduleProjectFire(ctx, row, run_at);
  }
  // Distill a readable display_title/display_summary from the prompt (the
  // summarizer section below) — the stored title is usually prompt.slice(0,60).
  // A description written for the person already reads; it is kept as is.
  if (!args.display_summary) await ctx.scheduler?.runAfter(0, internal.agentTasks.generateDisplaySummary, { task_id: taskId });
  return { id: taskId, short_id };
}

/** Arm one of a role's event triggers, by the same rule. */
export async function ensureRoleEventTrigger(ctx: TaskCtx, role: { _id: Id<"org_roles"> }, standing: Doc<"conversations">, spec: RoleEventSpec): Promise<{ id: Id<"agent_tasks">; short_id?: string; created: boolean }> {
  const found = await findRoleEventTrigger(ctx, standing, spec.event, role);
  if (found) return { id: found._id, short_id: found.short_id, created: false };
  const created = await insertTask(ctx, standing.user_id, {
    title: spec.title,
    prompt: spec.prompt,
    originating_conversation_id: String(standing._id),
    project_path: standing.project_path ?? undefined,
    schedule_type: "event",
    event_filter: { event_type: spec.event },
    mode: "apply",
    role_id: role._id,
  });
  return { ...created, created: true };
}

/** A `changes` gate spends its first firing recording what it watches, so a
 *  trigger that fires once would never run. */
export function assertPrecheckModeFits(scheduleType: string | undefined, mode: string | undefined): void {
  if (mode === "changes" && scheduleType === "once") {
    throw new Error("--precheck-mode changes needs a trigger that fires more than once (--every): its first firing only records what the command prints");
  }
}

/**
 * The access key a trigger's runs land in: the workspace its project path
 * resolves to (createDataContext's directory rule), personal when it names
 * none. An ingestion event carries its source's workspace and fires only the
 * triggers whose runs land in that same workspace, so one team's product
 * errors never reach a session the other team can read (external-data.md X4).
 * A path mapped to a team the owner has left resolves to nothing.
 */
export async function triggerWorkspaceKey(ctx: { db: any }, task: Pick<Doc<"agent_tasks">, "user_id" | "project_path">): Promise<string | null> {
  try {
    return (await createDataContext(ctx, { userId: task.user_id, project_path: task.project_path })).workspaceKey;
  } catch {
    return null;
  }
}

/** The events a deploy target sends, which carry its workspace. main_red and main_green do not: mainRed.ts picks theirs. */
const TARGET_EVENTS = new Set<string>([DEPLOY_LIVE_EVENT, DEPLOY_FAILED_EVENT]);

/**
 * Which published targets of the repository a trigger names it will not hear,
 * and why: their events carry the targets' workspace, and matchTaskTriggers
 * skips a trigger whose runs land in another one (ct-121093). Null when it
 * hears them all. It never refuses: a deploy can also be recorded in a
 * workspace that published no target, so the trigger may still have its use.
 * Read when asked, since a target published or a folder shared later changes
 * the answer. Only a workspace the viewer can read is named.
 */
export async function unheardDeploysNote(ctx: { db: any }, viewerId: Id<"users">, task: Pick<Doc<"agent_tasks">, "user_id" | "project_path" | "event_filter">): Promise<string | null> {
  const filter = task.event_filter;
  if (!filter?.repository || !TARGET_EVENTS.has(filter.event_type)) return null;
  const repository = normalizeRepository(filter.repository);
  const own = await triggerWorkspaceKey(ctx, task);
  const targets: Doc<"deploy_targets">[] = await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", repository)).filter((q: any) => q.eq(q.field("retired_at"), undefined)).collect();
  const missed = new Map<string, string[]>();
  for (const t of targets) {
    if (t.workspace === own || !sourceFilterAdmits(filter.source, t.name)) continue;
    missed.set(t.workspace, [...(missed.get(t.workspace) ?? []), t.name]);
  }
  const notes: string[] = [];
  for (const [workspace, names] of missed) {
    if (!(await workspaceGrantsAccess(ctx, viewerId, workspace))) continue;
    const key = parseWorkspaceKey(workspace);
    const team = key?.type === "team" ? (await ctx.db.get(key.teamId))?.name || "the team" : null;
    const what = `${filter.event_type} for ${repository} (${names.sort().join(", ")})`;
    const where = task.project_path ? `${task.project_path} is` : "a trigger with no folder is";
    const fix = team
      ? `To hear it, use a folder shared with ${team} (cast teams mappings lists them). Sharing this folder also works, but shows its sessions to the team`
      : "To hear it, use a folder shared with no team";
    notes.push(`${what} goes to ${team ?? "your personal workspace"} and will not wake this trigger: ${where} not in it. ${fix}.`);
  }
  return notes.join(" ") || null;
}

/**
 * An event filter as it is stored: a `source` narrowing resolved to the
 * canonical name of a source in the trigger's workspace (ingest.ts
 * triggerSourceName), so `--source src-5` works and a typo is refused at save
 * instead of arming a trigger that never fires. Create and edit both run it.
 */
export async function storedEventFilter(ctx: TaskCtx, userId: Id<"users">, project_path: string | undefined, filter: EventFilter | undefined): Promise<EventFilter | undefined> {
  if (filter && isChatTriggerEvent(filter.event_type)) {
    if (!filter.channel_id?.trim()) throw new Error("A chat_message trigger watches one channel: name it with --channel <#name|id>");
    filter = { ...filter, channel_id: String((await triggerChannel(ctx, userId, filter.channel_id))._id) };
  }
  if (filter && isPageTriggerEvent(filter.event_type)) {
    if (!filter.page_id?.trim()) throw new Error("A page_state trigger watches one page: name it by slug, URL or path (cast publish watch <page>)");
    const watched: { filter: { page_id: string; collections?: string[] } } | { error: string } = await (ctx as any).runQuery(internal.pageState.watchedPageFilterFor, { user_id: userId, target: filter.page_id, ...(filter.collections ? { collections: filter.collections } : {}) });
    if ("error" in watched) throw new Error(watched.error);
    filter = { ...filter, ...watched.filter };
  }
  if (!filter || filter.source === undefined) return filter;
  if (!filter.source.trim()) {
    const { source: _blank, ...rest } = filter;
    return rest;
  }
  const workspaceKey = await triggerWorkspaceKey(ctx, { user_id: userId, project_path });
  if (!workspaceKey) throw new Error("Could not resolve the workspace this trigger fires in, so its --source cannot be checked");
  return { ...filter, source: await triggerSourceName(ctx, userId, workspaceKey, filter.source) };
}

export async function requireProjectMayWatch(ctx: TaskCtx, project: Doc<"projects">, filter: EventFilter | undefined): Promise<void> {
  const id = filter?.channel_id ? ctx.db.normalizeId("chat_channels", filter.channel_id) : null;
  const channel = id ? await ctx.db.get(id) : null;
  const refusal = channel ? projectChannelRefusal(project, channel) : null;
  if (refusal) throw new Error(refusal);
}

/**
 * The team channel a chat_message trigger watches, from an id or "#name" (in
 * any team the owner is on; a name two of them hold must be given by id).
 * Only a channel the owner can read; never a direct message room.
 */
export async function triggerChannel(ctx: TaskCtx, userId: Id<"users">, ref: string): Promise<Doc<"chat_channels">> {
  const trimmed = ref.trim();
  let found: Doc<"chat_channels">[] = [];
  if (trimmed.startsWith("#")) {
    const name = trimmed.slice(1).toLowerCase();
    const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
    for (const m of memberships) {
      const ch = await ctx.db.query("chat_channels").withIndex("by_team_name", (q: any) => q.eq("team_id", m.team_id).eq("name", name)).first();
      if (ch) found.push(ch);
    }
  } else {
    const id = ctx.db.normalizeId("chat_channels", trimmed);
    const ch = id ? await ctx.db.get(id) : null;
    if (ch) found = [ch];
  }
  const readable: Doc<"chat_channels">[] = [];
  for (const ch of found) if (ch.kind !== "dm" && !ch.archived_at && (await canAccessChannel(ctx as any, userId, ch))) readable.push(ch);
  if (readable.length === 0) throw new Error(`No channel you can read matches "${trimmed}" (cast chat channels lists them)`);
  if (readable.length > 1) throw new Error(`"${trimmed}" names a channel in ${readable.length} of your teams: pass its id (cast chat channels)`);
  return readable[0];
}
