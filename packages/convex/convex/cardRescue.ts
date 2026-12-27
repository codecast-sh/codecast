// A card stuck with its readers (lib/cardReaders.ts). A `checking` card is in nobody's queue, so one whose readers
// died, or whose asker ended before it could fix what they found, waited for ever: 28 cards on 2026-12-23, the oldest 9
// days. This sweep moves each one, in this order:
//   - a reader that can no longer give a verdict is replaced on the same version, three times at most, spaced out so a
//     spent account or a sleeping machine has time to come back. One waiting on a person's answer keeps its seat for a
//     night, and then the card goes on without it. A start counts within the daily limit of the asker's role, like the
//     asker's own; with no room for all it owes, none starts and no try is used: the card waits for midnight UTC, and
//     its asker and that role's session are told so, once a day (holdAtLimit);
//   - a card its readers finished without passing goes to a session that can fix or withdraw it: its asker, else the live
//     session holding its task, else the role that owns the flow's machinery, as a task. Each has a while to act;
//   - when none of them moved it, its person sees it, marked as not passed by its readers (`unpassed`).
// An edit is a new version, which starts all of this over. The sweep only picks: each card is moved in a transaction of
// its own (`move`), a few a pass, so a backlog never starts dozens of sessions at once.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { formatSessionMessage, isClosedSession, normalizeSubagentCaps } from "@codecast/shared/contracts";
import { READER_ANGLES, readerBrief, type ReaderAngle } from "@codecast/shared/contracts/cardReaderBrief";
import { formatWaitTime, isTerminalTaskStatus } from "@codecast/shared/tasks";
import { artifactUrl } from "./lib/artifactRules";
import { untoldClosedPages } from "./lib/cardPageClose";
import { cardRecipients } from "./lib/cardRecipients";
import { readerPages } from "./lib/cardPages";
import { askerCanAct, limitWaitOver, openDecisions } from "./lib/cardReaders";
import { everyMemberMayRead, teamMayRead } from "./lib/decisionAccess";
import { liveRoleByHandle, machineryRole } from "./lib/orgAccess";
import { utcDay } from "./lib/orgCaps";
import { ownDevice } from "./lib/ownDevice";
import { boundSessionsOf } from "./lib/taskOwner";
import { runWorkflowOf } from "./lib/runGraph";
import { killConversation } from "./conversations";
import { findingsText, notPassedText, releaseToPeople } from "./decisionReaders";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { enqueuePendingMessage, reachableRole } from "./pendingMessages";
import { gateStart, recordStart, roleOfStart, spawnSessionCore, startRefusal } from "./spawn";
import { createTaskAs, insertTaskComment } from "./tasks";

type Card = Doc<"session_decisions">;
type Conv = Doc<"conversations">;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A reader with nothing new for this long gives no verdict. Over 562 reads (Dec 2026) the longest silence inside a read
 *  was 2 minutes at p95 and 15 at p99, and a whole read took 12 minutes at p95. */
export const READER_SILENT_MS = 30 * MINUTE;
/** One still waiting for a machine with room is not silent, until this. */
export const READER_QUEUED_MS = 3 * HOUR;
/** How long a reader's own question to a person holds its card: a night, so one asked in the evening is still answered
 *  the next morning. */
export const READER_ASK_MS = 12 * HOUR;
/** The CLI names a card's readers seconds after posting it; a version with none by now never got any. */
export const READERS_NAMED_MS = 10 * MINUTE;
/** How long after the last start each start waits. Its length is how many times a version's readers are started again. */
export const RESTART_AFTER_MS = [0, HOUR, 6 * HOUR] as const;
/** How long each owner has to edit or withdraw the card before the next is told. */
export const OWNER_WINDOW_MS = { asker: 2 * HOUR, holder: 2 * HOUR, role: 24 * HOUR } as const;
/** The most cards moved in one pass, by what the move does. A start is up to two sessions; a limit tells up to two. */
export const PER_PASS = { start: 2, limit: 5, tell: 3, show: 5 } as const;
const CARDS_READ = 200;

