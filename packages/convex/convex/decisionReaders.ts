// The independent read of a decision card (lib/cardReaders.ts): the asker names the readers it started, each reader
// records its verdict, and a card both pass reaches people. Kept out of sessionDecisions.ts, which may not grow.
import { mutation } from "./functions";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { enqueuePendingMessage } from "./pendingMessages";
import { conversationOfSessionRef } from "./conversationSessionLookup";
import { findDecision, ownedDecision, resolvedSummary } from "./lib/decisionAccess";
import { stopReplacedReaders } from "./lib/closeAside";
import { runOfStation } from "./lib/trialDecision";
import { syncDecisionInbox } from "./lib/decisionInbox";
import { noticeAreaOwner } from "./decisionRouting";
import { escalateIfWaitedOn } from "./lib/cardWaiters";
import { askerCanAct, limitWaitOver, READER_ANGLES, READER_VERDICTS, type HeldDelivery } from "./lib/cardReaders";
import { untoldClosedPages } from "./lib/cardPageClose";
import { readersDone } from "./lib/cardPages";
import { refreshHolder, tellHearingRole } from "./sessionDecisions";

type DecisionRow = Doc<"session_decisions">;
type Ctx = { db: any; scheduler?: any };

// Who hears a card, the moment it reaches people: the role on its ladder that hears first, else its people's queue
// (announced unless an area owner is told instead), and the tasks already waiting on it. A checked card runs this when
// it passes, with what was worked out when it was asked (held_delivery).
export async function deliverCard(
  ctx: Ctx,
  row: { _id: Id<"session_decisions">; short_id?: string; question: string; conversation_id: Id<"conversations">; user_id: Id<"users">; task_id?: Id<"tasks"> },
  people: Id<"users">[],
  d: HeldDelivery,
  now: number,
): Promise<Id<"org_roles">[]> {
  const hears = d.hears_role_id ? await ctx.db.get(d.hears_role_id) : null;
  const woken = await tellHearingRole(ctx, hears, row, now);
  await syncDecisionInbox(ctx, row._id, people, now, woken.length === 0 && d.queue, { announce: d.announce });
  if (d.area_owner && woken.length === 0) await noticeAreaOwner(ctx, d.area_owner, row, row.user_id);
  if (row.task_id) await escalateIfWaitedOn(ctx, row._id, now);
  return woken;
}

/** A card still with its readers goes to the people it asks: both passed it, or nobody is left who could make it pass
 *  (cardRescue.ts), which `unpassed` says on it. */
export async function releaseToPeople(ctx: Ctx, row: DecisionRow, now: number, unpassed?: DecisionRow["unpassed"]): Promise<void> {
  await ctx.db.patch(row._id, { status: "pending", held_delivery: undefined, updated_at: now, ...(unpassed ? { unpassed } : {}) });
  const promoted = (await ctx.db.get(row._id)) as DecisionRow;
  await refreshHolder(ctx, promoted, now);
  await deliverCard(ctx, promoted, promoted.asked_user_ids ?? [promoted.user_id], row.held_delivery ?? { queue: true, announce: true, carried: false }, now);
}

/** Every verdict on the card's current version with its findings, as the session that acts on them reads it. */
export const findingsText = (checks: NonNullable<DecisionRow["checks"]>): string =>
  checks.map((c) => `## ${c.angle} reader: ${c.verdict}\n${c.findings || "(no findings written)"}`).join("\n\n");

/** What the asker reads when its card did not pass. */
export function notPassedText(row: DecisionRow, checks: NonNullable<DecisionRow["checks"]>): string {
  const handle = row.short_id ?? String(row._id);
  const next = checks.some((c) => c.verdict === "stand_down")
    ? `A reader says no person needs to be asked. If you agree, take it back (cast decide cancel ${handle} --note "<why>"), settle it yourself and say what you chose on the task. If the record shows otherwise, make the page show it and edit the card.`
    : `Fix the card and its page, then cast decide edit ${handle} with the changes and --reply - answering each finding; that is a new version and fresh readers read it.`;
  return `Your card ${handle} ("${row.question}") did not pass its readers on version ${row.check_version}. Nobody has been asked.\n\n${findingsText(checks)}\n\n${next}`;
}

