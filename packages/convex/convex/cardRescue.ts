// A card stuck with its readers (lib/cardReaders.ts). A `checking` card is in nobody's queue, so one whose readers
// died, or whose asker ended before it could fix what they found, waited for ever: 28 cards on 2026-12-23, the oldest 9
// days. This sweep moves each one, in this order:
//   - a card untouched for days (STALE_MS) goes back to its asker, or the asker's role: is it still needed? No reader
//     starts and nobody else hears of it until one of them has edited it, had it read again or withdrawn it. With neither
//     left it is listed on its task. A day without an answer from the role or the task ends in its person seeing it;
//   - a reader that can no longer give a verdict is replaced on the same version, three times at most, spaced out so a
//     sleeping machine has time to come back, on a machine whose Claude account has room (lib/readerMachine.ts); with
//     none the card waits, a day at most, and no try is used. One waiting on a person's answer keeps its seat for a
//     night, and then the card goes on without it. A start counts within the daily limit of the asker's role, like the
//     asker's own; with no room for all it owes, none starts and no try is used: the card waits for midnight UTC, and
//     its asker and that role's session are told so, once a day (holdAtLimit);
//   - a card its readers finished without passing goes to a session that can fix or withdraw it: its asker, else the live
//     session holding its task, else the role that owns the flow's machinery, as a task. Each has a while to act;
//   - when none of them moved it, its person sees it, marked as not passed by its readers (`unpassed`).
// A role often runs on another account and may not withdraw the card, or must not because a flow run waits on it. Its task
// closed as dropped is its answer that the card is no longer needed: the card stays as it is and nobody else is asked.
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
import { askerCanAct, limitWaitOver, openDecisions, READERS_NAMED_MS } from "./lib/cardReaders";
import { readersAtWork, readersNamed } from "./lib/closeAside";
import { everyMemberMayRead, teamMayRead } from "./lib/decisionAccess";
import { liveRoleByHandle, machineryRole } from "./lib/orgAccess";
import { utcDay } from "./lib/orgCaps";
import { pickReaderMachine, type ReaderMachine, readerMachines, type ReaderPlace } from "./lib/readerMachine";
import { recordsHoldOn } from "./lib/recordsMachine";
import { boundSessionsOf } from "./lib/taskOwner";
import { runWorkflowOf } from "./lib/runGraph";
import { killConversation } from "./conversations";
import { findingsText, notPassedText, releaseToPeople } from "./decisionReaders";
import { enqueuePendingMessage, reachableRole } from "./pendingMessages";
import { gateStart, recordStart, roleOfStart, startRefusal } from "./lib/roleStart";
import { spawnSessionCore } from "./spawn";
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
/** How long after the last start each start waits. Its length is how many times a version's readers are started again. */
export const RESTART_AFTER_MS = [0, HOUR, 6 * HOUR] as const;
/** How long each owner has to edit or withdraw the card before the next is told. */
export const OWNER_WINDOW_MS = { asker: 2 * HOUR, holder: 2 * HOUR, role: 24 * HOUR } as const;
/** The most cards moved in one pass, by what the move does. A start is up to two sessions; a limit tells up to two. */
export const PER_PASS = { start: 2, limit: 5, stale: 3, tell: 3, show: 5 } as const;
/** A card nobody touched for this long may ask about something settled since, so it is checked before anything else. */
export const STALE_MS = 72 * HOUR;
/** How long an asker still there has to act on that before its role is asked. */
export const STALE_ASKER_MS = 24 * HOUR;
/** How long its role, or whoever reads the task it is listed on, has before its person sees it. */
export const STALE_LAST_MS = 24 * HOUR;
/** How long a card waits for a machine with room before it goes on as if its starts were used up. */
export const NO_ROOM_MS = 24 * HOUR;
const CARDS_READ = 200;

type AskerOwner = { to: "asker"; session: Conv };
type RoleOwner = { to: "role"; role: Doc<"org_roles"> };
type Owner = AskerOwner | { to: "holder"; session: Conv } | RoleOwner;
export type Step =
  | { kind: "wait"; why: string; noRoom?: true }
  | { kind: "start"; angles: ReaderAngle[]; role?: Doc<"org_roles">; refused?: string }
  | { kind: "limit"; role: Doc<"org_roles"> }
  /** Asks whether an old card is still needed; without an owner it is listed on its task. */
  | { kind: "stale"; owner: AskerOwner | RoleOwner | null }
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