type Owner = { to: "asker" | "holder"; session: Conv } | { to: "role"; role: Doc<"org_roles"> };
export type Step =
  | { kind: "wait"; why: string }
  | { kind: "start"; angles: ReaderAngle[]; role?: Doc<"org_roles">; refused?: string }
  | { kind: "limit"; role: Doc<"org_roles"> }
  | { kind: "tell"; owner: Owner }
  | { kind: "show"; why: "unread" | "refused" };

/** When the oldest question a session waits on a person for was asked: a card of its own, or another session's ask for a
 *  secret that it joined (lib/secretAccessAsks.ts), which puts no card on it. */
async function askedSince(ctx: any, c: Conv): Promise<number | null> {
  const own = await openDecisions(ctx, "by_conversation_status", "conversation_id", c._id);
  const asks: Doc<"secret_access_asks">[] = await ctx.db.query("secret_access_asks").withIndex("by_user", (q: any) => q.eq("user_id", c.user_id)).collect();
  const joined = await Promise.all(asks.filter((a) => a.decision_id && a.also_from?.some((id) => String(id) === String(c._id))).map((a) => ctx.db.get(a.decision_id)));
  const open = [...own, ...joined.filter((d) => d?.status === "pending")];
  return open.length ? Math.min(...open.map((d) => d.created_at)) : null;
}

/** Whether a reader can still give its verdict. A silent one that asked a person something (access to a protected page)
 *  goes on when the answer comes, so it is `asking`; `unanswered` once that took too long, when a new one would only ask again. */
async function readerState(ctx: any, c: Conv | null, now: number): Promise<"reading" | "asking" | "unanswered" | "gone"> {
  if (!c || c.inbox_killed_at || c.ended_at) return "gone";
  const queued = c.subagent_slot === "queued" || c.start_queue_key !== undefined;
  if (now - Math.max(c.updated_at, c.started_at) <= (queued ? READER_QUEUED_MS : READER_SILENT_MS)) return "reading";
  const since = await askedSince(ctx, c);
  if (since === null) return "gone";
  return now - since <= READER_ASK_MS ? "asking" : "unanswered";
}

/** The role that answers for the machinery of the flow the card came from: its `machine_owner`, else machineryRole's. */
async function machineOwner(ctx: any, card: Card): Promise<Doc<"org_roles"> | null> {
  const run = card.workflow_run_id ? await ctx.db.get(card.workflow_run_id) : null;
  const flow = run ? await runWorkflowOf(ctx, run) : null;
  const named = (flow as { source?: string } | null)?.source?.match(/\bmachine_owner\s*=\s*"@([\w-]+)"/)?.[1];
  const boundary = card.team_id ? { team_id: card.team_id } : { scope_user_id: card.user_id };
  return (named ? await liveRoleByHandle(ctx, boundary, named) : null) ?? (await machineryRole(ctx, boundary));
}

export async function ownerOf(ctx: any, card: Card, to: Owner["to"]): Promise<Owner | null> {
  if (to === "role") {
    const role = await machineOwner(ctx, card);
    return role ? { to, role } : null;
  }
  if (to === "asker") {
    const asker: Conv | null = await ctx.db.get(card.conversation_id);
    return asker && (await askerCanAct(ctx, card, asker)) ? { to, session: asker } : null;
  }
  // Only a session on the card's own account may edit or withdraw it (ownedDecision).
  const task = card.task_id ? await ctx.db.get(card.task_id) : null;
  const holder = task && (await boundSessionsOf(ctx, task)).find((c: Conv) =>
    !c.inbox_killed_at && !c.ended_at && c.status !== "completed" && !isClosedSession(c) && !c.is_workflow_primary
    && String(c.user_id) === String(card.user_id) && String(c._id) !== String(card.conversation_id));
  return holder ? { to, session: holder } : null;
}

