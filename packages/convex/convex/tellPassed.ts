// A card whose own time has passed (shared/contracts/decisionUntil.ts) stays open and answerable, and says so. Somebody
// who can update it is told, once per time: the session that asked, else another live session on its task, else, as a
// task, the role that answers for its flow. Only then does the card tell its reader so (`until.told`).
import type { Doc, Id } from "./_generated/dataModel";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { untilPassed, untilTime, type UntilTold } from "@codecast/shared/contracts/decisionUntil";
import { ownerOf, OWNER_WINDOW_MS } from "./cardRescue";
import { teamMayRead } from "./lib/decisionAccess";
import { enqueuePendingMessage } from "./pendingMessages";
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

/** Where the message sent last stands: it arrived, it may still (a machine that is off, a send being tried again), or it
 *  will not in time: taken back, its session gone, or its window over. */
async function sentState(ctx: any, card: Card, sent: NonNullable<NonNullable<Card["until"]>["sent"]>, now: number): Promise<"arrived" | "waiting" | "lost"> {
  const id = sent.id as Id<"conversations">;
  let row: Doc<"pending_messages"> | null = await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", id).eq("client_id", clientIdOf(card))).first();
  while (row?.merged_into) row = await ctx.db.get(row.merged_into);
  if (row?.status === "delivered" || row?.status === "injected") return "arrived";
  const session: Doc<"conversations"> | null = await ctx.db.get(id);
  if (!row || row.status === "cancelled" || !session || session.inbox_killed_at || session.ended_at) return "lost";
  return now - sent.at < OWNER_WINDOW_MS[sent.to] ? "waiting" : "lost";
}

/** Sends to one owner and records it on the card. False when there is no such owner; throws when the send is refused. */
async function send(ctx: any, card: Card, to: UntilTold["to"], now: number): Promise<boolean> {
  const owner = await ownerOf(ctx, card, to);
  if (!owner) return false;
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
    return true;
  }
  await enqueuePendingMessage(ctx, owner.session, card.user_id, {
    content: formatSessionMessage("unknown", passedText(card, task, asker, to, true), { name: "codecast" }),
    client_id: clientIdOf(card),
    human: false,
  });
  await ctx.db.patch(card._id, { until: { ...card.until!, sent: { to: owner.to, id: String(owner.session._id), at: now } } });
  return true;
}

const ORDER = ["asker", "holder", "role"] as const;

/** One look at a card whose time passed: whom it was sent to or is now known to have reached, or null. Each owner is
 *  sent to once, the next only when the message to the one before did not arrive. The card says that somebody was told
 *  only once it did (`until.told`), which the next sweep sees. */
export async function tellPassed(ctx: any, card: Card, now: number): Promise<UntilTold["to"] | null> {
  if (card.status !== "pending" || !card.until || card.until.told || !untilPassed(card.until, now)) return null;
  const sent = card.until.sent;
  const state = sent ? await sentState(ctx, card, sent, now) : "lost";
  if (sent && state === "arrived") await ctx.db.patch(card._id, { until: { ...card.until, told: { to: sent.to, at: now } } });
  if (sent && state !== "lost") return sent.to;
  for (const to of ORDER.slice(sent ? ORDER.indexOf(sent.to) + 1 : 0)) {
    try {
      if (await send(ctx, card, to, now)) return to;
    } catch (e) {
      console.error(`[tellPassed] ${card.short_id} ${to}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
}