/** Whether a role asked about this version said, by dropping its task, that the card is no longer needed. */
async function roleDropped(ctx: any, card: Card): Promise<boolean> {
  for (const asked of [card.read_rescue?.stale, card.read_rescue?.told]) {
    if (asked?.to !== "role") continue;
    const id = ctx.db.normalizeId("tasks", asked.id);
    if (id && (await ctx.db.get(id))?.status === "dropped") return true;
  }
  return false;
}

/** What one sweep holds across its cards: the sessions it already starts for each role, each role's use today, and each
 *  person's machines with room. */
type Pass = { planned: Map<string, number>; reads: Map<string, Promise<number>>; machines: Map<string, Promise<ReaderMachine[]>> };

const NO_ROOM = "no online machine with its folder has room on its Claude account";
const waitForRoom: Step = { kind: "wait", why: NO_ROOM, noRoom: true };

const refusedByReaders = (card: Card) => (card.checks ?? []).some((c) => c.verdict !== "pass");

/** The step of a card nobody touched for days, or null when it is newer, or its role closed the question with the card
 *  as it was: then it goes on like any other. When nobody is left to say, or the last one asked let its day pass, its
 *  person sees it without new readers. An edit or new readers (`updated_at`) start the days over. */
async function staleStep(ctx: any, card: Card, now: number): Promise<Step | null> {
  if (now - Math.max(card.created_at, card.updated_at ?? 0) <= STALE_MS) return null;
  const asked = card.read_rescue?.stale;
  const show: Step = { kind: "show", why: refusedByReaders(card) ? "refused" : "unread" };
  const lastDay = !!asked && now - asked.at < STALE_LAST_MS;
  if (asked?.to === "task") return lastDay ? { kind: "wait", why: "still needed? listed on its task" } : show;
  if (asked?.to === "role") {
    const task: Doc<"tasks"> | null = await ctx.db.get(asked.id as Id<"tasks">);
    if (!task || isTerminalTaskStatus(task.status)) return null;
    return lastDay ? { kind: "wait", why: "still needed? its role is asked" } : show;
  }
  const asker: Conv | null = await ctx.db.get(card.conversation_id);
  if (asker && (await askerCanAct(ctx, card, asker))) {
    if (!asked) return { kind: "stale", owner: { to: "asker", session: asker } };
    if (now - asked.at < STALE_ASKER_MS) return { kind: "wait", why: "still needed? its asker is asked" };
  }
  const own = asker ? (await roleOfStart(ctx, asker))?.role : null;
  const role = own && own.status !== "retired" ? own : await machineOwner(ctx, card);
  if (role) return { kind: "stale", owner: { to: "role", role } };
  return card.task_id && (await ctx.db.get(card.task_id)) ? { kind: "stale", owner: null } : show;
}

/** Where this card's readers start, or null when no machine has room. */
async function machineFor(ctx: any, asker: Conv, now: number, pass?: Pass): Promise<ReaderPlace | null> {
  const key = String(asker.user_id);
  const machines = pass?.machines.get(key) ?? readerMachines(ctx, asker.user_id, now);
  pass?.machines.set(key, machines);
  return pickReaderMachine(await machines, asker);
}

/** A card's readers are due: whether the asker's role has room for all of them today. Any other refusal (the role is
 *  paused, retired or starts nothing on its own, or its whole daily limit is below what this card needs) has no reset
 *  time, so it stays a start: one the gate refuses, which uses a try like any start that fails. Judged on every pass, so
 *  the next try that is due starts once a person has changed it. */
async function startStep(ctx: any, asker: Conv, angles: ReaderAngle[], now: number, pass?: Pass): Promise<Step> {
  const role: Doc<"org_roles"> | undefined = (await roleOfStart(ctx, asker))?.role;
  if (!role) return (await machineFor(ctx, asker, now, pass)) ? { kind: "start", angles } : waitForRoom;
  const refusal = await startRefusal(ctx, role, { count: angles.length, planned: pass?.planned.get(String(role._id)), reads: pass?.reads });
  if (refusal?.limit) return { kind: "limit", role };
  if (!refusal && !(await machineFor(ctx, asker, now, pass))) return waitForRoom;
  return { kind: "start", angles, role, ...(refusal ? { refused: refusal.message } : {}) };
}