/** Whether the owner told last still has the card: inside its window, and still there to act. */
async function stillTheirs(ctx: any, card: Card, told: NonNullable<NonNullable<Card["read_rescue"]>["told"]>, now: number): Promise<boolean> {
  if (now - told.at >= OWNER_WINDOW_MS[told.to]) return false;
  if (told.to === "asker") return !!(await ownerOf(ctx, card, "asker"));
  if (told.to === "holder") {
    const c: Conv | null = await ctx.db.get(told.id as Id<"conversations">);
    return !!c && !c.inbox_killed_at && !c.ended_at;
  }
  const task: Doc<"tasks"> | null = await ctx.db.get(told.id as Id<"tasks">);
  return !!task && !isTerminalTaskStatus(task.status);
}

/** What one sweep holds across its cards: the sessions it already starts for each role, and each role's use today. */
type Pass = { planned: Map<string, number>; reads: Map<string, Promise<number>> };

/** A card's readers are due: whether the asker's role has room for all of them today. Any other refusal (the role is
 *  paused, retired or starts nothing on its own, or its whole daily limit is below what this card needs) has no reset
 *  time, so it stays a start: one the gate refuses, which uses a try like any start that fails. Judged on every pass, so
 *  the next try that is due starts once a person has changed it. */
async function startStep(ctx: any, asker: Conv, angles: ReaderAngle[], pass?: Pass): Promise<Step> {
  const role: Doc<"org_roles"> | undefined = (await roleOfStart(ctx, asker))?.role;
  if (!role) return { kind: "start", angles };
  const refusal = await startRefusal(ctx, role, { count: angles.length, planned: pass?.planned.get(String(role._id)), reads: pass?.reads });
  return refusal?.limit ? { kind: "limit", role } : { kind: "start", angles, role, ...(refusal ? { refused: refusal.message } : {}) };
}

/** What moves a checking card on, or why it waits. */
export async function nextStep(ctx: any, card: Card, now: number, pass?: Pass): Promise<Step> {
  const checks = card.checks ?? [];
  const rescue = card.read_rescue ?? { starts: 0 };
  const refused = checks.some((c) => c.verdict !== "pass");
  const owed = READER_ANGLES.filter((a) => !checks.some((c) => c.angle === a));
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  // A card on a closed task is not worth reading: whoever owns it takes it back.
  if (owed.length && !(task && isTerminalTaskStatus(task.status))) {
    const gone: ReaderAngle[] = [];
    const states = new Set<string>();
    for (const angle of owed) {
      const seat = (card.readers ?? []).find((r) => r.angle === angle);
      const state = seat ? await readerState(ctx, await ctx.db.get(seat.conversation_id), now) : now - Math.max(card.created_at, card.updated_at ?? 0) > READERS_NAMED_MS ? "gone" : "reading";
      states.add(state);
      if (state === "gone") gone.push(angle);
    }
    const unanswered = states.has("unanswered");
    if (unanswered ? states.has("reading") : !gone.length) return { kind: "wait", why: "being read" };
    const asker: Conv | null = unanswered || rescue.starts >= RESTART_AFTER_MS.length ? null : await ctx.db.get(card.conversation_id);
    if (asker) {
      return now - (rescue.started_at ?? 0) >= RESTART_AFTER_MS[rescue.starts] ? startStep(ctx, asker, gone, pass) : { kind: "wait", why: "its readers start again later" };
    }
    if (!refused) return { kind: "show", why: "unread" };
  }
  if (rescue.told && (await stillTheirs(ctx, card, rescue.told, now))) return { kind: "wait", why: `with its ${rescue.told.to}` };
  const order = ["asker", "holder", "role"] as const;
  for (const to of order.slice(rescue.told ? order.indexOf(rescue.told.to) + 1 : 0)) {
    const owner = await ownerOf(ctx, card, to);
    if (owner) return { kind: "tell", owner };
  }
  return { kind: "show", why: refused ? "refused" : "unread" };
}