// `cast decide check` (cli decideCheck.ts): the asker names the reader sessions it started for the card's current
// version. Each must be a fresh session nested under the asker, never the asker itself; naming them again for the same
// version starts the round over (a reader that died).
export async function registerReadersCore(
  ctx: Ctx,
  auth: { userId: Id<"users"> },
  args: { decision_id: string; session_id: string; version: number; readers: Array<{ angle: string; session: string }> },
): Promise<any> {
  const found = await ownedDecision(ctx, auth, args.decision_id, args.session_id);
  if ("error" in found) return found;
  const { row } = found;
  const ofStation = !!(await runOfStation(ctx, await ctx.db.get(row.conversation_id)));
  // Readers started for a card that has moved on since get no seat, so nothing later would know them for readers.
  const stopRefused = async () => {
    if (!ofStation) return;
    const named = await Promise.all(args.readers.map(async (r) => ({ angle: r.angle, conv: await conversationOfSessionRef(ctx, r.session, auth.userId) })));
    await stopReplacedReaders(ctx, { _id: row._id, readers: named.flatMap(({ angle, conv }) => (conv && String(conv.parent_conversation_id ?? "") === String(row.conversation_id) ? [{ angle, conversation_id: conv._id }] : [])) });
  };
  if (row.status !== "checking") {
    await stopRefused();
    return { error: `${row.short_id} is ${row.status}, not waiting on its readers`, ...resolvedSummary(row) };
  }
  if (args.version !== row.check_version) {
    await stopRefused();
    return { error: `${row.short_id} is at version ${row.check_version}; start readers for that version` };
  }
  const angles = args.readers.map((r) => r.angle).sort();
  if (JSON.stringify(angles) !== JSON.stringify([...READER_ANGLES].sort())) return { error: `Name one reader for each of: ${READER_ANGLES.join(", ")}` };
  const readers: Array<{ angle: string; conversation_id: Id<"conversations"> }> = [];
  for (const r of args.readers) {
    const conv = await conversationOfSessionRef(ctx, r.session, auth.userId);
    if (!conv) return { error: `No session ${r.session}` };
    if (String(conv._id) === String(row.conversation_id)) return { error: "The asking session cannot read its own card" };
    if (String((conv as any).parent_conversation_id ?? "") !== String(row.conversation_id)) return { error: `${r.session} is not a reader this session started (cast spawn --subagent)` };
    readers.push({ angle: r.angle, conversation_id: conv._id });
  }
  await ctx.db.patch(row._id, { readers, checks: [], ...(readersDone(row) ? { check_round: (row.check_round ?? 0) + 1 } : {}), read_rescue: undefined, ...limitWaitOver(row), updated_at: Date.now() });
  if (ofStation) await stopReplacedReaders(ctx, row);
  return { id: row._id, short_id: row.short_id, check_version: row.check_version, readers: readers.length };
}

export const registerReaders = mutation({
  args: {
    api_token: v.string(),
    decision_id: v.string(),
    session_id: v.string(),
    version: v.number(),
    readers: v.array(v.object({ angle: v.string(), session: v.string() })),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const { api_token: _t, ...rest } = args;
    return registerReadersCore(ctx, auth, rest);
  },
});

/** Tells a card's asker, once, what its readers found when all have answered and one did not pass. A gate that takes up
 *  a card read before it paused calls this too: until then a presenter whose step had ended could not be told. */
export async function tellAskerRefused(ctx: Ctx, cardId: Id<"session_decisions">, now: number): Promise<void> {
  const row: DecisionRow | null = await ctx.db.get(cardId);
  const checks = row?.checks ?? [];
  if (!row || row.status !== "checking" || row.read_rescue?.told || !READER_ANGLES.every((a) => checks.some((c) => c.angle === a)) || checks.every((c) => c.verdict === "pass")) return;
  const asker = await ctx.db.get(row.conversation_id);
  if (!asker || !(await askerCanAct(ctx, row, asker))) return;
  const last = checks[checks.length - 1].conversation_id;
  await ctx.db.patch(row._id, { read_rescue: { ...(row.read_rescue ?? { starts: 0 }), told: { to: "asker", id: String(asker._id), at: now } }, ...limitWaitOver(row) });
  await enqueuePendingMessage(ctx, asker, row.user_id, {
    content: formatSessionMessage((await ctx.db.get(last))?.short_id ?? String(last), notPassedText(row, checks) + (await untoldClosedPages(ctx, row._id))),
    client_id: `decision-read:${row._id}:${row.check_version}`,
    human: false,
  });
}

