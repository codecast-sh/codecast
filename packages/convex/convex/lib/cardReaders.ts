// The independent read of a decision card, kept out of sessionDecisions.ts and schema.ts, which may not grow.
//
// A card a session writes reaches a person only once two fresh reader
// sessions, started by the asker (cli decideCheck.ts), have each passed its
// current version: the cold reader sees only the card and its page, as the
// person will; the record reader checks every claim against the record and
// whether a person is needed at all. Until then the card is `checking`: no
// queue, inbox, ladder or notification sees it, and a gate that adopted it
// stays paused. A content edit is a new version that is read again. The
// readers' mutations and the delivery a pass releases are decisionReaders.ts.
import { v } from "convex/values";
import { READER_ANGLES } from "@codecast/shared/contracts/cardReaderBrief";
import { cardNeedsReaders } from "@codecast/shared/contracts/decisionChecking";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

type DecisionRow = Doc<"session_decisions">;

export { READER_ANGLES };
export const READER_VERDICTS = ["pass", "revise", "stand_down"] as const;
export type ReaderVerdict = (typeof READER_VERDICTS)[number];

/** A session_decisions row's read fields (schema.ts). check_version counts content versions; readers are the sessions
 *  started for the current one, checks their verdicts on it. prior_checks and check_reply are the last round's
 *  findings and the presenter's answer to them, handed to the next readers. held_delivery is who hears the card once
 *  it passes, computed when it was asked. read_rescue is what the sweep did about a read of this version that stalled
 *  (cardRescue.ts): the times it started readers, and the owner it last told. unpassed marks a card shown to its people
 *  without its readers' pass. */
export const cardReadFields = {
  check_version: v.optional(v.number()),
  readers: v.optional(v.array(v.object({ angle: v.string(), conversation_id: v.id("conversations") }))),
  checks: v.optional(v.array(v.object({ angle: v.string(), conversation_id: v.id("conversations"), verdict: v.string(), findings: v.string(), at: v.number() }))),
  prior_checks: v.optional(v.array(v.object({ angle: v.string(), verdict: v.string(), findings: v.string(), version: v.number() }))),
  check_reply: v.optional(v.string()),
  held_delivery: v.optional(v.object({ hears_role_id: v.optional(v.id("org_roles")), area_owner: v.optional(v.id("users")), queue: v.boolean(), announce: v.boolean(), carried: v.boolean() })),
  read_rescue: v.optional(v.object({
    starts: v.number(),
    started_at: v.optional(v.number()),
    told: v.optional(v.object({ to: v.union(v.literal("asker"), v.literal("holder"), v.literal("role")), id: v.string(), at: v.number() })),
  })),
  unpassed: v.optional(v.object({ why: v.union(v.literal("unread"), v.literal("refused")), at: v.number() })),
};

export type HeldDelivery = NonNullable<DecisionRow["held_delivery"]>;

/** The statuses of a card still open: waiting on a person, or still with its readers. */
export const OPEN_DECISION_STATUSES = ["pending", "checking"] as const;

/** A conversation's or task's open cards, both statuses, by an index keyed (field, status). */
export async function openDecisions(ctx: { db: any }, index: "by_conversation_status" | "by_task", field: "conversation_id" | "task_id", id: unknown): Promise<DecisionRow[]> {
  return (await Promise.all(OPEN_DECISION_STATUSES.map((status) =>
    ctx.db.query("session_decisions").withIndex(index, (q: any) => q.eq(field, id).eq("status", status)).collect()))).flat();
}

/** The readers of a card that have given no verdict on its version. */
const owing = (c: DecisionRow) => (c.readers ?? []).filter((r) => !(c.checks ?? []).some((k) => k.angle === r.angle));

/** The readers still owing a verdict on a session's checking cards: a station's end stops its session, never these. */
export async function readersAtWork(ctx: { db: any }, askerId: unknown): Promise<Set<string>> {
  const cards: DecisionRow[] = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", askerId).eq("status", "checking")).collect();
  return new Set(cards.flatMap((c) => owing(c).map((r) => String(r.conversation_id))));
}

/** The readers that have given their verdict on a session's cards: they have nothing left to do and end with it. */
export async function readersDone(ctx: { db: any }, askerId: unknown): Promise<Set<string>> {
  const cards: DecisionRow[] = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", askerId)).collect();
  return new Set(cards.flatMap((c) => (c.checks ?? []).map((k) => String(k.conversation_id))));
}

/** A card resolved while it was still being read, its asker already stopped: the readers that stop spared have nothing
 *  left to read and nobody left to stop them. A live asker's readers end with it. */
export async function stopSparedReaders(ctx: { db: any; scheduler?: any }, row: DecisionRow): Promise<void> {
  if (!owing(row).length || !(await ctx.db.get(row.conversation_id))?.inbox_killed_at) return;
  for (const r of owing(row)) await ctx.scheduler?.runAfter(0, internal.cardRescue.stopReader, { conversation_id: r.conversation_id });
}

/** Whether a message to the card's asker reaches a session that can fix it: one neither killed nor ended, or the
 *  presenter whose station ended while its run still waits on this card, which a send brings back (stopStationHands). */
export async function askerCanAct(ctx: { db: any }, row: DecisionRow, asker: Doc<"conversations"> | null): Promise<boolean> {
  if (!asker || asker.ended_at) return false;
  if (!asker.inbox_killed_at) return true;
  const run = row.workflow_run_id ? await ctx.db.get(row.workflow_run_id) : null;
  return run?.status === "paused" && String(run.gate_decision_id ?? "") === String(row._id) && String(asker.parent_conversation_id ?? "") === String(run.primary_conversation_id);
}