/** What moves a checking card on, or why it waits. */
export async function nextStep(ctx: any, card: Card, now: number, pass?: Pass): Promise<Step> {
  if (await roleDropped(ctx, card)) return { kind: "wait", why: "its role says it is no longer needed" };
  const checks = card.checks ?? [];
  const rescue = card.read_rescue ?? { starts: 0 };
  const refused = refusedByReaders(card);
  const owed = READER_ANGLES.filter((a) => !checks.some((c) => c.angle === a));
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  const gone: ReaderAngle[] = [];
  const states = new Set<string>();
  // A card on a closed task is not worth reading: whoever owns it takes it back.
  const reads = owed.length > 0 && !(task && isTerminalTaskStatus(task.status));
  if (reads) {
    for (const angle of owed) {
      const seat = (card.readers ?? []).find((r) => r.angle === angle);
      const state = seat ? await readerState(ctx, await ctx.db.get(seat.conversation_id), now) : now - Math.max(card.created_at, card.updated_at ?? 0) > READERS_NAMED_MS ? "gone" : "reading";
      states.add(state);
      if (state === "gone") gone.push(angle);
    }
    if (states.has("unanswered") ? states.has("reading") : !gone.length) return { kind: "wait", why: "being read" };
  }
  const theirs = !!rescue.told && (await stillTheirs(ctx, card, rescue.told, now));
  const stale = theirs ? null : await staleStep(ctx, card, now);
  if (stale) return stale;
  if (reads) {
    const asker: Conv | null = states.has("unanswered") || rescue.starts >= RESTART_AFTER_MS.length ? null : await ctx.db.get(card.conversation_id);
    if (asker) {
      if (now - (rescue.started_at ?? 0) < RESTART_AFTER_MS[rescue.starts]) return { kind: "wait", why: "its readers start again later" };
      const step = await startStep(ctx, asker, gone, now, pass);
      if (step.kind !== "wait" || !step.noRoom || now - (rescue.no_room_since ?? now) < NO_ROOM_MS) return step;
    }
    if (!refused) return { kind: "show", why: "unread" };
  }
  if (rescue.told && theirs) return { kind: "wait", why: `with its ${rescue.told.to}` };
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
  await ctx.db.patch(card._id, { read_rescue: { ...rescue, starts: rescue.starts + 1, started_at: now, no_room_since: undefined }, ...limitWaitOver(card) });
  const asker: Conv = await ctx.db.get(card.conversation_id);
  const start = await gateStart(ctx, asker, angles.length);
  const place = await machineFor(ctx, asker, now);
  if (!place) throw new Error(NO_ROOM);
  const seats = [...(card.readers ?? [])];
  for (const angle of angles) {
    const started = await spawnSessionCore(ctx, card.user_id, { refusalAsSessionError: true,
      projectPath: place.projectPath,
      gitRoot: place.gitRoot,
      homeOk: true,
      // Binding: a machine that is busy keeps the reader waiting, since another's account may have no room.
      targetDeviceId: place.device.device_id,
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
    const body = `Card ${handle} waits for its readers: the daily limit of its lead, @${role.handle}, has no room left to start them, so nobody has been asked yet. The limit resets at ${formatWaitTime(resets, { absolute: true, timeZone: zone })}, and its readers start by themselves after that.`;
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

/** Stops a reader with nothing left to read: it gave its verdict and its asker is gone (readVerdictCore), its card was
 *  resolved or became a new version (lib/closeAside), or whoever started it ended before naming it (spawn.ts
 *  `card_reader`). It goes on while it owes a verdict on any of its asker's cards. `unless_seated_on`: also while it
 *  holds a seat on that card. `unless_named`: also once any card has named it. One on a machine kept for its records
 *  goes on too, since a session's end can remove files there. */
export const stopReader = internalMutation({
  args: { conversation_id: v.id("conversations"), unless_seated_on: v.optional(v.id("session_decisions")), unless_named: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<void> => {
    const card = args.unless_seated_on ? await ctx.db.get(args.unless_seated_on) : null;
    if (card?.readers?.some((r) => r.conversation_id === args.conversation_id)) return;
    const reader = await ctx.db.get(args.conversation_id);
    if (!reader || (await recordsHoldOn(ctx, reader.user_id, reader.owner_device_id))) return;
    const reads = args.unless_named ? readersNamed : readersAtWork;
    if (reader.parent_conversation_id && (await reads(ctx, reader.parent_conversation_id)).has(String(reader._id))) return;
    await stopReading(ctx, reader);
  },
});

/** Warns whoever may withdraw a card that a flow run waits on it. Empty when none does. */
async function runNote(ctx: any, card: Card): Promise<string> {
  const run: Doc<"workflow_runs"> | null = card.workflow_run_id ? await ctx.db.get(card.workflow_run_id) : null;
  return run && ["pending", "running", "paused"].includes(run.status) ? "A flow run waits on this card, and withdrawing the card can end that run." : "";
}

/** How a role answers without withdrawing. */
const DROP_NOTE = "If the card is no longer needed and you may not withdraw it, or its run must go on, say why in a comment here and set this task to dropped: the card then stays as it is and its person is not asked.";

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

/** Asks an old card's asker, or the asker's role as a task, whether it is still needed. With neither left it is listed on
 *  the card's own task. Asked once per version. */
async function askStillNeeded(ctx: any, card: Card, owner: Extract<Step, { kind: "stale" }>["owner"], now: number): Promise<void> {
  const mark = (to: "asker" | "role" | "task", id: string) => ctx.db.patch(card._id, { read_rescue: { ...(card.read_rescue ?? { starts: 0 }), stale: { to, id, at: now } } });
  const handle = card.short_id ?? String(card._id);
  const asker: Conv | null = await ctx.db.get(card.conversation_id);
  const from = asker?.short_id ?? String(card.conversation_id);
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  const days = Math.floor((now - Math.max(card.created_at, card.updated_at ?? 0)) / (24 * HOUR));
  const other = owner?.to === "asker" ? "" : ` --session ${from}`;
  const run = await runNote(ctx, card);
  const text = (quote: boolean) => [
    `Card ${handle}${quote ? ` ("${card.question}")` : ""}${task ? ` on ${task.short_id} (${task.status})` : ""} has not moved for ${days} days. It never passed its readers, so nobody has been asked. What it asks may be settled by now: check it against main and its task before anyone reads it.`,
    `- No longer needed: \`cast decide cancel ${handle}${owner?.to === "asker" ? "" : ' --note "<why>"'}\`.\n- Still needed: bring it up to date with \`cast decide edit ${handle}${other}\`. Changed words get fresh readers.${owner?.to === "asker" ? ` If every word still holds, have it read again: \`cast decide check ${handle}\`.` : ""}`,
    run,
  ].filter(Boolean).join("\n\n");
  if (owner?.to === "asker") {
    await mark("asker", String(owner.session._id));
    return void (await enqueuePendingMessage(ctx, owner.session, card.user_id, {
      content: formatSessionMessage("unknown", `${text(true)}\n\nUntil you do one of these, no reader starts.`, { name: "codecast" }),
      client_id: `stale-card:${card._id}:${card.check_version}`,
      human: false,
    }));
  }
  const quote = !card.team_id || (await teamMayRead(ctx, card));
  if (owner) {
    const made = await createTaskAs(ctx, card.user_id, {
      title: quote ? `Is this decision card still needed: ${card.question.replace(/\s+/g, " ").trim().slice(0, 120)}` : `Is card ${handle} still needed? The session that asked it does not answer`,
      description: `${text(quote)}\n\nThe session that asked it, ${from}, is gone or did not answer. Both commands run from a session on the account that asked it. ${DROP_NOTE} If every word still holds, close this task as done with the card unchanged: its readers then start again. A day after this task was filed with nothing done, the card is shown to its person marked as not passed.`,
      task_type: "bug",
      assignee: `@${owner.role.handle}`,
      labels: ["stuck-card"],
      ...(card.team_id ? { workspace: "team" as const, team_id: card.team_id } : { workspace: "personal" as const }),
      client_key: `stale-card:${card._id}:${card.check_version}`,
    }, { source: "agent" });
    return void (await mark("role", String(made.id)));
  }
  if (!task) throw new Error("no task to list it on");
  await mark("task", String(task._id));
  // The task may be read by people the card is not for.
  const shared = task.workspace?.startsWith("team:") ? await everyMemberMayRead(ctx, card, task.workspace) : !card.team_id;
  await insertTaskComment(ctx, task._id, { author: "codecast", text: `${text(shared)}\n\nThe session that asked it, ${from}, is gone, and no role answers for it. If nobody does one of these within a day, the card is shown to its person marked as not passed.`, comment_type: "progress" });
}

async function tellOwner(ctx: any, card: Card, owner: Owner, now: number): Promise<void> {
  const told = (id: string) => ctx.db.patch(card._id, { read_rescue: { ...(card.read_rescue ?? { starts: 0 }), told: { to: owner.to, id, at: now } } });
  const asker: Conv | null = await ctx.db.get(card.conversation_id);
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  const run = await runNote(ctx, card);
  const forOther = (quote = true) => [ownerText(card, asker, task, quote), run].filter(Boolean).join("\n\n");
  if (owner.to === "role") {
    const from = asker?.short_id ?? String(card.conversation_id);
    const quote = !card.team_id || (await teamMayRead(ctx, card));
    const made = await createTaskAs(ctx, card.user_id, {
      title: quote ? `Fix a decision card its readers refused: ${card.question.replace(/\s+/g, " ").trim().slice(0, 120)}` : `Card ${card.short_id} did not pass its readers and has no session to fix it`,
      description: `${forOther(quote)}\n\nFrom another account, wake the session that asked it: \`cast send ${from} "<what to change>"\`. ${DROP_NOTE} A day after this task was filed, or when it closes as done with the card unchanged, the card is shown to its person marked as not passed.`,
      task_type: "bug",
      assignee: `@${owner.role.handle}`,
      labels: ["stuck-card"],
      ...(card.team_id ? { workspace: "team" as const, team_id: card.team_id } : { workspace: "personal" as const }),
      client_key: `stuck-card:${card._id}:${card.check_version}`,
    }, { source: "agent" });
    return void (await told(String(made.id)));
  }
  await told(String(owner.session._id));
  const body = owner.to === "asker" && card.checks?.length ? notPassedText(card, card.checks) : forOther();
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
      else if (step.kind === "stale") await askStillNeeded(ctx, card, step.owner, now);
      else if (step.kind === "tell") await tellOwner(ctx, card, step.owner, now);
      else if (step.kind === "show") await releaseToPeople(ctx, card, now, { why: step.why, at: now });
    } catch (e) {
      if (step.kind === "show") throw e;
      console.error(`[cardRescue] ${card.short_id} ${step.kind}: ${e instanceof Error ? e.message : String(e)}`);
      // Nobody was asked, so there is no answer to wait for: the next pass shows it.
      if (step.kind === "stale" && step.owner?.to !== "asker") await ctx.db.patch(card._id, { read_rescue: { ...(card.read_rescue ?? { starts: 0 }), stale: { to: "task", id: String(card._id), at: 0 } } });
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
  if (step.kind === "stale") return step.owner ? `ask ${step.owner.to}: still needed?` : "list on its task: still needed?";
  return step.kind === "show" ? `show: ${step.why}` : "start";
}

type Planned = { card: Card; step: Step; /** This pass moves it. */ picked: boolean; /** Sessions it starts. */ starts: number };

/** What a pass over the checking cards does with each, oldest first. Reads only, so a list of it and the pass
 *  itself (`sweep`) are one plan. `everyStart` counts each start that is due and fits today,
 *  not only the few a pass picks. */
async function planPass(ctx: any, now: number, everyStart = false): Promise<Planned[]> {
  const cards: Card[] = await ctx.db.query("session_decisions").withIndex("by_status_created", (q: any) => q.eq("status", "checking")).take(CARDS_READ);
  const left: Record<string, number> = { ...PER_PASS };
  const pass: Pass = { planned: new Map(), reads: new Map(), machines: new Map() };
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
    const now = Date.now();
    const plan = await planPass(ctx, now, args.dry);
    if (!args.dry) {
      for (const { card, step, picked } of plan) {
        if (step.kind !== "limit" && card.read_waits_until) await ctx.db.patch(card._id, limitWaitOver(card));
        // Kept from the first pass that found no room until a machine has some again.
        const rescue = card.read_rescue ?? { starts: 0 };
        const noRoom = step.kind === "wait" && !!step.noRoom;
        if (noRoom ? !rescue.no_room_since : (step.kind === "start" || step.kind === "limit") && rescue.no_room_since) await ctx.db.patch(card._id, { read_rescue: { ...rescue, no_room_since: noRoom ? now : undefined } });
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