/** The same brief `cast decide` hands a reader. The checkout's addendum is not on the server, so the reader opens it. */
async function briefFor(ctx: any, card: Card, asker: Conv, angle: ReaderAngle): Promise<string> {
  const task = card.task_id ? await ctx.db.get(card.task_id) : null;
  const pages = await readerPages(ctx, card);
  return readerBrief(angle, {
    handle: card.short_id ?? String(card._id),
    version: card.check_version ?? 1,
    question: card.question,
    kind: card.kind,
    form: card.form,
    report_url: card.report_slug ? artifactUrl(card.report_slug) : undefined,
    pages,
    task: task?.short_id,
    asked_in: asker.short_id,
    recipients: angle === "record" ? await cardRecipients(ctx, card) : undefined,
    prior_checks: card.prior_checks,
    check_reply: card.check_reply,
  }, "Read it before you start, whatever your brief says about the repository: `git show origin/HEAD:.codecast/presenter.md` in this checkout. When that prints nothing, the team has none.");
}

async function startReaders(ctx: any, card: Card, angles: ReaderAngle[], now: number): Promise<void> {
  const rescue = card.read_rescue ?? { starts: 0 };
  // Counted before anything can refuse the start, so a card whose starts always fail still moves on.
  await ctx.db.patch(card._id, { read_rescue: { ...rescue, starts: rescue.starts + 1, started_at: now }, ...limitWaitOver(card) });
  const asker: Conv = await ctx.db.get(card.conversation_id);
  const start = await gateStart(ctx, asker, angles.length);
  // The asker's machine has its checkout. Later tries go wherever the routing sends them, in case that machine is why.
  const home = rescue.starts === 0 && asker.owner_device_id ? await ownDevice(ctx, asker.user_id, asker.owner_device_id) : null;
  const seats = [...(card.readers ?? [])];
  for (const angle of angles) {
    const started = await spawnSessionCore(ctx, card.user_id, { refusalAsSessionError: true,
      projectPath: asker.project_path,
      gitRoot: asker.git_root,
      homeOk: true,
      targetDeviceId: home && now - home.last_seen < DEVICE_ONLINE_MS ? home.device_id : null,
      // The asker's machine is only the first place to try: a full one may hand the reader to another.
      targetUnnamed: true,
      prompt: await briefFor(ctx, card, asker, angle),
      subagentFields: { parent_conversation_id: asker._id, is_subagent: true },
      spawnerConversationId: asker._id,
      fleet: { device: null, caps: normalizeSubagentCaps(undefined) },
      roleStarted: start?.roleStarted,
      queueable: true,
    });
    const at = seats.findIndex((s) => s.angle === angle);
    const old: Conv | null = at >= 0 ? await ctx.db.get(seats[at].conversation_id) : null;
    const seat = { angle, conversation_id: started.conversationId };
    if (at >= 0) seats[at] = seat;
    else seats.push(seat);
    // Seated as it starts: when the next start is refused, this one is still known for a reader.
    await ctx.db.patch(card._id, { readers: [...seats] });
    if (start) await recordStart(ctx, start, started.conversationId);
    // What a machine without the asker's folder finds or clones its checkout by.
    if (asker.git_remote_url) await ctx.db.patch(started.conversationId, { git_remote_url: asker.git_remote_url });
    // A silent reader that wakes later would read a card someone else is reading.
    if (old) await stopReading(ctx, old);
  }
}

/** The next midnight UTC, when every role's daily limit starts over. */
const limitResets = (now: number) => Date.parse(`${utcDay(now)}T00:00:00Z`) + 24 * HOUR;

/** Marks a card as waiting for the daily limit of its asker's role, and tells its asker and that role's session, once
 *  per card and UTC day. The people it asks are told nothing. */
