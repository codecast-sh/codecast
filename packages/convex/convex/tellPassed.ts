// A card whose own time has passed (shared/contracts/decisionUntil.ts) stays open and answerable, and says so. Somebody
// who can update it is told, once per time: the session that asked, else another live session on its task, else, as a
// task, the role that answers for its flow. Only then does the card tell its reader so (`until.told`).
import type { Doc, Id } from "./_generated/dataModel";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { untilPassed, untilTime, type UntilTold } from "@codecast/shared/contracts/decisionUntil";
import { ownerOf, OWNER_WINDOW_MS } from "./cardRescue";
import { teamMayRead } from "./lib/decisionAccess";
import { cancelRows, sendStatusOf } from "./lib/sendRows";
import { cancelPendingMessageForUser, enqueuePendingMessage } from "./pendingMessages";
import { createTaskAs } from "./tasks";

type Card = Doc<"session_decisions">;

function passedText(card: Card, task: Doc<"tasks"> | null, asker: Doc<"conversations"> | null, to: UntilTold["to"], quote: boolean): string {
  const handle = card.short_id ?? String(card._id);
  const from = asker?.short_id ?? String(card.conversation_id);
  const edit = `cast decide edit ${handle}${to === "asker" ? "" : ` --session ${from}`}`;
  const until = card.until!;
  const who = to === "asker" ? "" : ` ${from}, the session that asked it, could not be reached, so the card is yours to bring up to date.`;
  return [
    `The time to answer ${handle}${quote ? ` ("${card.question}")` : ""}${task ? ` on ${task.short_id}` : ""} has passed: ${untilTime(until.at, "UTC")}. Nobody has answered. The card is still open and now says so.${who}`,
    quote && until.then ? `It said this happens without an answer: "${until.then}"` : "",
    "The time passing is not an answer: nobody chose anything. Do one of these now:",
    card.run
      ? `- Still needed: withdraw it and ask again with a time that holds, since a card that runs a command cannot be edited.`
      : `- Only the time was wrong: \`${edit} --until "<new time>"\`. The card stays in the queue.\n- What an answer can still do has changed: rewrite the card with \`${edit}\` and a new \`--until\`. Changed words are read again before the person sees them.`,
    `- It no longer needs an answer: \`cast decide cancel ${handle}\`.`,
  ].filter(Boolean).join("\n");
}

const clientIdOf = (card: Card) => `card-until:${card._id}:${card.until!.at}`;

type Sent = NonNullable<NonNullable<Card["until"]>["sent"]>;

/** The row the message sent last goes out in: its own, also once a role's new seat took it over, or the joint turn
 *  somebody folded it into. */
async function sentRow(ctx: any, card: Card, sent: Sent): Promise<{ row: Doc<"pending_messages"> | null; joint: boolean }> {
  const id = sent.id as Id<"conversations">;
  const mine = clientIdOf(card);
  const own: Doc<"pending_messages"> | null =
    (await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", id).eq("client_id", mine)).first())
    ?? (await ctx.db.query("pending_messages").withIndex("by_from_moved", (q: any) => q.eq("from_conversation_id", undefined).eq("moved_from_conversation_id", id)).collect()).find((m: Doc<"pending_messages">) => m.client_id === mine)
    ?? null;
  let row = own;
  while (row?.merged_into) row = await ctx.db.get(row.merged_into);
  return { row, joint: !!own?.merged_into };
}

/** Where the message sent last stands: it arrived (or was typed in, though nothing confirmed it), it may still (a machine
 *  that is off, a send being tried again), or it will not in time: taken back, its session gone, or its window over. */
async function sentState(ctx: any, card: Card, sent: Sent, now: number): Promise<"arrived" | "waiting" | "lost"> {
  const { row } = await sentRow(ctx, card, sent);
  if (row && (row.status === "delivered" || row.status === "injected" || sendStatusOf(row) === "unconfirmed")) return "arrived";
  const session: Doc<"conversations"> | null = await ctx.db.get(row?.conversation_id ?? (sent.id as Id<"conversations">));
  if (!row || row.status === "cancelled" || !session || session.inbox_killed_at || session.ended_at) return "lost";
  return now - sent.at < OWNER_WINDOW_MS[sent.to] ? "waiting" : "lost";
}

/** Takes the message sent last back before the card passes on, so that a machine which comes back later cannot wake its
 *  session for a card that is now somebody else's. False while it may be landing right now, or goes out in one turn with
 *  other messages: the card then stays with that session. */
async function takenBack(ctx: any, card: Card, sent: Sent): Promise<boolean> {
  const { row, joint } = await sentRow(ctx, card, sent);
  if (!row || row.status === "cancelled") return true;
  if (joint) return false;
  const [{ outcome }] = await cancelRows([row], (r) => cancelPendingMessageForUser(ctx, card.user_id, r.conversation_id, { messageId: r._id }));
  return outcome === "cancelled";
}

/** Sends to one owner and records it on the card. Throws when the send is refused. */
async function send(ctx: any, card: Card, owner: NonNullable<Awaited<ReturnType<typeof ownerOf>>>, now: number): Promise<void> {
  const to = owner.to;
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  const asker: Doc<"conversations"> | null = await ctx.db.get(card.conversation_id);
  if (owner.to === "role") {
    // A task in the team's workspace is the whole team's to read, which the card may not be.
    const quote = !card.team_id || (await teamMayRead(ctx, card));
    await createTaskAs(ctx, card.user_id, {
      title: `The time on card ${card.short_id} has passed and no session is left to update it`,
      description: passedText(card, task, asker, to, quote),
      task_type: "bug",
      assignee: `@${owner.role.handle}`,
      labels: ["stuck-card"],
      ...(card.team_id ? { workspace: "team" as const, team_id: card.team_id } : { workspace: "personal" as const }),
      client_key: clientIdOf(card),
    }, { source: "agent" });
    await ctx.db.patch(card._id, { until: { ...card.until!, told: { to: "role", at: now } } });
    return;
  }
  await enqueuePendingMessage(ctx, owner.session, card.user_id, {
    content: formatSessionMessage("unknown", passedText(card, task, asker, to, true), { name: "codecast" }),
    client_id: clientIdOf(card),
    human: false,
  });
  await ctx.db.patch(card._id, { until: { ...card.until!, sent: { to: owner.to, id: String(owner.session._id), at: now } } });
}

const ORDER = ["asker", "holder", "role"] as const;

/** One look at a card whose time passed: whom it was sent to or is now known to have reached, or null. Each owner is
 *  sent to once, the next only when the message to the one before did not arrive and no longer can. The card says that
 *  somebody was told only once it did (`until.told`), which the next sweep sees. */
export async function tellPassed(ctx: any, card: Card, now: number): Promise<UntilTold["to"] | null> {
  if (card.status !== "pending" || !card.until || card.until.told || !untilPassed(card.until, now)) return null;
  const sent = card.until.sent;
  const state = sent ? await sentState(ctx, card, sent, now) : "lost";
  if (sent && state === "arrived") await ctx.db.patch(card._id, { until: { ...card.until, told: { to: sent.to, at: now } } });
  if (sent && state !== "lost") return sent.to;
  for (const to of ORDER.slice(sent ? ORDER.indexOf(sent.to) + 1 : 0)) {
    try {
      const owner = await ownerOf(ctx, card, to);
      if (!owner) continue;
      if (sent && !(await takenBack(ctx, card, sent))) return sent.to;
      await send(ctx, card, owner, now);
      return to;
    } catch (e) {
      console.error(`[tellPassed] ${card.short_id} ${to}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
}
