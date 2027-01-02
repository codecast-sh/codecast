// A card whose own time has passed (shared/contracts/decisionUntil.ts) stays open and answerable, and says so. Somebody
// who can update it is told, once per time: the session that asked, else another live session on its task, else, as a
// task, the role that answers for its flow. Only then does the card tell its reader so (`until.told`).
import type { Doc, Id } from "./_generated/dataModel";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { untilPassed, untilTime, type UntilTold } from "@codecast/shared/contracts/decisionUntil";
import { ownerOf, OWNER_WINDOW_MS } from "./cardRescue";
import { teamMayRead } from "./lib/decisionAccess";
import { sendStatusOf } from "./lib/sendRows";
import { enqueuePendingMessage } from "./pendingMessages";
import { retireUntilWake, untilClientId, untilSentRow } from "./lib/cardUntilDelivery";
import { createTaskAs } from "./tasks";

type Card = Doc<"session_decisions">;

export function passedText(card: Card, task: Doc<"tasks"> | null, asker: Doc<"conversations"> | null, to: UntilTold["to"], quote: boolean): string {
  const handle = card.short_id ?? String(card._id);
  const from = asker?.short_id ?? String(card.conversation_id);
  const edit = `cast decide edit ${handle}${to === "asker" ? "" : ` --session ${from}`}`;
  const cancel = `cast decide cancel ${handle}${to === "asker" ? "" : ' --note "<why this card no longer applies>"'}`;
  const until = card.until!;
  const who = to === "asker" ? "" : ` ${from}, the session that asked it, could not be reached, so the card is yours to bring up to date.`;
  return [
    `The time to answer ${handle}${quote ? ` ("${card.question}")` : ""}${task ? ` on ${task.short_id}` : ""} has passed: ${untilTime(until.at, "UTC")}. Nobody has answered. The card is still open and now says so.${who}`,
    quote && until.then ? `It said this happens without an answer: "${until.then}"` : "",
    `Before acting, run \`cast decide show ${handle}\`. If the card is no longer open, or its current answer-by time is later than the one above, somebody has dealt with it since this message was sent: leave the card as it is. Otherwise the time passing is not an answer, since nobody chose anything, and one of these is yours to do now:`,
    card.run
      ? `- Still needed: a card that runs a command cannot be edited, so withdraw it with \`${cancel}\` and ask again from this session: \`cast decide "<question>" --run "<command>" --until "<new time> :: <what happens without an answer>"\`.${card.workflow_run_id ? " Withdrawing it stops the flow run that waits on it." : ""}`
      : `- Only the time was wrong: \`${edit} --until "<new time>"\`. The card stays in the queue.\n- What an answer can still do has changed: rewrite the card with \`${edit}\` and a new \`--until\`. Changed words are read again before the person sees them.`,
    `- It no longer needs an answer: \`${cancel}\`.`,
  ].filter(Boolean).join("\n");
}

type Sent = NonNullable<NonNullable<Card["until"]>["sent"]>;

/** Where the message sent last stands: it arrived (or was typed in, though nothing confirmed it), it may still (a machine
 *  that is off, a send being tried again), or it will not in time: taken back, its session gone, or its window over. */
async function sentState(ctx: any, card: Card, sent: Sent, now: number): Promise<"arrived" | "waiting" | "lost"> {
  const { row } = await untilSentRow(ctx, card, sent);
  if (row && (row.status === "delivered" || row.status === "injected" || sendStatusOf(row) === "unconfirmed")) return "arrived";
  const session: Doc<"conversations"> | null = await ctx.db.get(row?.conversation_id ?? (sent.id as Id<"conversations">));
  if (!row || row.status === "cancelled" || !session || session.inbox_killed_at || session.ended_at) return "lost";
  return now - sent.at < OWNER_WINDOW_MS[sent.to] ? "waiting" : "lost";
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
      client_key: untilClientId(card),
    }, { source: "agent" });
    await ctx.db.patch(card._id, { until: { ...card.until!, told: { to: "role", at: now } } });
    return;
  }
  await enqueuePendingMessage(ctx, owner.session, card.user_id, {
    content: formatSessionMessage("unknown", passedText(card, task, asker, to, true), { name: "codecast" }),
    client_id: untilClientId(card),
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
      if (sent && !(await retireUntilWake(ctx, card))) return sent.to;
      await send(ctx, card, owner, now);
      return to;
    } catch (e) {
      console.error(`[tellPassed] ${card.short_id} ${to}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
}