async function holdAtLimit(ctx: any, card: Card, role: Doc<"org_roles">, now: number): Promise<void> {
  const day = utcDay(now);
  const resets = limitResets(now);
  await ctx.db.patch(card._id, { read_limit_day: day, read_waits_until: resets });
  if (card.read_limit_day === day) return;
  const asker: Conv | null = await ctx.db.get(card.conversation_id);
  const lead: Conv | undefined = (await reachableRole(ctx, role._id))?.standing;
  const told = [asker && (await askerCanAct(ctx, card, asker)) ? asker : null, lead && String(lead._id) !== String(asker?._id) ? lead : null];
  for (const to of told) {
    if (!to) continue;
    const zone = (await ctx.db.get(to.user_id))?.timezone || "UTC";
    const handle = card.short_id ?? String(card._id);
    const body = [
      `Card ${handle} waits for its readers: the daily limit of its lead, @${role.handle}, has no room left to start them, so nobody has been asked yet. The limit resets at ${formatWaitTime(resets, { absolute: true, timeZone: zone })}, and its readers start by themselves after that.`,
      "If it is urgent, tell the person directly in chat that the card cannot be shown yet, with the question and the time an answer is needed by.",
    ].join("\n\n");
    await enqueuePendingMessage(ctx, to, to.user_id, {
      content: formatSessionMessage("unknown", body, { name: "codecast", intent: "inform" }),
      client_id: `reader-limit:${card._id}:${day}:${to._id}`,
      human: false,
    });
  }
}

async function stopReading(ctx: any, reader: Conv): Promise<void> {
  if (reader.inbox_killed_at) return;
  await killConversation(ctx, reader.user_id, { conversation_id: reader._id, mark_completed: true }, { cause: "reader_done", keepWorkspace: true });
}

/** Stops a reader with nothing left to read: it gave its verdict and its asker is gone (readVerdictCore), or its card
 *  was resolved or became a new version (lib/closeAside). `unless_seated_on`: it goes on while it reads that card. */
export const stopReader = internalMutation({
  args: { conversation_id: v.id("conversations"), unless_seated_on: v.optional(v.id("session_decisions")) },
  handler: async (ctx, args): Promise<void> => {
    const card = args.unless_seated_on ? await ctx.db.get(args.unless_seated_on) : null;
    if (card?.readers?.some((r) => r.conversation_id === args.conversation_id)) return;
    const reader = await ctx.db.get(args.conversation_id);
    if (reader) await stopReading(ctx, reader);
  },
});

/** What an owner other than the asker reads: the card, what its readers found, and what it can do. */
function ownerText(card: Card, asker: Conv | null, task: Doc<"tasks"> | null, quote = true): string {
  const handle = card.short_id ?? String(card._id);
  const from = asker?.short_id ?? String(card.conversation_id);
  const closed = task && isTerminalTaskStatus(task.status) ? ` Its task ${task.short_id} is ${task.status}, so it most likely needs withdrawing.` : "";
  return [
    `Card ${handle}${quote ? ` ("${card.question}")` : ""}${task ? ` on ${task.short_id}` : ""} did not pass its readers on version ${card.check_version}, and ${from}, the session that asked it, has not fixed it. Nobody has been asked.${closed}`,
    quote && card.checks?.length ? findingsText(card.checks) : "",
    `Do one of these, from a session on the account that asked it:\n- Fix it: \`cast decide edit ${handle} --session ${from}\` with the changes and \`--reply -\` answering each finding. Fresh readers read the new version.\n- Withdraw it: \`cast decide cancel ${handle} --note "<why>"\`, when nobody needs to be asked.`,
  ].filter(Boolean).join("\n\n");
}

async function tellOwner(ctx: any, card: Card, owner: Owner, now: number): Promise<void> {
  const told = (id: string) => ctx.db.patch(card._id, { read_rescue: { ...(card.read_rescue ?? { starts: 0 }), told: { to: owner.to, id, at: now } } });
  const asker: Conv | null = await ctx.db.get(card.conversation_id);
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  if (owner.to === "role") {
    const from = asker?.short_id ?? String(card.conversation_id);
    const quote = !card.team_id || (await teamMayRead(ctx, card));
    const made = await createTaskAs(ctx, card.user_id, {
      title: quote ? `Fix a decision card its readers refused: ${card.question.replace(/\s+/g, " ").trim().slice(0, 120)}` : `Card ${card.short_id} did not pass its readers and has no session to fix it`,
      description: `${ownerText(card, asker, task, quote)}\n\nFrom another account, wake the session that asked it: \`cast send ${from} "<what to change>"\`. A day after this task was filed, or when it closes with the card unchanged, the card is shown to its person marked as not passed.`,
      task_type: "bug",
      assignee: `@${owner.role.handle}`,
      labels: ["stuck-card"],
      ...(card.team_id ? { workspace: "team" as const, team_id: card.team_id } : { workspace: "personal" as const }),
      client_key: `stuck-card:${card._id}:${card.check_version}`,
    }, { source: "agent" });
    return void (await told(String(made.id)));
  }
  await told(String(owner.session._id));
  const body = owner.to === "asker" && card.checks?.length ? notPassedText(card, card.checks) : ownerText(card, asker, task);
  const closed = owner.to === "asker" ? await untoldClosedPages(ctx, card._id) : "";
  await enqueuePendingMessage(ctx, owner.session, card.user_id, {
    content: formatSessionMessage("unknown", body + closed, { name: "codecast" }),
    client_id: `stuck-card:${card._id}:${card.check_version}:${owner.to}`,
    human: false,
  });
}