/** Whether an ask is held for its readers: the card is one that needs them, and the asker said it starts them. A cast
 *  that never says so gets its card through unread, since held it would wait with nobody reading it. */
export function readCheckApplies(a: { check?: boolean; report_slug?: string; run?: boolean; trial?: boolean }): boolean {
  return !!a.check && cardNeedsReaders(a);
}

/** Refusing a blocking card that carries no page. Off while posters still send cards without one; C1b turns it on. */
export const REFUSE_PAGELESS_CARDS = false;

/** Why a session's blocking card is refused for having no page, or null. The server's own cards (askCore callers)
 *  never pass here; the exempt asks are a --run permission (the sign-in handoff included), a one-line or form value,
 *  an advisory card, and a run's own failure gate. */
export function pagelessCardRefusal(
  a: { report_slug?: string; blocking?: boolean; run?: string; kind?: string; workflow_run_id?: unknown },
  enabled: boolean = REFUSE_PAGELESS_CARDS,
): string | null {
  if (!enabled || a.report_slug || a.blocking === false || a.run !== undefined || (a.kind ?? "single") === "form" || a.workflow_run_id) return null;
  return "A card that waits on a person carries a page they can decide from. Read `cast decide brief`, build the page with `cast decide kit`, and post again with --report <page.html>. Nothing was posted.";
}

/** Who hears a card asked now, held until it passes when it has readers: the role on its ladder that hears first
 *  (unless its recommendation carried over), else its people's queue (announced unless an area owner is told instead). */
export function heldDeliveryOf(a: { hears?: { _id: Id<"org_roles"> } | null; carried: boolean; areaOwner?: Id<"users"> | null; ownerTrial: boolean; askerUser: Id<"users"> }): HeldDelivery {
  return {
    ...(a.hears && !a.carried ? { hears_role_id: a.hears._id } : {}),
    ...(a.areaOwner ? { area_owner: a.areaOwner } : {}),
    queue: !a.ownerTrial,
    announce: !a.areaOwner || String(a.areaOwner) === String(a.askerUser),
    carried: a.carried,
  };
}

/** Where a card's read stands, for `cast decide show` and ls: its version and how many of its readers passed it. */
export function readState(r: Pick<DecisionRow, "check_version" | "checks" | "readers" | "unpassed">): { version: number; passed: number; of: number; verdicts: Array<{ angle: string; verdict: string }>; started: number; unpassed?: "unread" | "refused" } | undefined {
  if (r.check_version === undefined) return undefined;
  const checks = r.checks ?? [];
  return {
    version: r.check_version,
    passed: READER_ANGLES.filter((a) => checks.some((c) => c.angle === a && c.verdict === "pass")).length,
    of: READER_ANGLES.length,
    verdicts: checks.map((c) => ({ angle: c.angle, verdict: c.verdict })),
    started: r.readers?.length ?? 0,
    ...(r.unpassed ? { unpassed: r.unpassed.why } : {}),
  };
}

/** What `cast decide show` gives the card's own person of its read: the readers' findings and the presenter's answer
 *  to the last round, which the next readers are handed. */
export function readDetail(row: DecisionRow, yours: boolean) {
  if (!yours || row.check_version === undefined) return {};
  return { checks: (row.checks ?? []).map(({ angle, verdict, findings }) => ({ angle, verdict, findings })), prior_checks: row.prior_checks, check_reply: row.check_reply };
}

// A new version of a checked card: the last round's verdicts become what the next readers are handed, with the
// presenter's answer to them, and the card waits for its readers again.
export function nextReadFields(row: DecisionRow, reply: string | undefined) {
  return {
    status: "checking" as const,
    check_version: (row.check_version ?? 0) + 1,
    readers: [],
    checks: [],
    prior_checks: (row.checks ?? []).map((c) => ({ angle: c.angle, verdict: c.verdict, findings: c.findings, version: row.check_version ?? 0 })),
    check_reply: reply?.trim() || undefined,
    read_rescue: undefined,
    unpassed: undefined,
  };
}

/** `cast decide edit` on a read card: one whose words change (or whose presenter answers its readers) is a new version,
 *  read again before anyone is asked; a card already with people leaves their queue until it passes, and is not
 *  announced twice. A card never read, such as one posted before it had its page, gets its first read the same way when
 *  the editing cast starts readers (`check`). */
export function rereadOnEdit(
  row: DecisionRow,
  args: { question?: string; options?: unknown; context_md?: string; report_slug?: string; card?: unknown; kind?: string; form?: unknown; doc_md?: string; check_reply?: string; check?: boolean },
) {
  const same = (a: unknown, b: unknown) => a === undefined || JSON.stringify(a) === JSON.stringify(b);
  const reworded = !same(args.question, row.question) || !same(args.options, row.options) || !same(args.context_md, row.context_md)
    || !same(args.report_slug, row.report_slug) || !same(args.card, row.card) || !same(args.kind, row.kind ?? "single") || !same(args.form, row.form) || args.doc_md !== undefined;
  const read = row.check_version !== undefined || readCheckApplies({ check: args.check, report_slug: args.report_slug ?? row.report_slug, run: !!row.run, trial: row.trial });
  const reread = read && (reworded || args.check_reply !== undefined);
  const fields = reread
    ? { ...nextReadFields(row, args.check_reply), ...(row.status === "pending" ? { held_delivery: { queue: true, announce: false, carried: false } } : {}) }
    : {};
  return { reread, fields };
}
