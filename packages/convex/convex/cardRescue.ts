// A card stuck with its readers (lib/cardReaders.ts). A `checking` card is in nobody's queue, so one whose readers
// died, or whose asker ended before it could fix what they found, waited for ever: 28 cards on 2026-12-23, the oldest 9
// days. This sweep moves each one, in this order:
//   - a reader that can no longer give a verdict is replaced on the same version, three times at most, spaced out so a
//     spent account or a sleeping machine has time to come back. One waiting on a person's answer keeps its seat for a
//     night, and then the card goes on without it;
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
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { artifactUrl } from "./lib/artifactRules";
import { untoldClosedPages } from "./lib/cardPageClose";
import { cardRecipients } from "./lib/cardRecipients";
import { readerPages } from "./lib/cardPages";
import { askerCanAct, openDecisions } from "./lib/cardReaders";
import { liveRoleByHandle, machineryRole } from "./lib/orgAccess";
import { ownDevice } from "./lib/ownDevice";
import { boundSessionsOf } from "./lib/taskOwner";
import { runWorkflowOf } from "./lib/runGraph";
import { killConversation } from "./conversations";
import { findingsText, notPassedText, releaseToPeople } from "./decisionReaders";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { enqueuePendingMessage } from "./pendingMessages";
import { spawnSessionCore } from "./spawn";
import { createTaskAs } from "./tasks";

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
/** The most cards moved in one pass, by what the move does. A start is up to two sessions. */
export const PER_PASS = { start: 2, tell: 3, show: 5 } as const;
const CARDS_READ = 200;

type Owner = { to: "asker" | "holder"; session: Conv } | { to: "role"; role: Doc<"org_roles"> };
export type Step =
  | { kind: "wait"; why: string }
  | { kind: "start"; angles: ReaderAngle[] }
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

async function ownerOf(ctx: any, card: Card, to: Owner["to"]): Promise<Owner | null> {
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

/** What moves a checking card on, or why it waits. */
export async function nextStep(ctx: any, card: Card, now: number): Promise<Step> {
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
    if (!unanswered && rescue.starts < RESTART_AFTER_MS.length && (await ctx.db.get(card.conversation_id))) {
      return now - (rescue.started_at ?? 0) >= RESTART_AFTER_MS[rescue.starts] ? { kind: "start", angles: gone } : { kind: "wait", why: "its readers start again later" };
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
  await ctx.db.patch(card._id, { read_rescue: { ...rescue, starts: rescue.starts + 1, started_at: now } });
  const asker: Conv = await ctx.db.get(card.conversation_id);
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
      queueable: true,
    });
    // What a machine without the asker's folder finds or clones its checkout by.
    if (asker.git_remote_url) await ctx.db.patch(started.conversationId, { git_remote_url: asker.git_remote_url });
    const at = seats.findIndex((s) => s.angle === angle);
    const old: Conv | null = at >= 0 ? await ctx.db.get(seats[at].conversation_id) : null;
    // A silent reader that wakes later would read a card someone else is reading.
    if (old) await stopReading(ctx, old);
    const seat = { angle, conversation_id: started.conversationId };
    if (at >= 0) seats[at] = seat;
    else seats.push(seat);
    // Seated as it starts: when the next start is refused, this one is still known for a reader.
    await ctx.db.patch(card._id, { readers: [...seats] });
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
function ownerText(card: Card, asker: Conv | null, task: Doc<"tasks"> | null): string {
  const handle = card.short_id ?? String(card._id);
  const from = asker?.short_id ?? String(card.conversation_id);
  const closed = task && isTerminalTaskStatus(task.status) ? ` Its task ${task.short_id} is ${task.status}, so it most likely needs withdrawing.` : "";
  return [
    `Card ${handle} ("${card.question}")${task ? ` on ${task.short_id}` : ""} did not pass its readers on version ${card.check_version}, and ${from}, the session that asked it, has not fixed it. Nobody has been asked.${closed}`,
    card.checks?.length ? findingsText(card.checks) : "",
    `Do one of these, from a session on the account that asked it:\n- Fix it: \`cast decide edit ${handle} --session ${from}\` with the changes and \`--reply -\` answering each finding. Fresh readers read the new version.\n- Withdraw it: \`cast decide cancel ${handle} --note "<why>"\`, when nobody needs to be asked.`,
  ].filter(Boolean).join("\n\n");
}

async function tellOwner(ctx: any, card: Card, owner: Owner, now: number): Promise<void> {
  const told = (id: string) => ctx.db.patch(card._id, { read_rescue: { ...(card.read_rescue ?? { starts: 0 }), told: { to: owner.to, id, at: now } } });
  const asker: Conv | null = await ctx.db.get(card.conversation_id);
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  if (owner.to === "role") {
    const from = asker?.short_id ?? String(card.conversation_id);
    const made = await createTaskAs(ctx, card.user_id, {
      title: `Fix a decision card its readers refused: ${card.question.replace(/\s+/g, " ").trim().slice(0, 120)}`,
      description: `${ownerText(card, asker, task)}\n\nFrom another account, wake the session that asked it: \`cast send ${from} "<what to change>"\`. A day after this task was filed, or when it closes with the card unchanged, the card is shown to its person marked as not passed.`,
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

/** Move one card on. Judged again here: its readers, its asker or its person may have acted since the sweep read it. */
export const move = internalMutation({
  args: { decision_id: v.id("session_decisions") },
  handler: async (ctx, args): Promise<string> => {
    const card: Card | null = await ctx.db.get(args.decision_id);
    if (!card || card.status !== "checking") return "gone";
    const now = Date.now();
    const step = await nextStep(ctx, card, now);
    // A refused start or send keeps what was recorded before it, so the card goes on to its next step in time.
    try {
      if (step.kind === "start") await startReaders(ctx, card, step.angles, now);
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

/** One pass over the checking cards, oldest first. `dry` lists what each waits on or would get, and moves nothing. */
export const sweep = internalMutation({
  args: { dry: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const cards: Card[] = await ctx.db.query("session_decisions").withIndex("by_status_created", (q) => q.eq("status", "checking")).take(CARDS_READ);
    const left: Record<string, number> = { ...PER_PASS };
    const out: Array<{ card: string; step: string; sessions?: number; moved: boolean }> = [];
    for (const card of cards) {
      const step = await nextStep(ctx, card, now);
      const moved = !args.dry && step.kind !== "wait" && left[step.kind]-- > 0;
      if (moved) await ctx.scheduler.runAfter(0, internal.cardRescue.move, { decision_id: card._id });
      out.push({
        card: card.short_id ?? String(card._id),
        step: step.kind === "wait" ? `wait: ${step.why}` : step.kind === "tell" ? `tell ${step.owner.to}` : step.kind === "show" ? `show: ${step.why}` : "start",
        ...(step.kind === "start" ? { sessions: step.angles.length } : {}),
        moved,
      });
    }
    return out;
  },
});