/** Move one card on. Judged again here: its readers, its asker or its person may have acted since the sweep read it.
 *  `picked` is what the sweep picked it for. Only a card picked to start readers starts them: one picked for something
 *  else that is due a start by now (midnight UTC came between) waits for the next pass, which counts its starts. */
export const move = internalMutation({
  args: { decision_id: v.id("session_decisions"), picked: v.optional(v.string()) },
  handler: async (ctx, args): Promise<string> => {
    const card: Card | null = await ctx.db.get(args.decision_id);
    if (!card || card.status !== "checking") return "gone";
    const now = Date.now();
    const step = await nextStep(ctx, card, now);
    if (step.kind === "start" && args.picked && args.picked !== "start") return "wait";
    // A refused start or send keeps what was recorded before it, so the card goes on to its next step in time.
    try {
      if (step.kind === "start") await startReaders(ctx, card, step.angles, now);
      else if (step.kind === "limit") await holdAtLimit(ctx, card, step.role, now);
      else if (step.kind === "tell") await tellOwner(ctx, card, step.owner, now);
      else if (step.kind === "show") await releaseToPeople(ctx, card, now, { why: step.why, at: now });
    } catch (e) {
      if (step.kind === "show") throw e;
      console.error(`[cardRescue] ${card.short_id} ${step.kind}: ${e instanceof Error ? e.message : String(e)}`);
      if (step.kind === "tell" && step.owner.to === "role") await ctx.db.patch(card._id, { read_rescue: { ...(card.read_rescue ?? { starts: 0 }), told: { to: "role", id: String(card._id), at: 0 } } });
    }
    return step.kind;
  },
});

/** How a step reads in a sweep's list. */
function stepWords(step: Step): string {
  if (step.kind === "wait") return `wait: ${step.why}`;
  if (step.kind === "limit") return `wait: daily limit of @${step.role.handle}`;
  if (step.kind === "tell") return `tell ${step.owner.to}`;
  return step.kind === "show" ? `show: ${step.why}` : "start";
}

type Planned = { card: Card; step: Step; /** This pass moves it. */ picked: boolean; /** Sessions it starts. */ starts: number };

/** What a pass over the checking cards does with each, oldest first. Reads only, so a list of it and the pass
 *  itself (`sweep`) are one plan. `everyStart` counts each start that is due and fits today,
 *  not only the few a pass picks. */
async function planPass(ctx: any, now: number, everyStart = false): Promise<Planned[]> {
  const cards: Card[] = await ctx.db.query("session_decisions").withIndex("by_status_created", (q: any) => q.eq("status", "checking")).take(CARDS_READ);
  const left: Record<string, number> = { ...PER_PASS };
  const pass: Pass = { planned: new Map(), reads: new Map() };
  const out: Planned[] = [];
  for (const card of cards) {
    const step = await nextStep(ctx, card, now, pass);
    const held = step.kind === "limit" && card.read_limit_day === utcDay(now) && (card.read_waits_until ?? 0) > now;
    const picked = step.kind !== "wait" && !held && left[step.kind]-- > 0;
    const starts = step.kind === "start" && !step.refused && (picked || everyStart) ? step.angles.length : 0;
    if (step.kind === "start" && step.role && starts) pass.planned.set(String(step.role._id), (pass.planned.get(String(step.role._id)) ?? 0) + starts);
    out.push({ card, step, picked, starts });
  }
  return out;
}