// `cast decide read`: a reader records its verdict on the version it read. Only that version's readers may. When every
// angle has passed, the card reaches people (deliverCard, with what was held at ask time); when every angle has
// answered and one did not pass, the asker is told once, with all the findings (an asker that is gone is not: the sweep
// in cardRescue.ts finds the card another owner), and fixes the card with
// `cast decide edit` (a new version) or takes it back with `cast decide cancel`.
export async function readVerdictCore(
  ctx: Ctx,
  auth: { userId: Id<"users"> },
  args: { decision_id: string; session_id: string; verdict: string; findings: string; version?: number },
): Promise<any> {
  if (!(READER_VERDICTS as readonly string[]).includes(args.verdict)) return { error: `A verdict is one of ${READER_VERDICTS.join(", ")}` };
  const row: DecisionRow | null = await findDecision(ctx, args.decision_id);
  if (!row) return { error: "Decision not found" };
  if (row.status !== "checking") return { error: `${row.short_id} is ${row.status}: there is nothing to read`, ...resolvedSummary(row) };
  if (args.version !== undefined && args.version !== row.check_version) return { error: `${row.short_id} changed since you read it (now version ${row.check_version}); your verdict is not recorded` };
  const reader = await conversationOfSessionRef(ctx, args.session_id, auth.userId);
  const seat = reader ? (row.readers ?? []).find((r) => String(r.conversation_id) === String(reader._id)) : undefined;
  if (!reader || !seat) return { error: `Only the readers started for version ${row.check_version} of ${row.short_id} record a verdict on it` };
  const now = Date.now();
  const checks = [...(row.checks ?? []).filter((c) => c.angle !== seat.angle), { angle: seat.angle, conversation_id: reader._id, verdict: args.verdict, findings: args.findings.trim().slice(0, 20_000), at: now }];
  const passed = READER_ANGLES.every((a) => checks.some((c) => c.angle === a && c.verdict === "pass"));
  const complete = READER_ANGLES.every((a) => checks.some((c) => c.angle === a));
  await ctx.db.patch(row._id, { checks, updated_at: now });
  const asker = await ctx.db.get(row.conversation_id);
  const handle = row.short_id ?? String(row._id);
  // With its asker gone, nobody is left to stop this reader; it gets a moment to end its turn.
  if (asker?.inbox_killed_at) await ctx.scheduler?.runAfter(2 * 60_000, internal.cardRescue.stopReader, { conversation_id: reader._id });
  if (passed) {
    await releaseToPeople(ctx, row, now);
    // Nothing to do but wait, so a session that has ended is not brought back for it.
    if (asker && !asker.inbox_killed_at && !asker.ended_at) {
      await enqueuePendingMessage(ctx, asker, row.user_id, {
        content: formatSessionMessage(reader.short_id ?? args.session_id, `${handle} ("${row.question}") passed both readers on version ${row.check_version} and is now with the people it asks. Wait for the answer.${await untoldClosedPages(ctx, row._id)}`, { intent: "inform" }),
        client_id: `decision-read:${row._id}:${row.check_version}`,
        human: false,
      });
    }
  } else {
    await tellAskerRefused(ctx, row._id, now);
  }
  return { id: row._id, short_id: row.short_id, check_version: row.check_version, recorded: seat.angle, passed, complete };
}

export const readVerdict = mutation({
  args: {
    api_token: v.string(),
    decision_id: v.string(),
    session_id: v.string(),
    verdict: v.string(),
    findings: v.string(),
    version: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const { api_token: _t, ...rest } = args;
    return readVerdictCore(ctx, auth, rest);
  },
});