const roleOf = (step: Step) => (step.kind === "start" || step.kind === "limit" ? step.role : undefined);

function startsByRole(plan: Planned[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of plan) {
    const role = roleOf(p.step);
    const key = role ? `@${role.handle}` : "no role";
    if (p.starts) out[key] = (out[key] ?? 0) + p.starts;
  }
  return out;
}

/** One pass over the checking cards: what each waits on or gets, and the sessions started per role. `dry` moves nothing
 *  and counts every start that is due and fits today. */
export const sweep = internalMutation({
  args: { dry: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const plan = await planPass(ctx, Date.now(), args.dry);
    if (!args.dry) {
      for (const { card, step, picked } of plan) {
        if (step.kind !== "limit" && card.read_waits_until) await ctx.db.patch(card._id, limitWaitOver(card));
        if (picked) await ctx.scheduler.runAfter(0, internal.cardRescue.move, { decision_id: card._id, picked: step.kind });
      }
    }
    return {
      cards: plan.map(({ card, step, picked }) => ({
        card: card.short_id ?? String(card._id),
        step: stepWords(step),
        ...(step.kind === "start" ? { sessions: step.angles.length, ...(step.refused ? { refused: step.refused } : {}) } : {}),
        moved: !args.dry && picked,
      })),
      starts: startsByRole(plan),
    };
  },
});

const REPORT_HEAD = "Dry run of the stuck card sweep";

/** Writes what a pass would do now as one comment on `task`, once: later runs find the comment and do nothing, and two at
 *  once conflict on the comments they read, so one of them runs again and finds it. The task has to be the only one of its
 *  short id in any workspace, and a team's. Lists, by id, the cards every member of that team may read; a pass covers
 *  every workspace, so all other cards are two totals. Handles go without their @, which would call on people. */
export const reportOnce = internalMutation({
  args: { task: v.string() },
  handler: async (ctx, args): Promise<"posted" | "already" | "no task"> => {
    const [task, second] = await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", args.task)).take(2);
    const workspace = task?.workspace;
    if (!task || second || !workspace?.startsWith("team:")) {
      console.error(`[cardRescue] no report: ${args.task} is ${!task ? "missing" : second ? "ambiguous" : "not a team's"}`);
      return "no task";
    }
    const comments = await ctx.db.query("task_comments").withIndex("by_task_id", (q) => q.eq("task_id", task._id)).collect();
    if (comments.some((c) => c.author === "codecast" && !c.author_user_id && c.text.startsWith(REPORT_HEAD))) return "already";
    const now = Date.now();
    const listed: Planned[] = [];
    const rest: Planned[] = [];
    for (const p of await planPass(ctx, now)) ((await everyMemberMayRead(ctx, p.card, workspace)) ? listed : rest).push(p);
    const rows = listed.map(({ card, step, picked }) =>
      `| ${card.short_id ?? String(card._id)} | ${stepWords(step).replace("@", "")}${step.kind === "start" && step.refused ? " (refused)" : ""} | ${step.kind === "start" ? step.angles.length : 0} | ${roleOf(step)?.handle ?? "none"} | ${picked ? "yes" : "no"} |`);
    const starts = Object.entries(startsByRole(listed)).map(([role, n]) => `${role.replace("@", "")} ${n}`).join(", ");
    const text = [
      `${REPORT_HEAD}, ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC. Nothing was started, moved or sent.`,
      rows.length ? ["| Card | Step | Sessions | Role | In this pass |", "|---|---|---|---|---|", ...rows].join("\n") : "No card this team may read is with its readers.",
      `Sessions this pass would start, per role: ${starts || "none"}.`,
      `Other cards, not listed: ${rest.filter((p) => p.picked).length} would move, ${rest.reduce((n, p) => n + p.starts, 0)} sessions would start.`,
    ].join("\n\n");
    await insertTaskComment(ctx, task._id, { author: "codecast", text, comment_type: "progress" });
    return "posted";
  },
});
